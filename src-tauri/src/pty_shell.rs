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

use portable_pty::{ChildKiller, MasterPty, PtySize};
use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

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
use types::{next_canvas_epoch, next_state_seq};
#[cfg(test)]
use types::normalize_osc7_cwd;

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
use conpty::{
    classify_conpty_resize_chunk, contains_csi_home_row, is_conpty_repl_resize_repaint,
    ConptyCursor,
};
#[cfg(test)]
use repl_split::{split_repl_statements, split_repl_statements_for};
use output_clean::{
    build_clean_output, collapse_excessive_blank_lines, is_aitm_protocol_or_bootstrap_line,
    strip_ansi_simple, truncate_tail_utf8,
};
#[cfg(test)]
use output_clean::{build_resized_viewport_seed, truncate_tail_ansi_safe};
use command_builder::{
    build_wire_command, inject_container_utf8_locale, should_abort_pending_native_canvas,
};
#[cfg(test)]
use command_builder::{
    should_promote_telnet_native_canvas, slice_from_fullscreen_redraw,
    strip_native_canvas_protocol_noise,
};
#[cfg(test)]
use win_console::collect_descendant_pids;

pub use vt::{LogicalLine, OscNativeSignal, OscSignalEvent, VtFeedResult, VtGrid, VtTuiSignals};
use vt::STREAM_SNAPSHOT_MAX_BYTES;
#[cfg(test)]
use vt::VT_MAX_SCROLLBACK;
pub use protocol::{
    classify_and_rewrite_command, classify_idle_cursor_line, command_may_reload_or_replace_shell,
    detect_explicit_osc133_shell_banner, is_osc133_shell_launcher, is_repl_continuation_prompt,
    line_looks_like_password_prompt, looks_like_interactive_login_menu,
    looks_like_loose_repl_prompt, looks_like_network_switch_banner,
    looks_like_non_posix_bootstrap_error, looks_like_post_menu_shell_prompt,
    looks_like_primary_pager_prompt, looks_like_strict_posix_prompt,
    is_meaningful_idle_async_output, parse_protocol_frame, prompt_matches_current_shell,
    repl_program_key, IdleCursorKind, LauncherPlan, ProtocolFrame,
};
use protocol::{classify_deferred_hook, looks_like_launcher_exec_rejection};
#[cfg(test)]
use protocol::{
    has_unambiguous_primary_tui_signal, inspect_output_is_interactive_shell,
    normalize_shell_prompt, should_promote_primary_tui, split_at_c_marker, split_at_osc133_c,
    split_shell_words_preserving_quotes,
};

// ---------------------------------------------------------------------------
// 4. Extracted Pure Submodule: Shell Bootstrap Scripts (`pty_shell/bootstrap.rs`)
// ---------------------------------------------------------------------------

mod bootstrap;
use bootstrap::{
    build_exec_bash_loader_cmd, build_exec_env_shell_loader_cmd, build_nested_posix_loader_cmd,
    build_nested_zsh_loader_cmd, build_nested_zsh_loader_cmd_opts, build_posix_bootstrap_chunks,
};

// ---------------------------------------------------------------------------
// 5. Persistent Session State Machine & Reader Loop
// ---------------------------------------------------------------------------

mod core_state;
mod repl_controller;
mod session_open;
mod reader_loop;
use core_state::{
    build_native_canvas_seed, build_native_canvas_seed_from, ActiveCmdPhase, ActiveCommandState,
    DeferredHook, PendingNativeCanvas, SessionRuntime, ShellFrame,
};

pub struct UnifiedPtySession {
    pub session_id: String,
    pub is_ssh: bool,
    pub(super) nonce: String,
    /// OS process ID of the root shell spawned in this PTY (used on Windows ConPTY for native Ctrl+C / child-tree recovery)
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(super) root_pid: Option<u32>,
    /// Wrapped in Option so dropping it on process exit calls Windows `ClosePseudoConsole` and unblocks reader EOF immediately
    pub(super) master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    pub(super) writer: Mutex<Box<dyn Write + Send>>,
    pub(super) killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    pub(super) cleanup_path: Mutex<Option<PathBuf>>,
    runtime: Mutex<SessionRuntime>,
    pub(super) notify: Condvar,
    /// Serializes `run_command` invocations on this session
    pub(super) cmd_exec_lock: Mutex<()>,
    /// Serializes Smart REPL statements from every origin (input bar, AI, Copilot, MCP, paste)
    pub(super) repl_exec_lock: Mutex<()>,
    /// App handle for emitting REPL statement / offer events from non-reader contexts
    pub(super) app: AppHandle,
    /// SSH session config (out-of-band `docker inspect` verification at depth 0)
    pub(super) ssh_cfg: Option<RemoteSessionConfig>,
    pub(super) closing: AtomicBool,
    pub(super) exited_notified: AtomicBool,
}

impl UnifiedPtySession {
    pub(super) fn write_raw(&self, data: &[u8]) -> Result<(), String> {
        let mut w = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        w.write_all(data)
            .and_then(|_| w.flush())
            .map_err(|e| format!("Failed to write to unified PTY: {}", e))
    }

    /// Flushes any OS PTY resize that was deferred while a primary-buffer line-oriented REPL
    /// (`promoted_repl`) was active. Always acquires locks in strict `runtime -> drop -> master -> runtime`
    /// order to guarantee zero lock inversion.
    pub(super) fn apply_pending_pty_resize(&self) {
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
    pub(super) sessions: Arc<Mutex<HashMap<String, Arc<UnifiedPtySession>>>>,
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
                #[cfg(windows)]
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
        let (is_local_win_fg, can_unix_sigquit_escalate, attempt_num, elapsed_since_first) = {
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
            let plain_fg = running
                && !rt.vt.in_alt_screen
                && !rt.in_native_canvas
                && rt.repl.is_none();
            let local_win = cfg!(windows)
                && !sess.is_ssh
                && plain_fg
                && rt.shell_stack.len() == 1
                && rt.shell_kind == ShellKind::PowerShell;
            let unix_sigquit = plain_fg && (sess.is_ssh || !cfg!(windows));
            (local_win, unix_sigquit, attempts, elapsed)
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
        let _ = is_local_win_fg;

        // Unix / SSH repeated Ctrl+C escalation: when a stubborn foreground child (`podman`, `dnf`,
        // `python`, `java`) ignores or traps SIGINT across >= 3 presses over >= 1.5s, also send
        // Ctrl-\ (`\x1c`, SIGQUIT). POSIX interactive bash/zsh explicitly ignore SIGQUIT so the
        // login shell remains intact while the hung foreground job terminates cleanly.
        if can_unix_sigquit_escalate
            && attempt_num >= 3
            && elapsed_since_first >= Duration::from_millis(1500)
        {
            return sess.write_raw(b"\x1c\x03");
        }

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
                        false,
                        true,
                        true,
                        false,
                    );
                }
                Ok(first_res)
            }
            LauncherPlan::HookedReplace {
                rewritten,
                inner_nonce,
            } => self.run_single_attempt(
                &app,
                &sess,
                session_id,
                execution_id,
                command,
                &rewritten,
                shell_kind,
                Some(inner_nonce),
                true,
                false,
                false,
                false,
            ),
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
        pending_nest_replace: bool,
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
            rt.pending_nest_replace = pending_nest_replace;
            rt.nested_osc133_saw_prompt_start = false;
            if !silent_internal {
                rt.repl = None;
                rt.idle_async_burst_id = None;
                rt.idle_async_last_emitted.clear();
            }
            rt.cmd_raw_since_start.clear();
            rt.raw_marker_tail.clear();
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
                last_emitted_stream_out: String::new(),
                last_emitted_waiting: false,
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
            rt.pending_nest_replace = false;
            rt.pending_native_canvas = None;
            rt.in_conpty_repaint_burst = false;
            rt.in_native_canvas = false;
            return Err(e);
        }

        let mut last_flush = Instant::now();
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
                    && rt.active_cmd.waiting_for_input == rt.active_cmd.last_emitted_waiting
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
                        rt.pending_nest_replace = false;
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
                    //    `vagrant ssh`, ...), plus defense-in-depth anti-hang recovery when a command
                    //    replaces the shell (`exec` inside a script/alias) or clobbers shell hooks
                    //    (`source ~/.zshrc` overwriting `precmd_functions` / `PROMPT_COMMAND`).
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
                                Self::inject_runtime_hook(sess, None, false);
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
                            DeferredHook::None => {
                                let is_hooked_posix = matches!(
                                    rt.shell_kind,
                                    ShellKind::Bash | ShellKind::Zsh | ShellKind::Sh
                                );
                                let same_shell_hook_lost = is_hooked_posix
                                    && idle_ms >= 1200
                                    && (prompt_matches_current_shell(
                                        &cur_line,
                                        &rt.user,
                                        &rt.hostname,
                                        &rt.prompt,
                                    ) || command_may_reload_or_replace_shell(
                                        &rt.active_cmd.raw_command,
                                    ));
                                if same_shell_hook_lost {
                                    // Current shell lost Atermio's hooks in-place (e.g. script ran `exec zsh -l`
                                    // or `source ~/.zshrc` clobbered `precmd_functions` / `PROMPT_COMMAND`).
                                    // Re-inject the eval-only hook in-place so the command completes cleanly!
                                    rt.active_cmd.runtime_hook_attempted = true;
                                    drop(rt);
                                    Self::inject_runtime_hook(sess, None, true);
                                    last_flush = Instant::now();
                                    rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                                    continue;
                                } else if idle_ms >= 1500 {
                                    // Unknown command landed on a different strict POSIX shell prompt
                                    // (e.g. custom SSH/container wrapper): surface one-click Smart Blocks
                                    // offer and pause the streaming spinner instead of hanging silently.
                                    rt.active_cmd.runtime_hook_attempted = true;
                                    rt.active_cmd.waiting_for_input = true;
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
                            }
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
                            if !looks_like_strict_posix_prompt(&cur_line) {
                                rt.active_cmd.waiting_for_input = false;
                            }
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
                        let replace = rt.pending_nest_replace;
                        drop(rt);
                        Self::inject_runtime_hook(sess, existing, replace);
                        last_flush = Instant::now();
                        rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                        continue;
                    }
                }

                let waiting_now = rt.active_cmd.waiting_for_input;
                if live_out != rt.active_cmd.last_emitted_stream_out
                    || waiting_now != rt.active_cmd.last_emitted_waiting
                {
                    rt.active_cmd.last_emitted_stream_out = live_out.clone();
                    rt.active_cmd.last_emitted_waiting = waiting_now;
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
    pub(super) fn inject_hook_into_session(sess: &Arc<UnifiedPtySession>, send_ctrl_c: bool) -> Result<(), String> {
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
            rt.pending_nest_replace = false;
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


