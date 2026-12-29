use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;
use tokio::sync::watch;
use url::Url;

const MAX_MANIFEST_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
pub struct UpdateDownloadProgress {
    pub url: String,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: u8,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadSnapshot {
    pub status: String, // "idle" | "downloading" | "completed" | "error"
    pub url: Option<String>,
    pub file_name: Option<String>,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: u8,
    pub file_path: Option<String>,
    pub error: Option<String>,
}

impl Default for UpdateDownloadSnapshot {
    fn default() -> Self {
        Self {
            status: "idle".to_string(),
            url: None,
            file_name: None,
            downloaded: 0,
            total: None,
            percent: 0,
            file_path: None,
            error: None,
        }
    }
}

struct UpdateDownloadTracker {
    snapshot: UpdateDownloadSnapshot,
    active_result_rx: Option<watch::Receiver<Option<Result<String, String>>>>,
}

impl Default for UpdateDownloadTracker {
    fn default() -> Self {
        Self {
            snapshot: UpdateDownloadSnapshot::default(),
            active_result_rx: None,
        }
    }
}

static UPDATE_DOWNLOAD_TRACKER: OnceLock<Mutex<UpdateDownloadTracker>> = OnceLock::new();

fn tracker_mutex() -> &'static Mutex<UpdateDownloadTracker> {
    UPDATE_DOWNLOAD_TRACKER.get_or_init(|| Mutex::new(UpdateDownloadTracker::default()))
}

/// Returns the current global update installer download state so closing, minimizing,
/// and reopening `UpdateModal` preserves live progress without resetting or restarting downloads.
#[tauri::command]
pub fn get_update_download_state() -> UpdateDownloadSnapshot {
    let mut guard = tracker_mutex().lock().unwrap_or_else(|e| e.into_inner());
    // If a previously completed file was manually deleted by the user, reset back to idle
    if guard.snapshot.status == "completed" {
        if let Some(ref p) = guard.snapshot.file_path {
            if !Path::new(p).is_file() {
                guard.snapshot = UpdateDownloadSnapshot::default();
            }
        }
    }
    guard.snapshot.clone()
}

fn build_http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    let ua = format!("Atermio/{}", env!("CARGO_PKG_VERSION"));
    reqwest::Client::builder()
        .user_agent(ua)
        .timeout(Duration::from_secs(timeout_secs))
        .connect_timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {}", e))
}

fn validate_update_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Update URL is empty".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid update URL: {}", e))?;
    match parsed.scheme() {
        "https" | "http" => {
            if parsed.host_str().is_none() {
                return Err("Update URL must include a valid host".to_string());
            }
            Ok(parsed)
        }
        other => Err(format!(
            "Unsupported update URL scheme '{}'; only http/https are allowed",
            other
        )),
    }
}

fn sanitize_download_filename(preferred: Option<&str>, url: &Url) -> String {
    let candidate = preferred
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            url.path_segments()
                .and_then(|mut segs| segs.next_back())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("Atermio-Update-Installer");

    let base = Path::new(candidate)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("Atermio-Update-Installer");

    let cleaned: String = base
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
                ch
            } else {
                '_'
            }
        })
        .collect();

    let trimmed = cleaned.trim_matches(|c| c == '.' || c == '_');
    if trimmed.is_empty() {
        "Atermio-Update-Installer".to_string()
    } else {
        trimmed.chars().take(160).collect()
    }
}

fn resolve_update_download_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            let dl = PathBuf::from(profile).join("Downloads");
            if dl.is_dir() {
                return dl;
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(home) = std::env::var("HOME") {
            let dl = PathBuf::from(home).join("Downloads");
            if dl.is_dir() {
                return dl;
            }
        }
    }
    std::env::temp_dir().join("Atermio-Updates")
}

/// Returns the compiled binary's target CPU architecture (`x86_64`, `x86`, `aarch64`, etc.)
/// so the updater always picks the matching installer even when WebView user agents lie.
#[tauri::command]
pub fn get_runtime_arch() -> String {
    std::env::consts::ARCH.to_string()
}

/// Fetches a release manifest from GitHub Releases API, Gitee Releases API, or a custom
/// static JSON endpoint via Rust `reqwest` (avoiding WebView CORS restrictions).
#[tauri::command]
pub async fn fetch_update_manifest(url: String) -> Result<String, String> {
    let parsed = validate_update_url(&url)?;
    let client = build_http_client(18)?;
    let resp = client
        .get(parsed.as_str())
        .header(
            reqwest::header::ACCEPT,
            "application/vnd.github+json, application/json",
        )
        .send()
        .await
        .map_err(|e| format!("Network request failed: {}", e))?;

    let status = resp.status();
    if !status.is_success() {
        let code = status.as_u16();
        let detail = match code {
            404 => "No published release found at this endpoint (HTTP 404)".to_string(),
            403 => "Access denied or API rate limit exceeded (HTTP 403)".to_string(),
            _ => format!("Update server returned HTTP {}", code),
        };
        return Err(detail);
    }

    if let Some(len) = resp.content_length() {
        if len as usize > MAX_MANIFEST_BYTES {
            return Err("Update manifest response exceeds maximum allowed size".to_string());
        }
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed reading update manifest body: {}", e))?;
    if bytes.len() > MAX_MANIFEST_BYTES {
        return Err("Update manifest response exceeds maximum allowed size".to_string());
    }
    String::from_utf8(bytes.to_vec())
        .map_err(|e| format!("Update manifest is not valid UTF-8: {}", e))
}

enum DownloadClaim {
    StartNew(watch::Sender<Option<Result<String, String>>>),
    JoinInflight(watch::Receiver<Option<Result<String, String>>>),
    AlreadyCompleted(String),
}

fn try_claim_download(
    tracker: &Mutex<UpdateDownloadTracker>,
    canonical_url: &str,
    safe_name: &str,
    final_path: &Path,
) -> Result<DownloadClaim, String> {
    let mut guard = tracker.lock().unwrap_or_else(|e| e.into_inner());
    if guard.snapshot.status == "downloading" {
        if guard.snapshot.url.as_deref() == Some(canonical_url) {
            if let Some(rx) = guard.active_result_rx.clone() {
                return Ok(DownloadClaim::JoinInflight(rx));
            }
        } else {
            return Err("Another update download is already in progress".to_string());
        }
    }
    if guard.snapshot.status == "completed"
        && guard.snapshot.url.as_deref() == Some(canonical_url)
        && guard.snapshot.file_path.as_deref() == Some(final_path.to_string_lossy().as_ref())
        && final_path.is_file()
    {
        return Ok(DownloadClaim::AlreadyCompleted(
            final_path.to_string_lossy().to_string(),
        ));
    }

    let (tx, rx) = watch::channel(None);
    guard.snapshot = UpdateDownloadSnapshot {
        status: "downloading".to_string(),
        url: Some(canonical_url.to_string()),
        file_name: Some(safe_name.to_string()),
        downloaded: 0,
        total: None,
        percent: 0,
        file_path: None,
        error: None,
    };
    guard.active_result_rx = Some(rx);
    Ok(DownloadClaim::StartNew(tx))
}

/// Downloads a real update installer asset to the local Downloads folder (or temp fallback),
/// streaming progress events on `update-download-progress` and atomically renaming `.part`.
/// Enforces single-flight deduplication so reopening the modal never starts a second competing
/// download writing to the same `.part` file.
#[tauri::command]
pub async fn download_update_installer(
    app: AppHandle,
    url: String,
    file_name: Option<String>,
) -> Result<String, String> {
    let parsed = validate_update_url(&url)?;
    let canonical_url = parsed.as_str().to_string();
    let safe_name = sanitize_download_filename(file_name.as_deref(), &parsed);
    let download_dir = resolve_update_download_dir();
    tokio::fs::create_dir_all(&download_dir)
        .await
        .map_err(|e| format!("Failed to prepare download directory: {}", e))?;

    let final_path = download_dir.join(&safe_name);
    let part_path = download_dir.join(format!("{}.part", safe_name));

    let result_tx = match try_claim_download(tracker_mutex(), &canonical_url, &safe_name, &final_path)? {
        DownloadClaim::AlreadyCompleted(existing_path) => {
            let size = tokio::fs::metadata(&existing_path)
                .await
                .map(|m| m.len())
                .unwrap_or(0);
            let _ = app.emit(
                "update-download-progress",
                UpdateDownloadProgress {
                    url: canonical_url,
                    downloaded: size,
                    total: Some(size),
                    percent: 100,
                },
            );
            return Ok(existing_path);
        }
        DownloadClaim::JoinInflight(mut rx) => {
            loop {
                if let Some(res) = rx.borrow().clone() {
                    return res;
                }
                if rx.changed().await.is_err() {
                    return Err("Background update download ended unexpectedly".to_string());
                }
            }
        }
        DownloadClaim::StartNew(tx) => tx,
    };

    let outcome: Result<String, String> = async {
        let client = build_http_client(600)?;
        let mut resp = client
            .get(&canonical_url)
            .send()
            .await
            .map_err(|e| format!("Failed to start installer download: {}", e))?;

        let status = resp.status();
        if !status.is_success() {
            return Err(format!("Installer download failed with HTTP {}", status.as_u16()));
        }

        let total = resp.content_length();
        let mut file = tokio::fs::File::create(&part_path)
            .await
            .map_err(|e| format!("Failed to create temporary installer file: {}", e))?;

        let mut downloaded: u64 = 0;
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        let mut last_percent: u8 = 0;

        {
            let mut guard = tracker_mutex().lock().unwrap_or_else(|e| e.into_inner());
            guard.snapshot.total = total;
        }

        let _ = app.emit(
            "update-download-progress",
            UpdateDownloadProgress {
                url: canonical_url.clone(),
                downloaded: 0,
                total,
                percent: 0,
            },
        );

        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("Download interrupted: {}", e))?
        {
            if let Err(e) = file.write_all(&chunk).await {
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(format!("Failed writing installer file: {}", e));
            }
            downloaded += chunk.len() as u64;
            let percent = match total {
                Some(t) if t > 0 => ((downloaded.saturating_mul(100)) / t).min(99) as u8,
                _ => 0,
            };
            if last_emit.elapsed() >= Duration::from_millis(80) || percent > last_percent {
                last_emit = Instant::now();
                last_percent = percent;
                {
                    let mut guard = tracker_mutex().lock().unwrap_or_else(|e| e.into_inner());
                    guard.snapshot.downloaded = downloaded;
                    guard.snapshot.total = total;
                    guard.snapshot.percent = percent;
                }
                let _ = app.emit(
                    "update-download-progress",
                    UpdateDownloadProgress {
                        url: canonical_url.clone(),
                        downloaded,
                        total,
                        percent,
                    },
                );
            }
        }

        if let Err(e) = file.flush().await {
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(format!("Failed flushing installer file: {}", e));
        }
        drop(file);

        if downloaded == 0 {
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err("Downloaded installer file is empty".to_string());
        }

        if final_path.exists() {
            let _ = tokio::fs::remove_file(&final_path).await;
        }
        tokio::fs::rename(&part_path, &final_path)
            .await
            .map_err(|e| format!("Failed finalizing installer file: {}", e))?;

        let final_str = final_path.to_string_lossy().to_string();
        let final_total = total.or(Some(downloaded));
        {
            let mut guard = tracker_mutex().lock().unwrap_or_else(|e| e.into_inner());
            guard.snapshot.status = "completed".to_string();
            guard.snapshot.downloaded = downloaded;
            guard.snapshot.total = final_total;
            guard.snapshot.percent = 100;
            guard.snapshot.file_path = Some(final_str.clone());
            guard.snapshot.error = None;
            guard.active_result_rx = None;
        }

        let _ = app.emit(
            "update-download-progress",
            UpdateDownloadProgress {
                url: canonical_url.clone(),
                downloaded,
                total: final_total,
                percent: 100,
            },
        );

        Ok(final_str)
    }
    .await;

    if let Err(ref err_msg) = outcome {
        let _ = tokio::fs::remove_file(&part_path).await;
        let mut guard = tracker_mutex().lock().unwrap_or_else(|e| e.into_inner());
        guard.snapshot.status = "error".to_string();
        guard.snapshot.error = Some(err_msg.clone());
        guard.active_result_rx = None;
    }

    let _ = result_tx.send(Some(outcome.clone()));
    outcome
}

fn validate_installer_path(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Installer path is empty".to_string());
    }
    let pb = PathBuf::from(trimmed);
    if !pb.is_file() {
        return Err(format!("Installer file not found: {}", trimmed));
    }
    let ext = pb
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if !matches!(
        ext.as_str(),
        "exe" | "msi" | "dmg" | "pkg" | "appimage" | "deb" | "rpm"
    ) {
        return Err(format!("Unsupported installer file type '.{}'", ext));
    }
    Ok(pb)
}

/// Launches the downloaded update installer directly (instead of merely revealing its folder)
/// and gracefully closes the running Atermio instance on Windows/AppImage so the in-place
/// upgrade proceeds seamlessly with zero manual uninstall prompt or file-lock error.
///
/// - Windows NSIS `.exe`: passes `/P /UPDATE /R` (passive progress bar, in-place upgrade without
///   reinstall/uninstall wizard, and automatic relaunch after installation).
/// - Windows `.msi`: runs `msiexec /i <path> /passive`.
/// - macOS `.dmg`/`.pkg`: opens directly via `open <path>`.
/// - Linux `.AppImage`: marks executable (`0755`) and spawns directly; `.deb`/`.rpm` opens via `xdg-open`.
#[tauri::command]
pub fn launch_update_installer(app: AppHandle, path: String) -> Result<(), String> {
    let installer_path = validate_installer_path(&path)?;
    let ext = installer_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    #[cfg(target_os = "windows")]
    {
        let should_exit = match ext.as_str() {
            "exe" => {
                std::process::Command::new(&installer_path)
                    .args(["/P", "/UPDATE", "/R"])
                    .spawn()
                    .map_err(|e| format!("Failed to launch Windows setup installer: {}", e))?;
                true
            }
            "msi" => {
                std::process::Command::new("msiexec")
                    .arg("/i")
                    .arg(&installer_path)
                    .arg("/passive")
                    .spawn()
                    .map_err(|e| format!("Failed to launch MSI installer: {}", e))?;
                true
            }
            _ => {
                std::process::Command::new("cmd")
                    .args(["/C", "start", ""])
                    .arg(&installer_path)
                    .spawn()
                    .map_err(|e| format!("Failed to open installer: {}", e))?;
                false
            }
        };

        if should_exit {
            let app_handle = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(300));
                crate::graceful_shutdown_and_exit(&app_handle);
            });
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        let _ = (app, ext);
        std::process::Command::new("open")
            .arg(&installer_path)
            .spawn()
            .map_err(|e| format!("Failed to open macOS installer: {}", e))?;
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        if ext == "appimage" {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(
                &installer_path,
                std::fs::Permissions::from_mode(0o755),
            );
            std::process::Command::new(&installer_path)
                .spawn()
                .map_err(|e| format!("Failed to launch AppImage: {}", e))?;
            let app_handle = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(300));
                crate::graceful_shutdown_and_exit(&app_handle);
            });
            return Ok(());
        }
        std::process::Command::new("xdg-open")
            .arg(&installer_path)
            .spawn()
            .map_err(|e| format!("Failed to open Linux package: {}", e))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_update_url_accepts_https_and_rejects_local_schemes() {
        assert!(validate_update_url(
            "https://api.github.com/repos/Atermio/Atermio/releases/latest"
        )
        .is_ok());
        assert!(validate_update_url(
            "https://gitee.com/api/v5/repos/example/atermio/releases/latest"
        )
        .is_ok());
        assert!(validate_update_url("file:///etc/passwd").is_err());
        assert!(validate_update_url("").is_err());
    }

    #[test]
    fn sanitize_filename_strips_traversal_and_falls_back() {
        let url = Url::parse("https://example.com/releases/Atermio_0.2.0_x64-setup.exe").unwrap();
        assert_eq!(
            sanitize_download_filename(None, &url),
            "Atermio_0.2.0_x64-setup.exe"
        );
        assert_eq!(
            sanitize_download_filename(Some("../../evil/setup.exe"), &url),
            "setup.exe"
        );
        assert_eq!(
            sanitize_download_filename(Some("..."), &url),
            "Atermio-Update-Installer"
        );
    }

    #[test]
    fn get_runtime_arch_returns_non_empty_arch() {
        let arch = get_runtime_arch();
        assert!(!arch.trim().is_empty());
        assert_eq!(arch, std::env::consts::ARCH);
    }

    #[test]
    fn single_flight_download_claim_joins_same_url_and_blocks_competing_url() {
        let tracker = Mutex::new(UpdateDownloadTracker::default());
        let url_a = "https://github.com/Atermio/Atermio/releases/download/v0.2.0/Atermio_0.2.0_x64-setup.exe";
        let url_b = "https://github.com/Atermio/Atermio/releases/download/v0.2.1/Atermio_0.2.1_x64-setup.exe";
        let dest_a = std::env::temp_dir().join("Atermio_0.2.0_x64-setup.exe");
        let dest_b = std::env::temp_dir().join("Atermio_0.2.1_x64-setup.exe");

        let tx = match try_claim_download(&tracker, url_a, "Atermio_0.2.0_x64-setup.exe", &dest_a).unwrap() {
            DownloadClaim::StartNew(tx) => tx,
            _ => panic!("Expected StartNew for first claim"),
        };

        // Re-claiming the same URL while active joins in-flight instead of starting a duplicate
        match try_claim_download(&tracker, url_a, "Atermio_0.2.0_x64-setup.exe", &dest_a).unwrap() {
            DownloadClaim::JoinInflight(_) => {}
            _ => panic!("Expected JoinInflight for duplicate same-URL claim"),
        }

        // Competing URL is rejected while active
        assert!(try_claim_download(&tracker, url_b, "Atermio_0.2.1_x64-setup.exe", &dest_b).is_err());

        let _ = tx.send(Some(Ok(dest_a.to_string_lossy().to_string())));
    }

    #[test]
    fn validate_installer_path_rejects_missing_and_non_installer_extensions() {
        assert!(validate_installer_path("").is_err());
        assert!(validate_installer_path("nonexistent_installer_12345.exe").is_err());

        let tmp_txt = std::env::temp_dir().join("atermio_test_not_installer.txt");
        let _ = std::fs::write(&tmp_txt, b"hello");
        assert!(validate_installer_path(&tmp_txt.to_string_lossy()).is_err());
        let _ = std::fs::remove_file(&tmp_txt);

        let tmp_exe = std::env::temp_dir().join("atermio_test_setup.exe");
        let _ = std::fs::write(&tmp_exe, b"MZ");
        assert!(validate_installer_path(&tmp_exe.to_string_lossy()).is_ok());
        let _ = std::fs::remove_file(&tmp_exe);
    }
}
