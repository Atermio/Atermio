//! Pure I/O-free PTY Session State Machine (`pty_core`).
//!
//! Zero dependencies on `tauri::AppHandle`, `tauri::Emitter`, or `portable_pty`.
//! Holds shell nesting stack, active command lifecycle, OSC 133 / nonce framing state,
//! Smart REPL session tracking, and monotonic canvas-epoch transitions so the core
//! state machine can be replayed and tested deterministically without an OS PTY.

use std::time::Instant;

use super::conpty::ConptyCursor;
use super::output_clean::{
    build_clean_output, build_welcome_banner, extract_post_fullscreen_status_tail,
};
use super::protocol::{detect_explicit_osc133_shell_banner, is_osc133_shell_launcher};
use super::types::{
    next_canvas_epoch, ReplViewMode, ShellKind, UnifiedCommandResult, UnifiedReplEvent,
    UnifiedSessionInfo, UnifiedSessionStateEvent, UnifiedShellFrameInfo,
};
use super::vt::{LogicalLine, OscNativeSignal, OscSignalEvent, VtGrid};

#[derive(Debug, Clone)]
pub(super) struct ShellFrame {
    pub(super) nonce: String,
    pub(super) shell_kind: ShellKind,
    pub(super) cwd: String,
    pub(super) hostname: String,
    pub(super) user: String,
    pub(super) os_name: String,
    pub(super) os_kernel: String,
    pub(super) prompt: String,
    pub(super) is_local: bool,
    /// True when this frame uses native `OSC 133;A/B/C/D` (e.g. `fish`, `nushell`, Starship-only
    /// unhooked shells) instead of our `__AITM_<nonce>` hook. Hooked frames (`false`) strictly
    /// ignore native `OSC 133;C/D` so foreign Starship/WezTerm hooks never race `__AITM_` markers.
    pub(super) native_osc133: bool,
    /// Highest consumed `C` sequence ID on this shell frame (prevents ConPTY repaint replay)
    pub(super) last_c_seq: u64,
    /// Highest consumed `D` sequence ID on this shell frame (prevents ConPTY repaint replay)
    pub(super) last_d_seq: u64,
}

impl ShellFrame {
    pub(super) fn host_key(&self) -> String {
        let u = if self.user.is_empty() { "user" } else { self.user.as_str() };
        let h = if self.hostname.is_empty() { "localhost" } else { self.hostname.as_str() };
        if self.is_local {
            format!("local:{}@{}", u, h)
        } else {
            format!("{}@{}", u, h)
        }
    }

    pub(super) fn to_info(&self, depth: usize) -> UnifiedShellFrameInfo {
        UnifiedShellFrameInfo {
            depth,
            host_key: self.host_key(),
            user: self.user.clone(),
            hostname: self.hostname.clone(),
            cwd: self.cwd.clone(),
            os_name: self.os_name.clone(),
            os_kernel: self.os_kernel.clone(),
            shell_kind: self.shell_kind.as_str().to_string(),
            prompt: self.prompt.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum ActiveCmdPhase {
    Idle,
    /// Command written to PTY; awaiting `C` marker (or early `D` on syntax error / Ctrl+C)
    PendingStart,
    /// `C` marker received; streaming command output until `D` marker arrives
    Running,
}

pub(super) struct ActiveCommandState {
    pub(super) phase: ActiveCmdPhase,
    pub(super) exec_id: String,
    pub(super) raw_command: String,
    /// Absolute VT row right when `run_command` started writing (used if `C` is skipped on syntax error)
    pub(super) sent_abs_row: usize,
    /// Absolute VT row strictly AFTER the `C` marker line
    pub(super) output_start_abs_row: usize,
    pub(super) cancel_requested: bool,
    /// Number of Ctrl+C / interrupt requests delivered to this active command
    pub(super) cancel_attempts: u32,
    /// Timestamp of the first Ctrl+C attempt on this command (used to escalate repeated Ctrl+C on Windows ConPTY)
    pub(super) first_cancel_at: Option<Instant>,
    /// True once this command entered Alt-Screen or NativeCanvas interactively
    pub(super) used_interactive_canvas: bool,
    /// True once this command entered Alt-Screen (`CSI ?1049h`/`?1047h`/`?47h`), preventing
    /// post-`CSI ?1049l` ConPTY screen-restore repaints from re-promoting it into `NativeCanvas`
    /// while the CLI process finishes shutting down (`agy`, `codex`, `claude`).
    pub(super) entered_alt_screen: bool,
    /// True when promoted via Primary-Buffer 2D TUI signals (`top`, `claude`, `fzf --height`, etc.),
    /// distinct from line-oriented REPLs (`python`, `sqlite3`, `mysql`, `telnet`).
    pub(super) promoted_primary_tui: bool,
    /// True when the promoted primary-buffer TUI cleared/took over the full screen (`top` emitting
    /// `CSI 2J` or row-0 full redraw), vs inline primary-buffer TUIs (`claude` on Windows ConPTY)
    /// that draw incrementally at the current viewport row and must never drop ConPTY resize diffs.
    pub(super) promoted_fullscreen_tui: bool,
    /// True once a promoted full-screen primary-buffer TUI has actually cleared or painted its
    /// opening frame into `rt.vt`, so `rt.vt.render_viewport_ansi()` holds live TUI rows rather
    /// than the preceding shell prompt.
    pub(super) fullscreen_tui_drew_frame: bool,
    /// True when promoted into `NativeCanvas` as a line-oriented interactive REPL (`sqlplus`, `mysql`,
    /// `psql`, `python`, `gdb`, `telnet`, etc.) that does NOT emit full-screen SIGWINCH redraws, so
    /// Windows ConPTY OS resizes are deferred until exiting the REPL (while `xterm.js` reflows locally).
    pub(super) promoted_repl: bool,
    /// True if the running command enabled DECCKM Application Cursor Keys (`CSI ?1h`, e.g. `libedit`/`mysql`)
    /// before entering `NativeCanvas`, so the seed replays `\x1b[?1h` without injecting screen clears.
    pub(super) saw_app_cursor_keys: bool,
    /// True if the running command enabled Bracketed Paste (`CSI ?2004h`, e.g. GNU Readline)
    /// before entering `NativeCanvas`, so the seed replays `\x1b[?2004h` without injecting screen clears.
    pub(super) saw_bracketed_paste: bool,
    /// 0-based viewport `(row, col)` immediately after the `C` command-start marker (byte 0 of
    /// `cmd_raw_since_start`) so replaying `cmd_raw_since_start` into `xterm.js` starts at the exact
    /// same ConPTY framebuffer coordinate instead of forcing row 0 and desynchronizing `CSI r;c H` diffs.
    pub(super) cmd_start_vp_row: usize,
    pub(super) cmd_start_vp_col: usize,
    /// Absolute VT row floor past the last 2D TUI frame so exiting primary-buffer TUIs like `top`
    /// do not dump stacked screen-buffer frames into the completed Block Stream card.
    pub(super) tui_suppress_until_abs_row: usize,
    /// True when Atermio itself prefixed this wire command with a pre-start screen clear
    /// (`[Console]::Clear(); __ait_c; ...`), so `PendingStart` must ignore that clear's VT signals.
    pub(super) has_pre_clear: bool,
    /// Suppresses UI stream events when running internal background queries (e.g. reading host history)
    pub(super) silent_internal: bool,
    /// Last timestamp when new post-`C` PTY output bytes or user stdin arrived
    pub(super) last_output_at: Instant,
    /// True when the running process has paused silently on an incomplete cursor line waiting for stdin
    pub(super) waiting_for_input: bool,
    /// Last live stream output & waiting flag emitted across reader/flush threads (prevents duplicate IPC churn)
    pub(super) last_emitted_stream_out: String,
    pub(super) last_emitted_waiting: bool,
    /// Set true when the user manually folds `NativeCanvas` back to Block Stream so auto-REPL promotion
    /// never fights the user for the remainder of this command
    pub(super) user_left_native_canvas: bool,
    /// Launcher-derived plan for injecting the shell Hook at runtime once a POSIX prompt appears
    /// (`docker run -it img`, `vagrant ssh`, failed nested loader rescue, ...)
    pub(super) deferred_hook: DeferredHook,
    /// True once a runtime Hook injection (or inspection / offer) was attempted for this command
    pub(super) runtime_hook_attempted: bool,
    /// Absolute VT row where Atermio typed the runtime Hook bootstrap line (trimmed from the block)
    pub(super) hook_injected_at_abs: Option<usize>,
    /// When the runtime Hook was injected (READY timeout -> generic shell-as-REPL fallback)
    pub(super) hook_injected_at: Option<Instant>,
    /// Runtime Hook could not be installed (no base64 / exotic shell): segment by prompt instead
    pub(super) hook_failed: bool,
    /// First time only "soft" TUI capability flags (`?1004h` focus / Kitty keyboard) were seen; the
    /// command is promoted to a 2D canvas only if real 2D drawing follows within a short window
    pub(super) soft_tui_since: Option<Instant>,
    pub(super) started_at: Instant,
    pub(super) completed: Option<UnifiedCommandResult>,
}

impl Default for ActiveCommandState {
    fn default() -> Self {
        Self {
            phase: ActiveCmdPhase::Idle,
            exec_id: String::new(),
            raw_command: String::new(),
            sent_abs_row: 0,
            output_start_abs_row: 0,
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
            cmd_start_vp_row: 0,
            cmd_start_vp_col: 0,
            tui_suppress_until_abs_row: 0,
            has_pre_clear: false,
            silent_internal: false,
            last_output_at: Instant::now(),
            waiting_for_input: false,
            last_emitted_stream_out: String::new(),
            last_emitted_waiting: false,
            user_left_native_canvas: false,
            deferred_hook: DeferredHook::None,
            runtime_hook_attempted: false,
            hook_injected_at_abs: None,
            hook_injected_at: None,
            hook_failed: false,
            soft_tui_since: None,
            started_at: Instant::now(),
            completed: None,
        }
    }
}

/// Runtime (post-launch) shell Hook injection plan for launchers that cannot be rewritten safely.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum DeferredHook {
    None,
    /// The launcher semantically always ends in an interactive POSIX shell (`vagrant ssh`, `distrobox enter`)
    Deterministic,
    /// Must confirm out-of-band (`docker image inspect` / `docker inspect`) that the target runs a shell
    Inspect { engine: String, target: String, is_image: bool },
    /// Non-deterministic (e.g. `telnet` login): never auto-write, only offer a one-click chip
    Offer,
}

/// A statement currently executing inside the foreground REPL.
#[derive(Debug, Clone)]
#[allow(dead_code)]
pub(super) struct ReplStmtRun {
    pub(super) exec_id: String,
    /// Absolute VT row of the prompt line the statement was submitted on
    pub(super) start_abs: usize,
    pub(super) prompt_at_submit: String,
    pub(super) statement: String,
    pub(super) started_at: Instant,
    /// Raw Alt-Screen pager chunks observed while this statement ran (for viewed-page backfill)
    pub(super) alt_chunks: Vec<String>,
    pub(super) alt_chunks_bytes: usize,
    pub(super) saw_alt: bool,
    /// User / AI requested cancellation (Ctrl+C written into the REPL)
    pub(super) cancel_requested: bool,
}

/// Smart REPL session state (mysql / psql / sqlplus / redis-cli / python / ...), layered on top of the
/// still-running outer launcher command.
#[derive(Debug, Clone)]
pub(super) struct ReplSession {
    pub(super) mode: ReplViewMode,
    pub(super) dialect: String,
    pub(super) launch_command: String,
    pub(super) program_key: String,
    pub(super) primary_prompt: String,
    /// Absolute row of the first REPL prompt (outer block keeps only rows above it as the banner)
    pub(super) banner_end_abs_row: usize,
    /// Absolute row of the prompt line after the last completed statement
    pub(super) last_stmt_end_abs_row: usize,
    pub(super) banner_version: Option<String>,
    /// Generic fallback for unhookable shells: segment by the shell prompt
    pub(super) is_shell_fallback: bool,
    pub(super) running: Option<ReplStmtRun>,
    /// Statement left unfinished at a continuation prompt (`->`, `...`)
    pub(super) in_continuation: bool,
    /// Absolute row where the canvas view was entered (archived as a raw block when returning to Blocks)
    pub(super) canvas_entered_abs: Option<usize>,
}

/// Builds a seamless linear `xterm.js` seed for same-PTY `NativeCanvas` promotion of line-oriented
/// REPLs (`mysql`, `sqlplus`, `psql`, `python`, `telnet`) starting at `start_abs_row`.
/// Emits continuous lines right after `initialHistory` (zero blank gap, preserving exact trailing
/// spaces on the active prompt row and stripping `__AITM_` / wrapped protocol tails) and restores
/// `?1h` / `?2004h` input modes.
pub(super) fn build_native_canvas_seed_from(rt: &SessionRuntime, start_abs_row: usize) -> String {
    let nonces = rt.all_nonces();
    let lines = rt.vt.extract_logical_lines_since(start_abs_row);
    // Trim trailing blank rows (`true`) so the seed always ends directly on the active prompt line
    // (`mysql>`, `SQL>`, `>>>`) before appending exact trailing spaces — keeping the cursor on the prompt row!
    let (clean, _) = build_clean_output(&lines, &nonces, true);
    let mut seed = String::new();
    if rt.active_cmd.saw_app_cursor_keys {
        seed.push_str("\x1b[?1h");
    }
    if rt.active_cmd.saw_bracketed_paste {
        seed.push_str("\x1b[?2004h");
    }
    seed.push_str(&clean.replace('\n', "\r\n"));
    let cur_plain = rt.vt.current_cursor_line_plain();
    let trailing_spaces = cur_plain
        .len()
        .saturating_sub(cur_plain.trim_end_matches(' ').len());
    if trailing_spaces > 0 && !cur_plain.trim().is_empty() {
        for _ in 0..trailing_spaces {
            seed.push(' ');
        }
    }
    seed
}

pub(super) fn build_native_canvas_seed(rt: &SessionRuntime) -> String {
    build_native_canvas_seed_from(rt, rt.active_cmd.output_start_abs_row)
}

#[derive(Debug, Clone)]
pub(super) struct PendingNativeCanvas {
    pub(super) allow_hook_inject: bool,
    /// When true (e.g. `telnet`), defer jumping into NativeCanvas until remote connection/banner/prompt
    /// arrives so `command not found`, PackageKit prompts, `Trying...`, or `Connection refused` stay cleanly in block stream.
    pub(super) require_connected_signal: bool,
    pub(super) started_at: Instant,
}

pub(super) struct SessionRuntime {
    pub(super) vt: VtGrid,
    pub(super) alive: bool,
    pub(super) ready_info: Option<UnifiedSessionInfo>,
    pub(super) boot_error: Option<String>,
    pub(super) detected_switch: bool,
    /// True when SSH login paused in `NativeCanvas` on an interactive `.profile`/ERP/bastion menu
    /// before injecting the root POSIX hook; once the user clicks "Enable Smart Blocks", the
    /// incoming `READY` frame replaces `shell_stack[0]` cleanly at depth 0.
    pub(super) root_hook_pending: bool,
    /// When true on a `root_hook_pending` login-menu SSH session, automatically inject the POSIX hook
    /// once the user submits a menu choice and a genuine post-menu shell prompt settles cleanly.
    pub(super) auto_hook_after_menu: bool,
    /// Set once the user submits a line (`\r`/`\n`) to an interactive login menu while `root_hook_pending`.
    pub(super) login_menu_submitted: bool,
    /// Monotonic generation bumped on output or user stdin while `root_hook_pending` to debounce auto-hook.
    pub(super) auto_hook_gen: u64,
    /// Concurrency guard preventing duplicate/interleaved manual + auto bootstrap chunk streams.
    pub(super) hook_inject_in_progress: bool,
    /// Pre-hook live prompt captured from the cursor row on `root_hook_pending` login-menu SSH sessions
    /// (e.g. `<toptst:/u1/toptst>`) as a fallback if `$PS1` in the remote shell is empty.
    pub(super) pre_hook_prompt_hint: String,
    /// Exact Windows ConPTY viewport cursor tracker (updated even across dropped resize repaints)
    /// used to relativize absolute `CUP`/`VPA` moves in line-oriented Smart REPL `NativeCanvas` views.
    pub(super) conpty_cursor: ConptyCursor,
    /// First `VtGrid` absolute row eligible for unsolicited background output capture while `Idle`.
    pub(super) idle_async_start_abs_row: usize,
    /// End row (`end_abs_row + 1`) of the currently emitted idle async burst.
    pub(super) idle_async_committed_end_row: usize,
    /// Active burst block ID for grouping multi-chunk background output (e.g. GUI timeout errors).
    pub(super) idle_async_burst_id: Option<String>,
    /// Last emitted output string for the active idle async burst (deduplication).
    pub(super) idle_async_last_emitted: String,
    /// Timestamp of the last chunk emitted in the active idle async burst.
    pub(super) idle_async_last_at: Instant,
    /// Monotonic counter for generating unique idle async block IDs.
    pub(super) idle_async_seq: u64,
    pub(super) cwd: String,
    pub(super) hostname: String,
    pub(super) user: String,
    pub(super) os_name: String,
    pub(super) os_kernel: String,
    pub(super) prompt: String,
    pub(super) shell_kind: ShellKind,
    /// Stack of active shell integration frames (root at index 0; nested `su`/`sudo`/`ssh`/`docker` pushed above)
    pub(super) shell_stack: Vec<ShellFrame>,
    /// Nonce attached to the launch-time nested loader currently starting (cleared on READY or command exit)
    pub(super) pending_nest_nonce: Option<String>,
    /// True when `pending_nest_nonce` replaces the current shell frame in-place (`exec zsh -l`,
    /// `exec bash -l`, or in-place unhooked-shell recovery) rather than pushing a nested child level.
    pub(super) pending_nest_replace: bool,
    /// True when the same-PTY embedded `xterm.js` canvas is active for an unhookable interactive CLI (`telnet`/`mysql`/`python`/manual)
    pub(super) in_native_canvas: bool,
    /// Deferred NativeCanvas activation waiting for confirmation that the CLI actually started/connected
    pub(super) pending_native_canvas: Option<PendingNativeCanvas>,
    pub(super) active_cmd: ActiveCommandState,
    /// Tracks highest logical line end_abs_row already scanned for protocol markers
    pub(super) last_marker_scan_row: usize,
    /// Rolling recent raw output buffer before READY (for welcome banner & switch detection)
    pub(super) pre_ready_plain: String,
    /// True if genuine 2D / full-screen TUI signals (alt-screen, persistent hidden cursor,
    /// DECCKM `?1h`, mouse/sync mode, or reverse-video selection bar) arrived before READY.
    pub(super) pre_ready_saw_tui: bool,
    /// Rolling recent raw bytes since entering alt-screen or native canvas for zero-flicker xterm handoff
    pub(super) alt_screen_buf: String,
    /// Monotonically increasing sequence counter for `alt_screen_buf` chunks to prevent duplicate hydration in xterm.js
    pub(super) alt_screen_seq: u64,
    /// Monotonically increasing epoch incremented on every interactive canvas enter/leave transition
    pub(super) canvas_epoch: u64,
    /// Rolling raw PTY bytes captured since the active command's `C` marker so dynamic protocol-driven
    /// promotion to `NativeCanvas` (e.g. `top`, `claude`, `codex`, `gemini`) seeds the entire opening TUI frame cleanly.
    pub(super) cmd_raw_since_start: String,
    /// Timestamp of the last PTY resize (used to ignore transient ConPTY resize repaints when checking cursor-up jumps)
    pub(super) last_resize_at: Instant,
    /// Brief deadline after resizing an active line-oriented REPL (`sqlplus`, `mysql`, `psql`, `python`)
    /// or manual raw shell during which Windows ConPTY's multi-chunk stale full-viewport buffer repaint
    /// (`CSI 1;1H` / `CSI H` / `CSI ?25l` + continuation chunks) is discarded so prior commands,
    /// base64 bootstrap lines, or `history -s` wrappers never leak into `xterm.js` or overwrite reflowed text.
    pub(super) drop_repl_resize_until: Option<Instant>,
    /// True once Chunk 1 of a Windows ConPTY resize repaint (`is_conpty_repl_resize_repaint`) has started
    /// inside `drop_repl_resize_until`, ensuring continuation chunks (Chunk 2..N without `CSI 1;1H`) are
    /// dropped atomically as part of the same repaint burst until deadline or user stdin.
    pub(super) in_conpty_repaint_burst: bool,
    /// Deferred `(cols, rows)` resize queued while an active line-oriented REPL (`promoted_repl`) is
    /// running on the primary buffer so toggling UI drawers / split panes never triggers Windows ConPTY
    /// full-viewport primary-buffer repaints or `SIGWINCH` `rl_redisplay()` cursor desyncs. Flushed
    /// automatically when leaving the REPL or entering Alternate Screen (`CSI ?1049h`).
    pub(super) pending_pty_resize: Option<(u16, u16)>,
    /// Set to true when a primary-buffer NativeCanvas TUI exits on Windows PowerShell ConPTY so the
    /// next block command clears ConPTY's internal screen buffer before `__ait_c`, preventing TUI repaint residue.
    pub(super) needs_ps_pre_clear: bool,
    /// Set when a Windows ConPTY child enabled Win32/VT input mode or was interrupted in raw mode,
    /// so console input mode (`ENABLE_PROCESSED_INPUT`, clearing `ENABLE_VIRTUAL_TERMINAL_INPUT`)
    /// is restored cleanly before the next command runs.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(super) needs_win_console_reset: bool,
    /// Paired with `needs_win_console_reset`: also flush stray unread `^C` / `^[[67;..._` records.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(super) needs_win_input_flush: bool,
    /// Active Smart REPL session layered on the running launcher command
    pub(super) repl: Option<ReplSession>,
    /// True once any native `OSC 133;A` or `133;B` prompt signal has been observed on this PTY
    pub(super) saw_native_osc133_prompt: bool,
    /// True once `OSC 133;B` (prompt end) has arrived (used for clean boot readiness)
    pub(super) saw_native_osc133_prompt_end: bool,
    /// Latest plain-text prompt line captured right at `OSC 133;B`
    pub(super) native_osc133_prompt_hint: String,
    /// Bounded rolling plain-text tail of raw PTY bytes (ANSI/CR/LF stripped) for VT-independent
    /// chunk-split alt-screen self-heal and fallback protocol marker recovery (`Ready` / `CommandEnd`).
    pub(super) raw_marker_tail: String,
    /// Set when `OSC 133;A` arrives while a non-native parent command is launching a nested OSC 133 shell
    pub(super) nested_osc133_saw_prompt_start: bool,
}

#[derive(Default)]
pub(super) struct Osc133ProcessOutcome {
    pub(super) emit_alt_transitions: Vec<(bool, &'static str, bool, bool, u64, Option<String>)>,
    pub(super) state_event: Option<UnifiedSessionStateEvent>,
    pub(super) repl_exit_event: Option<UnifiedReplEvent>,
    pub(super) flush_pending_resize: bool,
    pub(super) notify_waiters: bool,
}

impl SessionRuntime {
    /// Promotes the root frame (depth 0) into Native `OSC 133` Smart Block Stream mode for
    /// non-POSIX / unhooked shells (`fish`, `nushell`, or Starship/WezTerm shells where POSIX
    /// bootstrap is unsupported), avoiding any degradation to raw canvas or legacy fallback.
    pub(super) fn promote_root_to_native_osc133(
        &mut self,
        session_id: &str,
        kind: ShellKind,
        default_host: &str,
        default_user: &str,
        default_os: &str,
        nonce: &str,
        is_local: bool,
    ) -> UnifiedSessionInfo {
        let host = if !self.hostname.is_empty() {
            self.hostname.clone()
        } else {
            default_host.to_string()
        };
        let user = if !self.user.is_empty() {
            self.user.clone()
        } else {
            default_user.to_string()
        };
        let cwd = if self.cwd.is_empty() {
            "~".to_string()
        } else {
            self.cwd.clone()
        };
        let os_name = if !self.os_name.is_empty() {
            self.os_name.clone()
        } else {
            default_os.to_string()
        };
        let raw_prompt = if !self.native_osc133_prompt_hint.is_empty() {
            self.native_osc133_prompt_hint.clone()
        } else {
            self.vt.current_cursor_line_plain()
        };
        let prompt = raw_prompt.trim().to_string();
        let banner = build_welcome_banner(&self.pre_ready_plain, nonce)
            .lines()
            .filter(|ln| {
                let low = ln.trim().to_ascii_lowercase();
                !(low.contains("fish: unknown command")
                    || low.contains("fish: unsupported use of")
                    || low.contains("fish: expected a command")
                    || low.contains("unsupported use of '||'")
                    || low.contains("unsupported use of '&&'")
                    || low.contains("nu::parser::")
                    || low.contains("nu::shell::")
                    || low.starts_with("error: nu::"))
            })
            .collect::<Vec<_>>()
            .join("\n")
            .trim()
            .to_string();

        self.shell_kind = kind;
        self.cwd = cwd.clone();
        self.hostname = host.clone();
        self.user = user.clone();
        self.os_name = os_name.clone();
        self.prompt = prompt.clone();
        if let Some(root) = self.shell_stack.get_mut(0) {
            root.shell_kind = kind;
            root.native_osc133 = true;
            root.cwd = cwd.clone();
            root.hostname = host.clone();
            root.user = user.clone();
            root.os_name = os_name.clone();
            root.prompt = prompt.clone();
            root.is_local = is_local;
        }
        let info = UnifiedSessionInfo {
            session_id: session_id.to_string(),
            cwd,
            hostname: host,
            user,
            os_name,
            os_kernel: self.os_kernel.clone(),
            welcome_banner: banner,
            shell_kind: kind.as_str().to_string(),
            is_switch: false,
            prompt,
        };
        self.ready_info = Some(info.clone());
        let async_floor = self.vt.abs_cursor_row() + 1;
        self.idle_async_start_abs_row = async_floor;
        self.idle_async_committed_end_row = async_floor;
        self.idle_async_burst_id = None;
        self.idle_async_last_emitted.clear();
        info
    }

    /// Processes cursor-stamped native `OSC 133` events (`PromptStart`/`PromptEnd`/`CommandStart`/`CommandEnd`).
    ///
    /// **Coexistence invariant**: when the active top frame is a hooked POSIX/PowerShell frame
    /// (`native_osc133 == false`), native `CommandStart` and `CommandEnd` are strictly ignored so
    /// third-party Starship/WezTerm/Oh-My-Zsh `OSC 133` hooks never race `__AITM_<nonce>` markers.
    pub(super) fn process_native_osc133_events(
        &mut self,
        sid: &str,
        events: &[OscSignalEvent],
        was_native_before_chunk: bool,
        split_c_in_chunk: bool,
    ) -> Osc133ProcessOutcome {
        self.process_native_osc133_events_at(
            sid,
            events,
            was_native_before_chunk,
            split_c_in_chunk,
            Instant::now(),
        )
    }

    /// Clock-injectable deterministic native OSC 133 / OSC 7 state transition processor (zero OS I/O).
    pub(super) fn process_native_osc133_events_at(
        &mut self,
        sid: &str,
        events: &[OscSignalEvent],
        was_native_before_chunk: bool,
        split_c_in_chunk: bool,
        now: Instant,
    ) -> Osc133ProcessOutcome {
        let mut out = Osc133ProcessOutcome::default();
        if events.is_empty() {
            return out;
        }

        for ev in events {
            match &ev.signal {
                OscNativeSignal::PromptStart => {
                    self.saw_native_osc133_prompt = true;
                    if self.ready_info.is_none() {
                        out.notify_waiters = true;
                    }
                    let top_native = self.shell_stack.last().map_or(false, |f| f.native_osc133);
                    if !top_native
                        && self.active_cmd.phase == ActiveCmdPhase::Running
                        && !self.active_cmd.silent_internal
                        && self.pending_nest_nonce.is_none()
                        && is_osc133_shell_launcher(&self.active_cmd.raw_command).is_some()
                    {
                        self.nested_osc133_saw_prompt_start = true;
                    }
                }
                OscNativeSignal::PromptEnd => {
                    self.saw_native_osc133_prompt = true;
                    self.saw_native_osc133_prompt_end = true;
                    if let Some(ref p) = ev.line_prefix_plain {
                        let trimmed = p.trim();
                        if !trimmed.is_empty() {
                            self.native_osc133_prompt_hint = trimmed.to_string();
                        }
                    }
                    if self.ready_info.is_none() {
                        out.notify_waiters = true;
                    }

                    let top_native = self.shell_stack.last().map_or(false, |f| f.native_osc133);

                    // Nested OSC 133 shell promotion (`fish` / `nu` / `ssh` fallback launched inside a hooked shell)
                    if !top_native
                        && self.nested_osc133_saw_prompt_start
                        && self.active_cmd.phase == ActiveCmdPhase::Running
                        && !self.active_cmd.silent_internal
                        && self.pending_nest_nonce.is_none()
                    {
                        if let Some(launcher_kind) =
                            is_osc133_shell_launcher(&self.active_cmd.raw_command)
                        {
                            self.nested_osc133_saw_prompt_start = false;
                            let nonces_snapshot = self.all_nonces();
                            let extract_from = self.active_cmd.output_start_abs_row;
                            let banner_lines: Vec<LogicalLine> = self
                                .vt
                                .extract_logical_lines_since(extract_from)
                                .into_iter()
                                .filter(|row| row.end_abs_row < ev.logical_start_abs_row)
                                .collect();
                            let (raw_banner, _) =
                                build_clean_output(&banner_lines, &nonces_snapshot, true);
                            let detected_kind = detect_explicit_osc133_shell_banner(&raw_banner)
                                .unwrap_or(launcher_kind);
                            let prompt_str = self.native_osc133_prompt_hint.clone();
                            let parent_frame = self.shell_stack.last().cloned();
                            let new_frame = ShellFrame {
                                nonce: format!("osc133-{}", self.shell_stack.len()),
                                shell_kind: detected_kind,
                                cwd: self.cwd.clone(),
                                hostname: parent_frame
                                    .as_ref()
                                    .map(|f| f.hostname.clone())
                                    .unwrap_or_else(|| self.hostname.clone()),
                                user: parent_frame
                                    .as_ref()
                                    .map(|f| f.user.clone())
                                    .unwrap_or_else(|| self.user.clone()),
                                os_name: parent_frame
                                    .as_ref()
                                    .map(|f| f.os_name.clone())
                                    .unwrap_or_else(|| self.os_name.clone()),
                                os_kernel: parent_frame
                                    .as_ref()
                                    .map(|f| f.os_kernel.clone())
                                    .unwrap_or_else(|| self.os_kernel.clone()),
                                prompt: prompt_str.clone(),
                                is_local: parent_frame.as_ref().map_or(false, |f| f.is_local),
                                native_osc133: true,
                                last_c_seq: 0,
                                last_d_seq: 0,
                            };
                            self.shell_stack.push(new_frame);
                            self.shell_kind = detected_kind;
                            self.prompt = prompt_str;
                            self.pending_native_canvas = None;
                            if self.in_native_canvas {
                                self.in_native_canvas = false;
                                self.canvas_epoch = next_canvas_epoch();
                                self.alt_screen_buf.clear();
                                self.alt_screen_seq = 0;
                                self.vt.clear_below_cursor();
                                if self.pending_pty_resize.is_some() {
                                    out.flush_pending_resize = true;
                                }
                                out.emit_alt_transitions.push((
                                    false,
                                    "native",
                                    false,
                                    false,
                                    self.canvas_epoch,
                                    None,
                                ));
                            }
                            let duration_ms = self.active_cmd.started_at.elapsed().as_millis() as u64;
                            let host_key = self.active_host_key();
                            let nesting_depth = self.shell_stack.len().saturating_sub(1);
                            self.active_cmd.completed = Some(UnifiedCommandResult {
                                stdout: raw_banner.trim().to_string(),
                                stderr: String::new(),
                                exit_code: 0,
                                duration_ms,
                                cwd: if self.cwd.is_empty() {
                                    None
                                } else {
                                    Some(self.cwd.clone())
                                },
                                hostname: if self.hostname.is_empty() {
                                    None
                                } else {
                                    Some(self.hostname.clone())
                                },
                                user: if self.user.is_empty() {
                                    None
                                } else {
                                    Some(self.user.clone())
                                },
                                os_name: if self.os_name.is_empty() {
                                    None
                                } else {
                                    Some(self.os_name.clone())
                                },
                                host_key: Some(host_key),
                                nesting_depth,
                                used_interactive_canvas: self.active_cmd.used_interactive_canvas,
                                prompt: Some(self.prompt.clone()),
                            });
                            self.active_cmd.phase = ActiveCmdPhase::Idle;
                            self.cmd_raw_since_start.clear();
                            let async_floor = (ev.abs_row + 1).max(self.vt.abs_cursor_row());
                            self.idle_async_start_abs_row = async_floor;
                            self.idle_async_committed_end_row = async_floor;
                            self.idle_async_burst_id = None;
                            self.idle_async_last_emitted.clear();
                            out.state_event = Some(self.state_snapshot(sid));
                            out.notify_waiters = true;
                            continue;
                        }
                    }

                    if top_native {
                        let prompt_str = self.native_osc133_prompt_hint.clone();
                        if !prompt_str.is_empty() && self.prompt != prompt_str {
                            self.prompt = prompt_str.clone();
                            if let Some(top) = self.shell_stack.last_mut() {
                                top.prompt = prompt_str;
                            }
                            if self.active_cmd.phase == ActiveCmdPhase::Idle {
                                out.state_event = Some(self.state_snapshot(sid));
                            }
                        }
                        // Safety valve: if the user hit Ctrl+C and the shell returned to prompt
                        // (`133;B`) without emitting `133;D`, resolve the cancelled command cleanly.
                        if self.active_cmd.phase != ActiveCmdPhase::Idle
                            && self.active_cmd.cancel_requested
                        {
                            self.complete_native_osc133_command(
                                sid,
                                130,
                                ev.logical_start_abs_row,
                                0,
                                None,
                                was_native_before_chunk,
                                &mut out,
                            );
                        }
                    }
                }
                OscNativeSignal::CommandStart => {
                    let top_native = self.shell_stack.last().map_or(false, |f| f.native_osc133);
                    if !top_native || self.ready_info.is_none() {
                        continue;
                    }
                    if self.active_cmd.phase == ActiveCmdPhase::PendingStart {
                        self.active_cmd.phase = ActiveCmdPhase::Running;
                        self.active_cmd.output_start_abs_row = if ev.cursor_col == 0 {
                            ev.abs_row
                        } else {
                            ev.abs_row + 1
                        };
                        self.active_cmd.last_output_at = now;
                        self.active_cmd.waiting_for_input = false;
                        self.cmd_raw_since_start.clear();
                        if !split_c_in_chunk {
                            self.vt.clear_pending_home_draw();
                            self.active_cmd.cmd_start_vp_row = self.vt.cursor_row;
                            self.active_cmd.cmd_start_vp_col = self.vt.cursor_col;
                        }
                        if !self.active_cmd.silent_internal {
                            out.state_event = Some(self.state_snapshot(sid));
                        }
                    }
                }
                OscNativeSignal::CommandEnd(exit_code) => {
                    let top_native = self.shell_stack.last().map_or(false, |f| f.native_osc133);
                    if !top_native || self.ready_info.is_none() {
                        continue;
                    }
                    if self.active_cmd.phase != ActiveCmdPhase::Idle {
                        self.complete_native_osc133_command(
                            sid,
                            *exit_code,
                            ev.logical_start_abs_row,
                            ev.cursor_col,
                            ev.line_prefix_colored.as_deref(),
                            was_native_before_chunk,
                            &mut out,
                        );
                    }
                }
                OscNativeSignal::Cwd(_) => {}
            }
        }

        out
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn complete_native_osc133_command(
        &mut self,
        sid: &str,
        exit_code: i32,
        d_logical_start_abs_row: usize,
        d_cursor_col: usize,
        partial_tail_colored: Option<&str>,
        was_native_before_d: bool,
        out: &mut Osc133ProcessOutcome,
    ) {
        let nonces_snapshot = self.all_nonces();
        self.pending_native_canvas = None;
        self.drop_repl_resize_until = None;
        self.in_conpty_repaint_burst = false;
        self.cmd_raw_since_start.clear();

        if self.in_native_canvas {
            self.in_native_canvas = false;
            self.canvas_epoch = next_canvas_epoch();
            self.alt_screen_buf.clear();
            self.alt_screen_seq = 0;
            self.vt.clear_below_cursor();
            if self.pending_pty_resize.is_some() {
                out.flush_pending_resize = true;
            }
            out.emit_alt_transitions.push((
                false,
                "native",
                false,
                false,
                self.canvas_epoch,
                None,
            ));
        }

        let was_silent = self.active_cmd.silent_internal;
        let base_extract_from = if self.active_cmd.phase == ActiveCmdPhase::Running {
            self.active_cmd.output_start_abs_row
        } else {
            self.active_cmd.sent_abs_row + 1
        };
        let cmd_slice: Vec<LogicalLine> = if self.active_cmd.promoted_fullscreen_tui
            && was_native_before_d
        {
            extract_post_fullscreen_status_tail(&self.vt, d_logical_start_abs_row, &nonces_snapshot)
        } else {
            let extract_from = if self.active_cmd.promoted_primary_tui {
                base_extract_from
                    .max(self.active_cmd.tui_suppress_until_abs_row)
                    .min(d_logical_start_abs_row)
            } else {
                base_extract_from
            };

            let all_cmd_lines = self.vt.extract_logical_lines_since(extract_from);
            let repl_ranges = self
                .repl
                .as_ref()
                .map(|r| (r.banner_end_abs_row, r.last_stmt_end_abs_row));
            all_cmd_lines
                .into_iter()
                .filter(|row| row.end_abs_row < d_logical_start_abs_row)
                .filter(|row| match repl_ranges {
                    Some((banner_end, last_end)) => {
                        row.end_abs_row < banner_end
                            || (last_end != usize::MAX && row.start_abs_row > last_end)
                    }
                    None => true,
                })
                .collect()
        };
        let extract_from = if self.active_cmd.promoted_fullscreen_tui && was_native_before_d {
            d_logical_start_abs_row
        } else if self.active_cmd.promoted_primary_tui {
            base_extract_from
                .max(self.active_cmd.tui_suppress_until_abs_row)
                .min(d_logical_start_abs_row)
        } else {
            base_extract_from
        };
        let (mut clean_stdout, _) = build_clean_output(&cmd_slice, &nonces_snapshot, true);

        // Append partial final line when the command wrote output without a trailing newline
        // (captured at the exact moment `133;D` fired, before fish's `⏎` or next prompt overwrote it).
        if d_cursor_col > 0 && d_logical_start_abs_row >= extract_from {
            if let Some(tail) = partial_tail_colored {
                let tail_trimmed = tail.trim_end();
                if !tail_trimmed.is_empty() {
                    if !clean_stdout.is_empty() {
                        clean_stdout.push('\n');
                    }
                    clean_stdout.push_str(tail_trimmed);
                }
            }
        }

        if let Some(repl) = self.repl.take() {
            out.repl_exit_event = Some(UnifiedReplEvent {
                session_id: sid.to_string(),
                active: false,
                mode: repl.mode.as_str().to_string(),
                dialect: repl.dialect,
                prompt: String::new(),
                launch_command: repl.launch_command,
                program_key: repl.program_key,
                banner: String::new(),
                banner_version: repl.banner_version,
                outer_exec_id: self.active_cmd.exec_id.clone(),
                is_shell_fallback: repl.is_shell_fallback,
                archived_transcript: None,
            });
        }

        let effective_ec = if self.active_cmd.cancel_requested
            || exit_code == 130
            || exit_code == -1073741510
        {
            130
        } else {
            exit_code
        };
        let duration_ms = self.active_cmd.started_at.elapsed().as_millis() as u64;
        let final_cwd = if self.cwd.is_empty() {
            None
        } else {
            Some(self.cwd.clone())
        };
        let final_hn = if self.hostname.is_empty() {
            None
        } else {
            Some(self.hostname.clone())
        };
        let final_user = if self.user.is_empty() {
            None
        } else {
            Some(self.user.clone())
        };
        let final_os = if self.os_name.is_empty() {
            None
        } else {
            Some(self.os_name.clone())
        };
        let host_key = self.active_host_key();
        let nesting_depth = self.shell_stack.len().saturating_sub(1);

        self.active_cmd.completed = Some(UnifiedCommandResult {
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
            used_interactive_canvas: self.active_cmd.used_interactive_canvas,
            prompt: Some(self.prompt.clone()),
        });
        self.active_cmd.phase = ActiveCmdPhase::Idle;
        self.vt.saw_win32_input_mode = false;
        self.vt.clear_pending_home_draw();
        let async_floor = (d_logical_start_abs_row + 1).max(self.vt.abs_cursor_row());
        self.idle_async_start_abs_row = async_floor;
        self.idle_async_committed_end_row = async_floor;
        self.idle_async_burst_id = None;
        self.idle_async_last_emitted.clear();
        if !was_silent {
            out.state_event = Some(self.state_snapshot(sid));
        }
        out.notify_waiters = true;
    }
    pub(super) fn all_nonces(&self) -> Vec<String> {
        let mut out: Vec<String> = self.shell_stack.iter().map(|f| f.nonce.clone()).collect();
        if let Some(ref pn) = self.pending_nest_nonce {
            out.push(pn.clone());
        }
        out
    }

    pub(super) fn active_host_key(&self) -> String {
        self.shell_stack
            .last()
            .map(|f| f.host_key())
            .unwrap_or_else(|| "localhost".to_string())
    }

    pub(super) fn state_snapshot(&self, session_id: &str) -> UnifiedSessionStateEvent {
        let phase = if self.vt.in_alt_screen {
            "alt_screen"
        } else if self.in_native_canvas {
            "native_canvas"
        } else if self.active_cmd.phase != ActiveCmdPhase::Idle && !self.active_cmd.silent_internal {
            "running"
        } else {
            "idle"
        };
        let stack: Vec<UnifiedShellFrameInfo> = self
            .shell_stack
            .iter()
            .enumerate()
            .map(|(i, f)| f.to_info(i))
            .collect();
        let active_depth = stack.len().saturating_sub(1);
        let session_chain = stack
            .iter()
            .map(|f| {
                let target = if f.hostname.is_empty() {
                    f.shell_kind.clone()
                } else if f.user.is_empty() {
                    f.hostname.clone()
                } else {
                    format!("{}@{}", f.user, f.hostname)
                };
                if f.os_name.is_empty() {
                    target
                } else {
                    format!("{} ({})", target, f.os_name)
                }
            })
            .collect::<Vec<_>>()
            .join(" -> ");
        UnifiedSessionStateEvent {
            session_id: session_id.to_string(),
            phase: phase.to_string(),
            stack,
            active_depth,
            session_chain,
            is_fullscreen_tui: self.in_native_canvas && self.active_cmd.promoted_fullscreen_tui,
            canvas_epoch: self.canvas_epoch,
        }
    }
}


#[cfg(test)]
mod core_state_tests {
    use super::*;
    use std::time::Duration;

    fn make_test_runtime(cols: usize, rows: usize, now: Instant) -> SessionRuntime {
        SessionRuntime {
            vt: VtGrid::new(cols, rows),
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
            idle_async_last_at: now,
            idle_async_seq: 0,
            cwd: "/home/dev".into(),
            hostname: "linux-box".into(),
            user: "dev".into(),
            os_name: "Rocky Linux 9".into(),
            os_kernel: "5.14.0".into(),
            prompt: String::new(),
            shell_kind: ShellKind::OscNative,
            shell_stack: vec![ShellFrame {
                nonce: "testnonce".into(),
                shell_kind: ShellKind::OscNative,
                cwd: "/home/dev".into(),
                hostname: "linux-box".into(),
                user: "dev".into(),
                os_name: "Rocky Linux 9".into(),
                os_kernel: "5.14.0".into(),
                prompt: "[dev@linux-box ~]$".into(),
                is_local: false,
                native_osc133: true,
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
            last_resize_at: now,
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
        }
    }

    #[test]
    fn deterministic_osc133_lifecycle_and_canvas_epoch_without_os_pty() {
        let t0 = Instant::now();
        let mut rt = make_test_runtime(120, 36, t0);
        rt.promote_root_to_native_osc133(
            "sess-core-1",
            ShellKind::OscNative,
            "linux-box",
            "dev",
            "Rocky Linux 9",
            "testnonce",
            false,
        );

        // Simulate OSC 133;C command start + stdout + OSC 133;D exit code 42 at injected timestamps
        rt.active_cmd.exec_id = "exec-1".into();
        rt.active_cmd.raw_command = "false".into();
        rt.active_cmd.phase = ActiveCmdPhase::PendingStart;

        let ev_c = OscSignalEvent {
            signal: OscNativeSignal::CommandStart,
            abs_row: 1,
            cursor_col: 0,
            logical_start_abs_row: 1,
            line_prefix_plain: None,
            line_prefix_colored: None,
        };
        let out1 = rt.process_native_osc133_events_at(
            "sess-core-1",
            &[ev_c],
            false,
            false,
            t0 + Duration::from_millis(350),
        );
        assert!(out1.state_event.is_some());
        assert_eq!(rt.active_cmd.phase, ActiveCmdPhase::Running);
        assert_eq!(rt.active_cmd.last_output_at, t0 + Duration::from_millis(350));

        rt.vt.feed("simulated failure output\r\n");

        let ev_d = OscSignalEvent {
            signal: OscNativeSignal::CommandEnd(42),
            abs_row: rt.vt.abs_cursor_row(),
            cursor_col: 0,
            logical_start_abs_row: rt.vt.abs_cursor_row(),
            line_prefix_plain: None,
            line_prefix_colored: None,
        };
        let out2 = rt.process_native_osc133_events_at(
            "sess-core-1",
            &[ev_d],
            false,
            false,
            t0 + Duration::from_millis(900),
        );
        assert!(out2.notify_waiters);
        let completed = rt.active_cmd.completed.as_ref().expect("command should complete");
        assert_eq!(completed.exit_code, 42);
        assert_eq!(rt.active_cmd.phase, ActiveCmdPhase::Idle);

        // Monotonic canvas epoch across transitions
        let ep1 = next_canvas_epoch();
        let ep2 = next_canvas_epoch();
        assert!(ep2 > ep1);
        rt.canvas_epoch = ep2;
        let snap = rt.state_snapshot("sess-core-1");
        assert_eq!(snap.canvas_epoch, ep2);
        assert_eq!(snap.phase, "idle");
        assert_eq!(snap.stack.len(), 1);
    }

    #[test]
    fn high_throughput_burst_preserves_tail_marker_in_pure_runtime() {
        let t0 = Instant::now();
        let mut rt = make_test_runtime(120, 36, t0);
        let line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\r\n";
        let chunk = line.repeat(256);
        for _ in 0..64 {
            rt.vt.feed(&chunk);
        }
        let marker = "__AITM_n9z1_D_0|L3RtcA==|aG9zdA==|cm9vdA==|1|__\r\n";
        rt.vt.feed(marker);
        let tail = rt.vt.extract_logical_lines_since(rt.vt.abs_cursor_row().saturating_sub(4));
        assert!(
            tail.iter().any(|l| l.plain.contains("__AITM_n9z1_D_0|")),
            "expected tail protocol marker after 1MB burst"
        );
    }
}
