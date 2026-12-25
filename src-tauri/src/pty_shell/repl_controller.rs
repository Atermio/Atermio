//! Smart REPL session controller, statement execution queue, settlement polling,
//! and out-of-band container inspect-then-hook launcher for `UnifiedPtyManager`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

use crate::remote;

use super::bootstrap::build_posix_bootstrap_chunks;
use super::core_state::{
    build_native_canvas_seed_from, ActiveCmdPhase, ReplSession, ReplStmtRun, SessionRuntime,
};
use super::output_clean::{build_clean_output, strip_ansi_simple, truncate_tail_utf8};
use super::protocol::{
    classify_idle_cursor_line, inspect_output_is_interactive_shell, is_repl_continuation_prompt,
    line_looks_like_password_prompt, looks_like_loose_repl_prompt,
    looks_like_primary_pager_prompt, looks_like_strict_posix_prompt, repl_program_key,
    IdleCursorKind,
};
use super::repl_helpers::{merge_pager_snapshots, strip_statement_echo, ReplSettle};
use super::repl_split::{split_repl_statements, split_repl_statements_for};
use super::types::{
    next_canvas_epoch, ReplStatementResult, ReplViewMode, UnifiedAltScreenEvent,
    UnifiedCommandResult, UnifiedReplEvent, UnifiedReplStmtEvent, UnifiedSessionStateEvent,
    UnifiedShellOfferEvent, UnifiedStreamUpdate,
};
use super::vt::{LogicalLine, STREAM_SNAPSHOT_MAX_BYTES};
use super::{UnifiedPtyManager, UnifiedPtySession};

/// Waits for a single submitted REPL statement to finish and settle back to its prompt.
/// Returns `Ok(still_in_repl)` where `still_in_repl == false` indicates the REPL exited (`exit`/`quit`).
pub(super) fn wait_for_repl_step_settle(
    sess: &Arc<UnifiedPtySession>,
    step_abs: usize,
    step_alt_seq: u64,
    step_cur_line: &str,
    max_wait: Duration,
    cancel_flag: Option<&AtomicBool>,
) -> Result<bool, String> {
    let step_started = Instant::now();
    let mut saw_output = false;
    loop {
        if let Some(cf) = cancel_flag {
            if cf.load(Ordering::Relaxed) {
                let _ = sess.write_raw(b"\x03");
                std::thread::sleep(Duration::from_millis(120));
                return Err("Cancelled by user".to_string());
            }
        }
        std::thread::sleep(Duration::from_millis(45));

        let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
        if !rt.alive || rt.active_cmd.phase == ActiveCmdPhase::Idle {
            return Ok(false);
        }
        let cur_abs = rt.vt.abs_cursor_row();
        let cur_line = rt.vt.current_cursor_line_plain();
        if rt.alt_screen_seq > step_alt_seq || cur_abs > step_abs || cur_line != step_cur_line {
            saw_output = true;
        }
        let idle_ms = rt.active_cmd.last_output_at.elapsed().as_millis();
        if saw_output {
            let kind = classify_idle_cursor_line(&cur_line, "");
            let repl_prompt_settled =
                kind == IdleCursorKind::ReplPrompt && cur_abs > step_abs && idle_ms >= 200;
            let inline_prompt_settled =
                kind == IdleCursorKind::InlineInputPrompt && idle_ms >= 480;
            // Allow slow DB queries to compute in silence without prematurely sending the next query
            let hard_quiet = idle_ms >= 4500;
            if repl_prompt_settled || inline_prompt_settled || hard_quiet {
                return Ok(true);
            }
        } else if step_started.elapsed() >= Duration::from_millis(3500) {
            return Ok(true);
        }
        if step_started.elapsed() >= max_wait {
            return Ok(true);
        }
    }
}

/// Executes an interactive command (single or multi-statement SQL / REPL script) directly inside an
/// already-running foreground REPL (`mysql>`, `SQL>`, `postgres=#`, `>>>`, `sqlite>`, `redis>`)
/// WITHOUT acquiring `cmd_exec_lock` (which is held by the running REPL process!).
/// Splits multi-statement inputs into logical units and executes them sequentially, waiting for
/// the prompt to return after each unit so TTY echo never interleaves across statements.
impl UnifiedPtyManager {
    pub fn execute_in_foreground_repl(
        &self,
        session_id: &str,
        command: &str,
        cancel_flag: Option<&AtomicBool>,
    ) -> Result<UnifiedCommandResult, String> {
        self.execute_in_foreground_repl_with_origin(session_id, command, cancel_flag, "copilot")
    }

    pub fn execute_in_foreground_repl_with_origin(
        &self,
        session_id: &str,
        command: &str,
        cancel_flag: Option<&AtomicBool>,
        origin: &str,
    ) -> Result<UnifiedCommandResult, String> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| format!("Unified PTY session {} not found", session_id))?
        };

        let started = Instant::now();
        // Smart REPL session active: route through the serialized statement engine so Copilot / MCP
        // statements get their own blocks, never interleave with user statements, and have no time cap.
        let has_repl = {
            let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.repl.is_some()
        };
        if has_repl {
            let exec_id = format!("{}-repl-{}", origin, uuid::Uuid::new_v4());
            let res = self.repl_execute(session_id, &exec_id, command, origin, cancel_flag)?;
            let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let stderr = if res.stdout_plain.trim().is_empty() {
                res.error_line.clone().unwrap_or_default()
            } else {
                String::new()
            };
            return Ok(UnifiedCommandResult {
                stdout: res.stdout_plain,
                stderr,
                exit_code: if res.cancelled {
                    130
                } else if res.error_line.is_some() {
                    1
                } else {
                    0
                },
                duration_ms: res.duration_ms,
                cwd: if rt.cwd.is_empty() { None } else { Some(rt.cwd.clone()) },
                hostname: if rt.hostname.is_empty() { None } else { Some(rt.hostname.clone()) },
                user: if rt.user.is_empty() { None } else { Some(rt.user.clone()) },
                os_name: if rt.os_name.is_empty() { None } else { Some(rt.os_name.clone()) },
                host_key: Some(rt.active_host_key()),
                nesting_depth: rt.shell_stack.len().saturating_sub(1),
                used_interactive_canvas: true,
                prompt: if rt.prompt.is_empty() { None } else { Some(rt.prompt.clone()) },
            });
        }
        let (before_abs, before_cur_line, cwd, hostname, user, os_name, host_key, nesting_depth) = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !rt.alive {
                return Err("Unified PTY session is no longer alive".to_string());
            }
            if rt.vt.in_alt_screen || rt.in_native_canvas {
                return Err(
                    "Cannot execute command inside a full-screen TUI or non-REPL canvas".to_string(),
                );
            }
            if rt.active_cmd.phase != ActiveCmdPhase::Running || rt.active_cmd.silent_internal {
                return Err("No foreground interactive process is running".to_string());
            }
            rt.active_cmd.last_output_at = Instant::now();
            rt.active_cmd.waiting_for_input = false;
            (
                rt.vt.abs_cursor_row(),
                rt.vt.current_cursor_line_plain(),
                if rt.cwd.is_empty() { None } else { Some(rt.cwd.clone()) },
                if rt.hostname.is_empty() { None } else { Some(rt.hostname.clone()) },
                if rt.user.is_empty() { None } else { Some(rt.user.clone()) },
                if rt.os_name.is_empty() { None } else { Some(rt.os_name.clone()) },
                Some(rt.active_host_key()),
                rt.shell_stack.len().saturating_sub(1),
            )
        };

        let statements = split_repl_statements(command, &before_cur_line);
        let single_statement = statements.len() <= 1;
        let total_budget = Duration::from_secs(60);
        let per_step_cap = Duration::from_secs(25);

        for stmt in &statements {
            let remaining = total_budget.saturating_sub(started.elapsed());
            if remaining.is_zero() {
                break;
            }
            let (step_abs, step_alt_seq, step_cur_line) = {
                let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                if !rt.alive || rt.active_cmd.phase != ActiveCmdPhase::Running {
                    break;
                }
                rt.active_cmd.last_output_at = Instant::now();
                rt.active_cmd.waiting_for_input = false;
                (
                    rt.vt.abs_cursor_row(),
                    rt.alt_screen_seq,
                    rt.vt.current_cursor_line_plain(),
                )
            };

            let wire = format!(
                "{}\r",
                stmt.replace("\r\n", "\r").replace('\n', "\r")
            );
            sess.write_raw(wire.as_bytes())?;

            let still_running = wait_for_repl_step_settle(
                &sess,
                step_abs,
                step_alt_seq,
                &step_cur_line,
                remaining.min(per_step_cap),
                cancel_flag,
            )?;
            if !still_running {
                break;
            }
        }

        let delta_stdout = {
            let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let nonces = rt.all_nonces();
            let lines = rt.vt.extract_logical_lines_since(before_abs);
            let (raw_out, _) = build_clean_output(&lines, &nonces, true);
            let mut out_lines: Vec<String> = raw_out
                .lines()
                .map(|l| strip_ansi_simple(l).trim_end().to_string())
                .collect();
            // Trim trailing bare prompt line (e.g. `mysql>`, `SQL>`, `>>>`) if present
            if let Some(last) = out_lines.last() {
                if classify_idle_cursor_line(last, "") == IdleCursorKind::ReplPrompt
                    && last.trim().len() <= 32
                {
                    out_lines.pop();
                }
            }
            // For single-statement execution, trim the leading echoed command line;
            // for multi-statement scripts, keep each `SQL> ...` header so outputs stay clearly paired.
            if single_statement {
                if let Some(first) = out_lines.first() {
                    let first_cmd = statements
                        .first()
                        .and_then(|s| s.lines().next())
                        .unwrap_or("")
                        .trim();
                    if !first_cmd.is_empty() && first.trim_end().ends_with(first_cmd) && out_lines.len() > 1 {
                        out_lines.remove(0);
                    }
                }
            }
            out_lines.join("\n").trim().to_string()
        };

        Ok(UnifiedCommandResult {
            stdout: delta_stdout,
            stderr: String::new(),
            exit_code: 0,
            duration_ms: started.elapsed().as_millis() as u64,
            cwd,
            hostname,
            user,
            os_name,
            host_key,
            nesting_depth,
            used_interactive_canvas: true,
            prompt: None,
        })
    }

    /// Pastes multi-line text into an active `NativeCanvas` session. When the foreground process is a
    /// line-oriented REPL (`promoted_repl`, e.g. `sqlplus`, `mysql`, `psql`, `python3`, `telnet`) on
    /// the primary buffer, paces statements sequentially (waiting for the prompt between units) so
    /// TTY echo never interleaves statements or emits phantom `SQL> SQL>` double prompts.
    pub fn paste_paced(&self, session_id: &str, text: &str) -> Result<(), String> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| format!("Unified PTY session {} not found", session_id))?
        };
        if text.is_empty() {
            return Ok(());
        }
        let (should_pace, prompt_hint) = {
            let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let pace = rt.alive
                && rt.in_native_canvas
                && rt.active_cmd.promoted_repl
                && !rt.vt.in_alt_screen
                && rt.active_cmd.phase == ActiveCmdPhase::Running
                && (text.contains('\n') || text.contains('\r'));
            (pace, rt.vt.current_cursor_line_plain())
        };

        if !should_pace {
            let normalized = text.replace("\r\n", "\r").replace('\n', "\r");
            return sess.write_raw(normalized.as_bytes());
        }

        let has_trailing_newline = text.ends_with('\n') || text.ends_with('\r');
        let statements = split_repl_statements(text, &prompt_hint);
        if statements.is_empty() {
            return Ok(());
        }
        if statements.len() == 1 {
            let mut wire = statements[0].replace("\r\n", "\r").replace('\n', "\r");
            if has_trailing_newline {
                wire.push('\r');
            }
            return sess.write_raw(wire.as_bytes());
        }

        let last_idx = statements.len() - 1;
        for (idx, stmt) in statements.iter().enumerate() {
            let is_last = idx == last_idx;
            let (step_abs, step_alt_seq, step_cur_line, still_in_repl) = {
                let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                let ok = rt.alive
                    && rt.in_native_canvas
                    && rt.active_cmd.phase == ActiveCmdPhase::Running;
                if ok {
                    rt.active_cmd.last_output_at = Instant::now();
                    rt.active_cmd.waiting_for_input = false;
                }
                (
                    rt.vt.abs_cursor_row(),
                    rt.alt_screen_seq,
                    rt.vt.current_cursor_line_plain(),
                    ok,
                )
            };
            if !still_in_repl {
                break;
            }

            let mut wire = stmt.replace("\r\n", "\r").replace('\n', "\r");
            let submit_line = !is_last || has_trailing_newline;
            if submit_line {
                wire.push('\r');
            }
            sess.write_raw(wire.as_bytes())?;

            if !is_last {
                let still_running = wait_for_repl_step_settle(
                    &sess,
                    step_abs,
                    step_alt_seq,
                    &step_cur_line,
                    Duration::from_secs(20),
                    None,
                )?;
                if !still_running {
                    break;
                }
            }
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Smart REPL Blocks engine (statement-level blocks for line-oriented REPLs)
// Pure helpers extracted to `pty_shell/repl_helpers.rs`.
// ---------------------------------------------------------------------------

impl UnifiedPtyManager {
    /// Types the eval-only POSIX bootstrap (no temp files, works on read-only root filesystems) into a
    /// verified interactive shell and arms the nested-frame READY handshake.
    /// Sends the bootstrap in <=540-byte chunks so shells with small line buffers (e.g. BusyBox `ash`)
    /// never truncate the command mid-quote.
    pub(super) fn inject_runtime_hook(
        sess: &Arc<UnifiedPtySession>,
        existing_nonce: Option<String>,
        replace_current: bool,
    ) {
        let (nonce, cols, rows) = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !rt.alive || rt.active_cmd.phase != ActiveCmdPhase::Running {
                return;
            }
            let nonce = existing_nonce
                .unwrap_or_else(|| format!("{:x}", uuid::Uuid::new_v4().as_u128() & 0xFFFF_FFFF));
            rt.pending_nest_nonce = Some(nonce.clone());
            rt.pending_nest_replace = replace_current;
            rt.active_cmd.hook_injected_at_abs = Some(rt.vt.abs_cursor_row());
            rt.active_cmd.hook_injected_at = Some(Instant::now());
            rt.active_cmd.runtime_hook_attempted = true;
            (nonce, rt.vt.cols as u16, rt.vt.rows as u16)
        };
        let chunks = build_posix_bootstrap_chunks(&nonce, cols, rows);
        for (idx, chunk) in chunks.iter().enumerate() {
            if idx > 0 {
                std::thread::sleep(Duration::from_millis(20));
            }
            if sess.write_raw(chunk.as_bytes()).is_err() {
                break;
            }
        }
    }

    /// Verifies out-of-band (at the session's root host) that a container's default program is an
    /// interactive shell before typing anything into it; otherwise only offers a one-click chip.
    pub(super) fn spawn_inspect_then_hook(
        sess: Arc<UnifiedPtySession>,
        exec_id: String,
        engine: String,
        target: String,
        is_image: bool,
    ) {
        std::thread::spawn(move || {
            let safe_target = !target.is_empty()
                && target
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | ':' | '@' | '-'));
            let format = if is_image {
                "{{json .Config.Entrypoint}}|{{json .Config.Cmd}}"
            } else {
                "{{json .Path}}|{{json .Args}}"
            };
            let verdict: Option<bool> = if !safe_target {
                None
            } else if sess.is_ssh {
                sess.ssh_cfg.as_ref().and_then(|cfg| {
                    let sub = if is_image { "image inspect" } else { "inspect" };
                    let probe = format!("{} {} --format '{}' '{}' 2>/dev/null", engine, sub, format, target);
                    remote::run_ssh_quick_probe(cfg, &probe, None)
                        .ok()
                        .map(|out| inspect_output_is_interactive_shell(&out))
                })
            } else {
                let mut cmd = std::process::Command::new(&engine);
                if is_image {
                    cmd.args(["image", "inspect"]);
                } else {
                    cmd.arg("inspect");
                }
                cmd.args(["--format", format, &target]);
                #[cfg(target_os = "windows")]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(0x0800_0000);
                }
                cmd.output()
                    .ok()
                    .filter(|o| o.status.success())
                    .map(|o| inspect_output_is_interactive_shell(&String::from_utf8_lossy(&o.stdout)))
            };

            let (still_relevant, prompt) = {
                let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                let cur = rt.vt.current_cursor_line_plain();
                let ok = rt.alive
                    && rt.active_cmd.phase == ActiveCmdPhase::Running
                    && rt.active_cmd.exec_id == exec_id
                    && rt.repl.is_none()
                    && rt.pending_nest_nonce.is_none()
                    && !rt.in_native_canvas
                    && !rt.vt.in_alt_screen;
                (ok && looks_like_strict_posix_prompt(&cur), cur)
            };
            if !still_relevant {
                return;
            }
            match verdict {
                Some(true) => Self::inject_runtime_hook(&sess, None, false),
                Some(false) => {}
                None => {
                    let _ = sess.app.emit(
                        "unified-pty-shell-offer",
                        UnifiedShellOfferEvent {
                            session_id: sess.session_id.clone(),
                            prompt: prompt.trim_end().to_string(),
                        },
                    );
                }
            }
        });
    }

    /// Promotes the running command into a Smart REPL session at its first stable REPL prompt.
    pub(super) fn enter_repl_session(
        &self,
        rt: &mut SessionRuntime,
        session_id: &str,
        shell_fallback: bool,
    ) -> (UnifiedReplEvent, Option<UnifiedAltScreenEvent>, UnifiedSessionStateEvent) {
        let nonces = rt.all_nonces();
        let cur_abs = rt.vt.abs_cursor_row();
        let cur_line = rt.vt.current_cursor_line_plain();
        let start = rt.active_cmd.output_start_abs_row;
        let hook_cut = rt.active_cmd.hook_injected_at_abs;
        let banner_lines: Vec<LogicalLine> = rt
            .vt
            .extract_logical_lines_since(start)
            .into_iter()
            .filter(|l| l.end_abs_row < cur_abs && hook_cut.map_or(true, |h| l.end_abs_row < h))
            .collect();
        let (banner, _) = build_clean_output(&banner_lines, &nonces, true);
        let banner_plain = strip_ansi_simple(&banner);
        let raw_cmd = rt.active_cmd.raw_command.clone();
        let dialect = if shell_fallback {
            "shell".to_string()
        } else {
            crate::repl_dialect::infer_dialect(&raw_cmd, &cur_line, &banner_plain)
                .as_str()
                .to_string()
        };
        let banner_version = crate::repl_dialect::extract_banner_version(&banner_plain);
        let program_key = repl_program_key(&raw_cmd);
        let wants_canvas = !shell_fallback && self.prefers_repl_canvas(&program_key);

        rt.active_cmd.used_interactive_canvas = true;
        rt.active_cmd.promoted_repl = true;
        rt.active_cmd.waiting_for_input = false;
        rt.pending_native_canvas = None;
        rt.repl = Some(ReplSession {
            mode: if wants_canvas { ReplViewMode::Canvas } else { ReplViewMode::Blocks },
            dialect: dialect.clone(),
            launch_command: raw_cmd.clone(),
            program_key: program_key.clone(),
            primary_prompt: cur_line.clone(),
            banner_end_abs_row: cur_abs,
            last_stmt_end_abs_row: cur_abs,
            banner_version: banner_version.clone(),
            is_shell_fallback: shell_fallback,
            running: None,
            in_continuation: false,
            canvas_entered_abs: if wants_canvas { Some(cur_abs) } else { None },
        });

        let alt_ev = if wants_canvas {
            // Seed strictly the active live prompt row (`cur_abs`): the REPL banner is delivered via
            // `UnifiedReplEvent` (emitted immediately before `UnifiedAltScreenEvent`) and lives in the
            // frontend's `initialHistory`, preventing any banner/history duplication across views.
            let seed_str = build_native_canvas_seed_from(rt, cur_abs);
            rt.in_native_canvas = true;
            rt.canvas_epoch = next_canvas_epoch();
            rt.drop_repl_resize_until = None;
            rt.in_conpty_repaint_burst = false;
            rt.alt_screen_buf = seed_str.clone();
            rt.alt_screen_seq = if seed_str.is_empty() { 0 } else { 1 };
            Some(UnifiedAltScreenEvent {
                session_id: session_id.to_string(),
                active: true,
                mode: "native".to_string(),
                allow_hook_inject: false,
                is_fullscreen_tui: false,
                canvas_epoch: rt.canvas_epoch,
                initial_data: if seed_str.is_empty() { None } else { Some(seed_str) },
            })
        } else {
            None
        };

        let ev = UnifiedReplEvent {
            session_id: session_id.to_string(),
            active: true,
            mode: if wants_canvas { "canvas".into() } else { "blocks".into() },
            dialect,
            prompt: cur_line.trim_end().to_string(),
            launch_command: raw_cmd,
            program_key,
            banner,
            banner_version,
            outer_exec_id: rt.active_cmd.exec_id.clone(),
            is_shell_fallback: shell_fallback,
            archived_transcript: None,
        };
        (ev, alt_ev, rt.state_snapshot(session_id))
    }

    /// Builds the current REPL session event (used after view-mode changes).
    pub(super) fn repl_event_snapshot(rt: &SessionRuntime, session_id: &str, archived: Option<String>) -> Option<UnifiedReplEvent> {
        let repl = rt.repl.as_ref()?;
        Some(UnifiedReplEvent {
            session_id: session_id.to_string(),
            active: true,
            mode: repl.mode.as_str().to_string(),
            dialect: repl.dialect.clone(),
            prompt: repl.primary_prompt.trim_end().to_string(),
            launch_command: repl.launch_command.clone(),
            program_key: repl.program_key.clone(),
            banner: String::new(),
            banner_version: repl.banner_version.clone(),
            outer_exec_id: rt.active_cmd.exec_id.clone(),
            is_shell_fallback: repl.is_shell_fallback,
            archived_transcript: archived,
        })
    }

    /// Switches an active REPL session between Smart Blocks and raw Canvas view. When returning to
    /// Blocks, the transcript produced while in Canvas is archived into the event for a raw block.
    pub fn repl_set_mode(&self, app: AppHandle, session_id: &str, mode: &str) -> Result<(), String> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| format!("Unified PTY session {} not found", session_id))?
        };
        let target = if mode == "canvas" { ReplViewMode::Canvas } else { ReplViewMode::Blocks };
        {
            let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let Some(repl) = rt.repl.as_ref() else {
                return Err("No active REPL session".to_string());
            };
            if repl.mode == target {
                return Ok(());
            }
        }
        match target {
            ReplViewMode::Canvas => self.enter_native_canvas(app, session_id),
            ReplViewMode::Blocks => self.leave_native_canvas(app, session_id),
        }
    }

    /// Interrupts the statement currently running inside the REPL (never the outer launcher bookkeeping).
    pub fn repl_cancel(&self, session_id: &str) -> Result<bool, String> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| format!("Unified PTY session {} not found", session_id))?
        };
        let running = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            match rt.repl.as_mut().and_then(|r| r.running.as_mut()) {
                Some(run) => {
                    run.cancel_requested = true;
                    true
                }
                None => rt.repl.as_ref().map_or(false, |r| r.in_continuation),
            }
        };
        if running {
            sess.write_raw(b"\x03")?;
        }
        Ok(running)
    }

    /// Returns `(dialect, prompt, in_continuation, is_running)` of the active REPL session, if any.
    pub fn repl_status(&self, session_id: &str) -> Option<(String, String, bool, bool)> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(session_id).cloned()?
        };
        let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
        rt.repl.as_ref().map(|r| {
            (
                r.dialect.clone(),
                r.primary_prompt.trim_end().to_string(),
                r.in_continuation,
                r.running.is_some(),
            )
        })
    }

    /// Executes one submission (single statement, multi-statement script, or continuation line) inside
    /// the active Smart REPL session. All origins (input bar, AI approval, Copilot, MCP) are serialized by
    /// `repl_exec_lock`, so statements never interleave. There is no hard time cap: long queries keep
    /// streaming until the REPL returns to its prompt (or the user cancels).
    pub fn repl_execute(
        &self,
        session_id: &str,
        exec_id: &str,
        statement: &str,
        origin: &str,
        cancel_flag: Option<&AtomicBool>,
    ) -> Result<ReplStatementResult, String> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| format!("Unified PTY session {} not found", session_id))?
        };
        let _serial = sess.repl_exec_lock.lock().unwrap_or_else(|e| e.into_inner());
        let started = Instant::now();

        let normalized = statement.replace("\r\n", "\n").replace('\r', "\n");
        let body = normalized.trim_end_matches('\n').to_string();

        let (prompt_at_submit, dialect, primary, bracketed, start_abs) = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !rt.alive {
                return Err("Unified PTY session is no longer alive".to_string());
            }
            if rt.active_cmd.phase != ActiveCmdPhase::Running {
                return Err("No foreground interactive process is running".to_string());
            }
            let prompt = rt.vt.current_cursor_line_plain();
            let start_abs = rt.vt.abs_cursor_row();
            let bracketed = rt.vt.mode_bracketed_paste;
            let Some(repl) = rt.repl.as_mut() else {
                return Err("No active REPL session".to_string());
            };
            repl.running = Some(ReplStmtRun {
                exec_id: exec_id.to_string(),
                start_abs,
                prompt_at_submit: prompt.clone(),
                statement: body.clone(),
                started_at: Instant::now(),
                alt_chunks: Vec::new(),
                alt_chunks_bytes: 0,
                saw_alt: false,
                cancel_requested: false,
            });
            let dialect = repl.dialect.clone();
            let primary = repl.primary_prompt.clone();
            // Until this statement settles, an exit during it belongs to the statement block (not the launcher tail)
            repl.last_stmt_end_abs_row = usize::MAX;
            rt.active_cmd.last_output_at = Instant::now();
            rt.active_cmd.waiting_for_input = false;
            (prompt, dialect, primary, bracketed, start_abs)
        };
        let _ = sess.app.emit(
            "unified-pty-repl-stmt",
            UnifiedReplStmtEvent {
                session_id: session_id.to_string(),
                exec_id: exec_id.to_string(),
                origin: origin.to_string(),
                statement: body.clone(),
                prompt: prompt_at_submit.trim_end().to_string(),
                phase: "started".to_string(),
                result: None,
            },
        );

        // Multi-line input: bracketed paste when the REPL currently enables it (atomic, e.g. Python
        // blocks), otherwise dialect-aware statement pacing.
        let multi = body.contains('\n');
        let units: Vec<String> = if multi && !bracketed {
            let u = split_repl_statements_for(&body, &prompt_at_submit, &dialect);
            if u.is_empty() { vec![body.clone()] } else { u }
        } else {
            vec![body.clone()]
        };
        let paced = units.len() > 1;

        let mut outcome = ReplSettle::Complete;
        for unit in &units {
            let (step_abs, step_line) = {
                let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                rt.active_cmd.last_output_at = Instant::now();
                (rt.vt.abs_cursor_row(), rt.vt.current_cursor_line_plain())
            };
            let write_res: Result<(), String> = if multi && bracketed {
                let wire = format!("\x1b[200~{}\x1b[201~\r", unit.replace('\n', "\r"));
                sess.write_raw(wire.as_bytes())
            } else if !bracketed && unit.contains('\n') {
                // Multi-line single unit on a REPL without bracketed paste (e.g. Oracle SQL*Plus
                // PL/SQL blocks, Python 3.9 `def` blocks): pace interior lines briefly so
                // line-number / continuation prompts (`  2  `, `... `) never interleave mid-line.
                let unit_lines: Vec<&str> = unit.split('\n').collect();
                let mut err: Result<(), String> = Ok(());
                for (idx, ln) in unit_lines.iter().enumerate() {
                    let row_before = {
                        let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                        rt.vt.abs_cursor_row()
                    };
                    let line_wire = format!("{}\r", ln);
                    if let Err(e) = sess.write_raw(line_wire.as_bytes()) {
                        err = Err(e);
                        break;
                    }
                    if idx + 1 < unit_lines.len() {
                        let deadline = Instant::now() + Duration::from_millis(160);
                        while Instant::now() < deadline {
                            std::thread::sleep(Duration::from_millis(15));
                            let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                            if !rt.alive || rt.vt.abs_cursor_row() > row_before {
                                break;
                            }
                        }
                    }
                }
                err
            } else {
                let wire = format!("{}\r", unit.replace('\n', "\r"));
                sess.write_raw(wire.as_bytes())
            };
            if let Err(e) = write_res {
                let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(repl) = rt.repl.as_mut() {
                    repl.running = None;
                }
                return Err(e);
            }
            outcome = self.wait_repl_settle(&sess, session_id, exec_id, step_abs, &step_line, &primary, cancel_flag);
            if outcome != ReplSettle::Complete {
                break;
            }
        }

        // Collect the statement output from the VT grid
        let result = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let nonces = rt.all_nonces();
            let cur_abs = rt.vt.abs_cursor_row();
            let cur_line = rt.vt.current_cursor_line_plain();
            let (cols, rows) = (rt.vt.cols, rt.vt.rows);
            let run = rt.repl.as_ref().and_then(|r| r.running.clone());
            let lines: Vec<LogicalLine> = rt
                .vt
                .extract_logical_lines_since(start_abs)
                .into_iter()
                .filter(|l| outcome == ReplSettle::Exited || !(l.start_abs_row <= cur_abs && cur_abs <= l.end_abs_row))
                .collect();
            let lines = if paced {
                lines
            } else {
                strip_statement_echo(lines, &prompt_at_submit, &body, &primary)
            };
            let (mut colored, _) = build_clean_output(&lines, &nonces, true);
            let mut plain = strip_ansi_simple(&colored);
            let mut pager_partial = false;
            let body_trim_lower = body.trim().to_ascii_lowercase();
            let is_editor_or_escape = body_trim_lower.starts_with("\\e")
                || body_trim_lower.starts_with("\\!")
                || body_trim_lower == "ed"
                || body_trim_lower.starts_with("ed ")
                || body_trim_lower == "edit"
                || body_trim_lower.starts_with("edit ");
            if let Some(ref r) = run {
                if r.saw_alt && !is_editor_or_escape && !r.alt_chunks.is_empty() {
                    let primary_lines = plain.lines().filter(|l| !l.trim().is_empty()).count();
                    if primary_lines <= 4 {
                        let viewed = merge_pager_snapshots(&r.alt_chunks, cols, rows);
                        let viewed_lines = viewed.lines().filter(|l| !l.trim().is_empty()).count();
                        if !viewed.trim().is_empty() && viewed_lines > primary_lines {
                            if plain.trim().is_empty() {
                                colored = viewed.clone();
                                plain = viewed;
                            } else {
                                // Preserve any post-pager footer printed to primary screen
                                // (e.g. MySQL `120 rows in set (0.010 sec)` after GNU `less` exits).
                                colored = format!("{}\n{}", viewed, colored.trim_start_matches('\n'));
                                plain = format!("{}\n{}", viewed, plain.trim_start_matches('\n'));
                            }
                            pager_partial = true;
                        }
                    }
                }
            }
            let parsed_dialect = crate::repl_dialect::ReplDialect::from_str(&dialect)
                .unwrap_or(crate::repl_dialect::ReplDialect::Generic);
            let error_line = crate::repl_dialect::detect_statement_error(parsed_dialect, &plain);
            let (rows_n, elapsed) = crate::repl_dialect::summarize_statement_result(&plain).unwrap_or((None, None));
            let cancelled = run.as_ref().map_or(false, |r| r.cancel_requested);

            if let Some(repl) = rt.repl.as_mut() {
                repl.running = None;
                repl.in_continuation = outcome == ReplSettle::Continuation;
                if outcome == ReplSettle::Complete {
                    let trimmed = cur_line.trim();
                    if !trimmed.is_empty() && !is_repl_continuation_prompt(&cur_line, &repl.primary_prompt) {
                        repl.primary_prompt = cur_line.clone();
                    }
                }
                repl.last_stmt_end_abs_row = if outcome == ReplSettle::Exited { usize::MAX } else { cur_abs };
            }
            ReplStatementResult {
                exec_id: exec_id.to_string(),
                stdout: colored,
                stdout_plain: plain,
                error_line,
                rows: rows_n,
                elapsed,
                prompt_after: cur_line.trim_end().to_string(),
                continuation: outcome == ReplSettle::Continuation,
                repl_exited: outcome == ReplSettle::Exited,
                pager_partial,
                cancelled,
                duration_ms: started.elapsed().as_millis() as u64,
                dialect: dialect.clone(),
            }
        };
        sess.apply_pending_pty_resize();
        let _ = sess.app.emit(
            "unified-pty-repl-stmt",
            UnifiedReplStmtEvent {
                session_id: session_id.to_string(),
                exec_id: exec_id.to_string(),
                origin: origin.to_string(),
                statement: body,
                prompt: prompt_at_submit.trim_end().to_string(),
                phase: "completed".to_string(),
                result: Some(result.clone()),
            },
        );
        Ok(result)
    }

    /// Waits (without any hard time cap) until a submitted REPL statement settles at a primary prompt,
    /// a continuation prompt, or the REPL exits; streams live output to the statement block meanwhile.
    #[allow(clippy::too_many_arguments)]
    fn wait_repl_settle(
        &self,
        sess: &Arc<UnifiedPtySession>,
        session_id: &str,
        exec_id: &str,
        step_abs: usize,
        step_line: &str,
        primary_at_submit: &str,
        cancel_flag: Option<&AtomicBool>,
    ) -> ReplSettle {
        let mut saw_output = false;
        let mut cancel_sent_at: Option<Instant> = None;
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        let mut last_out = String::new();
        let mut last_waiting = false;
        loop {
            std::thread::sleep(Duration::from_millis(40));
            let external_cancel = cancel_flag.map_or(false, |c| c.load(Ordering::Relaxed));
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !rt.alive || rt.active_cmd.phase == ActiveCmdPhase::Idle || rt.repl.is_none() {
                return ReplSettle::Exited;
            }
            let (run_cancel, start_abs, prompt_at_submit, stmt_text, primary) = {
                let Some(repl) = rt.repl.as_ref() else {
                    return ReplSettle::Exited;
                };
                let run = repl.running.as_ref();
                (
                    run.map_or(false, |r| r.cancel_requested),
                    run.map_or(step_abs, |r| r.start_abs),
                    run.map(|r| r.prompt_at_submit.clone()).unwrap_or_default(),
                    run.map(|r| r.statement.clone()).unwrap_or_default(),
                    if repl.primary_prompt.is_empty() { primary_at_submit.to_string() } else { repl.primary_prompt.clone() },
                )
            };
            if (external_cancel || run_cancel) && cancel_sent_at.is_none() {
                if let Some(run) = rt.repl.as_mut().and_then(|r| r.running.as_mut()) {
                    run.cancel_requested = true;
                }
                drop(rt);
                let _ = sess.write_raw(b"\x03");
                cancel_sent_at = Some(Instant::now());
                continue;
            }
            let canvas_view = rt.repl.as_ref().map_or(false, |r| r.mode == ReplViewMode::Canvas);
            if rt.vt.in_alt_screen || (rt.in_native_canvas && !canvas_view) {
                // Pager / editor excursion (`less`, `\e`): the canvas shows it; keep waiting.
                // (In the user-chosen Canvas view the primary buffer is still parsed, so prompts settle.)
                saw_output = true;
                continue;
            }
            let cur_abs = rt.vt.abs_cursor_row();
            let cur_line = rt.vt.current_cursor_line_plain();
            if cur_abs > step_abs || cur_line != step_line {
                saw_output = true;
            }
            let idle_ms = rt.active_cmd.last_output_at.elapsed().as_millis();

            // Classify the cursor line once the statement produced a new row
            let mut waiting = false;
            let mut settled: Option<ReplSettle> = None;
            if saw_output && cur_abs > step_abs {
                let Some(repl) = rt.repl.as_ref() else {
                    return ReplSettle::Exited;
                };
                if is_repl_continuation_prompt(&cur_line, &primary) {
                    if idle_ms >= 150 {
                        settled = Some(ReplSettle::Continuation);
                    }
                } else if line_looks_like_password_prompt(&cur_line)
                    || cur_line.contains("[y/N]")
                    || cur_line.contains("[Y/n]")
                    || cur_line.contains("(y/n)")
                    || cur_line.contains("(yes/no)")
                {
                    waiting = idle_ms >= 250;
                } else if looks_like_primary_pager_prompt(&cur_line) {
                    waiting = idle_ms >= 200;
                } else if !repl.is_shell_fallback
                    && !looks_like_strict_posix_prompt(&primary)
                    && looks_like_strict_posix_prompt(&cur_line)
                {
                    // Escape shell spawned from inside a DB/language REPL (e.g. `psql` `\! sh` or
                    // `mysql` `\! bash`): keep waiting in inline passthrough mode until the user
                    // exits the escape shell back to the REPL prompt.
                    waiting = idle_ms >= 200;
                } else if classify_idle_cursor_line(&cur_line, "") == IdleCursorKind::ReplPrompt {
                    if idle_ms >= 150 {
                        settled = Some(ReplSettle::Complete);
                    }
                } else if repl.is_shell_fallback && looks_like_strict_posix_prompt(&cur_line) {
                    if idle_ms >= 150 {
                        settled = Some(ReplSettle::Complete);
                    }
                } else if looks_like_loose_repl_prompt(&cur_line) {
                    if idle_ms >= 400 {
                        settled = Some(ReplSettle::Complete);
                    }
                } else if !cur_line.trim().is_empty() && idle_ms >= 480 {
                    // Any other idle incomplete line (`Name: `, custom question) waits for inline input
                    waiting = true;
                }
            }
            if let Some(s) = settled {
                return s;
            }
            // After a cancel, give the REPL a moment to repaint its prompt, then stop waiting
            if let Some(at) = cancel_sent_at {
                if at.elapsed() >= Duration::from_secs(5) {
                    return ReplSettle::Complete;
                }
            }
            rt.active_cmd.waiting_for_input = waiting;

            // Live stream into the statement block (~16 fps)
            if last_emit.elapsed() >= Duration::from_millis(60) {
                let nonces = rt.all_nonces();
                let lines: Vec<LogicalLine> = rt.vt.extract_logical_lines_since(start_abs);
                let lines = strip_statement_echo(lines, &prompt_at_submit, &stmt_text, &primary);
                let (out, active_line) = build_clean_output(&lines, &nonces, false);
                if out != last_out || waiting != last_waiting {
                    last_out = out.clone();
                    last_waiting = waiting;
                    let upd = UnifiedStreamUpdate {
                        session_id: session_id.to_string(),
                        execution_id: exec_id.to_string(),
                        output: truncate_tail_utf8(&out, STREAM_SNAPSHOT_MAX_BYTES),
                        is_password_hint: line_looks_like_password_prompt(&cur_line),
                        active_line,
                        waiting_for_input: waiting,
                    };
                    drop(rt);
                    let _ = sess.app.emit("unified-pty-stream", upd);
                }
                last_emit = Instant::now();
            }
        }
    }
}
