//! OS PTY spawning, background reader thread, protocol frame ingestion,
//! and idempotent process exit finalization for `UnifiedPtyManager`.

use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

use crate::remote::RemoteSessionConfig;

use super::command_builder::{
    should_abort_pending_native_canvas, should_promote_telnet_native_canvas,
    slice_from_fullscreen_redraw, strip_native_canvas_protocol_noise,
};
use super::conpty::{classify_conpty_resize_chunk, ConptyCursor};
use super::core_state::{
    ActiveCmdPhase, ActiveCommandState, SessionRuntime, ShellFrame,
};
use super::output_clean::{
    build_clean_output, build_welcome_banner, extract_post_fullscreen_status_tail,
    strip_ansi_simple, truncate_tail_ansi_safe, truncate_tail_utf8,
};
use super::protocol::{
    has_unambiguous_primary_tui_signal, is_known_fullscreen_primary_tui_cmd,
    is_meaningful_idle_async_output, line_looks_like_password_prompt,
    looks_like_network_switch_banner, looks_like_post_menu_shell_prompt, looks_like_ssh_auth_error,
    parse_protocol_frame, parse_protocol_frames_with_offsets, should_promote_primary_tui,
    slice_after_c_marker, split_at_c_marker, split_at_osc133_c, ProtocolFrame,
};
use super::types::{
    next_canvas_epoch, normalize_osc7_cwd, ShellKind, UnifiedAltDataChunk, UnifiedAltScreenEvent,
    UnifiedAsyncOutputEvent, UnifiedCommandResult, UnifiedReplEvent, UnifiedSessionExitEvent,
    UnifiedSessionInfo, UnifiedSessionStateEvent, UnifiedStreamUpdate,
};
use super::vt::{LogicalLine, OscNativeSignal, VtFeedResult, VtGrid, STREAM_SNAPSHOT_MAX_BYTES};
use super::{emit_unified_state_frame, UnifiedPtyManager, UnifiedPtySession};

/// Attempts to parse a nonce-framed protocol marker starting at `lines[start_idx]`.
/// When a long marker (e.g. deep `$PWD` or ANSI `$PS1`) was hard-wrapped across up to 4 physical
/// rows by Windows ConPTY or a narrow PTY (`wrapped = false`), transparently rejoins consecutive
/// rows so `CommandEnd` / `Ready` frames are never dropped.
/// Returns `Some((frame, end_idx))` where `end_idx` is the inclusive last row index consumed.
pub(super) fn try_parse_protocol_frame_window(
    lines: &[LogicalLine],
    start_idx: usize,
    nonce: &str,
) -> Option<(ProtocolFrame, usize)> {
    let first = &lines[start_idx].plain;
    if let Some(frame) = parse_protocol_frame(first, nonce) {
        return Some((frame, start_idx));
    }
    let prefix = format!("__AITM_{}_", nonce);
    let pos = first.find(&prefix)?;
    // Already had a closing `__` on the same row but failed to parse -> do not join unrelated rows
    if first[pos + prefix.len()..].contains("__") {
        return None;
    }
    let mut joined = first.trim_end_matches(['\r', '\n']).to_string();
    let max_end = (start_idx + 3).min(lines.len().saturating_sub(1));
    for end_idx in (start_idx + 1)..=max_end {
        joined.push_str(lines[end_idx].plain.trim_end_matches(['\r', '\n']));
        if let Some(frame) = parse_protocol_frame(&joined, nonce) {
            return Some((frame, end_idx));
        }
    }
    None
}

/// Appends ANSI-stripped, newline-free text into a bounded 1024-byte rolling buffer used for
/// chunk-split alt-screen self-heal and VT-independent fallback protocol marker detection.
pub(super) fn append_raw_marker_tail(tail: &mut String, chunk: &str) {
    let plain = strip_ansi_simple(chunk);
    for ch in plain.chars() {
        if ch != '\r' && ch != '\n' {
            tail.push(ch);
        }
    }
    const MAX_TAIL_BYTES: usize = 1024;
    if tail.len() > MAX_TAIL_BYTES {
        let mut cut = tail.len() - MAX_TAIL_BYTES;
        while cut < tail.len() && !tail.is_char_boundary(cut) {
            cut += 1;
        }
        tail.drain(..cut);
    }
}

/// Searches `rt.raw_marker_tail` for a complete, **unconsumed** `Ready` or `CommandEnd` protocol
/// marker belonging to `pending_nest_nonce` or any active frame in `shell_stack`.
/// Strictly ignores `CommandStart` (`C`), already-consumed `CommandEnd` (`seq <= last_d_seq`),
/// and incomplete prefixes so active alt-screen TUIs (`watch`, `tmux`, `vim`, `htop`, `less`)
/// are NEVER falsely ejected by the preceding command's `C` marker.
pub(super) fn find_unconsumed_raw_marker_offset(rt: &SessionRuntime) -> Option<usize> {
    if !rt.raw_marker_tail.contains("__AITM_") {
        return None;
    }
    if let Some(ref pn) = rt.pending_nest_nonce {
        for (off, frame) in parse_protocol_frames_with_offsets(&rt.raw_marker_tail, pn) {
            if matches!(frame, ProtocolFrame::Ready { .. }) {
                return Some(off);
            }
        }
    }
    for (idx, f) in rt.shell_stack.iter().enumerate().rev() {
        for (off, frame) in parse_protocol_frames_with_offsets(&rt.raw_marker_tail, &f.nonce) {
            let unconsumed = match frame {
                ProtocolFrame::Ready { .. } => idx == 0 && rt.ready_info.is_none(),
                ProtocolFrame::CommandEnd { seq: Some(s), .. } => s > f.last_d_seq,
                ProtocolFrame::CommandEnd { seq: None, .. } => {
                    rt.active_cmd.phase != ActiveCmdPhase::Idle
                }
                ProtocolFrame::CommandStart { .. } => false,
            };
            if unconsumed {
                return Some(off);
            }
        }
    }
    None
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
                    "__ATERMIO_SESSION_EXITED__".to_string()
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

impl UnifiedPtyManager {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn spawn_unified_pty(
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
                pending_nest_replace: false,
                in_native_canvas: false,
                pending_native_canvas: None,
                active_cmd: ActiveCommandState::default(),
                last_marker_scan_row: 0,
                pre_ready_plain: String::new(),
                pre_ready_saw_tui: false,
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
                raw_marker_tail: String::new(),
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
                            // Maintain a bounded ANSI-stripped rolling tail across PTY read chunks so
                            // chunk-split `__AITM_<nonce>_` markers still self-heal alt-screen and
                            // recover `Ready`/`CommandEnd` even if VT grid state was corrupted.
                            append_raw_marker_tail(&mut rt.raw_marker_tail, &text);
                            // Self-heal stale alt-screen state ONLY when a complete, unconsumed `Ready`
                            // or `CommandEnd` (`D`) marker from our shell stack arrives (e.g. a pager/TUI
                            // crashed or exited without emitting `CSI ?1049l`), including across split
                            // chunks. Strictly ignores `CommandStart` (`C`) and stale `D` frames so
                            // `watch`, `tmux`, `vim`, `htop`, etc. are never falsely ejected on entry.
                            if rt.vt.in_alt_screen && find_unconsumed_raw_marker_offset(&rt).is_some() {
                                rt.vt.in_alt_screen = false;
                                if !rt.in_native_canvas {
                                    rt.canvas_epoch = next_canvas_epoch();
                                    rt.alt_screen_buf.clear();
                                    rt.alt_screen_seq = 0;
                                    emit_alt_transitions.push((false, "alt_screen", false, false, rt.canvas_epoch, None));
                                }
                                state_event = Some(rt.state_snapshot(&sid_reader));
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

                            // Record unmistakable 2D / full-screen TUI signals before SSH handshake
                            // completes (e.g. DAS-Security `[GateShell]`, curses/dialog bastion
                            // menus). Strictly exclude `hidden_cursor_clear_screen`,
                            // `hidden_cursor_home_draw`, and transient `cursor_hidden` because
                            // Windows ConPTY routinely emits `\x1b[?25l\x1b[2J\x1b[H...\x1b[?25h`
                            // during normal `ssh.exe` startup and multi-line Linux MOTD/Last login banners!
                            if rt.ready_info.is_none()
                                && (now_alt
                                    || rt.vt.mode_app_cursor
                                    || rt.vt.mode_mouse_tracking
                                    || feed_res.tui_signals.sync_output
                                    || rt.vt.has_inverse_video_bar())
                            {
                                rt.pre_ready_saw_tui = true;
                                sess_reader.notify.notify_all();
                            }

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
                                    rt.raw_marker_tail.clear();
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
                                    let mut upgraded_login_tui_now = false;
                                    if rt.active_cmd.promoted_primary_tui && saw_fullscreen_frame {
                                        rt.active_cmd.promoted_fullscreen_tui = true;
                                        rt.active_cmd.fullscreen_tui_drew_frame = true;
                                    } else if rt.root_hook_pending
                                        && !was_alt
                                        && !rt.vt.in_alt_screen
                                        && !rt.active_cmd.promoted_primary_tui
                                        && (saw_fullscreen_frame
                                            || feed_res.tui_signals.app_cursor_keys
                                            || feed_res.tui_signals.mouse_tracking
                                            || feed_res.tui_signals.sync_output
                                            || rt.vt.cursor_hidden
                                            || rt.vt.has_inverse_video_bar()
                                            || feed_res
                                                .tui_signals
                                                .min_repositioned_abs_row
                                                .is_some_and(|r| r < rt.vt.abs_cursor_row()))
                                    {
                                        // A root SSH login-menu NativeCanvas transitioned into a 2D
                                        // cursor-addressed TUI (e.g. bastion selector arrow-key repaint):
                                        // disable ConPTY cursor relativization and snap xterm.js 1:1 to `rt.vt`.
                                        rt.active_cmd.promoted_repl = false;
                                        rt.active_cmd.promoted_primary_tui = true;
                                        rt.active_cmd.promoted_fullscreen_tui = true;
                                        rt.active_cmd.fullscreen_tui_drew_frame = true;
                                        upgraded_login_tui_now = true;
                                    }
                                    let out_chunk = if upgraded_login_tui_now {
                                        rt.vt.render_viewport_ansi()
                                    } else {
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
                                        let has_fresh_dirty_marker = (0..probe_lines.len()).any(|idx| {
                                            let l = &probe_lines[idx];
                                            if l.end_abs_row < dirty_lo
                                                || l.start_abs_row > dirty_hi
                                                || l.end_abs_row >= rt.last_marker_scan_row
                                            {
                                                return false;
                                            }
                                            if let Some(ref pn) = rt.pending_nest_nonce {
                                                if matches!(
                                                    try_parse_protocol_frame_window(&probe_lines, idx, pn),
                                                    Some((ProtocolFrame::Ready { .. }, _))
                                                ) {
                                                    return true;
                                                }
                                            }
                                            rt.shell_stack.iter().any(|f| {
                                                match try_parse_protocol_frame_window(&probe_lines, idx, &f.nonce) {
                                                    Some((ProtocolFrame::CommandStart { seq: Some(s) }, _)) => s > f.last_c_seq,
                                                    Some((ProtocolFrame::CommandEnd { seq: Some(s), .. }, _)) => s > f.last_d_seq,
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

                                for pass in 0..2u8 {
                                    let fallback_lines: Vec<LogicalLine>;
                                    let scan_lines: &[LogicalLine] = if pass == 0 {
                                        &lines
                                    } else {
                                        // Pass 1: VT-independent raw-stream fallback — recovers an unconsumed
                                        // `Ready` or `CommandEnd` marker even if broken VT modes (`CSI ?7l`,
                                        // `ESC ( 0`, stuck OSC/DCS string, or ConPTY row overwrite) prevented
                                        // `VtGrid` from rendering it verbatim.
                                        let Some(raw_off) = find_unconsumed_raw_marker_offset(&rt) else {
                                            break;
                                        };
                                        let raw_slice = rt.raw_marker_tail[raw_off..].to_string();
                                        let cur_abs = rt.vt.abs_cursor_row();
                                        fallback_lines = vec![LogicalLine {
                                            start_abs_row: cur_abs + 1,
                                            end_abs_row: cur_abs + 1,
                                            plain: raw_slice,
                                            colored: String::new(),
                                        }];
                                        &fallback_lines
                                    };

                                    let mut line_idx = 0usize;
                                    while line_idx < scan_lines.len() {
                                        let l = &scan_lines[line_idx];
                                        if pass == 0 && l.end_abs_row < rt.last_marker_scan_row {
                                            line_idx += 1;
                                            continue;
                                        }

                                        // 1. Check pending nested shell handshake (`su`, `sudo -i/-s/su`, `ssh`, `docker/kubectl exec -it`, or manual hook)
                                        if let Some(pending_nonce) = rt.pending_nest_nonce.clone() {
                                            if let Some((
                                                ProtocolFrame::Ready {
                                                    cwd,
                                                    hostname,
                                                    user,
                                                    os_name,
                                                    os_kernel,
                                                    shell_kind,
                                                    prompt,
                                                },
                                                end_idx,
                                            )) = try_parse_protocol_frame_window(
                                                scan_lines,
                                                line_idx,
                                                &pending_nonce,
                                            ) {
                                                let marker_start_abs = l.start_abs_row;
                                                let marker_end_abs = scan_lines[end_idx].end_abs_row;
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
                                                    rt.active_cmd.promoted_primary_tui = false;
                                                    rt.active_cmd.promoted_fullscreen_tui = false;
                                                    rt.active_cmd.fullscreen_tui_drew_frame = false;
                                                } else if rt.pending_nest_replace {
                                                    let prev_is_local = rt
                                                        .shell_stack
                                                        .last()
                                                        .map_or(!sess_reader.is_ssh, |f| f.is_local);
                                                    let mut replaced = new_frame;
                                                    replaced.is_local = prev_is_local;
                                                    if let Some(top) = rt.shell_stack.last_mut() {
                                                        *top = replaced;
                                                    } else {
                                                        rt.shell_stack.push(replaced);
                                                    }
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
                                                rt.pending_nest_replace = false;
                                                rt.hook_inject_in_progress = false;
                                                rt.raw_marker_tail.clear();
                                                rt.last_marker_scan_row = marker_end_abs + 1;
                                                let async_floor = (marker_end_abs + 1).max(rt.vt.abs_cursor_row());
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
                                                    rt.vt.clear_pending_home_draw();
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
                                                            row.end_abs_row < marker_start_abs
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
                                                line_idx = end_idx + 1;
                                                continue;
                                            }
                                        }

                                        // 2. Match against active shell stack from top (innermost) down to root (index 0)
                                        let mut matched_stack: Option<(usize, ProtocolFrame, usize)> = None;
                                        for idx in (0..rt.shell_stack.len()).rev() {
                                            if let Some((frame, end_idx)) = try_parse_protocol_frame_window(
                                                scan_lines,
                                                line_idx,
                                                &rt.shell_stack[idx].nonce,
                                            ) {
                                                matched_stack = Some((idx, frame, end_idx));
                                                break;
                                            }
                                        }
                                        let Some((frame_idx, frame, end_idx)) = matched_stack else {
                                            line_idx += 1;
                                            continue;
                                        };
                                        let marker_start_abs = l.start_abs_row;
                                        let marker_end_abs = scan_lines[end_idx].end_abs_row;
                                        line_idx = end_idx + 1;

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
                                                    rt.raw_marker_tail.clear();
                                                    rt.last_marker_scan_row = marker_end_abs + 1;
                                                    let async_floor = (marker_end_abs + 1).max(rt.vt.abs_cursor_row());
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
                                                    rt.active_cmd.output_start_abs_row = marker_end_abs + 1;
                                                    rt.active_cmd.last_output_at = Instant::now();
                                                    rt.active_cmd.waiting_for_input = false;
                                                    rt.last_marker_scan_row = marker_end_abs + 1;
                                                    rt.cmd_raw_since_start.clear();
                                                    if !split_c_in_chunk {
                                                        rt.vt.clear_pending_home_draw();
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
                                                rt.raw_marker_tail.clear();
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
                                                    rt.vt.clear_pending_home_draw();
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
                                                rt.pending_nest_replace = false;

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
                                                rt.last_marker_scan_row = marker_end_abs + 1;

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
                                                                marker_start_abs,
                                                                &nonces_snapshot,
                                                            )
                                                        } else {
                                                            let extract_from =
                                                                if rt.active_cmd.promoted_primary_tui {
                                                                    // Inline/hybrid primary-buffer TUIs (e.g. `claude`, `codex`) may
                                                                    // print post-exit summary lines below the suppressed frame; clamp
                                                                    // to `marker_start_abs` so equality never falls back and leaks rows.
                                                                    base_extract_from
                                                                        .max(rt.active_cmd.tui_suppress_until_abs_row)
                                                                        .min(marker_start_abs)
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
                                                                .filter(|row| row.end_abs_row < marker_start_abs)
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
                                                    rt.vt.clear_pending_home_draw();
                                                    if !was_silent {
                                                        state_event = Some(rt.state_snapshot(&sid_reader));
                                                    }
                                                    sess_reader.notify.notify_all();
                                                } else {
                                                    state_event = Some(rt.state_snapshot(&sid_reader));
                                                    sess_reader.notify.notify_all();
                                                }
                                                let async_floor = (marker_end_abs + 1).max(rt.vt.abs_cursor_row());
                                                rt.idle_async_start_abs_row = async_floor;
                                                rt.idle_async_committed_end_row = async_floor;
                                                rt.idle_async_burst_id = None;
                                                rt.idle_async_last_emitted.clear();
                                            }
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

                                // Always clear `waiting_for_input` and refresh `last_output_at` whenever genuine
                                // command output arrives on the primary buffer (even if a prior step briefly
                                // touched alt-screen, e.g. apt/debconf), so active streams never stick in waiting state.
                                if rt.active_cmd.phase == ActiveCmdPhase::Running
                                    && !rt.active_cmd.silent_internal
                                    && !rt.in_native_canvas
                                    && !rt.vt.in_alt_screen
                                {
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
                                    let waiting_now = rt.active_cmd.waiting_for_input;
                                    if live_out != rt.active_cmd.last_emitted_stream_out
                                        || waiting_now != rt.active_cmd.last_emitted_waiting
                                    {
                                        rt.active_cmd.last_emitted_stream_out = live_out.clone();
                                        rt.active_cmd.last_emitted_waiting = waiting_now;
                                        let bounded =
                                            truncate_tail_utf8(&live_out, STREAM_SNAPSHOT_MAX_BYTES);
                                        let is_pwd = line_looks_like_password_prompt(&active_line);
                                        stream_update = Some(UnifiedStreamUpdate {
                                            session_id: sid_reader.clone(),
                                            execution_id: rt.active_cmd.exec_id.clone(),
                                            output: bounded,
                                            active_line,
                                            is_password_hint: is_pwd,
                                            waiting_for_input: waiting_now,
                                        });
                                    }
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
}
