//! Isolated per-session audit log persistence, ANSI/control-character sanitization,
//! and cross-platform native directory pickers.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[derive(Debug, Serialize, Deserialize)]
pub struct LogFileInfo {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
    pub modified_ts: u64,
}

fn sanitize_log_filename(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn epoch_secs_to_datetime_str(secs: u64) -> (String, String) {
    let days = secs / 86400;
    let rem_secs = secs % 86400;
    let hours = rem_secs / 3600;
    let minutes = (rem_secs % 3600) / 60;
    let seconds = rem_secs % 60;

    let z = days as i64 + 719468;
    let era = (if z >= 0 { z } else { z - 146096 }) / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };

    let date_str = format!("{:04}-{:02}-{:02}", y, m, d);
    let time_str = format!("{:02}:{:02}:{:02}", hours, minutes, seconds);
    (date_str, time_str)
}

fn resolve_log_dir(custom_dir: Option<String>) -> Result<PathBuf, String> {
    if let Some(d) = custom_dir.filter(|s| !s.trim().is_empty()) {
        Ok(PathBuf::from(d.trim()))
    } else {
        #[cfg(target_os = "windows")]
        let base = std::env::var("USERPROFILE")
            .map(PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir());
        #[cfg(not(target_os = "windows"))]
        let base = std::env::var("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir());
        Ok(base.join("Documents").join("AITerminal").join("logs"))
    }
}

static SESSION_LOG_FILES: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

pub(crate) fn close_session_log_internal(session_id: &str) {
    let mut guard = SESSION_LOG_FILES.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(map) = guard.as_mut() {
        map.remove(session_id);
    }
}

#[tauri::command]
pub fn close_session_log(session_id: String) -> Result<(), String> {
    close_session_log_internal(&session_id);
    Ok(())
}

#[tauri::command]
pub fn get_default_log_dir() -> Result<String, String> {
    resolve_log_dir(None).map(|p| p.to_string_lossy().to_string())
}

/// Returns true when `[` at `bracket_idx` is immediately preceded by a literal escape notation
/// in source code / Python repr / shell commands (e.g. `\x1b[`, `\033[`, `\e[`, `\u001b[`, `^[`),
/// so orphaned-CSI cleanup never corrupts printable escape-string literals.
fn is_literal_escape_notation_before(bytes: &[u8], bracket_idx: usize) -> bool {
    let prefix = &bytes[..bracket_idx];
    prefix.ends_with(b"\\x1b")
        || prefix.ends_with(b"\\x1B")
        || prefix.ends_with(b"\\033")
        || prefix.ends_with(b"\\e")
        || prefix.ends_with(b"\\u001b")
        || prefix.ends_with(b"\\u001B")
        || prefix.ends_with(b"^[")
}

/// Strips ANSI escape sequences (CSI, OSC, 2-char escapes) and control characters
/// from terminal output while preserving standard whitespace, tabs, newlines and UTF-8 characters.
pub fn strip_ansi_and_control_chars(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        let b = bytes[i];

        // 1. Check for ESC (0x1b / 27) sequences
        if b == 0x1b {
            i += 1;
            if i >= len {
                break;
            }
            match bytes[i] {
                // CSI: ESC [ ... (terminates on byte 0x40..=0x7E, like 'm', 'K', 'H', 'J', etc., or '=')
                b'[' => {
                    i += 1;
                    while i < len {
                        let c = bytes[i];
                        if (0x40..=0x7E).contains(&c) || c == b'=' {
                            i += 1;
                            break;
                        }
                        i += 1;
                    }
                }
                // OSC: ESC ] ... (terminates on BEL (0x07) or ST (ESC \))
                b']' => {
                    i += 1;
                    while i < len {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && i + 1 < len && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                }
                // 2-character escape sequences (e.g. ESC ( B, ESC ) 0, ESC # 8, ESC % G)
                b'(' | b')' | b'*' | b'+' | b'-' | b'.' | b'/' | b'#' | b'%' => {
                    i += 2;
                }
                // Single-character ESC codes (ESC =, ESC >, ESC M, ESC 7, ESC 8, etc.)
                _ => {
                    i += 1;
                }
            }
            continue;
        }

        // 2. Control characters: keep only '\n' (0x0A) and '\t' (0x09)
        if b < 0x20 {
            if b == b'\n' {
                out.push('\n');
            } else if b == b'\t' {
                out.push('\t');
            }
            i += 1;
            continue;
        } else if b == 0x7F {
            i += 1;
            continue;
        }

        // 2.1 Corrupted CSI sequence where ESC became '0' (e.g. 0[0m, 0[1m, 0[01;34m, 0[K, 0[?25h)
        if b == b'0' && i + 1 < len && bytes[i + 1] == b'[' && !is_literal_escape_notation_before(bytes, i + 1) {
            let mut j = i + 2;
            let has_q = j < len && bytes[j] == b'?';
            if has_q {
                j += 1;
            }
            let digit_start = j;
            while j < len && (bytes[j].is_ascii_digit() || bytes[j] == b';') {
                j += 1;
            }
            let has_digits = j > digit_start;
            let followed_by_word_or_close = j + 1 < len
                && (bytes[j + 1].is_ascii_alphanumeric() || bytes[j + 1] == b'_' || bytes[j + 1] == b']');
            if j < len
                && ((has_digits && (0x40..=0x7E).contains(&bytes[j]))
                    || (has_q && has_digits && (matches!(bytes[j], b'h' | b'l') || bytes[j] == b'='))
                    || (!has_q
                        && !has_digits
                        && matches!(bytes[j], b'm' | b'K' | b'H' | b'J')
                        && !followed_by_word_or_close))
                && !(j + 1 < len && bytes[j + 1] == b']')
            {
                i = j + 1;
                continue;
            }
        }

        // 2.2 Orphaned unescaped CSI sequences (e.g. [0m, [1m, [01;34m, [2J, bare [K/[H)
        if b == b'[' && !is_literal_escape_notation_before(bytes, i) {
            let mut j = i + 1;
            let has_q = j < len && bytes[j] == b'?';
            if has_q {
                j += 1;
            }
            let digit_start = j;
            while j < len && (bytes[j].is_ascii_digit() || bytes[j] == b';') {
                j += 1;
            }
            let has_digits = j > digit_start;
            let followed_by_word_or_close = j + 1 < len
                && (bytes[j + 1].is_ascii_alphanumeric() || bytes[j + 1] == b']');
            if j < len
                && ((has_digits && matches!(bytes[j], b'm' | b'K' | b'H' | b'J'))
                    || (has_q && has_digits && matches!(bytes[j], b'h' | b'l'))
                    || (!has_q
                        && !has_digits
                        && matches!(bytes[j], b'K' | b'H' | b'J')
                        && !followed_by_word_or_close))
                && !(j + 1 < len && bytes[j + 1] == b']')
            {
                i = j + 1;
                continue;
            }
        }

        // 3. Normal UTF-8 codepoint
        let ch_len = if (b & 0x80) == 0 {
            1
        } else if (b & 0xE0) == 0xC0 {
            2
        } else if (b & 0xF0) == 0xE0 {
            3
        } else if (b & 0xF8) == 0xF0 {
            4
        } else {
            1
        };

        if i + ch_len <= len {
            if let Ok(s) = std::str::from_utf8(&bytes[i..i + ch_len]) {
                out.push_str(s);
            }
            i += ch_len;
        } else {
            i += 1;
        }
    }

    // 4. Secondary pass on raw UTF-8 bytes so multi-byte characters are never corrupted
    let mut cleaned_bytes: Vec<u8> = Vec::with_capacity(out.len());
    let out_bytes = out.as_bytes();
    let out_len = out_bytes.len();
    let mut j = 0;
    while j < out_len {
        if out_bytes[j] == b'[' && !is_literal_escape_notation_before(out_bytes, j) {
            let mut k = j + 1;
            let has_q = k < out_len && out_bytes[k] == b'?';
            if has_q {
                k += 1;
            }
            while k < out_len && (out_bytes[k].is_ascii_digit() || out_bytes[k] == b';') {
                k += 1;
            }
            let followed_by_close_bracket = k + 1 < out_len && out_bytes[k + 1] == b']';
            if k < out_len
                && !followed_by_close_bracket
                && ((out_bytes[k] == b'm'
                    && (k > j + 1 || k + 1 == out_len || !out_bytes[k + 1].is_ascii_alphanumeric()))
                    || ((out_bytes[k] == b'K' || out_bytes[k] == b'H' || out_bytes[k] == b'J')
                        && (k > j + 1 || k + 1 == out_len || !out_bytes[k + 1].is_ascii_alphanumeric()))
                    || (has_q && (out_bytes[k] == b'h' || out_bytes[k] == b'l' || out_bytes[k] == b'=') && k > j + 2))
            {
                j = k + 1;
                continue;
            }
        }
        cleaned_bytes.push(out_bytes[j]);
        j += 1;
    }
    let cleaned_orphans = String::from_utf8_lossy(&cleaned_bytes);

    // Collapse excessive consecutive blank lines produced by full screen redraws (e.g. top/htop/clear)
    let mut cleaned_lines = Vec::new();
    let mut consecutive_empty = 0;
    for line in cleaned_orphans.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            consecutive_empty += 1;
            if consecutive_empty <= 1 {
                cleaned_lines.push("");
            }
        } else {
            consecutive_empty = 0;
            cleaned_lines.push(line);
        }
    }
    cleaned_lines.join("\n")
}

/// Byte-safe check for a leading `[HH:MM:SS]` timestamp prefix so multi-byte UTF-8 text
/// starting with `[` (e.g. `[中文日志]`) can never panic on non-char-boundary slicing.
pub(crate) fn has_leading_log_timestamp(trimmed: &str) -> bool {
    let bytes = trimmed.as_bytes();
    bytes.len() > 9
        && bytes[0] == b'['
        && bytes[9] == b']'
        && bytes[1..9].iter().all(|b| b.is_ascii_digit() || *b == b':')
}

#[tauri::command]
pub fn append_session_log(
    session_id: String,
    session_name: String,
    host: Option<String>,
    custom_dir: Option<String>,
    content: String,
) -> Result<(), String> {
    if content.is_empty() {
        return Ok(());
    }

    let cleaned_content = strip_ansi_and_control_chars(&content);
    if cleaned_content.trim().is_empty() {
        return Ok(());
    }

    let log_dir = resolve_log_dir(custom_dir)?;
    std::fs::create_dir_all(&log_dir).map_err(|e| format!("Failed to create log directory: {}", e))?;

    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let (date_str, time_str) = epoch_secs_to_datetime_str(now_secs);

    let filename = {
        let mut guard = SESSION_LOG_FILES.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        if let Some(existing) = map.get(&session_id) {
            existing.clone()
        } else {
            let time_file_str = time_str.replace(':', "-");
            let clean_target = host.as_deref().unwrap_or(&session_name);
            let clean_name = sanitize_log_filename(clean_target);
            let candidate = format!("{}_{}_{}.log", clean_name, date_str, time_file_str);
            let final_name = if log_dir.join(&candidate).exists() {
                let short_id: String = session_id
                    .chars()
                    .filter(|c| c.is_alphanumeric())
                    .take(6)
                    .collect();
                format!("{}_{}_{}_{}.log", clean_name, date_str, time_file_str, short_id)
            } else {
                candidate
            };
            map.insert(session_id.clone(), final_name.clone());
            final_name
        }
    };
    let file_path = log_dir.join(&filename);

    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file_path)
        .map_err(|e| format!("Failed to open log file: {}", e))?;

    use std::io::Write;
    let trimmed = cleaned_content.trim_start();
    let formatted_chunk = if has_leading_log_timestamp(trimmed) {
        format!("{}\n", cleaned_content.trim_end())
    } else {
        format!("[{}] {}\n", time_str, cleaned_content.trim_end())
    };

    file.write_all(formatted_chunk.as_bytes())
        .map_err(|e| format!("Failed to write log file: {}", e))?;
    Ok(())
}

#[tauri::command]
pub fn list_session_logs(
    session_id: String,
    session_name: String,
    host: Option<String>,
    custom_dir: Option<String>,
) -> Result<Vec<LogFileInfo>, String> {
    let log_dir = resolve_log_dir(custom_dir)?;
    if !log_dir.is_dir() {
        return Ok(Vec::new());
    }
    let clean_target = host.as_deref().unwrap_or(&session_name);
    let target_prefix = sanitize_log_filename(clean_target).to_lowercase();
    let name_prefix = sanitize_log_filename(&session_name).to_lowercase();
    let id_clean = sanitize_log_filename(&session_id).to_lowercase();

    let is_local_session = host.as_deref().map(|h| h.trim().is_empty()).unwrap_or(true)
        && (name_prefix.contains("local")
            || name_prefix.contains("本地")
            || name_prefix.contains("powershell")
            || id_clean.contains("local"));

    let mut logs = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&log_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                let fname = path.file_name().unwrap_or_default().to_string_lossy().to_string();
                let lower_name = fname.to_lowercase();
                if lower_name.ends_with(".log") {
                    let is_match = lower_name.starts_with(&target_prefix)
                        || lower_name.starts_with(&name_prefix)
                        || lower_name.contains(&id_clean)
                        || (is_local_session
                            && (lower_name.contains("本地")
                                || lower_name.contains("local")
                                || lower_name.contains("powershell")));
                    if is_match {
                        let metadata = entry.metadata().ok();
                        let size_bytes = metadata.as_ref().map(|m| m.len()).unwrap_or(0);
                        let modified_ts = metadata
                            .and_then(|m| m.modified().ok())
                            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                            .map(|d| d.as_secs())
                            .unwrap_or(0);
                        logs.push(LogFileInfo {
                            name: fname,
                            path: path.to_string_lossy().to_string(),
                            size_bytes,
                            modified_ts,
                        });
                    }
                }
            }
        }
    }
    logs.sort_by(|a, b| b.modified_ts.cmp(&a.modified_ts));
    Ok(logs)
}

#[tauri::command]
pub fn list_all_session_logs(custom_dir: Option<String>) -> Result<Vec<LogFileInfo>, String> {
    let log_dir = resolve_log_dir(custom_dir)?;
    if !log_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut logs = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&log_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                let fname = path.file_name().unwrap_or_default().to_string_lossy().to_string();
                let lower_name = fname.to_lowercase();
                if lower_name.ends_with(".log") {
                    let metadata = entry.metadata().ok();
                    let size_bytes = metadata.as_ref().map(|m| m.len()).unwrap_or(0);
                    let modified_ts = metadata
                        .and_then(|m| m.modified().ok())
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_secs())
                        .unwrap_or(0);
                    logs.push(LogFileInfo {
                        name: fname,
                        path: path.to_string_lossy().to_string(),
                        size_bytes,
                        modified_ts,
                    });
                }
            }
        }
    }
    logs.sort_by(|a, b| b.modified_ts.cmp(&a.modified_ts));
    Ok(logs)
}

#[tauri::command]
pub fn read_session_log_content(path: String, max_bytes: Option<usize>) -> Result<String, String> {
    let p = Path::new(&path);
    if !p.is_file() {
        return Err("Log file does not exist".to_string());
    }
    let mut file = std::fs::File::open(p).map_err(|e| format!("Failed to open log file: {}", e))?;
    use std::io::Read;
    let limit = max_bytes.unwrap_or(2 * 1024 * 1024);
    let mut buf = Vec::new();
    let _ = (&mut file).take(limit as u64).read_to_end(&mut buf);
    let raw_text = String::from_utf8_lossy(&buf).to_string();
    Ok(strip_ansi_and_control_chars(&raw_text))
}

#[tauri::command]
pub fn delete_session_log(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if p.is_file() {
        std::fs::remove_file(p).map_err(|e| format!("Failed to delete log file: {}", e))?;
    }
    Ok(())
}

#[tauri::command]
pub fn open_log_folder(path: Option<String>) -> Result<(), String> {
    let target_dir = resolve_log_dir(path)?;
    std::fs::create_dir_all(&target_dir).map_err(|e| format!("Failed to create log directory: {}", e))?;
    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("explorer.exe")
            .arg(&target_dir)
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(&target_dir).spawn();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = std::process::Command::new("xdg-open").arg(&target_dir).spawn();
    }
    Ok(())
}

pub(crate) fn pick_directory_blocking(description: &str) -> Result<Option<String>, String> {
    let safe_desc = description
        .chars()
        .filter(|c| !matches!(c, '"' | '\'' | '`' | '$' | '\r' | '\n'))
        .collect::<String>();
    let prompt = if safe_desc.trim().is_empty() {
        "Select Directory".to_string()
    } else {
        safe_desc
    };

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let ps_cmd = format!(
            "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); \
Add-Type -AssemblyName System.Windows.Forms; \
$d = New-Object System.Windows.Forms.FolderBrowserDialog; \
$d.Description = '{}'; \
$d.ShowNewFolderButton = $true; \
if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {{ \
    [Console]::Out.Write($d.SelectedPath) \
}}",
            prompt
        );
        let mut cmd = std::process::Command::new("powershell");
        cmd.args(["-NoProfile", "-STA", "-Command", &ps_cmd]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        let output = cmd
            .output()
            .map_err(|e| format!("Failed to open directory picker: {}", e))?;
        let res = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !res.is_empty() && Path::new(&res).is_dir() {
            return Ok(Some(res));
        }
        return Ok(None);
    }

    #[cfg(target_os = "macos")]
    {
        let script = format!("POSIX path of (choose folder with prompt \"{}\")", prompt);
        let output = std::process::Command::new("osascript")
            .args(["-e", &script])
            .output()
            .map_err(|e| format!("Failed to open macOS directory picker: {}", e))?;
        if !output.status.success() {
            return Ok(None);
        }
        let res = String::from_utf8_lossy(&output.stdout)
            .trim()
            .trim_end_matches('/')
            .to_string();
        if !res.is_empty() && Path::new(&res).is_dir() {
            return Ok(Some(res));
        }
        return Ok(None);
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        if let Ok(output) = std::process::Command::new("zenity")
            .args(["--file-selection", "--directory", "--title", &prompt])
            .output()
        {
            if output.status.success() {
                let res = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !res.is_empty() && Path::new(&res).is_dir() {
                    return Ok(Some(res));
                }
            }
            return Ok(None);
        }
        if let Ok(output) = std::process::Command::new("kdialog")
            .args(["--getexistingdirectory", ".", "--title", &prompt])
            .output()
        {
            if output.status.success() {
                let res = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !res.is_empty() && Path::new(&res).is_dir() {
                    return Ok(Some(res));
                }
            }
        }
        Ok(None)
    }
}

#[tauri::command]
pub async fn pick_directory(title: Option<String>) -> Result<Option<String>, String> {
    let prompt = title.unwrap_or_else(|| "Select AITerminal Directory".to_string());
    tokio::task::spawn_blocking(move || pick_directory_blocking(&prompt))
        .await
        .map_err(|e| format!("Directory picker task failed: {}", e))?
}

#[tauri::command]
pub async fn pick_log_directory() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(|| pick_directory_blocking("Select AITerminal Session Log Directory"))
        .await
        .map_err(|e| format!("Directory picker task failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn test_strip_ansi_preserves_utf8_chinese_idempotently() {
        let sample = "[08:21:19] $ grep -Ec '(vmx|svm)' /proc/cpuinfo # 大于 0 才行\n\x1b[32m测试通过\x1b[0m\n[01;34morphaned_csi[0m";
        let once = strip_ansi_and_control_chars(sample);
        assert!(once.contains("# 大于 0 才行"), "once={}", once);
        assert!(once.contains("测试通过"), "once={}", once);
        assert!(once.contains("orphaned_csi"), "once={}", once);
        assert!(!once.contains("[0m"), "once={}", once);
        let twice = strip_ansi_and_control_chars(&once);
        assert_eq!(once, twice);
    }

    #[test]
    fn test_strip_ansi_preserves_literal_escape_text_and_brackets() {
        let sample = r"HEAD= b'\x1b[?1h\x1b=\x1b[?25l\x1b[H\x1b[2J\x1b[0m'
printf '\033[38;5;82m%s\033[0m\n' 'OK'
[10m] task completed in [5h] with [2l] retries";
        let out = strip_ansi_and_control_chars(sample);
        assert!(out.contains(r"\x1b[?1h\x1b=\x1b[?25l\x1b[H\x1b[2J\x1b[0m"), "out={}", out);
        assert!(out.contains(r"\033[38;5;82m%s\033[0m"), "out={}", out);
        assert!(out.contains("[10m] task completed in [5h] with [2l] retries"), "out={}", out);
    }

    #[test]
    fn test_strip_ansi_preserves_mcp_tags_and_brackets() {
        let sample = "[21:43:20] [MCP] $ Write-Output \"test\" (Exit: 0, 24ms)\nPython 3.10.11 (Apr  5 2023, 00:38:17) [MSC v.1929 64 bit (AMD64)] on win32\n10[MCP] arr0[foo] [AAA] [zzz] [==== 100%] [AI PROMPT]\n0[0mhello0[1;32m world0[?25h[01;34mtext[0m0[K [H";
        let out = strip_ansi_and_control_chars(sample);
        assert!(out.contains("[21:43:20] [MCP] $ Write-Output \"test\""), "out={}", out);
        assert!(out.contains("[MSC v.1929 64 bit (AMD64)] on win32"), "out={}", out);
        assert!(out.contains("10[MCP] arr0[foo] [AAA] [zzz] [==== 100%] [AI PROMPT]"), "out={}", out);
        assert!(out.contains("hello worldtext"), "out={}", out);
        assert!(!out.contains("0[0m") && !out.contains("0[?25h") && !out.contains("[01;34m"), "out={}", out);
    }

    #[test]
    fn test_log_timestamp_detection_never_panics_on_cjk_brackets() {
        assert!(has_leading_log_timestamp("[21:43:20] hello"));
        assert!(!has_leading_log_timestamp("[中文日志内容] test"));
        assert!(!has_leading_log_timestamp("[AI PROMPT] query"));
        assert!(!has_leading_log_timestamp("[12:34:56"));
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(96))]
        #[test]
        fn session_logs_sanitizers_are_panic_free_on_arbitrary_utf8(raw in ".*") {
            let cleaned = strip_ansi_and_control_chars(&raw);
            let _ = strip_ansi_and_control_chars(&cleaned);
            let _ = sanitize_log_filename(&raw);
            let _ = has_leading_log_timestamp(&raw);
        }
    }
}
