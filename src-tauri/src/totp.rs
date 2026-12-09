//! Pure-Rust RFC 6238 TOTP & RFC 4226 HOTP 2FA Authenticator Vault.
//!
//! Features:
//! - Supports SHA1, SHA256, and SHA512 algorithms, 6 or 8 digits, configurable period (default 30s).
//! - Parses `otpauth://totp/...`, `otpauth://hotp/...`, and Google Authenticator batch
//!   `otpauth-migration://offline?data=...` protobuf payloads.
//! - Encrypts all TOTP/HOTP secrets at rest using `VaultManager` (AES-256-GCM DEK).
//! - Provides rollover-safe code generation (`wait_if_expiring_under_secs`) so automated terminal
//!   injection never submits a code that expires 1 second later.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use chrono::Utc;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha1::Sha1;
use sha2::{Sha256, Sha512};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::State;
use url::Url;

use crate::vault::{restrict_file_permissions, VaultManager};

type HmacSha1 = Hmac<Sha1>;
type HmacSha256 = Hmac<Sha256>;
type HmacSha512 = Hmac<Sha512>;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum OtpKind {
    Totp,
    Hotp,
}

impl Default for OtpKind {
    fn default() -> Self {
        Self::Totp
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "UPPERCASE")]
pub enum OtpAlgorithm {
    Sha1,
    Sha256,
    Sha512,
}

impl Default for OtpAlgorithm {
    fn default() -> Self {
        Self::Sha1
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TotpEntryStored {
    pub id: String,
    pub label: String,
    pub issuer: String,
    pub account: String,
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub kind: OtpKind,
    #[serde(default)]
    pub algorithm: OtpAlgorithm,
    #[serde(default = "default_digits")]
    pub digits: u32,
    #[serde(default = "default_period")]
    pub period: u64,
    #[serde(default)]
    pub counter: u64,
    /// Vault-encrypted (`enc:v2:`) Base32 secret
    pub encrypted_secret: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TotpEntrySummary {
    pub id: String,
    pub label: String,
    pub issuer: String,
    pub account: String,
    pub group: String,
    pub kind: OtpKind,
    pub algorithm: OtpAlgorithm,
    pub digits: u32,
    pub period: u64,
    pub counter: u64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TotpLiveCode {
    pub id: String,
    pub code: String,
    pub remaining_seconds: u64,
    pub period: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TotpEntryInput {
    pub id: Option<String>,
    pub label: String,
    #[serde(default)]
    pub issuer: String,
    #[serde(default)]
    pub account: String,
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub kind: OtpKind,
    #[serde(default)]
    pub algorithm: OtpAlgorithm,
    #[serde(default = "default_digits")]
    pub digits: u32,
    #[serde(default = "default_period")]
    pub period: u64,
    #[serde(default)]
    pub counter: u64,
    /// Base32 secret (required for new entry; optional when editing metadata of existing entry)
    pub secret: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TotpEntryPortable {
    pub id: String,
    pub label: String,
    pub issuer: String,
    pub account: String,
    pub group: String,
    pub kind: OtpKind,
    pub algorithm: OtpAlgorithm,
    pub digits: u32,
    pub period: u64,
    pub counter: u64,
    pub secret: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedOtpDraft {
    pub label: String,
    pub issuer: String,
    pub account: String,
    pub kind: OtpKind,
    pub algorithm: OtpAlgorithm,
    pub digits: u32,
    pub period: u64,
    pub counter: u64,
    pub secret: String,
}

fn default_digits() -> u32 {
    6
}

fn default_period() -> u64 {
    30
}

fn totp_vault_path(vault: &VaultManager) -> PathBuf {
    vault.dir().join("totp_vault.json")
}

fn load_totp_entries_raw(vault: &VaultManager) -> Vec<TotpEntryStored> {
    let path = totp_vault_path(vault);
    let Ok(text) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str(&text).unwrap_or_default()
}

fn save_totp_entries_raw(vault: &VaultManager, entries: &[TotpEntryStored]) -> Result<(), String> {
    let path = totp_vault_path(vault);
    let json = serde_json::to_string_pretty(entries)
        .map_err(|e| format!("Failed serializing TOTP vault: {}", e))?;
    std::fs::write(&path, json).map_err(|e| format!("Failed writing TOTP vault: {}", e))?;
    restrict_file_permissions(&path);
    Ok(())
}

// ============================================================================
// Base32 (RFC 4648) & RFC 4226 / 6238 Core Math
// ============================================================================

pub fn base32_decode(input: &str) -> Result<Vec<u8>, String> {
    let cleaned: String = input
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '=')
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if cleaned.is_empty() {
        return Err("Empty Base32 secret".to_string());
    }
    let mut out = Vec::with_capacity(cleaned.len() * 5 / 8);
    let mut buffer: u32 = 0;
    let mut bits_left: u32 = 0;
    for ch in cleaned.chars() {
        let val: u32 = match ch {
            'A'..='Z' => (ch as u32) - ('A' as u32),
            '2'..='7' => (ch as u32) - ('2' as u32) + 26,
            _ => return Err(format!("Invalid Base32 character '{}'", ch)),
        };
        buffer = (buffer << 5) | val;
        bits_left += 5;
        if bits_left >= 8 {
            bits_left -= 8;
            out.push(((buffer >> bits_left) & 0xff) as u8);
        }
    }
    Ok(out)
}

pub fn base32_encode(data: &[u8]) -> String {
    const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let mut out = String::with_capacity((data.len() * 8).div_ceil(5));
    let mut buffer: u32 = 0;
    let mut bits_left: u32 = 0;
    for &byte in data {
        buffer = (buffer << 8) | (byte as u32);
        bits_left += 8;
        while bits_left >= 5 {
            bits_left -= 5;
            let idx = ((buffer >> bits_left) & 0x1f) as usize;
            out.push(ALPHABET[idx] as char);
        }
    }
    if bits_left > 0 {
        let idx = ((buffer << (5 - bits_left)) & 0x1f) as usize;
        out.push(ALPHABET[idx] as char);
    }
    out
}

pub fn compute_hotp_raw(
    secret_bytes: &[u8],
    counter: u64,
    algorithm: &OtpAlgorithm,
    digits: u32,
) -> Result<String, String> {
    let digits = if digits == 8 { 8 } else { 6 };
    let msg = counter.to_be_bytes();
    let digest: Vec<u8> = match algorithm {
        OtpAlgorithm::Sha1 => {
            let mut mac =
                HmacSha1::new_from_slice(secret_bytes).map_err(|e| format!("HMAC key err: {}", e))?;
            mac.update(&msg);
            mac.finalize().into_bytes().to_vec()
        }
        OtpAlgorithm::Sha256 => {
            let mut mac = HmacSha256::new_from_slice(secret_bytes)
                .map_err(|e| format!("HMAC key err: {}", e))?;
            mac.update(&msg);
            mac.finalize().into_bytes().to_vec()
        }
        OtpAlgorithm::Sha512 => {
            let mut mac = HmacSha512::new_from_slice(secret_bytes)
                .map_err(|e| format!("HMAC key err: {}", e))?;
            mac.update(&msg);
            mac.finalize().into_bytes().to_vec()
        }
    };

    let offset = (digest[digest.len() - 1] & 0x0f) as usize;
    let binary = (((digest[offset] & 0x7f) as u32) << 24)
        | ((digest[offset + 1] as u32) << 16)
        | ((digest[offset + 2] as u32) << 8)
        | (digest[offset + 3] as u32);
    let modulus = 10u32.pow(digits);
    let code = binary % modulus;
    Ok(format!("{:0width$}", code, width = digits as usize))
}

pub fn compute_totp_at(
    secret_bytes: &[u8],
    unix_secs: u64,
    period: u64,
    algorithm: &OtpAlgorithm,
    digits: u32,
) -> Result<(String, u64), String> {
    let period = period.max(1);
    let counter = unix_secs / period;
    let remaining = period - (unix_secs % period);
    let code = compute_hotp_raw(secret_bytes, counter, algorithm, digits)?;
    Ok((code, remaining))
}

fn current_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::from_secs(0))
        .as_secs()
}

// ============================================================================
// otpauth:// & Google Authenticator otpauth-migration:// Parser
// ============================================================================

pub fn parse_otp_uris(raw: &str) -> Result<Vec<ParsedOtpDraft>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Empty URI or 2FA secret".to_string());
    }
    let trimmed_lower = trimmed.to_ascii_lowercase();
    if trimmed_lower.starts_with("otpauth-migration://") {
        return parse_google_migration_uri(trimmed);
    }
    if trimmed_lower.starts_with("otpauth://") {
        return Ok(vec![parse_single_otpauth_uri(trimmed)?]);
    }
    // Unwrap a single (possibly terminal-wrapped) QR generator URL such as `google-authenticator`'s
    // `https://www.google.com/chart?...&chl=otpauth://totp/...`
    if (trimmed_lower.starts_with("http://") || trimmed_lower.starts_with("https://"))
        && trimmed_lower.matches("http://").count() + trimmed_lower.matches("https://").count() == 1
        && trimmed_lower.contains("otpauth")
    {
        if let Some(embedded) = extract_embedded_otp_uri(trimmed) {
            return parse_otp_uris(&embedded);
        }
    }

    // Support pasting multiple lines: mixed `otpauth://`, QR wrapper URLs, `Label: SECRET`,
    // `Issuer,Account,SECRET`, or bare Base32 keys
    let lines: Vec<&str> = trimmed
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    if lines.is_empty() {
        return Err("Empty URI or 2FA secret".to_string());
    }

    let mut out = Vec::new();
    let mut uri_secrets: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut plain_drafts: Vec<ParsedOtpDraft> = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        let lower = line.to_ascii_lowercase();
        if lower.starts_with("otpauth-migration://") {
            let drafts = parse_google_migration_uri(line)?;
            for d in &drafts {
                uri_secrets.insert(d.secret.clone());
            }
            out.extend(drafts);
            continue;
        }
        if lower.starts_with("otpauth://") {
            let draft = parse_single_otpauth_uri(line)?;
            uri_secrets.insert(draft.secret.clone());
            out.push(draft);
            continue;
        }
        if let Some(embedded) = extract_embedded_otp_uri(line) {
            let drafts = parse_otp_uris(&embedded)?;
            for d in &drafts {
                uri_secrets.insert(d.secret.clone());
            }
            out.extend(drafts);
            continue;
        }
        if let Some(draft) = parse_plain_secret_line(line, idx + 1) {
            plain_drafts.push(draft);
        }
    }

    for draft in plain_drafts {
        // Avoid duplicate entries when pasting full `google-authenticator` console output
        // containing both the QR URL and `Your new secret key is: <SECRET>`.
        if !uri_secrets.contains(&draft.secret) {
            out.push(draft);
        }
    }

    if !out.is_empty() {
        return Ok(out);
    }
    Err("Unsupported format. Paste a Base32 2FA secret, `Name: SECRET`, `otpauth://`, `otpauth-migration://`, or a google-authenticator QR URL".to_string())
}

/// Extracts an embedded `otpauth://` or `otpauth-migration://` URI from an HTTP(S) QR wrapper URL
/// (e.g., `google-authenticator`'s `https://www.google.com/chart?...&chl=otpauth://totp/...`).
fn extract_embedded_otp_uri(input: &str) -> Option<String> {
    let compact: String = input.chars().filter(|c| !c.is_whitespace()).collect();
    let lower = compact.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return None;
    }
    if let Ok(parsed) = Url::parse(&compact) {
        for (_, val) in parsed.query_pairs() {
            let v = val.trim();
            let vl = v.to_ascii_lowercase();
            if vl.starts_with("otpauth://") || vl.starts_with("otpauth-migration://") {
                return Some(v.to_string());
            }
            let decoded = percent_decode(v);
            let dl = decoded.to_ascii_lowercase();
            if dl.starts_with("otpauth://") || dl.starts_with("otpauth-migration://") {
                return Some(decoded);
            }
        }
    }
    for prefix in ["otpauth-migration://", "otpauth://"] {
        if let Some(pos) = lower.find(prefix) {
            let candidate = &compact[pos..];
            let raw_slice = candidate.split('&').next().unwrap_or(candidate);
            let decoded = percent_decode(raw_slice);
            if decoded.to_ascii_lowercase().starts_with(prefix) {
                return Some(decoded);
            }
        }
    }
    None
}

fn parse_plain_secret_line(line: &str, index: usize) -> Option<ParsedOtpDraft> {
    // 1. Try `Issuer,Account,SECRET` or `Label,SECRET`
    if line.contains(',') {
        let parts: Vec<&str> = line.split(',').map(str::trim).filter(|s| !s.is_empty()).collect();
        if parts.len() >= 2 {
            let candidate_secret = parts[parts.len() - 1];
            if is_valid_base32_secret(candidate_secret) {
                let issuer = if parts.len() >= 3 { parts[0].to_string() } else { String::new() };
                let account = if parts.len() >= 3 { parts[1].to_string() } else { String::new() };
                let label = if parts.len() >= 3 {
                    format!("{} ({})", parts[0], parts[1])
                } else {
                    parts[0].to_string()
                };
                return Some(ParsedOtpDraft {
                    label,
                    issuer,
                    account,
                    kind: OtpKind::Totp,
                    algorithm: OtpAlgorithm::Sha1,
                    digits: 6,
                    period: 30,
                    counter: 0,
                    secret: normalize_base32(candidate_secret),
                });
            }
        }
    }

    // 2. Try `Label: SECRET` or `Label = SECRET` or `Label：SECRET`
    for sep in [':', '：', '='] {
        if let Some((left, right)) = line.rsplit_once(sep) {
            let candidate_secret = right.trim();
            if is_valid_base32_secret(candidate_secret) {
                let label = left.trim().to_string();
                return Some(ParsedOtpDraft {
                    label: if label.is_empty() { format!("2FA #{}", index) } else { label },
                    issuer: String::new(),
                    account: String::new(),
                    kind: OtpKind::Totp,
                    algorithm: OtpAlgorithm::Sha1,
                    digits: 6,
                    period: 30,
                    counter: 0,
                    secret: normalize_base32(candidate_secret),
                });
            }
        }
    }

    // 3. Bare Base32 secret (allows spaces/hyphens, e.g. `JBSW Y3DP EHPK 3PXP`)
    if is_valid_base32_secret(line) {
        return Some(ParsedOtpDraft {
            label: format!("2FA Account #{}", index),
            issuer: String::new(),
            account: String::new(),
            kind: OtpKind::Totp,
            algorithm: OtpAlgorithm::Sha1,
            digits: 6,
            period: 30,
            counter: 0,
            secret: normalize_base32(line),
        });
    }

    None
}

fn normalize_base32(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '=')
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

fn is_valid_base32_secret(s: &str) -> bool {
    let norm = normalize_base32(s);
    norm.len() >= 8 && base32_decode(&norm).map(|b| b.len() >= 5).unwrap_or(false)
}

fn parse_single_otpauth_uri(uri_str: &str) -> Result<ParsedOtpDraft, String> {
    let parsed = Url::parse(uri_str).map_err(|e| format!("Invalid otpauth URI: {}", e))?;
    let kind = match parsed.host_str().unwrap_or("totp").to_lowercase().as_str() {
        "hotp" => OtpKind::Hotp,
        _ => OtpKind::Totp,
    };

    let raw_label = parsed.path().trim_start_matches('/');
    let decoded_label = percent_decode(raw_label);
    let (label_issuer, account) = if let Some((iss, acc)) = decoded_label.split_once(':') {
        (iss.trim().to_string(), acc.trim().to_string())
    } else {
        (String::new(), decoded_label.trim().to_string())
    };

    let params: HashMap<String, String> = parsed
        .query_pairs()
        .map(|(k, v)| (k.to_lowercase(), v.to_string()))
        .collect();

    let secret = params
        .get("secret")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "otpauth URI is missing `secret` parameter".to_string())?;
    // Validate base32 immediately
    let _ = base32_decode(&secret)?;

    let issuer = params
        .get("issuer")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or(label_issuer);

    let algorithm = match params
        .get("algorithm")
        .map(|s| s.to_uppercase())
        .as_deref()
    {
        Some("SHA256") => OtpAlgorithm::Sha256,
        Some("SHA512") => OtpAlgorithm::Sha512,
        _ => OtpAlgorithm::Sha1,
    };

    let digits = params
        .get("digits")
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|d| *d == 6 || *d == 8)
        .unwrap_or(6);

    let period = params
        .get("period")
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|p| *p >= 5 && *p <= 300)
        .unwrap_or(30);

    let counter = params
        .get("counter")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);

    let label = if !issuer.is_empty() && !account.is_empty() {
        format!("{} ({})", issuer, account)
    } else if !issuer.is_empty() {
        issuer.clone()
    } else if !account.is_empty() {
        account.clone()
    } else {
        "2FA Account".to_string()
    };

    Ok(ParsedOtpDraft {
        label,
        issuer,
        account,
        kind,
        algorithm,
        digits,
        period,
        counter,
        secret: secret.to_uppercase(),
    })
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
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

fn read_varint(buf: &[u8], pos: &mut usize) -> Result<u64, String> {
    let mut val: u64 = 0;
    let mut shift = 0u32;
    while *pos < buf.len() {
        let b = buf[*pos];
        *pos += 1;
        val |= ((b & 0x7f) as u64) << shift;
        if (b & 0x80) == 0 {
            return Ok(val);
        }
        shift += 7;
        if shift >= 64 {
            return Err("Protobuf varint overflow".to_string());
        }
    }
    Err("Unexpected EOF reading protobuf varint".to_string())
}

fn skip_proto_field(buf: &[u8], pos: &mut usize, wire_type: u64) -> Result<(), String> {
    match wire_type {
        0 => {
            let _ = read_varint(buf, pos)?;
            Ok(())
        }
        1 => {
            if *pos + 8 > buf.len() {
                return Err("Unexpected EOF skipping 64-bit field".to_string());
            }
            *pos += 8;
            Ok(())
        }
        2 => {
            let len = read_varint(buf, pos)? as usize;
            if *pos + len > buf.len() {
                return Err("Unexpected EOF skipping length-delimited field".to_string());
            }
            *pos += len;
            Ok(())
        }
        5 => {
            if *pos + 4 > buf.len() {
                return Err("Unexpected EOF skipping 32-bit field".to_string());
            }
            *pos += 4;
            Ok(())
        }
        _ => Err(format!("Unsupported protobuf wire type {}", wire_type)),
    }
}

fn parse_google_otp_params(msg: &[u8]) -> Result<ParsedOtpDraft, String> {
    let mut pos = 0usize;
    let mut secret_bytes: Vec<u8> = Vec::new();
    let mut name = String::new();
    let mut issuer = String::new();
    let mut algorithm = OtpAlgorithm::Sha1;
    let mut digits = 6u32;
    let mut kind = OtpKind::Totp;
    let mut counter = 0u64;

    while pos < msg.len() {
        let tag = read_varint(msg, &mut pos)?;
        let field_num = tag >> 3;
        let wire_type = tag & 0x07;
        match (field_num, wire_type) {
            (1, 2) => {
                let len = read_varint(msg, &mut pos)? as usize;
                if pos + len > msg.len() {
                    return Err("Truncated secret field in migration payload".to_string());
                }
                secret_bytes = msg[pos..pos + len].to_vec();
                pos += len;
            }
            (2, 2) => {
                let len = read_varint(msg, &mut pos)? as usize;
                if pos + len > msg.len() {
                    return Err("Truncated name field in migration payload".to_string());
                }
                name = String::from_utf8_lossy(&msg[pos..pos + len]).to_string();
                pos += len;
            }
            (3, 2) => {
                let len = read_varint(msg, &mut pos)? as usize;
                if pos + len > msg.len() {
                    return Err("Truncated issuer field in migration payload".to_string());
                }
                issuer = String::from_utf8_lossy(&msg[pos..pos + len]).to_string();
                pos += len;
            }
            (4, 0) => {
                let v = read_varint(msg, &mut pos)?;
                algorithm = match v {
                    2 => OtpAlgorithm::Sha256,
                    3 => OtpAlgorithm::Sha512,
                    _ => OtpAlgorithm::Sha1,
                };
            }
            (5, 0) => {
                let v = read_varint(msg, &mut pos)?;
                digits = if v == 2 { 8 } else { 6 };
            }
            (6, 0) => {
                let v = read_varint(msg, &mut pos)?;
                kind = if v == 1 { OtpKind::Hotp } else { OtpKind::Totp };
            }
            (7, 0) => {
                counter = read_varint(msg, &mut pos)?;
            }
            _ => skip_proto_field(msg, &mut pos, wire_type)?,
        }
    }

    if secret_bytes.is_empty() {
        return Err("Google migration item missing secret".to_string());
    }
    let secret = base32_encode(&secret_bytes);
    let (resolved_issuer, account) = if issuer.is_empty() {
        if let Some((i, a)) = name.split_once(':') {
            (i.trim().to_string(), a.trim().to_string())
        } else {
            (String::new(), name.trim().to_string())
        }
    } else {
        let stripped = name
            .strip_prefix(&format!("{}:", issuer))
            .unwrap_or(&name)
            .trim()
            .to_string();
        (issuer.trim().to_string(), stripped)
    };

    let label = if !resolved_issuer.is_empty() && !account.is_empty() {
        format!("{} ({})", resolved_issuer, account)
    } else if !resolved_issuer.is_empty() {
        resolved_issuer.clone()
    } else if !account.is_empty() {
        account.clone()
    } else {
        "Imported 2FA".to_string()
    };

    Ok(ParsedOtpDraft {
        label,
        issuer: resolved_issuer,
        account,
        kind,
        algorithm,
        digits,
        period: 30,
        counter,
        secret,
    })
}

pub fn parse_google_migration_uri(uri_str: &str) -> Result<Vec<ParsedOtpDraft>, String> {
    let parsed = Url::parse(uri_str).map_err(|e| format!("Invalid migration URI: {}", e))?;
    let data_b64 = parsed
        .query_pairs()
        .find(|(k, _)| k == "data")
        .map(|(_, v)| v.to_string())
        .ok_or_else(|| "Google migration URI missing `data` query parameter".to_string())?;
    let normalized = data_b64.replace(' ', "+");
    let raw = BASE64
        .decode(normalized.trim())
        .map_err(|e| format!("Invalid base64 in migration URI: {}", e))?;

    let mut pos = 0usize;
    let mut results = Vec::new();
    while pos < raw.len() {
        let tag = read_varint(&raw, &mut pos)?;
        let field_num = tag >> 3;
        let wire_type = tag & 0x07;
        if field_num == 1 && wire_type == 2 {
            let len = read_varint(&raw, &mut pos)? as usize;
            if pos + len > raw.len() {
                return Err("Truncated OtpParameters message".to_string());
            }
            if let Ok(item) = parse_google_otp_params(&raw[pos..pos + len]) {
                results.push(item);
            }
            pos += len;
        } else {
            skip_proto_field(&raw, &mut pos, wire_type)?;
        }
    }
    if results.is_empty() {
        return Err("No valid 2FA accounts found in migration payload".to_string());
    }
    Ok(results)
}

// ============================================================================
// Per-Target TOTP Time-Step Consumption Ledger (Anti-`DISALLOW_REUSE` Guard)
// ============================================================================

/// Tracks the most recent TOTP time-step (`unix_secs / period`) already submitted to each
/// `(user@host:port)` target so secondary channels (e.g. SFTP opening right after SSH login)
/// or rapid reconnects wait cleanly for the next fresh TOTP window instead of sending a burned
/// code that triggers `pam_google_authenticator`'s `DISALLOW_REUSE` and `RATE_LIMIT 3 30`.
static LAST_CONSUMED_TOTP_STEP: Mutex<Option<HashMap<String, (u64, String)>>> = Mutex::new(None);

pub fn build_totp_target_key(host: Option<&str>, port: Option<u16>, user: Option<&str>) -> String {
    let h = host.unwrap_or("").trim().to_ascii_lowercase();
    if h.is_empty() {
        return String::new();
    }
    let u = user.unwrap_or("").trim().to_ascii_lowercase();
    let p = port.unwrap_or(22);
    format!("{}@{}:{}", u, h, p)
}

pub fn record_totp_step_consumed(target_key: &str, period: u64, code: &str) {
    let key = target_key.trim();
    let clean_code = code.trim();
    if key.is_empty() || clean_code.is_empty() {
        return;
    }
    let step = current_unix_secs() / period.max(1);
    let mut guard = LAST_CONSUMED_TOTP_STEP
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    map.insert(key.to_string(), (step, clean_code.to_string()));
}

/// Returns how many seconds remain before a strictly newer TOTP step begins for `target_key`
/// (`0` if the current step has not yet been consumed for this target).
pub fn totp_target_cooldown_remaining_secs(target_key: &str, period: u64) -> u64 {
    let key = target_key.trim();
    if key.is_empty() {
        return 0;
    }
    let p = period.max(1);
    let now = current_unix_secs();
    let cur_step = now / p;
    let guard = LAST_CONSUMED_TOTP_STEP
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let Some((last_step, _)) = guard.as_ref().and_then(|m| m.get(key)) else {
        return 0;
    };
    if *last_step >= cur_step {
        let next_step_start = (last_step + 1).saturating_mul(p);
        next_step_start.saturating_sub(now).max(1)
    } else {
        0
    }
}

/// Generates a TOTP/HOTP code guaranteed not to collide with a time-step already consumed on
/// `target_key`. When the active 30-second window was already used (for example by the SSH PTY
/// login a few seconds earlier), invokes `on_wait(remaining_secs)` once per second until the
/// next fresh TOTP window begins (+600ms clock-skew margin), then clears via `on_wait(0)`.
pub fn generate_fresh_code_for_target<F>(
    vault: &VaultManager,
    id: &str,
    target_key: &str,
    wait_if_expiring_under_secs: u64,
    mut on_wait: F,
) -> Result<TotpLiveCode, String>
where
    F: FnMut(u64),
{
    let entries = load_totp_entries_raw(vault);
    let entry = entries
        .into_iter()
        .find(|e| e.id == id)
        .ok_or_else(|| format!("2FA entry '{}' not found", id))?;

    let secret_b32 = vault.decrypt_secret(&entry.encrypted_secret)?;
    let secret_bytes = base32_decode(&secret_b32)?;

    match entry.kind {
        OtpKind::Hotp => {
            let code = compute_hotp_raw(&secret_bytes, entry.counter, &entry.algorithm, entry.digits)?;
            Ok(TotpLiveCode {
                id: entry.id,
                code,
                remaining_seconds: 0,
                period: 0,
            })
        }
        OtpKind::Totp => {
            let period = entry.period.max(1);
            let now = current_unix_secs();
            let cur_step = now / period;
            let remaining = period - (now % period);
            let last_used_step = if target_key.trim().is_empty() {
                None
            } else {
                let guard = LAST_CONSUMED_TOTP_STEP
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                guard.as_ref().and_then(|m| m.get(target_key.trim()).map(|(s, _)| *s))
            };

            let (min_step, rolled_past_used) = if let Some(ls) = last_used_step.filter(|&ls| ls >= cur_step) {
                (Some(ls + 1), true)
            } else if wait_if_expiring_under_secs > 0
                && remaining <= wait_if_expiring_under_secs
                && remaining < period
            {
                (Some(cur_step + 1), false)
            } else {
                (None, false)
            };

            if let Some(target_step) = min_step {
                let mut last_reported = u64::MAX;
                loop {
                    let t_now = current_unix_secs();
                    if t_now / period >= target_step {
                        break;
                    }
                    let secs_left = target_step.saturating_mul(period).saturating_sub(t_now).max(1);
                    if secs_left != last_reported {
                        last_reported = secs_left;
                        on_wait(secs_left);
                    }
                    std::thread::sleep(Duration::from_millis(250));
                }
                // Brief margin after boundary so remote host clocks with small NTP drift also roll over.
                std::thread::sleep(Duration::from_millis(if rolled_past_used { 650 } else { 200 }));
                on_wait(0);
            }

            let final_now = current_unix_secs();
            let (code, rem) =
                compute_totp_at(&secret_bytes, final_now, period, &entry.algorithm, entry.digits)?;
            record_totp_step_consumed(target_key, period, &code);
            Ok(TotpLiveCode {
                id: entry.id,
                code,
                remaining_seconds: rem,
                period,
            })
        }
    }
}

// ============================================================================
// Vault-backed Operations & Tauri Commands
// ============================================================================

pub fn generate_code_for_entry(
    vault: &VaultManager,
    id: &str,
    wait_if_expiring_under_secs: u64,
) -> Result<TotpLiveCode, String> {
    let entries = load_totp_entries_raw(vault);
    let entry = entries
        .into_iter()
        .find(|e| e.id == id)
        .ok_or_else(|| format!("2FA entry '{}' not found", id))?;

    let secret_b32 = vault.decrypt_secret(&entry.encrypted_secret)?;
    let secret_bytes = base32_decode(&secret_b32)?;

    match entry.kind {
        OtpKind::Hotp => {
            let code = compute_hotp_raw(&secret_bytes, entry.counter, &entry.algorithm, entry.digits)?;
            Ok(TotpLiveCode {
                id: entry.id,
                code,
                remaining_seconds: 0,
                period: 0,
            })
        }
        OtpKind::Totp => {
            let mut now = current_unix_secs();
            let period = entry.period.max(1);
            let remaining = period - (now % period);
            if wait_if_expiring_under_secs > 0
                && remaining <= wait_if_expiring_under_secs
                && remaining < period
            {
                std::thread::sleep(Duration::from_millis((remaining * 1000) + 150));
                now = current_unix_secs();
            }
            let (code, rem) =
                compute_totp_at(&secret_bytes, now, period, &entry.algorithm, entry.digits)?;
            Ok(TotpLiveCode {
                id: entry.id,
                code,
                remaining_seconds: rem,
                period,
            })
        }
    }
}

#[tauri::command]
pub fn totp_list_entries(vault: State<'_, VaultManager>) -> Vec<TotpEntrySummary> {
    load_totp_entries_raw(&vault)
        .into_iter()
        .map(|e| TotpEntrySummary {
            id: e.id,
            label: e.label,
            issuer: e.issuer,
            account: e.account,
            group: e.group,
            kind: e.kind,
            algorithm: e.algorithm,
            digits: e.digits,
            period: e.period,
            counter: e.counter,
            created_at: e.created_at,
            updated_at: e.updated_at,
        })
        .collect()
}

#[tauri::command]
pub fn totp_save_entry(
    vault: State<'_, VaultManager>,
    input: TotpEntryInput,
) -> Result<TotpEntrySummary, String> {
    let label = input.label.trim().to_string();
    if label.is_empty() {
        return Err("2FA label is required".to_string());
    }
    let digits = if input.digits == 8 { 8 } else { 6 };
    let period = input.period.clamp(5, 300);
    let now = Utc::now().timestamp();
    let mut entries = load_totp_entries_raw(&vault);

    let id = input
        .id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("totp-{}", uuid::Uuid::new_v4()));

    let stored = if let Some(existing) = entries.iter_mut().find(|e| e.id == id) {
        if let Some(ref raw_secret) = input.secret {
            let trimmed = raw_secret.trim();
            if !trimmed.is_empty() {
                let _ = base32_decode(trimmed)?;
                existing.encrypted_secret = vault.encrypt_secret(&trimmed.to_uppercase())?;
            }
        }
        existing.label = label;
        existing.issuer = input.issuer.trim().to_string();
        existing.account = input.account.trim().to_string();
        existing.group = input.group.trim().to_string();
        existing.kind = input.kind;
        existing.algorithm = input.algorithm;
        existing.digits = digits;
        existing.period = period;
        existing.counter = input.counter;
        existing.updated_at = now;
        existing.clone()
    } else {
        let raw_secret = input
            .secret
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Base32 secret is required for a new 2FA entry".to_string())?;
        let _ = base32_decode(&raw_secret)?;
        let encrypted_secret = vault.encrypt_secret(&raw_secret.to_uppercase())?;
        let item = TotpEntryStored {
            id,
            label,
            issuer: input.issuer.trim().to_string(),
            account: input.account.trim().to_string(),
            group: input.group.trim().to_string(),
            kind: input.kind,
            algorithm: input.algorithm,
            digits,
            period,
            counter: input.counter,
            encrypted_secret,
            created_at: now,
            updated_at: now,
        };
        entries.push(item.clone());
        item
    };

    save_totp_entries_raw(&vault, &entries)?;
    Ok(TotpEntrySummary {
        id: stored.id,
        label: stored.label,
        issuer: stored.issuer,
        account: stored.account,
        group: stored.group,
        kind: stored.kind,
        algorithm: stored.algorithm,
        digits: stored.digits,
        period: stored.period,
        counter: stored.counter,
        created_at: stored.created_at,
        updated_at: stored.updated_at,
    })
}

#[tauri::command]
pub fn totp_delete_entry(vault: State<'_, VaultManager>, id: String) -> Result<(), String> {
    let mut entries = load_totp_entries_raw(&vault);
    entries.retain(|e| e.id != id);
    save_totp_entries_raw(&vault, &entries)
}

#[tauri::command]
pub fn totp_increment_hotp_counter(
    vault: State<'_, VaultManager>,
    id: String,
) -> Result<TotpLiveCode, String> {
    let mut entries = load_totp_entries_raw(&vault);
    let entry = entries
        .iter_mut()
        .find(|e| e.id == id)
        .ok_or_else(|| format!("2FA entry '{}' not found", id))?;
    if entry.kind == OtpKind::Hotp {
        entry.counter = entry.counter.saturating_add(1);
        entry.updated_at = Utc::now().timestamp();
    }
    let counter = entry.counter;
    let algo = entry.algorithm.clone();
    let digits = entry.digits;
    let enc = entry.encrypted_secret.clone();
    save_totp_entries_raw(&vault, &entries)?;

    let secret_b32 = vault.decrypt_secret(&enc)?;
    let secret_bytes = base32_decode(&secret_b32)?;
    let code = compute_hotp_raw(&secret_bytes, counter, &algo, digits)?;
    Ok(TotpLiveCode {
        id,
        code,
        remaining_seconds: 0,
        period: 0,
    })
}

#[tauri::command]
pub fn totp_parse_uri(uri: String) -> Result<Vec<ParsedOtpDraft>, String> {
    parse_otp_uris(&uri)
}

#[tauri::command]
pub fn totp_preview_secret(
    secret: String,
    kind: Option<OtpKind>,
    algorithm: Option<OtpAlgorithm>,
    digits: Option<u32>,
    period: Option<u64>,
    counter: Option<u64>,
) -> Result<TotpLiveCode, String> {
    let secret_bytes = base32_decode(&secret)?;
    let algo = algorithm.unwrap_or_default();
    let d = digits.unwrap_or(6);
    match kind.unwrap_or_default() {
        OtpKind::Hotp => {
            let code = compute_hotp_raw(&secret_bytes, counter.unwrap_or(0), &algo, d)?;
            Ok(TotpLiveCode {
                id: "preview".to_string(),
                code,
                remaining_seconds: 0,
                period: 0,
            })
        }
        OtpKind::Totp => {
            let p = period.unwrap_or(30).clamp(5, 300);
            let (code, rem) = compute_totp_at(&secret_bytes, current_unix_secs(), p, &algo, d)?;
            Ok(TotpLiveCode {
                id: "preview".to_string(),
                code,
                remaining_seconds: rem,
                period: p,
            })
        }
    }
}

#[tauri::command]
pub fn totp_generate_codes(vault: State<'_, VaultManager>) -> Result<Vec<TotpLiveCode>, String> {
    let entries = load_totp_entries_raw(&vault);
    let now = current_unix_secs();
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        let secret_b32 = vault.decrypt_secret(&entry.encrypted_secret)?;
        let secret_bytes = base32_decode(&secret_b32)?;
        match entry.kind {
            OtpKind::Hotp => {
                let code =
                    compute_hotp_raw(&secret_bytes, entry.counter, &entry.algorithm, entry.digits)?;
                out.push(TotpLiveCode {
                    id: entry.id,
                    code,
                    remaining_seconds: 0,
                    period: 0,
                });
            }
            OtpKind::Totp => {
                let (code, rem) = compute_totp_at(
                    &secret_bytes,
                    now,
                    entry.period.max(1),
                    &entry.algorithm,
                    entry.digits,
                )?;
                out.push(TotpLiveCode {
                    id: entry.id,
                    code,
                    remaining_seconds: rem,
                    period: entry.period.max(1),
                });
            }
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn totp_generate_single_code(
    vault: State<'_, VaultManager>,
    id: String,
    wait_if_expiring_under_secs: Option<u64>,
) -> Result<TotpLiveCode, String> {
    let vm = vault.inner().clone();
    let wait_secs = wait_if_expiring_under_secs.unwrap_or(0).min(10);
    tokio::task::spawn_blocking(move || generate_code_for_entry(&vm, &id, wait_secs))
        .await
        .map_err(|e| format!("TOTP worker join error: {}", e))?
}

#[tauri::command]
pub fn totp_export_portable(vault: State<'_, VaultManager>) -> Result<Vec<TotpEntryPortable>, String> {
    let entries = load_totp_entries_raw(&vault);
    let mut out = Vec::with_capacity(entries.len());
    for e in entries {
        let secret = vault.decrypt_secret(&e.encrypted_secret)?;
        out.push(TotpEntryPortable {
            id: e.id,
            label: e.label,
            issuer: e.issuer,
            account: e.account,
            group: e.group,
            kind: e.kind,
            algorithm: e.algorithm,
            digits: e.digits,
            period: e.period,
            counter: e.counter,
            secret,
            created_at: e.created_at,
            updated_at: e.updated_at,
        });
    }
    Ok(out)
}

#[tauri::command]
pub fn totp_import_portable(
    vault: State<'_, VaultManager>,
    entries: Vec<TotpEntryPortable>,
    replace: Option<bool>,
) -> Result<usize, String> {
    let mut map: HashMap<String, TotpEntryStored> = if replace.unwrap_or(false) {
        HashMap::new()
    } else {
        load_totp_entries_raw(&vault)
            .into_iter()
            .map(|e| (e.id.clone(), e))
            .collect()
    };

    let mut count = 0usize;
    for item in entries {
        if base32_decode(&item.secret).is_err() {
            continue;
        }
        let enc = vault.encrypt_secret(&item.secret.to_uppercase())?;
        map.insert(
            item.id.clone(),
            TotpEntryStored {
                id: item.id,
                label: item.label,
                issuer: item.issuer,
                account: item.account,
                group: item.group,
                kind: item.kind,
                algorithm: item.algorithm,
                digits: if item.digits == 8 { 8 } else { 6 },
                period: item.period.clamp(5, 300),
                counter: item.counter,
                encrypted_secret: enc,
                created_at: item.created_at,
                updated_at: item.updated_at,
            },
        );
        count += 1;
    }

    let mut list: Vec<TotpEntryStored> = map.into_values().collect();
    list.sort_by_key(|e| e.created_at);
    save_totp_entries_raw(&vault, &list)?;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_rfc6238_official_vectors() {
        let seed_sha1 = b"12345678901234567890";
        let seed_sha256 = b"12345678901234567890123456789012";
        let seed_sha512 = b"1234567890123456789012345678901234567890123456789012345678901234";

        assert_eq!(compute_totp_at(seed_sha1, 59, 30, &OtpAlgorithm::Sha1, 8).unwrap().0, "94287082");
        assert_eq!(compute_totp_at(seed_sha256, 59, 30, &OtpAlgorithm::Sha256, 8).unwrap().0, "46119246");
        assert_eq!(compute_totp_at(seed_sha512, 59, 30, &OtpAlgorithm::Sha512, 8).unwrap().0, "90693936");

        assert_eq!(compute_totp_at(seed_sha1, 1111111109, 30, &OtpAlgorithm::Sha1, 8).unwrap().0, "07081804");
        assert_eq!(compute_totp_at(seed_sha256, 1111111109, 30, &OtpAlgorithm::Sha256, 8).unwrap().0, "68084774");
        assert_eq!(compute_totp_at(seed_sha512, 1111111109, 30, &OtpAlgorithm::Sha512, 8).unwrap().0, "25091201");

        assert_eq!(compute_totp_at(seed_sha1, 1234567890, 30, &OtpAlgorithm::Sha1, 8).unwrap().0, "89005924");
    }

    #[test]
    fn test_base32_roundtrip() {
        let orig = b"Hello-AITerminal-2FA!";
        let b32 = base32_encode(orig);
        let decoded = base32_decode(&b32).unwrap();
        assert_eq!(decoded, orig);
    }

    #[test]
    fn test_otpauth_uri_parsing() {
        let uri = "otpauth://totp/JumpServer:alice%40corp.com?secret=JBSWY3DPEHPK3PXP&issuer=JumpServer&digits=6&period=30";
        let list = parse_otp_uris(uri).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].issuer, "JumpServer");
        assert_eq!(list[0].account, "alice@corp.com");
        assert_eq!(list[0].secret, "JBSWY3DPEHPK3PXP");
        assert_eq!(list[0].digits, 6);
        assert_eq!(list[0].period, 30);
    }

    #[test]
    fn test_google_migration_protobuf_parsing() {
        // Construct a valid MigrationPayload with 1 OtpParameters:
        // secret = b"1234567890", name = "ops@bastion", issuer = "DAS-Bastion", algo=1(SHA1), digits=1(6), type=2(TOTP)
        let mut inner = Vec::new();
        // field 1: secret
        inner.push((1 << 3) | 2);
        inner.push(10);
        inner.extend_from_slice(b"1234567890");
        // field 2: name
        inner.push((2 << 3) | 2);
        inner.push(11);
        inner.extend_from_slice(b"ops@bastion");
        // field 3: issuer
        inner.push((3 << 3) | 2);
        inner.push(11);
        inner.extend_from_slice(b"DAS-Bastion");
        // field 4: algo=1
        inner.push((4 << 3) | 0);
        inner.push(1);
        // field 5: digits=1 (6 digits)
        inner.push((5 << 3) | 0);
        inner.push(1);
        // field 6: type=2 (TOTP)
        inner.push((6 << 3) | 0);
        inner.push(2);

        let mut outer = Vec::new();
        outer.push((1 << 3) | 2);
        outer.push(inner.len() as u8);
        outer.extend_from_slice(&inner);

        let data = BASE64.encode(&outer).replace('+', "%2B").replace('/', "%2F").replace('=', "%3D");
        let uri = format!("otpauth-migration://offline?data={}", data);
        let parsed = parse_otp_uris(&uri).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].issuer, "DAS-Bastion");
        assert_eq!(parsed[0].account, "ops@bastion");
        assert_eq!(base32_decode(&parsed[0].secret).unwrap(), b"1234567890");
    }

    #[test]
    fn test_plain_base32_and_batch_secret_parsing() {
        let bare = parse_otp_uris("JBSW Y3DP EHPK 3PXP").unwrap();
        assert_eq!(bare.len(), 1);
        assert_eq!(bare[0].secret, "JBSWY3DPEHPK3PXP");

        let batch = parse_otp_uris(
            "安恒堡垒机: JBSWY3DPEHPK3PXP\nJumpServer,ops@corp,JBSWY3DPEHPK3PXQ\n",
        )
        .unwrap();
        assert_eq!(batch.len(), 2);
        assert_eq!(batch[0].label, "安恒堡垒机");
        assert_eq!(batch[1].issuer, "JumpServer");
        assert_eq!(batch[1].account, "ops@corp");
    }

    #[test]
    fn test_google_authenticator_qr_url_and_console_output_parsing() {
        // Exact format emitted by Linux `google-authenticator` when libqrencode is unavailable
        let qr_url = "https://www.google.com/chart?chs=200x200&chld=M|0&cht=qr&chl=otpauth://totp/root@ks%3Fsecret%3DJBSWY3DPEHPK3PXP%26issuer%3Dks";
        let single = parse_otp_uris(qr_url).unwrap();
        assert_eq!(single.len(), 1);
        assert_eq!(single[0].issuer, "ks");
        assert_eq!(single[0].account, "root@ks");
        assert_eq!(single[0].secret, "JBSWY3DPEHPK3PXP");

        // Wrapped across lines from narrow terminal copy
        let wrapped = "https://www.google.com/chart?\nchs=200x200&chld=M|0&cht=qr&chl=otpauth://totp/root@ks%3Fsecret%3DJBSWY3DPEHPK3PXP%26issuer%3Dks";
        let parsed_wrapped = parse_otp_uris(wrapped).unwrap();
        assert_eq!(parsed_wrapped.len(), 1);
        assert_eq!(parsed_wrapped[0].secret, "JBSWY3DPEHPK3PXP");

        // Whole google-authenticator terminal block should deduplicate the secret line cleanly
        let full_console = "\
Warning: pasting the following URL into your browser exposes the OTP secret to Google:\n\
  https://www.google.com/chart?chs=200x200&chld=M|0&cht=qr&chl=otpauth://totp/root@ks%3Fsecret%3DJBSWY3DPEHPK3PXP%26issuer%3Dks\n\
Your new secret key is: JBSWY3DPEHPK3PXP\n\
Enter code from app (-1 to skip):\n";
        let deduped = parse_otp_uris(full_console).unwrap();
        assert_eq!(deduped.len(), 1);
        assert_eq!(deduped[0].issuer, "ks");
        assert_eq!(deduped[0].account, "root@ks");
        assert_eq!(deduped[0].secret, "JBSWY3DPEHPK3PXP");
    }

    #[test]
    fn totp_target_cooldown_tracks_consumed_step_and_normalizes_key() {
        let key = build_totp_target_key(Some(" 10.0.2.200 "), Some(22), Some(" ROOT "));
        assert_eq!(key, "root@10.0.2.200:22");
        assert_eq!(build_totp_target_key(None, Some(22), Some("root")), "");

        let unique_key = build_totp_target_key(Some("ut-cooldown.local"), Some(2222), Some("ops"));
        assert_eq!(totp_target_cooldown_remaining_secs(&unique_key, 30), 0);

        record_totp_step_consumed(&unique_key, 30, "654321");
        let remaining = totp_target_cooldown_remaining_secs(&unique_key, 30);
        assert!(
            remaining >= 1 && remaining <= 30,
            "expected cooldown remaining in 1..=30s, got {}",
            remaining
        );
    }
}
