//! Cross-platform encrypted credential vault & managed SSH key store.
//!
//! Security model:
//! - A random 256-bit Data Encryption Key (DEK) encrypts all local secrets (`enc:v2:` using AES-256-GCM).
//! - By default (`os_keyring` mode), the DEK is stored in the OS native credential store
//!   (Windows Credential Manager / macOS Keychain / Linux Secret Service) for zero-friction unlock.
//! - Users may optionally enable `master_password` mode, which wraps the DEK with a
//!   PBKDF2-HMAC-SHA256 (120,000 iterations) KEK and clears the DEK from the OS keyring.
//! - If an OS keyring is unavailable (e.g. minimal Linux or mobile targets), a restricted `0600`
//!   device key file is used as fallback so the application never fails to start.
//! - Cross-platform cloud sync decrypts secrets in memory while unlocked and re-encrypts the entire
//!   snapshot using the user's cross-platform sync passphrase (PBKDF2 + AES-256-GCM).

use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use chrono::Utc;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::State;

pub const ENC_V2_PREFIX: &str = "enc:v2:";
pub const ENC_V1_PREFIX: &str = "enc:v1:";
#[cfg(all(not(any(target_os = "android", target_os = "ios")), not(test)))]
const KEYRING_SERVICE: &str = "com.baiyong.aiterminal.vault";
#[cfg(all(not(any(target_os = "android", target_os = "ios")), not(test)))]
const KEYRING_USER: &str = "master_dek_v1";
const PBKDF2_ITERATIONS: u32 = 120_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum VaultMode {
    OsKeyring,
    MasterPassword,
    LocalKey,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultMeta {
    pub version: u32,
    pub mode: VaultMode,
    pub kdf_salt_b64: Option<String>,
    pub kdf_iterations: u32,
    pub wrapped_dek_b64: Option<String>,
    #[serde(default)]
    pub auto_lock_minutes: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatus {
    pub mode: VaultMode,
    pub unlocked: bool,
    pub keyring_available: bool,
    pub auto_lock_minutes: u32,
    pub managed_keys_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedSshKeyStored {
    pub id: String,
    pub name: String,
    pub key_type: String,
    pub fingerprint: String,
    pub has_passphrase: bool,
    pub encrypted_private_key: String,
    pub encrypted_passphrase: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedSshKeySummary {
    pub id: String,
    pub name: String,
    pub key_type: String,
    pub fingerprint: String,
    pub has_passphrase: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedSshKeyPortable {
    pub id: String,
    pub name: String,
    pub key_type: String,
    pub fingerprint: String,
    pub private_key: String,
    pub passphrase: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveManagedSshKeyInput {
    pub id: Option<String>,
    pub name: String,
    pub private_key: String,
    pub passphrase: Option<String>,
}

struct VaultInner {
    dir: PathBuf,
    meta: VaultMeta,
    dek: Option<[u8; 32]>,
    keyring_available: bool,
    last_activity: Instant,
}

#[derive(Clone)]
pub struct VaultManager {
    inner: Arc<Mutex<VaultInner>>,
}

/// Returns the platform-appropriate vault storage directory.
pub fn get_vault_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .or_else(|_| std::env::var("USERPROFILE").map(|p| PathBuf::from(p).join(".aiterminal")))
        .unwrap_or_else(|_| std::env::temp_dir());

    #[cfg(target_os = "macos")]
    let base = std::env::var("HOME")
        .map(|h| PathBuf::from(h).join("Library").join("Application Support"))
        .unwrap_or_else(|_| std::env::temp_dir());

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let base = std::env::var("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|_| std::env::var("HOME").map(|h| PathBuf::from(h).join(".config")))
        .unwrap_or_else(|_| std::env::temp_dir());

    let dir = base.join("AITerminal").join("vault");
    let _ = std::fs::create_dir_all(&dir);
    restrict_dir_permissions(&dir);
    dir
}

#[cfg(unix)]
fn restrict_dir_permissions(path: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
}

#[cfg(not(unix))]
fn restrict_dir_permissions(_path: &std::path::Path) {}

#[cfg(unix)]
pub fn restrict_file_permissions(path: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
pub fn restrict_file_permissions(_path: &std::path::Path) {}

/// Strictly narrows permissions on materialized SSH private key files so OpenSSH `-i` accepts them.
#[cfg(target_os = "windows")]
pub fn restrict_ssh_key_permissions(path: &std::path::Path) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let principal = match (std::env::var("USERDOMAIN"), std::env::var("USERNAME")) {
        (Ok(dom), Ok(user)) if !dom.trim().is_empty() && !user.trim().is_empty() => {
            format!("{}\\{}", dom.trim(), user.trim())
        }
        (_, Ok(user)) if !user.trim().is_empty() => user.trim().to_string(),
        _ => return,
    };
    let _ = std::process::Command::new("icacls")
        .arg(path)
        .arg("/inheritance:r")
        .arg("/grant:r")
        .arg(format!("{}:(F)", principal))
        .creation_flags(CREATE_NO_WINDOW)
        .output();
}

#[cfg(not(target_os = "windows"))]
pub fn restrict_ssh_key_permissions(path: &std::path::Path) {
    restrict_file_permissions(path);
}

#[cfg(all(not(any(target_os = "android", target_os = "ios")), not(test)))]
fn keyring_get_dek() -> Result<Option<[u8; 32]>, String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER)
        .map_err(|e| format!("Keyring init failed: {}", e))?;
    match entry.get_password() {
        Ok(b64) => {
            let raw = BASE64
                .decode(b64.trim())
                .map_err(|e| format!("Invalid keyring DEK encoding: {}", e))?;
            if raw.len() != 32 {
                return Err("Invalid keyring DEK length".to_string());
            }
            let mut key = [0u8; 32];
            key.copy_from_slice(&raw);
            Ok(Some(key))
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("Keyring read failed: {}", e)),
    }
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
fn keyring_get_dek() -> Result<Option<[u8; 32]>, String> {
    Err("OS keyring disabled in unit tests / mobile target".to_string())
}

#[cfg(all(not(any(target_os = "android", target_os = "ios")), not(test)))]
fn keyring_set_dek(dek: &[u8; 32]) -> Result<(), String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER)
        .map_err(|e| format!("Keyring init failed: {}", e))?;
    entry
        .set_password(&BASE64.encode(dek))
        .map_err(|e| format!("Keyring write failed: {}", e))
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
fn keyring_set_dek(_dek: &[u8; 32]) -> Result<(), String> {
    Err("OS keyring disabled in unit tests / mobile target".to_string())
}

#[cfg(all(not(any(target_os = "android", target_os = "ios")), not(test)))]
fn keyring_delete_dek() {
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER) {
        let _ = entry.delete_credential();
    }
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
fn keyring_delete_dek() {}

fn generate_random_key() -> [u8; 32] {
    let mut key = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut key);
    key
}

fn generate_random_bytes<const N: usize>() -> [u8; N] {
    let mut buf = [0u8; N];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    buf
}

fn derive_kek(password: &str, salt: &[u8], iterations: u32) -> [u8; 32] {
    let mut out = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<Sha256>(password.as_bytes(), salt, iterations.max(10_000), &mut out);
    out
}

pub fn aes_gcm_encrypt_bytes(key: &[u8; 32], plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| format!("Cipher init error: {}", e))?;
    let nonce_bytes = generate_random_bytes::<12>();
    let nonce = Nonce::from_slice(&nonce_bytes);
    let mut ct = cipher
        .encrypt(nonce, plaintext)
        .map_err(|e| format!("AES-GCM encryption error: {}", e))?;
    let mut out = Vec::with_capacity(12 + ct.len());
    out.extend_from_slice(&nonce_bytes);
    out.append(&mut ct);
    Ok(out)
}

pub fn aes_gcm_decrypt_bytes(key: &[u8; 32], blob: &[u8]) -> Result<Vec<u8>, String> {
    if blob.len() < 12 + 16 {
        return Err("Ciphertext payload too short".to_string());
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| format!("Cipher init error: {}", e))?;
    let nonce = Nonce::from_slice(&blob[..12]);
    cipher
        .decrypt(nonce, &blob[12..])
        .map_err(|_| "Decryption failed (invalid key or corrupted ciphertext)".to_string())
}

pub fn encrypt_with_key(key: &[u8; 32], plaintext: &str) -> Result<String, String> {
    if plaintext.is_empty() {
        return Ok(String::new());
    }
    let blob = aes_gcm_encrypt_bytes(key, plaintext.as_bytes())?;
    Ok(format!("{}{}", ENC_V2_PREFIX, BASE64.encode(blob)))
}

pub fn decrypt_with_key(key: &[u8; 32], ciphertext: &str) -> Result<String, String> {
    if ciphertext.is_empty() {
        return Ok(String::new());
    }
    if let Some(rest) = ciphertext.strip_prefix(ENC_V2_PREFIX) {
        let blob = BASE64
            .decode(rest.trim())
            .map_err(|e| format!("Invalid enc:v2 base64: {}", e))?;
        let plain = aes_gcm_decrypt_bytes(key, &blob)?;
        return String::from_utf8(plain).map_err(|e| format!("Invalid UTF-8 plaintext: {}", e));
    }
    if let Some(rest) = ciphertext.strip_prefix(ENC_V1_PREFIX) {
        return decode_legacy_v1(rest);
    }
    Ok(ciphertext.to_string())
}

/// Backward-compatible decoder for legacy `enc:v1:` XOR-obfuscated secrets.
pub fn decode_legacy_v1(b64_payload: &str) -> Result<String, String> {
    let raw = BASE64
        .decode(b64_payload.trim())
        .map_err(|e| format!("Invalid legacy enc:v1 base64: {}", e))?;
    let mut uri_encoded = Vec::with_capacity(raw.len());
    for (i, b) in raw.iter().enumerate() {
        let mask = 0x5au8.wrapping_add((i % 7) as u8);
        uri_encoded.push(b ^ mask);
    }
    let uri_str = String::from_utf8(uri_encoded)
        .map_err(|e| format!("Invalid legacy enc:v1 UTF-8: {}", e))?;
    percent_decode_uri_component(&uri_str)
}

fn percent_decode_uri_component(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3])
                .map_err(|_| "Invalid percent escape".to_string())?;
            if let Ok(val) = u8::from_str_radix(hex, 16) {
                out.push(val);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).map_err(|e| format!("Invalid percent-decoded UTF-8: {}", e))
}

fn read_local_keyfile(dir: &std::path::Path) -> Option<[u8; 32]> {
    let path = dir.join("device.key");
    let text = std::fs::read_to_string(path).ok()?;
    let raw = BASE64.decode(text.trim()).ok()?;
    if raw.len() != 32 {
        return None;
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(&raw);
    Some(key)
}

fn write_local_keyfile(dir: &std::path::Path, key: &[u8; 32]) -> Result<(), String> {
    let path = dir.join("device.key");
    std::fs::write(&path, BASE64.encode(key))
        .map_err(|e| format!("Failed writing local device key: {}", e))?;
    restrict_file_permissions(&path);
    Ok(())
}

fn remove_local_keyfile(dir: &std::path::Path) {
    let _ = std::fs::remove_file(dir.join("device.key"));
}

fn save_meta(dir: &std::path::Path, meta: &VaultMeta) -> Result<(), String> {
    let path = dir.join("vault_meta.json");
    let json = serde_json::to_string_pretty(meta)
        .map_err(|e| format!("Failed serializing vault meta: {}", e))?;
    std::fs::write(&path, json).map_err(|e| format!("Failed writing vault meta: {}", e))?;
    restrict_file_permissions(&path);
    Ok(())
}

fn load_meta(dir: &std::path::Path) -> Option<VaultMeta> {
    let path = dir.join("vault_meta.json");
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn detect_key_type_and_fingerprint(private_key: &str) -> (String, String) {
    let trimmed = private_key.trim();
    let key_type = if trimmed.contains("OPENSSH PRIVATE KEY") {
        "OpenSSH".to_string()
    } else if trimmed.contains("RSA PRIVATE KEY") {
        "RSA".to_string()
    } else if trimmed.contains("EC PRIVATE KEY") {
        "ECDSA".to_string()
    } else if trimmed.contains("DSA PRIVATE KEY") {
        "DSA".to_string()
    } else if trimmed.contains("PuTTY-User-Key-File") {
        "PuTTY PPK".to_string()
    } else {
        "Private Key".to_string()
    };

    let mut hasher = Sha256::new();
    hasher.update(trimmed.as_bytes());
    let digest = hasher.finalize();
    let fp = format!("SHA256:{}", BASE64.encode(&digest[..18]).trim_end_matches('='));
    (key_type, fp)
}

impl Default for VaultManager {
    fn default() -> Self {
        Self::new()
    }
}

impl VaultManager {
    pub fn new() -> Self {
        Self::with_dir(get_vault_dir())
    }

    pub fn with_dir(dir: PathBuf) -> Self {
        let _ = std::fs::create_dir_all(&dir);
        restrict_dir_permissions(&dir);

        let existing_meta = load_meta(&dir);
        let (meta, dek, keyring_available) = match existing_meta {
            Some(m) if m.mode == VaultMode::MasterPassword => {
                // Locked until user enters master password
                let kr_ok = keyring_get_dek().is_ok();
                (m, None, kr_ok)
            }
            Some(m) if m.mode == VaultMode::LocalKey => {
                let key = read_local_keyfile(&dir).unwrap_or_else(|| {
                    let k = generate_random_key();
                    let _ = write_local_keyfile(&dir, &k);
                    k
                });
                let kr_ok = keyring_get_dek().is_ok();
                (m, Some(key), kr_ok)
            }
            Some(m) => {
                // OsKeyring mode
                match keyring_get_dek() {
                    Ok(Some(k)) => (m, Some(k), true),
                    Ok(None) => {
                        let k = read_local_keyfile(&dir).unwrap_or_else(generate_random_key);
                        if keyring_set_dek(&k).is_ok() {
                            remove_local_keyfile(&dir);
                            (m, Some(k), true)
                        } else {
                            let _ = write_local_keyfile(&dir, &k);
                            let mut m2 = m;
                            m2.mode = VaultMode::LocalKey;
                            let _ = save_meta(&dir, &m2);
                            (m2, Some(k), false)
                        }
                    }
                    Err(_) => {
                        let k = read_local_keyfile(&dir).unwrap_or_else(|| {
                            let new_k = generate_random_key();
                            let _ = write_local_keyfile(&dir, &new_k);
                            new_k
                        });
                        let mut m2 = m;
                        m2.mode = VaultMode::LocalKey;
                        let _ = save_meta(&dir, &m2);
                        (m2, Some(k), false)
                    }
                }
            }
            None => {
                // First-time initialization: prefer OS Keyring, fallback cleanly to LocalKey
                let key = generate_random_key();
                if keyring_set_dek(&key).is_ok() {
                    let m = VaultMeta {
                        version: 1,
                        mode: VaultMode::OsKeyring,
                        kdf_salt_b64: None,
                        kdf_iterations: PBKDF2_ITERATIONS,
                        wrapped_dek_b64: None,
                        auto_lock_minutes: 0,
                    };
                    let _ = save_meta(&dir, &m);
                    (m, Some(key), true)
                } else {
                    let _ = write_local_keyfile(&dir, &key);
                    let m = VaultMeta {
                        version: 1,
                        mode: VaultMode::LocalKey,
                        kdf_salt_b64: None,
                        kdf_iterations: PBKDF2_ITERATIONS,
                        wrapped_dek_b64: None,
                        auto_lock_minutes: 0,
                    };
                    let _ = save_meta(&dir, &m);
                    (m, Some(key), false)
                }
            }
        };

        VaultManager {
            inner: Arc::new(Mutex::new(VaultInner {
                dir,
                meta,
                dek,
                keyring_available,
                last_activity: Instant::now(),
            })),
        }
    }

    pub fn dir(&self) -> PathBuf {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).dir.clone()
    }

    fn check_auto_lock(guard: &mut VaultInner) {
        if guard.meta.mode == VaultMode::MasterPassword
            && guard.meta.auto_lock_minutes > 0
            && guard.dek.is_some()
        {
            let elapsed_secs = guard.last_activity.elapsed().as_secs();
            if elapsed_secs >= (guard.meta.auto_lock_minutes as u64) * 60 {
                guard.dek = None;
            }
        }
    }

    fn require_dek(&self) -> Result<[u8; 32], String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        Self::check_auto_lock(&mut guard);
        if let Some(dek) = guard.dek {
            guard.last_activity = Instant::now();
            Ok(dek)
        } else {
            Err("VAULT_LOCKED: Credential vault is locked. Please unlock with your master password.".to_string())
        }
    }

    pub fn get_status(&self) -> VaultStatus {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        Self::check_auto_lock(&mut guard);
        let keys_count = Self::load_managed_keys_raw(&guard.dir).len();
        VaultStatus {
            mode: guard.meta.mode.clone(),
            unlocked: guard.dek.is_some(),
            keyring_available: guard.keyring_available,
            auto_lock_minutes: guard.meta.auto_lock_minutes,
            managed_keys_count: keys_count,
        }
    }

    pub fn encrypt_secret(&self, plaintext: &str) -> Result<String, String> {
        if plaintext.is_empty() || plaintext.starts_with(ENC_V2_PREFIX) {
            return Ok(plaintext.to_string());
        }
        let dek = self.require_dek()?;
        encrypt_with_key(&dek, plaintext)
    }

    pub fn decrypt_secret(&self, ciphertext: &str) -> Result<String, String> {
        if ciphertext.is_empty() {
            return Ok(String::new());
        }
        if let Some(rest) = ciphertext.strip_prefix(ENC_V1_PREFIX) {
            return decode_legacy_v1(rest);
        }
        if !ciphertext.starts_with(ENC_V2_PREFIX) {
            return Ok(ciphertext.to_string());
        }
        let dek = self.require_dek()?;
        decrypt_with_key(&dek, ciphertext)
    }

    pub fn encrypt_batch(&self, values: Vec<String>) -> Result<Vec<String>, String> {
        let dek = self.require_dek()?;
        values
            .into_iter()
            .map(|v| {
                if v.is_empty() || v.starts_with(ENC_V2_PREFIX) {
                    Ok(v)
                } else {
                    encrypt_with_key(&dek, &v)
                }
            })
            .collect()
    }

    pub fn decrypt_batch(&self, values: Vec<String>) -> Result<Vec<String>, String> {
        let mut need_dek = false;
        for v in &values {
            if v.starts_with(ENC_V2_PREFIX) {
                need_dek = true;
                break;
            }
        }
        let dek = if need_dek { Some(self.require_dek()?) } else { None };
        Ok(values
            .into_iter()
            .map(|v| {
                if v.is_empty() {
                    String::new()
                } else if let Some(rest) = v.strip_prefix(ENC_V1_PREFIX) {
                    decode_legacy_v1(rest).unwrap_or_default()
                } else if v.starts_with(ENC_V2_PREFIX) {
                    let Some(k) = dek.as_ref() else {
                        return String::new();
                    };
                    match decrypt_with_key(k, &v) {
                        Ok(plain) => plain,
                        Err(err) => {
                            eprintln!("[Vault] Skipping unreadable enc:v2 secret in batch: {}", err);
                            String::new()
                        }
                    }
                } else {
                    v
                }
            })
            .collect())
    }

    pub fn unlock_with_master_password(&self, password: &str) -> Result<VaultStatus, String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.meta.mode != VaultMode::MasterPassword {
            return Ok(VaultStatus {
                mode: guard.meta.mode.clone(),
                unlocked: guard.dek.is_some(),
                keyring_available: guard.keyring_available,
                auto_lock_minutes: guard.meta.auto_lock_minutes,
                managed_keys_count: Self::load_managed_keys_raw(&guard.dir).len(),
            });
        }
        let salt_b64 = guard
            .meta
            .kdf_salt_b64
            .as_deref()
            .ok_or_else(|| "Vault metadata missing KDF salt".to_string())?;
        let wrapped_b64 = guard
            .meta
            .wrapped_dek_b64
            .as_deref()
            .ok_or_else(|| "Vault metadata missing wrapped DEK".to_string())?;
        let salt = BASE64
            .decode(salt_b64)
            .map_err(|e| format!("Invalid salt base64: {}", e))?;
        let wrapped = BASE64
            .decode(wrapped_b64)
            .map_err(|e| format!("Invalid wrapped DEK base64: {}", e))?;
        let kek = derive_kek(password, &salt, guard.meta.kdf_iterations);
        let raw_dek = aes_gcm_decrypt_bytes(&kek, &wrapped)
            .map_err(|_| "Incorrect master password".to_string())?;
        if raw_dek.len() != 32 {
            return Err("Corrupted DEK length".to_string());
        }
        let mut dek = [0u8; 32];
        dek.copy_from_slice(&raw_dek);
        guard.dek = Some(dek);
        guard.last_activity = Instant::now();
        Ok(VaultStatus {
            mode: guard.meta.mode.clone(),
            unlocked: true,
            keyring_available: guard.keyring_available,
            auto_lock_minutes: guard.meta.auto_lock_minutes,
            managed_keys_count: Self::load_managed_keys_raw(&guard.dir).len(),
        })
    }

    pub fn lock_now(&self) -> VaultStatus {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.meta.mode == VaultMode::MasterPassword {
            guard.dek = None;
        }
        VaultStatus {
            mode: guard.meta.mode.clone(),
            unlocked: guard.dek.is_some(),
            keyring_available: guard.keyring_available,
            auto_lock_minutes: guard.meta.auto_lock_minutes,
            managed_keys_count: Self::load_managed_keys_raw(&guard.dir).len(),
        }
    }

    /// Enables or updates Master Password protection while preserving the existing DEK.
    pub fn set_master_password(
        &self,
        new_password: &str,
        auto_lock_minutes: u32,
    ) -> Result<VaultStatus, String> {
        if new_password.trim().len() < 6 {
            return Err("Master password must be at least 6 characters".to_string());
        }
        let dek = self.require_dek()?;
        let salt = generate_random_bytes::<16>();
        let kek = derive_kek(new_password, &salt, PBKDF2_ITERATIONS);
        let wrapped = aes_gcm_encrypt_bytes(&kek, &dek)?;

        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let was_os_keyring = guard.meta.mode == VaultMode::OsKeyring;
        guard.meta.mode = VaultMode::MasterPassword;
        guard.meta.kdf_salt_b64 = Some(BASE64.encode(salt));
        guard.meta.kdf_iterations = PBKDF2_ITERATIONS;
        guard.meta.wrapped_dek_b64 = Some(BASE64.encode(wrapped));
        guard.meta.auto_lock_minutes = auto_lock_minutes;
        save_meta(&guard.dir, &guard.meta)?;

        // Remove plaintext DEK from OS keyring (only when previously stored there) & local keyfile
        if was_os_keyring {
            keyring_delete_dek();
        }
        remove_local_keyfile(&guard.dir);
        guard.last_activity = Instant::now();

        Ok(VaultStatus {
            mode: guard.meta.mode.clone(),
            unlocked: true,
            keyring_available: guard.keyring_available,
            auto_lock_minutes: guard.meta.auto_lock_minutes,
            managed_keys_count: Self::load_managed_keys_raw(&guard.dir).len(),
        })
    }

    /// Disables Master Password protection and restores zero-friction OS Keyring (or LocalKey fallback).
    pub fn disable_master_password(&self) -> Result<VaultStatus, String> {
        let dek = self.require_dek()?;
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if keyring_set_dek(&dek).is_ok() {
            remove_local_keyfile(&guard.dir);
            guard.meta.mode = VaultMode::OsKeyring;
            guard.keyring_available = true;
        } else {
            write_local_keyfile(&guard.dir, &dek)?;
            guard.meta.mode = VaultMode::LocalKey;
            guard.keyring_available = false;
        }
        guard.meta.kdf_salt_b64 = None;
        guard.meta.wrapped_dek_b64 = None;
        guard.meta.auto_lock_minutes = 0;
        save_meta(&guard.dir, &guard.meta)?;

        Ok(VaultStatus {
            mode: guard.meta.mode.clone(),
            unlocked: true,
            keyring_available: guard.keyring_available,
            auto_lock_minutes: 0,
            managed_keys_count: Self::load_managed_keys_raw(&guard.dir).len(),
        })
    }

    // ==================== Managed SSH Keys ====================

    fn managed_keys_path(dir: &std::path::Path) -> PathBuf {
        dir.join("managed_ssh_keys.json")
    }

    fn load_managed_keys_raw(dir: &std::path::Path) -> Vec<ManagedSshKeyStored> {
        let path = Self::managed_keys_path(dir);
        let Ok(text) = std::fs::read_to_string(path) else {
            return Vec::new();
        };
        serde_json::from_str(&text).unwrap_or_default()
    }

    fn save_managed_keys_raw(
        dir: &std::path::Path,
        keys: &[ManagedSshKeyStored],
    ) -> Result<(), String> {
        let path = Self::managed_keys_path(dir);
        let json = serde_json::to_string_pretty(keys)
            .map_err(|e| format!("Failed serializing managed SSH keys: {}", e))?;
        std::fs::write(&path, json)
            .map_err(|e| format!("Failed writing managed SSH keys: {}", e))?;
        restrict_file_permissions(&path);
        Ok(())
    }

    pub fn list_managed_keys(&self) -> Vec<ManagedSshKeySummary> {
        let dir = self.dir();
        Self::load_managed_keys_raw(&dir)
            .into_iter()
            .map(|k| ManagedSshKeySummary {
                id: k.id,
                name: k.name,
                key_type: k.key_type,
                fingerprint: k.fingerprint,
                has_passphrase: k.has_passphrase,
                created_at: k.created_at,
                updated_at: k.updated_at,
            })
            .collect()
    }

    pub fn save_managed_key(
        &self,
        input: SaveManagedSshKeyInput,
    ) -> Result<ManagedSshKeySummary, String> {
        let name = input.name.trim().to_string();
        let private_key = input.private_key.replace("\r\n", "\n");
        if name.is_empty() {
            return Err("Key name is required".to_string());
        }
        if private_key.trim().is_empty() {
            return Err("Private key content is required".to_string());
        }
        let dek = self.require_dek()?;
        let (key_type, fingerprint) = detect_key_type_and_fingerprint(&private_key);
        let normalized_pem = if private_key.ends_with('\n') {
            private_key
        } else {
            format!("{}\n", private_key)
        };
        let encrypted_private_key = encrypt_with_key(&dek, &normalized_pem)?;
        let passphrase_clean = input
            .passphrase
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty());
        let encrypted_passphrase = match passphrase_clean {
            Some(ref p) => Some(encrypt_with_key(&dek, p)?),
            None => None,
        };

        let dir = self.dir();
        let mut keys = Self::load_managed_keys_raw(&dir);
        let now = Utc::now().timestamp();
        let id = input
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("sshkey-{}", uuid::Uuid::new_v4()));

        let stored = if let Some(existing) = keys.iter_mut().find(|k| k.id == id) {
            existing.name = name;
            existing.key_type = key_type;
            existing.fingerprint = fingerprint;
            existing.has_passphrase = encrypted_passphrase.is_some();
            existing.encrypted_private_key = encrypted_private_key;
            existing.encrypted_passphrase = encrypted_passphrase;
            existing.updated_at = now;
            existing.clone()
        } else {
            let item = ManagedSshKeyStored {
                id,
                name,
                key_type,
                fingerprint,
                has_passphrase: encrypted_passphrase.is_some(),
                encrypted_private_key,
                encrypted_passphrase,
                created_at: now,
                updated_at: now,
            };
            keys.push(item.clone());
            item
        };

        Self::save_managed_keys_raw(&dir, &keys)?;
        Ok(ManagedSshKeySummary {
            id: stored.id,
            name: stored.name,
            key_type: stored.key_type,
            fingerprint: stored.fingerprint,
            has_passphrase: stored.has_passphrase,
            created_at: stored.created_at,
            updated_at: stored.updated_at,
        })
    }

    pub fn delete_managed_key(&self, id: &str) -> Result<(), String> {
        let dir = self.dir();
        let mut keys = Self::load_managed_keys_raw(&dir);
        keys.retain(|k| k.id != id);
        Self::save_managed_keys_raw(&dir, &keys)?;
        // Also remove any materialized file
        let mat_path = dir.join("keys_runtime").join(format!("{}.pem", sanitize_key_filename(id)));
        let _ = std::fs::remove_file(mat_path);
        Ok(())
    }

    /// Decrypts a managed SSH key into a restricted-permission runtime file for OpenSSH `-i`.
    pub fn materialize_managed_key_path(&self, id: &str) -> Result<(PathBuf, Option<String>), String> {
        let dek = self.require_dek()?;
        let dir = self.dir();
        let keys = Self::load_managed_keys_raw(&dir);
        let found = keys
            .into_iter()
            .find(|k| k.id == id)
            .ok_or_else(|| format!("Managed SSH key '{}' not found", id))?;

        let plain_key = decrypt_with_key(&dek, &found.encrypted_private_key)?;
        let plain_pass = match found.encrypted_passphrase {
            Some(ref enc) => Some(decrypt_with_key(&dek, enc)?),
            None => None,
        };

        let runtime_dir = dir.join("keys_runtime");
        let _ = std::fs::create_dir_all(&runtime_dir);
        restrict_dir_permissions(&runtime_dir);

        let key_file = runtime_dir.join(format!("{}.pem", sanitize_key_filename(id)));
        std::fs::write(&key_file, plain_key.as_bytes())
            .map_err(|e| format!("Failed writing managed key file: {}", e))?;
        restrict_ssh_key_permissions(&key_file);
        Ok((key_file, plain_pass))
    }

    /// Exports decrypted managed SSH keys for cross-platform encrypted cloud sync envelopes.
    pub fn export_managed_keys_portable(&self) -> Result<Vec<ManagedSshKeyPortable>, String> {
        let dek = self.require_dek()?;
        let dir = self.dir();
        let keys = Self::load_managed_keys_raw(&dir);
        let mut out = Vec::with_capacity(keys.len());
        for k in keys {
            let private_key = decrypt_with_key(&dek, &k.encrypted_private_key)?;
            let passphrase = match k.encrypted_passphrase {
                Some(ref enc) => Some(decrypt_with_key(&dek, enc)?),
                None => None,
            };
            out.push(ManagedSshKeyPortable {
                id: k.id,
                name: k.name,
                key_type: k.key_type,
                fingerprint: k.fingerprint,
                private_key,
                passphrase,
                created_at: k.created_at,
                updated_at: k.updated_at,
            });
        }
        Ok(out)
    }

    /// Imports managed SSH keys from a cross-platform backup/cloud sync snapshot and re-encrypts
    /// them using this device's local DEK.
    pub fn import_managed_keys_portable(
        &self,
        incoming: Vec<ManagedSshKeyPortable>,
        replace: bool,
    ) -> Result<usize, String> {
        let dek = self.require_dek()?;
        let dir = self.dir();
        let mut existing_map: HashMap<String, ManagedSshKeyStored> = if replace {
            HashMap::new()
        } else {
            Self::load_managed_keys_raw(&dir)
                .into_iter()
                .map(|k| (k.id.clone(), k))
                .collect()
        };

        let mut imported = 0usize;
        for item in incoming {
            if item.private_key.trim().is_empty() {
                continue;
            }
            let (key_type, fingerprint) = detect_key_type_and_fingerprint(&item.private_key);
            let encrypted_private_key = encrypt_with_key(&dek, &item.private_key)?;
            let encrypted_passphrase = match item.passphrase.filter(|p| !p.is_empty()) {
                Some(p) => Some(encrypt_with_key(&dek, &p)?),
                None => None,
            };
            let stored = ManagedSshKeyStored {
                id: item.id.clone(),
                name: item.name,
                key_type: if item.key_type.is_empty() {
                    key_type
                } else {
                    item.key_type
                },
                fingerprint: if item.fingerprint.is_empty() {
                    fingerprint
                } else {
                    item.fingerprint
                },
                has_passphrase: encrypted_passphrase.is_some(),
                encrypted_private_key,
                encrypted_passphrase,
                created_at: item.created_at,
                updated_at: item.updated_at,
            };
            existing_map.insert(item.id, stored);
            imported += 1;
        }

        let mut list: Vec<ManagedSshKeyStored> = existing_map.into_values().collect();
        list.sort_by_key(|k| k.created_at);
        Self::save_managed_keys_raw(&dir, &list)?;
        Ok(imported)
    }
}

fn sanitize_key_filename(id: &str) -> String {
    id.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect()
}

/// Normalizes platform home directory paths (`C:\Users\alice\.ssh\id_rsa` or `/Users/alice/.ssh/id_rsa`)
/// into portable `~/.ssh/id_rsa` for cross-platform sync, and expands `~/` back on the target OS.
pub fn expand_portable_key_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        #[cfg(target_os = "windows")]
        let home = std::env::var("USERPROFILE").ok();
        #[cfg(not(target_os = "windows"))]
        let home = std::env::var("HOME").ok();

        if let Some(h) = home {
            return PathBuf::from(h).join(rest).to_string_lossy().to_string();
        }
    }
    trimmed.to_string()
}

// ============================================================================
// Tauri Commands
// ============================================================================

#[tauri::command]
pub fn vault_get_status(state: State<'_, VaultManager>) -> VaultStatus {
    state.get_status()
}

#[tauri::command]
pub fn vault_unlock(
    state: State<'_, VaultManager>,
    password: String,
) -> Result<VaultStatus, String> {
    state.unlock_with_master_password(&password)
}

#[tauri::command]
pub fn vault_lock(state: State<'_, VaultManager>) -> VaultStatus {
    state.lock_now()
}

#[tauri::command]
pub fn vault_set_master_password(
    state: State<'_, VaultManager>,
    password: String,
    auto_lock_minutes: Option<u32>,
) -> Result<VaultStatus, String> {
    state.set_master_password(&password, auto_lock_minutes.unwrap_or(15))
}

#[tauri::command]
pub fn vault_disable_master_password(
    state: State<'_, VaultManager>,
) -> Result<VaultStatus, String> {
    state.disable_master_password()
}

#[tauri::command]
pub fn vault_encrypt_secret(
    state: State<'_, VaultManager>,
    plaintext: String,
) -> Result<String, String> {
    state.encrypt_secret(&plaintext)
}

#[tauri::command]
pub fn vault_decrypt_secret(
    state: State<'_, VaultManager>,
    ciphertext: String,
) -> Result<String, String> {
    state.decrypt_secret(&ciphertext)
}

#[tauri::command]
pub fn vault_encrypt_batch(
    state: State<'_, VaultManager>,
    values: Vec<String>,
) -> Result<Vec<String>, String> {
    state.encrypt_batch(values)
}

#[tauri::command]
pub fn vault_decrypt_batch(
    state: State<'_, VaultManager>,
    values: Vec<String>,
) -> Result<Vec<String>, String> {
    state.decrypt_batch(values)
}

#[tauri::command]
pub fn vault_list_managed_keys(state: State<'_, VaultManager>) -> Vec<ManagedSshKeySummary> {
    state.list_managed_keys()
}

#[tauri::command]
pub fn vault_save_managed_key(
    state: State<'_, VaultManager>,
    input: SaveManagedSshKeyInput,
) -> Result<ManagedSshKeySummary, String> {
    state.save_managed_key(input)
}

#[tauri::command]
pub fn vault_delete_managed_key(
    state: State<'_, VaultManager>,
    id: String,
) -> Result<(), String> {
    state.delete_managed_key(&id)
}

#[tauri::command]
pub fn vault_materialize_managed_key(
    state: State<'_, VaultManager>,
    id: String,
) -> Result<String, String> {
    let (path, _pass) = state.materialize_managed_key_path(&id)?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn vault_export_managed_keys(
    state: State<'_, VaultManager>,
) -> Result<Vec<ManagedSshKeyPortable>, String> {
    state.export_managed_keys_portable()
}

#[tauri::command]
pub fn vault_import_managed_keys(
    state: State<'_, VaultManager>,
    keys: Vec<ManagedSshKeyPortable>,
    replace: Option<bool>,
) -> Result<usize, String> {
    state.import_managed_keys_portable(keys, replace.unwrap_or(false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_aes_gcm_roundtrip_and_random_nonce() {
        let key = generate_random_key();
        let c1 = encrypt_with_key(&key, "SuperSecretP@ssw0rd!中文").unwrap();
        let c2 = encrypt_with_key(&key, "SuperSecretP@ssw0rd!中文").unwrap();
        assert!(c1.starts_with(ENC_V2_PREFIX));
        assert_ne!(c1, c2, "Random nonces must produce distinct ciphertexts");
        assert_eq!(decrypt_with_key(&key, &c1).unwrap(), "SuperSecretP@ssw0rd!中文");
        assert_eq!(decrypt_with_key(&key, &c2).unwrap(), "SuperSecretP@ssw0rd!中文");

        let wrong_key = generate_random_key();
        assert!(decrypt_with_key(&wrong_key, &c1).is_err());
    }

    #[test]
    fn test_legacy_v1_decoding_matches_js() {
        // Reproduce JS `encryptSecret("abc123")` -> encodeURIComponent("abc123") = "abc123"
        let plain = "abc123";
        let mut xored = Vec::new();
        for (i, b) in plain.as_bytes().iter().enumerate() {
            xored.push(b ^ (0x5au8 + (i % 7) as u8));
        }
        let encoded = format!("{}{}", ENC_V1_PREFIX, BASE64.encode(xored));
        let key = generate_random_key();
        assert_eq!(decrypt_with_key(&key, &encoded).unwrap(), "abc123");
    }

    #[test]
    fn test_master_password_lock_unlock_and_managed_keys() {
        let tmp = std::env::temp_dir().join(format!("ait_vault_test_{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&tmp);
        // Seed local key mode directly so tests never touch host OS keyring
        let dek = generate_random_key();
        write_local_keyfile(&tmp, &dek).unwrap();
        let meta = VaultMeta {
            version: 1,
            mode: VaultMode::LocalKey,
            kdf_salt_b64: None,
            kdf_iterations: PBKDF2_ITERATIONS,
            wrapped_dek_b64: None,
            auto_lock_minutes: 0,
        };
        save_meta(&tmp, &meta).unwrap();

        let vm = VaultManager::with_dir(tmp.clone());
        let enc = vm.encrypt_secret("my-db-pass").unwrap();
        assert!(enc.starts_with(ENC_V2_PREFIX));

        let saved = vm
            .save_managed_key(SaveManagedSshKeyInput {
                id: None,
                name: "Prod Key".to_string(),
                private_key: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n".to_string(),
                passphrase: Some("keypass".to_string()),
            })
            .unwrap();
        assert_eq!(saved.key_type, "OpenSSH");
        assert!(saved.has_passphrase);

        // Enable master password lock
        vm.set_master_password("StrongMaster#2026", 15).unwrap();
        let st_locked = vm.lock_now();
        assert!(!st_locked.unlocked);
        assert!(vm.decrypt_secret(&enc).is_err());

        // Wrong master password fails
        assert!(vm.unlock_with_master_password("wrongpass").is_err());

        // Correct master password unlocks and preserves DEK
        let st_unlocked = vm.unlock_with_master_password("StrongMaster#2026").unwrap();
        assert!(st_unlocked.unlocked);
        assert_eq!(vm.decrypt_secret(&enc).unwrap(), "my-db-pass");

        let exported = vm.export_managed_keys_portable().unwrap();
        assert_eq!(exported.len(), 1);
        assert_eq!(exported[0].passphrase.as_deref(), Some("keypass"));

        // Disable master password in isolated test mode (never touches host OS keyring)
        let st_disabled = vm.disable_master_password().unwrap();
        assert!(st_disabled.unlocked);
        assert_eq!(st_disabled.mode, VaultMode::LocalKey);
        assert_eq!(vm.decrypt_secret(&enc).unwrap(), "my-db-pass");

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
