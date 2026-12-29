use base64::Engine as _;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize, Child};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

/// Detects ZMODEM binary protocol headers (`**\x18B` or `*\x18B`) and 5x CAN cancel frames
/// across streaming byte-chunk boundaries so Unix PTY readers can switch to lossless Base64
/// `pty-raw-{id}` delivery before UTF-8/GB18030 decoding corrupts 8-bit ZMODEM bytes.
pub(crate) struct ZmodemRawDetector {
    tail: [u8; 4],
    tail_len: usize,
}

impl ZmodemRawDetector {
    pub(crate) fn new() -> Self {
        Self {
            tail: [0; 4],
            tail_len: 0,
        }
    }

    /// Scans `chunk` (chained with up to 4 trailing bytes from the previous read) for a
    /// ZMODEM frame header (`**\x18B` or `*\x18B`).
    pub(crate) fn feed_detect_start(&mut self, chunk: &[u8]) -> bool {
        if chunk.is_empty() {
            return false;
        }
        let mut window = Vec::with_capacity(self.tail_len + chunk.len());
        window.extend_from_slice(&self.tail[..self.tail_len]);
        window.extend_from_slice(chunk);

        let detected = window.windows(4).any(|w| w == b"**\x18B")
            || window.windows(3).any(|w| w == b"*\x18B");

        let keep = window.len().min(4);
        self.tail[..keep].copy_from_slice(&window[window.len() - keep..]);
        self.tail_len = keep;
        detected
    }

    pub(crate) fn contains_cancel_or_oo(chunk: &[u8]) -> bool {
        chunk.windows(5).any(|w| w == [0x18, 0x18, 0x18, 0x18, 0x18])
    }
}

fn safe_remove_path(p: std::path::PathBuf) {
    if p.is_dir() {
        let _ = std::fs::remove_dir_all(&p);
    } else {
        let _ = std::fs::remove_file(&p);
    }
}

/// Returns the length of the longest prefix of `bytes` that does not end with an
/// incomplete (truncated) UTF-8 sequence. Invalid bytes in the middle are left in the
/// prefix (they are decoded lossily by the caller); only a trailing partial sequence
/// of at most 3 bytes is held back so it can be completed by the next read.
pub(crate) fn utf8_complete_prefix_len(bytes: &[u8]) -> usize {
    let len = bytes.len();
    // Inspect at most the last 3 bytes for the start of a truncated sequence
    let start = len.saturating_sub(3);
    for i in (start..len).rev() {
        let b = bytes[i];
        if b & 0xC0 == 0x80 {
            // Continuation byte: keep looking backwards for the lead byte
            continue;
        }
        let expected = if b & 0xE0 == 0xC0 {
            2
        } else if b & 0xF0 == 0xE0 {
            3
        } else if b & 0xF8 == 0xF0 {
            4
        } else {
            // ASCII or invalid lead byte: nothing to carry
            return len;
        };
        return if len - i < expected { i } else { len };
    }
    len
}

/// Decodes a complete PTY byte chunk with zero-copy UTF-8 fast path and automatic
/// GB18030/GBK fallback for legacy Chinese enterprise hosts (AIX/ERP/GBK Linux/Windows CLI)
/// so GBK output never turns into U+FFFD mojibake while valid UTF-8 stays untouched.
pub(crate) fn decode_pty_bytes_smart(bytes: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    let (gb_decoded, had_errors) = encoding_rs::GB18030.decode_without_bom_handling(bytes);
    if !had_errors {
        return gb_decoded.into_owned();
    }
    let utf8_lossy = String::from_utf8_lossy(bytes);
    let gb_repl = gb_decoded.chars().filter(|&c| c == '\u{FFFD}').count();
    let utf8_repl = utf8_lossy.chars().filter(|&c| c == '\u{FFFD}').count();
    if gb_repl < utf8_repl {
        gb_decoded.into_owned()
    } else {
        utf8_lossy.into_owned()
    }
}

/// Decodes a complete PTY byte chunk according to the user's per-session character encoding.
/// Supported values: `auto` (default UTF-8 + GB18030 smart fallback), `utf-8`, `gb18030`,
/// `big5`, `shift_jis`, `euc-kr`.
pub(crate) fn decode_bytes_with_encoding(bytes: &[u8], encoding: Option<&str>) -> String {
    let norm = encoding
        .unwrap_or("auto")
        .trim()
        .to_ascii_lowercase();
    match norm.as_str() {
        "" | "auto" => decode_pty_bytes_smart(bytes),
        "utf-8" | "utf8" => String::from_utf8_lossy(bytes).into_owned(),
        "gb18030" | "gbk" | "gb2312" | "cp936" => {
            encoding_rs::GB18030.decode_without_bom_handling(bytes).0.into_owned()
        }
        "big5" | "cp950" => encoding_rs::BIG5.decode_without_bom_handling(bytes).0.into_owned(),
        "shift_jis" | "shift-jis" | "sjis" | "cp932" => {
            encoding_rs::SHIFT_JIS.decode_without_bom_handling(bytes).0.into_owned()
        }
        "euc-kr" | "euc_kr" | "cp949" | "ks_c_5601-1987" => {
            encoding_rs::EUC_KR.decode_without_bom_handling(bytes).0.into_owned()
        }
        _ => decode_pty_bytes_smart(bytes),
    }
}

/// Stateful streaming decoder for PTY/Serial byte streams so multi-byte sequences split across
/// consecutive `read()` calls never corrupt into U+FFFD regardless of session encoding.
pub(crate) enum PtyStreamDecoder {
    Auto { carry: Vec<u8> },
    Utf8 { carry: Vec<u8> },
    Fixed { decoder: encoding_rs::Decoder },
}

impl PtyStreamDecoder {
    pub(crate) fn new(encoding: Option<&str>) -> Self {
        let norm = encoding.unwrap_or("auto").trim().to_ascii_lowercase();
        match norm.as_str() {
            "utf-8" | "utf8" => Self::Utf8 { carry: Vec::new() },
            "gb18030" | "gbk" | "gb2312" | "cp936" => Self::Fixed {
                decoder: encoding_rs::GB18030.new_decoder_without_bom_handling(),
            },
            "big5" | "cp950" => Self::Fixed {
                decoder: encoding_rs::BIG5.new_decoder_without_bom_handling(),
            },
            "shift_jis" | "shift-jis" | "sjis" | "cp932" => Self::Fixed {
                decoder: encoding_rs::SHIFT_JIS.new_decoder_without_bom_handling(),
            },
            "euc-kr" | "euc_kr" | "cp949" | "ks_c_5601-1987" => Self::Fixed {
                decoder: encoding_rs::EUC_KR.new_decoder_without_bom_handling(),
            },
            _ => Self::Auto { carry: Vec::new() },
        }
    }

    pub(crate) fn decode_chunk(&mut self, bytes: &[u8]) -> String {
        if bytes.is_empty() {
            return String::new();
        }
        match self {
            Self::Auto { carry } => {
                carry.extend_from_slice(bytes);
                let valid_up_to = utf8_complete_prefix_len(carry);
                if valid_up_to == 0 {
                    return String::new();
                }
                let chunk: Vec<u8> = carry.drain(..valid_up_to).collect();
                decode_pty_bytes_smart(&chunk)
            }
            Self::Utf8 { carry } => {
                carry.extend_from_slice(bytes);
                let valid_up_to = utf8_complete_prefix_len(carry);
                if valid_up_to == 0 {
                    return String::new();
                }
                let chunk: Vec<u8> = carry.drain(..valid_up_to).collect();
                String::from_utf8_lossy(&chunk).into_owned()
            }
            Self::Fixed { decoder } => Self::decode_fixed(decoder, bytes, false),
        }
    }

    pub(crate) fn finish(&mut self) -> String {
        match self {
            Self::Auto { carry } => {
                if carry.is_empty() {
                    String::new()
                } else {
                    let rem = std::mem::take(carry);
                    decode_pty_bytes_smart(&rem)
                }
            }
            Self::Utf8 { carry } => {
                if carry.is_empty() {
                    String::new()
                } else {
                    let rem = std::mem::take(carry);
                    String::from_utf8_lossy(&rem).into_owned()
                }
            }
            Self::Fixed { decoder } => Self::decode_fixed(decoder, &[], true),
        }
    }

    pub(crate) fn clear_pending(&mut self) {
        match self {
            Self::Auto { carry } | Self::Utf8 { carry } => carry.clear(),
            Self::Fixed { decoder } => {
                let enc = decoder.encoding();
                *decoder = enc.new_decoder_without_bom_handling();
            }
        }
    }

    fn decode_fixed(decoder: &mut encoding_rs::Decoder, input: &[u8], last: bool) -> String {
        let cap = decoder
            .max_utf8_buffer_length(input.len())
            .unwrap_or_else(|| input.len().saturating_mul(4).saturating_add(16));
        let mut out = String::with_capacity(cap);
        let mut offset = 0usize;
        loop {
            let slice = &input[offset..];
            let (res, read, _had_errors) = decoder.decode_to_string(slice, &mut out, last);
            offset += read;
            match res {
                encoding_rs::CoderResult::InputEmpty => break,
                encoding_rs::CoderResult::OutputFull => {
                    let extra = decoder
                        .max_utf8_buffer_length(input.len().saturating_sub(offset))
                        .unwrap_or(64)
                        .max(64);
                    out.reserve(extra);
                }
            }
        }
        out
    }
}

/// Sweeps stale temporary SSH askpass directories older than 10 minutes on startup
pub fn cleanup_stale_auth_dirs() {
    let temp_dir = std::env::temp_dir();
    let now = std::time::SystemTime::now();
    if let Ok(entries) = std::fs::read_dir(&temp_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if name.starts_with("atermio_auth_") {
                    let is_stale = entry
                        .metadata()
                        .ok()
                        .and_then(|m| m.modified().ok())
                        .and_then(|mtime| now.duration_since(mtime).ok())
                        .map(|age| age.as_secs() > 600)
                        .unwrap_or(false);
                    if is_stale {
                        safe_remove_path(path);
                    }
                }
            }
        }
    }
}

pub enum PtyChild {
    Portable(Box<dyn Child + Send>),
    RawPipe(std::process::Child),
}

impl PtyChild {
    pub fn kill(&mut self) -> std::io::Result<()> {
        match self {
            Self::Portable(c) => c.kill(),
            Self::RawPipe(c) => c.kill(),
        }
    }

    pub fn try_wait_code(&mut self) -> std::io::Result<Option<i32>> {
        match self {
            Self::Portable(c) => Ok(c.try_wait()?.map(|s| s.exit_code() as i32)),
            Self::RawPipe(c) => Ok(c.try_wait()?.map(|s| s.code().unwrap_or(0))),
        }
    }
}

pub struct PtySession {
    pub master: Option<Box<dyn MasterPty + Send>>,
    pub writer: Box<dyn Write + Send>,
    pub child: PtyChild,
    /// Temporary files to clean up on session exit
    pub cleanup_file: Option<std::path::PathBuf>,
    /// Live output tap channel for AI Copilot / Inbound MCP foreground sub-CLI execution
    pub broadcast_tx: tokio::sync::broadcast::Sender<String>,
    /// When true, PTY output bypasses UTF-8/GB18030 decoding and emits lossless Base64 `pty-raw-{id}`
    pub raw_mode: Arc<AtomicBool>,
}

struct StandbyPty {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send>,
    cleanup_file: Option<std::path::PathBuf>,
    active_target_id: Arc<Mutex<Option<String>>>,
    is_ready: Arc<std::sync::atomic::AtomicBool>,
    broadcast_tx: tokio::sync::broadcast::Sender<String>,
}

#[derive(Clone, Default)]
pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<String, PtySession>>>,
    standby_ptys: Arc<Mutex<HashMap<String, StandbyPty>>>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SpawnPtyOptions {
    pub id: String,
    pub cols: u16,
    pub rows: u16,
    pub command: Option<String>,
}

impl PtyManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            standby_ptys: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn spawn(&self, app: AppHandle, opts: SpawnPtyOptions) -> Result<(), String> {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        
        // Prevent duplicate spawn of the same session ID
        if sessions.contains_key(&opts.id) {
            return Ok(());
        }

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: opts.rows,
                cols: opts.cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to open PTY: {}", e))?;

        let shell = if let Some(cmd) = opts.command {
            cmd
        } else if cfg!(target_os = "windows") {
            "powershell.exe".to_string()
        } else {
            "/bin/bash".to_string()
        };

        let mut cmd = CommandBuilder::new(shell);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("CLICOLOR", "1");
        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn shell: {}", e))?;

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("Failed to clone PTY reader: {}", e))?;

        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("Failed to take PTY writer: {}", e))?;

        let session_id = opts.id.clone();
        let rec_session_id = session_id.clone();
        let event_name = format!("pty-data-{}", session_id);
        let raw_event_name = format!("pty-raw-{}", session_id);
        let (broadcast_tx, _) = tokio::sync::broadcast::channel::<String>(256);
        let broadcast_tx_reader = broadcast_tx.clone();
        let raw_mode = Arc::new(AtomicBool::new(false));
        let raw_mode_reader = Arc::clone(&raw_mode);

        // Spawn background reader thread
        std::thread::spawn(move || {
            use tauri::Manager;
            let mut buf = [0u8; 4096];
            // Carry incomplete trailing UTF-8 sequences across reads so multi-byte
            // characters (e.g. CJK) split between two reads are not decoded as U+FFFD.
            let mut carry: Vec<u8> = Vec::new();
            let mut zdet = ZmodemRawDetector::new();
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break, // EOF
                    Ok(n) => {
                        let raw_slice = &buf[..n];
                        let is_raw = raw_mode_reader.load(Ordering::Acquire)
                            || zdet.feed_detect_start(raw_slice);
                        if is_raw {
                            raw_mode_reader.store(true, Ordering::Release);
                            if !carry.is_empty() {
                                let flushed = decode_pty_bytes_smart(&carry);
                                carry.clear();
                                if !flushed.is_empty() {
                                    let _ = app.emit(&event_name, flushed);
                                }
                            }
                            let b64 = base64::engine::general_purpose::STANDARD.encode(raw_slice);
                            let _ = app.emit(&raw_event_name, b64);
                            if ZmodemRawDetector::contains_cancel_or_oo(raw_slice) {
                                raw_mode_reader.store(false, Ordering::Release);
                            }
                            continue;
                        }
                        carry.extend_from_slice(raw_slice);
                        let valid_up_to = utf8_complete_prefix_len(&carry);
                        if valid_up_to > 0 {
                            let chunk: Vec<u8> = carry.drain(..valid_up_to).collect();
                            let data = decode_pty_bytes_smart(&chunk);
                            if let Some(rec) = app.try_state::<crate::recorder::SessionRecorderManager>() {
                                rec.record_output(&rec_session_id, &data);
                            }
                            let _ = broadcast_tx_reader.send(data.clone());
                            let _ = app.emit(&event_name, data);
                        }
                    }
                    Err(_) => break,
                }
            }
            // Flush any remaining (incomplete) bytes lossily at EOF
            if !carry.is_empty() {
                let tail = decode_pty_bytes_smart(&carry);
                if let Some(rec) = app.try_state::<crate::recorder::SessionRecorderManager>() {
                    rec.record_output(&rec_session_id, &tail);
                }
                let _ = broadcast_tx_reader.send(tail.clone());
                let _ = app.emit(&event_name, tail);
            }
        });

        sessions.insert(
            session_id,
            PtySession {
                master: Some(pair.master),
                writer,
                child: PtyChild::Portable(child),
                cleanup_file: None,
                broadcast_tx,
                raw_mode,
            },
        );

        Ok(())
    }

    /// Spawns interactive programs inside a pseudo terminal (top, vim, less, etc.)
    /// - Streams output via pty-data-{id} events with UTF-8 boundary safety
    /// - Emits pty-exit-{id} on process exit
    #[allow(clippy::too_many_arguments)]
    pub fn spawn_program(
        &self,
        app: AppHandle,
        id: String,
        cols: u16,
        rows: u16,
        program: String,
        args: Vec<String>,
        envs: Vec<(String, String)>,
        cwd: Option<String>,
        cleanup_file: Option<std::path::PathBuf>,
        encoding: Option<String>,
    ) -> Result<(), String> {
        {
            let sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            if sessions.contains_key(&id) {
                return Err(format!("PTY session {} already exists", id));
            }
        }

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: rows.max(5),
                cols: cols.max(20),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to create pseudo-terminal: {}", e))?;

        let mut cmd = CommandBuilder::new(&program);
        for a in &args {
            cmd.arg(a);
        }
        for (k, v) in &envs {
            cmd.env(k, v);
        }
        if let Some(dir) = cwd.as_ref().filter(|d| !d.trim().is_empty()) {
            if std::path::Path::new(dir).is_dir() {
                cmd.cwd(dir);
            }
        }

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to start interactive program ({}): {}", program, e))?;
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("Failed to read PTY output: {}", e))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("Failed to write to PTY: {}", e))?;

        let data_event = format!("pty-data-{}", id);
        let raw_event = format!("pty-raw-{}", id);
        let exit_event = format!("pty-exit-{}", id);
        let app_reader = app.clone();
        let sessions_arc = Arc::clone(&self.sessions);
        let sessions_arc_reader = Arc::clone(&self.sessions);
        let id_reader = id.clone();
        let exit_event_reader = exit_event.clone();
        let (broadcast_tx, _) = tokio::sync::broadcast::channel::<String>(256);
        let broadcast_tx_reader = broadcast_tx.clone();
        let raw_mode = Arc::new(AtomicBool::new(false));
        let raw_mode_reader = Arc::clone(&raw_mode);

        std::thread::spawn(move || {
            use tauri::Manager;
            let mut buf = [0u8; 8192];
            let mut decoder = PtyStreamDecoder::new(encoding.as_deref());
            let mut zdet = ZmodemRawDetector::new();
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let raw_slice = &buf[..n];
                        let is_raw = raw_mode_reader.load(Ordering::Acquire)
                            || zdet.feed_detect_start(raw_slice);
                        if is_raw {
                            raw_mode_reader.store(true, Ordering::Release);
                            let pending = decoder.finish();
                            if !pending.is_empty() {
                                let _ = app_reader.emit(&data_event, pending);
                            }
                            let b64 = base64::engine::general_purpose::STANDARD.encode(raw_slice);
                            let _ = app_reader.emit(&raw_event, b64);
                            if ZmodemRawDetector::contains_cancel_or_oo(raw_slice) {
                                raw_mode_reader.store(false, Ordering::Release);
                            }
                            continue;
                        }
                        let text = decoder.decode_chunk(raw_slice);
                        if !text.is_empty() {
                            if let Some(rec) =
                                app_reader.try_state::<crate::recorder::SessionRecorderManager>()
                            {
                                rec.record_output(&id_reader, &text);
                            }
                            let _ = broadcast_tx_reader.send(text.clone());
                            let _ = app_reader.emit(&data_event, text);
                        }
                    }
                    Err(_) => break,
                }
            }
            let tail = decoder.finish();
            if !tail.is_empty() {
                if let Some(rec) = app_reader.try_state::<crate::recorder::SessionRecorderManager>()
                {
                    rec.record_output(&id_reader, &tail);
                }
                let _ = broadcast_tx_reader.send(tail.clone());
                let _ = app_reader.emit(&data_event, tail);
            }

            // Output pipe has reached EOF (remote host or shell exited).
            // Prevent deadlock on Windows ConPTY where ssh.exe blocks on stdin console thread:
            // Allow 120ms for normal termination, then cleanly reap the child and emit pty-exit.
            std::thread::sleep(std::time::Duration::from_millis(120));
            let mut guard = sessions_arc_reader.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut sess) = guard.remove(&id_reader) {
                let code = sess.child.try_wait_code().ok().flatten().unwrap_or(0);
                let _ = sess.child.kill();
                drop(guard);
                if let Some(p) = sess.cleanup_file {
                    safe_remove_path(p);
                }
                let _ = app_reader.emit(&exit_event_reader, code);
            }
        });

        self.sessions.lock().unwrap_or_else(|e| e.into_inner()).insert(
            id.clone(),
            PtySession {
                master: Some(pair.master),
                writer,
                child: PtyChild::Portable(child),
                cleanup_file,
                broadcast_tx,
                raw_mode,
            },
        );

        // Exit monitor thread: removes session and notifies frontend with exit code
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(60));
            let mut guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
            let status = match guard.get_mut(&id) {
                None => break, // Already closed by close()
                Some(s) => s.child.try_wait_code(),
            };
            match status {
                Ok(Some(code)) => {
                    let removed = guard.remove(&id);
                    drop(guard);
                    if let Some(p) = removed.and_then(|s| s.cleanup_file) {
                        safe_remove_path(p);
                    }
                    std::thread::sleep(std::time::Duration::from_millis(120));
                    let _ = app.emit(&exit_event, code);
                    break;
                }
                Ok(None) => continue,
                Err(_) => {
                    let removed = guard.remove(&id);
                    drop(guard);
                    if let Some(p) = removed.and_then(|s| s.cleanup_file) {
                        safe_remove_path(p);
                    }
                    let _ = app.emit(&exit_event, -1i32);
                    break;
                }
            }
        });

        Ok(())
    }

    /// Spawns a program over 8-bit clean binary stdio pipes (NO PTY / NO Windows ConPTY).
    /// Used for SSH ZMODEM (`rz`/`sz`) so arbitrary 0x80..0xFF bytes survive Windows without
    /// ConPTY UTF-16 console corruption:
    /// - stdout raw bytes -> Base64 `pty-raw-{id}` events
    /// - stderr text -> UTF-8 `pty-data-{id}` events (errors like `rz: command not found`)
    /// - stdin -> `write_raw()` writes raw bytes directly to the pipe
    #[allow(clippy::too_many_arguments)]
    pub fn spawn_raw_pipe_program(
        &self,
        app: AppHandle,
        id: String,
        program: String,
        args: Vec<String>,
        envs: Vec<(String, String)>,
        cwd: Option<String>,
        cleanup_file: Option<std::path::PathBuf>,
        encoding: Option<String>,
    ) -> Result<(), String> {
        {
            let sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            if sessions.contains_key(&id) {
                return Err(format!("PTY session {} already exists", id));
            }
        }

        let mut cmd = std::process::Command::new(&program);
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in &envs {
            cmd.env(k, v);
        }
        if let Some(dir) = cwd.as_ref().filter(|d| !d.trim().is_empty()) {
            if std::path::Path::new(dir).is_dir() {
                cmd.current_dir(dir);
            }
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start raw binary transfer ({}): {}", program, e))?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Failed to acquire stdin pipe for raw binary transfer".to_string())?;
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Failed to acquire stdout pipe for raw binary transfer".to_string())?;
        let stderr = child.stderr.take();

        let raw_event = format!("pty-raw-{}", id);
        let data_event = format!("pty-data-{}", id);
        let exit_event = format!("pty-exit-{}", id);
        let (broadcast_tx, _) = tokio::sync::broadcast::channel::<String>(256);
        let broadcast_tx_err = broadcast_tx.clone();
        let raw_mode = Arc::new(AtomicBool::new(true));

        let app_stdout = app.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match stdout.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let b64 = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                        let _ = app_stdout.emit(&raw_event, b64);
                    }
                    Err(_) => break,
                }
            }
        });

        if let Some(mut err_pipe) = stderr {
            let app_stderr = app.clone();
            let err_event = data_event.clone();
            std::thread::spawn(move || {
                let mut buf = [0u8; 4096];
                let mut decoder = PtyStreamDecoder::new(encoding.as_deref());
                loop {
                    match err_pipe.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let text = decoder.decode_chunk(&buf[..n]);
                            if !text.is_empty() {
                                let _ = broadcast_tx_err.send(text.clone());
                                let _ = app_stderr.emit(&err_event, text);
                            }
                        }
                        Err(_) => break,
                    }
                }
                let tail = decoder.finish();
                if !tail.is_empty() {
                    let _ = broadcast_tx_err.send(tail.clone());
                    let _ = app_stderr.emit(&err_event, tail);
                }
            });
        }

        self.sessions.lock().unwrap_or_else(|e| e.into_inner()).insert(
            id.clone(),
            PtySession {
                master: None,
                writer: Box::new(stdin),
                child: PtyChild::RawPipe(child),
                cleanup_file,
                broadcast_tx,
                raw_mode,
            },
        );

        let sessions_arc = Arc::clone(&self.sessions);
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(60));
            let mut guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
            let status = match guard.get_mut(&id) {
                None => break,
                Some(s) => s.child.try_wait_code(),
            };
            match status {
                Ok(Some(code)) => {
                    let removed = guard.remove(&id);
                    drop(guard);
                    if let Some(p) = removed.and_then(|s| s.cleanup_file) {
                        safe_remove_path(p);
                    }
                    std::thread::sleep(std::time::Duration::from_millis(120));
                    let _ = app.emit(&exit_event, code);
                    break;
                }
                Ok(None) => continue,
                Err(_) => {
                    let removed = guard.remove(&id);
                    drop(guard);
                    if let Some(p) = removed.and_then(|s| s.cleanup_file) {
                        safe_remove_path(p);
                    }
                    let _ = app.emit(&exit_event, -1i32);
                    break;
                }
            }
        });

        Ok(())
    }

    /// Toggles lossless Base64 `pty-raw-{id}` mode for a running PTY session (used by ZMODEM).
    pub fn set_raw_mode(&self, id: &str, enabled: bool) -> Result<(), String> {
        let sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(session) = sessions.get(id) {
            // RawPipe sessions always stay in raw mode on stdout
            if session.master.is_some() {
                session.raw_mode.store(enabled, Ordering::Release);
            }
            Ok(())
        } else {
            Ok(())
        }
    }

    /// Pre-warms an interactive PTY channel with the remote SSH host
    /// Enables instant startup for full-screen programs (vim, top, nano)
    #[allow(clippy::too_many_arguments)]
    pub fn prewarm_ssh_pty(
        &self,
        app: AppHandle,
        session_key: String,
        program: String,
        args: Vec<String>,
        envs: Vec<(String, String)>,
        cleanup_file: Option<std::path::PathBuf>,
        encoding: Option<String>,
    ) {
        let standby_ptys = Arc::clone(&self.standby_ptys);
        std::thread::spawn(move || {
            {
                let mut guard = standby_ptys.lock().unwrap_or_else(|e| e.into_inner());
                // Skip warmup if a living unused warmed channel exists
                if let Some(existing) = guard.get_mut(&session_key) {
                    if existing.child.try_wait().ok().flatten().is_none() {
                        if let Some(p) = cleanup_file {
                            safe_remove_path(p);
                        }
                        return;
                    }
                }
            }

            let pty_system = native_pty_system();
            let pair = match pty_system.openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            }) {
                Ok(p) => p,
                Err(_) => {
                    if let Some(p) = cleanup_file {
                        safe_remove_path(p);
                    }
                    return;
                }
            };

            let mut cmd = CommandBuilder::new(&program);
            for a in &args {
                cmd.arg(a);
            }
            for (k, v) in &envs {
                cmd.env(k, v);
            }

            let mut child = match pair.slave.spawn_command(cmd) {
                Ok(c) => c,
                Err(_) => {
                    if let Some(p) = cleanup_file {
                        safe_remove_path(p);
                    }
                    return;
                }
            };
            drop(pair.slave);

            let mut reader = match pair.master.try_clone_reader() {
                Ok(r) => r,
                Err(_) => {
                    let _ = child.kill();
                    if let Some(p) = cleanup_file {
                        safe_remove_path(p);
                    }
                    return;
                }
            };
            let writer = match pair.master.take_writer() {
                Ok(w) => w,
                Err(_) => {
                    let _ = child.kill();
                    if let Some(p) = cleanup_file {
                        safe_remove_path(p);
                    }
                    return;
                }
            };

            let active_target_id = Arc::new(Mutex::new(None::<String>));
            let active_id_clone = Arc::clone(&active_target_id);
            let is_ready = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let is_ready_clone = Arc::clone(&is_ready);
            let (broadcast_tx, _) = tokio::sync::broadcast::channel::<String>(256);
            let broadcast_tx_reader = broadcast_tx.clone();

            let app_clone = app.clone();
            std::thread::spawn(move || {
                let mut buf = [0u8; 8192];
                let mut decoder = PtyStreamDecoder::new(encoding.as_deref());
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            is_ready_clone.store(true, std::sync::atomic::Ordering::SeqCst);
                            let opt_id = active_id_clone.lock().unwrap_or_else(|e| e.into_inner()).clone();
                            if let Some(target_id) = opt_id {
                                let text = decoder.decode_chunk(&buf[..n]);
                                if !text.is_empty() {
                                    let _ = broadcast_tx_reader.send(text.clone());
                                    let _ = app_clone.emit(&format!("pty-data-{}", target_id), text);
                                }
                            } else {
                                // Discard initial MOTD banner and prompt in warmup phase
                                decoder.clear_pending();
                            }
                        }
                        Err(_) => break,
                    }
                }
                let tail = decoder.finish();
                if !tail.is_empty() {
                    let opt_id = active_id_clone.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    if let Some(target_id) = opt_id {
                        let _ = broadcast_tx_reader.send(tail.clone());
                        let _ = app_clone.emit(&format!("pty-data-{}", target_id), tail);
                    }
                }
            });

            let standby = StandbyPty {
                master: pair.master,
                writer,
                child,
                cleanup_file,
                active_target_id,
                is_ready,
                broadcast_tx,
            };

            let mut guard = standby_ptys.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(session_key, standby);
        });
    }

    /// Attempts to claim a warmed SSH interactive PTY channel
    /// Redirects warmed channel to target PTY id upon success
    pub fn try_claim_standby_pty(
        &self,
        app: AppHandle,
        session_key: &str,
        target_id: &str,
        command: &str,
        cwd: Option<&str>,
        cols: u16,
        rows: u16,
    ) -> bool {
        let mut guard = self.standby_ptys.lock().unwrap_or_else(|e| e.into_inner());
        let mut standby = match guard.remove(session_key) {
            Some(s) => s,
            None => return false,
        };

        // Verify child process is alive
        if standby.child.try_wait().ok().flatten().is_some() {
            if let Some(p) = standby.cleanup_file {
                safe_remove_path(p);
            }
            return false;
        }

        // Wait up to 400ms if channel is in final handshake
        let mut waited = 0;
        while !standby.is_ready.load(std::sync::atomic::Ordering::SeqCst) && waited < 400 {
            std::thread::sleep(std::time::Duration::from_millis(25));
            waited += 25;
        }

        if !standby.is_ready.load(std::sync::atomic::Ordering::SeqCst) {
            // Handshake incomplete; return to pool and fallback
            guard.insert(session_key.to_string(), standby);
            return false;
        }

        // Resize PTY to match frontend rows and cols
        let _ = standby.master.resize(PtySize {
            rows: rows.max(5),
            cols: cols.max(20),
            pixel_width: 0,
            pixel_height: 0,
        });

        // Route data events to target id
        *standby.active_target_id.lock().unwrap_or_else(|e| e.into_inner()) = Some(target_id.to_string());

        // Send startup command sequence: resize, history, and cwd
        // Preserve pipelines by using ; exit $? instead of exec
        // Single binaries use exec to replace shell process cleanly
        let cd_part = match cwd.map(str::trim) {
            Some(d) if !d.is_empty() && d != "~" => format!("cd '{}' 2>/dev/null; ", d.replace('\'', "'\\''")),
            _ => String::new(),
        };
        let env_part = format!(
            "export LINES={} COLUMNS={} TERM=xterm-256color VIMINIT='set t_RV= timeoutlen=100 ttimeoutlen=10'; ",
            rows.max(5),
            cols.max(20)
        );
        let escaped_hist = command.trim().replace('\'', "'\\''");
        let hist_part = if !escaped_hist.is_empty() && !escaped_hist.contains('\n') {
            format!(
                "history -s '{}' 2>/dev/null; printf '%s\\n' '{}' >> \"${{HISTFILE:-$HOME/.bash_history}}\" 2>/dev/null; ",
                escaped_hist, escaped_hist
            )
        } else {
            String::new()
        };
        let run_part = if command.trim().is_empty() {
            "stty sane 2>/dev/null; stty echo 2>/dev/null".to_string()
        } else if command.contains('|') {
            format!("stty sane 2>/dev/null; stty echo 2>/dev/null; {}; exit $?", command)
        } else {
            format!("stty sane 2>/dev/null; stty echo 2>/dev/null; exec {}", command)
        };
        let exec_cmd = format!("{}{}{}{}\r", cd_part, env_part, hist_part, run_part);
        if standby.writer.write_all(exec_cmd.as_bytes()).is_err() {
            let _ = standby.child.kill();
            if let Some(p) = standby.cleanup_file.take() {
                safe_remove_path(p);
            }
            return false;
        }
        let _ = standby.writer.flush();

        // Move into active session map
        self.sessions.lock().unwrap_or_else(|e| e.into_inner()).insert(
            target_id.to_string(),
            PtySession {
                master: Some(standby.master),
                writer: standby.writer,
                child: PtyChild::Portable(standby.child),
                cleanup_file: standby.cleanup_file,
                broadcast_tx: standby.broadcast_tx,
                raw_mode: Arc::new(AtomicBool::new(false)),
            },
        );

        // Start exit monitoring thread for target_id
        let sessions_arc = Arc::clone(&self.sessions);
        let exit_event = format!("pty-exit-{}", target_id);
        let id_str = target_id.to_string();
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(60));
            let mut guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
            let status = match guard.get_mut(&id_str) {
                None => break,
                Some(s) => s.child.try_wait_code(),
            };
            match status {
                Ok(Some(code)) => {
                    let removed = guard.remove(&id_str);
                    drop(guard);
                    if let Some(p) = removed.and_then(|s| s.cleanup_file) {
                        safe_remove_path(p);
                    }
                    std::thread::sleep(std::time::Duration::from_millis(120));
                    let _ = app.emit(&exit_event, code);
                    break;
                }
                Ok(None) => continue,
                Err(_) => {
                    let removed = guard.remove(&id_str);
                    drop(guard);
                    if let Some(p) = removed.and_then(|s| s.cleanup_file) {
                        safe_remove_path(p);
                    }
                    let _ = app.emit(&exit_event, -1i32);
                    break;
                }
            }
        });

        true
    }

    /// Closes warmed standby channel for given session
    pub fn close_standby(&self, session_key: &str) {
        let mut guard = self.standby_ptys.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut standby) = guard.remove(session_key) {
            let _ = standby.child.kill();
            if let Some(p) = standby.cleanup_file.take() {
                safe_remove_path(p);
            }
        }
    }

    pub fn write(&self, id: &str, data: &str) -> Result<(), String> {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(session) = sessions.get_mut(id) {
            session
                .writer
                .write_all(data.as_bytes())
                .map_err(|e| format!("Write failed: {}", e))?;
            session
                .writer
                .flush()
                .map_err(|e| format!("Flush failed: {}", e))?;
            Ok(())
        } else {
            Err(format!("Session {} not found", id))
        }
    }

    pub fn write_raw(&self, id: &str, data: &[u8]) -> Result<(), String> {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(session) = sessions.get_mut(id) {
            session
                .writer
                .write_all(data)
                .map_err(|e| format!("Write failed: {}", e))?;
            session
                .writer
                .flush()
                .map_err(|e| format!("Flush failed: {}", e))?;
            Ok(())
        } else {
            Err(format!("Session {} not found", id))
        }
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(session) = sessions.get(id) {
            if let Some(master) = session.master.as_ref() {
                master
                    .resize(PtySize {
                        rows,
                        cols,
                        pixel_width: 0,
                        pixel_height: 0,
                    })
                    .map_err(|e| format!("Resize failed: {}", e))?;
            }
            Ok(())
        } else {
            Err(format!("Session {} not found", id))
        }
    }

    pub fn close(&self, id: &str) -> Result<(), String> {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut session) = sessions.remove(id) {
            let _ = session.child.kill();
            if let Some(p) = session.cleanup_file.take() {
                safe_remove_path(p);
            }
        }
        Ok(())
    }

    /// Terminates all active and standby PTYs and cleans up temporary askpass directories on app exit.
    pub fn close_all(&self) {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        for (_, mut session) in sessions.drain() {
            let _ = session.child.kill();
            if let Some(p) = session.cleanup_file.take() {
                safe_remove_path(p);
            }
        }
        drop(sessions);
        let mut standbys = self.standby_ptys.lock().unwrap_or_else(|e| e.into_inner());
        for (_, mut standby) in standbys.drain() {
            let _ = standby.child.kill();
        }
    }

    /// Resolves any active foreground subshell (`pty-sub-{session_id}-*`) or interactive REPL/container
    /// (`pty-fg-{session_id}-*`) owned by `session_id`, allowing AI Copilot and Inbound MCP to execute
    /// commands directly inside an active `docker exec -it`, `mysql>`, `psql`, `redis-cli`, or `ssh` subshell.
    pub fn resolve_foreground_pty_id(&self, session_id: &str) -> Option<String> {
        let sub_prefix = format!("pty-sub-{}-", session_id);
        let fg_prefix = format!("pty-fg-{}-", session_id);
        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let mut matched: Option<String> = None;
        for (k, sess) in guard.iter_mut() {
            if (k.starts_with(&fg_prefix) || k.starts_with(&sub_prefix))
                && sess.child.try_wait_code().ok().flatten().is_none()
            {
                matched = Some(k.clone());
                break;
            }
        }
        matched
    }

    /// Executes a command inside an active PTY session (`docker exec -it`, DB REPL, or nested subshell)
    /// while tapping its live output stream without interrupting the interactive terminal.
    pub async fn execute_command_tap(
        &self,
        id: &str,
        command: &str,
    ) -> Result<crate::remote::CommandOutputResult, String> {
        let start = std::time::Instant::now();
        let mut rx = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let sess = guard
                .get(id)
                .ok_or_else(|| format!("Foreground PTY session '{}' not found", id))?;
            sess.broadcast_tx.subscribe()
        };
        while rx.try_recv().is_ok() {}

        let trimmed_cmd = command.trim_end_matches(['\r', '\n']);
        self.write(id, &format!("{}\r", trimmed_cmd))?;

        let mut collected = String::new();
        let mut got_output = false;
        let mut last_chunk_at = std::time::Instant::now();
        let deadline = start + std::time::Duration::from_millis(8000);

        while std::time::Instant::now() < deadline {
            if got_output && last_chunk_at.elapsed() >= std::time::Duration::from_millis(220) {
                break;
            }
            match tokio::time::timeout(std::time::Duration::from_millis(45), rx.recv()).await {
                Ok(Ok(chunk)) => {
                    if !chunk.is_empty() {
                        got_output = true;
                        last_chunk_at = std::time::Instant::now();
                        collected.push_str(&chunk);
                    }
                }
                Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => break,
                _ => {}
            }
        }

        // Normalize Windows ConPTY soft-wrap re-emission (`<ch>\r\n\x1b[row;colH<ch>`)
        // and bottom-row over-column space-wrap (`\x1b[row;colH\r\n`) before stripping ANSI codes
        // so foreground subshell taps (MCP / AI Copilot) never see duplicated wrap characters.
        let normalized = normalize_conpty_soft_wraps(&collected);
        let clean = crate::strip_ansi_and_control_chars(&normalized);
        let mut lines: Vec<&str> = clean.lines().collect();
        // Strip leading echoed command line if echoed by the PTY
        if let Some(first) = lines.first().map(|l| l.trim()) {
            let first_cmd_line = trimmed_cmd.lines().next().unwrap_or("").trim();
            if !first_cmd_line.is_empty()
                && (first == first_cmd_line || first.ends_with(first_cmd_line))
            {
                lines.remove(0);
            }
        }
        // Strip trailing bare prompt line if the PTY ended without a trailing newline
        if !clean.ends_with('\n') {
            if let Some(last) = lines.last().map(|l| l.trim()) {
                let looks_like_prompt = last.ends_with('$')
                    || last.ends_with('#')
                    || last.ends_with('>')
                    || last.ends_with('%')
                    || last.ends_with("❯")
                    || last.ends_with("➜");
                if looks_like_prompt && last.len() <= 80 {
                    lines.pop();
                }
            }
        }

        Ok(crate::remote::CommandOutputResult {
            stdout: lines.join("\n").trim().to_string(),
            stderr: String::new(),
            exit_code: 0,
            duration_ms: start.elapsed().as_millis() as u64,
            cwd: None,
            hostname: None,
        })
    }
}

/// Collapses Windows ConPTY soft-wrap cursor-repositioning artifacts before plain-text stripping:
/// 1. `<ch>\r\n\x1b[<row>;<col>H<ch>` -> `<ch>` (eliminates duplicate wrapped character)
/// 2. `<spaces>\x1b[<row>;<col>H\r\n` -> `<spaces>` (eliminates spurious bottom-row break)
fn normalize_conpty_soft_wraps(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let len = bytes.len();
    let mut out: Vec<u8> = Vec::with_capacity(len);
    let mut i = 0usize;

    while i < len {
        // Pattern 1: \r\n\x1b[row;colH followed by duplicate of last emitted non-whitespace byte
        if i + 5 < len && bytes[i] == b'\r' && bytes[i + 1] == b'\n' && bytes[i + 2] == 0x1b && bytes[i + 3] == b'[' {
            let mut j = i + 4;
            let mut has_semi = false;
            while j < len && (bytes[j].is_ascii_digit() || bytes[j] == b';') {
                if bytes[j] == b';' {
                    has_semi = true;
                }
                j += 1;
            }
            if has_semi && j + 1 < len && (bytes[j] == b'H' || bytes[j] == b'f') {
                let after = bytes[j + 1];
                if let Some(&prev) = out.last() {
                    if prev == after && prev >= 0x21 && prev <= 0x7e {
                        i = j + 2;
                        continue;
                    }
                }
            }
        }

        // Pattern 2: \x1b[row;colH\r\n right after trailing padding spaces (ConPTY bottom-row wrap)
        if i + 4 < len && bytes[i] == 0x1b && bytes[i + 1] == b'[' && out.last() == Some(&b' ') {
            let mut j = i + 2;
            let mut has_semi = false;
            while j < len && (bytes[j].is_ascii_digit() || bytes[j] == b';') {
                if bytes[j] == b';' {
                    has_semi = true;
                }
                j += 1;
            }
            if has_semi
                && j + 2 < len
                && (bytes[j] == b'H' || bytes[j] == b'f')
                && bytes[j + 1] == b'\r'
                && bytes[j + 2] == b'\n'
            {
                i = j + 3;
                continue;
            }
        }

        out.push(bytes[i]);
        i += 1;
    }

    String::from_utf8_lossy(&out).to_string()
}

#[cfg(test)]
mod pty_tests {
    use super::{
        decode_bytes_with_encoding, decode_pty_bytes_smart, normalize_conpty_soft_wraps,
        utf8_complete_prefix_len, PtyStreamDecoder,
    };

    #[test]
    fn test_decode_bytes_with_encoding_supports_all_charsets_and_split_chunks() {
        let sample_zh = "简体中文测试 · 系统正常";
        let (gb_bytes, _, _) = encoding_rs::GB18030.encode(sample_zh);
        assert_eq!(decode_bytes_with_encoding(&gb_bytes, Some("gb18030")), sample_zh);
        assert_eq!(decode_bytes_with_encoding(&gb_bytes, Some("auto")), sample_zh);
        assert_eq!(decode_bytes_with_encoding(sample_zh.as_bytes(), Some("utf-8")), sample_zh);

        let sample_tw = "繁體中文資料庫連線";
        let (big5_bytes, _, _) = encoding_rs::BIG5.encode(sample_tw);
        assert_eq!(decode_bytes_with_encoding(&big5_bytes, Some("big5")), sample_tw);

        let sample_ja = "サーバー接続確認";
        let (sjis_bytes, _, _) = encoding_rs::SHIFT_JIS.encode(sample_ja);
        assert_eq!(decode_bytes_with_encoding(&sjis_bytes, Some("shift_jis")), sample_ja);

        let sample_ko = "서버 연결 정상";
        let (euckr_bytes, _, _) = encoding_rs::EUC_KR.encode(sample_ko);
        assert_eq!(decode_bytes_with_encoding(&euckr_bytes, Some("euc-kr")), sample_ko);

        // Streaming decoder handles 1-byte split chunks across multibyte DBCS boundaries cleanly
        let mut dec = PtyStreamDecoder::new(Some("big5"));
        let mut rebuilt = String::new();
        for b in big5_bytes.iter() {
            rebuilt.push_str(&dec.decode_chunk(&[*b]));
        }
        rebuilt.push_str(&dec.finish());
        assert_eq!(rebuilt, sample_tw);
    }

    #[test]
    fn test_decode_pty_bytes_smart_handles_utf8_and_gb18030() {
        // Pure UTF-8 passes through losslessly
        let utf8 = "系统正常 · UTF-8 中文\r\n".as_bytes();
        assert_eq!(decode_pty_bytes_smart(utf8), "系统正常 · UTF-8 中文\r\n");

        // Pure GBK/GB18030 Chinese output from legacy ERP/AIX/Windows host decodes cleanly (zero U+FFFD)
        let (gbk_bytes, _, _) = encoding_rs::GB18030.encode("连接超时，请检查数据库\r\n");
        let decoded = decode_pty_bytes_smart(&gbk_bytes);
        assert_eq!(decoded, "连接超时，请检查数据库\r\n");
        assert!(!decoded.contains('\u{FFFD}'));

        // UTF-8 with a stray invalid byte prefers UTF-8 so surrounding valid UTF-8 is never garbled
        let mut mixed = "正常中文 ".as_bytes().to_vec();
        mixed.push(0xFF);
        mixed.extend_from_slice(" ok".as_bytes());
        let decoded_mixed = decode_pty_bytes_smart(&mixed);
        assert!(decoded_mixed.contains("正常中文"));
        assert!(decoded_mixed.ends_with(" ok"));
    }

    #[test]
    fn test_utf8_complete_prefix_len_holds_back_partial_sequences() {
        let zh = "中文".as_bytes(); // 6 bytes, two 3-byte chars
        assert_eq!(utf8_complete_prefix_len(zh), 6);
        assert_eq!(utf8_complete_prefix_len(&zh[..4]), 3);
        assert_eq!(utf8_complete_prefix_len(&zh[..5]), 3);
        assert_eq!(utf8_complete_prefix_len(b"abc"), 3);
        assert_eq!(utf8_complete_prefix_len(&[]), 0);
        // Truncated 4-byte emoji after ASCII
        let emoji = "a\u{1F600}".as_bytes();
        assert_eq!(utf8_complete_prefix_len(&emoji[..4]), 1);
        // Invalid lone continuation bytes are not carried (decoded lossily)
        assert_eq!(utf8_complete_prefix_len(&[0x61, 0x80, 0x80, 0x80, 0x80]), 5);
    }

    #[test]
    fn test_normalize_conpty_soft_wraps_dedups_and_joins() {
        let s1 = "users:((\"nginx\",pid=3122,f\r\n\x1b[31;106Hfd=7))";
        assert_eq!(normalize_conpty_soft_wraps(s1), "users:((\"nginx\",pid=3122,fd=7))");

        let s2 = "LISTEN     0      128    :::*     \x1b[32;126H\r\nusers:((\"sshd\",pid=1258,fd=4))\r\n";
        assert_eq!(
            normalize_conpty_soft_wraps(s2),
            "LISTEN     0      128    :::*     users:((\"sshd\",pid=1258,fd=4))\r\n"
        );
    }

    #[test]
    fn test_zmodem_raw_detector_handles_split_chunks_and_cancel() {
        let mut det = super::ZmodemRawDetector::new();
        assert!(!det.feed_detect_start(b"rz waiting to receive.**"));
        assert!(det.feed_detect_start(b"\x18B0100000023be50\r\x8a"));
        assert!(super::ZmodemRawDetector::contains_cancel_or_oo(
            b"\x18\x18\x18\x18\x18\x08\x08"
        ));
        assert!(!super::ZmodemRawDetector::contains_cancel_or_oo(b"\x18\x18\x18\x18"));
    }
}
