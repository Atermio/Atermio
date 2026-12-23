//! Public DTOs, Tauri IPC event payloads, shell kinds, and monotonic canvas epoch helpers
//! for the Unified Real PTY execution engine.

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnifiedShellFrameInfo {
    pub depth: usize,
    pub host_key: String,
    pub user: String,
    pub hostname: String,
    pub cwd: String,
    pub os_name: String,
    pub os_kernel: String,
    pub shell_kind: String,
    pub prompt: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct UnifiedSessionStateEvent {
    pub session_id: String,
    /// "idle" | "running" | "native_canvas" | "alt_screen"
    pub phase: String,
    pub stack: Vec<UnifiedShellFrameInfo>,
    pub active_depth: usize,
    pub session_chain: String,
    /// True when the active `native_canvas` is a full-screen primary-buffer TUI (`top`, `watch`)
    pub is_fullscreen_tui: bool,
    /// Monotonically increasing epoch incremented on every canvas open/close transition
    pub canvas_epoch: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnifiedCommandResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub duration_ms: u64,
    pub cwd: Option<String>,
    pub hostname: Option<String>,
    pub user: Option<String>,
    pub os_name: Option<String>,
    pub host_key: Option<String>,
    pub nesting_depth: usize,
    /// True when the command entered Alt-Screen (`CSI ?1049h`) or interactive `NativeCanvas`
    /// (`claude`, `top`, `fzf`, `sqlite3`, `python`, `telnet`, etc.), so non-zero interactive
    /// exit codes (`1` on Esc/Cancel, `130` on Ctrl+C) never misfire the AI error banner.
    pub used_interactive_canvas: bool,
    pub prompt: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnifiedSessionInfo {
    pub session_id: String,
    pub cwd: String,
    pub hostname: String,
    pub user: String,
    pub os_name: String,
    pub os_kernel: String,
    pub welcome_banner: String,
    pub shell_kind: String, // "powershell" | "bash" | "zsh" | "sh"
    pub is_switch: bool,
    pub prompt: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct UnifiedStreamUpdate {
    pub session_id: String,
    pub execution_id: String,
    /// Full live cleaned output snapshot of the running command (bounded to keep IPC snappy)
    pub output: String,
    /// Last non-empty visible cursor line (plain text, ANSI-stripped) for live prompt/password hints
    pub active_line: String,
    /// True when the active line looks like a password/no-echo prompt
    pub is_password_hint: bool,
    /// True when the running process has paused silently on an incomplete cursor line waiting for stdin
    pub waiting_for_input: bool,
}

pub(super) fn normalize_osc7_cwd(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 3
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
    {
        return Some(trimmed[1..].to_string());
    }
    Some(trimmed.to_string())
}

static NEXT_CANVAS_EPOCH: AtomicU64 = AtomicU64::new(1);
static NEXT_STATE_SEQ: AtomicU64 = AtomicU64::new(1);

pub(super) fn next_canvas_epoch() -> u64 {
    NEXT_CANVAS_EPOCH.fetch_add(1, Ordering::Relaxed)
}

pub(super) fn next_state_seq() -> u64 {
    NEXT_STATE_SEQ.fetch_add(1, Ordering::Relaxed)
}

#[derive(Debug, Clone, Serialize)]
pub struct UnifiedAltScreenEvent {
    pub session_id: String,
    pub active: bool,
    /// "alt_screen" | "native"
    pub mode: String,
    /// True only when the native canvas may reach a POSIX shell (e.g. bastion SSH fallback or manual toggle);
    /// false for non-shell CLIs like `telnet`, `mysql`, `psql`, `redis-cli`, `python`, `node`.
    pub allow_hook_inject: bool,
    /// True when a `native` canvas is a full-screen primary-buffer TUI (`top`, `watch`) that
    /// preserves scrollback history while re-anchoring cleanly if an oversized frame overflows.
    pub is_fullscreen_tui: bool,
    /// Monotonically increasing canvas transition epoch shared with `UnifiedSessionStateEvent`
    pub canvas_epoch: u64,
    pub initial_data: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct UnifiedAltDataChunk {
    pub data: String,
    pub seq: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct UnifiedSessionExitEvent {
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct UnifiedLiveSnapshot {
    pub state: UnifiedSessionStateEvent,
    pub is_busy: bool,
    pub active_command: String,
    pub is_password_hint: bool,
    pub in_alt_screen: bool,
    pub in_native_canvas: bool,
    pub pending_native_canvas: bool,
    pub active_line: String,
    pub live_output: String,
    pub recent_screen: String,
    pub repl_active: bool,
    pub repl_dialect: Option<String>,
    pub repl_prompt: Option<String>,
    pub repl_view_mode: Option<String>,
    pub repl_in_continuation: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellKind {
    PowerShell,
    Bash,
    Zsh,
    Sh,
    Fish,
    Nushell,
    OscNative,
}

impl ShellKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            ShellKind::PowerShell => "powershell",
            ShellKind::Bash => "bash",
            ShellKind::Zsh => "zsh",
            ShellKind::Sh => "sh",
            ShellKind::Fish => "fish",
            ShellKind::Nushell => "nushell",
            ShellKind::OscNative => "osc133",
        }
    }

    pub fn is_native_osc133(&self) -> bool {
        matches!(self, ShellKind::Fish | ShellKind::Nushell | ShellKind::OscNative)
    }

    pub(super) fn from_tag(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "powershell" | "pwsh" => ShellKind::PowerShell,
            "zsh" => ShellKind::Zsh,
            "sh" | "dash" | "ash" => ShellKind::Sh,
            "fish" => ShellKind::Fish,
            "nu" | "nushell" => ShellKind::Nushell,
            "osc133" => ShellKind::OscNative,
            _ => ShellKind::Bash,
        }
    }
}

/// View mode of an active Smart REPL session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplViewMode {
    Blocks,
    Canvas,
}

impl ReplViewMode {
    pub(super) fn as_str(&self) -> &'static str {
        match self {
            ReplViewMode::Blocks => "blocks",
            ReplViewMode::Canvas => "canvas",
        }
    }
}

/// Result of a statement executed through the Smart REPL engine.
#[derive(Debug, Clone, Serialize)]
pub struct ReplStatementResult {
    pub exec_id: String,
    pub stdout: String,
    pub stdout_plain: String,
    pub error_line: Option<String>,
    pub rows: Option<u64>,
    pub elapsed: Option<String>,
    pub prompt_after: String,
    pub continuation: bool,
    pub repl_exited: bool,
    pub pager_partial: bool,
    pub cancelled: bool,
    pub duration_ms: u64,
    pub dialect: String,
}

/// Payload of `unified-pty-repl` (REPL entered / exited / prompt or view mode changed).
#[derive(Debug, Clone, Serialize)]
pub struct UnifiedReplEvent {
    pub session_id: String,
    pub active: bool,
    pub mode: String,
    pub dialect: String,
    pub prompt: String,
    pub launch_command: String,
    pub program_key: String,
    pub banner: String,
    pub banner_version: Option<String>,
    pub outer_exec_id: String,
    pub is_shell_fallback: bool,
    /// Raw transcript produced while in Canvas view, archived when switching back to Blocks
    pub archived_transcript: Option<String>,
}

/// Payload of `unified-pty-repl-stmt` (statement lifecycle, used to mirror non-input-bar origins).
#[derive(Debug, Clone, Serialize)]
pub struct UnifiedReplStmtEvent {
    pub session_id: String,
    pub exec_id: String,
    pub origin: String,
    pub statement: String,
    pub prompt: String,
    pub phase: String,
    pub result: Option<ReplStatementResult>,
}

/// Payload of `unified-pty-shell-offer` (non-deterministic POSIX shell detected; user may enable blocks).
#[derive(Debug, Clone, Serialize)]
pub struct UnifiedShellOfferEvent {
    pub session_id: String,
    pub prompt: String,
}

/// Single atomic frontend state frame combining shell stack metadata, ordered canvas open/close
/// transitions, and Smart REPL lifecycle updates under a strictly monotonic sequence number.
/// Eliminates cross-channel race conditions between separate `state`, `alt-screen`, and `repl` IPC events.
#[derive(Debug, Clone, Serialize)]
pub struct UnifiedAtomicStateFrame {
    pub session_id: String,
    /// Strictly monotonic frame sequence number across emitted state updates.
    pub seq: u64,
    /// Updated shell stack, CWD, host/user/prompt, and phase snapshot.
    pub state: Option<UnifiedSessionStateEvent>,
    /// Ordered canvas transitions (alt-screen / native canvas open/close) produced on this tick.
    pub canvas_transitions: Vec<UnifiedAltScreenEvent>,
    /// Optional Smart REPL lifecycle update produced on this tick.
    pub repl: Option<UnifiedReplEvent>,
}

/// Payload of `unified-pty-async-output` (background/detached process output while idle, or raw shell archive).
#[derive(Debug, Clone, Serialize)]
pub struct UnifiedAsyncOutputEvent {
    pub session_id: String,
    pub block_id: String,
    pub output: String,
    pub is_archive: bool,
}
