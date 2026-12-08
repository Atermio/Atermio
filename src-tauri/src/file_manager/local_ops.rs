//! Local filesystem operations, OS pickers/dialogs, temp staging for drag-and-drop / open,
//! and unified local/remote file diff-read + backup-apply Tauri commands.

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::AppHandle;

use crate::remote::RemoteSessionConfig;

use super::{
    office_extract, read_sftp_file, read_sftp_file_bytes, resolve_sftp_session_with_vault,
    run_sftp_ssh_cmd, write_sftp_file, RemoteDirectoryResult, RemoteFileInfo,
};

#[tauri::command]
pub fn pick_local_file_to_upload() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let ps_cmd = r#"
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.OpenFileDialog
$f.Title = "Select File to Upload"
$f.Filter = "All Files (*.*)|*.*"
$f.Multiselect = $false
$app = New-Object System.Windows.Forms.Form
$app.TopMost = $true
if ($f.ShowDialog($app) -eq [System.Windows.Forms.DialogResult]::OK) {
    Write-Output $f.FileName
}
"#;
        let output = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", ps_cmd])
            .output()
            .map_err(|e| format!("Failed to open file dialog: {}", e))?;
        let res = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !res.is_empty() && Path::new(&res).is_file() {
            return Ok(Some(res));
        }
        return Ok(None);
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

#[tauri::command]
pub fn pick_local_folder_to_upload() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let ps_cmd = r#"
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.FolderBrowserDialog
$f.Description = "Select Folder to Upload"
$f.ShowNewFolderButton = $false
$app = New-Object System.Windows.Forms.Form
$app.TopMost = $true
if ($f.ShowDialog($app) -eq [System.Windows.Forms.DialogResult]::OK) {
    Write-Output $f.SelectedPath
}
"#;
        let output = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", ps_cmd])
            .output()
            .map_err(|e| format!("Failed to open folder dialog: {}", e))?;
        let res = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !res.is_empty() && Path::new(&res).is_dir() {
            return Ok(Some(res));
        }
        return Ok(None);
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

#[tauri::command]
pub fn pick_local_save_path(
    default_name: Option<String>,
    is_dir: Option<bool>,
    title: Option<String>,
    filter: Option<String>,
) -> Result<Option<String>, String> {
    let is_directory = is_dir.unwrap_or(false);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        let safe_title = title
            .unwrap_or_else(|| {
                if is_directory {
                    "Select Destination Folder".to_string()
                } else {
                    "Save File As".to_string()
                }
            })
            .replace('"', "'");

        let ps_cmd = if is_directory {
            format!(
                r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.FolderBrowserDialog
$f.Description = "{}"
$f.ShowNewFolderButton = $true
$app = New-Object System.Windows.Forms.Form
$app.TopMost = $true
if ($f.ShowDialog($app) -eq [System.Windows.Forms.DialogResult]::OK) {{
    Write-Output $f.SelectedPath
}}
"#,
                safe_title
            )
        } else {
            let default_file = default_name
                .unwrap_or_else(|| "downloaded_file".into())
                .replace('"', "'");
            let safe_filter = filter
                .unwrap_or_else(|| "All Files (*.*)|*.*".into())
                .replace('"', "'");
            format!(
                r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.SaveFileDialog
$f.Title = "{}"
$f.FileName = "{}"
$f.Filter = "{}"
$f.OverwritePrompt = $true
$f.RestoreDirectory = $true
$app = New-Object System.Windows.Forms.Form
$app.TopMost = $true
if ($f.ShowDialog($app) -eq [System.Windows.Forms.DialogResult]::OK) {{
    Write-Output $f.FileName
}}
"#,
                safe_title, default_file, safe_filter
            )
        };

        let mut cmd = std::process::Command::new("powershell");
        cmd.args(["-NoProfile", "-STA", "-Command", &ps_cmd]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        let output = cmd
            .output()
            .map_err(|e| format!("Failed to open save file dialog: {}", e))?;
        let res = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !res.is_empty() {
            return Ok(Some(res.replace('\\', "/")));
        }
        return Ok(None);
    }

    #[cfg(target_os = "macos")]
    {
        let dialog_title = title.unwrap_or_else(|| {
            if is_directory {
                "Select Destination Folder".to_string()
            } else {
                "Save File As".to_string()
            }
        });
        let script = if is_directory {
            format!(
                r#"POSIX path of (choose folder with prompt "{}")"#,
                dialog_title.replace('"', "'")
            )
        } else {
            let default_file = default_name.unwrap_or_else(|| "downloaded_file".into());
            format!(
                r#"POSIX path of (choose file name with prompt "{}" default name "{}")"#,
                dialog_title.replace('"', "'"),
                default_file.replace('"', "'")
            )
        };
        let output = std::process::Command::new("osascript")
            .args(["-e", &script])
            .output()
            .map_err(|e| format!("Failed to open macOS save dialog: {}", e))?;
        if !output.status.success() {
            return Ok(None);
        }
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !stdout.is_empty() {
            return Ok(Some(stdout));
        }
        return Ok(None);
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let dialog_title = title.unwrap_or_else(|| {
            if is_directory {
                "Select Destination Folder".to_string()
            } else {
                "Save File As".to_string()
            }
        });
        let mut args = vec!["--file-selection", "--title", &dialog_title];
        if is_directory {
            args.push("--directory");
        } else {
            args.push("--save");
            args.push("--confirm-overwrite");
            if let Some(ref def_name) = default_name {
                args.push("--filename");
                args.push(def_name);
            }
        }
        let output = std::process::Command::new("zenity").args(&args).output();
        if let Ok(out) = output {
            if out.status.success() {
                let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !stdout.is_empty() {
                    return Ok(Some(stdout));
                }
            }
        }
        Ok(None)
    }
}

#[tauri::command]
pub fn save_local_text_file(path: String, content: String) -> Result<String, String> {
    let p = Path::new(&path);
    if let Some(parent) = p.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create directory {}: {}", parent.display(), e))?;
        }
    }
    std::fs::write(p, content.as_bytes())
        .map_err(|e| format!("Failed to write file {}: {}", path, e))?;
    Ok(path.replace('\\', "/"))
}

#[tauri::command]
pub async fn save_base64_image_with_dialog(
    default_name: String,
    data_url: String,
    title: Option<String>,
) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        use base64::Engine;
        let dialog_title = title.unwrap_or_else(|| "Save Screenshot".to_string());
        let chosen = pick_local_save_path(
            Some(default_name),
            Some(false),
            Some(dialog_title),
            Some("PNG Image (*.png)|*.png|All Files (*.*)|*.*".to_string()),
        )?;
        let Some(mut target_path) = chosen else {
            return Ok(None);
        };
        if !target_path.to_lowercase().ends_with(".png")
            && !target_path.to_lowercase().ends_with(".jpg")
            && !target_path.to_lowercase().ends_with(".jpeg")
            && !target_path.to_lowercase().ends_with(".webp")
        {
            target_path.push_str(".png");
        }
        let b64_part = match data_url.split_once(',') {
            Some((_, tail)) => tail,
            None => data_url.as_str(),
        };
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64_part.trim())
            .map_err(|e| format!("Invalid image base64 data: {}", e))?;
        let p = Path::new(&target_path);
        if let Some(parent) = p.parent() {
            if !parent.as_os_str().is_empty() && !parent.exists() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed to create directory {}: {}", parent.display(), e))?;
            }
        }
        std::fs::write(p, &bytes)
            .map_err(|e| format!("Failed to save screenshot {}: {}", target_path, e))?;
        Ok(Some(target_path.replace('\\', "/")))
    })
    .await
    .map_err(|e| format!("Save screenshot task failed: {}", e))?
}

#[tauri::command]
pub fn read_local_text_file(path: String) -> Result<String, String> {
    let p = Path::new(&path);
    if !p.exists() {
        return Err(format!("File does not exist: {}", path));
    }
    std::fs::read_to_string(p)
        .map_err(|e| format!("Failed to read file {}: {}", path, e))
}

#[tauri::command]
pub async fn list_local_directory(path: Option<String>) -> Result<RemoteDirectoryResult, String> {
    tokio::task::spawn_blocking(move || {
        let home_dir = if let Ok(profile) = std::env::var("USERPROFILE") {
            PathBuf::from(profile)
        } else if let Ok(home) = std::env::var("HOME") {
            PathBuf::from(home)
        } else {
            std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
        };

        let target_dir = if let Some(p) = path.as_deref().filter(|s| !s.trim().is_empty()) {
            if p == "~" {
                home_dir
            } else {
                PathBuf::from(p)
            }
        } else {
            home_dir
        };

        let current_path = target_dir
            .canonicalize()
            .unwrap_or(target_dir.clone())
            .to_string_lossy()
            .replace('\\', "/");

        let mut items = Vec::new();
        if let Ok(entries) = std::fs::read_dir(&target_dir) {
            for entry in entries.flatten() {
                if let Ok(meta) = entry.metadata() {
                    let is_dir = meta.is_dir();
                    let is_symlink = meta.file_type().is_symlink();
                    let name = entry.file_name().to_string_lossy().to_string();
                    let file_path = entry.path().to_string_lossy().replace('\\', "/");
                    let size = if is_dir { 0 } else { meta.len() };
                    let modified = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::SystemTime::UNIX_EPOCH).ok())
                        .map(|d| d.as_secs())
                        .unwrap_or(0);

                    let permissions = if is_dir {
                        if meta.permissions().readonly() { "dr-xr-xr-x" } else { "drwxr-xr-x" }
                    } else if meta.permissions().readonly() {
                        "-r--r--r--"
                    } else {
                        "-rw-r--r--"
                    }
                    .to_string();

                    items.push(RemoteFileInfo {
                        name,
                        path: file_path,
                        is_dir,
                        is_symlink,
                        size,
                        modified,
                        modified_str: None,
                        permissions,
                        owner: "local".to_string(),
                        group: "local".to_string(),
                        target: None,
                    });
                }
            }
        }

        items.sort_by(|a, b| {
            if a.is_dir && !b.is_dir {
                std::cmp::Ordering::Less
            } else if !a.is_dir && b.is_dir {
                std::cmp::Ordering::Greater
            } else {
                a.name.to_lowercase().cmp(&b.name.to_lowercase())
            }
        });

        Ok(RemoteDirectoryResult {
            current_path,
            items,
        })
    })
    .await
    .map_err(|e| format!("Local directory error: {}", e))?
}

#[tauri::command]
pub async fn delete_local_item(path: String, is_dir: bool) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        if is_dir {
            std::fs::remove_dir_all(&p).map_err(|e| format!("Failed to delete local folder: {}", e))
        } else {
            std::fs::remove_file(&p).map_err(|e| format!("Failed to delete local file: {}", e))
        }
    })
    .await
    .map_err(|e| format!("Delete local item error: {}", e))?
}

#[tauri::command]
pub async fn rename_local_item(old_path: String, new_path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        std::fs::rename(PathBuf::from(&old_path), PathBuf::from(&new_path))
            .map_err(|e| format!("Failed to rename local item: {}", e))
    })
    .await
    .map_err(|e| format!("Rename local item error: {}", e))?
}

#[tauri::command]
pub async fn prepare_remote_file_for_drag(
    session: Option<RemoteSessionConfig>,
    remote_path: String,
) -> Result<String, String> {
    let sess = session.ok_or("Session required")?;
    tokio::task::spawn_blocking(move || {
        let filename = Path::new(&remote_path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "downloaded_file".to_string());

        let temp_dir = std::env::temp_dir().join("AITerminal").join("drag_staging");
        std::fs::create_dir_all(&temp_dir)
            .map_err(|e| format!("Failed to create temp drag dir: {}", e))?;

        let dest = temp_dir.join(&filename);
        let bytes = read_sftp_file_bytes(&sess, &remote_path, Some(100 * 1024 * 1024))?;
        std::fs::write(&dest, &bytes)
            .map_err(|e| format!("Failed to write staged drag file: {}", e))?;

        Ok(dest.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Prepare drag file error: {}", e))?
}

#[tauri::command]
pub async fn download_remote_file_to_temp(
    session: Option<RemoteSessionConfig>,
    remote_path: String,
) -> Result<String, String> {
    let sess = session.ok_or("Session required")?;
    tokio::task::spawn_blocking(move || {
        let filename = Path::new(&remote_path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "temp_file".to_string());

        let temp_dir = std::env::temp_dir().join("AITerminal").join("remote_open");
        std::fs::create_dir_all(&temp_dir)
            .map_err(|e| format!("Failed to create local open cache dir: {}", e))?;

        let dest = temp_dir.join(&filename);
        let bytes = read_sftp_file_bytes(&sess, &remote_path, Some(100 * 1024 * 1024))?;
        std::fs::write(&dest, &bytes)
            .map_err(|e| format!("Failed to write local temp file: {}", e))?;

        Ok(dest.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Download to temp error: {}", e))?
}

#[tauri::command]
pub fn get_desktop_dir() -> Result<String, String> {
    #[cfg(target_os = "windows")]
    let base = std::env::var("USERPROFILE")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    #[cfg(not(target_os = "windows"))]
    let base = std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    let desktop = base.join("Desktop");
    if desktop.exists() {
        Ok(desktop.to_string_lossy().to_string())
    } else {
        Ok(base.to_string_lossy().to_string())
    }
}

#[tauri::command]
pub fn open_path_in_os(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    #[cfg(target_os = "windows")]
    {
        let mut cmd = std::process::Command::new("explorer");
        if p.is_file() {
            cmd.arg(format!("/select,{}", path.replace('/', "\\")));
        } else {
            cmd.arg(path.replace('/', "\\"));
        }
        cmd.spawn()
            .map_err(|e| format!("Failed to open file in OS: {}", e))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        if p.is_file() {
            cmd.arg("-R");
        }
        cmd.arg(&path);
        cmd.spawn()
            .map_err(|e| format!("Failed to open file in OS: {}", e))?;
        Ok(())
    }
    #[cfg(target_os = "linux")]
    {
        let target = if p.is_file() {
            p.parent().unwrap_or(p).to_string_lossy().to_string()
        } else {
            path
        };
        std::process::Command::new("xdg-open")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("Failed to open file in OS: {}", e))?;
        Ok(())
    }
}

#[tauri::command]
pub fn read_local_file_bytes(path: String) -> Result<Vec<u8>, String> {
    std::fs::read(&path).map_err(|e| format!("Failed to read local file: {}", e))
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct LocalAttachmentResult {
    pub name: String,
    pub kind: String,
    pub content: String,
    pub size_bytes: u64,
    pub mime_type: String,
}

const DEFAULT_MAX_ATTACHMENT_BYTES: u64 = 4 * 1024 * 1024;
const DEFAULT_MAX_OFFICE_ATTACHMENT_BYTES: u64 = 10 * 1024 * 1024;
const HARD_MAX_ATTACHMENT_BYTES: u64 = 16 * 1024 * 1024;

fn detect_image_mime(ext_lower: &str, bytes: &[u8]) -> Option<&'static str> {
    match ext_lower {
        "png" => return Some("image/png"),
        "jpg" | "jpeg" => return Some("image/jpeg"),
        "webp" => return Some("image/webp"),
        "gif" => return Some("image/gif"),
        "bmp" => return Some("image/bmp"),
        _ => {}
    }
    if bytes.len() >= 8 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
        return Some("image/jpeg");
    }
    if bytes.len() >= 6 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

#[tauri::command]
pub fn read_local_attachment_file(
    path: String,
    max_bytes: Option<u64>,
) -> Result<LocalAttachmentResult, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("File path cannot be empty".to_string());
    }
    let pb = PathBuf::from(trimmed);
    let meta = std::fs::metadata(&pb)
        .map_err(|e| format!("Failed to inspect local file '{}': {}", trimmed, e))?;
    if meta.is_dir() {
        return Err("DIRECTORY_NOT_SUPPORTED".to_string());
    }

    let name = pb
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "attachment".to_string());
    let ext_lower = pb
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();

    let default_limit = if office_extract::is_supported_office_ext(&ext_lower) {
        DEFAULT_MAX_OFFICE_ATTACHMENT_BYTES
    } else {
        DEFAULT_MAX_ATTACHMENT_BYTES
    };
    let limit = max_bytes
        .unwrap_or(default_limit)
        .clamp(1024, HARD_MAX_ATTACHMENT_BYTES);
    let size_bytes = meta.len();
    if size_bytes > limit {
        return Err(format!("FILE_TOO_LARGE:{}", size_bytes));
    }

    let bytes = std::fs::read(&pb)
        .map_err(|e| format!("Failed to read local file '{}': {}", trimmed, e))?;

    if office_extract::is_supported_office_ext(&ext_lower) {
        let content = office_extract::extract_office_text(&ext_lower, &bytes)?;
        return Ok(LocalAttachmentResult {
            name,
            kind: "text".to_string(),
            content,
            size_bytes,
            mime_type: office_extract::office_mime_type(&ext_lower).to_string(),
        });
    }

    if office_extract::is_legacy_office_file(&ext_lower, &bytes) {
        return Err(format!("LEGACY_OFFICE_UNSUPPORTED:{}", name));
    }

    if let Some(mime) = detect_image_mime(&ext_lower, &bytes) {
        let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
        return Ok(LocalAttachmentResult {
            name,
            kind: "image".to_string(),
            content: format!("data:{};base64,{}", mime, encoded),
            size_bytes,
            mime_type: mime.to_string(),
        });
    }

    // Handle UTF-16 BOM text files before binary NUL-byte sniffing
    if bytes.len() >= 2 && bytes[0] == 0xff && bytes[1] == 0xfe {
        let (decoded, _, _) = encoding_rs::UTF_16LE.decode(&bytes[2..]);
        return Ok(LocalAttachmentResult {
            name,
            kind: "text".to_string(),
            content: decoded.into_owned(),
            size_bytes,
            mime_type: "text/plain".to_string(),
        });
    }
    if bytes.len() >= 2 && bytes[0] == 0xfe && bytes[1] == 0xff {
        let (decoded, _, _) = encoding_rs::UTF_16BE.decode(&bytes[2..]);
        return Ok(LocalAttachmentResult {
            name,
            kind: "text".to_string(),
            content: decoded.into_owned(),
            size_bytes,
            mime_type: "text/plain".to_string(),
        });
    }

    let probe_len = bytes.len().min(8192);
    let probe = &bytes[..probe_len];
    let looks_binary = probe.contains(&0)
        || bytes.starts_with(b"%PDF-")
        || bytes.starts_with(b"PK\x03\x04")
        || bytes.starts_with(b"\x7fELF");
    if looks_binary {
        return Err(format!("UNSUPPORTED_BINARY_FILE:{}", name));
    }

    let text = match std::str::from_utf8(&bytes) {
        Ok(valid) => valid.strip_prefix('\u{feff}').unwrap_or(valid).to_string(),
        Err(_) => {
            let (decoded, _, _) = encoding_rs::GB18030.decode(&bytes);
            decoded.into_owned()
        }
    };

    Ok(LocalAttachmentResult {
        name,
        kind: "text".to_string(),
        content: text,
        size_bytes,
        mime_type: "text/plain".to_string(),
    })
}

/// Extracts structured Markdown/plain text from in-memory `.docx` / `.xlsx` / `.pptx` bytes
/// supplied by browser `<input type="file">`, clipboard paste, or HTML5 drag-and-drop.
#[tauri::command]
pub fn extract_office_attachment_bytes(
    name: String,
    bytes: Vec<u8>,
) -> Result<LocalAttachmentResult, String> {
    let trimmed_name = name.trim();
    let display_name = if trimmed_name.is_empty() {
        "document.docx".to_string()
    } else {
        trimmed_name.to_string()
    };
    let size_bytes = bytes.len() as u64;
    if size_bytes > DEFAULT_MAX_OFFICE_ATTACHMENT_BYTES {
        return Err(format!("FILE_TOO_LARGE:{}", size_bytes));
    }
    let ext_lower = Path::new(&display_name)
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();

    if office_extract::is_legacy_office_file(&ext_lower, &bytes) {
        return Err(format!("LEGACY_OFFICE_UNSUPPORTED:{}", display_name));
    }
    if !office_extract::is_supported_office_ext(&ext_lower) {
        return Err(format!("UNSUPPORTED_BINARY_FILE:{}", display_name));
    }

    let content = office_extract::extract_office_text(&ext_lower, &bytes)?;
    Ok(LocalAttachmentResult {
        name: display_name,
        kind: "text".to_string(),
        content,
        size_bytes,
        mime_type: office_extract::office_mime_type(&ext_lower).to_string(),
    })
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DiffReadResult {
    pub exists: bool,
    pub content: String,
    pub resolved_path: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DiffApplyResult {
    pub saved_path: String,
    pub backup_path: Option<String>,
}

#[tauri::command]
pub async fn read_file_for_diff(
    app: AppHandle,
    session: Option<RemoteSessionConfig>,
    path: String,
) -> Result<DiffReadResult, String> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() {
        return Err("File path cannot be empty".to_string());
    }
    if let Some(raw_sess) = session.filter(|s| s.session_type == "ssh") {
        let sess = resolve_sftp_session_with_vault(&app, &raw_sess);
        let p = trimmed.clone();
        return tokio::task::spawn_blocking(move || match read_sftp_file(&sess, &p, Some(2 * 1024 * 1024)) {
            Ok(res) => Ok(DiffReadResult {
                exists: true,
                content: res.content,
                resolved_path: p,
            }),
            Err(_) => Ok(DiffReadResult {
                exists: false,
                content: String::new(),
                resolved_path: p,
            }),
        })
        .await
        .map_err(|e| format!("Remote diff read task error: {}", e))?;
    }

    tokio::task::spawn_blocking(move || {
        let pb = PathBuf::from(&trimmed);
        if pb.is_file() {
            let bytes = std::fs::read(&pb)
                .map_err(|e| format!("Failed to read local file '{}': {}", trimmed, e))?;
            Ok(DiffReadResult {
                exists: true,
                content: String::from_utf8_lossy(&bytes).to_string(),
                resolved_path: pb.to_string_lossy().replace('\\', "/"),
            })
        } else {
            Ok(DiffReadResult {
                exists: false,
                content: String::new(),
                resolved_path: pb.to_string_lossy().replace('\\', "/"),
            })
        }
    })
    .await
    .map_err(|e| format!("Local diff read task error: {}", e))?
}

/// Core local file write + optional timestamped `.bak_<ts>` creation used by `apply_file_with_backup`.
fn apply_local_file_with_backup_sync(
    trimmed: &str,
    content: &str,
    do_backup: bool,
    ts: u64,
) -> Result<DiffApplyResult, String> {
    let pb = PathBuf::from(trimmed);
    let mut backup_created = None;
    if do_backup && pb.is_file() {
        let bak_str = format!("{}.bak_{}", trimmed, ts);
        let bak_pb = PathBuf::from(&bak_str);
        std::fs::copy(&pb, &bak_pb)
            .map_err(|e| format!("Failed creating backup '{}': {}", bak_str, e))?;
        backup_created = Some(bak_pb.to_string_lossy().replace('\\', "/"));
    }
    if let Some(parent) = pb.parent() {
        if !parent.as_os_str().is_empty() {
            let _ = std::fs::create_dir_all(parent);
        }
    }
    std::fs::write(&pb, content.as_bytes())
        .map_err(|e| format!("Failed writing local file '{}': {}", trimmed, e))?;
    Ok(DiffApplyResult {
        saved_path: pb.to_string_lossy().replace('\\', "/"),
        backup_path: backup_created,
    })
}

#[tauri::command]
pub async fn apply_file_with_backup(
    app: AppHandle,
    session: Option<RemoteSessionConfig>,
    path: String,
    content: String,
    create_backup: Option<bool>,
) -> Result<DiffApplyResult, String> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() {
        return Err("Target file path cannot be empty".to_string());
    }
    let do_backup = create_backup.unwrap_or(true);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    if let Some(raw_sess) = session.filter(|s| s.session_type == "ssh") {
        let sess = resolve_sftp_session_with_vault(&app, &raw_sess);
        let p = trimmed.clone();
        return tokio::task::spawn_blocking(move || {
            let mut backup_created = None;
            if do_backup {
                let bak = format!("{}.bak_{}", p, ts);
                let q_orig = crate::sh_single_quote(&p);
                let q_bak = crate::sh_single_quote(&bak);
                let check_and_cp = format!(
                    "if [ -f {} ]; then cp -p {} {} && echo BACKED_UP; fi",
                    q_orig, q_orig, q_bak
                );
                if let Ok(out) = run_sftp_ssh_cmd(&sess, &check_and_cp, 12) {
                    if out.contains("BACKED_UP") {
                        backup_created = Some(bak);
                    }
                }
            }
            write_sftp_file(&sess, &p, &content)?;
            Ok(DiffApplyResult {
                saved_path: p,
                backup_path: backup_created,
            })
        })
        .await
        .map_err(|e| format!("Remote diff apply task error: {}", e))?;
    }

    tokio::task::spawn_blocking(move || {
        apply_local_file_with_backup_sync(&trimmed, &content, do_backup, ts)
    })
    .await
    .map_err(|e| format!("Local diff apply task error: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_and_read_local_text_file_roundtrip_creates_parents_and_preserves_utf8() {
        let root = std::env::temp_dir().join(format!(
            "aiterminal_local_ops_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let file = root.join("nested").join("config.toml");
        let path_str = file.to_string_lossy().to_string();
        let payload = "title = \"AITerminal 配置\"\nport = 17380\n";

        let saved = save_local_text_file(path_str.clone(), payload.to_string())
            .expect("save_local_text_file should succeed");
        assert!(!saved.contains('\\'));
        let read_back = read_local_text_file(path_str.clone())
            .expect("read_local_text_file should succeed");
        assert_eq!(read_back, payload);

        let bytes = read_local_file_bytes(path_str).expect("read_local_file_bytes should succeed");
        assert_eq!(bytes, payload.as_bytes());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn apply_local_file_with_backup_creates_timestamped_backup_on_overwrite() {
        let root = std::env::temp_dir().join(format!(
            "aiterminal_local_backup_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let file = root.join("nginx.conf");
        let path_str = file.to_string_lossy().to_string();

        // First write on non-existent file produces no backup
        let first = apply_local_file_with_backup_sync(&path_str, "worker_processes 1;\n", true, 1000)
            .expect("initial apply");
        assert!(first.backup_path.is_none());

        // Overwrite with backup enabled copies previous content into `.bak_<ts>`
        let second = apply_local_file_with_backup_sync(&path_str, "worker_processes auto;\n", true, 2000)
            .expect("second apply");
        let bak_path = second.backup_path.expect("backup path should be present");
        assert!(bak_path.ends_with("nginx.conf.bak_2000"));
        assert_eq!(
            std::fs::read_to_string(&bak_path).expect("read backup"),
            "worker_processes 1;\n"
        );
        assert_eq!(
            std::fs::read_to_string(&file).expect("read updated file"),
            "worker_processes auto;\n"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn read_local_attachment_file_handles_text_images_and_guards_limits() {
        let root = std::env::temp_dir().join(format!(
            "aiterminal_local_attach_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("create temp test dir");

        // 1. Directory should be rejected before reading
        let dir_err = read_local_attachment_file(root.to_string_lossy().to_string(), None)
            .expect_err("directory must be rejected");
        assert_eq!(dir_err, "DIRECTORY_NOT_SUPPORTED");

        // 2. UTF-8 text file returns kind="text"
        let log_file = root.join("error.log");
        std::fs::write(&log_file, "ERROR: connection refused\n").expect("write log");
        let log_att = read_local_attachment_file(log_file.to_string_lossy().to_string(), None)
            .expect("read text attachment");
        assert_eq!(log_att.kind, "text");
        assert_eq!(log_att.name, "error.log");
        assert_eq!(log_att.content, "ERROR: connection refused\n");

        // 3. PNG image returns base64 Data URL with kind="image"
        let png_file = root.join("capture.png");
        let png_bytes: &[u8] = &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01];
        std::fs::write(&png_file, png_bytes).expect("write png");
        let img_att = read_local_attachment_file(png_file.to_string_lossy().to_string(), None)
            .expect("read image attachment");
        assert_eq!(img_att.kind, "image");
        assert_eq!(img_att.mime_type, "image/png");
        assert!(img_att.content.starts_with("data:image/png;base64,"));

        // 4. Oversized file is rejected cleanly
        let big_file = root.join("big.log");
        std::fs::write(&big_file, vec![b'a'; 2048]).expect("write big file");
        let big_err =
            read_local_attachment_file(big_file.to_string_lossy().to_string(), Some(1024))
                .expect_err("oversized file must be rejected");
        assert!(big_err.starts_with("FILE_TOO_LARGE:"));

        // 5. Binary PDF / NUL file is rejected cleanly
        let pdf_file = root.join("invoice.pdf");
        std::fs::write(&pdf_file, b"%PDF-1.7\n\x00binary").expect("write pdf");
        let pdf_err = read_local_attachment_file(pdf_file.to_string_lossy().to_string(), None)
            .expect_err("binary pdf must be rejected");
        assert!(pdf_err.starts_with("UNSUPPORTED_BINARY_FILE:"));

        // 6. Legacy .doc/.xls binary OLE2 file returns specific LEGACY_OFFICE_UNSUPPORTED code
        let doc_file = root.join("legacy.doc");
        std::fs::write(&doc_file, b"\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1legacy").expect("write doc");
        let doc_err = read_local_attachment_file(doc_file.to_string_lossy().to_string(), None)
            .expect_err("legacy .doc must return specific error");
        assert!(doc_err.starts_with("LEGACY_OFFICE_UNSUPPORTED:"));

        let _ = std::fs::remove_dir_all(&root);
    }
}
