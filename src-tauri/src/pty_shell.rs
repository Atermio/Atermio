//! Unified Real PTY + Shell Integration (`OSC 133` / Nonce-Framed) Execution Engine.
//!
//! Unifies Local PowerShell / Bash / Zsh and Remote Linux/macOS SSH onto a single persistent
//! real PTY per session while strictly leaving Network Switches (Huawei VRP, H3C Comware,
//! Cisco IOS, Ruijie), Telnet, Serial COM, and non-POSIX appliances on their independent
//! device engine (`DeviceSessionManager` / `remote.rs`).
//!
//! Design highlights:
//! - ConPTY-proof protocol framing: uses a per-session random nonce (`__AITM_<nonce>_...__`)
//!   emitted by in-memory shell hooks (zero dotfiles modified) AND also understands native
//!   `OSC 133;A/B/C/D` + `OSC 7` sequences.
//! - Built-in Rust VT100/ANSI screen grid (`VtGrid`) decodes Windows ConPTY 2D cursor diffs,
//!   in-place `\r` progress bars, SGR colors, CJK double-width cells, and soft-wrapped rows
//!   into crisp logical lines for block rendering.
//! - Deterministic Alt-Screen detection (`CSI ?1049h/l`, `?1047h/l`, `?47h/l`) seamlessly
//!   routes full-screen TUIs (`vim`, `htop`, `top`, `less`, `k9s`, etc.) to the embedded
//!   xterm.js canvas on the EXACT SAME PTY without opening a second SSH connection.
//! - Never locks stdin during command execution: `write_stdin` and `interrupt` (`\x03`) write
//!   directly to the live PTY master, eliminating deadlocks on bare `read`, `python input()`,
//!   `Read-Host`, `pause`, `passwd`, `sudo`, `su`, `docker exec`, and arbitrary scripts.

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

use crate::remote::{self, RemoteSessionConfig};

// ---------------------------------------------------------------------------
// 1. Extracted Pure Submodules: DTOs/Events (`types.rs`), VT100 (`vt.rs`),
//    Protocol/Classifiers (`protocol.rs`), Bootstrap (`bootstrap.rs`),
//    REPL (`repl_helpers.rs`, `repl_split.rs`), ConPTY (`conpty.rs`),
//    Output Cleaning (`output_clean.rs`), Command Builder (`command_builder.rs`),
//    Windows Console Helpers (`win_console.rs`)
// ---------------------------------------------------------------------------

mod types;
mod vt;
mod protocol;
mod repl_helpers;
mod conpty;
mod repl_split;
mod output_clean;
mod command_builder;
mod win_console;

pub use types::{
    ReplStatementResult, ReplViewMode, ShellKind, UnifiedAltDataChunk, UnifiedAltScreenEvent,
    UnifiedAsyncOutputEvent, UnifiedAtomicStateFrame, UnifiedCommandResult, UnifiedLiveSnapshot,
    UnifiedReplEvent, UnifiedReplStmtEvent, UnifiedSessionExitEvent, UnifiedSessionInfo,
    UnifiedSessionStateEvent, UnifiedShellFrameInfo, UnifiedShellOfferEvent, UnifiedStreamUpdate,
};
use types::{next_canvas_epoch, next_state_seq, normalize_osc7_cwd};

/// Emits a single monotonically sequenced atomic state frame (`unified-pty-frame`) bundling
/// shell stack metadata, ordered canvas transitions, and Smart REPL updates so React reconciles
/// every tick atomically without split-brain races across separate IPC channels.
pub(super) fn emit_unified_state_frame(
    app: &AppHandle,
    session_id: &str,
    state: Option<UnifiedSessionStateEvent>,
    canvas_transitions: Vec<UnifiedAltScreenEvent>,
    repl: Option<UnifiedReplEvent>,
) {
    if state.is_none() && canvas_transitions.is_empty() && repl.is_none() {
        return;
    }
    let frame = UnifiedAtomicStateFrame {
        session_id: session_id.to_string(),
        seq: next_state_seq(),
        state,
        canvas_transitions,
        repl,
    };
    let _ = app.emit("unified-pty-frame", frame);
}
#[cfg(test)]
use repl_helpers::{merge_pager_snapshots, strip_statement_echo};
#[cfg(test)]
use conpty::{contains_csi_home_row, is_conpty_repl_resize_repaint};
use conpty::{classify_conpty_resize_chunk, ConptyCursor};
#[cfg(test)]
use repl_split::{split_repl_statements, split_repl_statements_for};
use output_clean::{
    build_clean_output, build_welcome_banner, collapse_excessive_blank_lines,
    extract_post_fullscreen_status_tail, is_aitm_protocol_or_bootstrap_line, strip_ansi_simple,
    truncate_tail_ansi_safe, truncate_tail_utf8,
};
#[cfg(test)]
use output_clean::build_resized_viewport_seed;
use command_builder::{
    build_unified_ssh_args_and_envs, build_wire_command, inject_container_utf8_locale,
    should_abort_pending_native_canvas, should_promote_telnet_native_canvas,
    slice_from_fullscreen_redraw, strip_native_canvas_protocol_noise,
};
#[cfg(test)]
use win_console::collect_descendant_pids;

pub use vt::{LogicalLine, OscNativeSignal, OscSignalEvent, VtFeedResult, VtGrid, VtTuiSignals};
use vt::STREAM_SNAPSHOT_MAX_BYTES;
#[cfg(test)]
use vt::VT_MAX_SCROLLBACK;
pub use protocol::{
    classify_and_rewrite_command, classify_idle_cursor_line, detect_explicit_osc133_shell_banner,
    is_osc133_shell_launcher, is_repl_continuation_prompt, line_looks_like_password_prompt,
    looks_like_interactive_login_menu, looks_like_loose_repl_prompt,
    looks_like_network_switch_banner, looks_like_non_posix_bootstrap_error,
    looks_like_post_menu_shell_prompt, looks_like_primary_pager_prompt,
    looks_like_strict_posix_prompt, is_meaningful_idle_async_output, parse_protocol_frame,
    repl_program_key, IdleCursorKind, LauncherPlan, ProtocolFrame,
};
use protocol::{
    classify_deferred_hook, has_unambiguous_primary_tui_signal,
    is_known_fullscreen_primary_tui_cmd, looks_like_launcher_exec_rejection,
    looks_like_ssh_auth_error, should_promote_primary_tui,
    slice_after_c_marker, split_at_c_marker, split_at_osc133_c,
};
#[cfg(test)]
use protocol::inspect_output_is_interactive_shell;
#[cfg(test)]
use protocol::{normalize_shell_prompt, split_shell_words_preserving_quotes};

// ---------------------------------------------------------------------------
// 4. Extracted Pure Submodule: Shell Bootstrap Scripts (`pty_shell/bootstrap.rs`)
// ---------------------------------------------------------------------------

mod bootstrap;
use bootstrap::{
    build_nested_posix_loader_cmd, build_nested_zsh_loader_cmd, build_posix_bootstrap_chunks,
    build_posix_bootstrap_line, build_powershell_bootstrap,
};

// ---------------------------------------------------------------------------
// 5. Persistent Session State Machine & Reader Loop
// ---------------------------------------------------------------------------

mod core_state;
mod repl_controller;
use core_state::{
    build_native_canvas_seed, build_native_canvas_seed_from, ActiveCmdPhase, ActiveCommandState,
    DeferredHook, PendingNativeCanvas, SessionRuntime, ShellFrame,
};

pub struct UnifiedPtySession {
    pub session_id: String,
    pub is_ssh: bool,
    nonce: String,
    /// OS process ID of the root shell spawned in this PTY (used on Windows ConPTY for native Ctrl+C / child-tree recovery)
    root_pid: Option<u32>,
    /// Wrapped in Option so dropping it on process exit calls Windows `ClosePseudoConsole` and unblocks reader EOF immediately
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    cleanup_path: Mutex<Option<PathBuf>>,
    runtime: Mutex<SessionRuntime>,
    notify: Condvar,
    /// Serializes `run_command` invocations on this session
    cmd_exec_lock: Mutex<()>,
    /// Serializes Smart REPL statements from every origin (input bar, AI, Copilot, MCP, paste)
    repl_exec_lock: Mutex<()>,
    /// App handle for emitting REPL statement / offer events from non-reader contexts
    app: AppHandle,
    /// SSH session config (out-of-band `docker inspect` verification at depth 0)
    ssh_cfg: Option<RemoteSessionConfig>,
    closing: AtomicBool,
    exited_notified: AtomicBool,
}

impl UnifiedPtySession {
    fn write_raw(&self, data: &[u8]) -> Result<(), String> {
        let mut w = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        w.write_all(data)
            .and_then(|_| w.flush())
            .map_err(|e| format!("Failed to write to unified PTY: {}", e))
    }

    /// Flushes any OS PTY resize that was deferred while a primary-buffer line-oriented REPL
    /// (`promoted_repl`) was active. Always acquires locks in strict `runtime -> drop -> master -> runtime`
    /// order to guarantee zero lock inversion.
    fn apply_pending_pty_resize(&self) {
        let target = {
            let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !rt.alive {
                rt.pending_pty_resize = None;
                return;
            }
            if rt.repl.as_ref().map_or(false, |r| r.running.is_some())
                && !rt.vt.in_alt_screen
                && !rt.in_native_canvas
            {
                return;
            }
            let Some((c, r)) = rt.pending_pty_resize.take() else {
                return;
            };
            if rt.vt.cols == c as usize && rt.vt.rows == r as usize {
                return;
            }
            rt.last_resize_at = Instant::now();
            #[cfg(windows)]
            if rt.in_native_canvas
                && !rt.vt.in_alt_screen
                && !rt.active_cmd.promoted_fullscreen_tui
                && (rt.active_cmd.promoted_repl || rt.root_hook_pending)
            {
                rt.drop_repl_resize_until = Some(Instant::now() + Duration::from_millis(550));
                rt.in_conpty_repaint_burst = false;
            }
            (c, r)
        };
        let (c, r) = target;
        if let Ok(m_guard) = self.master.lock() {
            if let Some(ref m) = *m_guard {
                let _ = m.resize(PtySize {
                    rows: r,
                    cols: c,
                    pixel_width: 0,
                    pixel_height: 0,
                });
            }
        }
        let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        rt.vt.resize(c as usize, r as usize);
        rt.conpty_cursor.on_resize(c as usize, r as usize);
        rt.last_resize_at = Instant::now();
    }

    fn kill_and_cleanup(&self) {
        self.closing.store(true, Ordering::SeqCst);
        if let Ok(mut k) = self.killer.lock() {
            let _ = k.kill();
        }
        if let Ok(mut m) = self.master.lock() {
            let _ = m.take();
        }
        if let Ok(mut p) = self.cleanup_path.lock() {
            if let Some(path) = p.take() {
                if path.is_dir() {
                    let _ = std::fs::remove_dir_all(path);
                } else {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
        let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        rt.alive = false;
        self.notify.notify_all();
    }
}

/// Idempotently finalizes a terminated unified PTY session (triggered either by the `child.wait()`
/// watcher on Windows ConPTY or by reader pipe EOF). Resolves any in-flight `exit`/`logout` command
/// cleanly and notifies the frontend exactly once.
fn finalize_unified_pty_exit(
    sess: &Arc<UnifiedPtySession>,
    sessions_map: &Arc<Mutex<HashMap<String, Arc<UnifiedPtySession>>>>,
    app: &AppHandle,
    session_id: &str,
) {
    if sess.exited_notified.swap(true, Ordering::SeqCst) {
        return;
    }
    let was_closing = sess.closing.load(Ordering::SeqCst);
    {
        let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
        rt.alive = false;
        rt.pending_native_canvas = None;
        rt.repl = None;
        if rt.active_cmd.phase != ActiveCmdPhase::Idle {
            let is_exit_cmd = matches!(
                rt.active_cmd.raw_command.trim().to_ascii_lowercase().as_str(),
                "exit" | "logout" | "quit"
            );
            let extract_from = if rt.active_cmd.phase == ActiveCmdPhase::Running {
                rt.active_cmd.output_start_abs_row
            } else {
                rt.active_cmd.sent_abs_row + 1
            };
            let lines = rt.vt.extract_logical_lines_since(extract_from);
            let nonces = rt.all_nonces();
            let (clean_out, _) = build_clean_output(&lines, &nonces, true);
            rt.active_cmd.completed = Some(UnifiedCommandResult {
                stdout: clean_out,
                stderr: if is_exit_cmd {
                    "__AITERMINAL_SESSION_EXITED__".to_string()
                } else {
                    "Session closed".to_string()
                },
                exit_code: if is_exit_cmd { 0 } else { 1 },
                duration_ms: rt.active_cmd.started_at.elapsed().as_millis() as u64,
                cwd: if rt.cwd.is_empty() { None } else { Some(rt.cwd.clone()) },
                hostname: if rt.hostname.is_empty() {
                    None
                } else {
                    Some(rt.hostname.clone())
                },
                user: if rt.user.is_empty() { None } else { Some(rt.user.clone()) },
                os_name: if rt.os_name.is_empty() { None } else { Some(rt.os_name.clone()) },
                host_key: Some(rt.active_host_key()),
                nesting_depth: 0,
                used_interactive_canvas: rt.active_cmd.used_interactive_canvas,
                prompt: if rt.prompt.is_empty() { None } else { Some(rt.prompt.clone()) },
            });
            rt.active_cmd.phase = ActiveCmdPhase::Idle;
        }
        sess.notify.notify_all();
    }

    if let Ok(mut p) = sess.cleanup_path.lock() {
        if let Some(path) = p.take() {
            if path.is_dir() {
                let _ = std::fs::remove_dir_all(path);
            } else {
                let _ = std::fs::remove_file(path);
            }
        }
    }

    if let Ok(mut guard) = sessions_map.lock() {
        if let Some(existing) = guard.get(session_id) {
            if Arc::ptr_eq(existing, sess) {
                guard.remove(session_id);
            }
        }
    }

    if !was_closing {
        let _ = app.emit(
            "unified-pty-exit",
            UnifiedSessionExitEvent {
                session_id: session_id.to_string(),
            },
        );
    }
}

impl Drop for UnifiedPtySession {
    fn drop(&mut self) {
        self.kill_and_cleanup();
    }
}

// ---------------------------------------------------------------------------
// 6. UnifiedPtyManager (Tauri Managed State)
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
pub struct UnifiedPtyManager {
    sessions: Arc<Mutex<HashMap<String, Arc<UnifiedPtySession>>>>,
    /// Program keys (`mysql`, `psql`, ...) the user explicitly chose to view as raw canvas
    repl_canvas_prefs: Arc<Mutex<std::collections::HashSet<String>>>,
}

impl UnifiedPtyManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            repl_canvas_prefs: Arc::new(Mutex::new(std::collections::HashSet::new())),
        }
    }

    /// Replaces the set of REPL program keys the user explicitly prefers to view as raw canvas.
    pub fn set_repl_canvas_prefs(&self, programs: Vec<String>) {
        let mut guard = self.repl_canvas_prefs.lock().unwrap_or_else(|e| e.into_inner());
        guard.clear();
        for p in programs {
            let key = p.trim().to_ascii_lowercase();
            if !key.is_empty() {
                guard.insert(key);
            }
        }
    }

    fn prefers_repl_canvas(&self, program_key: &str) -> bool {
        let guard = self.repl_canvas_prefs.lock().unwrap_or_else(|e| e.into_inner());
        guard.contains(&program_key.to_ascii_lowercase())
    }

    pub fn has_session(&self, session_id: &str) -> bool {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(sess) = guard.get(session_id) {
            let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            return rt.alive && rt.ready_info.is_some();
        }
        false
    }

    pub fn is_session_busy(&self, session_id: &str) -> bool {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(sess) = guard.get(session_id) {
            let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            return rt.alive
                && ((rt.active_cmd.phase != ActiveCmdPhase::Idle && !rt.active_cmd.silent_internal)
                    || rt.vt.in_alt_screen
                    || rt.in_native_canvas);
        }
        false
    }

    /// Waits up to `timeout` (waking immediately via Condvar if the running command transitions to Idle).
    pub fn wait_until_idle_or_timeout(&self, session_id: &str, timeout: Duration) {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(session_id).cloned()
        };
        let Some(sess) = sess else { return };
        let deadline = Instant::now() + timeout;
        let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
        while rt.alive && rt.active_cmd.phase != ActiveCmdPhase::Idle {
            let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            if rem.is_zero() {
                break;
            }
            let (guard, _) = sess
                .notify
                .wait_timeout(rt, rem.min(Duration::from_millis(80)))
                .unwrap_or_else(|e| e.into_inner());
            rt = guard;
        }
    }

    /// Returns a rich structured live snapshot of the unified PTY session (used by Inbound MCP & diagnostics).
    pub fn get_live_snapshot(&self, session_id: &str) -> Option<UnifiedLiveSnapshot> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(session_id).cloned()?
        };
        let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
        if !rt.alive {
            return None;
        }
        let nonces = rt.all_nonces();
        let state = rt.state_snapshot(session_id);
        let user_cmd_running =
            rt.active_cmd.phase != ActiveCmdPhase::Idle && !rt.active_cmd.silent_internal;
        let is_busy = user_cmd_running || rt.vt.in_alt_screen || rt.in_native_canvas;
        let active_command = if user_cmd_running {
            rt.active_cmd.raw_command.clone()
        } else {
            String::new()
        };
        let (repl_active, repl_dialect, repl_prompt, repl_view_mode, repl_in_continuation) =
            if let Some(ref repl) = rt.repl {
                (
                    true,
                    Some(repl.dialect.clone()),
                    Some(repl.primary_prompt.trim_end().to_string()),
                    Some(repl.mode.as_str().to_string()),
                    repl.in_continuation,
                )
            } else {
                (false, None, None, None, false)
            };

        let (live_output, active_line, recent_screen) = if rt.in_native_canvas
            && rt.active_cmd.promoted_fullscreen_tui
            && rt.active_cmd.fullscreen_tui_drew_frame
        {
            // Read directly from the authoritative live VT viewport grid so long-running full-screen
            // primary-buffer TUIs (`top`, `watch`) never lose static header rows (`Tasks:`, `PID USER`)
            // when the raw rolling byte buffer wraps past 64 KB.
            let mut lines = rt.vt.screen_lines_plain();
            while lines.last().map_or(false, |l| l.trim().is_empty()) {
                lines.pop();
            }
            let rendered_plain = lines.join("\n");
            let last_line = lines
                .iter()
                .rev()
                .find(|l| !l.trim().is_empty())
                .map(|l| l.trim().to_string())
                .unwrap_or_default();
            (
                truncate_tail_utf8(&rendered_plain, 12_000),
                last_line,
                truncate_tail_utf8(&rendered_plain, 8_000),
            )
        } else if rt.in_native_canvas || rt.vt.in_alt_screen {
            // Render the raw alt-screen / native-canvas stream through an ephemeral VT grid
            // so 2D cursor positioning (`vim`, `less`, `top`, `telnet`, `sqlite3`) produces an
            // accurate visual screen snapshot for MCP & AI diagnostics.
            let mut alt_vt = VtGrid::new(rt.vt.cols, rt.vt.rows);
            alt_vt.ignore_alt_mode = true;
            alt_vt.feed(&rt.alt_screen_buf);
            let alt_cur = alt_vt.abs_cursor_row();
            let alt_lines = alt_vt.extract_logical_lines_since(alt_cur.saturating_sub(60));
            let (alt_clean, alt_act) = build_clean_output(&alt_lines, &nonces, true);
            let rendered_plain = strip_ansi_simple(&alt_clean);
            let stripped_raw = strip_ansi_simple(&rt.alt_screen_buf)
                .replace("\r\n", "\n")
                .replace('\r', "\n");
            let effective_live = if rendered_plain.trim().is_empty() {
                stripped_raw
            } else {
                rendered_plain.clone()
            };
            let last_line = if !alt_act.trim().is_empty() {
                alt_act.trim().to_string()
            } else {
                effective_live
                    .lines()
                    .rev()
                    .find(|l| !l.trim().is_empty())
                    .unwrap_or("")
                    .trim()
                    .to_string()
            };
            (
                truncate_tail_utf8(&effective_live, 12_000),
                last_line,
                truncate_tail_utf8(&effective_live, 8_000),
            )
        } else if user_cmd_running {
            let start = if rt.active_cmd.phase == ActiveCmdPhase::Running {
                rt.active_cmd.output_start_abs_row
            } else {
                rt.active_cmd.sent_abs_row + 1
            };
            let lines = rt.vt.extract_logical_lines_since(start);
            let (clean, act) = build_clean_output(&lines, &nonces, false);
            let cur_abs = rt.vt.abs_cursor_row();
            let recent_lines = rt.vt.extract_logical_lines_since(cur_abs.saturating_sub(60));
            let (recent_clean, _) = build_clean_output(&recent_lines, &nonces, true);
            (
                truncate_tail_utf8(&strip_ansi_simple(&clean), 12_000),
                act,
                truncate_tail_utf8(&strip_ansi_simple(&recent_clean), 8_000),
            )
        } else {
            let cur_abs = rt.vt.abs_cursor_row();
            let recent_lines = rt.vt.extract_logical_lines_since(cur_abs.saturating_sub(60));
            let (recent_clean, _) = build_clean_output(&recent_lines, &nonces, true);
            let raw_act = rt.vt.active_cursor_line_plain().trim().to_string();
            let clean_act = if is_aitm_protocol_or_bootstrap_line(&raw_act) {
                String::new()
            } else {
                raw_act
            };
            let compact_recent =
                collapse_excessive_blank_lines(&strip_ansi_simple(&recent_clean), 2);
            (
                String::new(),
                clean_act,
                truncate_tail_utf8(&compact_recent, 8_000),
            )
        };

        let is_password_hint = line_looks_like_password_prompt(&active_line);

        Some(UnifiedLiveSnapshot {
            state,
            is_busy,
            active_command,
            is_password_hint,
            in_alt_screen: rt.vt.in_alt_screen,
            in_native_canvas: rt.in_native_canvas,
            pending_native_canvas: rt.pending_native_canvas.is_some(),
            active_line,
            live_output,
            recent_screen,
            repl_active,
            repl_dialect,
            repl_prompt,
            repl_view_mode,
            repl_in_continuation,
        })
    }

    pub fn get_alt_buffer(&self, session_id: &str) -> UnifiedAltDataChunk {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(sess) = guard.get(session_id) {
            let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if rt.in_native_canvas
                && rt.active_cmd.promoted_fullscreen_tui
                && rt.active_cmd.fullscreen_tui_drew_frame
            {
                return UnifiedAltDataChunk {
                    data: rt.vt.render_viewport_ansi(),
                    seq: rt.alt_screen_seq,
                };
            }
            return UnifiedAltDataChunk {
                data: rt.alt_screen_buf.clone(),
                seq: rt.alt_screen_seq,
            };
        }
        UnifiedAltDataChunk {
            data: String::new(),
            seq: 0,
        }
    }

    pub fn close_session(&self, session_id: &str) {
        let removed = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(session_id)
        };
        if let Some(sess) = removed {
            sess.kill_and_cleanup();
        }
    }

    pub fn close_all(&self) {
        let all: Vec<Arc<UnifiedPtySession>> = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.drain().map(|(_, v)| v).collect()
        };
        for sess in all {
            sess.kill_and_cleanup();
        }
    }

    pub fn resize(&self, session_id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(session_id).cloned()
        };
        let Some(sess) = sess else {
            return Ok(());
        };
        let c = cols.max(20);
        let r = rows.max(5);
        let (already_same, need_resize) = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let same = rt.vt.cols == c as usize && rt.vt.rows == r as usize;
            // Defer OS PTY resize ONLY while a Smart REPL statement is actively being captured in
            // Blocks mode (`!rt.in_native_canvas && !rt.vt.in_alt_screen`) so mid-query ConPTY
            // repaints never contaminate statement stdout capture.
            // Whenever `NativeCanvas` (`xterm.js`) is active, ALWAYS resize the OS PTY immediately
            // so `xterm.js`, Windows ConPTY, and remote `sshd`/readline stay 100% locked to the
            // same column width (preventing split-screen corruption when maximizing or resizing).
            let defer_repl_resize = !rt.in_native_canvas
                && !rt.vt.in_alt_screen
                && rt.repl.as_ref().map_or(false, |r| r.running.is_some());
            if defer_repl_resize {
                if same {
                    rt.pending_pty_resize = None;
                } else {
                    rt.pending_pty_resize = Some((c, r));
                }
            }
            let do_resize = !same && !defer_repl_resize && rt.alive;
            if do_resize {
                let cols_changed = rt.vt.cols != c as usize;
                rt.pending_pty_resize = None;
                // Record resize timestamp BEFORE `ResizePseudoConsole` fires so the reader
                // thread's transient ConPTY repaint guard never races the OS resize call.
                // Never drop ConPTY differential bytes for full-screen primary TUIs (`top`):
                // `procps-ng top` sends bare `CSI H` (not `CSI 2J`) on SIGWINCH, and ConPTY emits
                // differential updates assuming every chunk was applied; instead, `get_alt_buffer()`
                // serves the lossless `rt.vt.render_viewport_ansi()` snapshot for self-healing sync.
                rt.last_resize_at = Instant::now();
                #[cfg(windows)]
                if rt.in_native_canvas
                    && !rt.vt.in_alt_screen
                    && !rt.active_cmd.promoted_fullscreen_tui
                    && (cols_changed
                        || rt.active_cmd.promoted_repl
                        || rt.root_hook_pending)
                {
                    rt.drop_repl_resize_until =
                        Some(Instant::now() + Duration::from_millis(550));
                    rt.in_conpty_repaint_burst = false;
                }
            }
            (same || defer_repl_resize, do_resize)
        };
        if already_same || !need_resize {
            return Ok(());
        }
        if let Ok(m_guard) = sess.master.lock() {
            if let Some(ref m) = *m_guard {
                let _ = m.resize(PtySize {
                    rows: r,
                    cols: c,
                    pixel_width: 0,
                    pixel_height: 0,
                });
            }
        }
        let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
        rt.vt.resize(c as usize, r as usize);
        rt.conpty_cursor.on_resize(c as usize, r as usize);
        rt.last_resize_at = Instant::now();
        if rt.active_cmd.phase == ActiveCmdPhase::Idle && !rt.in_native_canvas && !rt.vt.in_alt_screen {
            let cur = rt.vt.abs_cursor_row();
            rt.idle_async_start_abs_row = cur;
            rt.idle_async_committed_end_row = cur;
            rt.idle_async_burst_id = None;
            rt.idle_async_last_emitted.clear();
        }
        Ok(())
    }

    pub fn write_stdin(&self, session_id: &str, data: &str) -> Result<(), String> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| format!("Unified PTY session {} not found", session_id))?
        };
        {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            // Real user input ends any post-resize ConPTY synthetic repaint suppression window immediately
            rt.drop_repl_resize_until = None;
            rt.in_conpty_repaint_burst = false;
            if rt.root_hook_pending {
                rt.auto_hook_gen = rt.auto_hook_gen.wrapping_add(1);
                if data.contains('\r') || data.contains('\n') {
                    rt.login_menu_submitted = true;
                }
            }
            if rt.active_cmd.phase != ActiveCmdPhase::Idle {
                rt.active_cmd.last_output_at = Instant::now();
                rt.active_cmd.waiting_for_input = false;
                if data.contains('\x03') && !rt.vt.in_alt_screen && !rt.in_native_canvas {
                    // Inside a Smart REPL, Ctrl+C cancels the running statement, not the launcher command
                    if let Some(repl) = rt.repl.as_mut() {
                        if let Some(run) = repl.running.as_mut() {
                            run.cancel_requested = true;
                        }
                    } else {
                        rt.active_cmd.cancel_requested = true;
                    }
                }
            }
        }
        sess.write_raw(data.as_bytes())
    }

    pub fn interrupt(&self, session_id: &str) -> Result<(), String> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| format!("Unified PTY session {} not found", session_id))?
        };
        let (is_local_win_fg, attempt_num, elapsed_since_first) = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let running = rt.active_cmd.phase != ActiveCmdPhase::Idle;
            let mut attempts = 0u32;
            let mut elapsed = Duration::ZERO;
            if running {
                rt.active_cmd.cancel_requested = true;
                rt.active_cmd.cancel_attempts = rt.active_cmd.cancel_attempts.saturating_add(1);
                attempts = rt.active_cmd.cancel_attempts;
                let first = *rt.active_cmd.first_cancel_at.get_or_insert_with(Instant::now);
                elapsed = first.elapsed();
            }
            let local_win = cfg!(windows)
                && !sess.is_ssh
                && running
                && rt.shell_stack.len() == 1
                && rt.shell_kind == ShellKind::PowerShell
                && !rt.vt.in_alt_screen
                && !rt.in_native_canvas
                && rt.repl.is_none();
            (local_win, attempts, elapsed)
        };

        #[cfg(windows)]
        if is_local_win_fg {
            if let Some(root_pid) = sess.root_pid {
                // Escalation on repeated Ctrl+C (>= 2nd press, >= 400ms after the first):
                // handles stuck Windows children that ignore CTRL_C_EVENT or block on UAC-elevated
                // subprocesses (e.g. `wsl.exe` installer) without killing the root PowerShell shell.
                if attempt_num >= 2 && elapsed_since_first >= Duration::from_millis(400) {
                    let killed = win_console::terminate_child_tree(root_pid);
                    if killed > 0 {
                        win_console::invoke_reset_console(root_pid, true);
                        let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                        rt.needs_win_console_reset = false;
                        rt.needs_win_input_flush = false;
                        return Ok(());
                    }
                    // No child `.exe` found (pure PowerShell cmdlet): try native CTRL_C_EVENT + `\x03`
                    let _ = win_console::invoke_ctrl_c(root_pid);
                    return sess.write_raw(b"\x03");
                }

                // 1st Ctrl+C: inspect the live ConPTY input mode via an isolated detached helper.
                // - 10: cooked mode (`ENABLE_PROCESSED_INPUT` ON, VT input OFF) -> write `\x03`
                // - 12: cooked mode with VT input left ON -> mark reset and write `\x03`
                // - 11: raw/VT mode (`ENABLE_PROCESSED_INPUT` OFF, e.g. `wsl.exe`) -> `CTRL_C_EVENT`
                //       was already dispatched directly; do NOT stuff `\x03` into VT stdin!
                match win_console::invoke_ctrl_c(root_pid) {
                    Some(10) => return sess.write_raw(b"\x03"),
                    Some(12) => {
                        {
                            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                            rt.needs_win_console_reset = true;
                        }
                        return sess.write_raw(b"\x03");
                    }
                    Some(11) => {
                        let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                        rt.needs_win_console_reset = true;
                        rt.needs_win_input_flush = true;
                        return Ok(());
                    }
                    _ => {}
                }
            }
        }
        #[cfg(not(windows))]
        let _ = (is_local_win_fg, attempt_num, elapsed_since_first);

        sess.write_raw(b"\x03")
    }

    /// Sends SIGINT ONLY if the currently running command's `exec_id` starts with `exec_id_prefix`
    /// (e.g. `"copilot-cmd-"`), ensuring cancelling AI Copilot never kills a user's foreground REPL.
    pub fn interrupt_if_exec_id_prefix(&self, session_id: &str, exec_id_prefix: &str) -> bool {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            match guard.get(session_id).cloned() {
                Some(s) => s,
                None => return false,
            }
        };
        let should_interrupt = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if rt.active_cmd.phase != ActiveCmdPhase::Idle
                && rt.active_cmd.exec_id.starts_with(exec_id_prefix)
            {
                rt.active_cmd.cancel_requested = true;
                true
            } else {
                false
            }
        };
        if should_interrupt {
            let _ = sess.write_raw(b"\x03");
        }
        should_interrupt
    }
}


impl UnifiedPtyManager {

    /// Opens (or re-opens) a persistent Unified Real PTY for a local PowerShell / Bash / Zsh session.
    pub fn open_local(
        &self,
        app: AppHandle,
        session_id: String,
        initial_cwd: Option<String>,
        cols: u16,
        rows: u16,
    ) -> Result<UnifiedSessionInfo, String> {
        self.close_session(&session_id);

        let c = cols.max(40);
        let r = rows.max(12);
        let nonce = format!("{:x}", uuid::Uuid::new_v4().as_u128() & 0xFFFF_FFFF);

        #[cfg(target_os = "windows")]
        let (program, args, default_kind) = (
            "powershell.exe".to_string(),
            vec![
                "-NoLogo".to_string(),
                "-NoProfile".to_string(),
                "-NoExit".to_string(),
                "-ExecutionPolicy".to_string(),
                "Bypass".to_string(),
            ],
            ShellKind::PowerShell,
        );

        #[cfg(not(target_os = "windows"))]
        let (program, args, default_kind) = {
            let sh = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string());
            let base = sh.rsplit('/').next().unwrap_or(&sh);
            let kind = match base {
                "zsh" => ShellKind::Zsh,
                "bash" => ShellKind::Bash,
                "fish" => ShellKind::Fish,
                "nu" | "nushell" => ShellKind::Nushell,
                _ => ShellKind::Sh,
            };
            let launch_args = if kind == ShellKind::Nushell {
                vec!["--interactive".to_string()]
            } else {
                vec!["-i".to_string()]
            };
            (sh, launch_args, kind)
        };

        let resolved_cwd = initial_cwd
            .as_deref()
            .map(str::trim)
            .filter(|d| !d.is_empty() && *d != "~" && std::path::Path::new(d).is_dir())
            .map(|s| s.to_string())
            .or_else(|| {
                std::env::current_dir()
                    .ok()
                    .and_then(|p| p.to_str().map(|s| s.strip_prefix(r"\\?\").unwrap_or(s).to_string()))
            });

        let envs = vec![
            ("TERM".to_string(), "xterm-256color".to_string()),
            ("COLORTERM".to_string(), "truecolor".to_string()),
            ("CLICOLOR".to_string(), "1".to_string()),
            ("FORCE_COLOR".to_string(), "1".to_string()),
        ];

        let sess = self.spawn_unified_pty(
            app,
            session_id.clone(),
            false,
            default_kind,
            nonce.clone(),
            program,
            args,
            envs,
            resolved_cwd,
            None,
            c,
            r,
            None,
        )?;

        // Inject in-memory shell integration bootstrap for POSIX / PowerShell shells;
        // native OSC 133 shells (`fish`, `nushell`) emit `OSC 133;A/B/C/D` natively without a POSIX hook.
        if !default_kind.is_native_osc133() {
            let bootstrap = if cfg!(target_os = "windows") {
                build_powershell_bootstrap(&nonce)
            } else {
                build_posix_bootstrap_line(&nonce, c, r)
            };
            sess.write_raw(bootstrap.as_bytes())?;
        }

        // Wait up to 8s for READY frame (or native OSC 133 prompt readiness)
        let started_wait = Instant::now();
        let deadline = started_wait + Duration::from_secs(8);
        let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
        while rt.ready_info.is_none() && rt.alive && rt.boot_error.is_none() {
            if rt.saw_native_osc133_prompt
                && (default_kind.is_native_osc133()
                    && (rt.saw_native_osc133_prompt_end
                        || started_wait.elapsed() >= Duration::from_millis(900))
                    || (!default_kind.is_native_osc133()
                        && (looks_like_non_posix_bootstrap_error(&rt.pre_ready_plain).is_some()
                            || started_wait.elapsed() >= Duration::from_millis(3500))))
            {
                let kind = detect_explicit_osc133_shell_banner(&rt.pre_ready_plain)
                    .or_else(|| looks_like_non_posix_bootstrap_error(&rt.pre_ready_plain))
                    .unwrap_or_else(|| {
                        if default_kind.is_native_osc133() {
                            default_kind
                        } else {
                            ShellKind::OscNative
                        }
                    });
                let local_host = std::env::var("HOSTNAME")
                    .or_else(|_| std::env::var("COMPUTERNAME"))
                    .unwrap_or_else(|_| "localhost".to_string());
                let local_user = std::env::var("USER")
                    .or_else(|_| std::env::var("USERNAME"))
                    .unwrap_or_default();
                let local_os = std::env::consts::OS.to_string();
                let info = rt.promote_root_to_native_osc133(
                    &session_id,
                    kind,
                    &local_host,
                    &local_user,
                    &local_os,
                    &nonce,
                    true,
                );
                let state_ev = rt.state_snapshot(&session_id);
                drop(rt);
                emit_unified_state_frame(&sess.app, &session_id, Some(state_ev), Vec::new(), None);
                return Ok(info);
            }
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                break;
            }
            let (guard, _) = sess
                .notify
                .wait_timeout(rt, rem.min(Duration::from_millis(100)))
                .unwrap_or_else(|e| e.into_inner());
            rt = guard;
        }

        if let Some(info) = rt.ready_info.clone() {
            return Ok(info);
        }
        let err = rt
            .boot_error
            .clone()
            .unwrap_or_else(|| "Local unified PTY initialization timed out".to_string());
        drop(rt);
        self.close_session(&session_id);
        Err(err)
    }

    /// Opens a persistent Unified Real PTY for an SSH session.
    /// Automatically detects Network Switches / non-POSIX appliances and returns `is_switch = true`
    /// so the caller seamlessly hands off to the independent Switch Engine.
    pub fn open_ssh(
        &self,
        app: AppHandle,
        sess_cfg: RemoteSessionConfig,
        cols: u16,
        rows: u16,
        prefer_block_stream_after_menu: bool,
    ) -> Result<UnifiedSessionInfo, String> {
        let session_id = sess_cfg.id.clone();
        self.close_session(&session_id);

        // Immediately route known switch sessions to the independent Device Engine
        if remote::is_network_device_session(&sess_cfg) || remote::is_ssh_session_switch(&session_id) {
            return Ok(UnifiedSessionInfo {
                session_id,
                cwd: "~".into(),
                hostname: sess_cfg.host.unwrap_or_default(),
                user: sess_cfg.user.unwrap_or_default(),
                os_name: "Network Switch CLI".into(),
                os_kernel: String::new(),
                welcome_banner: String::new(),
                shell_kind: "switch".into(),
                is_switch: true,
                prompt: String::new(),
            });
        }

        let c = cols.max(40);
        let r = rows.max(12);
        let nonce = format!("{:x}", uuid::Uuid::new_v4().as_u128() & 0xFFFF_FFFF);

        let (program, args, envs, cleanup) = build_unified_ssh_args_and_envs(&app, &sess_cfg);
        let sess = self.spawn_unified_pty(
            app.clone(),
            session_id.clone(),
            true,
            ShellKind::Bash,
            nonce.clone(),
            program,
            args,
            envs,
            None,
            cleanup,
            c,
            r,
            Some(sess_cfg.clone()),
        )?;

        // Phase A: wait briefly for initial SSH handshake & remote prompt/banner (detecting auth
        // errors, switch prompts, native OSC 133 non-POSIX shells, or interactive login menus).
        let handshake_deadline = Instant::now() + Duration::from_secs(12);
        let mut injected = false;
        let mut injected_at: Option<Instant> = None;
        let mut last_len = 0usize;
        let mut quiet_since: Option<Instant> = None;

        {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            while rt.alive && rt.boot_error.is_none() && !rt.detected_switch && rt.ready_info.is_none() {
                if Instant::now() >= handshake_deadline {
                    break;
                }
                let cur_len = rt.pre_ready_plain.len();
                if cur_len > last_len {
                    last_len = cur_len;
                    quiet_since = Some(Instant::now());
                }

                // If POSIX bootstrap was already injected and rejected (or timed out after 3s) on a
                // remote shell that emits native `OSC 133;A/B` (e.g. `fish` with empty greeting,
                // `nushell`, or no-`base64` Starship container), promote straight into Native OSC 133
                // Smart Block Stream instead of degrading to a non-POSIX legacy fallback!
                if injected && rt.saw_native_osc133_prompt {
                    let boot_err_kind = looks_like_non_posix_bootstrap_error(&rt.pre_ready_plain);
                    let timed_out = injected_at
                        .map(|t| t.elapsed() >= Duration::from_secs(3))
                        .unwrap_or(false);
                    if boot_err_kind.is_some() || timed_out {
                        let kind = boot_err_kind
                            .or_else(|| detect_explicit_osc133_shell_banner(&rt.pre_ready_plain))
                            .unwrap_or(ShellKind::OscNative);
                        let host_str = sess_cfg.host.clone().unwrap_or_default();
                        let user_str = sess_cfg.user.clone().unwrap_or_default();
                        let info = rt.promote_root_to_native_osc133(
                            &session_id,
                            kind,
                            &host_str,
                            &user_str,
                            "Linux",
                            &nonce,
                            false,
                        );
                        let state_ev = rt.state_snapshot(&session_id);
                        drop(rt);
                        emit_unified_state_frame(&app, &session_id, Some(state_ev), Vec::new(), None);
                        return Ok(info);
                    }
                }

                if !injected && cur_len > 0 {
                    if looks_like_network_switch_banner(&rt.pre_ready_plain) {
                        rt.detected_switch = true;
                        break;
                    }
                    if let Some(auth_err) = looks_like_ssh_auth_error(&rt.pre_ready_plain) {
                        rt.boot_error = Some(auth_err);
                        break;
                    }
                    // Explicit `fish` / `nushell` greeting WITH active native OSC 133 signals:
                    // skip POSIX bootstrap entirely and enter Smart Block Stream cleanly!
                    if rt.saw_native_osc133_prompt {
                        if let Some(explicit_kind) =
                            detect_explicit_osc133_shell_banner(&rt.pre_ready_plain)
                        {
                            let ready_now = rt.saw_native_osc133_prompt_end
                                || quiet_since
                                    .map(|t| t.elapsed() >= Duration::from_millis(120))
                                    .unwrap_or(false);
                            if ready_now {
                                let host_str = sess_cfg.host.clone().unwrap_or_default();
                                let user_str = sess_cfg.user.clone().unwrap_or_default();
                                let info = rt.promote_root_to_native_osc133(
                                    &session_id,
                                    explicit_kind,
                                    &host_str,
                                    &user_str,
                                    "Linux",
                                    &nonce,
                                    false,
                                );
                                let state_ev = rt.state_snapshot(&session_id);
                                drop(rt);
                                emit_unified_state_frame(&app, &session_id, Some(state_ev), Vec::new(), None);
                                return Ok(info);
                            }
                        }
                    }
                    let last_non_empty = rt
                        .pre_ready_plain
                        .lines()
                        .rev()
                        .find(|l| !l.trim().is_empty())
                        .map(str::trim)
                        .unwrap_or("");
                    let is_strict_shell = looks_like_strict_posix_prompt(last_non_empty);
                    let is_login_menu = !is_strict_shell
                        && looks_like_interactive_login_menu(&rt.pre_ready_plain);
                    // Fast settle (120ms) when a genuine POSIX shell prompt is already visible;
                    // 180ms when an interactive login menu is visible; 1500ms when only `Last login:`
                    // or MOTD arrived so slow `.profile` scripts finish printing before we decide.
                    let required_quiet = if is_strict_shell {
                        Duration::from_millis(120)
                    } else if is_login_menu {
                        Duration::from_millis(180)
                    } else {
                        Duration::from_millis(1500)
                    };
                    let settled = quiet_since
                        .map(|t| t.elapsed() >= required_quiet)
                        .unwrap_or(false);
                    if settled {
                        if is_login_menu {
                            // Keep the live SSH PTY open and hand control directly to the user in
                            // same-PTY `NativeCanvas` (NEVER type the POSIX bootstrap into a menu
                            // with `*)Exit`!). The user can interact with the menu natively and
                            // optionally click "Enable Smart Blocks" once at a POSIX shell prompt.
                            let nonces = rt.all_nonces();
                            let lines = rt.vt.extract_logical_lines_since(0);
                            let (clean, _) = build_clean_output(&lines, &nonces, false);
                            let mut seed = clean.replace('\n', "\r\n");
                            let cur_plain = rt.vt.current_cursor_line_plain();
                            let trailing_spaces = cur_plain
                                .len()
                                .saturating_sub(cur_plain.trim_end_matches(' ').len());
                            if trailing_spaces > 0 && !cur_plain.trim().is_empty() {
                                for _ in 0..trailing_spaces {
                                    seed.push(' ');
                                }
                            }
                            let host_str = sess_cfg.host.clone().unwrap_or_default();
                            let user_str = sess_cfg.user.clone().unwrap_or_default();
                            rt.hostname = host_str.clone();
                            rt.user = user_str.clone();
                            rt.os_name = "Interactive Login SSH".to_string();
                            if let Some(root) = rt.shell_stack.first_mut() {
                                root.hostname = host_str.clone();
                                root.user = user_str.clone();
                                root.os_name = "Interactive Login SSH".to_string();
                            }
                            rt.in_native_canvas = true;
                            rt.canvas_epoch = next_canvas_epoch();
                            rt.root_hook_pending = true;
                            rt.auto_hook_after_menu = prefer_block_stream_after_menu;
                            rt.login_menu_submitted = false;
                            rt.active_cmd.used_interactive_canvas = true;
                            rt.active_cmd.promoted_repl = true;
                            rt.alt_screen_buf = seed.clone();
                            rt.alt_screen_seq = if seed.is_empty() { 0 } else { 1 };
                            let info = UnifiedSessionInfo {
                                session_id: session_id.clone(),
                                cwd: "~".into(),
                                hostname: host_str,
                                user: user_str,
                                os_name: "Interactive Login SSH".into(),
                                os_kernel: String::new(),
                                welcome_banner: String::new(),
                                shell_kind: "bash".into(),
                                is_switch: false,
                                prompt: String::new(),
                            };
                            rt.ready_info = Some(info.clone());
                            let epoch = rt.canvas_epoch;
                            let state_ev = rt.state_snapshot(&session_id);
                            drop(rt);
                            emit_unified_state_frame(
                                &app,
                                &session_id,
                                Some(state_ev),
                                vec![UnifiedAltScreenEvent {
                                    session_id: session_id.clone(),
                                    active: true,
                                    mode: "native".to_string(),
                                    allow_hook_inject: true,
                                    is_fullscreen_tui: false,
                                    canvas_epoch: epoch,
                                    initial_data: if seed.is_empty() { None } else { Some(seed) },
                                }],
                                None,
                            );
                            return Ok(info);
                        }
                        injected = true;
                        injected_at = Some(Instant::now());
                        drop(rt);
                        let hook = build_posix_bootstrap_line(&nonce, c, r);
                        if let Err(e) = sess.write_raw(hook.as_bytes()) {
                            self.close_session(&session_id);
                            return Err(e);
                        }
                        rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                        continue;
                    }
                }

                let (guard, _) = sess
                    .notify
                    .wait_timeout(rt, Duration::from_millis(80))
                    .unwrap_or_else(|e| e.into_inner());
                rt = guard;
            }

            if rt.detected_switch {
                drop(rt);
                self.close_session(&session_id);
                return Ok(UnifiedSessionInfo {
                    session_id,
                    cwd: "~".into(),
                    hostname: sess_cfg.host.unwrap_or_default(),
                    user: sess_cfg.user.unwrap_or_default(),
                    os_name: "Network Switch CLI".into(),
                    os_kernel: String::new(),
                    welcome_banner: String::new(),
                    shell_kind: "switch".into(),
                    is_switch: true,
                    prompt: String::new(),
                });
            }

            if let Some(err) = rt.boot_error.clone() {
                drop(rt);
                self.close_session(&session_id);
                return Err(err);
            }

            if let Some(info) = rt.ready_info.clone() {
                return Ok(info);
            }

            // Final rescue before deadline fallback: if the remote shell stayed alive and emitted
            // native `OSC 133` prompt markers, keep it in Smart Block Stream instead of downgrading.
            if rt.alive && rt.saw_native_osc133_prompt {
                let kind = looks_like_non_posix_bootstrap_error(&rt.pre_ready_plain)
                    .or_else(|| detect_explicit_osc133_shell_banner(&rt.pre_ready_plain))
                    .unwrap_or(ShellKind::OscNative);
                let host_str = sess_cfg.host.clone().unwrap_or_default();
                let user_str = sess_cfg.user.clone().unwrap_or_default();
                let info = rt.promote_root_to_native_osc133(
                    &session_id,
                    kind,
                    &host_str,
                    &user_str,
                    "Linux",
                    &nonce,
                    false,
                );
                let state_ev = rt.state_snapshot(&session_id);
                drop(rt);
                emit_unified_state_frame(&app, &session_id, Some(state_ev), Vec::new(), None);
                return Ok(info);
            }

            if !rt.alive {
                let err = looks_like_ssh_auth_error(&rt.pre_ready_plain)
                    .unwrap_or_else(|| "SSH connection closed before shell became ready".to_string());
                drop(rt);
                self.close_session(&session_id);
                return Err(err);
            }
        }

        // If the remote host connected cleanly without auth failure, yet didn't respond to POSIX hook
        // (e.g. non-POSIX appliance / custom menu CLI), fall back cleanly to the independent device/legacy engine.
        self.close_session(&session_id);
        Ok(UnifiedSessionInfo {
            session_id,
            cwd: "~".into(),
            hostname: sess_cfg.host.unwrap_or_default(),
            user: sess_cfg.user.unwrap_or_default(),
            os_name: "Non-POSIX Remote CLI".into(),
            os_kernel: String::new(),
            welcome_banner: String::new(),
            shell_kind: "switch".into(),
            is_switch: true,
            prompt: String::new(),
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_unified_pty(
        &self,
        app: AppHandle,
        session_id: String,
        is_ssh: bool,
        default_kind: ShellKind,
        nonce: String,
        program: String,
        args: Vec<String>,
        envs: Vec<(String, String)>,
        cwd: Option<String>,
        cleanup_path: Option<PathBuf>,
        cols: u16,
        rows: u16,
        ssh_cfg: Option<RemoteSessionConfig>,
    ) -> Result<Arc<UnifiedPtySession>, String> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to allocate unified PTY: {}", e))?;

        let mut cmd = CommandBuilder::new(&program);
        for a in &args {
            cmd.arg(a);
        }
        for (k, v) in &envs {
            cmd.env(k, v);
        }
        if let Some(ref dir) = cwd {
            if std::path::Path::new(dir).is_dir() {
                cmd.cwd(dir);
            }
        }

        let mut child = pair.slave.spawn_command(cmd).map_err(|e| {
            if let Some(ref p) = cleanup_path {
                if p.is_dir() {
                    let _ = std::fs::remove_dir_all(p);
                } else {
                    let _ = std::fs::remove_file(p);
                }
            }
            format!("Failed to spawn unified PTY program ({}): {}", program, e)
        })?;
        drop(pair.slave);
        let root_pid = child.process_id();
        let killer = child.clone_killer();

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("Failed to clone unified PTY reader: {}", e))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("Failed to take unified PTY writer: {}", e))?;

        let initial_cwd_str = cwd.unwrap_or_else(|| "~".to_string());
        let session = Arc::new(UnifiedPtySession {
            session_id: session_id.clone(),
            is_ssh,
            nonce: nonce.clone(),
            root_pid,
            master: Mutex::new(Some(pair.master)),
            writer: Mutex::new(writer),
            killer: Mutex::new(killer),
            cleanup_path: Mutex::new(cleanup_path),
            runtime: Mutex::new(SessionRuntime {
                vt: VtGrid::new(cols as usize, rows as usize),
                alive: true,
                ready_info: None,
                boot_error: None,
                detected_switch: false,
                root_hook_pending: false,
                auto_hook_after_menu: false,
                login_menu_submitted: false,
                auto_hook_gen: 0,
                hook_inject_in_progress: false,
                pre_hook_prompt_hint: String::new(),
                conpty_cursor: ConptyCursor::default(),
                idle_async_start_abs_row: 0,
                idle_async_committed_end_row: 0,
                idle_async_burst_id: None,
                idle_async_last_emitted: String::new(),
                idle_async_last_at: Instant::now() - Duration::from_secs(10),
                idle_async_seq: 0,
                cwd: initial_cwd_str.clone(),
                hostname: String::new(),
                user: String::new(),
                os_name: String::new(),
                os_kernel: String::new(),
                prompt: String::new(),
                shell_kind: default_kind,
                shell_stack: vec![ShellFrame {
                    nonce: nonce.clone(),
                    shell_kind: default_kind,
                    cwd: initial_cwd_str,
                    hostname: String::new(),
                    user: String::new(),
                    os_name: String::new(),
                    os_kernel: String::new(),
                    prompt: String::new(),
                    is_local: !is_ssh,
                    native_osc133: default_kind.is_native_osc133(),
                    last_c_seq: 0,
                    last_d_seq: 0,
                }],
                pending_nest_nonce: None,
                in_native_canvas: false,
                pending_native_canvas: None,
                active_cmd: ActiveCommandState::default(),
                last_marker_scan_row: 0,
                pre_ready_plain: String::new(),
                alt_screen_buf: String::new(),
                alt_screen_seq: 0,
                canvas_epoch: 0,
                cmd_raw_since_start: String::new(),
                last_resize_at: Instant::now() - Duration::from_secs(10),
                drop_repl_resize_until: None,
                in_conpty_repaint_burst: false,
                pending_pty_resize: None,
                needs_ps_pre_clear: false,
                needs_win_console_reset: false,
                needs_win_input_flush: false,
                repl: None,
                saw_native_osc133_prompt: false,
                saw_native_osc133_prompt_end: false,
                native_osc133_prompt_hint: String::new(),
                nested_osc133_saw_prompt_start: false,
            }),
            notify: Condvar::new(),
            cmd_exec_lock: Mutex::new(()),
            repl_exec_lock: Mutex::new(()),
            app: app.clone(),
            ssh_cfg: ssh_cfg,
            closing: AtomicBool::new(false),
            exited_notified: AtomicBool::new(false),
        });

        {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(session_id.clone(), Arc::clone(&session));
        }

        // Zero-CPU child exit watcher: on Windows ConPTY, `reader.read()` never returns EOF until
        // `ClosePseudoConsole` (`drop(MasterPty)`) is called even after `ssh.exe` / `powershell.exe`
        // exits. Watching `child.wait()` guarantees `exit`/`logout` completes in ~120ms with zero hang.
        {
            let sess_waiter = Arc::clone(&session);
            let sessions_map_waiter = Arc::clone(&self.sessions);
            let app_waiter = app.clone();
            let sid_waiter = session_id.clone();
            std::thread::spawn(move || {
                let _ = child.wait();
                std::thread::sleep(Duration::from_millis(120));
                if let Ok(mut m) = sess_waiter.master.lock() {
                    let _ = m.take();
                }
                finalize_unified_pty_exit(&sess_waiter, &sessions_map_waiter, &app_waiter, &sid_waiter);
            });
        }

        // Spawn dedicated background reader thread for this unified PTY
        let stream_encoding = session.ssh_cfg.as_ref().and_then(|c| c.encoding.clone());
        let sess_reader = Arc::clone(&session);
        let sessions_map = Arc::clone(&self.sessions);
        let app_reader = app;
        let sid_reader = session_id;
        let alt_data_event = format!("unified-pty-alt-data-{}", sid_reader);

        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            let mut stream_decoder = crate::pty::PtyStreamDecoder::new(stream_encoding.as_deref());
            let mut last_stream_emit = Instant::now() - Duration::from_secs(1);

            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let text = stream_decoder.decode_chunk(&buf[..n]);
                        if text.is_empty() {
                            continue;
                        }

                        // Forward into vector session recorder (.cast) if active
                        if let Some(rec) = app_reader.try_state::<crate::recorder::SessionRecorderManager>() {
                            rec.record_output(&sid_reader, &text);
                        }

                        let mut emit_alt_transitions: Vec<(bool, &'static str, bool, bool, u64, Option<String>)> = Vec::new();
                        let mut forward_alt_chunk: Option<UnifiedAltDataChunk> = None;
                        let mut stream_update: Option<UnifiedStreamUpdate> = None;
                        let mut async_output_event: Option<UnifiedAsyncOutputEvent> = None;
                        let mut state_event: Option<UnifiedSessionStateEvent> = None;
                        let mut dsr_reply: Option<String> = None;
                        let mut flush_pending_resize = false;
                        let mut repl_exit_event: Option<UnifiedReplEvent> = None;
                        let mut schedule_auto_hook_gen: Option<u64> = None;

                        {
                            let mut rt = sess_reader.runtime.lock().unwrap_or_else(|e| e.into_inner());
                            // Self-heal stale alt-screen state if an authenticated protocol marker from our
                            // shell stack arrives on the primary buffer (e.g. a pager/TUI crashed or exited
                            // without emitting `CSI ?1049l`).
                            if rt.vt.in_alt_screen && text.contains("__AITM_") {
                                let nonces = rt.all_nonces();
                                let has_own_marker = nonces
                                    .iter()
                                    .any(|n| text.contains(&format!("__AITM_{}_", n)));
                                if has_own_marker {
                                    rt.vt.in_alt_screen = false;
                                    if !rt.in_native_canvas {
                                        rt.canvas_epoch = next_canvas_epoch();
                                        rt.alt_screen_buf.clear();
                                        rt.alt_screen_seq = 0;
                                        emit_alt_transitions.push((false, "alt_screen", false, false, rt.canvas_epoch, None));
                                    }
                                    state_event = Some(rt.state_snapshot(&sid_reader));
                                }
                            }
                            let was_alt = rt.vt.in_alt_screen;
                            let was_native = rt.in_native_canvas;
                            let was_cursor_hidden = rt.vt.cursor_hidden;
                            let was_pending_start = rt.active_cmd.phase == ActiveCmdPhase::PendingStart;

                            // Discard Windows ConPTY multi-chunk synthetic full-viewport buffer repaints
                            // immediately following `ResizePseudoConsole` inside a line-oriented REPL
                            // (`sqlplus`, `mysql`, `psql`, `python`) or login menu BEFORE feeding `rt.vt`
                            // or forwarding to `xterm.js` (so Chunk 2..N never leak base64 / `history -s`
                            // or overwrite `xterm.js`'s reflowed viewport). Still advance `rt.conpty_cursor`
                            // so subsequent relative CUP translations remain 100% locked to ConPTY's cursor!
                            if was_native
                                && !was_alt
                                && !rt.active_cmd.promoted_fullscreen_tui
                                && (rt.active_cmd.promoted_repl || rt.root_hook_pending)
                            {
                                if let Some(deadline) = rt.drop_repl_resize_until {
                                    if Instant::now() >= deadline {
                                        rt.drop_repl_resize_until = None;
                                        rt.in_conpty_repaint_burst = false;
                                    } else {
                                        let (drop_chunk, end_window) = classify_conpty_resize_chunk(
                                            &text,
                                            &rt.shell_stack,
                                            &rt.pending_nest_nonce,
                                            rt.in_conpty_repaint_burst,
                                        );
                                        if end_window {
                                            rt.drop_repl_resize_until = None;
                                            rt.in_conpty_repaint_burst = false;
                                        } else if drop_chunk {
                                            let vt_cols = rt.vt.cols;
                                            let vt_rows = rt.vt.rows;
                                            rt.conpty_cursor.advance(&text, vt_cols, vt_rows);
                                            rt.in_conpty_repaint_burst = true;
                                            continue;
                                        }
                                    }
                                }
                            }
                            let vt_cols_pre = rt.vt.cols;
                            let vt_rows_pre = rt.vt.rows;
                            #[cfg(windows)]
                            let mut pre_conpty_cursor = rt.conpty_cursor.clone();
                            rt.conpty_cursor.advance(&text, vt_cols_pre, vt_rows_pre);
                            // When a `PendingStart` chunk coalesces pre-command shell echo (`CSI <r>;<c>H`
                            // or Bash 5.1+ readline `?2004h`) together with the `C` start marker and initial
                            // command output, split the feed strictly at the `C` marker line so pre-command
                            // cursor moves never contaminate the running command's TUI promotion signals.
                            let (active_nonce_for_split, top_is_native_osc133) = rt
                                .shell_stack
                                .last()
                                .map(|f| (f.nonce.clone(), f.native_osc133))
                                .unwrap_or_default();
                            let (feed_res, split_c_in_chunk) = if was_pending_start
                                && !was_alt
                                && !was_native
                            {
                                let c_split = if top_is_native_osc133 {
                                    split_at_osc133_c(&text)
                                } else {
                                    split_at_c_marker(&text, &active_nonce_for_split)
                                };
                                if let Some((pre_c, post_c)) = c_split {
                                    let pre_res = rt.vt.feed(pre_c);
                                    rt.vt.clear_pending_home_draw();
                                    // Snapshot exact viewport cursor right after the `C` marker line
                                    // (byte 0 of `post_c` / `cmd_raw_since_start`).
                                    rt.active_cmd.cmd_start_vp_row = rt.vt.cursor_row;
                                    rt.active_cmd.cmd_start_vp_col = rt.vt.cursor_col;
                                    let post_res = if post_c.is_empty() {
                                        VtFeedResult::default()
                                    } else {
                                        rt.vt.feed(post_c)
                                    };
                                    let mut merged_alt = pre_res.alt_screen_transitions;
                                    merged_alt.extend(post_res.alt_screen_transitions);
                                    let mut merged_osc = pre_res.osc_signals;
                                    merged_osc.extend(post_res.osc_signals);
                                    let mut merged_osc_events = pre_res.osc_events;
                                    merged_osc_events.extend(post_res.osc_events);
                                    let merged_dirty = match (pre_res.dirty_row_range, post_res.dirty_row_range) {
                                        (Some((a_lo, a_hi)), Some((b_lo, b_hi))) => {
                                            Some((a_lo.min(b_lo), a_hi.max(b_hi)))
                                        }
                                        (Some(r), None) | (None, Some(r)) => Some(r),
                                        (None, None) => None,
                                    };
                                    (
                                        VtFeedResult {
                                            alt_screen_transitions: merged_alt,
                                            osc_signals: merged_osc,
                                            osc_events: merged_osc_events,
                                            tui_signals: post_res.tui_signals,
                                            dirty_row_range: merged_dirty,
                                        },
                                        true,
                                    )
                                } else {
                                    (rt.vt.feed(&text), false)
                                }
                            } else {
                                (rt.vt.feed(&text), false)
                            };
                            let now_alt = rt.vt.in_alt_screen;

                            // Consume standard native OSC 7 CWD notifications (`ESC ] 7 ; file://host/path BEL`)
                            // only when no nested launcher is mid-handshake so breadcrumb CWD, SFTP File Manager,
                            // and AI context stay live across unhooked/exotic shells (`fish`, `nushell`, Starship).
                            if rt.pending_nest_nonce.is_none() {
                                for sig in &feed_res.osc_signals {
                                    if let OscNativeSignal::Cwd(raw_cwd) = sig {
                                        if let Some(norm_cwd) = normalize_osc7_cwd(raw_cwd) {
                                            if rt.cwd != norm_cwd {
                                                rt.cwd = norm_cwd.clone();
                                                if let Some(top) = rt.shell_stack.last_mut() {
                                                    top.cwd = norm_cwd;
                                                }
                                                state_event = Some(rt.state_snapshot(&sid_reader));
                                            }
                                        }
                                    }
                                }
                            }

                            // Immediately answer standard DSR Cursor Position Request (`CSI 6n`) when xterm.js
                            // is not currently mounted so interactive CLIs (Claude Code, fzf, Node, prompt_toolkit)
                            // never stall waiting on a terminal cursor-position query.
                            if feed_res.tui_signals.dsr_cursor_pos_requested
                                && !now_alt
                                && !rt.in_native_canvas
                            {
                                dsr_reply = Some(format!(
                                    "\x1b[{};{}R",
                                    rt.vt.cursor_row + 1,
                                    rt.vt.cursor_col + 1
                                ));
                            }

                            for entering in feed_res.alt_screen_transitions {
                                if entering {
                                    rt.active_cmd.used_interactive_canvas = true;
                                    rt.active_cmd.entered_alt_screen = true;
                                    if rt.pending_pty_resize.is_some() {
                                        flush_pending_resize = true;
                                    }
                                    if !was_native {
                                        rt.canvas_epoch = next_canvas_epoch();
                                        rt.alt_screen_buf.clear();
                                        rt.alt_screen_seq = 1;
                                        rt.alt_screen_buf.push_str(&text);
                                        emit_alt_transitions.push((true, "alt_screen", false, false, rt.canvas_epoch, Some(text.clone())));
                                    }
                                    state_event = Some(rt.state_snapshot(&sid_reader));
                                } else {
                                    if rt.in_native_canvas && rt.active_cmd.promoted_primary_tui {
                                        // Program upgraded from promoted primary-buffer TUI into Alt-Screen
                                        // (e.g. `claude` / `codex`) and is now leaving Alt-Screen: fold back
                                        // to Block Stream immediately instead of stranding in NativeCanvas
                                        // while async process teardown / telemetry flush finishes.
                                        rt.in_native_canvas = false;
                                        rt.canvas_epoch = next_canvas_epoch();
                                        rt.alt_screen_buf.clear();
                                        rt.alt_screen_seq = 0;
                                        rt.vt.clear_below_cursor();
                                        if rt.pending_pty_resize.is_some() {
                                            flush_pending_resize = true;
                                        }
                                        if rt.shell_kind == ShellKind::PowerShell {
                                            rt.needs_ps_pre_clear = true;
                                        }
                                        emit_alt_transitions.push((false, "alt_screen", false, false, rt.canvas_epoch, None));
                                    } else if !rt.in_native_canvas {
                                        rt.canvas_epoch = next_canvas_epoch();
                                        rt.alt_screen_buf.clear();
                                        rt.alt_screen_seq = 0;
                                        emit_alt_transitions.push((false, "alt_screen", false, false, rt.canvas_epoch, None));
                                    }
                                    state_event = Some(rt.state_snapshot(&sid_reader));
                                }
                            }
                            if rt.in_native_canvas {
                                if rt.active_cmd.promoted_primary_tui
                                    && (was_cursor_hidden
                                        || rt.vt.cursor_hidden
                                        || feed_res.tui_signals.min_repositioned_abs_row.is_some()
                                        || feed_res.tui_signals.hidden_cursor_clear_screen
                                        || feed_res.tui_signals.hidden_cursor_home_draw
                                        || feed_res.tui_signals.app_cursor_keys
                                        || feed_res.tui_signals.sync_output)
                                {
                                    if let Some(max_nb) = rt.vt.max_nonblank_abs_row() {
                                        rt.active_cmd.tui_suppress_until_abs_row = rt
                                            .active_cmd
                                            .tui_suppress_until_abs_row
                                            .max(max_nb + 1);
                                    }
                                }
                                let awaiting_start = rt.active_cmd.phase == ActiveCmdPhase::PendingStart;
                                let cleaned_native =
                                    strip_native_canvas_protocol_noise(&text, awaiting_start);
                                if !cleaned_native.is_empty() {
                                    let saw_fullscreen_frame = feed_res.tui_signals.hidden_cursor_clear_screen
                                        || feed_res.tui_signals.hidden_cursor_home_draw
                                        || slice_from_fullscreen_redraw(&cleaned_native).is_some();
                                    if rt.active_cmd.promoted_primary_tui && saw_fullscreen_frame {
                                        rt.active_cmd.promoted_fullscreen_tui = true;
                                        rt.active_cmd.fullscreen_tui_drew_frame = true;
                                    }
                                    let out_chunk = {
                                        #[cfg(windows)]
                                        {
                                            if (rt.repl.is_some()
                                                || rt.active_cmd.promoted_repl)
                                                && !was_alt
                                                && !rt.vt.in_alt_screen
                                                && !rt.active_cmd.promoted_primary_tui
                                            {
                                                pre_conpty_cursor.relativize(
                                                    &cleaned_native,
                                                    rt.vt.cols,
                                                    rt.vt.rows,
                                                )
                                            } else {
                                                cleaned_native
                                            }
                                        }
                                        #[cfg(not(windows))]
                                        {
                                            cleaned_native
                                        }
                                    };
                                    if !out_chunk.is_empty() {
                                        if !rt.active_cmd.promoted_fullscreen_tui {
                                            rt.alt_screen_buf.push_str(&out_chunk);
                                            if rt.alt_screen_buf.len() > 65536 {
                                                rt.alt_screen_buf = truncate_tail_ansi_safe(
                                                    &rt.alt_screen_buf,
                                                    48000,
                                                );
                                            }
                                        } else if !rt.active_cmd.fullscreen_tui_drew_frame {
                                            rt.alt_screen_buf.push_str(&out_chunk);
                                        }
                                        rt.alt_screen_seq += 1;
                                        forward_alt_chunk = Some(UnifiedAltDataChunk {
                                            data: out_chunk,
                                            seq: rt.alt_screen_seq,
                                        });
                                    }
                                }
                            } else if let Some(pending) = rt.pending_native_canvas.clone() {
                                let awaiting_start = rt.active_cmd.phase == ActiveCmdPhase::PendingStart;
                                let cleaned_native = strip_native_canvas_protocol_noise(&text, awaiting_start);
                                if !cleaned_native.is_empty() {
                                    rt.alt_screen_buf.push_str(&cleaned_native);
                                    if rt.alt_screen_buf.len() > 65536 {
                                        rt.alt_screen_buf = truncate_tail_ansi_safe(&rt.alt_screen_buf, 48000);
                                    }
                                    let plain_buf = strip_ansi_simple(&rt.alt_screen_buf);
                                    if should_abort_pending_native_canvas(&plain_buf) {
                                        rt.pending_native_canvas = None;
                                        rt.alt_screen_buf.clear();
                                        rt.alt_screen_seq = 0;
                                    } else if pending.require_connected_signal
                                        && should_promote_telnet_native_canvas(&plain_buf)
                                    {
                                        rt.pending_native_canvas = None;
                                        rt.in_native_canvas = true;
                                        rt.canvas_epoch = next_canvas_epoch();
                                        rt.active_cmd.used_interactive_canvas = true;
                                        rt.active_cmd.promoted_repl = true;
                                        rt.alt_screen_seq = 1;
                                        let seed = rt.alt_screen_buf.clone();
                                        emit_alt_transitions.push((
                                            true,
                                            "native",
                                            pending.allow_hook_inject,
                                            false,
                                            rt.canvas_epoch,
                                            Some(seed),
                                        ));
                                        state_event = Some(rt.state_snapshot(&sid_reader));
                                    }
                                }
                            } else if now_alt && was_alt {
                                rt.alt_screen_buf.push_str(&text);
                                if rt.alt_screen_buf.len() > 65536 {
                                    rt.alt_screen_buf = truncate_tail_ansi_safe(&rt.alt_screen_buf, 48000);
                                }
                                rt.alt_screen_seq += 1;
                                forward_alt_chunk = Some(UnifiedAltDataChunk {
                                    data: text.clone(),
                                    seq: rt.alt_screen_seq,
                                });
                            } else if was_alt || now_alt {
                                rt.alt_screen_seq += 1;
                                forward_alt_chunk = Some(UnifiedAltDataChunk {
                                    data: text.clone(),
                                    seq: rt.alt_screen_seq,
                                });
                            }

                            // Smart REPL: record Alt-Screen pager chunks of the running statement so the pages
                            // the user viewed (e.g. `psql` -> `less`) can be backfilled into the statement block.
                            if was_alt || now_alt {
                                if let Some(run) = rt.repl.as_mut().and_then(|r| r.running.as_mut()) {
                                    run.saw_alt = true;
                                    if run.alt_chunks_bytes < 262_144 {
                                        run.alt_chunks_bytes += text.len();
                                        run.alt_chunks.push(text.clone());
                                    }
                                }
                            }

                            // Scan newly written logical lines for protocol markers across root + nested shell stack
                            if !now_alt {
                                // Process native `OSC 133;A/B/C/D` events (strictly scoped to `native_osc133` frames
                                // or nested non-POSIX shell launches so hooked Bash/Zsh/PowerShell never race Starship).
                                if !feed_res.osc_events.is_empty() {
                                    let osc_out = rt.process_native_osc133_events(
                                        &sid_reader,
                                        &feed_res.osc_events,
                                        was_native,
                                        split_c_in_chunk,
                                    );
                                    emit_alt_transitions.extend(osc_out.emit_alt_transitions);
                                    if osc_out.state_event.is_some() {
                                        state_event = osc_out.state_event;
                                    }
                                    if osc_out.repl_exit_event.is_some() {
                                        repl_exit_event = osc_out.repl_exit_event;
                                    }
                                    if osc_out.flush_pending_resize {
                                        flush_pending_resize = true;
                                    }
                                    if osc_out.notify_waiters {
                                        sess_reader.notify.notify_all();
                                    }
                                }
                                // Recover cleanly when PowerShell `Clear-Host` (or a TUI) repositions cursor
                                // back to row 0 via `CSI 1;1H` without `CSI 2J`, causing new markers to land
                                // at an abs_row strictly below `last_marker_scan_row`. Only lower the scan
                                // floor when a dirty line carries a strictly NEW (unconsumed) sequence ID
                                // or a pending nested READY frame — never on ConPTY repaints of old markers!
                                if let Some((dirty_lo, dirty_hi)) = feed_res.dirty_row_range {
                                    if dirty_lo < rt.last_marker_scan_row {
                                        let probe_lines = rt.vt.extract_logical_lines_since(dirty_lo);
                                        let has_fresh_dirty_marker = probe_lines.iter().any(|l| {
                                            if l.end_abs_row < dirty_lo
                                                || l.start_abs_row > dirty_hi
                                                || l.end_abs_row >= rt.last_marker_scan_row
                                            {
                                                return false;
                                            }
                                            if let Some(ref pn) = rt.pending_nest_nonce {
                                                if matches!(
                                                    parse_protocol_frame(&l.plain, pn),
                                                    Some(ProtocolFrame::Ready { .. })
                                                ) {
                                                    return true;
                                                }
                                            }
                                            rt.shell_stack.iter().any(|f| {
                                                match parse_protocol_frame(&l.plain, &f.nonce) {
                                                    Some(ProtocolFrame::CommandStart { seq: Some(s) }) => s > f.last_c_seq,
                                                    Some(ProtocolFrame::CommandEnd { seq: Some(s), .. }) => s > f.last_d_seq,
                                                    _ => false,
                                                }
                                            })
                                        });
                                        if has_fresh_dirty_marker {
                                            rt.last_marker_scan_row = dirty_lo;
                                        }
                                    }
                                }
                                let scan_from = rt.last_marker_scan_row.saturating_sub(2);
                                let lines = rt.vt.extract_logical_lines_since(scan_from);

                                if rt.ready_info.is_none() {
                                    let plain_snapshot: String = lines
                                        .iter()
                                        .map(|l| l.plain.as_str())
                                        .collect::<Vec<_>>()
                                        .join("\n");
                                    rt.pre_ready_plain = plain_snapshot;
                                    if sess_reader.is_ssh {
                                        if let Some(auth_err) = looks_like_ssh_auth_error(&rt.pre_ready_plain) {
                                            rt.boot_error = Some(auth_err);
                                            sess_reader.notify.notify_all();
                                        } else if looks_like_network_switch_banner(&rt.pre_ready_plain) {
                                            rt.detected_switch = true;
                                            sess_reader.notify.notify_all();
                                        }
                                    }
                                }

                                for l in &lines {
                                    if l.end_abs_row < rt.last_marker_scan_row {
                                        continue;
                                    }

                                    // 1. Check pending nested shell handshake (`su`, `sudo -i/-s/su`, `ssh`, `docker/kubectl exec -it`, or manual hook)
                                    if let Some(pending_nonce) = rt.pending_nest_nonce.clone() {
                                        if let Some(ProtocolFrame::Ready {
                                            cwd,
                                            hostname,
                                            user,
                                            os_name,
                                            os_kernel,
                                            shell_kind,
                                            prompt,
                                        }) = parse_protocol_frame(&l.plain, &pending_nonce)
                                        {
                                            let nonces_snapshot = rt.all_nonces();
                                            let next_cwd = if cwd.is_empty() { rt.cwd.clone() } else { cwd };
                                            let next_host = if hostname.is_empty() { rt.hostname.clone() } else { hostname };
                                            let next_user = if user.is_empty() { rt.user.clone() } else { user };
                                            let next_os = if os_name.is_empty() { rt.os_name.clone() } else { os_name };
                                            let next_kn = if os_kernel.is_empty() { rt.os_kernel.clone() } else { os_kernel };
                                            let hint_prompt = std::mem::take(&mut rt.pre_hook_prompt_hint);
                                            let next_prompt = if !prompt.is_empty() {
                                                prompt
                                            } else if rt.root_hook_pending && !hint_prompt.is_empty() {
                                                hint_prompt
                                            } else {
                                                String::new()
                                            };

                                            let new_frame = ShellFrame {
                                                nonce: pending_nonce,
                                                shell_kind,
                                                cwd: next_cwd.clone(),
                                                hostname: next_host.clone(),
                                                user: next_user.clone(),
                                                os_name: next_os.clone(),
                                                os_kernel: next_kn.clone(),
                                                prompt: next_prompt.clone(),
                                                is_local: false,
                                                native_osc133: false,
                                                last_c_seq: 0,
                                                last_d_seq: 0,
                                            };
                                            if rt.root_hook_pending {
                                                rt.root_hook_pending = false;
                                                rt.auto_hook_after_menu = false;
                                                rt.login_menu_submitted = false;
                                                if let Some(root) = rt.shell_stack.first_mut() {
                                                    *root = new_frame;
                                                } else {
                                                    rt.shell_stack.push(new_frame);
                                                }
                                                rt.active_cmd.promoted_repl = false;
                                            } else {
                                                rt.shell_stack.push(new_frame);
                                            }
                                            rt.cwd = next_cwd;
                                            rt.hostname = next_host;
                                            rt.user = next_user;
                                            rt.os_name = next_os;
                                            rt.os_kernel = next_kn;
                                            rt.prompt = next_prompt;
                                            rt.shell_kind = shell_kind;
                                            rt.pending_nest_nonce = None;
                                            rt.hook_inject_in_progress = false;
                                            rt.last_marker_scan_row = l.end_abs_row + 1;
                                            let async_floor = (l.end_abs_row + 1).max(rt.vt.abs_cursor_row());
                                            rt.idle_async_start_abs_row = async_floor;
                                            rt.idle_async_committed_end_row = async_floor;
                                            rt.idle_async_burst_id = None;
                                            rt.idle_async_last_emitted.clear();

                                            // If user manually activated block stream from NativeCanvas, fold canvas back!
                                            if rt.in_native_canvas {
                                                rt.in_native_canvas = false;
                                                rt.canvas_epoch = next_canvas_epoch();
                                                rt.alt_screen_buf.clear();
                                                rt.alt_screen_seq = 0;
                                                rt.vt.clear_below_cursor();
                                                if rt.pending_pty_resize.is_some() {
                                                    flush_pending_resize = true;
                                                }
                                                if rt.shell_kind == ShellKind::PowerShell {
                                                    rt.needs_ps_pre_clear = true;
                                                }
                                                emit_alt_transitions.push((false, "native", false, false, rt.canvas_epoch, None));
                                            }

                                            if rt.active_cmd.phase != ActiveCmdPhase::Idle {
                                                let extract_from = if rt.active_cmd.phase == ActiveCmdPhase::Running {
                                                    rt.active_cmd.output_start_abs_row
                                                } else {
                                                    rt.active_cmd.sent_abs_row + 1
                                                };
                                                let all_cmd_lines = rt.vt.extract_logical_lines_since(extract_from);
                                                let hook_cut = rt.active_cmd.hook_injected_at_abs;
                                                let cmd_slice: Vec<LogicalLine> = all_cmd_lines
                                                    .into_iter()
                                                    .filter(|row| {
                                                        row.end_abs_row < l.start_abs_row
                                                            && hook_cut.map_or(true, |h| row.end_abs_row < h)
                                                    })
                                                    .collect();
                                                let (raw_clean_stdout, _) =
                                                    build_clean_output(&cmd_slice, &nonces_snapshot, true);
                                                // Strip harmless util-linux `su -c` / `bash -i` non-controlling-tty
                                                // job-control boilerplate lines while preserving real auth/login messages.
                                                let clean_stdout: String = raw_clean_stdout
                                                    .lines()
                                                    .filter(|ln| {
                                                        let plain = strip_ansi_simple(ln);
                                                        let t = plain.trim();
                                                        !(t.starts_with("bash: cannot set terminal process group")
                                                            || t == "bash: no job control in this shell")
                                                    })
                                                    .collect::<Vec<_>>()
                                                    .join("\n")
                                                    .trim()
                                                    .to_string();
                                                let duration_ms = rt.active_cmd.started_at.elapsed().as_millis() as u64;
                                                let nesting_depth = rt.shell_stack.len().saturating_sub(1);
                                                let host_key = rt.active_host_key();
                                                rt.active_cmd.completed = Some(UnifiedCommandResult {
                                                    stdout: clean_stdout,
                                                    stderr: String::new(),
                                                    exit_code: 0,
                                                    duration_ms,
                                                    cwd: if rt.cwd.is_empty() { None } else { Some(rt.cwd.clone()) },
                                                    hostname: if rt.hostname.is_empty() { None } else { Some(rt.hostname.clone()) },
                                                    user: if rt.user.is_empty() { None } else { Some(rt.user.clone()) },
                                                    os_name: if rt.os_name.is_empty() { None } else { Some(rt.os_name.clone()) },
                                                    host_key: Some(host_key),
                                                    nesting_depth,
                                                    used_interactive_canvas: rt.active_cmd.used_interactive_canvas,
                                                    prompt: Some(rt.prompt.clone()),
                                                });
                                                rt.active_cmd.phase = ActiveCmdPhase::Idle;
                                                rt.cmd_raw_since_start.clear();
                                                sess_reader.notify.notify_all();
                                            }
                                            state_event = Some(rt.state_snapshot(&sid_reader));
                                            continue;
                                        }
                                    }

                                    // 2. Match against active shell stack from top (innermost) down to root (index 0)
                                    let mut matched_stack: Option<(usize, ProtocolFrame)> = None;
                                    for idx in (0..rt.shell_stack.len()).rev() {
                                        if let Some(frame) =
                                            parse_protocol_frame(&l.plain, &rt.shell_stack[idx].nonce)
                                        {
                                            matched_stack = Some((idx, frame));
                                            break;
                                        }
                                    }
                                    let Some((frame_idx, frame)) = matched_stack else {
                                        continue;
                                    };

                                    match frame {
                                        ProtocolFrame::Ready {
                                            cwd,
                                            hostname,
                                            user,
                                            os_name,
                                            os_kernel,
                                            shell_kind,
                                            prompt,
                                        } => {
                                            if frame_idx == 0 && rt.ready_info.is_none() {
                                                let banner = build_welcome_banner(&rt.pre_ready_plain, &sess_reader.nonce);
                                                if !cwd.is_empty() {
                                                    rt.cwd = cwd.clone();
                                                }
                                                if !hostname.is_empty() {
                                                    rt.hostname = hostname.clone();
                                                }
                                                if !user.is_empty() {
                                                    rt.user = user.clone();
                                                }
                                                rt.os_name = os_name.clone();
                                                rt.os_kernel = os_kernel.clone();
                                                rt.prompt = prompt.clone();
                                                rt.shell_kind = shell_kind;
                                                let cur_cwd = rt.cwd.clone();
                                                let cur_host = rt.hostname.clone();
                                                let cur_user = rt.user.clone();
                                                let cur_os = rt.os_name.clone();
                                                let cur_kn = rt.os_kernel.clone();
                                                let cur_prompt = rt.prompt.clone();
                                                if let Some(root) = rt.shell_stack.get_mut(0) {
                                                    root.shell_kind = shell_kind;
                                                    root.cwd = cur_cwd;
                                                    root.hostname = cur_host;
                                                    root.user = cur_user;
                                                    root.os_name = cur_os;
                                                    root.os_kernel = cur_kn;
                                                    root.prompt = cur_prompt;
                                                }
                                                rt.ready_info = Some(UnifiedSessionInfo {
                                                    session_id: sid_reader.clone(),
                                                    cwd: rt.cwd.clone(),
                                                    hostname: rt.hostname.clone(),
                                                    user: rt.user.clone(),
                                                    os_name,
                                                    os_kernel,
                                                    welcome_banner: banner,
                                                    shell_kind: shell_kind.as_str().to_string(),
                                                    is_switch: false,
                                                    prompt: rt.prompt.clone(),
                                                });
                                                rt.last_marker_scan_row = l.end_abs_row + 1;
                                                let async_floor = (l.end_abs_row + 1).max(rt.vt.abs_cursor_row());
                                                rt.idle_async_start_abs_row = async_floor;
                                                rt.idle_async_committed_end_row = async_floor;
                                                rt.idle_async_burst_id = None;
                                                rt.idle_async_last_emitted.clear();
                                                state_event = Some(rt.state_snapshot(&sid_reader));
                                                sess_reader.notify.notify_all();
                                            }
                                        }
                                        ProtocolFrame::CommandStart { seq } => {
                                            if let Some(s) = seq {
                                                if s <= rt.shell_stack[frame_idx].last_c_seq {
                                                    continue;
                                                }
                                                rt.shell_stack[frame_idx].last_c_seq = s;
                                            }
                                            if frame_idx + 1 == rt.shell_stack.len()
                                                && rt.active_cmd.phase == ActiveCmdPhase::PendingStart
                                            {
                                                rt.active_cmd.phase = ActiveCmdPhase::Running;
                                                rt.active_cmd.output_start_abs_row = l.end_abs_row + 1;
                                                rt.active_cmd.last_output_at = Instant::now();
                                                rt.active_cmd.waiting_for_input = false;
                                                rt.last_marker_scan_row = l.end_abs_row + 1;
                                                rt.cmd_raw_since_start.clear();
                                                if !split_c_in_chunk {
                                                    rt.active_cmd.cmd_start_vp_row = rt.vt.cursor_row;
                                                    rt.active_cmd.cmd_start_vp_col = rt.vt.cursor_col;
                                                }
                                                if !rt.active_cmd.silent_internal {
                                                    state_event = Some(rt.state_snapshot(&sid_reader));
                                                }
                                            }
                                        }
                                        ProtocolFrame::CommandEnd {
                                            exit_code,
                                            cwd,
                                            hostname,
                                            user,
                                            seq,
                                            prompt,
                                        } => {
                                            if let Some(s) = seq {
                                                if s <= rt.shell_stack[frame_idx].last_d_seq {
                                                    continue;
                                                }
                                                rt.shell_stack[frame_idx].last_d_seq = s;
                                            }
                                            let nonces_snapshot = rt.all_nonces();
                                            // If an ancestor frame emitted `D`, one or more nested shells exited -> pop stack!
                                            let popped_nested = frame_idx + 1 < rt.shell_stack.len();
                                            // If we were in (or pending) NativeCanvas, automatically fold/cancel back to Block Stream
                                            let was_native_before_d = rt.in_native_canvas;
                                            rt.pending_native_canvas = None;
                                            rt.drop_repl_resize_until = None;
                                            rt.in_conpty_repaint_burst = false;
                                            rt.cmd_raw_since_start.clear();
                                            if rt.in_native_canvas {
                                                rt.in_native_canvas = false;
                                                rt.canvas_epoch = next_canvas_epoch();
                                                rt.alt_screen_buf.clear();
                                                rt.alt_screen_seq = 0;
                                                rt.vt.clear_below_cursor();
                                                if rt.pending_pty_resize.is_some() {
                                                    flush_pending_resize = true;
                                                }
                                                if rt.shell_kind == ShellKind::PowerShell {
                                                    rt.needs_ps_pre_clear = true;
                                                }
                                                emit_alt_transitions.push((false, "native", false, false, rt.canvas_epoch, None));
                                            }

                                            if popped_nested {
                                                rt.shell_stack.truncate(frame_idx + 1);
                                                rt.shell_kind = rt.shell_stack[frame_idx].shell_kind;
                                                rt.os_name = rt.shell_stack[frame_idx].os_name.clone();
                                                rt.os_kernel = rt.shell_stack[frame_idx].os_kernel.clone();
                                            }
                                            rt.pending_nest_nonce = None;

                                            if !cwd.is_empty() {
                                                rt.cwd = cwd.clone();
                                            } else {
                                                rt.cwd = rt.shell_stack[frame_idx].cwd.clone();
                                            }
                                            if !hostname.is_empty() {
                                                rt.hostname = hostname.clone();
                                            } else {
                                                rt.hostname = rt.shell_stack[frame_idx].hostname.clone();
                                            }
                                            if !user.is_empty() {
                                                rt.user = user.clone();
                                            } else {
                                                rt.user = rt.shell_stack[frame_idx].user.clone();
                                            }
                                            if !prompt.is_empty() {
                                                rt.prompt = prompt.clone();
                                            } else {
                                                rt.prompt = rt.shell_stack[frame_idx].prompt.clone();
                                            }
                                            let sync_cwd = rt.cwd.clone();
                                            let sync_host = rt.hostname.clone();
                                            let sync_user = rt.user.clone();
                                            let sync_prompt = rt.prompt.clone();
                                            if let Some(cur_frame) = rt.shell_stack.get_mut(frame_idx) {
                                                cur_frame.cwd = sync_cwd;
                                                cur_frame.hostname = sync_host;
                                                cur_frame.user = sync_user;
                                                cur_frame.prompt = sync_prompt;
                                            }
                                            rt.last_marker_scan_row = l.end_abs_row + 1;

                                            if rt.active_cmd.phase != ActiveCmdPhase::Idle {
                                                let was_silent = rt.active_cmd.silent_internal;
                                                let base_extract_from = if rt.active_cmd.phase == ActiveCmdPhase::Running {
                                                    rt.active_cmd.output_start_abs_row
                                                } else {
                                                    // Syntax error / cancelled before `C` fired: extract after sent row
                                                    rt.active_cmd.sent_abs_row + 1
                                                };
                                                let cmd_slice: Vec<LogicalLine> =
                                                    if rt.active_cmd.promoted_fullscreen_tui
                                                        && was_native_before_d
                                                    {
                                                        // Full-screen primary-buffer TUIs (`top`, `watch`, `screen ti@:te@`,
                                                        // `tmux smcup@`) suppress their full viewport grid while preserving
                                                        // concise trailing multiplexer detach/exit notices (`[detached ...]`).
                                                        extract_post_fullscreen_status_tail(
                                                            &rt.vt,
                                                            l.start_abs_row,
                                                            &nonces_snapshot,
                                                        )
                                                    } else {
                                                        let extract_from =
                                                            if rt.active_cmd.promoted_primary_tui {
                                                                // Inline/hybrid primary-buffer TUIs (e.g. `claude`, `codex`) may
                                                                // print post-exit summary lines below the suppressed frame; clamp
                                                                // to `l.start_abs_row` so equality never falls back and leaks rows.
                                                                base_extract_from
                                                                    .max(rt.active_cmd.tui_suppress_until_abs_row)
                                                                    .min(l.start_abs_row)
                                                            } else {
                                                                base_extract_from
                                                            };
                                                        let all_cmd_lines = rt
                                                            .vt
                                                            .extract_logical_lines_since(extract_from);
                                                        // Smart REPL launcher: the statements already live in their own blocks, so
                                                        // the launcher block keeps only the banner plus the exit tail (`Bye`).
                                                        let repl_ranges = rt
                                                            .repl
                                                            .as_ref()
                                                            .map(|r| (r.banner_end_abs_row, r.last_stmt_end_abs_row));
                                                        all_cmd_lines
                                                            .into_iter()
                                                            .filter(|row| row.end_abs_row < l.start_abs_row)
                                                            .filter(|row| match repl_ranges {
                                                                Some((banner_end, last_end)) => {
                                                                    row.end_abs_row < banner_end
                                                                        || (last_end != usize::MAX
                                                                            && row.start_abs_row > last_end)
                                                                }
                                                                None => true,
                                                            })
                                                            .collect()
                                                    };
                                                let (clean_stdout, _) =
                                                    build_clean_output(&cmd_slice, &nonces_snapshot, true);
                                                if let Some(repl) = rt.repl.take() {
                                                    repl_exit_event = Some(UnifiedReplEvent {
                                                        session_id: sid_reader.clone(),
                                                        active: false,
                                                        mode: repl.mode.as_str().to_string(),
                                                        dialect: repl.dialect,
                                                        prompt: String::new(),
                                                        launch_command: repl.launch_command,
                                                        program_key: repl.program_key,
                                                        banner: String::new(),
                                                        banner_version: repl.banner_version,
                                                        outer_exec_id: rt.active_cmd.exec_id.clone(),
                                                        is_shell_fallback: repl.is_shell_fallback,
                                                        archived_transcript: None,
                                                    });
                                                }

                                                let is_user_exit_cmd = matches!(
                                                    rt.active_cmd.raw_command.trim().to_ascii_lowercase().as_str(),
                                                    "exit" | "logout"
                                                );
                                                let effective_ec = if rt.active_cmd.cancel_requested
                                                    || exit_code == 130
                                                    || exit_code == -1073741510
                                                {
                                                    130
                                                } else if popped_nested && is_user_exit_cmd {
                                                    0
                                                } else {
                                                    exit_code
                                                };
                                                let duration_ms = rt.active_cmd.started_at.elapsed().as_millis() as u64;
                                                let final_cwd = if rt.cwd.is_empty() { None } else { Some(rt.cwd.clone()) };
                                                let final_hn = if rt.hostname.is_empty() { None } else { Some(rt.hostname.clone()) };
                                                let final_user = if rt.user.is_empty() { None } else { Some(rt.user.clone()) };
                                                let final_os = if rt.os_name.is_empty() { None } else { Some(rt.os_name.clone()) };
                                                let host_key = rt.active_host_key();
                                                let nesting_depth = rt.shell_stack.len().saturating_sub(1);

                                                rt.active_cmd.completed = Some(UnifiedCommandResult {
                                                    stdout: clean_stdout,
                                                    stderr: if effective_ec == 130 {
                                                        "^C".to_string()
                                                    } else {
                                                        String::new()
                                                    },
                                                    exit_code: effective_ec,
                                                    duration_ms,
                                                    cwd: final_cwd,
                                                    hostname: final_hn,
                                                    user: final_user,
                                                    os_name: final_os,
                                                    host_key: Some(host_key),
                                                    nesting_depth,
                                                    used_interactive_canvas: rt.active_cmd.used_interactive_canvas,
                                                    prompt: Some(rt.prompt.clone()),
                                                });
                                                rt.active_cmd.phase = ActiveCmdPhase::Idle;
                                                if !sess_reader.is_ssh
                                                    && rt.shell_kind == ShellKind::PowerShell
                                                    && (rt.vt.saw_win32_input_mode || rt.active_cmd.cancel_requested)
                                                {
                                                    rt.needs_win_console_reset = true;
                                                    if rt.active_cmd.cancel_requested {
                                                        rt.needs_win_input_flush = true;
                                                    }
                                                }
                                                rt.vt.saw_win32_input_mode = false;
                                                // Clear any leftover primary-buffer cells at/below the idle prompt cursor
                                                // so subsequent `\r` progress bars without `CSI K` never merge with stale text.
                                                rt.vt.clear_below_cursor();
                                                if !was_silent {
                                                    state_event = Some(rt.state_snapshot(&sid_reader));
                                                }
                                                sess_reader.notify.notify_all();
                                            } else {
                                                state_event = Some(rt.state_snapshot(&sid_reader));
                                                sess_reader.notify.notify_all();
                                            }
                                            let async_floor = (l.end_abs_row + 1).max(rt.vt.abs_cursor_row());
                                            rt.idle_async_start_abs_row = async_floor;
                                            rt.idle_async_committed_end_row = async_floor;
                                            rt.idle_async_burst_id = None;
                                            rt.idle_async_last_emitted.clear();
                                        }
                                    }
                                }

                                // Advance marker scan floor past already-scanned non-marker rows so high-throughput
                                // output (`yes`, `seq`, large logs) stays O(1) per 8KB chunk instead of re-scanning
                                // all 6,000 scrollback rows on every read. Keep a 4-row lookback above the cursor so
                                // wrapped or split `__AITM_` markers are never missed, and preserve full pre-ready scans.
                                if rt.ready_info.is_some() {
                                    let safe_floor = rt.vt.abs_cursor_row().saturating_sub(4);
                                    if safe_floor > rt.last_marker_scan_row {
                                        rt.last_marker_scan_row = safe_floor;
                                    }
                                }

                                // Protocol-standard Primary-Buffer Interactive TUI promotion:
                                // When a running command (not a nested shell handshake or internal query) emits
                                // standard VT/DEC TUI signals (`?1h`, `?1000..1006h`, `?1004h`, `?2004h`, `?2026h`,
                                // `CSI >u`, `?25l + CSI 2J`, `?25l + CSI H` row-0 draw, or 2D cursor jump above
                                // command start), seamlessly promote it into the scrollable same-PTY xterm.js
                                // NativeCanvas with its full opening frame. Also handles fast screen-clearing
                                // TUIs whose opening clear frame caused Windows ConPTY to coalesce the `C`
                                // marker while still in `PendingStart`.
                                if rt.active_cmd.phase != ActiveCmdPhase::Idle
                                    && !rt.active_cmd.silent_internal
                                    && !rt.in_native_canvas
                                    && !rt.vt.in_alt_screen
                                    && !rt.active_cmd.entered_alt_screen
                                    && rt.pending_native_canvas.is_none()
                                    && rt.pending_nest_nonce.is_none()
                                {
                                    let mut sigs = feed_res.tui_signals.clone();
                                    // If `CommandStart` fired inside this chunk without a clean raw `C` split
                                    // (e.g. ConPTY injected SGR codes inside the `C` marker line), strip the
                                    // pre-command-contaminable signals on this boundary chunk only.
                                    if was_pending_start
                                        && rt.active_cmd.phase == ActiveCmdPhase::Running
                                        && !split_c_in_chunk
                                    {
                                        sigs.min_repositioned_abs_row = None;
                                        sigs.bracketed_paste = false;
                                        sigs.hidden_cursor_home_draw = false;
                                    }
                                    // Only ignore transient ConPTY resize repaints when a window resize occurred
                                    // STRICTLY AFTER the active command started (never blind commands right after launch!).
                                    if rt.last_resize_at > rt.active_cmd.started_at
                                        && rt.last_resize_at.elapsed() < Duration::from_millis(500)
                                    {
                                        sigs.min_repositioned_abs_row = None;
                                        sigs.hidden_cursor_home_draw = false;
                                    }

                                    let is_pending_tui = rt.active_cmd.phase == ActiveCmdPhase::PendingStart
                                        && !rt.active_cmd.has_pre_clear
                                        && has_unambiguous_primary_tui_signal(
                                            &sigs,
                                            &rt.active_cmd.raw_command,
                                        );
                                    if is_pending_tui {
                                        rt.active_cmd.phase = ActiveCmdPhase::Running;
                                        rt.active_cmd.output_start_abs_row =
                                            rt.active_cmd.sent_abs_row + 1;
                                    }

                                    if rt.active_cmd.phase == ActiveCmdPhase::Running {
                                        if sigs.app_cursor_keys {
                                            rt.active_cmd.saw_app_cursor_keys = true;
                                        }
                                        if sigs.bracketed_paste {
                                            rt.active_cmd.saw_bracketed_paste = true;
                                        }
                                        let active_nonce = rt
                                            .shell_stack
                                            .last()
                                            .map(|f| f.nonce.as_str())
                                            .unwrap_or("");
                                        let after_c = slice_after_c_marker(&text, active_nonce);
                                        let cleaned_seg =
                                            strip_native_canvas_protocol_noise(after_c, false);
                                        if !cleaned_seg.is_empty() {
                                            rt.active_cmd.last_output_at = Instant::now();
                                            rt.active_cmd.waiting_for_input = false;
                                            rt.cmd_raw_since_start.push_str(&cleaned_seg);
                                            if rt.cmd_raw_since_start.len() > 49_152 {
                                                rt.cmd_raw_since_start = truncate_tail_ansi_safe(
                                                    &rt.cmd_raw_since_start,
                                                    36_000,
                                                );
                                            }
                                        }
                                        // \"Soft\" capability flags (`?1004h` focus reporting / Kitty keyboard) are also set by
                                        // line-oriented REPLs. Promote only if real 2D drawing accompanies them, or follows
                                        // within a short confirmation window; otherwise the idle-prompt REPL detector decides.
                                        let two_d_activity = sigs.min_repositioned_abs_row.is_some()
                                            || sigs.hidden_cursor_home_draw
                                            || sigs.hidden_cursor_clear_screen
                                            || sigs.sync_output
                                            || sigs.mouse_tracking;
                                        let soft_only = !is_pending_tui
                                            && (sigs.focus_reporting || sigs.kitty_keyboard)
                                            && !two_d_activity;
                                        if soft_only && rt.active_cmd.soft_tui_since.is_none() {
                                            rt.active_cmd.soft_tui_since = Some(Instant::now());
                                        }
                                        let soft_window_hit = two_d_activity
                                            && rt
                                                .active_cmd
                                                .soft_tui_since
                                                .map_or(false, |t| t.elapsed() < Duration::from_millis(300));
                                        let strong_now = is_pending_tui
                                            || (!soft_only
                                                && should_promote_primary_tui(
                                                    &sigs,
                                                    &rt.active_cmd.raw_command,
                                                    rt.active_cmd.output_start_abs_row,
                                                ));
                                        // Inside an active Smart REPL session only Alt-Screen excursions switch views
                                        let repl_allows = rt.repl.is_none();
                                        if repl_allows && (strong_now || soft_window_hit) {
                                            rt.in_native_canvas = true;
                                            rt.canvas_epoch = next_canvas_epoch();
                                            rt.active_cmd.used_interactive_canvas = true;
                                            rt.active_cmd.promoted_primary_tui = true;
                                            let drew_fullscreen_frame = sigs.hidden_cursor_clear_screen
                                                || sigs.hidden_cursor_home_draw
                                                || slice_from_fullscreen_redraw(&rt.cmd_raw_since_start).is_some();
                                            let is_fullscreen_tui = drew_fullscreen_frame
                                                || is_known_fullscreen_primary_tui_cmd(&rt.active_cmd.raw_command);
                                            rt.active_cmd.promoted_fullscreen_tui = is_fullscreen_tui;
                                            rt.active_cmd.fullscreen_tui_drew_frame = drew_fullscreen_frame;
                                            if let Some(max_nb) = rt.vt.max_nonblank_abs_row() {
                                                rt.active_cmd.tui_suppress_until_abs_row = rt
                                                    .active_cmd
                                                    .tui_suppress_until_abs_row
                                                    .max(max_nb + 1);
                                            }
                                            let (start_r, start_c) = if is_pending_tui || is_fullscreen_tui {
                                                (1, 1)
                                            } else {
                                                (
                                                    rt.active_cmd.cmd_start_vp_row + 1,
                                                    rt.active_cmd.cmd_start_vp_col + 1,
                                                )
                                            };
                                            if is_fullscreen_tui && drew_fullscreen_frame {
                                                rt.alt_screen_buf = rt.vt.render_viewport_ansi();
                                            } else {
                                                let seed_body = if is_fullscreen_tui {
                                                    slice_from_fullscreen_redraw(&rt.cmd_raw_since_start)
                                                        .unwrap_or(&rt.cmd_raw_since_start)
                                                } else {
                                                    &rt.cmd_raw_since_start
                                                };
                                                rt.alt_screen_buf = format!(
                                                    "\x1b[2J\x1b[{};{}H{}",
                                                    start_r, start_c, seed_body
                                                );
                                            }
                                            rt.alt_screen_seq = 1;
                                            let seed = rt.alt_screen_buf.clone();
                                            emit_alt_transitions.push((
                                                true,
                                                "native",
                                                false,
                                                is_fullscreen_tui,
                                                rt.canvas_epoch,
                                                Some(seed),
                                            ));
                                            state_event = Some(rt.state_snapshot(&sid_reader));
                                        }
                                    }
                                }

                                // Stream live output updates while command is running (throttled ~25ms; suppressed for internal queries & NativeCanvas)
                                if rt.active_cmd.phase == ActiveCmdPhase::Running
                                    && !rt.active_cmd.silent_internal
                                    && !rt.in_native_canvas
                                    && rt.repl.is_none()
                                    && last_stream_emit.elapsed() >= Duration::from_millis(25)
                                {
                                    let nonces = rt.all_nonces();
                                    let live_lines = rt
                                        .vt
                                        .extract_logical_lines_since(rt.active_cmd.output_start_abs_row);
                                    let (live_out, active_line) =
                                        build_clean_output(&live_lines, &nonces, false);
                                    let bounded = truncate_tail_utf8(&live_out, STREAM_SNAPSHOT_MAX_BYTES);
                                    let is_pwd = line_looks_like_password_prompt(&active_line);
                                    stream_update = Some(UnifiedStreamUpdate {
                                        session_id: sid_reader.clone(),
                                        execution_id: rt.active_cmd.exec_id.clone(),
                                        output: bounded,
                                        active_line,
                                        is_password_hint: is_pwd,
                                        waiting_for_input: rt.active_cmd.waiting_for_input,
                                    });
                                    last_stream_emit = Instant::now();
                                }

                                // Auto-enable Smart Blocks after an interactive SSH login menu (e.g. TIPTOP `.profile`
                                // environment selector) when the user previously chose Block Stream for this host and
                                // a clean post-menu shell prompt settles without further output or keystrokes.
                                if rt.root_hook_pending
                                    && rt.auto_hook_after_menu
                                    && rt.login_menu_submitted
                                    && rt.in_native_canvas
                                    && !rt.hook_inject_in_progress
                                    && rt.pending_nest_nonce.is_none()
                                {
                                    rt.auto_hook_gen = rt.auto_hook_gen.wrapping_add(1);
                                    let cur_prompt = rt.vt.current_cursor_line_plain();
                                    if looks_like_post_menu_shell_prompt(&cur_prompt) {
                                        schedule_auto_hook_gen = Some(rt.auto_hook_gen);
                                    }
                                }

                                // Capture unsolicited background/detached PTY output arriving while the Block Stream
                                // shell is `Idle` (e.g. TIPTOP `menu` / Genero `fglrun` GUI timeout errors, `&` job
                                // completion notices, `wall` broadcasts), grouping multi-packet bursts into one block.
                                if rt.ready_info.is_some()
                                    && !rt.root_hook_pending
                                    && rt.active_cmd.phase == ActiveCmdPhase::Idle
                                    && !rt.in_native_canvas
                                    && !rt.vt.in_alt_screen
                                    && rt.repl.is_none()
                                    && rt.pending_nest_nonce.is_none()
                                    && rt.last_resize_at.elapsed() >= Duration::from_millis(500)
                                {
                                    if rt.idle_async_burst_id.is_some()
                                        && rt.idle_async_last_at.elapsed() >= Duration::from_secs(2)
                                    {
                                        rt.idle_async_start_abs_row = rt.idle_async_committed_end_row;
                                        rt.idle_async_burst_id = None;
                                        rt.idle_async_last_emitted.clear();
                                    }
                                    let nonces = rt.all_nonces();
                                    let idle_lines = rt
                                        .vt
                                        .extract_logical_lines_since(rt.idle_async_start_abs_row);
                                    let (clean_idle, _) = build_clean_output(&idle_lines, &nonces, true);
                                    if is_meaningful_idle_async_output(&clean_idle)
                                        && clean_idle != rt.idle_async_last_emitted
                                    {
                                        let burst_id = match rt.idle_async_burst_id.clone() {
                                            Some(id) => id,
                                            None => {
                                                rt.idle_async_seq = rt.idle_async_seq.wrapping_add(1);
                                                let id = format!("async-{}-{}", sid_reader, rt.idle_async_seq);
                                                rt.idle_async_burst_id = Some(id.clone());
                                                id
                                            }
                                        };
                                        rt.idle_async_last_emitted = clean_idle.clone();
                                        rt.idle_async_last_at = Instant::now();
                                        if let Some(last_line) = idle_lines.last() {
                                            rt.idle_async_committed_end_row =
                                                (last_line.end_abs_row + 1).max(rt.idle_async_start_abs_row);
                                        }
                                        async_output_event = Some(UnifiedAsyncOutputEvent {
                                            session_id: sid_reader.clone(),
                                            block_id: burst_id,
                                            output: truncate_tail_utf8(&clean_idle, STREAM_SNAPSHOT_MAX_BYTES),
                                            is_archive: false,
                                        });
                                    }
                                }

                                // Wake handshake waiters when new pre-ready data arrives
                                if rt.ready_info.is_none() {
                                    sess_reader.notify.notify_all();
                                }
                            }
                        }

                        // Flush any deferred OS PTY resize outside the runtime lock
                        if flush_pending_resize {
                            sess_reader.apply_pending_pty_resize();
                        }

                        // Emit Tauri events outside the runtime lock to guarantee zero lock contention
                        if let Some(reply) = dsr_reply {
                            let _ = sess_reader.write_raw(reply.as_bytes());
                        }
                        if let Some(expected_gen) = schedule_auto_hook_gen {
                            let sess_auto = Arc::clone(&sess_reader);
                            std::thread::spawn(move || {
                                std::thread::sleep(Duration::from_millis(380));
                                let should_inject = {
                                    let rt = sess_auto.runtime.lock().unwrap_or_else(|e| e.into_inner());
                                    rt.alive
                                        && rt.root_hook_pending
                                        && rt.auto_hook_after_menu
                                        && rt.login_menu_submitted
                                        && rt.in_native_canvas
                                        && !rt.hook_inject_in_progress
                                        && rt.pending_nest_nonce.is_none()
                                        && rt.auto_hook_gen == expected_gen
                                        && looks_like_post_menu_shell_prompt(&rt.vt.current_cursor_line_plain())
                                };
                                if should_inject {
                                    let _ = UnifiedPtyManager::inject_hook_into_session(&sess_auto, false);
                                }
                            });
                        }
                        let canvas_transitions: Vec<UnifiedAltScreenEvent> = emit_alt_transitions
                            .into_iter()
                            .map(
                                |(
                                    active,
                                    mode,
                                    allow_hook_inject,
                                    is_fullscreen_tui,
                                    canvas_epoch,
                                    initial_data,
                                )| UnifiedAltScreenEvent {
                                    session_id: sid_reader.clone(),
                                    active,
                                    mode: mode.to_string(),
                                    allow_hook_inject,
                                    is_fullscreen_tui,
                                    canvas_epoch,
                                    initial_data,
                                },
                            )
                            .collect();
                        emit_unified_state_frame(
                            &app_reader,
                            &sid_reader,
                            state_event,
                            canvas_transitions,
                            repl_exit_event,
                        );
                        if let Some(alt_chunk) = forward_alt_chunk {
                            let _ = app_reader.emit(&alt_data_event, alt_chunk);
                        }
                        if let Some(update) = stream_update {
                            let _ = app_reader.emit("unified-pty-stream", update);
                        }
                        if let Some(async_ev) = async_output_event {
                            let _ = app_reader.emit("unified-pty-async-output", async_ev);
                        }
                    }
                    Err(_) => break,
                }
            }

            // PTY EOF / process exited: resolve any in-flight command cleanly and notify UI (idempotent with child watcher)
            finalize_unified_pty_exit(&sess_reader, &sessions_map, &app_reader, &sid_reader);
        });

        Ok(session)
    }

    /// Executes a command synchronously on the session's persistent unified real PTY,
    /// using deterministic launch-time Hook rewriting for nested POSIX shells (`su`, `sudo -i/-s/su`,
    /// `ssh host`, `docker/podman/kubectl exec -it`, bare `bash/zsh`) and same-PTY `NativeCanvas`
    /// for unhookable character-level interactive tools (`telnet`, `mysql`, `psql`, `python`, etc.).
    pub fn run_command(
        &self,
        app: AppHandle,
        session_id: &str,
        execution_id: &str,
        command: &str,
        cols: Option<u16>,
        rows: Option<u16>,
    ) -> Result<UnifiedCommandResult, String> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| format!("Unified PTY session {} is not open", session_id))?
        };

        // Serialize concurrent command runs on the same PTY
        let _exec_guard = sess.cmd_exec_lock.lock().unwrap_or_else(|e| e.into_inner());

        if let (Some(c), Some(r)) = (cols, rows) {
            let _ = self.resize(session_id, c, r);
        }

        if !sess.is_ssh && execution_id.starts_with("output-") {
            remote::append_local_system_history(command);
        }

        let (shell_kind, cur_cols, cur_rows, depth_before) = {
            let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !rt.alive {
                return Err("Unified PTY session is no longer alive".to_string());
            }
            (
                rt.shell_kind,
                rt.vt.cols as u16,
                rt.vt.rows as u16,
                rt.shell_stack.len(),
            )
        };

        let candidate_nonce = format!("{:x}", uuid::Uuid::new_v4().as_u128() & 0xFFFF_FFFF);
        let plan = classify_and_rewrite_command(command, shell_kind, &candidate_nonce, cur_cols, cur_rows);

        match plan {
            LauncherPlan::HookedNested {
                rewritten,
                inner_nonce,
                allow_raw_fallback,
            } => {
                let effective_rewritten = inject_container_utf8_locale(&rewritten).unwrap_or(rewritten);
                let first_res = self.run_single_attempt(
                    &app,
                    &sess,
                    session_id,
                    execution_id,
                    command,
                    &effective_rewritten,
                    shell_kind,
                    Some(inner_nonce),
                    false,
                    false,
                    false,
                )?;

                // Deterministic fallback: if remote switch/bastion or strict sudoers rejected the
                // launch-time exec payload (no new frame pushed and recognizable rejection text),
                // automatically re-run the verbatim original command in same-PTY NativeCanvas!
                let depth_after = {
                    let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                    rt.shell_stack.len()
                };
                if allow_raw_fallback
                    && depth_after == depth_before
                    && first_res.exit_code != 0
                    && first_res.exit_code != 130
                    && looks_like_launcher_exec_rejection(&first_res.stdout)
                {
                    let fallback_exec = inject_container_utf8_locale(command);
                    return self.run_single_attempt(
                        &app,
                        &sess,
                        session_id,
                        execution_id,
                        command,
                        fallback_exec.as_deref().unwrap_or(command),
                        shell_kind,
                        None,
                        true,
                        true,
                        false,
                    );
                }
                Ok(first_res)
            }
            LauncherPlan::Normal => {
                let utf8_exec = inject_container_utf8_locale(command);
                self.run_single_attempt(
                    &app,
                    &sess,
                    session_id,
                    execution_id,
                    command,
                    utf8_exec.as_deref().unwrap_or(command),
                    shell_kind,
                    None,
                    false,
                    false,
                    false,
                )
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn run_single_attempt(
        &self,
        app: &AppHandle,
        sess: &Arc<UnifiedPtySession>,
        session_id: &str,
        execution_id: &str,
        display_command: &str,
        exec_command: &str,
        shell_kind: ShellKind,
        pending_nest_nonce: Option<String>,
        open_native_canvas: bool,
        allow_hook_inject: bool,
        silent_internal: bool,
    ) -> Result<UnifiedCommandResult, String> {
        // When launching a NativeCanvas CLI (`telnet`, `mysql`, `redis-cli`, `python`, `node`, etc.),
        // wipe the underlying ConPTY/PTY primary screen buffer cleanly right before starting the
        // process so subsequent Windows `ResizePseudoConsole` repaints never leak historical
        // commands into `xterm.js`. On PowerShell, `[Console]::Clear()` MUST run BEFORE `__ait_c`
        // (via `pre_clear = true` in `build_wire_command`) so ConPTY never coalesces away the `C` marker.
        let consume_ps_clear = if !silent_internal && shell_kind == ShellKind::PowerShell {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let v = rt.needs_ps_pre_clear;
            rt.needs_ps_pre_clear = false;
            v
        } else {
            false
        };
        let ps_pre_clear = (open_native_canvas || consume_ps_clear)
            && !silent_internal
            && shell_kind == ShellKind::PowerShell;
        let effective_exec = if open_native_canvas
            && !silent_internal
            && shell_kind != ShellKind::PowerShell
            && !shell_kind.is_native_osc133()
        {
            format!("printf '\\033[2J\\033[3J\\033[H'; {}", exec_command)
        } else {
            exec_command.to_string()
        };
        let is_rewritten = display_command != effective_exec.as_str();
        let require_connected_signal = open_native_canvas
            && display_command
                .split_whitespace()
                .next()
                .map(|t| t.eq_ignore_ascii_case("telnet"))
                .unwrap_or(false);

        let state_to_emit = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !rt.alive {
                return Err("Unified PTY session is no longer alive".to_string());
            }
            let cur_abs = rt.vt.abs_cursor_row();
            let cur_vp_row = rt.vt.cursor_row;
            let cur_vp_col = rt.vt.cursor_col;
            let pending_nest_nonce_is_some = pending_nest_nonce.is_some();
            rt.pending_nest_nonce = pending_nest_nonce;
            rt.nested_osc133_saw_prompt_start = false;
            if !silent_internal {
                rt.repl = None;
                rt.idle_async_burst_id = None;
                rt.idle_async_last_emitted.clear();
            }
            rt.cmd_raw_since_start.clear();
            if open_native_canvas {
                // Defer opening NativeCanvas until the CLI proves it launched/connected cleanly
                // (prevents flashing full-screen on `command not found` or instant `Connection refused`).
                rt.vt.in_alt_screen = false;
                rt.in_native_canvas = false;
                rt.alt_screen_buf.clear();
                rt.alt_screen_seq = 0;
                rt.pending_native_canvas = Some(PendingNativeCanvas {
                    allow_hook_inject,
                    require_connected_signal,
                    started_at: Instant::now(),
                });
            } else {
                rt.pending_native_canvas = None;
            }
            rt.active_cmd = ActiveCommandState {
                phase: ActiveCmdPhase::PendingStart,
                exec_id: execution_id.to_string(),
                raw_command: display_command.to_string(),
                sent_abs_row: cur_abs,
                output_start_abs_row: cur_abs + 1,
                cancel_requested: false,
                cancel_attempts: 0,
                first_cancel_at: None,
                used_interactive_canvas: false,
                entered_alt_screen: false,
                promoted_primary_tui: false,
                promoted_fullscreen_tui: false,
                fullscreen_tui_drew_frame: false,
                promoted_repl: false,
                saw_app_cursor_keys: false,
                saw_bracketed_paste: false,
                cmd_start_vp_row: cur_vp_row,
                cmd_start_vp_col: cur_vp_col,
                tui_suppress_until_abs_row: 0,
                has_pre_clear: ps_pre_clear || (open_native_canvas && !silent_internal),
                silent_internal,
                last_output_at: Instant::now(),
                waiting_for_input: false,
                user_left_native_canvas: false,
                deferred_hook: if silent_internal || pending_nest_nonce_is_some {
                    DeferredHook::None
                } else {
                    classify_deferred_hook(display_command)
                },
                runtime_hook_attempted: false,
                hook_injected_at_abs: None,
                hook_injected_at: None,
                hook_failed: false,
                soft_tui_since: None,
                started_at: Instant::now(),
                completed: None,
            };
            if silent_internal {
                None
            } else {
                Some(rt.state_snapshot(session_id))
            }
        };

        if let Some(st) = state_to_emit {
            emit_unified_state_frame(&app, session_id, Some(st), Vec::new(), None);
        }

        // Heal Windows ConPTY console input mode (clear leftover ENABLE_VIRTUAL_TERMINAL_INPUT and
        // flush stray unread `^C` / `^[[67;..._` records) right before sending the next command.
        #[cfg(windows)]
        if !sess.is_ssh && shell_kind == ShellKind::PowerShell {
            let reset_plan = {
                let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                if rt.needs_win_console_reset {
                    let flush = rt.needs_win_input_flush;
                    rt.needs_win_console_reset = false;
                    rt.needs_win_input_flush = false;
                    Some(flush)
                } else {
                    None
                }
            };
            if let (Some(flush), Some(root_pid)) = (reset_plan, sess.root_pid) {
                win_console::invoke_reset_console(root_pid, flush);
            }
        }

        let wire = {
            let bracketed = {
                let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                rt.vt.mode_bracketed_paste
            };
            if shell_kind.is_native_osc133() && bracketed && effective_exec.contains('\n') {
                let normalized = effective_exec.replace("\r\n", "\n").replace('\r', "\n");
                let trimmed = normalized.trim_end_matches('\n');
                format!("\x1b[200~{}\x1b[201~\r", trimmed)
            } else {
                build_wire_command(
                    shell_kind,
                    &effective_exec,
                    if is_rewritten { Some(display_command) } else { None },
                    silent_internal,
                    ps_pre_clear,
                )
            }
        };
        if let Err(e) = sess.write_raw(wire.as_bytes()) {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.active_cmd.phase = ActiveCmdPhase::Idle;
            rt.pending_nest_nonce = None;
            rt.pending_native_canvas = None;
            rt.in_conpty_repaint_burst = false;
            rt.in_native_canvas = false;
            return Err(e);
        }

        let mut last_flush = Instant::now();
        let mut last_emitted_out = String::new();
        let mut last_emitted_waiting = false;
        let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(res) = rt.active_cmd.completed.take() {
                return Ok(res);
            }
            if !rt.alive {
                return Err("Unified PTY session closed unexpectedly".to_string());
            }

            // Promote deferred NativeCanvas fallbacks (e.g. bastion SSH raw fallback) once running past 140ms
            if rt.active_cmd.phase == ActiveCmdPhase::Running && !rt.in_native_canvas {
                if let Some(pending) = rt.pending_native_canvas.clone() {
                    if !pending.require_connected_signal
                        && pending.started_at.elapsed() >= Duration::from_millis(140)
                    {
                        let plain_buf = strip_ansi_simple(&rt.alt_screen_buf);
                        if should_abort_pending_native_canvas(&plain_buf) {
                            rt.pending_native_canvas = None;
                            rt.alt_screen_buf.clear();
                            rt.alt_screen_seq = 0;
                        } else {
                            rt.pending_native_canvas = None;
                            rt.in_native_canvas = true;
                            rt.canvas_epoch = next_canvas_epoch();
                            rt.active_cmd.used_interactive_canvas = true;
                            rt.active_cmd.promoted_repl = true;
                            rt.alt_screen_seq = if rt.alt_screen_buf.is_empty() { 0 } else { 1 };
                            let seed = if rt.alt_screen_buf.is_empty() {
                                None
                            } else {
                                Some(rt.alt_screen_buf.clone())
                            };
                            let epoch = rt.canvas_epoch;
                            let st = rt.state_snapshot(session_id);
                            drop(rt);
                            emit_unified_state_frame(
                                &app,
                                session_id,
                                Some(st),
                                vec![UnifiedAltScreenEvent {
                                    session_id: session_id.to_string(),
                                    active: true,
                                    mode: "native".to_string(),
                                    allow_hook_inject: pending.allow_hook_inject,
                                    is_fullscreen_tui: false,
                                    canvas_epoch: epoch,
                                    initial_data: seed,
                                }],
                                None,
                            );
                            rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                            continue;
                        }
                    }
                }
            }

            // Runtime zero-whitelist idle-cursor detection + throttled stream flush:
            // When PTY output pauses silently (>= 350ms) with the cursor sitting on an incomplete line,
            // distinguish multi-turn REPL prompts (`SQL> `, `mysql> `, `>>> `, `postgres=# `, `(gdb) `,
            // custom `mycli> `) from single-turn inline prompts (`Password:`, `[y/N]`, `Enter name:`).
            if rt.active_cmd.phase == ActiveCmdPhase::Running
                && !rt.vt.in_alt_screen
                && !rt.in_native_canvas
                && !rt.active_cmd.silent_internal
                && rt.repl.is_none()
                && last_flush.elapsed() >= Duration::from_millis(80)
            {
                let idle_ms = rt.active_cmd.last_output_at.elapsed().as_millis();
                // While high-throughput output is actively arriving (`idle_ms < 200`), the reader
                // thread already emits throttled `unified-pty-stream` snapshots every 25ms. Skip
                // redundant full-grid extraction here unless waiting-state or hook-timeout checks apply.
                if idle_ms < 200
                    && rt.active_cmd.hook_injected_at.is_none()
                    && rt.active_cmd.waiting_for_input == last_emitted_waiting
                {
                    last_flush = Instant::now();
                } else {
                let nonces = rt.all_nonces();
                let live_lines = rt
                    .vt
                    .extract_logical_lines_since(rt.active_cmd.output_start_abs_row);
                let (live_out, active_line) = build_clean_output(&live_lines, &nonces, false);

                // Runtime Hook READY timeout (no base64 / exotic shell): fall back to prompt segmentation
                if let Some(at) = rt.active_cmd.hook_injected_at {
                    if rt.pending_nest_nonce.is_some() && at.elapsed() >= Duration::from_millis(3500) {
                        rt.pending_nest_nonce = None;
                        rt.active_cmd.hook_injected_at = None;
                        rt.active_cmd.hook_failed = true;
                        let stuck_ps2 = rt.vt.current_cursor_line_plain().trim() == ">";
                        if stuck_ps2 {
                            drop(rt);
                            let _ = sess.write_raw(b"\x03");
                            last_flush = Instant::now();
                            rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                            continue;
                        }
                    }
                }

                if rt.pending_nest_nonce.is_none()
                    && !rt.active_cmd.entered_alt_screen
                    && !rt.active_cmd.promoted_primary_tui
                    && idle_ms >= 350
                {
                    let cur_line = rt.vt.current_cursor_line_plain();

                    // 1. Runtime shell Hook for launchers that cannot be rewritten (`docker run -it img`,
                    //    `vagrant ssh`, ...). Never writes into a process that is not verified to be a shell.
                    if !rt.active_cmd.runtime_hook_attempted
                        && !rt.active_cmd.hook_failed
                        && idle_ms >= 500
                        && looks_like_strict_posix_prompt(&cur_line)
                    {
                        let plan = rt.active_cmd.deferred_hook.clone();
                        let at_root = rt.shell_stack.len() == 1;
                        match plan {
                            DeferredHook::Deterministic => {
                                rt.active_cmd.runtime_hook_attempted = true;
                                drop(rt);
                                Self::inject_runtime_hook(sess, None);
                                last_flush = Instant::now();
                                rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                                continue;
                            }
                            DeferredHook::Inspect { engine, target, is_image } if at_root => {
                                rt.active_cmd.runtime_hook_attempted = true;
                                let exec_id_snapshot = rt.active_cmd.exec_id.clone();
                                drop(rt);
                                Self::spawn_inspect_then_hook(
                                    Arc::clone(sess),
                                    exec_id_snapshot,
                                    engine,
                                    target,
                                    is_image,
                                );
                                last_flush = Instant::now();
                                rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                                continue;
                            }
                            DeferredHook::Inspect { .. } | DeferredHook::Offer => {
                                rt.active_cmd.runtime_hook_attempted = true;
                                let ev = UnifiedShellOfferEvent {
                                    session_id: session_id.to_string(),
                                    prompt: cur_line.trim_end().to_string(),
                                };
                                drop(rt);
                                let _ = app.emit("unified-pty-shell-offer", ev);
                                last_flush = Instant::now();
                                rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                                continue;
                            }
                            DeferredHook::None => {}
                        }
                    }

                    // 2. Smart REPL entry (line-oriented REPL prompt, or unhookable shell fallback)
                    let kind = classify_idle_cursor_line(&cur_line, &live_out);
                    let shell_fallback = rt.active_cmd.hook_failed && looks_like_strict_posix_prompt(&cur_line);
                    if (kind == IdleCursorKind::ReplPrompt || shell_fallback)
                        && !rt.active_cmd.user_left_native_canvas
                    {
                        let (repl_ev, alt_ev, st) = self.enter_repl_session(&mut rt, session_id, shell_fallback);
                        drop(rt);
                        // Emit REPL entry, optional canvas transition, and state snapshot in one atomic frame.
                        emit_unified_state_frame(
                            &app,
                            session_id,
                            Some(st),
                            alt_ev.into_iter().collect(),
                            Some(repl_ev),
                        );
                        last_flush = Instant::now();
                        rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                        continue;
                    }
                    match kind {
                        IdleCursorKind::ReplPrompt | IdleCursorKind::InlineInputPrompt => {
                            rt.active_cmd.waiting_for_input = true;
                        }
                        IdleCursorKind::Streaming => {
                            rt.active_cmd.waiting_for_input = false;
                        }
                    }
                } else if rt.pending_nest_nonce.is_some() && idle_ms >= 250 {
                    if line_looks_like_password_prompt(&active_line) {
                        rt.active_cmd.waiting_for_input = true;
                    } else if !rt.active_cmd.runtime_hook_attempted
                        && rt.active_cmd.hook_injected_at.is_none()
                        && idle_ms >= 900
                        && looks_like_strict_posix_prompt(&rt.vt.current_cursor_line_plain())
                    {
                        // Launch-time nested loader fell back to a plain shell (e.g. read-only `/tmp`):
                        // the launcher is a known shell launcher, so rescue it with the eval-only bootstrap.
                        rt.active_cmd.runtime_hook_attempted = true;
                        let existing = rt.pending_nest_nonce.clone();
                        drop(rt);
                        Self::inject_runtime_hook(sess, existing);
                        last_flush = Instant::now();
                        rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                        continue;
                    }
                }

                let waiting_now = rt.active_cmd.waiting_for_input;
                if live_out != last_emitted_out || waiting_now != last_emitted_waiting {
                    last_emitted_out = live_out.clone();
                    last_emitted_waiting = waiting_now;
                    let bounded = truncate_tail_utf8(&live_out, STREAM_SNAPSHOT_MAX_BYTES);
                    let is_pwd = line_looks_like_password_prompt(&active_line);
                    let upd = UnifiedStreamUpdate {
                        session_id: session_id.to_string(),
                        execution_id: execution_id.to_string(),
                        output: bounded,
                        active_line,
                        is_password_hint: is_pwd,
                        waiting_for_input: waiting_now,
                    };
                    drop(rt);
                    let _ = app.emit("unified-pty-stream", upd);
                    last_flush = Instant::now();
                    rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                    continue;
                }
                last_flush = Instant::now();
                }
            }

            let (guard, _) = sess
                .notify
                .wait_timeout(rt, Duration::from_millis(80))
                .unwrap_or_else(|e| e.into_inner());
            rt = guard;
        }
    }

    /// Manually switches an active Smart REPL or running interactive command into same-PTY
    /// `NativeCanvas` mode (escape hatch for interactive REPLs or custom CLIs without restarting).
    pub fn enter_native_canvas(&self, app: AppHandle, session_id: &str) -> Result<(), String> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| format!("Unified PTY session {} not found", session_id))?
        };
        let (initial_data, state_ev, repl_ev, allow_hook_inject, is_fullscreen_tui, canvas_epoch) = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !rt.alive {
                return Err("Unified PTY session is no longer alive".to_string());
            }
            if rt.in_native_canvas {
                return Ok(());
            }
            if rt.repl.is_none() && rt.active_cmd.phase != ActiveCmdPhase::Running {
                return Ok(());
            }
            rt.vt.in_alt_screen = false;
            rt.pending_native_canvas = None;
            rt.drop_repl_resize_until = None;
            rt.in_conpty_repaint_burst = false;
            rt.in_native_canvas = true;
            rt.alt_screen_buf.clear();
            rt.alt_screen_seq = 0;
            let cur_abs = rt.vt.abs_cursor_row();
            let repl_active = if let Some(repl) = rt.repl.as_mut() {
                repl.mode = ReplViewMode::Canvas;
                repl.canvas_entered_abs = Some(cur_abs);
                true
            } else {
                false
            };
            if rt.active_cmd.phase == ActiveCmdPhase::Running {
                rt.active_cmd.used_interactive_canvas = true;
                if !rt.active_cmd.promoted_primary_tui {
                    rt.active_cmd.promoted_repl = true;
                }
                rt.active_cmd.waiting_for_input = false;
                rt.active_cmd.user_left_native_canvas = false;
                // Smart REPL (`Blocks -> Canvas`): seed strictly the active live prompt row (`cur_abs`)
                // because the banner, all Blocks statements, and prior canvas archives are already
                // rendered once inside `initialHistory`. Non-REPL running commands seed from command start.
                let seed_str = if repl_active {
                    build_native_canvas_seed_from(&rt, cur_abs)
                } else {
                    build_native_canvas_seed(&rt)
                };
                if !seed_str.is_empty() {
                    rt.alt_screen_buf = seed_str;
                    rt.alt_screen_seq = 1;
                }
            }
            let seed = if rt.alt_screen_buf.is_empty() {
                None
            } else {
                Some(rt.alt_screen_buf.clone())
            };
            let repl_ev = if repl_active {
                Self::repl_event_snapshot(&rt, session_id, None)
            } else {
                None
            };
            let allow_hook = !repl_active;
            rt.canvas_epoch = next_canvas_epoch();
            let epoch = rt.canvas_epoch;
            let is_fs = rt.active_cmd.promoted_fullscreen_tui;
            (seed, rt.state_snapshot(session_id), repl_ev, allow_hook, is_fs, epoch)
        };
        sess.apply_pending_pty_resize();
        emit_unified_state_frame(
            &app,
            session_id,
            Some(state_ev),
            vec![UnifiedAltScreenEvent {
                session_id: session_id.to_string(),
                active: true,
                mode: "native".to_string(),
                allow_hook_inject,
                is_fullscreen_tui,
                canvas_epoch,
                initial_data,
            }],
            repl_ev,
        );
        Ok(())
    }

    /// Manually folds `NativeCanvas` or Alt-Screen back to the block stream without killing the
    /// running command, immediately resuming live `unified-pty-stream` or Smart REPL block mode.
    pub fn leave_native_canvas(&self, app: AppHandle, session_id: &str) -> Result<(), String> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            match guard.get(session_id).cloned() {
                Some(s) => s,
                None => return Ok(()),
            }
        };
        let (state_ev, stream_ev, repl_ev, leave_epoch) = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !rt.in_native_canvas && !rt.vt.in_alt_screen {
                return Ok(());
            }
            rt.pending_native_canvas = None;
            rt.drop_repl_resize_until = None;
            rt.in_conpty_repaint_burst = false;
            rt.in_native_canvas = false;
            rt.vt.in_alt_screen = false;
            rt.canvas_epoch = next_canvas_epoch();
            let leave_epoch = rt.canvas_epoch;
            rt.alt_screen_buf.clear();
            rt.alt_screen_seq = 0;

            // Smart REPL: Canvas -> Blocks. Archive what happened in the canvas as one raw block and
            // resume statement-level blocks from the current prompt.
            if rt.repl.is_some() {
                let nonces = rt.all_nonces();
                let cur_abs = rt.vt.abs_cursor_row();
                let cur_line = rt.vt.current_cursor_line_plain();
                let from = rt.repl.as_ref().and_then(|r| r.canvas_entered_abs);
                let archived = from.and_then(|start| {
                    let lines: Vec<LogicalLine> = rt
                        .vt
                        .extract_logical_lines_since(start)
                        .into_iter()
                        .filter(|l| l.end_abs_row < cur_abs)
                        .collect();
                    let (txt, _) = build_clean_output(&lines, &nonces, true);
                    if strip_ansi_simple(&txt).trim().is_empty() { None } else { Some(txt) }
                });
                if let Some(repl) = rt.repl.as_mut() {
                    repl.mode = ReplViewMode::Blocks;
                    repl.canvas_entered_abs = None;
                    repl.last_stmt_end_abs_row = cur_abs;
                    if classify_idle_cursor_line(&cur_line, "") == IdleCursorKind::ReplPrompt
                        || (repl.is_shell_fallback && looks_like_strict_posix_prompt(&cur_line))
                    {
                        repl.primary_prompt = cur_line.clone();
                    }
                }
                let ev = Self::repl_event_snapshot(&rt, session_id, archived);
                (rt.state_snapshot(session_id), None, ev, leave_epoch)
            } else {
                if rt.active_cmd.phase == ActiveCmdPhase::Running {
                    rt.active_cmd.user_left_native_canvas = true;
                }
                let stream = if rt.active_cmd.phase == ActiveCmdPhase::Running && !rt.active_cmd.silent_internal {
                    let nonces = rt.all_nonces();
                    let live_lines = rt.vt.extract_logical_lines_since(rt.active_cmd.output_start_abs_row);
                    let (live_out, active_line) = build_clean_output(&live_lines, &nonces, false);
                    let bounded = truncate_tail_utf8(&live_out, STREAM_SNAPSHOT_MAX_BYTES);
                    let is_pwd = line_looks_like_password_prompt(&active_line);
                    Some(UnifiedStreamUpdate {
                        session_id: session_id.to_string(),
                        execution_id: rt.active_cmd.exec_id.clone(),
                        output: bounded,
                        active_line,
                        is_password_hint: is_pwd,
                        waiting_for_input: rt.active_cmd.waiting_for_input,
                    })
                } else {
                    None
                };
                (rt.state_snapshot(session_id), stream, None, leave_epoch)
            }
        };
        sess.apply_pending_pty_resize();
        if let Some(upd) = stream_ev {
            let _ = app.emit("unified-pty-stream", upd);
        }
        emit_unified_state_frame(
            &app,
            session_id,
            Some(state_ev),
            vec![UnifiedAltScreenEvent {
                session_id: session_id.to_string(),
                active: false,
                mode: "native".to_string(),
                allow_hook_inject: false,
                is_fullscreen_tui: false,
                canvas_epoch: leave_epoch,
                initial_data: None,
            }],
            repl_ev,
        );
        Ok(())
    }

    /// Explicitly injects the in-memory POSIX block-stream hook into the active `NativeCanvas` shell
    /// when the user confirms they have navigated (e.g. past a bastion/ERP menu) into a POSIX shell.
    pub fn inject_hook_into_native(&self, session_id: &str) -> Result<(), String> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| format!("Unified PTY session {} not found", session_id))?
        };
        Self::inject_hook_into_session(&sess, true)
    }

    /// Internal chunked POSIX hook injector shared by manual button clicks (`send_ctrl_c = true`,
    /// clearing any uncommitted half-typed input, vi command mode, or open PS2 quote first) and
    /// post-login-menu automatic hook activation (`send_ctrl_c = false` on a verified clean prompt).
    fn inject_hook_into_session(sess: &Arc<UnifiedPtySession>, send_ctrl_c: bool) -> Result<(), String> {
        let (inner_nonce, cols, rows) = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !rt.alive {
                return Err("Unified PTY session is no longer alive".to_string());
            }
            if rt.hook_inject_in_progress {
                return Ok(());
            }
            // Refuse to inject shell bootstrap chunks while the remote session is still sitting
            // directly on an interactive login menu (e.g. `Please Select ... *)Exit [1]:`).
            // Inspect ONLY the active cursor row (or the last non-empty row at/above the cursor)
            // so stale menu lines left below `cursor_row` never cause false `LOGIN_MENU_ACTIVE` blocks.
            if rt.root_hook_pending {
                let cur_prompt_line = rt.vt.current_cursor_line_plain();
                if !looks_like_post_menu_shell_prompt(&cur_prompt_line) {
                    let screen_lines = rt.vt.screen_lines_plain();
                    let up_to = rt.vt.cursor_row.min(screen_lines.len().saturating_sub(1));
                    let active_line = if !cur_prompt_line.trim().is_empty() {
                        cur_prompt_line.as_str()
                    } else if screen_lines.is_empty() {
                        ""
                    } else {
                        screen_lines[..=up_to]
                            .iter()
                            .rev()
                            .find(|l| !l.trim().is_empty())
                            .map(|s| s.as_str())
                            .unwrap_or("")
                    };
                    let still_on_menu = if rt.login_menu_submitted {
                        looks_like_interactive_login_menu(&cur_prompt_line)
                    } else {
                        looks_like_interactive_login_menu(active_line)
                    };
                    if still_on_menu {
                        return Err("LOGIN_MENU_ACTIVE".to_string());
                    }
                } else {
                    rt.pre_hook_prompt_hint = cur_prompt_line.trim().to_string();
                }
            }
            let nonce = format!("{:x}", uuid::Uuid::new_v4().as_u128() & 0xFFFF_FFFF);
            rt.pending_nest_nonce = Some(nonce.clone());
            rt.hook_inject_in_progress = true;
            (nonce, rt.vt.cols as u16, rt.vt.rows as u16)
        };

        struct HookInjectGuard<'a>(&'a Arc<UnifiedPtySession>);
        impl<'a> Drop for HookInjectGuard<'a> {
            fn drop(&mut self) {
                let mut rt = self.0.runtime.lock().unwrap_or_else(|e| e.into_inner());
                rt.hook_inject_in_progress = false;
            }
        }
        let _guard = HookInjectGuard(sess);

        if send_ctrl_c {
            // Abort any uncommitted half-typed characters (e.g. `aaa`), `vi` command mode, or open
            // `PS2` quotes so chunk 0 (` unset _ahb; _ahb='...'`) always executes on a clean prompt.
            sess.write_raw(b"\x03")?;
            std::thread::sleep(Duration::from_millis(120));
        }

        let chunks = build_posix_bootstrap_chunks(&inner_nonce, cols, rows);
        for (idx, chunk) in chunks.iter().enumerate() {
            if idx > 0 {
                std::thread::sleep(Duration::from_millis(25));
            }
            sess.write_raw(chunk.as_bytes())?;
        }
        Ok(())
    }

    /// Silently fetches recent native shell history from the currently active (top-of-stack) host
    /// over the SAME PTY without creating UI blocks or disturbing running commands.
    pub fn read_host_history(&self, app: AppHandle, session_id: &str) -> Result<Vec<String>, String> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            match guard.get(session_id).cloned() {
                Some(s) => s,
                None => return Ok(Vec::new()),
            }
        };

        // Non-blocking try_lock: if user is already executing a command, skip quietly
        let Ok(_exec_guard) = sess.cmd_exec_lock.try_lock() else {
            return Ok(Vec::new());
        };

        let shell_kind = {
            let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !rt.alive
                || rt.active_cmd.phase != ActiveCmdPhase::Idle
                || rt.vt.in_alt_screen
                || rt.in_native_canvas
            {
                return Ok(Vec::new());
            }
            rt.shell_kind
        };

        let hist_cmd = match shell_kind {
            ShellKind::PowerShell => {
                "$p=(Get-PSReadLineOption -ErrorAction SilentlyContinue).HistorySavePath; if($p -and (Test-Path $p)){ Get-Content -Tail 120 -Encoding UTF8 $p }"
            }
            ShellKind::Zsh => {
                "tail -n 150 \"${HISTFILE:-$HOME/.zsh_history}\" 2>/dev/null | sed 's/^: [0-9]*:[0-9]*;//'"
            }
            ShellKind::Bash | ShellKind::Sh => {
                "tail -n 150 \"${HISTFILE:-$HOME/.bash_history}\" 2>/dev/null"
            }
            ShellKind::Fish => "history --max=150 2>/dev/null",
            ShellKind::Nushell => "history | last 150 | get command | str join (char nl)",
            ShellKind::OscNative => return Ok(Vec::new()),
        };

        let res = self.run_single_attempt(
            &app,
            &sess,
            session_id,
            "internal-history-sync",
            hist_cmd,
            hist_cmd,
            shell_kind,
            None,
            false,
            false,
            true,
        )?;

        let mut dedup: Vec<String> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for line in res.stdout.lines() {
            let clean = strip_ansi_simple(line).trim().to_string();
            if clean.is_empty()
                || clean.starts_with('#')
                || clean.contains("__AITM_")
                || clean.contains("base64 -d")
                || clean.contains("history -s ")
            {
                continue;
            }
            if seen.insert(clean.clone()) {
                dedup.push(clean);
            }
        }
        Ok(dedup)
    }
}


#[cfg(test)]
mod tests;

#[cfg(windows)]
pub fn win_helper_ctrl_c(target_pid: u32) -> i32 {
    win_console::helper_ctrl_c(target_pid)
}

#[cfg(windows)]
pub fn win_helper_reset_console(target_pid: u32, flush_input: bool) -> i32 {
    win_console::helper_reset_console(target_pid, flush_input)
}


