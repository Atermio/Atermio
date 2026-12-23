use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;
use url::Url;

const MAX_MANIFEST_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
pub struct UpdateDownloadProgress {
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: u8,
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

/// Downloads a real update installer asset to the local Downloads folder (or temp fallback),
/// streaming progress events on `update-download-progress` and atomically renaming `.part`.
#[tauri::command]
pub async fn download_update_installer(
    app: AppHandle,
    url: String,
    file_name: Option<String>,
) -> Result<String, String> {
    let parsed = validate_update_url(&url)?;
    let safe_name = sanitize_download_filename(file_name.as_deref(), &parsed);
    let download_dir = resolve_update_download_dir();
    tokio::fs::create_dir_all(&download_dir)
        .await
        .map_err(|e| format!("Failed to prepare download directory: {}", e))?;

    let final_path = download_dir.join(&safe_name);
    let part_path = download_dir.join(format!("{}.part", safe_name));

    let client = build_http_client(600)?;
    let mut resp = client
        .get(parsed.as_str())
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

    let _ = app.emit(
        "update-download-progress",
        UpdateDownloadProgress {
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
            let _ = app.emit(
                "update-download-progress",
                UpdateDownloadProgress {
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

    let _ = app.emit(
        "update-download-progress",
        UpdateDownloadProgress {
            downloaded,
            total: total.or(Some(downloaded)),
            percent: 100,
        },
    );

    Ok(final_path.to_string_lossy().to_string())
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
}
