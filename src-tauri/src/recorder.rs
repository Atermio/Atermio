//! Asciinema v2 (`.cast`) compatible vector terminal session recorder & exporter.
//!
//! Features:
//! - Records raw ANSI output (`"o"`), terminal resize (`"r"`), and structured chapter markers (`"m"`).
//! - Privacy-first: supports secret suppression windows (for password / 2FA injection) and inline
//!   redaction of common credentials (API keys, Bearer tokens, private key blocks).
//! - Exports both standard `.cast` files and zero-dependency self-contained offline `.html` players.
//! - Extracts clean ANSI-stripped chronological transcripts for AI postmortem / Skill / KB generation.

use chrono::{Local, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::State;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingMeta {
    pub id: String,
    pub path: String,
    pub filename: String,
    pub title: String,
    pub session_id: String,
    pub host: String,
    pub protocol: String,
    pub cols: u16,
    pub rows: u16,
    pub started_at: i64,
    pub duration_secs: f64,
    pub size_bytes: u64,
    pub markers_count: usize,
    pub has_dom_replay: bool,
    pub dom_events_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingStatus {
    pub recording: bool,
    pub session_id: String,
    pub recording_id: Option<String>,
    pub path: Option<String>,
    pub elapsed_secs: f64,
    pub bytes_written: u64,
    pub markers_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingMarker {
    pub time: f64,
    pub kind: String, // "cmd" | "error" | "ai" | "manual"
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CastEvent {
    pub time: f64,
    pub code: String, // "o" | "r" | "m"
    pub data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CastPlaybackData {
    pub version: u32,
    pub width: u16,
    pub height: u16,
    pub timestamp: i64,
    pub title: String,
    pub host: String,
    pub protocol: String,
    pub duration_secs: f64,
    pub events: Vec<CastEvent>,
    pub markers: Vec<RecordingMarker>,
}

struct ActiveRecording {
    id: String,
    path: PathBuf,
    writer: BufWriter<File>,
    rrweb_writer: Option<BufWriter<File>>,
    rrweb_events_count: usize,
    started_instant: Instant,
    redact_secrets: bool,
    suppress_until: Option<Instant>,
    bytes_written: u64,
    markers_count: usize,
    in_private_key_block: bool,
}

/// Companion DOM-level rrweb NDJSON sidecar path for a `.cast` recording.
pub fn rrweb_sidecar_path(cast_path: &Path) -> PathBuf {
    if let Some(stem) = cast_path.file_stem() {
        let mut p = cast_path.to_path_buf();
        let mut name = stem.to_os_string();
        name.push(".rrweb.ndjson");
        p.set_file_name(name);
        return p;
    }
    let mut os = cast_path.as_os_str().to_os_string();
    os.push(".rrweb.ndjson");
    PathBuf::from(os)
}

struct RrwebSidecarStats {
    exists: bool,
    events_count: usize,
    size_bytes: u64,
    duration_secs: f64,
}

fn extract_json_timestamp_ms(line: &str) -> Option<f64> {
    // Fast scan for `"timestamp":<num>` to avoid full DOM-tree JSON parsing while listing files
    let key = "\"timestamp\":";
    let idx = line.rfind(key).or_else(|| line.find(key))?;
    let rest = line[idx + key.len()..].trim_start();
    let num_len = rest
        .bytes()
        .take_while(|b| b.is_ascii_digit() || *b == b'.')
        .count();
    if num_len == 0 {
        return None;
    }
    rest[..num_len].parse::<f64>().ok()
}

fn inspect_rrweb_sidecar(cast_path: &Path) -> RrwebSidecarStats {
    let sidecar = rrweb_sidecar_path(cast_path);
    let Ok(meta) = std::fs::metadata(&sidecar) else {
        return RrwebSidecarStats {
            exists: false,
            events_count: 0,
            size_bytes: 0,
            duration_secs: 0.0,
        };
    };
    let Ok(file) = File::open(&sidecar) else {
        return RrwebSidecarStats {
            exists: false,
            events_count: 0,
            size_bytes: 0,
            duration_secs: 0.0,
        };
    };
    let reader = BufReader::new(file);
    let mut count = 0usize;
    let mut first_ts: Option<f64> = None;
    let mut last_ts: Option<f64> = None;
    for line_res in reader.lines() {
        let Ok(line) = line_res else { continue };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        count += 1;
        if let Some(ts) = extract_json_timestamp_ms(trimmed) {
            if first_ts.is_none() {
                first_ts = Some(ts);
            }
            last_ts = Some(ts);
        }
    }
    let duration_secs = match (first_ts, last_ts) {
        (Some(a), Some(b)) if b > a => (b - a) / 1000.0,
        _ => 0.0,
    };
    RrwebSidecarStats {
        exists: count >= 2,
        events_count: count,
        size_bytes: meta.len(),
        duration_secs,
    }
}

#[derive(Clone, Default)]
pub struct SessionRecorderManager {
    active: Arc<Mutex<HashMap<String, ActiveRecording>>>,
}

pub fn get_recordings_dir(custom_log_dir: Option<&str>) -> PathBuf {
    let base = if let Some(custom) = custom_log_dir.map(str::trim).filter(|s| !s.is_empty()) {
        PathBuf::from(custom)
    } else {
        #[cfg(target_os = "windows")]
        let home = std::env::var("USERPROFILE")
            .map(PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir());
        #[cfg(not(target_os = "windows"))]
        let home = std::env::var("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir());
        home.join("Documents").join("AITerminal").join("logs")
    };
    let dir = base.join("recordings");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn sanitize_filename_part(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('_');
    if trimmed.is_empty() {
        "session".to_string()
    } else {
        trimmed.chars().take(40).collect()
    }
}

/// Fast inline credential sanitizer for terminal output chunks.
pub fn redact_sensitive_chunk(input: &str, in_private_key_block: &mut bool) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(input.len());
    for segment in input.split_inclusive('\n') {
        if segment.contains("-----BEGIN ") && segment.contains("PRIVATE KEY-----") {
            *in_private_key_block = true;
            out.push_str("[REDACTED PRIVATE KEY BLOCK]\r\n");
            continue;
        }
        if *in_private_key_block {
            if segment.contains("-----END ") && segment.contains("PRIVATE KEY-----") {
                *in_private_key_block = false;
            }
            continue;
        }
        out.push_str(&redact_inline_tokens(segment));
    }
    out
}

fn redact_inline_tokens(line: &str) -> String {
    let mut res = line.to_string();
    // Redact common bearer / OpenAI / AWS / GitHub token patterns
    let prefixes = [
        ("Bearer ", 16),
        ("sk-", 20),
        ("ghp_", 20),
        ("github_pat_", 20),
        ("glpat-", 16),
        ("AKIA", 16),
    ];
    for (prefix, min_len) in prefixes {
        let mut search_from = 0usize;
        while let Some(rel_idx) = res[search_from..].find(prefix) {
            let start = search_from + rel_idx;
            let token_start = start + prefix.len();
            let rest = &res[token_start..];
            let token_len = rest
                .bytes()
                .take_while(|b| {
                    b.is_ascii_alphanumeric()
                        || *b == b'-'
                        || *b == b'_'
                        || *b == b'.'
                        || *b == b'='
                })
                .count();
            if token_len >= min_len {
                let replacement = format!("{}***REDACTED***", prefix);
                res.replace_range(start..token_start + token_len, &replacement);
                search_from = start + replacement.len();
            } else {
                search_from = token_start;
            }
        }
    }
    res
}

/// Strips ANSI CSI/OSC sequences for clean AI transcript extraction.
pub fn strip_ansi_sequences(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b {
            if i + 1 < bytes.len() {
                match bytes[i + 1] {
                    b'[' => {
                        i += 2;
                        while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                            i += 1;
                        }
                        if i < bytes.len() {
                            i += 1;
                        }
                        continue;
                    }
                    b']' => {
                        i += 2;
                        while i < bytes.len() {
                            if bytes[i] == 0x07 {
                                i += 1;
                                break;
                            }
                            if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                                i += 2;
                                break;
                            }
                            i += 1;
                        }
                        continue;
                    }
                    _ => {
                        i += 2;
                        continue;
                    }
                }
            }
        }
        if bytes[i] == b'\r' {
            i += 1;
            continue;
        }
        if bytes[i] < 0x20 && bytes[i] != b'\n' && bytes[i] != b'\t' {
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

impl SessionRecorderManager {
    pub fn new() -> Self {
        Self {
            active: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn is_recording(&self, session_id: &str) -> bool {
        self.active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(session_id)
    }

    pub fn start(
        &self,
        session_id: String,
        title: String,
        host: String,
        protocol: String,
        cols: u16,
        rows: u16,
        redact_secrets: bool,
        custom_log_dir: Option<&str>,
    ) -> Result<RecordingStatus, String> {
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.get(&session_id) {
            return Ok(RecordingStatus {
                recording: true,
                session_id,
                recording_id: Some(existing.id.clone()),
                path: Some(existing.path.to_string_lossy().to_string()),
                elapsed_secs: existing.started_instant.elapsed().as_secs_f64(),
                bytes_written: existing.bytes_written,
                markers_count: existing.markers_count,
            });
        }

        let dir = get_recordings_dir(custom_log_dir);
        let ts_tag = Local::now().format("%Y%m%d_%H%M%S").to_string();
        let rec_id = format!("rec-{}-{}", ts_tag, &uuid::Uuid::new_v4().to_string()[..6]);
        let name_part = sanitize_filename_part(if host.trim().is_empty() { &title } else { &host });
        let filename = format!("{}_{}.cast", ts_tag, name_part);
        let path = dir.join(filename);

        let file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&path)
            .map_err(|e| format!("Failed creating recording file: {}", e))?;
        let mut writer = BufWriter::new(file);

        let now_ts = Utc::now().timestamp();
        let header = serde_json::json!({
            "version": 2,
            "width": cols.max(20),
            "height": rows.max(5),
            "timestamp": now_ts,
            "title": title,
            "env": { "TERM": "xterm-256color" },
            "aiterminal": {
                "id": rec_id,
                "session_id": session_id,
                "host": host,
                "protocol": protocol,
                "redacted": redact_secrets
            }
        });
        let header_line = format!("{}\n", header);
        writer
            .write_all(header_line.as_bytes())
            .map_err(|e| format!("Failed writing cast header: {}", e))?;
        let _ = writer.flush();

        let bytes_written = header_line.len() as u64;
        guard.insert(
            session_id.clone(),
            ActiveRecording {
                id: rec_id.clone(),
                path: path.clone(),
                writer,
                rrweb_writer: None,
                rrweb_events_count: 0,
                started_instant: Instant::now(),
                redact_secrets,
                suppress_until: None,
                bytes_written,
                markers_count: 0,
                in_private_key_block: false,
            },
        );

        Ok(RecordingStatus {
            recording: true,
            session_id,
            recording_id: Some(rec_id),
            path: Some(path.to_string_lossy().to_string()),
            elapsed_secs: 0.0,
            bytes_written,
            markers_count: 0,
        })
    }

    pub fn stop(&self, session_id: &str) -> Result<RecordingStatus, String> {
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut rec) = guard.remove(session_id) {
            let _ = rec.writer.flush();
            if let Some(ref mut rw) = rec.rrweb_writer {
                let _ = rw.flush();
            }
            Ok(RecordingStatus {
                recording: false,
                session_id: session_id.to_string(),
                recording_id: Some(rec.id),
                path: Some(rec.path.to_string_lossy().to_string()),
                elapsed_secs: rec.started_instant.elapsed().as_secs_f64(),
                bytes_written: rec.bytes_written,
                markers_count: rec.markers_count,
            })
        } else {
            Ok(RecordingStatus {
                recording: false,
                session_id: session_id.to_string(),
                recording_id: None,
                path: None,
                elapsed_secs: 0.0,
                bytes_written: 0,
                markers_count: 0,
            })
        }
    }

    /// Flushes and cleanly closes every active asciicast / rrweb recording on application exit.
    pub fn stop_all(&self) {
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        for (_, mut rec) in guard.drain() {
            let _ = rec.writer.flush();
            if let Some(ref mut rw) = rec.rrweb_writer {
                let _ = rw.flush();
            }
        }
    }

    pub fn status(&self, session_id: &str) -> RecordingStatus {
        let guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(rec) = guard.get(session_id) {
            RecordingStatus {
                recording: true,
                session_id: session_id.to_string(),
                recording_id: Some(rec.id.clone()),
                path: Some(rec.path.to_string_lossy().to_string()),
                elapsed_secs: rec.started_instant.elapsed().as_secs_f64(),
                bytes_written: rec.bytes_written,
                markers_count: rec.markers_count,
            }
        } else {
            RecordingStatus {
                recording: false,
                session_id: session_id.to_string(),
                recording_id: None,
                path: None,
                elapsed_secs: 0.0,
                bytes_written: 0,
                markers_count: 0,
            }
        }
    }

    fn resolve_active_key<'a>(
        map: &'a mut HashMap<String, ActiveRecording>,
        session_id: &str,
    ) -> Option<&'a mut ActiveRecording> {
        if map.contains_key(session_id) {
            return map.get_mut(session_id);
        }
        if let Some(stripped) = session_id.strip_prefix("native-pty-") {
            if map.contains_key(stripped) {
                return map.get_mut(stripped);
            }
        }
        let prefixed = format!("native-pty-{}", session_id);
        if map.contains_key(&prefixed) {
            return map.get_mut(&prefixed);
        }
        None
    }

    /// Suppresses echo capture briefly when injecting a password or 2FA code.
    pub fn suppress_secret_window(&self, session_id: &str, duration_ms: u64) {
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(rec) = Self::resolve_active_key(&mut guard, session_id) {
            rec.suppress_until = Some(Instant::now() + Duration::from_millis(duration_ms.min(5000)));
        }
    }

    /// Fast hot-path hook for PTY & DeviceSession output streams.
    pub fn record_output(&self, session_id: &str, raw_text: &str) {
        if raw_text.is_empty() {
            return;
        }
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        let Some(rec) = Self::resolve_active_key(&mut guard, session_id) else {
            return;
        };
        let elapsed = (rec.started_instant.elapsed().as_secs_f64() * 1000.0).round() / 1000.0;
        let payload = if let Some(until) = rec.suppress_until {
            if Instant::now() < until {
                // Only mask printable echo bytes while keeping newlines
                if raw_text.contains('\n') || raw_text.contains('\r') {
                    rec.suppress_until = None;
                    "******\r\n".to_string()
                } else {
                    "*".repeat(raw_text.chars().count().min(8))
                }
            } else {
                rec.suppress_until = None;
                if rec.redact_secrets {
                    redact_sensitive_chunk(raw_text, &mut rec.in_private_key_block)
                } else {
                    raw_text.to_string()
                }
            }
        } else if rec.redact_secrets {
            redact_sensitive_chunk(raw_text, &mut rec.in_private_key_block)
        } else {
            raw_text.to_string()
        };

        let line = serde_json::json!([elapsed, "o", payload]).to_string() + "\n";
        if rec.writer.write_all(line.as_bytes()).is_ok() {
            rec.bytes_written += line.len() as u64;
            let _ = rec.writer.flush();
        }
    }

    pub fn record_resize(&self, session_id: &str, cols: u16, rows: u16) {
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        let Some(rec) = Self::resolve_active_key(&mut guard, session_id) else {
            return;
        };
        let elapsed = (rec.started_instant.elapsed().as_secs_f64() * 1000.0).round() / 1000.0;
        let dim = format!("{}x{}", cols.max(20), rows.max(5));
        let line = serde_json::json!([elapsed, "r", dim]).to_string() + "\n";
        if rec.writer.write_all(line.as_bytes()).is_ok() {
            rec.bytes_written += line.len() as u64;
            let _ = rec.writer.flush();
        }
    }

    pub fn add_marker(&self, session_id: &str, kind: &str, label: &str) -> Result<RecordingMarker, String> {
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        let rec = guard
            .get_mut(session_id)
            .ok_or_else(|| "No active recording for this session".to_string())?;
        let elapsed = (rec.started_instant.elapsed().as_secs_f64() * 1000.0).round() / 1000.0;
        let clean_label: String = label.trim().chars().take(160).collect();
        let meta_str = serde_json::json!({
            "kind": kind,
            "label": clean_label,
        })
        .to_string();
        let line = serde_json::json!([elapsed, "m", meta_str]).to_string() + "\n";
        rec.writer
            .write_all(line.as_bytes())
            .map_err(|e| format!("Failed writing marker: {}", e))?;
        let _ = rec.writer.flush();
        rec.bytes_written += line.len() as u64;
        rec.markers_count += 1;
        Ok(RecordingMarker {
            time: elapsed,
            kind: kind.to_string(),
            label: clean_label,
        })
    }

    /// Streams serialized rrweb DOM events into the companion `.rrweb.ndjson` sidecar file.
    pub fn append_rrweb_events(
        &self,
        session_id: &str,
        events_json: &[String],
    ) -> Result<usize, String> {
        if events_json.is_empty() {
            return Ok(0);
        }
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        let Some(rec) = Self::resolve_active_key(&mut guard, session_id) else {
            return Ok(0);
        };
        if rec.rrweb_writer.is_none() {
            let sidecar_path = rrweb_sidecar_path(&rec.path);
            let file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&sidecar_path)
                .map_err(|e| format!("Failed opening rrweb sidecar file: {}", e))?;
            rec.rrweb_writer = Some(BufWriter::new(file));
        }
        let Some(writer) = rec.rrweb_writer.as_mut() else {
            return Err("rrweb sidecar writer not initialized".to_string());
        };
        let mut written = 0usize;
        for raw in events_json {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            writer
                .write_all(trimmed.as_bytes())
                .map_err(|e| format!("Failed writing rrweb event: {}", e))?;
            writer
                .write_all(b"\n")
                .map_err(|e| format!("Failed writing rrweb newline: {}", e))?;
            rec.bytes_written += (trimmed.len() + 1) as u64;
            rec.rrweb_events_count += 1;
            written += 1;
        }
        let _ = writer.flush();
        Ok(written)
    }
}

pub fn parse_cast_file(path: &Path) -> Result<CastPlaybackData, String> {
    let file = File::open(path).map_err(|e| format!("Failed opening recording file: {}", e))?;
    let reader = BufReader::new(file);
    let mut lines = reader.lines();
    let header_line = lines
        .next()
        .ok_or_else(|| "Empty recording file".to_string())?
        .map_err(|e| format!("Failed reading cast header: {}", e))?;
    let header: serde_json::Value = serde_json::from_str(&header_line)
        .map_err(|e| format!("Invalid cast header JSON: {}", e))?;

    let version = header.get("version").and_then(|v| v.as_u64()).unwrap_or(2) as u32;
    let width = header.get("width").and_then(|v| v.as_u64()).unwrap_or(100) as u16;
    let height = header.get("height").and_then(|v| v.as_u64()).unwrap_or(30) as u16;
    let timestamp = header.get("timestamp").and_then(|v| v.as_i64()).unwrap_or(0);
    let title = header
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("Terminal Recording")
        .to_string();
    let host = header
        .pointer("/aiterminal/host")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let protocol = header
        .pointer("/aiterminal/protocol")
        .and_then(|v| v.as_str())
        .unwrap_or("local")
        .to_string();

    let mut events = Vec::new();
    let mut markers = Vec::new();
    let mut max_time = 0.0f64;

    for line_res in lines {
        let Ok(line) = line_res else { continue };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(arr) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };
        let Some(items) = arr.as_array() else { continue };
        if items.len() < 3 {
            continue;
        }
        let t = items[0].as_f64().unwrap_or(0.0).max(0.0);
        let code = items[1].as_str().unwrap_or("o").to_string();
        let data = items[2].as_str().unwrap_or("").to_string();
        if t > max_time {
            max_time = t;
        }
        if code == "m" {
            if let Ok(m_obj) = serde_json::from_str::<serde_json::Value>(&data) {
                markers.push(RecordingMarker {
                    time: t,
                    kind: m_obj
                        .get("kind")
                        .and_then(|v| v.as_str())
                        .unwrap_or("manual")
                        .to_string(),
                    label: m_obj
                        .get("label")
                        .and_then(|v| v.as_str())
                        .unwrap_or(&data)
                        .to_string(),
                });
            } else {
                markers.push(RecordingMarker {
                    time: t,
                    kind: "manual".to_string(),
                    label: data.clone(),
                });
            }
        }
        events.push(CastEvent { time: t, code, data });
    }

    Ok(CastPlaybackData {
        version,
        width,
        height,
        timestamp,
        title,
        host,
        protocol,
        duration_secs: max_time,
        events,
        markers,
    })
}

pub fn build_standalone_html(cast: &CastPlaybackData) -> String {
    let safe_title = cast
        .title
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let payload_json = serde_json::to_string(cast)
        .unwrap_or_else(|_| "{}".to_string())
        .replace("</script>", "<\\/script>");

    format!(
        r##"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>{safe_title} — AITerminal Replay</title>
<style>
  :root {{ color-scheme: dark; }}
  body {{ margin:0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background:#090d16; color:#e2e8f0; display:flex; flex-direction:column; height:100vh; }}
  header {{ padding:12px 20px; border-bottom:1px solid #1e293b; display:flex; align-items:center; justify-content:space-between; background:#0c1220; }}
  header h1 {{ margin:0; font-size:15px; font-weight:600; }}
  .meta {{ font-size:12px; color:#94a3b8; }}
  main {{ flex:1; display:flex; overflow:hidden; }}
  #screen {{ flex:1; padding:16px 20px; overflow:auto; font-family: "JetBrains Mono", Consolas, monospace; font-size:13px; line-height:1.45; white-space:pre-wrap; word-break:break-all; background:#070b13; }}
  aside {{ width:260px; border-left:1px solid #1e293b; background:#0c1220; padding:12px; overflow:auto; }}
  .marker {{ padding:6px 8px; border-radius:8px; cursor:pointer; font-size:12px; margin-bottom:6px; border:1px solid #1e293b; background:#111827; }}
  .marker:hover {{ border-color:#6366f1; }}
  footer {{ padding:10px 20px; border-top:1px solid #1e293b; background:#0c1220; display:flex; align-items:center; gap:12px; }}
  button, select {{ background:#1e293b; color:#e2e8f0; border:1px solid #334155; border-radius:8px; padding:6px 12px; cursor:pointer; font-size:12px; }}
  button:hover {{ border-color:#6366f1; }}
  input[type=range] {{ flex:1; accent-color:#6366f1; }}
</style>
</head>
<body>
<header>
  <div>
    <h1>{safe_title}</h1>
    <div class="meta" id="metaLine"></div>
  </div>
  <div class="meta">AITerminal Offline Vector Replay</div>
</header>
<main>
  <pre id="screen"></pre>
  <aside id="markersPane"><strong>Markers</strong><div id="markersList" style="margin-top:8px;"></div></aside>
</main>
<footer>
  <button id="playBtn">Play</button>
  <span id="timeLabel" class="meta">00:00 / 00:00</span>
  <input id="seek" type="range" min="0" max="100" step="0.1" value="0" />
  <select id="speed">
    <option value="0.5">0.5x</option>
    <option value="1" selected>1x</option>
    <option value="2">2x</option>
    <option value="4">4x</option>
  </select>
</footer>
<script>
const CAST = {payload_json};
const screen = document.getElementById('screen');
const playBtn = document.getElementById('playBtn');
const seek = document.getElementById('seek');
const speedSel = document.getElementById('speed');
const timeLabel = document.getElementById('timeLabel');
const markersList = document.getElementById('markersList');
document.getElementById('metaLine').textContent = (CAST.host ? CAST.host + ' · ' : '') + CAST.protocol + ' · ' + CAST.width + 'x' + CAST.height;

function stripAnsi(s) {{ return s.replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\r/g, ''); }}
function fmt(t) {{ const total = Math.max(0, Math.floor(t)); const h = Math.floor(total/3600), m = Math.floor((total%3600)/60), s = total%60; if (h > 0) return h+'h '+String(m).padStart(2,'0')+'m '+String(s).padStart(2,'0')+'s'; if (m > 0) return m+'m '+String(s).padStart(2,'0')+'s'; return s+'s'; }}

const duration = CAST.durationSecs || 0;
seek.max = Math.max(duration, 0.1);
let curTime = 0, playing = false, timer = null;

function renderAt(t) {{
  let buf = '';
  for (const ev of CAST.events) {{
    if (ev.time > t) break;
    if (ev.code === 'o') buf += stripAnsi(ev.data);
  }}
  screen.textContent = buf;
  screen.scrollTop = screen.scrollHeight;
  seek.value = t;
  timeLabel.textContent = fmt(t) + ' / ' + fmt(duration);
}}

(CAST.markers || []).forEach(m => {{
  const d = document.createElement('div');
  d.className = 'marker';
  d.textContent = '[' + fmt(m.time) + '] ' + m.label;
  d.onclick = () => {{ curTime = m.time; renderAt(curTime); }};
  markersList.appendChild(d);
}});

function tick() {{
  if (!playing) return;
  const sp = parseFloat(speedSel.value || '1');
  curTime = Math.min(duration, curTime + 0.1 * sp);
  renderAt(curTime);
  if (curTime >= duration) {{ playing = false; playBtn.textContent = 'Replay'; return; }}
  timer = setTimeout(tick, 100);
}}

playBtn.onclick = () => {{
  if (playing) {{ playing = false; clearTimeout(timer); playBtn.textContent = 'Play'; }}
  else {{ if (curTime >= duration) curTime = 0; playing = true; playBtn.textContent = 'Pause'; tick(); }}
}};
seek.oninput = () => {{ curTime = parseFloat(seek.value); renderAt(curTime); }};
renderAt(0);
</script>
</body>
</html>"##
    )
}

// ============================================================================
// Tauri Commands
// ============================================================================

#[tauri::command]
pub fn start_session_recording(
    recorder: State<'_, SessionRecorderManager>,
    session_id: String,
    title: String,
    host: Option<String>,
    protocol: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
    redact_secrets: Option<bool>,
    custom_log_dir: Option<String>,
) -> Result<RecordingStatus, String> {
    recorder.start(
        session_id,
        title,
        host.unwrap_or_default(),
        protocol.unwrap_or_else(|| "local".to_string()),
        cols.unwrap_or(100),
        rows.unwrap_or(30),
        redact_secrets.unwrap_or(true),
        custom_log_dir.as_deref(),
    )
}

#[tauri::command]
pub fn stop_session_recording(
    recorder: State<'_, SessionRecorderManager>,
    session_id: String,
) -> Result<RecordingStatus, String> {
    recorder.stop(&session_id)
}

#[tauri::command]
pub fn get_recording_status(
    recorder: State<'_, SessionRecorderManager>,
    session_id: String,
) -> RecordingStatus {
    recorder.status(&session_id)
}

#[tauri::command]
pub fn add_recording_marker(
    recorder: State<'_, SessionRecorderManager>,
    session_id: String,
    kind: String,
    label: String,
) -> Result<RecordingMarker, String> {
    recorder.add_marker(&session_id, &kind, &label)
}

#[tauri::command]
pub fn suppress_recording_secret(
    recorder: State<'_, SessionRecorderManager>,
    session_id: String,
    duration_ms: Option<u64>,
) {
    recorder.suppress_secret_window(&session_id, duration_ms.unwrap_or(800));
}

#[tauri::command]
pub fn record_session_chunk(
    recorder: State<'_, SessionRecorderManager>,
    session_id: String,
    text: String,
    marker_kind: Option<String>,
    marker_label: Option<String>,
) {
    if !recorder.is_recording(&session_id) {
        return;
    }
    if let (Some(kind), Some(label)) = (marker_kind, marker_label) {
        let _ = recorder.add_marker(&session_id, &kind, &label);
    }
    if !text.is_empty() {
        // Normalize bare LF to CRLF for proper xterm/asciinema playback from Agent/Shell block mode
        let normalized = text.replace("\r\n", "\n").replace('\n', "\r\n");
        recorder.record_output(&session_id, &normalized);
    }
}

#[tauri::command]
pub fn append_recording_rrweb_events(
    recorder: State<'_, SessionRecorderManager>,
    session_id: String,
    events_json: Vec<String>,
) -> Result<usize, String> {
    recorder.append_rrweb_events(&session_id, &events_json)
}

#[tauri::command]
pub fn read_recording_rrweb(cast_path: String) -> Result<String, String> {
    let sidecar = rrweb_sidecar_path(Path::new(&cast_path));
    if !sidecar.exists() {
        return Ok("[]".to_string());
    }
    let file =
        File::open(&sidecar).map_err(|e| format!("Failed opening rrweb sidecar file: {}", e))?;
    let reader = BufReader::new(file);
    let mut out = String::with_capacity(64 * 1024);
    out.push('[');
    let mut first = true;
    for line_res in reader.lines() {
        let Ok(line) = line_res else { continue };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !first {
            out.push(',');
        }
        out.push_str(trimmed);
        first = false;
    }
    out.push(']');
    Ok(out)
}

#[tauri::command]
pub fn list_recordings(custom_log_dir: Option<String>) -> Result<Vec<RecordingMeta>, String> {
    let dir = get_recordings_dir(custom_log_dir.as_deref());
    let mut results = Vec::new();
    let entries = std::fs::read_dir(&dir).map_err(|e| format!("Failed reading recordings dir: {}", e))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("cast") {
            continue;
        }
        let Ok(meta_fs) = entry.metadata() else { continue };
        let Ok(parsed) = parse_cast_file(&path) else { continue };
        let rrweb_stats = inspect_rrweb_sidecar(&path);
        let filename = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();
        results.push(RecordingMeta {
            id: filename.clone(),
            path: path.to_string_lossy().to_string(),
            filename,
            title: parsed.title,
            session_id: String::new(),
            host: parsed.host,
            protocol: parsed.protocol,
            cols: parsed.width,
            rows: parsed.height,
            started_at: parsed.timestamp,
            duration_secs: parsed.duration_secs.max(rrweb_stats.duration_secs),
            size_bytes: meta_fs.len() + rrweb_stats.size_bytes,
            markers_count: parsed.markers.len(),
            has_dom_replay: rrweb_stats.exists,
            dom_events_count: rrweb_stats.events_count,
        });
    }
    results.sort_by(|a, b| b.started_at.cmp(&a.started_at));
    Ok(results)
}

#[tauri::command]
pub fn read_recording_cast(path: String) -> Result<CastPlaybackData, String> {
    parse_cast_file(Path::new(&path))
}

#[tauri::command]
pub fn delete_recording(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if p.extension().and_then(|e| e.to_str()) != Some("cast") {
        return Err("Refusing to delete non-.cast file".to_string());
    }
    std::fs::remove_file(p).map_err(|e| format!("Failed deleting recording: {}", e))?;
    let sidecar = rrweb_sidecar_path(p);
    if sidecar.exists() {
        let _ = std::fs::remove_file(sidecar);
    }
    Ok(())
}

#[tauri::command]
pub fn export_recording_html(cast_path: String) -> Result<String, String> {
    let cast = parse_cast_file(Path::new(&cast_path))?;
    Ok(build_standalone_html(&cast))
}

#[tauri::command]
pub fn extract_recording_transcript(
    cast_path: String,
    max_chars: Option<usize>,
) -> Result<String, String> {
    let cast = parse_cast_file(Path::new(&cast_path))?;
    let limit = max_chars.unwrap_or(20_000).clamp(2_000, 60_000);
    let mut out = String::new();
    out.push_str(&format!(
        "Recording Title: {}\nHost: {}\nProtocol: {}\nDuration: {:.1}s\n\n",
        cast.title, cast.host, cast.protocol, cast.duration_secs
    ));
    if !cast.markers.is_empty() {
        out.push_str("=== Timeline Markers ===\n");
        for m in &cast.markers {
            out.push_str(&format!("[{:.1}s] ({}) {}\n", m.time, m.kind, m.label));
        }
        out.push('\n');
    }
    out.push_str("=== Terminal Transcript ===\n");
    let mut body = String::new();
    for ev in &cast.events {
        if ev.code == "o" {
            body.push_str(&strip_ansi_sequences(&ev.data));
        }
    }
    if body.len() > limit {
        // Keep beginning and end when transcript is huge
        let head = &body[..body.floor_char_boundary(limit / 3)];
        let tail_start = body.ceil_char_boundary(body.len().saturating_sub((limit * 2) / 3));
        out.push_str(head);
        out.push_str("\n\n... [middle truncated for context window] ...\n\n");
        out.push_str(&body[tail_start..]);
    } else {
        out.push_str(&body);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_redact_sensitive_chunk() {
        let mut in_key = false;
        let sample = "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload\nkey=sk-1234567890abcdefghij123456\n";
        let redacted = redact_sensitive_chunk(sample, &mut in_key);
        assert!(redacted.contains("Bearer ***REDACTED***"));
        assert!(redacted.contains("sk-***REDACTED***"));
        assert!(!redacted.contains("eyJhbGciOi"));

        let pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET_LINE\n-----END OPENSSH PRIVATE KEY-----\nafter\n";
        let pem_redacted = redact_sensitive_chunk(pem, &mut in_key);
        assert!(pem_redacted.contains("[REDACTED PRIVATE KEY BLOCK]"));
        assert!(!pem_redacted.contains("SECRET_LINE"));
        assert!(pem_redacted.contains("after"));
        assert!(!in_key);
    }

    #[test]
    fn test_recorder_roundtrip_and_html_export() {
        let tmp = std::env::temp_dir().join(format!("ait_rec_test_{}", uuid::Uuid::new_v4()));
        let mgr = SessionRecorderManager::new();
        let st = mgr
            .start(
                "sess-1".into(),
                "Test SSH".into(),
                "10.0.0.5".into(),
                "ssh".into(),
                120,
                36,
                true,
                Some(tmp.to_str().unwrap()),
            )
            .unwrap();
        assert!(st.recording);
        mgr.record_output("sess-1", "\x1b[32mroot@srv:~#\x1b[0m ls -la\r\n");
        mgr.add_marker("sess-1", "cmd", "ls -la").unwrap();
        mgr.record_resize("sess-1", 140, 40);
        let stopped = mgr.stop("sess-1").unwrap();
        assert!(!stopped.recording);

        let cast_path = stopped.path.unwrap();
        let parsed = parse_cast_file(Path::new(&cast_path)).unwrap();
        assert_eq!(parsed.version, 2);
        assert_eq!(parsed.width, 120);
        assert_eq!(parsed.host, "10.0.0.5");
        assert_eq!(parsed.markers.len(), 1);
        assert_eq!(parsed.markers[0].label, "ls -la");

        let html = build_standalone_html(&parsed);
        assert!(html.contains("AITerminal Offline Vector Replay"));
        assert!(html.contains("ls -la"));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_rrweb_sidecar_streaming_and_cleanup() {
        let tmp = std::env::temp_dir().join(format!("ait_rrweb_test_{}", uuid::Uuid::new_v4()));
        let mgr = SessionRecorderManager::new();
        mgr.start(
            "sess-ui".into(),
            "Local PowerShell".into(),
            "".into(),
            "local".into(),
            110,
            32,
            true,
            Some(tmp.to_str().unwrap()),
        )
        .unwrap();

        let written = mgr
            .append_rrweb_events(
                "sess-ui",
                &[
                    r#"{"type":4,"data":{"width":1280,"height":800},"timestamp":10000}"#.to_string(),
                    r#"{"type":2,"data":{"node":{}},"timestamp":10050}"#.to_string(),
                    r#"{"type":3,"data":{"source":3,"x":0,"y":240},"timestamp":25000}"#.to_string(),
                ],
            )
            .unwrap();
        assert_eq!(written, 3);

        let stopped = mgr.stop("sess-ui").unwrap();
        let cast_path = stopped.path.unwrap();
        let sidecar = rrweb_sidecar_path(Path::new(&cast_path));
        assert!(sidecar.exists());

        let listed = list_recordings(Some(tmp.to_str().unwrap().to_string())).unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].has_dom_replay);
        assert_eq!(listed[0].dom_events_count, 3);
        assert!((listed[0].duration_secs - 15.0).abs() < 0.01);

        let raw_json = read_recording_rrweb(cast_path.clone()).unwrap();
        let arr: serde_json::Value = serde_json::from_str(&raw_json).unwrap();
        assert_eq!(arr.as_array().unwrap().len(), 3);

        delete_recording(cast_path).unwrap();
        assert!(!sidecar.exists());

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
