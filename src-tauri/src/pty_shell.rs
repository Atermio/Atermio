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

use base64::Engine as _;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

use crate::remote::{self, RemoteSessionConfig};

// ---------------------------------------------------------------------------
// 1. Public DTOs & Tauri Event Payloads
// ---------------------------------------------------------------------------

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
}

#[derive(Debug, Clone, Serialize)]
pub struct UnifiedSessionStateEvent {
    pub session_id: String,
    /// "idle" | "running" | "native_canvas" | "alt_screen"
    pub phase: String,
    pub stack: Vec<UnifiedShellFrameInfo>,
    pub active_depth: usize,
    pub session_chain: String,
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

#[derive(Debug, Clone, Serialize)]
pub struct UnifiedAltScreenEvent {
    pub session_id: String,
    pub active: bool,
    /// "alt_screen" | "native"
    pub mode: String,
    /// True only when the native canvas may reach a POSIX shell (e.g. bastion SSH fallback or manual toggle);
    /// false for non-shell CLIs like `telnet`, `mysql`, `psql`, `redis-cli`, `python`, `node`.
    pub allow_hook_inject: bool,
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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellKind {
    PowerShell,
    Bash,
    Zsh,
    Sh,
}

impl ShellKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            ShellKind::PowerShell => "powershell",
            ShellKind::Bash => "bash",
            ShellKind::Zsh => "zsh",
            ShellKind::Sh => "sh",
        }
    }

    fn from_tag(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "powershell" | "pwsh" => ShellKind::PowerShell,
            "zsh" => ShellKind::Zsh,
            "sh" | "dash" | "ash" => ShellKind::Sh,
            _ => ShellKind::Bash,
        }
    }
}

// ---------------------------------------------------------------------------
// 2. Fast Synchronous Rust VT100/ANSI Screen-Buffer Grid (`VtGrid`)
// ---------------------------------------------------------------------------

const VT_MAX_SCROLLBACK: usize = 6000;
const STREAM_SNAPSHOT_MAX_BYTES: usize = 262_144;

#[derive(Debug, Clone)]
struct VtCell {
    ch: char,
    sgr: String,
    /// 1 = normal cell, 2 = leading cell of wide CJK/emoji char, 0 = trailing placeholder
    width: u8,
}

impl VtCell {
    fn blank() -> Self {
        Self {
            ch: ' ',
            sgr: String::new(),
            width: 1,
        }
    }
}

#[derive(Debug, Clone)]
struct VtRow {
    cells: Vec<VtCell>,
    /// True when this physical row is a soft-wrapped continuation of the preceding row
    wrapped: bool,
}

impl VtRow {
    fn blank(cols: usize, wrapped: bool) -> Self {
        Self {
            cells: vec![VtCell::blank(); cols],
            wrapped,
        }
    }
}

/// Fast East Asian / Emoji display-width helper (1 or 2 terminal cells).
fn char_display_width(ch: char) -> u8 {
    let cp = ch as u32;
    if (0x1100..=0x115F).contains(&cp)
        || cp == 0x2329
        || cp == 0x232A
        || (0x2E80..=0x303E).contains(&cp)
        || (0x3040..=0xA4CF).contains(&cp)
        || (0xAC00..=0xD7A3).contains(&cp)
        || (0xF900..=0xFAFF).contains(&cp)
        || (0xFE10..=0xFE19).contains(&cp)
        || (0xFE30..=0xFE6F).contains(&cp)
        || (0xFF00..=0xFF60).contains(&cp)
        || (0xFFE0..=0xFFE6).contains(&cp)
        || (0x1F300..=0x1F9FF).contains(&cp)
        || (0x20000..=0x3FFFD).contains(&cp)
    {
        2
    } else {
        1
    }
}

fn row_to_string(row: &VtRow, preserve_colors: bool, trim_trailing: bool) -> String {
    let mut end = row.cells.len();
    if trim_trailing {
        while end > 0 {
            let c = &row.cells[end - 1];
            if c.width == 1 && c.ch == ' ' {
                end -= 1;
            } else {
                break;
            }
        }
    }
    if end == 0 {
        return String::new();
    }

    if !preserve_colors {
        let mut out = String::with_capacity(end);
        for cell in &row.cells[..end] {
            if cell.width == 0 {
                continue;
            }
            out.push(cell.ch);
        }
        return out;
    }

    let mut out = String::with_capacity(end + 32);
    let mut active_sgr = "";
    for cell in &row.cells[..end] {
        if cell.width == 0 {
            continue;
        }
        if cell.sgr.as_str() != active_sgr {
            if cell.sgr.is_empty() {
                out.push_str("\x1b[0m");
            } else {
                out.push_str(&cell.sgr);
            }
            active_sgr = cell.sgr.as_str();
        }
        out.push(cell.ch);
    }
    if !active_sgr.is_empty() {
        out.push_str("\x1b[0m");
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OscNativeSignal {
    PromptStart,
    PromptEnd,
    CommandStart,
    CommandEnd(i32),
    Cwd(String),
}

#[derive(Debug, Clone)]
pub struct LogicalLine {
    pub start_abs_row: usize,
    pub end_abs_row: usize,
    pub plain: String,
    pub colored: String,
}

#[derive(Debug, Clone, Default)]
pub struct VtTuiSignals {
    /// DEC Application Cursor Keys (`CSI ?1h`) — e.g. Linux procps-ng `top`, curses `smkx`
    pub app_cursor_keys: bool,
    /// X10 / SGR Mouse Tracking (`CSI ?1000h`, `?1002h`, `?1003h`, `?1006h`)
    pub mouse_tracking: bool,
    /// Focus Reporting (`CSI ?1004h`) — e.g. Claude Code, Codex, Gemini CLI, Neovim
    pub focus_reporting: bool,
    /// Bracketed Paste Mode (`CSI ?2004h`) — e.g. Claude Code, Codex, Gemini CLI, prompt_toolkit
    pub bracketed_paste: bool,
    /// Synchronized Output (`CSI ?2026h`) — e.g. Claude Code (Ink), Codex, Gemini CLI, Ratatui, Bubbletea
    pub sync_output: bool,
    /// Kitty Keyboard Protocol (`CSI >...u`) — e.g. Claude Code, Codex, Ratatui, Neovim
    pub kitty_keyboard: bool,
    /// Full-screen clear (`CSI 2J` / `CSI 3J`) while cursor is hidden (`CSI ?25l`)
    pub hidden_cursor_clear_screen: bool,
    /// Explicit cursor-home (`CSI 1;1H` / `CSI H`) while cursor is hidden (`CSI ?25l`) followed by
    /// non-space text drawn on viewport row 0 — catches Windows ConPTY `top`/`claude` even on a
    /// brand-new tab (`output_start_abs_row <= 2`) where ConPTY strips `?1h` and omits `CSI 2J`.
    pub hidden_cursor_home_draw: bool,
    /// Lowest absolute VT row touched by explicit cursor positioning (`CSI H` / `CSI f`) or
    /// hidden-cursor upward movement (`CSI A`).
    pub min_repositioned_abs_row: Option<usize>,
    /// Terminal Device Status Report cursor-position query (`CSI 6n`)
    pub dsr_cursor_pos_requested: bool,
}

#[derive(Debug, Clone, Default)]
pub struct VtFeedResult {
    pub alt_screen_transitions: Vec<bool>,
    pub osc_signals: Vec<OscNativeSignal>,
    pub tui_signals: VtTuiSignals,
    /// Minimum & maximum absolute VT row that received non-space text during this `feed()` call.
    /// Allows marker scanning to recover cleanly when Windows PowerShell `Clear-Host` resets
    /// cursor to `(0, 0)` via `CSI 1;1H` without emitting `CSI 2J`.
    pub dirty_row_range: Option<(usize, usize)>,
}

pub struct VtGrid {
    cols: usize,
    rows: usize,
    screen: Vec<VtRow>,
    scrollback: Vec<VtRow>,
    dropped_scrollback: usize,
    cursor_row: usize,
    cursor_col: usize,
    pending_wrap: bool,
    conpty_over_col_wrap: bool,
    scroll_top: usize,
    scroll_bottom: usize,
    saved_row: usize,
    saved_col: usize,
    saved_sgr: String,
    current_sgr: String,
    pending_escape: String,
    pub in_alt_screen: bool,
    pub ignore_alt_mode: bool,
    pub cursor_hidden: bool,
    /// Transient per-feed flag set when `CSI H`/`CSI f` moved to viewport row 0 while `cursor_hidden`
    pending_home_draw_check: bool,
}

impl VtGrid {
    pub fn new(cols: usize, rows: usize) -> Self {
        let cols = cols.clamp(20, 512);
        let rows = rows.clamp(5, 200);
        let screen = (0..rows).map(|_| VtRow::blank(cols, false)).collect();
        Self {
            cols,
            rows,
            screen,
            scrollback: Vec::new(),
            dropped_scrollback: 0,
            cursor_row: 0,
            cursor_col: 0,
            pending_wrap: false,
            conpty_over_col_wrap: false,
            scroll_top: 0,
            scroll_bottom: rows - 1,
            saved_row: 0,
            saved_col: 0,
            saved_sgr: String::new(),
            current_sgr: String::new(),
            pending_escape: String::new(),
            in_alt_screen: false,
            ignore_alt_mode: false,
            cursor_hidden: false,
            pending_home_draw_check: false,
        }
    }

    pub fn abs_cursor_row(&self) -> usize {
        self.dropped_scrollback + self.scrollback.length_compat() + self.cursor_row
    }

    /// Returns the highest absolute row index currently containing any non-blank cell
    /// (or the current cursor row, whichever is greater).
    pub fn max_populated_abs_row(&self) -> usize {
        let sb_base = self.dropped_scrollback + self.scrollback.length_compat();
        let mut max_abs = sb_base + self.cursor_row;
        for r in (0..self.rows).rev() {
            if self.screen[r].cells.iter().any(|c| c.width != 0 && c.ch != ' ') {
                max_abs = max_abs.max(sb_base + r);
                break;
            }
        }
        max_abs
    }

    /// Blanks any leftover primary-buffer cells from the current cursor position through the bottom
    /// of the screen (e.g. after a cursor-repositioning command or 2D TUI exits), so subsequent `\r`
    /// progress bars without `CSI K` never merge with stale characters on the same row.
    pub fn clear_below_cursor(&mut self) {
        if self.cursor_row < self.rows {
            for c in self.cursor_col..self.cols {
                self.screen[self.cursor_row].cells[c] = VtCell::blank();
            }
            for r in (self.cursor_row + 1)..self.rows {
                self.screen[r] = VtRow::blank(self.cols, false);
            }
        }
    }

    /// Resets any pending row-0 home-draw probe across a `C` protocol marker boundary
    /// so pre-command ConPTY echo positioning never bleeds into the running command's signals.
    pub fn clear_pending_home_draw(&mut self) {
        self.pending_home_draw_check = false;
    }

    pub fn resize(&mut self, new_cols: usize, new_rows: usize) {
        let nc = new_cols.clamp(20, 512);
        let nr = new_rows.clamp(5, 200);
        if nc == self.cols && nr == self.rows {
            return;
        }
        for row in &mut self.screen {
            if nc > row.cells.len() {
                row.cells.resize(nc, VtCell::blank());
            } else if nc < row.cells.len() {
                row.cells.truncate(nc);
            }
        }
        if nr > self.rows {
            for _ in self.rows..nr {
                self.screen.push(VtRow::blank(nc, false));
            }
        } else if nr < self.rows {
            let mut drop_count = self.rows - nr;
            while drop_count > 0 && self.screen.len() > nr {
                if self.cursor_row < self.screen.len() - 1 {
                    self.screen.pop();
                } else {
                    let top = self.screen.remove(0);
                    self.push_scrollback(top);
                    self.cursor_row = self.cursor_row.saturating_sub(1);
                }
                drop_count -= 1;
            }
        }
        self.cols = nc;
        self.rows = nr;
        self.scroll_top = 0;
        self.scroll_bottom = nr - 1;
        self.cursor_row = self.cursor_row.min(nr - 1);
        self.cursor_col = self.cursor_col.min(nc - 1);
        self.pending_wrap = false;
    }

    fn push_scrollback(&mut self, row: VtRow) {
        self.scrollback.push(row);
        if self.scrollback.len() > VT_MAX_SCROLLBACK {
            let overflow = self.scrollback.len() - VT_MAX_SCROLLBACK;
            self.scrollback.drain(0..overflow);
            self.dropped_scrollback += overflow;
        }
    }

    fn scroll_up(&mut self, count: usize) {
        for _ in 0..count {
            if self.scroll_top == 0 && self.scroll_bottom == self.rows - 1 {
                let top = self.screen.remove(0);
                self.push_scrollback(top);
                self.screen.push(VtRow::blank(self.cols, false));
            } else if self.scroll_top < self.scroll_bottom && self.scroll_bottom < self.rows {
                self.screen.remove(self.scroll_top);
                self.screen
                    .insert(self.scroll_bottom, VtRow::blank(self.cols, false));
            }
        }
    }

    fn scroll_down(&mut self, count: usize) {
        for _ in 0..count {
            if self.scroll_top < self.scroll_bottom && self.scroll_bottom < self.rows {
                self.screen.remove(self.scroll_bottom);
                self.screen
                    .insert(self.scroll_top, VtRow::blank(self.cols, false));
            }
        }
    }

    fn line_feed(&mut self, wrapped: bool) {
        self.pending_wrap = false;
        if self.cursor_row == self.scroll_bottom {
            self.scroll_up(1);
        } else if self.cursor_row + 1 < self.rows {
            self.cursor_row += 1;
        }
        self.screen[self.cursor_row].wrapped = wrapped;
    }

    fn put_char(&mut self, ch: char) {
        let w = char_display_width(ch) as usize;
        if self.pending_wrap {
            self.cursor_col = 0;
            self.line_feed(true);
        }
        if w == 2 && self.cursor_col == self.cols - 1 {
            self.screen[self.cursor_row].cells[self.cursor_col] = VtCell::blank();
            self.cursor_col = 0;
            self.line_feed(true);
        }

        let row = &mut self.screen[self.cursor_row];
        if self.cursor_col < row.cells.len() {
            // Clear overlapped wide-char halves cleanly
            if row.cells[self.cursor_col].width == 0 && self.cursor_col > 0 {
                row.cells[self.cursor_col - 1] = VtCell::blank();
            }
            if row.cells[self.cursor_col].width == 2 && self.cursor_col + 1 < self.cols {
                row.cells[self.cursor_col + 1] = VtCell::blank();
            }
            row.cells[self.cursor_col] = VtCell {
                ch,
                sgr: self.current_sgr.clone(),
                width: w as u8,
            };
            if w == 2 && self.cursor_col + 1 < self.cols {
                if row.cells[self.cursor_col + 1].width == 2 && self.cursor_col + 2 < self.cols {
                    row.cells[self.cursor_col + 2] = VtCell::blank();
                }
                row.cells[self.cursor_col + 1] = VtCell {
                    ch: ' ',
                    sgr: self.current_sgr.clone(),
                    width: 0,
                };
            }
        }

        if self.cursor_col + w >= self.cols {
            self.cursor_col = self.cols - 1;
            self.pending_wrap = true;
        } else {
            self.cursor_col += w;
        }
    }

    fn apply_sgr(&mut self, params: &str) {
        if params.is_empty() || params == "0" {
            self.current_sgr.clear();
            return;
        }
        let codes: Vec<&str> = params.split(';').collect();
        if codes.len() == 1 && (codes[0].is_empty() || codes[0] == "0") {
            self.current_sgr.clear();
            return;
        }
        if codes.first().copied() == Some("0") {
            self.current_sgr.clear();
            let rest = codes[1..].join(";");
            if !rest.is_empty() {
                self.current_sgr = format!("\x1b[{}m", rest);
            }
        } else {
            self.current_sgr = format!("\x1b[{}m", params);
        }
    }

    fn handle_csi(&mut self, raw_params: &str, final_ch: char, result: &mut VtFeedResult) {
        let is_private = raw_params.starts_with('?');
        let param_str = if is_private { &raw_params[1..] } else { raw_params };

        // Detect Alternate Screen Buffer (`CSI ?1049h/l`, `?1047h/l`, `?47h/l`) and standard
        // DEC/xterm Primary-Buffer Interactive TUI mode signals (`?1h`, `?25l/h`, `?1000..1006h`,
        // `?1004h`, `?2004h`, `?2026h`).
        if is_private && (final_ch == 'h' || final_ch == 'l') {
            let enabling = final_ch == 'h';
            for p in param_str.split(';') {
                match p.trim() {
                    "1049" | "1047" | "47" => {
                        if !self.ignore_alt_mode && self.in_alt_screen != enabling {
                            self.in_alt_screen = enabling;
                            result.alt_screen_transitions.push(enabling);
                        }
                    }
                    "25" => {
                        self.cursor_hidden = !enabling;
                        if enabling {
                            self.pending_home_draw_check = false;
                        }
                    }
                    "1" if enabling && !self.in_alt_screen => {
                        result.tui_signals.app_cursor_keys = true;
                    }
                    "1000" | "1002" | "1003" | "1006" if enabling && !self.in_alt_screen => {
                        result.tui_signals.mouse_tracking = true;
                    }
                    "1004" if enabling && !self.in_alt_screen => {
                        result.tui_signals.focus_reporting = true;
                    }
                    "2004" if enabling && !self.in_alt_screen => {
                        result.tui_signals.bracketed_paste = true;
                    }
                    "2026" if enabling && !self.in_alt_screen => {
                        result.tui_signals.sync_output = true;
                    }
                    _ => {}
                }
            }
            return;
        }

        // Detect Kitty Keyboard Protocol push (`CSI >...u`, e.g. `CSI >1u`) used by modern TUIs
        if raw_params.starts_with('>') && final_ch == 'u' {
            if !self.in_alt_screen {
                result.tui_signals.kitty_keyboard = true;
            }
            return;
        }

        // Ignore other private mode sequences (secondary DA `CSI >c`, soft reset `CSI !p`, etc.)
        if is_private || raw_params.starts_with('>') || raw_params.starts_with('!') {
            return;
        }

        // Detect standard DSR Cursor Position Request (`CSI 6n`) so CLIs never block waiting for a reply
        if final_ch == 'n' && param_str.trim() == "6" {
            result.tui_signals.dsr_cursor_pos_requested = true;
            return;
        }

        // When inside alt-screen, do not pollute the primary normal-screen VT grid
        if self.in_alt_screen {
            return;
        }

        let nums: Vec<usize> = if param_str.is_empty() {
            Vec::new()
        } else {
            param_str
                .split(';')
                .map(|s| s.parse::<usize>().unwrap_or(0))
                .collect()
        };
        let p0 = |def: usize| -> usize {
            nums.first().copied().filter(|&v| v > 0).unwrap_or(def)
        };
        let p1 = |def: usize| -> usize {
            nums.get(1).copied().filter(|&v| v > 0).unwrap_or(def)
        };

        match final_ch {
            'm' => self.apply_sgr(param_str),
            'H' | 'f' => {
                let target_row = p0(1).saturating_sub(1).min(self.rows - 1);
                let raw_col_1 = p1(1);
                if raw_col_1 > self.cols {
                    self.conpty_over_col_wrap = true;
                }
                let target_col = raw_col_1.saturating_sub(1).min(self.cols - 1);
                self.cursor_row = target_row;
                self.cursor_col = target_col;
                self.pending_wrap = false;
                let after_abs = self.abs_cursor_row();
                result.tui_signals.min_repositioned_abs_row = Some(
                    result
                        .tui_signals
                        .min_repositioned_abs_row
                        .map_or(after_abs, |prev| prev.min(after_abs)),
                );
                if self.cursor_hidden && target_row == 0 {
                    self.pending_home_draw_check = true;
                } else {
                    self.pending_home_draw_check = false;
                }
            }
            'A' => {
                let before_abs = self.abs_cursor_row();
                let n = p0(1);
                self.cursor_row = self.cursor_row.saturating_sub(n).max(self.scroll_top);
                self.pending_wrap = false;
                let after_abs = self.abs_cursor_row();
                if self.cursor_hidden && after_abs < before_abs {
                    result.tui_signals.min_repositioned_abs_row = Some(
                        result
                            .tui_signals
                            .min_repositioned_abs_row
                            .map_or(after_abs, |prev| prev.min(after_abs)),
                    );
                }
            }
            'B' | 'e' => {
                let n = p0(1);
                self.cursor_row = (self.cursor_row + n).min(self.scroll_bottom);
                self.pending_wrap = false;
            }
            'C' | 'a' => {
                let n = p0(1);
                self.cursor_col = (self.cursor_col + n).min(self.cols - 1);
                self.pending_wrap = false;
            }
            'D' => {
                let n = p0(1);
                self.cursor_col = self.cursor_col.saturating_sub(n);
                self.pending_wrap = false;
            }
            'E' => {
                let n = p0(1);
                self.cursor_row = (self.cursor_row + n).min(self.scroll_bottom);
                self.cursor_col = 0;
                self.pending_wrap = false;
            }
            'F' => {
                let n = p0(1);
                self.cursor_row = self.cursor_row.saturating_sub(n).max(self.scroll_top);
                self.cursor_col = 0;
                self.pending_wrap = false;
            }
            'G' | '`' => {
                let col = p0(1).saturating_sub(1).min(self.cols - 1);
                self.cursor_col = col;
                self.pending_wrap = false;
            }
            'd' => {
                let row = p0(1).saturating_sub(1).min(self.rows - 1);
                self.cursor_row = row;
                self.pending_wrap = false;
            }
            'K' => {
                let mode = nums.first().copied().unwrap_or(0);
                let row = &mut self.screen[self.cursor_row];
                match mode {
                    0 => {
                        for c in self.cursor_col..self.cols {
                            row.cells[c] = VtCell::blank();
                        }
                    }
                    1 => {
                        for c in 0..=self.cursor_col.min(self.cols - 1) {
                            row.cells[c] = VtCell::blank();
                        }
                    }
                    2 => {
                        for c in 0..self.cols {
                            row.cells[c] = VtCell::blank();
                        }
                    }
                    _ => {}
                }
                self.pending_wrap = false;
            }
            'J' => {
                let mode = nums.first().copied().unwrap_or(0);
                match mode {
                    0 => {
                        for c in self.cursor_col..self.cols {
                            self.screen[self.cursor_row].cells[c] = VtCell::blank();
                        }
                        for r in (self.cursor_row + 1)..self.rows {
                            self.screen[r] = VtRow::blank(self.cols, false);
                        }
                    }
                    1 => {
                        for r in 0..self.cursor_row {
                            self.screen[r] = VtRow::blank(self.cols, false);
                        }
                        for c in 0..=self.cursor_col.min(self.cols - 1) {
                            self.screen[self.cursor_row].cells[c] = VtCell::blank();
                        }
                    }
                    2 | 3 => {
                        if self.cursor_hidden {
                            result.tui_signals.hidden_cursor_clear_screen = true;
                        }
                        // Push visible lines through max(last_non_empty, cursor_row) to scrollback
                        // so abs_cursor_row() remains strictly monotonic across Clear-Host / `clear`
                        // and protocol markers before/after clearing are never lost or skipped.
                        let mut last_non_empty = None;
                        for (idx, r) in self.screen.iter().enumerate() {
                            if r.cells.iter().any(|c| c.width != 0 && c.ch != ' ') {
                                last_non_empty = Some(idx);
                            }
                        }
                        if last_non_empty.is_some() || self.cursor_row > 0 {
                            let limit = last_non_empty
                                .unwrap_or(0)
                                .max(self.cursor_row)
                                .min(self.rows.saturating_sub(1));
                            for idx in 0..=limit {
                                let cloned = self.screen[idx].clone();
                                self.push_scrollback(cloned);
                            }
                        }
                        for r in 0..self.rows {
                            self.screen[r] = VtRow::blank(self.cols, false);
                        }
                        self.cursor_row = 0;
                        self.cursor_col = 0;
                    }
                    _ => {}
                }
                self.pending_wrap = false;
            }
            'X' => {
                let n = p0(1);
                let end = (self.cursor_col + n).min(self.cols);
                for c in self.cursor_col..end {
                    self.screen[self.cursor_row].cells[c] = VtCell::blank();
                }
            }
            'P' => {
                let n = p0(1).min(self.cols - self.cursor_col);
                let row = &mut self.screen[self.cursor_row];
                row.cells.drain(self.cursor_col..(self.cursor_col + n));
                for _ in 0..n {
                    row.cells.push(VtCell::blank());
                }
            }
            '@' => {
                let n = p0(1).min(self.cols - self.cursor_col);
                let row = &mut self.screen[self.cursor_row];
                for _ in 0..n {
                    row.cells.insert(self.cursor_col, VtCell::blank());
                }
                row.cells.truncate(self.cols);
            }
            'S' => self.scroll_up(p0(1)),
            'T' => self.scroll_down(p0(1)),
            'r' => {
                let top = p0(1).saturating_sub(1).min(self.rows - 1);
                let bot = p1(self.rows).saturating_sub(1).min(self.rows - 1);
                if top < bot {
                    self.scroll_top = top;
                    self.scroll_bottom = bot;
                } else {
                    self.scroll_top = 0;
                    self.scroll_bottom = self.rows - 1;
                }
                self.cursor_row = 0;
                self.cursor_col = 0;
                self.pending_wrap = false;
            }
            's' => {
                self.saved_row = self.cursor_row;
                self.saved_col = self.cursor_col;
                self.saved_sgr = self.current_sgr.clone();
            }
            'u' => {
                self.cursor_row = self.saved_row.min(self.rows - 1);
                self.cursor_col = self.saved_col.min(self.cols - 1);
                self.current_sgr = self.saved_sgr.clone();
                self.pending_wrap = false;
            }
            _ => {}
        }
    }

    fn handle_osc(&mut self, body: &str, result: &mut VtFeedResult) {
        if let Some(rest) = body.strip_prefix("133;") {
            if rest == "A" || rest.starts_with("A;") {
                result.osc_signals.push(OscNativeSignal::PromptStart);
            } else if rest == "B" || rest.starts_with("B;") {
                result.osc_signals.push(OscNativeSignal::PromptEnd);
            } else if rest == "C" || rest.starts_with("C;") {
                result.osc_signals.push(OscNativeSignal::CommandStart);
            } else if rest == "D" {
                result.osc_signals.push(OscNativeSignal::CommandEnd(0));
            } else if let Some(code_part) = rest.strip_prefix("D;") {
                let ec = code_part
                    .split(';')
                    .next()
                    .and_then(|s| s.trim().parse::<i32>().ok())
                    .unwrap_or(0);
                result.osc_signals.push(OscNativeSignal::CommandEnd(ec));
            }
        } else if let Some(rest) = body.strip_prefix("7;file://") {
            if let Some(slash_idx) = rest.find('/') {
                let path_part = &rest[slash_idx..];
                if !path_part.is_empty() {
                    result
                        .osc_signals
                        .push(OscNativeSignal::Cwd(percent_decode_simple(path_part)));
                }
            }
        }
    }

    /// Feeds a UTF-8 PTY stream chunk through the VT100 grid & escape parser.
    pub fn feed(&mut self, chunk: &str) -> VtFeedResult {
        self.pending_home_draw_check = false;
        let mut result = VtFeedResult {
            alt_screen_transitions: Vec::new(),
            osc_signals: Vec::new(),
            tui_signals: VtTuiSignals::default(),
            dirty_row_range: None,
        };
        if chunk.is_empty() {
            return result;
        }
        let data = if self.pending_escape.is_empty() {
            chunk.to_string()
        } else {
            let mut combined = std::mem::take(&mut self.pending_escape);
            combined.push_str(chunk);
            combined
        };

        let chars: Vec<char> = data.chars().collect();
        let len = chars.len();
        let mut i = 0;

        while i < len {
            let ch = chars[i];
            if ch == '\x1b' {
                if i + 1 >= len {
                    self.pending_escape.push('\x1b');
                    break;
                }
                let next = chars[i + 1];
                if next == '[' {
                    // CSI sequence: ESC [ <params> <final 0x40..=0x7E>
                    let mut j = i + 2;
                    let mut complete = false;
                    while j < len {
                        let c = chars[j] as u32;
                        if (0x40..=0x7E).contains(&c) {
                            complete = true;
                            break;
                        }
                        if j - i > 64 {
                            break;
                        }
                        j += 1;
                    }
                    if !complete {
                        if j >= len && (len - i) <= 64 {
                            self.pending_escape.extend(&chars[i..]);
                            break;
                        }
                        i += 2;
                        continue;
                    }
                    let params: String = chars[(i + 2)..j].iter().collect();
                    let final_ch = chars[j];
                    self.handle_csi(&params, final_ch, &mut result);
                    i = j + 1;
                    continue;
                } else if next == ']' {
                    // OSC sequence: ESC ] <body> (BEL | ESC \)
                    let mut j = i + 2;
                    let mut end_idx = None;
                    let mut next_i = 0;
                    while j < len {
                        if chars[j] == '\x07' {
                            end_idx = Some(j);
                            next_i = j + 1;
                            break;
                        }
                        if chars[j] == '\x1b' && j + 1 < len && chars[j + 1] == '\\' {
                            end_idx = Some(j);
                            next_i = j + 2;
                            break;
                        }
                        if j - i > 1024 {
                            break;
                        }
                        j += 1;
                    }
                    if let Some(body_end) = end_idx {
                        let body: String = chars[(i + 2)..body_end].iter().collect();
                        self.handle_osc(&body, &mut result);
                        i = next_i;
                        continue;
                    } else if j >= len && (len - i) <= 1024 {
                        self.pending_escape.extend(&chars[i..]);
                        break;
                    } else {
                        i += 2;
                        continue;
                    }
                } else if next == '(' || next == ')' || next == '*' || next == '+' {
                    if i + 2 >= len {
                        self.pending_escape.extend(&chars[i..]);
                        break;
                    }
                    i += 3;
                    continue;
                } else if next == '7' {
                    if !self.in_alt_screen {
                        self.saved_row = self.cursor_row;
                        self.saved_col = self.cursor_col;
                        self.saved_sgr = self.current_sgr.clone();
                    }
                    i += 2;
                    continue;
                } else if next == '8' {
                    if !self.in_alt_screen {
                        self.cursor_row = self.saved_row.min(self.rows - 1);
                        self.cursor_col = self.saved_col.min(self.cols - 1);
                        self.current_sgr = self.saved_sgr.clone();
                        self.pending_wrap = false;
                    }
                    i += 2;
                    continue;
                } else if next == 'M' {
                    if !self.in_alt_screen {
                        if self.cursor_row == self.scroll_top {
                            self.scroll_down(1);
                        } else {
                            self.cursor_row = self.cursor_row.saturating_sub(1);
                        }
                    }
                    i += 2;
                    continue;
                } else if next == 'c' {
                    // ESC c (RIS - Full Terminal Reset): always exits alt-screen back to primary buffer
                    if self.in_alt_screen {
                        self.in_alt_screen = false;
                        result.alt_screen_transitions.push(false);
                    }
                    self.cursor_row = 0;
                    self.cursor_col = 0;
                    self.pending_wrap = false;
                    self.cursor_hidden = false;
                    self.current_sgr.clear();
                    i += 2;
                    continue;
                } else {
                    i += 2;
                    continue;
                }
            }

            if self.in_alt_screen {
                i += 1;
                continue;
            }

            match ch {
                '\r' => {
                    self.cursor_col = 0;
                    self.pending_wrap = false;
                }
                '\n' => {
                    let was_conpty_wrap = self.conpty_over_col_wrap;
                    self.conpty_over_col_wrap = false;
                    self.line_feed(was_conpty_wrap);
                }
                '\x08' => {
                    self.cursor_col = self.cursor_col.saturating_sub(1);
                    self.pending_wrap = false;
                }
                '\t' => {
                    let next_tab = ((self.cursor_col / 8) + 1) * 8;
                    if next_tab >= self.cols {
                        self.cursor_col = self.cols - 1;
                    } else {
                        self.cursor_col = next_tab;
                    }
                    self.pending_wrap = false;
                }
                '\x07' | '\x00' | '\x0e' | '\x0f' => {}
                c if (c as u32) < 0x20 => {}
                c => {
                    self.conpty_over_col_wrap = false;
                    self.put_char(c);
                    if c != ' ' {
                        if self.pending_home_draw_check && self.cursor_hidden && self.cursor_row == 0 {
                            result.tui_signals.hidden_cursor_home_draw = true;
                            self.pending_home_draw_check = false;
                        }
                        let abs_r = self.abs_cursor_row();
                        result.dirty_row_range = Some(match result.dirty_row_range {
                            Some((lo, hi)) => (lo.min(abs_r), hi.max(abs_r)),
                            None => (abs_r, abs_r),
                        });
                    }
                }
            }
            i += 1;
        }

        // Windows ConPTY routinely wraps normal single-line echo and `\r` progress bar diffs
        // (e.g. `curl -#`, `wget`) in `\x1b[?25l ... \x1b[?25h`. Discard `hidden_cursor_home_draw`
        // when the cursor was restored visible in the same chunk and fewer than 3 distinct rows
        // were painted, while preserving real full-screen TUIs (`top`, `claude`) that either keep
        // the cursor hidden or repaint >= 3 viewport rows from row 0.
        if result.tui_signals.hidden_cursor_home_draw && !self.cursor_hidden {
            let dirty_span = result
                .dirty_row_range
                .map(|(lo, hi)| hi.saturating_sub(lo) + 1)
                .unwrap_or(0);
            if dirty_span < 3 {
                result.tui_signals.hidden_cursor_home_draw = false;
            }
        }

        result
    }

    /// Reconstructs logical lines (joining soft-wrapped physical rows) from `start_abs_row` up to
    /// the last written row (inclusive of the active cursor row).
    pub fn extract_logical_lines_since(&self, start_abs_row: usize) -> Vec<LogicalLine> {
        let sb_len = self.scrollback.len();
        let total_rows = self.dropped_scrollback + sb_len + self.rows;
        let max_abs = (self.dropped_scrollback + sb_len + self.cursor_row).min(total_rows.saturating_sub(1));

        // Find last non-empty screen row in case cursor moved up (e.g. progress bars)
        let mut effective_end = max_abs;
        for r in (self.cursor_row..self.rows).rev() {
            if self.screen[r].cells.iter().any(|c| c.width != 0 && c.ch != ' ') {
                effective_end = self.dropped_scrollback + sb_len + r;
                break;
            }
        }

        let clamped_start = start_abs_row.max(self.dropped_scrollback);
        if clamped_start > effective_end {
            return Vec::new();
        }

        let get_row = |abs_idx: usize| -> Option<&VtRow> {
            let rel = abs_idx.checked_sub(self.dropped_scrollback)?;
            if rel < sb_len {
                self.scrollback.get(rel)
            } else {
                self.screen.get(rel - sb_len)
            }
        };

        let mut lines: Vec<LogicalLine> = Vec::new();
        let mut cur_start = clamped_start;
        let mut cur_end = clamped_start;
        let mut cur_plain = String::new();
        let mut cur_colored = String::new();
        let mut has_cur = false;

        for abs_idx in clamped_start..=effective_end {
            let Some(row) = get_row(abs_idx) else { continue };
            let next_wrapped = get_row(abs_idx + 1).map(|r| r.wrapped).unwrap_or(false);
            let trim_this = !next_wrapped;

            if row.wrapped && has_cur {
                cur_plain.push_str(&row_to_string(row, false, trim_this));
                cur_colored.push_str(&row_to_string(row, true, trim_this));
                cur_end = abs_idx;
            } else {
                if has_cur {
                    lines.push(LogicalLine {
                        start_abs_row: cur_start,
                        end_abs_row: cur_end,
                        plain: std::mem::take(&mut cur_plain),
                        colored: std::mem::take(&mut cur_colored),
                    });
                }
                cur_start = abs_idx;
                cur_end = abs_idx;
                cur_plain = row_to_string(row, false, trim_this);
                cur_colored = row_to_string(row, true, trim_this);
                has_cur = true;
            }
        }

        if has_cur {
            lines.push(LogicalLine {
                start_abs_row: cur_start,
                end_abs_row: cur_end,
                plain: cur_plain,
                colored: cur_colored,
            });
        }

        lines
    }

    /// Returns the plain text on the currently active cursor row (joining any preceding wrapped rows).
    pub fn active_cursor_line_plain(&self) -> String {
        let cur_abs = self.abs_cursor_row();
        let scan_start = cur_abs.saturating_sub(4);
        let lines = self.extract_logical_lines_since(scan_start);
        lines
            .into_iter()
            .rev()
            .find(|l| l.start_abs_row <= cur_abs && cur_abs <= l.end_abs_row)
            .map(|l| l.plain)
            .unwrap_or_default()
    }

    /// Returns the plain text on the active cursor row up to `cursor_col`, preserving exact trailing spaces
    /// (e.g. `"SQL> "` has length 5 when `cursor_col == 5`). Returns empty when `cursor_col == 0`.
    pub fn current_cursor_line_plain(&self) -> String {
        if self.cursor_col == 0 || self.cursor_row >= self.screen.len() {
            return String::new();
        }
        let row = &self.screen[self.cursor_row];
        let limit = self.cursor_col.min(row.cells.len());
        let mut s = String::with_capacity(limit);
        for cell in &row.cells[..limit] {
            if cell.width == 0 {
                continue;
            }
            s.push(cell.ch);
        }
        s
    }
}

trait VecLenCompat {
    fn length_compat(&self) -> usize;
}
impl<T> VecLenCompat for Vec<T> {
    fn length_compat(&self) -> usize {
        self.len()
    }
}

fn percent_decode_simple(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(v) = u8::from_str_radix(hex, 16) {
                    out.push(v);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

// ---------------------------------------------------------------------------
// 3. Nonce-Framed Protocol Marker Parser & Switch Auto-Classifier
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtocolFrame {
    Ready {
        cwd: String,
        hostname: String,
        user: String,
        os_name: String,
        os_kernel: String,
        shell_kind: ShellKind,
    },
    CommandStart {
        seq: Option<u64>,
    },
    CommandEnd {
        exit_code: i32,
        cwd: String,
        hostname: String,
        user: String,
        seq: Option<u64>,
    },
}

fn decode_b64_utf8(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    base64::engine::general_purpose::STANDARD
        .decode(trimmed.as_bytes())
        .ok()
        .and_then(|b| String::from_utf8(b).ok())
        .unwrap_or_default()
}

/// Parses a single logical plain-text line for our per-session nonce protocol markers.
/// Format:
/// - `__AITM_<nonce>_C__` or `__AITM_<nonce>_C_<seq>__`
/// - `__AITM_<nonce>_D_<ec>|<cwdB64>|<hostB64>|<userB64>[|<seq>]__`
/// - `__AITM_<nonce>_READY_<cwdB64>|<hostB64>|<userB64>|<osB64>|<kernelB64>|<shellKind>__`
pub fn parse_protocol_frame(plain_line: &str, nonce: &str) -> Option<ProtocolFrame> {
    let prefix = format!("__AITM_{}_", nonce);
    let start = plain_line.find(&prefix)?;
    let after_prefix = &plain_line[start + prefix.len()..];
    let end = after_prefix.find("__")?;
    let payload = &after_prefix[..end];

    if payload == "C" {
        return Some(ProtocolFrame::CommandStart { seq: None });
    }
    if let Some(seq_str) = payload.strip_prefix("C_") {
        if let Ok(seq) = seq_str.trim().parse::<u64>() {
            return Some(ProtocolFrame::CommandStart { seq: Some(seq) });
        }
    }

    if let Some(rest) = payload.strip_prefix("D_") {
        let parts: Vec<&str> = rest.split('|').collect();
        let exit_code = parts
            .first()
            .and_then(|s| s.trim().parse::<i32>().ok())
            .unwrap_or(0);
        let cwd = parts.get(1).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let hostname = parts.get(2).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let user = parts.get(3).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let seq = parts.get(4).and_then(|s| s.trim().parse::<u64>().ok());
        return Some(ProtocolFrame::CommandEnd {
            exit_code,
            cwd,
            hostname,
            user,
            seq,
        });
    }

    if let Some(rest) = payload.strip_prefix("READY_") {
        let parts: Vec<&str> = rest.split('|').collect();
        let cwd = parts.first().map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let hostname = parts.get(1).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let user = parts.get(2).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let os_name = parts.get(3).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let os_kernel = parts.get(4).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let shell_kind = parts
            .get(5)
            .map(|s| ShellKind::from_tag(s))
            .unwrap_or(ShellKind::Bash);
        return Some(ProtocolFrame::Ready {
            cwd,
            hostname,
            user,
            os_name,
            os_kernel,
            shell_kind,
        });
    }

    None
}

/// Checks whether a remote SSH banner/initial prompt belongs to a network switch/router appliance
/// (Huawei VRP, H3C Comware, Cisco IOS/NX-OS, Ruijie) rather than a POSIX Linux/macOS host.
pub fn looks_like_network_switch_banner(text: &str) -> bool {
    let lower = text.to_lowercase();
    if lower.contains("huawei")
        || lower.contains("versatile routing platform")
        || lower.contains("h3c")
        || lower.contains("comware")
        || lower.contains("ruijie")
        || lower.contains("cisco ios")
        || lower.contains("cisco nexus")
        || lower.contains("nx-os")
        || lower.contains("info: the max number of vty users")
        || lower.contains("new h3c technologies")
        || lower.contains("all rights reserved. without the owner's prior written consent")
    {
        return true;
    }

    // Check last non-empty trimmed line for classic switch prompts like `<H3C>`, `[Huawei]`, `Switch>`, `Router#`
    if let Some(last) = text.lines().rev().find(|l| !l.trim().is_empty()) {
        let t = last.trim();
        // Exclude POSIX prompts containing `@` or `:` (like `[root@host ~]#` or `user@host:~$`)
        if !t.contains('@') && !t.contains(':') && !t.contains('/') && t.len() <= 48 {
            if (t.starts_with('<') && t.ends_with('>')) || (t.starts_with('[') && t.ends_with(']')) {
                let inner = &t[1..t.len() - 1];
                if !inner.is_empty()
                    && inner
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
                {
                    return true;
                }
            }
        }
    }

    false
}

/// Detects SSH authentication failure text emitted by OpenSSH before reaching a remote shell.
fn looks_like_ssh_auth_error(text: &str) -> Option<String> {
    for line in text.lines() {
        let t = line.trim();
        let lower = t.to_lowercase();
        if lower.contains("permission denied")
            || lower.contains("authentication failed")
            || lower.contains("too many authentication failures")
            || lower.contains("no more authentication methods")
            || lower.contains("connection refused")
            || lower.contains("connection timed out")
            || lower.contains("could not resolve hostname")
            || lower.contains("host key verification failed")
            || lower.contains("kex_exchange_identification")
        {
            return Some(t.to_string());
        }
    }
    None
}

/// Detects whether a visible prompt line is likely requesting a password/secret (zero-latency UI hint).
pub fn line_looks_like_password_prompt(line: &str) -> bool {
    let t = line.trim();
    if t.is_empty() || t.len() > 140 || t.starts_with('%') {
        return false;
    }
    let lower = t.to_lowercase();
    let ends_prompt = t.ends_with(':') || t.ends_with('：');
    if !ends_prompt {
        return false;
    }
    lower.contains("password")
        || lower.contains("passphrase")
        || lower.contains("passcode")
        || lower.contains("api key")
        || lower.contains("apikey")
        || lower.contains("secret")
        || lower.contains("token")
        || lower.contains("pin")
        || lower.contains("verify")
        || t.contains("密码")
        || t.contains("口令")
        || t.contains("密钥")
}

/// Deterministic execution plan for a user command on the Unified Real PTY engine.
/// Zero command-name whitelists are used for TUIs or line-oriented REPLs:
/// - Fullscreen/2D TUIs (`vim`, `top`, `claude`, `codex`, `watch`, etc.) promote dynamically via ANSI/VT CSI signals.
/// - Line-oriented REPLs (`sqlplus`, `mysql`, `psql`, `python`, `gdb`, custom CLIs, etc.) promote dynamically
///   via runtime idle-cursor stdin-wait / structural REPL prompt detection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LauncherPlan {
    /// Normal command executed verbatim in block-stream `Running` mode
    Normal,
    /// Known nested POSIX shell launcher (`su`, `sudo -i/-s/su`, `ssh host`, `docker/podman/kubectl exec -it`,
    /// bare `bash/zsh`) rewritten at launch time so the inner shell boots with our in-memory Hook deterministically.
    HookedNested {
        rewritten: String,
        inner_nonce: String,
        allow_raw_fallback: bool,
    },
}

/// Runtime classification of an idle cursor line (`cursor_col > 0` with no trailing `\n` after PTY silence).
/// Completely protocol/structure-driven with zero application-name whitelists.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdleCursorKind {
    /// Cursor is at column 0 or sitting on a transient progress bar, spinner, or status message
    Streaming,
    /// Single-turn inline prompt (`Password:`, `[y/N]`, `Enter name:`, etc.) — stay inline, pause spinner
    InlineInputPrompt,
    /// Multi-turn interactive line REPL or RFC 854 telnet session — promote to same-PTY NativeCanvas
    ReplPrompt,
}

/// Classifies an idle cursor line after PTY silence (zero command-name whitelists).
/// Distinguishes genuine multi-turn REPL prompts (`SQL> `, `mysql> `, `>>> `, `postgres=# `, `(gdb) `,
/// `127.0.0.1:6379> `, custom `mycli> `) from single-turn inline prompts (`Password:`, `[y/N]`, `Name:`)
/// and transient progress bars / status lines (`42.3%`, `12 MB/s`, `Compiling...`).
pub fn classify_idle_cursor_line(cursor_line: &str, recent_output: &str) -> IdleCursorKind {
    // 1. Standard RFC 854 TELNET connection handshake banner (protocol-level signal)
    let recent_plain = strip_ansi_simple(recent_output);
    if recent_plain.contains("Escape character is '^]'") {
        return IdleCursorKind::ReplPrompt;
    }

    let trimmed = cursor_line.trim();
    if trimmed.is_empty() {
        return IdleCursorKind::Streaming;
    }

    // 2. Transient progress bars, transfer rates, spinners, and in-flight status messages
    if trimmed.contains('%')
        || trimmed.contains("/s")
        || trimmed.contains("ETA")
        || trimmed.contains("[===")
        || trimmed.contains("###")
        || trimmed.ends_with("...")
        || trimmed.ends_with('…')
        || trimmed.chars().any(|c| {
            matches!(
                c,
                '⠋' | '⠙' | '⠹' | '⠸' | '⠼' | '⠴' | '⠦' | '⠧' | '⠇' | '⠏' | '█' | '▓' | '▒' | '░'
            )
        })
    {
        return IdleCursorKind::Streaming;
    }

    // 3. Single-turn password / confirmation prompts stay inline (no fullscreen jump)
    if line_looks_like_password_prompt(trimmed)
        || trimmed.ends_with('?')
        || trimmed.contains("[y/N]")
        || trimmed.contains("[Y/n]")
        || trimmed.contains("[y/n]")
        || trimmed.contains("[N/y]")
        || trimmed.contains("[y/d/N]")
        || trimmed.contains("(yes/no)")
        || trimmed.contains("(y/n)")
    {
        return IdleCursorKind::InlineInputPrompt;
    }

    // 4. Universal structural REPL prompt detection (zero command-name hardcoding)
    if trimmed.len() <= 48
        && trimmed.split_whitespace().count() <= 3
        && !trimmed.starts_with("http://")
        && !trimmed.starts_with("https://")
    {
        // Exclude HTML/XML tags like `</div>`, `<html lang="en">`, `<tag/>`
        let looks_like_markup_tag = trimmed.starts_with('<')
            && trimmed.ends_with('>')
            && (trimmed.contains('/') || trimmed.contains('=') || trimmed.contains(' '));
        if !looks_like_markup_tag {
            if trimmed.ends_with('>') {
                return IdleCursorKind::ReplPrompt;
            }
            if trimmed.ends_with("=#") || trimmed.ends_with("-#") {
                return IdleCursorKind::ReplPrompt;
            }
            if trimmed.starts_with('(')
                && trimmed.ends_with(')')
                && trimmed.len() >= 4
                && trimmed.len() <= 24
                && !trimmed.contains(' ')
            {
                return IdleCursorKind::ReplPrompt;
            }
            if trimmed.starts_with("In [") && trimmed.ends_with("]:") {
                return IdleCursorKind::ReplPrompt;
            }
        }
    }

    // 5. Generic inline input prompts ending with `:` or `：` (`Enter name: `, `Command (m for help): `, `请选择：`):
    // mark as waiting for inline input so the UI stops the misleading "Streaming output" spinner.
    if trimmed.len() <= 80 && (trimmed.ends_with(':') || trimmed.ends_with('：')) {
        return IdleCursorKind::InlineInputPrompt;
    }

    IdleCursorKind::Streaming
}

fn is_clear_screen_command(raw_command: &str) -> bool {
    let trimmed = raw_command.trim();
    let first = trimmed
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(first.as_str(), "clear" | "cls" | "reset" | "clear-host")
        || trimmed.eq_ignore_ascii_case("[console]::clear()")
}

/// Strong primary-buffer TUI protocol signals that are never emitted by shell command echo or
/// line-oriented REPL editors (`libedit` `smkx` `?1h` and GNU Readline `?2004h`).
/// Used to recover cleanly even if Windows ConPTY coalesces a fast TUI's opening clear-screen frame
/// over the preceding `C` marker while still in `PendingStart`.
fn has_unambiguous_primary_tui_signal(signals: &VtTuiSignals, raw_command: &str) -> bool {
    if is_clear_screen_command(raw_command) {
        return false;
    }
    signals.mouse_tracking
        || signals.focus_reporting
        || signals.sync_output
        || signals.kitty_keyboard
        || signals.hidden_cursor_clear_screen
        || signals.hidden_cursor_home_draw
}

/// Protocol-standard Primary-Buffer Interactive TUI detector.
/// Distinguishes 2D interactive primary-buffer TUIs (`top`, `claude`, `codex`, `gemini`, `opencode`,
/// `fzf --height`, `inquirer`/`clack`, `bubbletea`, `ratatui`) from normal linear commands,
/// progress bars, and line-oriented REPL editors (`mysql`, `psql`, `python3`, `sqlite3`, `gdb` that
/// only toggle `libedit` `?1h` or readline `?2004h`) strictly via standard VT100/xterm/DEC mode signals.
fn should_promote_primary_tui(
    signals: &VtTuiSignals,
    raw_command: &str,
    output_start_abs_row: usize,
) -> bool {
    if is_clear_screen_command(raw_command) {
        return false;
    }
    if signals.mouse_tracking
        || signals.focus_reporting
        || signals.sync_output
        || signals.kitty_keyboard
        || signals.hidden_cursor_clear_screen
    {
        return true;
    }
    if signals.hidden_cursor_home_draw
        && signals
            .min_repositioned_abs_row
            .map_or(true, |min_row| min_row < output_start_abs_row)
    {
        return true;
    }
    // 2D viewport takeover on primary buffer: cursor jumped strictly above the command's own
    // output start row by >= 2 rows (e.g. Windows ConPTY Ink/Claude/TUI redraws).
    if let Some(min_row) = signals.min_repositioned_abs_row {
        if min_row + 2 <= output_start_abs_row {
            return true;
        }
    }
    false
}

/// Splits `chunk` at the end of the active shell's `C` command-start protocol marker line
/// (`__AITM_<nonce>_C...__\r?\n`), returning `(pre_c_including_marker, post_c_command_output)`.
/// Feeding the two halves separately keeps pre-command shell echo (`CSI <row>;<col>H`) and
/// Bash 5.1+ readline `?2004h` from contaminating the running command's `VtTuiSignals`.
fn split_at_c_marker<'a>(chunk: &'a str, active_nonce: &str) -> Option<(&'a str, &'a str)> {
    if active_nonce.is_empty() {
        return None;
    }
    let prefix = format!("__AITM_{}_C", active_nonce);
    let idx = chunk.find(&prefix)?;
    let rest = &chunk[idx + prefix.len()..];
    let end_rel = rest.find("__")?;
    let mut split_pos = idx + prefix.len() + end_rel + 2;
    if chunk[split_pos..].starts_with("\r\n") {
        split_pos += 2;
    } else if chunk[split_pos..].starts_with('\n') {
        split_pos += 1;
    }
    Some((&chunk[..split_pos], &chunk[split_pos..]))
}

/// Returns only the slice of `chunk` strictly following the `C` marker line (when present in the
/// same read chunk as the TUI's opening bytes), avoiding leaking pre-start echoed command text.
fn slice_after_c_marker<'a>(chunk: &'a str, active_nonce: &str) -> &'a str {
    split_at_c_marker(chunk, active_nonce)
        .map(|(_, post)| post)
        .unwrap_or(chunk)
}

/// Checks whether a rewritten `ssh` or `sudo` command failed because the remote appliance or
/// strict `sudoers` policy rejected the launch-time exec payload, warranting clean raw fallback.
fn looks_like_launcher_exec_rejection(output: &str) -> bool {
    let lower = output.to_ascii_lowercase();
    lower.contains("exec request failed")
        || lower.contains("shell request failed")
        || lower.contains("subsystem request failed")
        || lower.contains("unrecognized command")
        || lower.contains("invalid input")
        || lower.contains("not allowed to execute")
        || lower.contains("sorry, user")
        || lower.contains("command not allowed")
        || lower.contains("exec is not supported")
        || lower.contains("unknown command")
}

/// Parses OpenSSH CLI options to determine whether `ssh [opts] <dest>` is an interactive login
/// (i.e. NO remote command after `<dest>`, and no non-shell flags `-N`/`-f`/`-V`/`-G`/`-O`/`-T`).
/// Returns `(has_tty_flag, destination)` when it is a pure interactive SSH login.
fn parse_interactive_ssh_args(rest: &[&str]) -> Option<(bool, String)> {
    if rest.is_empty() {
        return None;
    }
    let mut i = 0usize;
    let mut has_tty_flag = false;
    let mut dest: Option<String> = None;

    while i < rest.len() {
        let tok = rest[i];
        if tok == "--" {
            i += 1;
            if i < rest.len() {
                dest = Some(rest[i].to_string());
                i += 1;
            }
            break;
        }
        if tok.starts_with('-') && tok.len() > 1 {
            // Options taking a separate argument
            if matches!(
                tok,
                "-B" | "-b"
                    | "-c"
                    | "-D"
                    | "-E"
                    | "-e"
                    | "-F"
                    | "-I"
                    | "-i"
                    | "-J"
                    | "-L"
                    | "-l"
                    | "-m"
                    | "-O"
                    | "-o"
                    | "-P"
                    | "-p"
                    | "-Q"
                    | "-R"
                    | "-S"
                    | "-W"
                    | "-w"
            ) {
                if tok == "-O" || tok == "-W" || tok == "-Q" {
                    return None;
                }
                i += 2;
                continue;
            }
            // Clustered single-letter flags
            let flags = &tok[1..];
            if flags.contains('N')
                || flags.contains('f')
                || flags.contains('V')
                || flags.contains('G')
                || flags.contains('T')
                || flags.contains('O')
                || flags.contains('W')
            {
                return None;
            }
            if flags.contains('t') {
                has_tty_flag = true;
            }
            i += 1;
            continue;
        }
        // First non-option token is destination (`host` or `user@host`)
        dest = Some(tok.to_string());
        i += 1;
        break;
    }

    // If any trailing token exists after destination, the user passed a one-shot remote command
    if i < rest.len() {
        return None;
    }

    dest.map(|d| (has_tty_flag, d))
}

/// Deterministically classifies and optionally rewrites a launcher command (`su`, `sudo -i/-s/su`,
/// `ssh host`, `docker/podman/kubectl exec -it ... bash|sh`, bare `bash`/`zsh`) so the nested shell
/// carries our in-memory Hook from process birth — zero prompt-guessing, zero temp files on disk.
pub fn classify_and_rewrite_command(
    command: &str,
    _shell_kind: ShellKind,
    inner_nonce: &str,
    cols: u16,
    rows: u16,
) -> LauncherPlan {
    let raw = command.trim();
    if raw.is_empty()
        || raw.contains('\n')
        || raw.contains('|')
        || raw.contains("&&")
        || raw.contains("||")
        || raw.contains(';')
        || raw.contains('>')
        || raw.contains('<')
    {
        return LauncherPlan::Normal;
    }

    let tokens: Vec<&str> = raw.split_whitespace().collect();
    if tokens.is_empty() {
        return LauncherPlan::Normal;
    }

    // Preserve any leading KEY=VALUE env assignments
    let mut idx = 0usize;
    while idx < tokens.len() && tokens[idx].contains('=') && !tokens[idx].starts_with('-') {
        idx += 1;
    }
    if idx >= tokens.len() {
        return LauncherPlan::Normal;
    }
    let env_prefix = if idx > 0 {
        format!("{} ", tokens[..idx].join(" "))
    } else {
        String::new()
    };

    let first = tokens[idx].to_ascii_lowercase();
    let rest = &tokens[idx + 1..];

    // 1. `su` / `su -` / `su root` / `su - root` (exclude `su -c ...` / `--help`)
    if first == "su" {
        if rest
            .iter()
            .any(|t| *t == "-c" || t.starts_with("--command") || *t == "--help" || *t == "--version")
        {
            return LauncherPlan::Normal;
        }
        // Login `su -` already executes `/etc/profile` & `~/.bash_profile`; only source `~/.bashrc`
        // to avoid running `/etc/profile.d/*.sh` twice (huge speedup on Oracle / enterprise servers).
        let is_login_su = rest.iter().any(|t| matches!(*t, "-" | "-l" | "--login"));
        let su_loader = build_nested_posix_loader_cmd(inner_nonce, cols, rows, !is_login_su);
        let rewritten = if rest.is_empty() {
            format!("{}su -c \"{}\"", env_prefix, su_loader)
        } else {
            // Place `-c "<loader>"` BEFORE `[-]` / `<user>` to match POSIX/util-linux/BSD `su [options] [-] [user]`
            format!("{}su -c \"{}\" {}", env_prefix, su_loader, rest.join(" "))
        };
        return LauncherPlan::HookedNested {
            rewritten,
            inner_nonce: inner_nonce.to_string(),
            allow_raw_fallback: false,
        };
    }

    let loader = build_nested_posix_loader_cmd(inner_nonce, cols, rows, true);

    // 2. `sudo -i`, `sudo -s`, `sudo su [...]`, `sudo ssh [...]`, `sudo docker exec -it ...`
    if first == "sudo" {
        if rest.is_empty() {
            return LauncherPlan::Normal;
        }
        let mut r = 0usize;
        let mut sudo_flags: Vec<&str> = Vec::new();
        let mut is_login_or_shell = false;

        while r < rest.len() {
            let tok = rest[r];
            if matches!(tok, "-i" | "-s" | "--login" | "--shell") {
                is_login_or_shell = true;
                r += 1;
                continue;
            }
            if matches!(tok, "-u" | "-g" | "-p" | "-C" | "-T" | "-h") {
                if r + 1 < rest.len() {
                    sudo_flags.push(tok);
                    sudo_flags.push(rest[r + 1]);
                }
                r += 2;
                continue;
            }
            if tok.starts_with('-') {
                sudo_flags.push(tok);
                r += 1;
                continue;
            }
            break;
        }

        // Pure `sudo -i` / `sudo -s` (with optional `-u user` / `-E` / `-H`)
        if is_login_or_shell && r >= rest.len() {
            let flag_str = if sudo_flags.is_empty() {
                String::new()
            } else {
                format!("{} ", sudo_flags.join(" "))
            };
            let rewritten = format!("{}sudo {}sh -c \"{}\"", env_prefix, flag_str, loader);
            return LauncherPlan::HookedNested {
                rewritten,
                inner_nonce: inner_nonce.to_string(),
                allow_raw_fallback: true,
            };
        }

        // `sudo <sublauncher>` (e.g. `sudo su -`, `sudo ssh host`, `sudo docker exec -it c bash`)
        if r < rest.len() && !is_login_or_shell {
            let inner_cmd = rest[r..].join(" ");
            if let LauncherPlan::HookedNested {
                rewritten: inner_rewritten,
                inner_nonce: n,
                ..
            } = classify_and_rewrite_command(&inner_cmd, _shell_kind, inner_nonce, cols, rows)
            {
                let flag_str = if sudo_flags.is_empty() {
                    String::new()
                } else {
                    format!("{} ", sudo_flags.join(" "))
                };
                return LauncherPlan::HookedNested {
                    rewritten: format!("{}sudo {}{}", env_prefix, flag_str, inner_rewritten),
                    inner_nonce: n,
                    allow_raw_fallback: true,
                };
            }
        }
        return LauncherPlan::Normal;
    }

    // 3. Interactive `ssh [opts] <dest>` (works from BOTH Linux/macOS Bash/Zsh AND Windows PowerShell!)
    if first == "ssh" {
        if let Some((has_tty_flag, _dest)) = parse_interactive_ssh_args(rest) {
            let tty_prefix = if has_tty_flag { "" } else { "-t " };
            let rewritten = format!(
                "{}ssh {}{} \"{}\"",
                env_prefix,
                tty_prefix,
                rest.join(" "),
                loader
            );
            return LauncherPlan::HookedNested {
                rewritten,
                inner_nonce: inner_nonce.to_string(),
                allow_raw_fallback: true,
            };
        }
        return LauncherPlan::Normal;
    }

    // 4. Container / Kubernetes interactive shells (`docker/podman/kubectl exec -it <target> [--] bash|sh`)
    if matches!(first.as_str(), "docker" | "podman" | "kubectl") {
        let has_exec = rest.iter().any(|t| *t == "exec" || *t == "run");
        let has_tty = rest.iter().any(|t| {
            *t == "-it"
                || *t == "-ti"
                || (t.starts_with('-') && !t.starts_with("--") && t.contains('i') && t.contains('t'))
        }) || (rest.iter().any(|t| *t == "-i" || *t == "--interactive")
            && rest.iter().any(|t| *t == "-t" || *t == "--tty"));
        if has_exec && has_tty && rest.len() >= 3 {
            let last_tok = rest[rest.len() - 1];
            let last_base = last_tok.rsplit('/').next().unwrap_or(last_tok);
            if matches!(last_base, "bash" | "sh" | "zsh" | "ash" | "dash") {
                let prefix_args = rest[..rest.len() - 1].join(" ");
                let effective_loader = if last_base == "zsh" {
                    build_nested_zsh_loader_cmd(inner_nonce, cols, rows)
                } else {
                    loader.clone()
                };
                let rewritten = format!(
                    "{}{} {} sh -c \"{}\"",
                    env_prefix, first, prefix_args, effective_loader
                );
                return LauncherPlan::HookedNested {
                    rewritten,
                    inner_nonce: inner_nonce.to_string(),
                    allow_raw_fallback: false,
                };
            }
        }
        return LauncherPlan::Normal;
    }

    // 5. Bare POSIX subshell (`bash`, `bash -l`, `zsh`, `sh`) -> spawn child `sh -c "<loader>"` (never `exec` in parent!)
    if matches!(first.as_str(), "bash" | "zsh" | "sh" | "dash" | "ash" | "ksh") {
        let has_cmd_or_script = rest.iter().any(|t| *t == "-c" || !t.starts_with('-'));
        if !has_cmd_or_script {
            let effective_loader = if first == "zsh" {
                build_nested_zsh_loader_cmd(inner_nonce, cols, rows)
            } else {
                loader
            };
            let rewritten = format!("{}sh -c \"{}\"", env_prefix, effective_loader);
            return LauncherPlan::HookedNested {
                rewritten,
                inner_nonce: inner_nonce.to_string(),
                allow_raw_fallback: false,
            };
        }
    }

    LauncherPlan::Normal
}

// ---------------------------------------------------------------------------
// 4. Shell Bootstrap Scripts (In-Memory Only, Zero Dotfiles Modified)
// ---------------------------------------------------------------------------

fn build_powershell_bootstrap(nonce: &str) -> String {
    // Runs silently in-memory inside the active PowerShell ConPTY session.
    // Removes PSReadLine redraw noise (AITerminal provides its own input bar & ghost completion),
    // sets UTF-8 I/O, defines `__ait_c` (CommandStart) and `prompt` (emits one-shot `READY` on the
    // first idle prompt so zero stale `D` frame ever races the first command, then emits `D` after
    // every subsequent command with live CWD/Host/User).
    format!(
        "chcp 65001 >$null; \
Remove-Module PSReadLine -ErrorAction SilentlyContinue; \
$__ait_u8 = [System.Text.UTF8Encoding]::new($false); \
[Console]::InputEncoding = $__ait_u8; \
[Console]::OutputEncoding = $__ait_u8; \
$OutputEncoding = $__ait_u8; \
if (Get-Variable -Name PSStyle -ErrorAction SilentlyContinue) {{ $PSStyle.OutputRendering = 'Ansi' }}; \
function global:ll {{ Get-ChildItem -Force @args }}; \
function global:la {{ Get-ChildItem -Force @args }}; \
$global:__ait_tok = '{n}'; \
$global:__ait_booted = $false; \
$global:__ait_seq = 0; \
$global:__ait_dseq = 0; \
function global:__ait_b64([string]$s) {{ if ([string]::IsNullOrEmpty($s)) {{ return '' }}; return [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($s)) }}; \
function global:__ait_c {{ $global:LASTEXITCODE = 0; $global:__ait_seq++; [Console]::Out.WriteLine(('__AITM_' + $global:__ait_tok + '_C_' + $global:__ait_seq + '__')); [Console]::Out.Flush() }}; \
function global:prompt {{ $__ok = $?; $__ec = if ($null -ne $global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) {{ [int]$global:LASTEXITCODE }} elseif (-not $__ok) {{ 1 }} else {{ 0 }}; $global:LASTEXITCODE = 0; $__c = __ait_b64 ((Get-Location).Path); $__h = __ait_b64 ($env:COMPUTERNAME); $__u = __ait_b64 ($env:USERNAME); if (-not $global:__ait_booted) {{ $global:__ait_booted = $true; $__o = __ait_b64 'Windows PowerShell'; $__k = __ait_b64 ($PSVersionTable.PSVersion.ToString()); [Console]::Out.WriteLine(''); [Console]::Out.WriteLine(('__AITM_' + $global:__ait_tok + '_READY_' + $__c + '|' + $__h + '|' + $__u + '|' + $__o + '|' + $__k + '|powershell__')); [Console]::Out.Flush(); return ' ' }}; if ($global:__ait_seq -le $global:__ait_dseq) {{ $global:__ait_seq = $global:__ait_dseq + 1 }}; $global:__ait_dseq = $global:__ait_seq; [Console]::Out.WriteLine(''); [Console]::Out.WriteLine(('__AITM_' + $global:__ait_tok + '_D_' + $__ec + '|' + $__c + '|' + $__h + '|' + $__u + '|' + $global:__ait_dseq + '__')); [Console]::Out.Flush(); return ' ' }}\r",
        n = nonce
    )
}

/// Builds the core POSIX shell integration script (pure in-memory, zero dotfiles modified).
/// Always prioritizes `id -un` over `$USER` so non-login `su` accurately reports `root`.
/// Caches static per-shell metadata (`hostname`, `id -un`, OS, kernel) once at boot so every
/// command completion spawns only one `base64` call for `$PWD`.
fn build_posix_hook_script(nonce: &str, load_profile: bool, load_bashrc: bool, include_zsh: bool) -> String {
    let mut rc = String::new();
    rc.push_str(&format!("rm -f \"/tmp/.ait_r_{}\" 2>/dev/null\n", nonce));
    if load_profile {
        rc.push_str("[ -r /etc/profile ]&&. /etc/profile 2>/dev/null\n");
    }
    if load_bashrc {
        rc.push_str("[ -r \"$HOME/.bashrc\" ]&&. \"$HOME/.bashrc\" 2>/dev/null\n");
    }
    rc.push_str("stty erase '^?' echoe echoke 2>/dev/null\n");
    let zsh_branch = if include_zsh {
        r#"elif [ -n "${ZSH_VERSION:-}" ];then
_ak=zsh
unsetopt PROMPT_SP PROMPT_CR 2>/dev/null
setopt NO_BEEP HIST_IGNORE_SPACE 2>/dev/null
eval 'precmd_functions=();preexec_functions=()'
PROMPT='';RPROMPT=''
preexec(){ __ait_c;}
precmd(){ __ait_emit_d;}
"#
    } else {
        ""
    };
    format!(
        r#"{rc}_ab=0;_as=0;_ad=0;__ait_c_next=1;_ak=sh
_a6(){{ printf %s "$1"|base64 2>/dev/null|tr -d '\r\n';}}
_ah=$(_a6 "$(hostname -s 2>/dev/null||hostname 2>/dev/null||printf %s "${{HOSTNAME:-}}")")
_au=$(_a6 "$(id -un 2>/dev/null||printf '%s' "${{USER:-}}")")
__ait_c(){{ _as=$((_as+1));printf '\n__AITM_{n}_C_%d__\n' "$_as";}}
__ait_emit_d(){{
_ae=$?;_ai=0;_ac=$(_a6 "$PWD")
if [ "$_ab" = 0 ];then _ab=1
_ao=$(_a6 "$((. /etc/os-release 2>/dev/null&&printf %s "${{PRETTY_NAME:-$NAME}}")||uname -s 2>/dev/null)")
_an=$(_a6 "$(uname -r 2>/dev/null)")
printf '\n__AITM_{n}_READY_%s__\n' "$_ac|$_ah|$_au|$_ao|$_an|$_ak"
return;fi
[ "$_as" -le "$_ad" ] 2>/dev/null&&_as=$((_ad+1))
_ad=$_as;__ait_c_next=$((_ad+1))
printf '\n__AITM_{n}_D_%s__\n' "$_ae|$_ac|$_ah|$_au|$_ad"
}}
if [ -n "${{BASH_VERSION:-}}" ];then
_ak=bash
case ":${{HISTCONTROL:-}}:" in *:ignore[sb]*:*);;*) HISTCONTROL="${{HISTCONTROL:+$HISTCONTROL:}}ignorespace";;esac
PS1='';PS2='';PROMPT_COMMAND=__ait_emit_d
case "$BASH_VERSION" in
[5-9].*|[1-9][0-9].*|4.[4-9].*|4.[1-9][0-9].*) shopt -s promptvars 2>/dev/null;PS0='\n__AITM_{n}_C_${{__ait_c_next}}__\n';;
*) set +T 2>/dev/null;_ai=0;trap 'case "$BASH_COMMAND" in __ait_*);;*) [ "$_ai" = 0 ]&&{{ _ai=1;__ait_c;}};;esac' DEBUG;;
esac
{zsh}else
PS1='';PS2='';__ait_emit_d
fi
"#,
        rc = rc,
        n = nonce,
        zsh = zsh_branch,
    )
}

fn build_posix_bootstrap_line(nonce: &str, cols: u16, rows: u16) -> String {
    let script = build_posix_hook_script(nonce, false, false, true);
    let b64 = base64::engine::general_purpose::STANDARD.encode(script.as_bytes());
    // Leading space respects HISTCONTROL=ignorespace so the hook never pollutes shell history.
    // Encode b64 only once to stay well below kernel N_TTY_BUF_SIZE (4096 bytes).
    format!(
        " stty cols {} rows {} 2>/dev/null; eval \"$(printf '%s' '{}' | (base64 -d 2>/dev/null || base64 -D 2>/dev/null))\"\r",
        cols, rows, b64
    )
}

/// Builds a compact, ZERO-`$`, ZERO-`"` POSIX loader command carried at launch time inside
/// `su -c "..."`, `ssh -t host "..."`, `sudo sh -c "..."`, and `docker/kubectl exec -it ... sh -c "..."`.
/// Encodes `b64` ONCE (~2.3KB total, well under Linux `N_TTY_BUF_SIZE = 4096`) into a self-deleting
/// `0600` `/tmp/.ait_r_<nonce>` file (removed on line 1 of the hook script).
/// When `su -c` detaches `/dev/tty` (`setsid()` under util-linux CVE-2017-2616), automatically wraps
/// the inner bash in `script -q -c ... /dev/null` so the nested shell gets a real controlling TTY and
/// full POSIX job control (`Ctrl+C` interrupts only child commands instead of killing the `su` shell).
fn build_nested_posix_loader_cmd(nonce: &str, cols: u16, rows: u16, load_profile: bool) -> String {
    let script = build_posix_hook_script(nonce, load_profile, true, false);
    let b64 = base64::engine::general_purpose::STANDARD.encode(script.as_bytes());
    format!(
        "stty cols {} rows {} erase '^?' 2>/dev/null;if (umask 077;printf %s {}|(base64 -d||base64 -D)>/tmp/.ait_r_{})2>/dev/null&&[ -s /tmp/.ait_r_{} ];then if command -v bash>/dev/null;then if ! (: </dev/tty)2>/dev/null&&command -v script>/dev/null;then exec script -q -c 'exec bash --rcfile /tmp/.ait_r_{} -i' /dev/null;else exec bash --rcfile /tmp/.ait_r_{} -i;fi;else ENV=/tmp/.ait_r_{} exec sh -i;fi;elif command -v bash>/dev/null;then exec bash -i;else exec sh -i;fi",
        cols, rows, b64, nonce, nonce, nonce, nonce, nonce
    )
}

/// Builds a ZERO-`$`, ZERO-`"` Zsh nested loader command used when the user explicitly requests `zsh`
/// (e.g. bare `zsh`, `zsh -l`, or `docker/podman/kubectl exec -it <container> zsh`).
/// Uses a self-deleting `0700` `ZDOTDIR=/tmp/.ait_z_<nonce>` containing `.zshrc` that immediately
/// removes the temp directory, unsets `ZDOTDIR`, sources `~/.zshrc`, and installs the Zsh `preexec`/`precmd` hook.
/// Falls back cleanly to `sh -i` (via POSIX `ENV`) if `zsh` is absent inside minimal containers.
fn build_nested_zsh_loader_cmd(nonce: &str, cols: u16, rows: u16) -> String {
    let hook_body = build_posix_hook_script(nonce, false, false, true);
    let zsh_script = format!(
        "rm -rf \"/tmp/.ait_z_{n}\" 2>/dev/null\nunset ZDOTDIR\nif [ -n \"${{ZSH_VERSION:-}}\" ]; then [ -r \"$HOME/.zshrc\" ] && . \"$HOME/.zshrc\" 2>/dev/null; else [ -r /etc/profile ] && . /etc/profile 2>/dev/null; [ -r \"$HOME/.bashrc\" ] && . \"$HOME/.bashrc\" 2>/dev/null; fi\n{body}",
        n = nonce,
        body = hook_body
    );
    let b64 = base64::engine::general_purpose::STANDARD.encode(zsh_script.as_bytes());
    format!(
        "stty cols {} rows {} 2>/dev/null; if command -v base64 >/dev/null 2>&1 && (umask 077; printf %s {} | (base64 -d 2>/dev/null || base64 -D 2>/dev/null) > /tmp/.ait_r_{} 2>/dev/null); then if command -v zsh >/dev/null 2>&1 && (umask 077; mkdir -p /tmp/.ait_z_{} && mv /tmp/.ait_r_{} /tmp/.ait_z_{}/.zshrc 2>/dev/null); then ZDOTDIR=/tmp/.ait_z_{} exec zsh -i; else ENV=/tmp/.ait_r_{} exec sh -i; fi; elif command -v zsh >/dev/null 2>&1; then exec zsh -i; else exec sh -i; fi",
        cols, rows, b64, nonce, nonce, nonce, nonce, nonce, nonce
    )
}

// ---------------------------------------------------------------------------
// 5. Persistent Session State Machine & Reader Loop
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct ShellFrame {
    nonce: String,
    shell_kind: ShellKind,
    cwd: String,
    hostname: String,
    user: String,
    os_name: String,
    os_kernel: String,
    is_local: bool,
    /// Highest consumed `C` sequence ID on this shell frame (prevents ConPTY repaint replay)
    last_c_seq: u64,
    /// Highest consumed `D` sequence ID on this shell frame (prevents ConPTY repaint replay)
    last_d_seq: u64,
}

impl ShellFrame {
    fn host_key(&self) -> String {
        let u = if self.user.is_empty() { "user" } else { self.user.as_str() };
        let h = if self.hostname.is_empty() { "localhost" } else { self.hostname.as_str() };
        if self.is_local {
            format!("local:{}@{}", u, h)
        } else {
            format!("{}@{}", u, h)
        }
    }

    fn to_info(&self, depth: usize) -> UnifiedShellFrameInfo {
        UnifiedShellFrameInfo {
            depth,
            host_key: self.host_key(),
            user: self.user.clone(),
            hostname: self.hostname.clone(),
            cwd: self.cwd.clone(),
            os_name: self.os_name.clone(),
            os_kernel: self.os_kernel.clone(),
            shell_kind: self.shell_kind.as_str().to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ActiveCmdPhase {
    Idle,
    /// Command written to PTY; awaiting `C` marker (or early `D` on syntax error / Ctrl+C)
    PendingStart,
    /// `C` marker received; streaming command output until `D` marker arrives
    Running,
}

struct ActiveCommandState {
    phase: ActiveCmdPhase,
    exec_id: String,
    raw_command: String,
    /// Absolute VT row right when `run_command` started writing (used if `C` is skipped on syntax error)
    sent_abs_row: usize,
    /// Absolute VT row strictly AFTER the `C` marker line
    output_start_abs_row: usize,
    cancel_requested: bool,
    /// True once this command entered Alt-Screen or NativeCanvas interactively
    used_interactive_canvas: bool,
    /// True once this command entered Alt-Screen (`CSI ?1049h`/`?1047h`/`?47h`), preventing
    /// post-`CSI ?1049l` ConPTY screen-restore repaints from re-promoting it into `NativeCanvas`
    /// while the CLI process finishes shutting down (`agy`, `codex`, `claude`).
    entered_alt_screen: bool,
    /// True when promoted via Primary-Buffer 2D TUI signals (`top`, `claude`, `fzf --height`, etc.),
    /// distinct from line-oriented REPLs (`python`, `sqlite3`, `mysql`, `telnet`).
    promoted_primary_tui: bool,
    /// True when the promoted primary-buffer TUI cleared/took over the full screen (`top` emitting
    /// `CSI 2J` or row-0 full redraw), vs inline primary-buffer TUIs (`claude` on Windows ConPTY)
    /// that draw incrementally at the current viewport row and must never drop ConPTY resize diffs.
    promoted_fullscreen_tui: bool,
    /// True when promoted into `NativeCanvas` as a line-oriented interactive REPL (`sqlplus`, `mysql`,
    /// `psql`, `python`, `gdb`, `telnet`, etc.) that does NOT emit full-screen SIGWINCH redraws, so
    /// Windows ConPTY OS resizes are deferred until exiting the REPL (while `xterm.js` reflows locally).
    promoted_repl: bool,
    /// True if the running command enabled DECCKM Application Cursor Keys (`CSI ?1h`, e.g. `libedit`/`mysql`)
    /// before entering `NativeCanvas`, so the seed replays `\x1b[?1h` without injecting screen clears.
    saw_app_cursor_keys: bool,
    /// True if the running command enabled Bracketed Paste (`CSI ?2004h`, e.g. GNU Readline)
    /// before entering `NativeCanvas`, so the seed replays `\x1b[?2004h` without injecting screen clears.
    saw_bracketed_paste: bool,
    /// 0-based viewport `(row, col)` immediately after the `C` command-start marker (byte 0 of
    /// `cmd_raw_since_start`) so replaying `cmd_raw_since_start` into `xterm.js` starts at the exact
    /// same ConPTY framebuffer coordinate instead of forcing row 0 and desynchronizing `CSI r;c H` diffs.
    cmd_start_vp_row: usize,
    cmd_start_vp_col: usize,
    /// Absolute VT row floor past the last 2D TUI frame so exiting primary-buffer TUIs like `top`
    /// do not dump stacked screen-buffer frames into the completed Block Stream card.
    tui_suppress_until_abs_row: usize,
    /// True when AITerminal itself prefixed this wire command with a pre-start screen clear
    /// (`[Console]::Clear(); __ait_c; ...`), so `PendingStart` must ignore that clear's VT signals.
    has_pre_clear: bool,
    /// Suppresses UI stream events when running internal background queries (e.g. reading host history)
    silent_internal: bool,
    /// Last timestamp when new post-`C` PTY output bytes or user stdin arrived
    last_output_at: Instant,
    /// True when the running process has paused silently on an incomplete cursor line waiting for stdin
    waiting_for_input: bool,
    /// Set true when the user manually folds `NativeCanvas` back to Block Stream so auto-REPL promotion
    /// never fights the user for the remainder of this command
    user_left_native_canvas: bool,
    started_at: Instant,
    completed: Option<UnifiedCommandResult>,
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
            used_interactive_canvas: false,
            entered_alt_screen: false,
            promoted_primary_tui: false,
            promoted_fullscreen_tui: false,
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
            user_left_native_canvas: false,
            started_at: Instant::now(),
            completed: None,
        }
    }
}

/// Detects CSI Cursor Position (`CSI H`, `CSI r;c H`, `CSI r;c f`) sequences commonly emitted
/// by Windows ConPTY during full-viewport resize repaints.
fn contains_csi_cursor_position(chunk: &str) -> bool {
    let bytes = chunk.as_bytes();
    let mut i = 0usize;
    while i + 2 < bytes.len() {
        if bytes[i] == 0x1b && bytes[i + 1] == b'[' {
            let mut j = i + 2;
            while j < bytes.len() && (bytes[j].is_ascii_digit() || bytes[j] == b';') {
                j += 1;
            }
            if j < bytes.len() && (bytes[j] == b'H' || bytes[j] == b'f') {
                return true;
            }
            i = j;
        } else {
            i += 1;
        }
    }
    false
}

/// Returns true when a PTY chunk arriving immediately after resizing a line-oriented REPL
/// (`sqlplus`, `mysql`, `psql`, `python`, `gdb`) is a Windows ConPTY full-viewport primary-buffer
/// repaint (`CSI r;c H`, `CSI H`, `CSI 2J`, `CSI ?25l`) containing stale prior commands / history,
/// rather than genuine REPL output or an authenticated shell protocol marker (`__AITM_`).
fn is_conpty_repl_resize_repaint(chunk: &str) -> bool {
    if chunk.contains("__AITM_") {
        return false;
    }
    contains_csi_cursor_position(chunk)
        || chunk.contains("\x1b[?25l")
        || chunk.contains("\x1b[2J")
}

/// Builds a clean `xterm.js` seed for same-PTY `NativeCanvas` promotion from the active command's VT output,
/// preserving exact trailing spaces on the active cursor row (e.g. `"SQL> "` keeps cursor at col 5)
/// and restoring non-visual line-editor input modes (`?1h` / `?2004h`) observed before promotion.
fn build_native_canvas_seed(rt: &SessionRuntime) -> String {
    let nonces = rt.all_nonces();
    let lines = rt.vt.extract_logical_lines_since(rt.active_cmd.output_start_abs_row);
    let (clean, _) = build_clean_output(&lines, &nonces, false);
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

#[derive(Debug, Clone)]
struct PendingNativeCanvas {
    allow_hook_inject: bool,
    /// When true (e.g. `telnet`), defer jumping into NativeCanvas until remote connection/banner/prompt
    /// arrives so `command not found`, PackageKit prompts, `Trying...`, or `Connection refused` stay cleanly in block stream.
    require_connected_signal: bool,
    started_at: Instant,
}

struct SessionRuntime {
    vt: VtGrid,
    alive: bool,
    ready_info: Option<UnifiedSessionInfo>,
    boot_error: Option<String>,
    detected_switch: bool,
    cwd: String,
    hostname: String,
    user: String,
    os_name: String,
    os_kernel: String,
    shell_kind: ShellKind,
    /// Stack of active shell integration frames (root at index 0; nested `su`/`sudo`/`ssh`/`docker` pushed above)
    shell_stack: Vec<ShellFrame>,
    /// Nonce attached to the launch-time nested loader currently starting (cleared on READY or command exit)
    pending_nest_nonce: Option<String>,
    /// True when the same-PTY embedded `xterm.js` canvas is active for an unhookable interactive CLI (`telnet`/`mysql`/`python`/manual)
    in_native_canvas: bool,
    /// Deferred NativeCanvas activation waiting for confirmation that the CLI actually started/connected
    pending_native_canvas: Option<PendingNativeCanvas>,
    active_cmd: ActiveCommandState,
    /// Tracks highest logical line end_abs_row already scanned for protocol markers
    last_marker_scan_row: usize,
    /// Rolling recent raw output buffer before READY (for welcome banner & switch detection)
    pre_ready_plain: String,
    /// Rolling recent raw bytes since entering alt-screen or native canvas for zero-flicker xterm handoff
    alt_screen_buf: String,
    /// Monotonically increasing sequence counter for `alt_screen_buf` chunks to prevent duplicate hydration in xterm.js
    alt_screen_seq: u64,
    /// Rolling raw PTY bytes captured since the active command's `C` marker so dynamic protocol-driven
    /// promotion to `NativeCanvas` (e.g. `top`, `claude`, `codex`, `gemini`) seeds the entire opening TUI frame cleanly.
    cmd_raw_since_start: String,
    /// Timestamp of the last PTY resize (used to ignore transient ConPTY resize repaints when checking cursor-up jumps)
    last_resize_at: Instant,
    /// Brief deadline after resizing an active primary-buffer TUI (`top`, etc.) during which
    /// Windows ConPTY's stale pre-command buffer repaint is suppressed until the TUI emits its
    /// clean full-screen `SIGWINCH` redraw (`CSI 2J` / `CSI H CSI J`).
    drop_native_until_redraw: Option<Instant>,
    /// Brief deadline after resizing an active line-oriented REPL (`sqlplus`, `mysql`, `psql`, `python`)
    /// during which Windows ConPTY's stale full-viewport buffer repaint (`CSI 1;1H` / `CSI H` / `CSI ?25l`)
    /// is discarded so prior commands / `tail -n 150` history never leak into xterm.js or corrupt `VtGrid`.
    drop_repl_resize_until: Option<Instant>,
    /// Deferred `(cols, rows)` resize queued while an active line-oriented REPL (`promoted_repl`) is
    /// running on the primary buffer so toggling UI drawers / split panes never triggers Windows ConPTY
    /// full-viewport primary-buffer repaints or `SIGWINCH` `rl_redisplay()` cursor desyncs. Flushed
    /// automatically when leaving the REPL or entering Alternate Screen (`CSI ?1049h`).
    pending_pty_resize: Option<(u16, u16)>,
    /// Set to true when a primary-buffer NativeCanvas TUI exits on Windows PowerShell ConPTY so the
    /// next block command clears ConPTY's internal screen buffer before `__ait_c`, preventing TUI repaint residue.
    needs_ps_pre_clear: bool,
}

impl SessionRuntime {
    fn all_nonces(&self) -> Vec<String> {
        let mut out: Vec<String> = self.shell_stack.iter().map(|f| f.nonce.clone()).collect();
        if let Some(ref pn) = self.pending_nest_nonce {
            out.push(pn.clone());
        }
        out
    }

    fn active_host_key(&self) -> String {
        self.shell_stack
            .last()
            .map(|f| f.host_key())
            .unwrap_or_else(|| "localhost".to_string())
    }

    fn state_snapshot(&self, session_id: &str) -> UnifiedSessionStateEvent {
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
        }
    }
}

pub struct UnifiedPtySession {
    pub session_id: String,
    pub is_ssh: bool,
    nonce: String,
    /// Wrapped in Option so dropping it on process exit calls Windows `ClosePseudoConsole` and unblocks reader EOF immediately
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    cleanup_path: Mutex<Option<PathBuf>>,
    runtime: Mutex<SessionRuntime>,
    notify: Condvar,
    /// Serializes `run_command` invocations on this session
    cmd_exec_lock: Mutex<()>,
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
            if rt.in_native_canvas && rt.active_cmd.promoted_repl && !rt.vt.in_alt_screen {
                return;
            }
            let Some((c, r)) = rt.pending_pty_resize.take() else {
                return;
            };
            if rt.vt.cols == c as usize && rt.vt.rows == r as usize {
                return;
            }
            rt.last_resize_at = Instant::now();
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

/// Extracts cleaned output lines from logical lines slice, stripping protocol marker lines
/// across all active/nested shell nonces and trimming leading/trailing empty lines.
fn build_clean_output(lines: &[LogicalLine], nonces: &[String], trim_trailing_blanks: bool) -> (String, String) {
    let marker_prefixes: Vec<String> = nonces.iter().map(|n| format!("__AITM_{}_", n)).collect();
    let mut colored_lines: Vec<String> = Vec::with_capacity(lines.len());
    let mut last_non_empty_plain = String::new();
    let mut pending_ps_indent_shift: usize = 0;

    for l in lines {
        if marker_prefixes.iter().any(|p| l.plain.contains(p))
            || l.plain.contains("__ait_mf=\"/tmp/.ait_ml_")
            || (l.plain.contains("stty cols ") && l.plain.contains("base64 -d"))
            || (l.plain.contains("history -s ") && l.plain.contains("base64 -d"))
        {
            continue;
        }
        // Skip echoed internal wrapper command line, EXCEPT PowerShell error context lines (`+ __ait_c; <cmd>`)
        // where we strip ONLY the internal `__ait_c; ` prefix and align the following `+ ~~~` pointer line.
        let trimmed_plain = l.plain.trim_start();
        if trimmed_plain.starts_with("__ait_c;") {
            continue;
        }
        if l.plain.contains("__ait_c; ") && trimmed_plain.starts_with("+ ") {
            let cleaned_colored = l.colored.replacen("__ait_c; ", "", 1);
            let cleaned_plain = l.plain.replacen("__ait_c; ", "", 1);
            pending_ps_indent_shift = "__ait_c; ".len();
            if !cleaned_plain.trim().is_empty() {
                last_non_empty_plain = cleaned_plain;
            }
            colored_lines.push(cleaned_colored);
            continue;
        }
        if pending_ps_indent_shift > 0 {
            let shift = pending_ps_indent_shift;
            pending_ps_indent_shift = 0;
            if trimmed_plain.starts_with("+ ") && l.plain.contains('~') {
                // Remove `shift` leading spaces right after `+ ` so `~~~` stays aligned with user command
                let spaces = " ".repeat(shift);
                if l.colored.contains(&format!("+ {}", spaces)) {
                    let shifted_colored = l.colored.replacen(&format!("+ {}", spaces), "+ ", 1);
                    let shifted_plain = l.plain.replacen(&format!("+ {}", spaces), "+ ", 1);
                    if !shifted_plain.trim().is_empty() {
                        last_non_empty_plain = shifted_plain;
                    }
                    colored_lines.push(shifted_colored);
                    continue;
                }
            }
        }
        if !l.plain.trim().is_empty() {
            last_non_empty_plain = l.plain.clone();
        }
        colored_lines.push(l.colored.clone());
    }

    if trim_trailing_blanks {
        while colored_lines
            .last()
            .map(|s| strip_ansi_simple(s).trim().is_empty())
            .unwrap_or(false)
        {
            colored_lines.pop();
        }
    }

    let joined = colored_lines.join("\n");
    (joined, last_non_empty_plain)
}

fn strip_ansi_simple(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '\x1b' && i + 1 < chars.len() {
            if chars[i + 1] == '[' {
                i += 2;
                while i < chars.len() {
                    let c = chars[i] as u32;
                    i += 1;
                    if (0x40..=0x7E).contains(&c) {
                        break;
                    }
                }
                continue;
            } else if chars[i + 1] == ']' {
                i += 2;
                while i < chars.len() {
                    if chars[i] == '\x07' {
                        i += 1;
                        break;
                    }
                    if chars[i] == '\x1b' && i + 1 < chars.len() && chars[i + 1] == '\\' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn truncate_tail_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut start = s.len() - max_bytes;
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    // Snap forward to next newline for clean rendering
    if let Some(nl) = s[start..].find('\n') {
        start += nl + 1;
    }
    s[start..].to_string()
}

fn build_welcome_banner(pre_ready_plain: &str, nonce: &str) -> String {
    let marker_prefix = format!("__AITM_{}_", nonce);
    let mut out: Vec<&str> = Vec::new();
    for line in pre_ready_plain.lines() {
        let t = line.trim();
        if t.is_empty()
            || t.contains(&marker_prefix)
            || t.contains("stty cols")
            || t.contains("base64 -d")
            || t.contains("__ait_tok")
            || t.contains("Remove-Module PSReadLine")
            || t.contains("chcp 65001")
        {
            continue;
        }
        // Skip bare trailing shell prompts (e.g. `[root@host ~]#` or `user@host:~$`)
        if (t.ends_with('#') || t.ends_with('$') || t.ends_with('%')) && t.contains('@') && t.len() < 80 {
            continue;
        }
        out.push(line.trim_end());
    }
    // Keep up to 16 lines of genuine MOTD / last login banner
    if out.len() > 16 {
        out = out[out.len() - 16..].to_vec();
    }
    out.join("\n")
}

// ---------------------------------------------------------------------------
// 6. UnifiedPtyManager (Tauri Managed State)
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
pub struct UnifiedPtyManager {
    sessions: Arc<Mutex<HashMap<String, Arc<UnifiedPtySession>>>>,
}

impl UnifiedPtyManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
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
                && (rt.active_cmd.phase != ActiveCmdPhase::Idle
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
        let is_busy = rt.active_cmd.phase != ActiveCmdPhase::Idle
            || rt.vt.in_alt_screen
            || rt.in_native_canvas;
        let active_command = if rt.active_cmd.phase != ActiveCmdPhase::Idle {
            rt.active_cmd.raw_command.clone()
        } else {
            String::new()
        };

        let (live_output, active_line, recent_screen) = if rt.in_native_canvas || rt.vt.in_alt_screen {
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
        } else if rt.active_cmd.phase != ActiveCmdPhase::Idle {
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
            (
                String::new(),
                rt.vt.active_cursor_line_plain().trim().to_string(),
                truncate_tail_utf8(&strip_ansi_simple(&recent_clean), 8_000),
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
        })
    }

    pub fn get_alt_buffer(&self, session_id: &str) -> UnifiedAltDataChunk {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(sess) = guard.get(session_id) {
            let rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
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
            // Line-oriented REPLs (`sqlplus`, `mysql`, `psql`, `python`, `sqlite3`, `gdb`, `telnet`)
            // do NOT emit full-screen redraws on `SIGWINCH`. Calling Windows `ResizePseudoConsole`
            // while they occupy the primary buffer causes ConPTY to emit multi-chunk repaints of stale
            // pre-command scrollback (`tail -n 150`, old prompts) and triggers `rl_redisplay()` cursor
            // desyncs whenever the user opens/closes the AI Copilot drawer or resizes panes.
            // Defer the OS PTY resize until exiting the REPL (or entering Alt-Screen), while `xterm.js`
            // reflows the REPL buffer and cursor locally with zero visual corruption.
            let defer_repl_resize =
                rt.in_native_canvas && rt.active_cmd.promoted_repl && !rt.vt.in_alt_screen;
            if defer_repl_resize {
                if same {
                    rt.pending_pty_resize = None;
                } else {
                    rt.pending_pty_resize = Some((c, r));
                }
            }
            let do_resize = !same && !defer_repl_resize && rt.alive;
            if do_resize {
                rt.pending_pty_resize = None;
                // Record resize timestamp BEFORE `ResizePseudoConsole` fires so the reader
                // thread's transient ConPTY repaint guard never races the OS resize call.
                rt.last_resize_at = Instant::now();
                if rt.in_native_canvas && rt.active_cmd.promoted_fullscreen_tui {
                    // Arm ConPTY stale-buffer repaint guard BEFORE `ResizePseudoConsole` fires
                    // strictly for full-screen clear TUIs (e.g. `top`) that emit `CSI 2J` on SIGWINCH.
                    rt.drop_native_until_redraw = Some(Instant::now() + Duration::from_millis(450));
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
        rt.last_resize_at = Instant::now();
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
            if rt.active_cmd.phase != ActiveCmdPhase::Idle {
                rt.active_cmd.last_output_at = Instant::now();
                rt.active_cmd.waiting_for_input = false;
                if data.contains('\x03') && !rt.vt.in_alt_screen && !rt.in_native_canvas {
                    rt.active_cmd.cancel_requested = true;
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
        {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if rt.active_cmd.phase != ActiveCmdPhase::Idle {
                rt.active_cmd.cancel_requested = true;
            }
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

/// Returns true when a standalone SQL CLI line (at an empty statement buffer) should be submitted
/// as its own statement without waiting for a trailing `;` (e.g. SQL*Plus `SET LINESIZE 200`,
/// `SHOW USER`, `DESC emp`, `psql` `\dt`, `sqlite3` `.tables`, `exit`/`quit`).
fn is_standalone_sql_meta_line(trimmed: &str) -> bool {
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with('\\') || trimmed.starts_with('.') {
        return true;
    }
    let upper = trimmed.to_ascii_uppercase();
    if upper.ends_with(',') || upper.ends_with('(') || upper.ends_with(" AND") || upper.ends_with(" OR") {
        return false;
    }
    let first_word = upper.split_whitespace().next().unwrap_or("");
    matches!(
        first_word,
        "SET"
            | "COL"
            | "COLUMN"
            | "SPOOL"
            | "PROMPT"
            | "TIMING"
            | "HOST"
            | "DEFINE"
            | "UNDEFINE"
            | "WHENEVER"
            | "BREAK"
            | "COMPUTE"
            | "TTITLE"
            | "BTITLE"
            | "CLEAR"
            | "DESC"
            | "DESCRIBE"
            | "SHOW"
            | "USE"
            | "STATUS"
            | "HELP"
            | "EXIT"
            | "QUIT"
            | "CONN"
            | "CONNECT"
            | "DISC"
            | "DISCONNECT"
            | "STARTUP"
            | "SHUTDOWN"
            | "ARCHIVE"
            | "RECOVER"
    )
}

/// Returns true when the opening line of a SQL statement starts an Oracle PL/SQL block that
/// contains internal `;` terminators and ends with a standalone `/` line.
fn starts_plsql_block(trimmed: &str) -> bool {
    let upper = trimmed.to_ascii_uppercase();
    let words: Vec<&str> = upper.split_whitespace().collect();
    if words.is_empty() {
        return false;
    }
    if matches!(words[0], "BEGIN" | "DECLARE") {
        return true;
    }
    if words[0] == "CREATE" {
        let mut idx = 1;
        if words.get(idx) == Some(&"OR") && words.get(idx + 1) == Some(&"REPLACE") {
            idx += 2;
        }
        if words.get(idx) == Some(&"EDITIONABLE") || words.get(idx) == Some(&"NONEDITIONABLE") {
            idx += 1;
        }
        if let Some(obj) = words.get(idx) {
            return matches!(
                *obj,
                "PROCEDURE" | "FUNCTION" | "TRIGGER" | "PACKAGE" | "TYPE"
            );
        }
    }
    false
}

/// Splits a multi-line SQL payload into logical statements so each statement can be submitted
/// sequentially after the REPL prompt returns, avoiding TTY echo interleaving, phantom `SQL> SQL>`
/// double prompts from blank lines, and SQL*Plus buffer cancellation on blank lines.
fn split_sql_repl_statements(input: &str) -> Vec<String> {
    let normalized = input.replace("\r\n", "\n").replace('\r', "\n");
    let mut out: Vec<String> = Vec::new();
    let mut buf: Vec<String> = Vec::new();
    let mut in_single_quote = false;
    let mut in_double_quote = false;
    let mut in_block_comment = false;
    let mut in_plsql_block = false;
    let mut delimiter = ";".to_string();

    let flush_buf = |buf: &mut Vec<String>, out: &mut Vec<String>| {
        let joined = buf.join("\n").trim().to_string();
        if !joined.is_empty() {
            out.push(joined);
        }
        buf.clear();
    };

    for raw_line in normalized.lines() {
        let trimmed = raw_line.trim();
        let outside_state = !in_single_quote && !in_double_quote && !in_block_comment;

        if buf.is_empty() && outside_state {
            if trimmed.is_empty() {
                continue;
            }
            // Drop standalone `-- ...` comment lines between statements so SQL*Plus never echoes extra `SQL>`
            if trimmed.starts_with("--") {
                continue;
            }
            // Support MySQL `DELIMITER //` ... `DELIMITER ;`
            let upper = trimmed.to_ascii_uppercase();
            if upper.starts_with("DELIMITER ") {
                let new_delim = trimmed[10..].trim();
                if !new_delim.is_empty() {
                    out.push(trimmed.to_string());
                    delimiter = new_delim.to_string();
                    continue;
                }
            }
            if starts_plsql_block(trimmed) {
                in_plsql_block = true;
            } else if is_standalone_sql_meta_line(trimmed) && !trimmed.contains(&delimiter) {
                out.push(trimmed.to_string());
                continue;
            }
        } else if !buf.is_empty() && outside_state && !in_plsql_block && trimmed.is_empty() {
            // Drop blank lines inside plain SQL statements so SQL*Plus never cancels the buffer
            continue;
        }

        if in_plsql_block && outside_state && trimmed == "/" {
            buf.push("/".to_string());
            flush_buf(&mut buf, &mut out);
            in_plsql_block = false;
            continue;
        }

        // Scan line character-by-character so delimiters inside quotes or comments never split statements
        let bytes = raw_line.as_bytes();
        let delim_bytes = delimiter.as_bytes();
        let mut seg_start = 0usize;
        let mut i = 0usize;
        while i < bytes.len() {
            if in_block_comment {
                if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    in_block_comment = false;
                    i += 2;
                } else {
                    i += 1;
                }
                continue;
            }
            if in_single_quote {
                if bytes[i] == b'\'' {
                    if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                        i += 2;
                        continue;
                    }
                    in_single_quote = false;
                }
                i += 1;
                continue;
            }
            if in_double_quote {
                if bytes[i] == b'"' {
                    in_double_quote = false;
                }
                i += 1;
                continue;
            }
            if i + 1 < bytes.len() && bytes[i] == b'-' && bytes[i + 1] == b'-' {
                break;
            }
            if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                in_block_comment = true;
                i += 2;
                continue;
            }
            if bytes[i] == b'\'' {
                in_single_quote = true;
                i += 1;
                continue;
            }
            if bytes[i] == b'"' {
                in_double_quote = true;
                i += 1;
                continue;
            }
            if !in_plsql_block
                && !delim_bytes.is_empty()
                && i + delim_bytes.len() <= bytes.len()
                && &bytes[i..i + delim_bytes.len()] == delim_bytes
            {
                let piece = raw_line[seg_start..i + delim_bytes.len()].trim_end();
                if !piece.trim().is_empty() {
                    buf.push(piece.trim_start().to_string());
                }
                flush_buf(&mut buf, &mut out);
                i += delim_bytes.len();
                seg_start = i;
                continue;
            }
            i += 1;
        }

        let tail = raw_line[seg_start..].trim_end();
        if !tail.trim().is_empty() {
            if buf.is_empty() {
                buf.push(tail.trim_start().to_string());
            } else {
                buf.push(tail.to_string());
            }
        }
    }

    flush_buf(&mut buf, &mut out);
    if out.is_empty() {
        let fallback = normalized.trim();
        if !fallback.is_empty() {
            out.push(fallback.to_string());
        }
    }
    out
}

/// Splits a Python REPL (`>>>`) payload into top-level executable units while keeping indented blocks
/// (`def`/`class`/`for`/`if`/`while`/`with`/`try` + `elif`/`else`/`except`/`finally`) intact with a
/// trailing blank line so CPython commits each compound block before the next statement.
fn split_python_repl_statements(input: &str) -> Vec<String> {
    let normalized = input.replace("\r\n", "\n").replace('\r', "\n");
    let mut out: Vec<String> = Vec::new();
    let mut block: Vec<String> = Vec::new();
    let mut block_indented = false;

    let flush = |block: &mut Vec<String>, block_indented: &mut bool, out: &mut Vec<String>| {
        if !block.is_empty() {
            let mut joined = block.join("\n");
            if *block_indented {
                // Extra newline commits indented blocks at `...` prompt in CPython REPL
                joined.push('\n');
            }
            out.push(joined);
            block.clear();
            *block_indented = false;
        }
    };

    for raw_line in normalized.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            flush(&mut block, &mut block_indented, &mut out);
            continue;
        }
        let is_indented = raw_line.starts_with(' ') || raw_line.starts_with('\t');
        let is_clause_cont = matches!(
            trimmed.split([' ', ':']).next().unwrap_or(""),
            "elif" | "else" | "except" | "finally"
        );
        if is_indented || (is_clause_cont && !block.is_empty()) {
            block.push(raw_line.trim_end().to_string());
            if is_indented {
                block_indented = true;
            }
        } else {
            flush(&mut block, &mut block_indented, &mut out);
            block.push(raw_line.trim_end().to_string());
        }
    }
    flush(&mut block, &mut block_indented, &mut out);
    out
}

/// Splits a multi-line interactive REPL command into sequential logical units based on the active
/// prompt (`SQL>`, `mysql>`, `postgres=#`, `>>>`, `sqlite>`, `redis>`, switch prompts, etc.).
fn split_repl_statements(input: &str, prompt_hint: &str) -> Vec<String> {
    let normalized = input.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let p_low = prompt_hint.trim().to_ascii_lowercase();
    let is_python = p_low.ends_with(">>>") || p_low.ends_with("...") || p_low.starts_with("in [");
    if is_python {
        return split_python_repl_statements(&normalized);
    }
    let is_sql_prompt = p_low.contains("sql>")
        || p_low.contains("mysql>")
        || p_low.contains("mariadb")
        || p_low.contains("postgres")
        || p_low.ends_with("=#")
        || p_low.ends_with("=>")
        || p_low.contains("sqlite>")
        || p_low.contains("clickhouse")
        || p_low.contains("duckdb")
        || p_low.contains("db2")
        || p_low.contains("trino>")
        || p_low.contains("presto>")
        || p_low.contains("hive>");
    let looks_like_sql = trimmed.contains(';')
        && normalized.lines().any(|l| {
            let w = l.trim().split_whitespace().next().unwrap_or("").to_ascii_uppercase();
            matches!(
                w.as_str(),
                "SELECT"
                    | "SHOW"
                    | "DESC"
                    | "DESCRIBE"
                    | "SET"
                    | "COL"
                    | "COLUMN"
                    | "WITH"
                    | "INSERT"
                    | "UPDATE"
                    | "DELETE"
                    | "CREATE"
                    | "ALTER"
                    | "DROP"
                    | "BEGIN"
                    | "DECLARE"
                    | "EXPLAIN"
                    | "USE"
                    | "GRANT"
                    | "REVOKE"
            )
        });
    if is_sql_prompt || looks_like_sql {
        return split_sql_repl_statements(&normalized);
    }

    // Generic line-oriented REPL (`redis-cli`, `gdb`, `telnet`, switch CLI): execute non-empty lines sequentially
    let lines: Vec<String> = normalized
        .lines()
        .map(|l| l.trim_end().to_string())
        .filter(|l| !l.trim().is_empty())
        .collect();
    if lines.is_empty() {
        vec![trimmed.to_string()]
    } else {
        lines
    }
}

/// Waits for a single submitted REPL statement to finish and settle back to its prompt.
/// Returns `Ok(still_in_repl)` where `still_in_repl == false` indicates the REPL exited (`exit`/`quit`).
fn wait_for_repl_step_settle(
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
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| format!("Unified PTY session {} not found", session_id))?
        };

        let started = Instant::now();
        let (before_abs, before_cur_line, cwd, hostname, user, os_name, host_key, nesting_depth) = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !rt.alive {
                return Err("Unified PTY session is no longer alive".to_string());
            }
            if rt.active_cmd.phase != ActiveCmdPhase::Running {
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
            let kind = if sh.ends_with("zsh") {
                ShellKind::Zsh
            } else if sh.ends_with("bash") {
                ShellKind::Bash
            } else {
                ShellKind::Sh
            };
            (sh, vec!["-i".to_string()], kind)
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
        )?;

        // Inject in-memory shell integration bootstrap immediately
        let bootstrap = if cfg!(target_os = "windows") {
            build_powershell_bootstrap(&nonce)
        } else {
            build_posix_bootstrap_line(&nonce, c, r)
        };
        sess.write_raw(bootstrap.as_bytes())?;

        // Wait up to 8s for READY frame
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
        while rt.ready_info.is_none() && rt.alive && rt.boot_error.is_none() {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                break;
            }
            let (guard, _) = sess.notify.wait_timeout(rt, rem).unwrap_or_else(|e| e.into_inner());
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
            });
        }

        let c = cols.max(40);
        let r = rows.max(12);
        let nonce = format!("{:x}", uuid::Uuid::new_v4().as_u128() & 0xFFFF_FFFF);

        let (program, args, envs, cleanup) = build_unified_ssh_args_and_envs(&app, &sess_cfg);
        let sess = self.spawn_unified_pty(
            app,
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
        )?;

        // Phase A: wait briefly for initial SSH handshake & remote prompt/banner (detecting auth errors or switch prompts)
        let handshake_deadline = Instant::now() + Duration::from_secs(12);
        let mut injected = false;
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

                // Wait until remote shell outputs initial banner/prompt and settles for >= 180ms (or >= 1.8s total)
                if !injected && cur_len > 0 {
                    let settled = quiet_since
                        .map(|t| t.elapsed() >= Duration::from_millis(180))
                        .unwrap_or(false);
                    if settled {
                        if looks_like_network_switch_banner(&rt.pre_ready_plain) {
                            rt.detected_switch = true;
                            break;
                        }
                        if let Some(auth_err) = looks_like_ssh_auth_error(&rt.pre_ready_plain) {
                            rt.boot_error = Some(auth_err);
                            break;
                        }
                        injected = true;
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
                cwd: initial_cwd_str.clone(),
                hostname: String::new(),
                user: String::new(),
                os_name: String::new(),
                os_kernel: String::new(),
                shell_kind: default_kind,
                shell_stack: vec![ShellFrame {
                    nonce: nonce.clone(),
                    shell_kind: default_kind,
                    cwd: initial_cwd_str,
                    hostname: String::new(),
                    user: String::new(),
                    os_name: String::new(),
                    os_kernel: String::new(),
                    is_local: !is_ssh,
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
                cmd_raw_since_start: String::new(),
                last_resize_at: Instant::now() - Duration::from_secs(10),
                drop_native_until_redraw: None,
                drop_repl_resize_until: None,
                pending_pty_resize: None,
                needs_ps_pre_clear: false,
            }),
            notify: Condvar::new(),
            cmd_exec_lock: Mutex::new(()),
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
        let sess_reader = Arc::clone(&session);
        let sessions_map = Arc::clone(&self.sessions);
        let app_reader = app;
        let sid_reader = session_id;
        let alt_data_event = format!("unified-pty-alt-data-{}", sid_reader);

        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            let mut utf8_carry: Vec<u8> = Vec::new();
            let mut last_stream_emit = Instant::now() - Duration::from_secs(1);

            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        utf8_carry.extend_from_slice(&buf[..n]);
                        let valid_up_to = match std::str::from_utf8(&utf8_carry) {
                            Ok(_) => utf8_carry.len(),
                            Err(e) => {
                                if e.error_len().is_some() {
                                    utf8_carry.len()
                                } else {
                                    e.valid_up_to()
                                }
                            }
                        };
                        if valid_up_to == 0 {
                            continue;
                        }
                        let chunk_bytes: Vec<u8> = utf8_carry.drain(..valid_up_to).collect();
                        let text = String::from_utf8_lossy(&chunk_bytes).to_string();

                        // Forward into vector session recorder (.cast) if active
                        if let Some(rec) = app_reader.try_state::<crate::recorder::SessionRecorderManager>() {
                            rec.record_output(&sid_reader, &text);
                        }

                        let mut emit_alt_transitions: Vec<(bool, &'static str, bool, Option<String>)> = Vec::new();
                        let mut forward_alt_chunk: Option<UnifiedAltDataChunk> = None;
                        let mut stream_update: Option<UnifiedStreamUpdate> = None;
                        let mut state_event: Option<UnifiedSessionStateEvent> = None;
                        let mut dsr_reply: Option<String> = None;
                        let mut flush_pending_resize = false;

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
                                        rt.alt_screen_buf.clear();
                                        rt.alt_screen_seq = 0;
                                        emit_alt_transitions.push((false, "alt_screen", false, None));
                                    }
                                    state_event = Some(rt.state_snapshot(&sid_reader));
                                }
                            }
                            let was_alt = rt.vt.in_alt_screen;
                            let was_native = rt.in_native_canvas;
                            let was_pending_start = rt.active_cmd.phase == ActiveCmdPhase::PendingStart;

                            // Discard Windows ConPTY stale full-viewport buffer repaints immediately following
                            // a column resize inside a line-oriented REPL (`sqlplus`, `mysql`, `psql`, `python`)
                            // BEFORE feeding `rt.vt` or forwarding to `xterm.js`.
                            if was_native && rt.active_cmd.promoted_repl && !was_alt {
                                if let Some(deadline) = rt.drop_repl_resize_until {
                                    if Instant::now() >= deadline {
                                        rt.drop_repl_resize_until = None;
                                    } else if is_conpty_repl_resize_repaint(&text) {
                                        continue;
                                    }
                                }
                            }
                            // When a `PendingStart` chunk coalesces pre-command shell echo (`CSI <r>;<c>H`
                            // or Bash 5.1+ readline `?2004h`) together with the `C` start marker and initial
                            // command output, split the feed strictly at the `C` marker line so pre-command
                            // cursor moves never contaminate the running command's TUI promotion signals.
                            let active_nonce_for_split = rt
                                .shell_stack
                                .last()
                                .map(|f| f.nonce.clone())
                                .unwrap_or_default();
                            let (feed_res, split_c_in_chunk) = if was_pending_start
                                && !was_alt
                                && !was_native
                            {
                                if let Some((pre_c, post_c)) =
                                    split_at_c_marker(&text, &active_nonce_for_split)
                                {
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
                                        rt.alt_screen_buf.clear();
                                        rt.alt_screen_seq = 1;
                                        rt.alt_screen_buf.push_str(&text);
                                        emit_alt_transitions.push((true, "alt_screen", false, Some(text.clone())));
                                    }
                                    state_event = Some(rt.state_snapshot(&sid_reader));
                                } else {
                                    if rt.in_native_canvas && rt.active_cmd.promoted_primary_tui {
                                        // Program upgraded from promoted primary-buffer TUI into Alt-Screen
                                        // (e.g. `claude` / `codex`) and is now leaving Alt-Screen: fold back
                                        // to Block Stream immediately instead of stranding in NativeCanvas
                                        // while async process teardown / telemetry flush finishes.
                                        rt.in_native_canvas = false;
                                        rt.drop_native_until_redraw = None;
                                        rt.alt_screen_buf.clear();
                                        rt.alt_screen_seq = 0;
                                        rt.vt.clear_below_cursor();
                                        if rt.pending_pty_resize.is_some() {
                                            flush_pending_resize = true;
                                        }
                                        if rt.shell_kind == ShellKind::PowerShell {
                                            rt.needs_ps_pre_clear = true;
                                        }
                                        emit_alt_transitions.push((false, "alt_screen", false, None));
                                    } else if !rt.in_native_canvas {
                                        rt.alt_screen_buf.clear();
                                        rt.alt_screen_seq = 0;
                                        emit_alt_transitions.push((false, "alt_screen", false, None));
                                    }
                                    state_event = Some(rt.state_snapshot(&sid_reader));
                                }
                            }
                            if rt.in_native_canvas {
                                if rt.active_cmd.promoted_primary_tui
                                    && (rt.vt.cursor_hidden
                                        || feed_res.tui_signals.min_repositioned_abs_row.is_some()
                                        || feed_res.tui_signals.hidden_cursor_clear_screen
                                        || feed_res.tui_signals.hidden_cursor_home_draw
                                        || feed_res.tui_signals.app_cursor_keys
                                        || feed_res.tui_signals.sync_output)
                                {
                                    rt.active_cmd.tui_suppress_until_abs_row = rt
                                        .active_cmd
                                        .tui_suppress_until_abs_row
                                        .max(rt.vt.max_populated_abs_row() + 1);
                                }
                                let awaiting_start = rt.active_cmd.phase == ActiveCmdPhase::PendingStart;
                                let cleaned_native = strip_native_canvas_protocol_noise(&text, awaiting_start);
                                if !cleaned_native.is_empty() {
                                    let mut payload_to_send: Option<String> = None;
                                    if let Some(deadline) = rt.drop_native_until_redraw {
                                        if Instant::now() >= deadline {
                                            rt.drop_native_until_redraw = None;
                                            payload_to_send = Some(cleaned_native);
                                        } else if let Some(redraw) = slice_from_fullscreen_redraw(&cleaned_native) {
                                            // Fresh SIGWINCH full-screen redraw arrived: drop any leading
                                            // stale ConPTY repaint bytes and replace alt_screen_buf cleanly.
                                            rt.drop_native_until_redraw = None;
                                            rt.alt_screen_buf.clear();
                                            payload_to_send = Some(redraw.to_string());
                                        }
                                        // Otherwise discard stale ConPTY resize-repaint chunk before SIGWINCH redraw
                                    } else {
                                        if rt.active_cmd.promoted_primary_tui {
                                            if let Some(redraw) = slice_from_fullscreen_redraw(&cleaned_native) {
                                                // Keep alt_screen_buf anchored to the latest full-screen clear
                                                rt.alt_screen_buf.clear();
                                                payload_to_send = Some(redraw.to_string());
                                            } else {
                                                payload_to_send = Some(cleaned_native);
                                            }
                                        } else {
                                            payload_to_send = Some(cleaned_native);
                                        }
                                    }
                                    if let Some(out_chunk) = payload_to_send {
                                        rt.alt_screen_buf.push_str(&out_chunk);
                                        if rt.alt_screen_buf.len() > 65536 {
                                            rt.alt_screen_buf = truncate_tail_utf8(&rt.alt_screen_buf, 48000);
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
                                        rt.alt_screen_buf = truncate_tail_utf8(&rt.alt_screen_buf, 48000);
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
                                        rt.active_cmd.used_interactive_canvas = true;
                                        rt.active_cmd.promoted_repl = true;
                                        rt.alt_screen_seq = 1;
                                        let seed = rt.alt_screen_buf.clone();
                                        emit_alt_transitions.push((
                                            true,
                                            "native",
                                            pending.allow_hook_inject,
                                            Some(seed),
                                        ));
                                        state_event = Some(rt.state_snapshot(&sid_reader));
                                    }
                                }
                            } else if now_alt && was_alt {
                                rt.alt_screen_buf.push_str(&text);
                                if rt.alt_screen_buf.len() > 65536 {
                                    rt.alt_screen_buf = truncate_tail_utf8(&rt.alt_screen_buf, 48000);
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

                            // Handle native OSC 7 CWD hints only when no nested launcher is mid-handshake
                            if rt.pending_nest_nonce.is_none() {
                                for sig in &feed_res.osc_signals {
                                    if let OscNativeSignal::Cwd(c) = sig {
                                        if !c.is_empty() {
                                            rt.cwd = c.clone();
                                        }
                                    }
                                }
                            }

                            // Scan newly written logical lines for protocol markers across root + nested shell stack
                            if !now_alt {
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
                                            rt.shell_stack.iter().any(|f| match parse_protocol_frame(&l.plain, &f.nonce) {
                                                Some(ProtocolFrame::CommandStart { seq: Some(s) }) => s > f.last_c_seq,
                                                Some(ProtocolFrame::CommandEnd { seq: Some(s), .. }) => s > f.last_d_seq,
                                                _ => false,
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
                                        }) = parse_protocol_frame(&l.plain, &pending_nonce)
                                        {
                                            let nonces_snapshot = rt.all_nonces();
                                            let next_cwd = if cwd.is_empty() { rt.cwd.clone() } else { cwd };
                                            let next_host = if hostname.is_empty() { rt.hostname.clone() } else { hostname };
                                            let next_user = if user.is_empty() { rt.user.clone() } else { user };
                                            let next_os = if os_name.is_empty() { rt.os_name.clone() } else { os_name };
                                            let next_kn = if os_kernel.is_empty() { rt.os_kernel.clone() } else { os_kernel };

                                            rt.shell_stack.push(ShellFrame {
                                                nonce: pending_nonce,
                                                shell_kind,
                                                cwd: next_cwd.clone(),
                                                hostname: next_host.clone(),
                                                user: next_user.clone(),
                                                os_name: next_os.clone(),
                                                os_kernel: next_kn.clone(),
                                                is_local: false,
                                                last_c_seq: 0,
                                                last_d_seq: 0,
                                            });
                                            rt.cwd = next_cwd;
                                            rt.hostname = next_host;
                                            rt.user = next_user;
                                            rt.os_name = next_os;
                                            rt.os_kernel = next_kn;
                                            rt.shell_kind = shell_kind;
                                            rt.pending_nest_nonce = None;
                                            rt.last_marker_scan_row = l.end_abs_row + 1;

                                            // If user manually activated block stream from NativeCanvas, fold canvas back!
                                            if rt.in_native_canvas {
                                                rt.in_native_canvas = false;
                                                rt.alt_screen_buf.clear();
                                                rt.alt_screen_seq = 0;
                                                rt.vt.clear_below_cursor();
                                                if rt.pending_pty_resize.is_some() {
                                                    flush_pending_resize = true;
                                                }
                                                if rt.shell_kind == ShellKind::PowerShell {
                                                    rt.needs_ps_pre_clear = true;
                                                }
                                                emit_alt_transitions.push((false, "native", false, None));
                                            }

                                            if rt.active_cmd.phase != ActiveCmdPhase::Idle {
                                                let extract_from = if rt.active_cmd.phase == ActiveCmdPhase::Running {
                                                    rt.active_cmd.output_start_abs_row
                                                } else {
                                                    rt.active_cmd.sent_abs_row + 1
                                                };
                                                let all_cmd_lines = rt.vt.extract_logical_lines_since(extract_from);
                                                let cmd_slice: Vec<LogicalLine> = all_cmd_lines
                                                    .into_iter()
                                                    .filter(|row| row.end_abs_row < l.start_abs_row)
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
                                                rt.shell_kind = shell_kind;
                                                let cur_cwd = rt.cwd.clone();
                                                let cur_host = rt.hostname.clone();
                                                let cur_user = rt.user.clone();
                                                let cur_os = rt.os_name.clone();
                                                let cur_kn = rt.os_kernel.clone();
                                                if let Some(root) = rt.shell_stack.get_mut(0) {
                                                    root.shell_kind = shell_kind;
                                                    root.cwd = cur_cwd;
                                                    root.hostname = cur_host;
                                                    root.user = cur_user;
                                                    root.os_name = cur_os;
                                                    root.os_kernel = cur_kn;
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
                                                });
                                                rt.last_marker_scan_row = l.end_abs_row + 1;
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
                                        } => {
                                            if let Some(s) = seq {
                                                if s <= rt.shell_stack[frame_idx].last_d_seq {
                                                    continue;
                                                }
                                                rt.shell_stack[frame_idx].last_d_seq = s;
                                            }
                                            let nonces_snapshot = rt.all_nonces();
                                            // If we were in (or pending) NativeCanvas, automatically fold/cancel back to Block Stream!
                                            rt.pending_native_canvas = None;
                                            rt.drop_native_until_redraw = None;
                                            rt.drop_repl_resize_until = None;
                                            rt.cmd_raw_since_start.clear();
                                            if rt.in_native_canvas {
                                                rt.in_native_canvas = false;
                                                rt.alt_screen_buf.clear();
                                                rt.alt_screen_seq = 0;
                                                rt.vt.clear_below_cursor();
                                                if rt.pending_pty_resize.is_some() {
                                                    flush_pending_resize = true;
                                                }
                                                if rt.shell_kind == ShellKind::PowerShell {
                                                    rt.needs_ps_pre_clear = true;
                                                }
                                                emit_alt_transitions.push((false, "native", false, None));
                                            }

                                            // If an ancestor frame emitted `D`, one or more nested shells exited -> pop stack!
                                            let popped_nested = frame_idx + 1 < rt.shell_stack.len();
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
                                            let sync_cwd = rt.cwd.clone();
                                            let sync_host = rt.hostname.clone();
                                            let sync_user = rt.user.clone();
                                            if let Some(cur_frame) = rt.shell_stack.get_mut(frame_idx) {
                                                cur_frame.cwd = sync_cwd;
                                                cur_frame.hostname = sync_host;
                                                cur_frame.user = sync_user;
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
                                                let extract_from = if rt.active_cmd.promoted_primary_tui {
                                                    base_extract_from.max(rt.active_cmd.tui_suppress_until_abs_row)
                                                } else {
                                                    base_extract_from
                                                };
                                                let all_cmd_lines = rt.vt.extract_logical_lines_since(extract_from);
                                                let cmd_slice: Vec<LogicalLine> = all_cmd_lines
                                                    .into_iter()
                                                    .filter(|row| row.end_abs_row < l.start_abs_row)
                                                    .collect();
                                                let (clean_stdout, _) =
                                                    build_clean_output(&cmd_slice, &nonces_snapshot, true);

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
                                                });
                                                rt.active_cmd.phase = ActiveCmdPhase::Idle;
                                                // Clear any leftover primary-buffer cells at/below the idle prompt cursor
                                                // so subsequent `\r` progress bars without `CSI K` never merge with stale text.
                                                rt.vt.clear_below_cursor();
                                                if !was_silent {
                                                    state_event = Some(rt.state_snapshot(&sid_reader));
                                                }
                                                sess_reader.notify.notify_all();
                                            }
                                        }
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
                                                rt.cmd_raw_since_start = truncate_tail_utf8(
                                                    &rt.cmd_raw_since_start,
                                                    36_000,
                                                );
                                            }
                                        }
                                        if is_pending_tui
                                            || should_promote_primary_tui(
                                                &sigs,
                                                &rt.active_cmd.raw_command,
                                                rt.active_cmd.output_start_abs_row,
                                            )
                                        {
                                            rt.in_native_canvas = true;
                                            rt.active_cmd.used_interactive_canvas = true;
                                            rt.active_cmd.promoted_primary_tui = true;
                                            let is_fullscreen_tui = sigs.hidden_cursor_clear_screen
                                                || sigs.hidden_cursor_home_draw
                                                || slice_from_fullscreen_redraw(&rt.cmd_raw_since_start).is_some();
                                            rt.active_cmd.promoted_fullscreen_tui = is_fullscreen_tui;
                                            rt.active_cmd.tui_suppress_until_abs_row = rt
                                                .active_cmd
                                                .tui_suppress_until_abs_row
                                                .max(rt.vt.max_populated_abs_row() + 1);
                                            let (start_r, start_c) = if is_pending_tui || is_fullscreen_tui {
                                                (1, 1)
                                            } else {
                                                (
                                                    rt.active_cmd.cmd_start_vp_row + 1,
                                                    rt.active_cmd.cmd_start_vp_col + 1,
                                                )
                                            };
                                            rt.alt_screen_buf = format!(
                                                "\x1b[2J\x1b[{};{}H{}",
                                                start_r, start_c, rt.cmd_raw_since_start
                                            );
                                            rt.alt_screen_seq = 1;
                                            let seed = rt.alt_screen_buf.clone();
                                            emit_alt_transitions.push((
                                                true,
                                                "native",
                                                false,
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

                                // Wake handshake waiter when new pre-ready data arrives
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
                        for (active, mode, allow_hook_inject, initial_data) in emit_alt_transitions {
                            let _ = app_reader.emit(
                                "unified-pty-alt-screen",
                                UnifiedAltScreenEvent {
                                    session_id: sid_reader.clone(),
                                    active,
                                    mode: mode.to_string(),
                                    allow_hook_inject,
                                    initial_data,
                                },
                            );
                        }
                        if let Some(alt_chunk) = forward_alt_chunk {
                            let _ = app_reader.emit(&alt_data_event, alt_chunk);
                        }
                        if let Some(update) = stream_update {
                            let _ = app_reader.emit("unified-pty-stream", update);
                        }
                        if let Some(st) = state_event {
                            let _ = app_reader.emit("unified-pty-state", st);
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
                let first_res = self.run_single_attempt(
                    &app,
                    &sess,
                    session_id,
                    execution_id,
                    command,
                    &rewritten,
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
                    return self.run_single_attempt(
                        &app,
                        &sess,
                        session_id,
                        execution_id,
                        command,
                        command,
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
                self.run_single_attempt(
                    &app,
                    &sess,
                    session_id,
                    execution_id,
                    command,
                    command,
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
        let effective_exec = if open_native_canvas && !silent_internal && shell_kind != ShellKind::PowerShell {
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
            rt.pending_nest_nonce = pending_nest_nonce;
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
                used_interactive_canvas: false,
                entered_alt_screen: false,
                promoted_primary_tui: false,
                promoted_fullscreen_tui: false,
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
            let _ = app.emit("unified-pty-state", st);
        }

        let wire = build_wire_command(
            shell_kind,
            &effective_exec,
            if is_rewritten { Some(display_command) } else { None },
            silent_internal,
            ps_pre_clear,
        );
        if let Err(e) = sess.write_raw(wire.as_bytes()) {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.active_cmd.phase = ActiveCmdPhase::Idle;
            rt.pending_nest_nonce = None;
            rt.pending_native_canvas = None;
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
                            rt.active_cmd.used_interactive_canvas = true;
                            rt.active_cmd.promoted_repl = true;
                            rt.alt_screen_seq = if rt.alt_screen_buf.is_empty() { 0 } else { 1 };
                            let seed = if rt.alt_screen_buf.is_empty() {
                                None
                            } else {
                                Some(rt.alt_screen_buf.clone())
                            };
                            let st = rt.state_snapshot(session_id);
                            drop(rt);
                            let _ = app.emit(
                                "unified-pty-alt-screen",
                                UnifiedAltScreenEvent {
                                    session_id: session_id.to_string(),
                                    active: true,
                                    mode: "native".to_string(),
                                    allow_hook_inject: pending.allow_hook_inject,
                                    initial_data: seed,
                                },
                            );
                            let _ = app.emit("unified-pty-state", st);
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
                && last_flush.elapsed() >= Duration::from_millis(80)
            {
                let nonces = rt.all_nonces();
                let live_lines = rt
                    .vt
                    .extract_logical_lines_since(rt.active_cmd.output_start_abs_row);
                let (live_out, active_line) = build_clean_output(&live_lines, &nonces, false);

                if rt.pending_nest_nonce.is_none()
                    && !rt.active_cmd.entered_alt_screen
                    && !rt.active_cmd.promoted_primary_tui
                    && rt.active_cmd.last_output_at.elapsed() >= Duration::from_millis(350)
                {
                    let cur_line = rt.vt.current_cursor_line_plain();
                    match classify_idle_cursor_line(&cur_line, &live_out) {
                        IdleCursorKind::ReplPrompt if !rt.active_cmd.user_left_native_canvas => {
                            let seed_str = build_native_canvas_seed(&rt);
                            rt.pending_native_canvas = None;
                            rt.in_native_canvas = true;
                            rt.active_cmd.used_interactive_canvas = true;
                            rt.active_cmd.promoted_repl = true;
                            if rt.last_resize_at.elapsed() < Duration::from_millis(600) {
                                rt.drop_repl_resize_until =
                                    Some(Instant::now() + Duration::from_millis(450));
                            }
                            rt.active_cmd.waiting_for_input = false;
                            rt.alt_screen_buf = seed_str.clone();
                            rt.alt_screen_seq = if seed_str.is_empty() { 0 } else { 1 };
                            let seed = if seed_str.is_empty() { None } else { Some(seed_str) };
                            let st = rt.state_snapshot(session_id);
                            drop(rt);
                            let _ = app.emit(
                                "unified-pty-alt-screen",
                                UnifiedAltScreenEvent {
                                    session_id: session_id.to_string(),
                                    active: true,
                                    mode: "native".to_string(),
                                    allow_hook_inject: false,
                                    initial_data: seed,
                                },
                            );
                            let _ = app.emit("unified-pty-state", st);
                            last_flush = Instant::now();
                            rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                            continue;
                        }
                        IdleCursorKind::ReplPrompt | IdleCursorKind::InlineInputPrompt => {
                            rt.active_cmd.waiting_for_input = true;
                        }
                        IdleCursorKind::Streaming => {
                            rt.active_cmd.waiting_for_input = false;
                        }
                    }
                } else if rt.pending_nest_nonce.is_some()
                    && rt.active_cmd.last_output_at.elapsed() >= Duration::from_millis(250)
                    && line_looks_like_password_prompt(&active_line)
                {
                    rt.active_cmd.waiting_for_input = true;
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

            let (guard, _) = sess
                .notify
                .wait_timeout(rt, Duration::from_millis(80))
                .unwrap_or_else(|e| e.into_inner());
            rt = guard;
        }
    }

    /// Manually switches a currently running unified PTY session into same-PTY `NativeCanvas` mode
    /// (escape hatch for unknown custom interactive CLIs without restarting the running process).
    pub fn enter_native_canvas(&self, app: AppHandle, session_id: &str) -> Result<(), String> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| format!("Unified PTY session {} not found", session_id))?
        };
        let (initial_data, state_ev) = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.vt.in_alt_screen = false;
            rt.pending_native_canvas = None;
            rt.in_native_canvas = true;
            rt.alt_screen_buf.clear();
            rt.alt_screen_seq = 0;
            if rt.active_cmd.phase == ActiveCmdPhase::Running {
                rt.active_cmd.used_interactive_canvas = true;
                if !rt.active_cmd.promoted_primary_tui {
                    rt.active_cmd.promoted_repl = true;
                }
                rt.active_cmd.waiting_for_input = false;
                rt.active_cmd.user_left_native_canvas = false;
                let seed_str = build_native_canvas_seed(&rt);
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
            (seed, rt.state_snapshot(session_id))
        };
        let _ = app.emit(
            "unified-pty-alt-screen",
            UnifiedAltScreenEvent {
                session_id: session_id.to_string(),
                active: true,
                mode: "native".to_string(),
                allow_hook_inject: true,
                initial_data,
            },
        );
        let _ = app.emit("unified-pty-state", state_ev);
        Ok(())
    }

    /// Manually folds `NativeCanvas` or Alt-Screen back to the block stream without killing the running command,
    /// immediately resuming live `unified-pty-stream` emission if a command is still running.
    pub fn leave_native_canvas(&self, app: AppHandle, session_id: &str) -> Result<(), String> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            match guard.get(session_id).cloned() {
                Some(s) => s,
                None => return Ok(()),
            }
        };
        let (state_ev, stream_ev) = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !rt.in_native_canvas && !rt.vt.in_alt_screen {
                return Ok(());
            }
            rt.pending_native_canvas = None;
            rt.in_native_canvas = false;
            rt.vt.in_alt_screen = false;
            rt.alt_screen_buf.clear();
            rt.alt_screen_seq = 0;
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
            (rt.state_snapshot(session_id), stream)
        };
        sess.apply_pending_pty_resize();
        if let Some(upd) = stream_ev {
            let _ = app.emit("unified-pty-stream", upd);
        }
        let _ = app.emit("unified-pty-state", state_ev);
        Ok(())
    }

    /// Explicitly injects the in-memory POSIX block-stream hook into the active `NativeCanvas` shell
    /// when the user confirms they have navigated (e.g. past a bastion menu) into a POSIX shell.
    pub fn inject_hook_into_native(&self, session_id: &str) -> Result<(), String> {
        let sess = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| format!("Unified PTY session {} not found", session_id))?
        };
        let (inner_nonce, cols, rows) = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            let nonce = format!("{:x}", uuid::Uuid::new_v4().as_u128() & 0xFFFF_FFFF);
            rt.pending_nest_nonce = Some(nonce.clone());
            (nonce, rt.vt.cols as u16, rt.vt.rows as u16)
        };
        let hook = build_posix_bootstrap_line(&inner_nonce, cols, rows);
        sess.write_raw(hook.as_bytes())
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

/// Returns true when early output of a deferred `NativeCanvas` CLI indicates the command is missing,
/// prompted a package installer (e.g. CentOS PackageKit), or immediately failed to connect — in all
/// such cases we stay smoothly in the block stream with zero screen jump.
fn should_abort_pending_native_canvas(plain: &str) -> bool {
    let lower = plain.to_ascii_lowercase();
    lower.contains("command not found")
        || lower.contains("install package")
        || lower.contains("is not recognized as an internal or external command")
        || lower.contains("commandnotfoundexception")
        || lower.contains("unable to connect")
        || lower.contains("connection refused")
        || lower.contains("no route to host")
        || lower.contains("name or service not known")
        || lower.contains("nodename nor servname")
        || lower.contains("could not open connection")
        || lower.contains("failed to connect")
        || lower.contains("network is unreachable")
        || lower.contains("temporary failure in name resolution")
        || lower.contains("permission denied")
        || lower.contains("access denied")
        || plain.contains("未找到命令")
        || plain.contains("找不到命令")
        || plain.contains("无法将")
        || plain.contains("不是内部或外部命令")
}

/// Returns true once `telnet` output proves a live remote connection / device banner / prompt arrived
/// (so `Trying <ip>...` alone stays quietly in block stream until the host actually responds).
fn should_promote_telnet_native_canvas(plain: &str) -> bool {
    let lower = plain.to_ascii_lowercase();
    if lower.contains("connected to ")
        || lower.contains("escape character is")
        || lower.contains("copyright")
        || lower.contains("user access verification")
        || lower.contains("login:")
        || lower.contains("username:")
        || lower.contains("user name:")
        || lower.contains("password:")
        || lower.contains("passcode:")
        || lower.contains("press any key")
        || lower.contains("authentication")
    {
        return true;
    }
    // Any non-empty line that is neither `Trying ...` nor a telnet client status line means remote banner arrived
    for line in plain.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let tl = t.to_ascii_lowercase();
        if tl.starts_with("trying ")
            || tl.starts_with("connecting to ")
            || tl.starts_with("telnet:")
            || tl.starts_with("telnet>")
        {
            continue;
        }
        return true;
    }
    false
}

/// Strips internal `__AITM_*__` protocol markers (and pre-start echoed shell wrappers) from raw
/// PTY chunks forwarded into `NativeCanvas` (`xterm.js`) so users never see protocol noise.
/// Locates the start of a full-screen primary-buffer redraw (`CSI H CSI 2J`, `CSI 1;1H CSI 2J`,
/// `CSI 2J`, `CSI H CSI J`, or `CSI 1;1H CSI J`) inside `chunk`, allowing callers to strip any
/// preceding stale Windows ConPTY resize-repaint residue cleanly.
fn slice_from_fullscreen_redraw(chunk: &str) -> Option<&str> {
    let patterns = [
        "\x1b[H\x1b[2J",
        "\x1b[1;1H\x1b[2J",
        "\x1b[2J\x1b[H",
        "\x1b[2J\x1b[1;1H",
        "\x1b[H\x1b[J",
        "\x1b[1;1H\x1b[J",
    ];
    let mut best: Option<usize> = None;
    for pat in &patterns {
        if let Some(idx) = chunk.find(pat) {
            best = Some(best.map_or(idx, |prev| prev.min(idx)));
        }
    }
    best.map(|idx| &chunk[idx..])
}

/// Finds the byte offset immediately after an `__AITM_<nonce>_C__` or `__AITM_<nonce>_C_<seq>__` marker.
fn find_c_marker_end(chunk: &str) -> Option<usize> {
    let mut offset = 0usize;
    while let Some(rel) = chunk[offset..].find("__AITM_") {
        let start = offset + rel;
        let after_prefix = &chunk[start + 7..];
        if let Some(end_rel) = after_prefix.find("__") {
            let body = &after_prefix[..end_rel];
            if let Some(c_pos) = body.find("_C") {
                let tail = &body[c_pos + 2..];
                let valid_tail = tail.is_empty()
                    || (tail.starts_with('_')
                        && tail.len() > 1
                        && tail[1..].bytes().all(|b| b.is_ascii_digit()));
                if valid_tail {
                    return Some(start + 7 + end_rel + 2);
                }
            }
            offset = start + 7 + end_rel + 2;
        } else {
            break;
        }
    }
    None
}

fn strip_native_canvas_protocol_noise(chunk: &str, awaiting_start: bool) -> String {
    let body = if awaiting_start {
        if let Some(c_end) = find_c_marker_end(chunk) {
            chunk[c_end..].trim_start_matches(['\r', '\n'])
        } else {
            // Still receiving outer shell's command echo before `C` marker
            return String::new();
        }
    } else {
        chunk
    };

    if !body.contains("__AITM_") {
        return body.to_string();
    }

    // Strip any inline/trailing `__AITM_<nonce>_...__` marker spans cleanly
    let mut out = String::with_capacity(body.len());
    let mut rest = body;
    while let Some(m_idx) = rest.find("__AITM_") {
        let before = rest[..m_idx].trim_end_matches(['\r', '\n']);
        out.push_str(before);
        let after_prefix = &rest[m_idx + 7..];
        if let Some(end_rel) = after_prefix.find("__") {
            rest = after_prefix[end_rel + 2..].trim_start_matches(['\r', '\n']);
        } else {
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out
}

fn build_wire_command(
    kind: ShellKind,
    exec_command: &str,
    original_for_history: Option<&str>,
    silent_no_history: bool,
    ps_pre_clear: bool,
) -> String {
    let normalized = exec_command.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed = normalized.trim_end_matches('\n');

    match kind {
        ShellKind::PowerShell => {
            let clear_prefix = if ps_pre_clear { "[Console]::Clear(); " } else { "" };
            if !trimmed.contains('\n') && trimmed.is_ascii() {
                format!("{}__ait_c; {}\r", clear_prefix, trimmed)
            } else {
                // Tunnel multi-line or non-ASCII (CJK) PowerShell scripts via UTF-8 Base64 + dot-sourcing
                // so variables, `cd`, `Read-Host`, and Chinese literals execute natively in current scope.
                let b64 = base64::engine::general_purpose::STANDARD.encode(trimmed.as_bytes());
                format!(
                    "{}__ait_c; . ([scriptblock]::Create([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{}'))))\r",
                    clear_prefix, b64
                )
            }
        }
        ShellKind::Bash | ShellKind::Zsh => {
            if !trimmed.contains('\n') {
                if silent_no_history {
                    // Leading space respects HISTCONTROL=ignorespace / HIST_IGNORE_SPACE
                    format!(" {}\r", trimmed)
                } else if let Some(orig) = original_for_history {
                    let escaped = orig.trim().replace('\'', "'\\''");
                    if kind == ShellKind::Zsh {
                        format!(" print -s '{}' 2>/dev/null; {}\r", escaped, trimmed)
                    } else {
                        format!(" history -s '{}' 2>/dev/null; {}\r", escaped, trimmed)
                    }
                } else {
                    format!("{}\r", trimmed)
                }
            } else {
                // Multi-line compound script: decode & dot-source via temp file in current shell so
                // `PS0` fires ONCE, `PROMPT_COMMAND` fires ONCE, and variables/CWD/read persist cleanly!
                let b64 = base64::engine::general_purpose::STANDARD.encode(trimmed.as_bytes());
                format!(
                    " __ait_mf=\"/tmp/.ait_ml_$$.sh\"; printf '%s' '{}' | base64 -d > \"$__ait_mf\"; . \"$__ait_mf\"; __ait_mrc=$?; rm -f \"$__ait_mf\" 2>/dev/null; (exit $__ait_mrc)\r",
                    b64
                )
            }
        }
        ShellKind::Sh => {
            if !trimmed.contains('\n') {
                format!("__ait_c; {}; __ait_emit_d\r", trimmed)
            } else {
                let b64 = base64::engine::general_purpose::STANDARD.encode(trimmed.as_bytes());
                format!(
                    "__ait_c; __ait_mf=\"/tmp/.ait_ml_$$.sh\"; printf '%s' '{}' | base64 -d > \"$__ait_mf\"; . \"$__ait_mf\"; __ait_mrc=$?; rm -f \"$__ait_mf\" 2>/dev/null; (exit $__ait_mrc); __ait_emit_d\r",
                    b64
                )
            }
        }
    }
}

/// Builds SSH CLI arguments & askpass environment for `UnifiedPtyManager::open_ssh`,
/// matching all Vault managed-key, TOTP 2FA, JumpHost, ProxyCommand, X11, and legacy algorithm features.
fn build_unified_ssh_args_and_envs(
    app: &AppHandle,
    sess: &RemoteSessionConfig,
) -> (String, Vec<String>, Vec<(String, String)>, Option<PathBuf>) {
    let mut resolved = sess.clone();

    // Resolve Vault managed SSH key if configured
    if let Some(mk_id) = resolved
        .managed_key_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
    {
        if let Some(vm) = app.try_state::<crate::vault::VaultManager>() {
            if let Ok((key_file, key_pass)) = vm.materialize_managed_key_path(&mk_id) {
                resolved.key_path = Some(key_file.to_string_lossy().to_string());
                if let Some(kp) = key_pass {
                    resolved.password = Some(kp);
                }
            }
        }
    }

    // Resolve live TOTP 2FA code if bound
    let otp_code: Option<String> = resolved
        .totp_entry_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|tid| {
            let vm = app.try_state::<crate::vault::VaultManager>()?;
            crate::totp::generate_code_for_entry(&vm, tid, 4)
                .ok()
                .map(|c| c.code)
        });

    let host = resolved.host.as_deref().unwrap_or("127.0.0.1").trim();
    let port = resolved.port.unwrap_or(22);
    let user = resolved.user.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let target = match user {
        Some(u) => format!("{}@{}", u, host),
        None => host.to_string(),
    };

    #[cfg(target_os = "windows")]
    let null_host = "NUL";
    #[cfg(not(target_os = "windows"))]
    let null_host = "/dev/null";

    let mut envs: Vec<(String, String)> = vec![
        ("TERM".into(), "xterm-256color".into()),
        ("COLORTERM".into(), "truecolor".into()),
        ("CLICOLOR".into(), "1".into()),
    ];

    let mut args: Vec<String> = vec![
        "-tt".into(),
        "-p".into(),
        port.to_string(),
        "-o".into(),
        "StrictHostKeyChecking=no".into(),
        "-o".into(),
        format!("UserKnownHostsFile={}", null_host),
        "-o".into(),
        "LogLevel=ERROR".into(),
        "-o".into(),
        "ConnectTimeout=10".into(),
        "-o".into(),
        "ServerAliveInterval=15".into(),
        "-o".into(),
        "GSSAPIAuthentication=no".into(),
        "-o".into(),
        "AddressFamily=inet".into(),
        "-o".into(),
        "NumberOfPasswordPrompts=1".into(),
        "-o".into(),
        "TCPKeepAlive=yes".into(),
        "-o".into(),
        "IPQoS=lowdelay".into(),
        "-o".into(),
        "Compression=no".into(),
        "-o".into(),
        "CanonicalizeHostname=no".into(),
        "-o".into(),
        "CheckHostIP=no".into(),
    ];

    for arg in remote::get_ssh_algorithm_args(resolved.ssh_algorithms.as_deref()) {
        args.push(arg);
    }

    let has_key = resolved
        .key_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some();
    let has_pass = resolved.password.as_deref().filter(|p| !p.is_empty()).is_some();

    if let Some(k) = resolved.key_path.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
        args.push("-i".into());
        args.push(crate::vault::expand_portable_key_path(k));
        args.push("-o".into());
        args.push("IdentitiesOnly=yes".into());
        args.push("-o".into());
        args.push("PreferredAuthentications=publickey,keyboard-interactive,password".into());
    } else if has_pass {
        args.push("-o".into());
        args.push("PubkeyAuthentication=no".into());
        args.push("-o".into());
        args.push("PreferredAuthentications=password,keyboard-interactive".into());
    }

    if let Some(j) = resolved.jump_host.as_deref().map(str::trim).filter(|j| !j.is_empty()) {
        args.push("-J".into());
        args.push(j.to_string());
    } else if let Some(pc) = resolved
        .proxy_command
        .as_deref()
        .map(str::trim)
        .filter(|pc| !pc.is_empty() && !pc.eq_ignore_ascii_case("none"))
    {
        args.push("-o".into());
        args.push(format!("ProxyCommand={}", pc));
    }

    let resolved_x11_display = if resolved.x11_forwarding == Some(true) {
        args.push("-Y".into());
        args.push("-o".into());
        args.push("ForwardX11=yes".into());
        args.push("-o".into());
        args.push("ForwardX11Trusted=yes".into());
        args.push("-C".into());
        args.push("-o".into());
        args.push("Compression=yes".into());
        Some(
            resolved
                .x11_display
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .or_else(crate::x11::get_active_x11_display_env)
                .unwrap_or_else(|| "127.0.0.1:0.0".to_string()),
        )
    } else {
        None
    };

    let mut cleanup: Option<PathBuf> = None;
    if let Some(pass) = resolved.password.as_deref().filter(|p| !p.is_empty()) {
        if let Some((script_path, auth_dir)) =
            remote::create_ssh_askpass_dir_with_otp(pass, otp_code.as_deref(), "upty")
        {
            envs.push(("SSH_ASKPASS".into(), script_path.to_string_lossy().to_string()));
            envs.push(("SSH_ASKPASS_REQUIRE".into(), "force".into()));
            if resolved_x11_display.is_none() {
                envs.push(("DISPLAY".into(), "1".into()));
            }
            cleanup = Some(auth_dir);
        }
    } else if !has_key && otp_code.is_some() {
        if let Some((script_path, auth_dir)) =
            remote::create_ssh_askpass_dir_with_otp("", otp_code.as_deref(), "upty_otp")
        {
            envs.push(("SSH_ASKPASS".into(), script_path.to_string_lossy().to_string()));
            envs.push(("SSH_ASKPASS_REQUIRE".into(), "force".into()));
            if resolved_x11_display.is_none() {
                envs.push(("DISPLAY".into(), "1".into()));
            }
            cleanup = Some(auth_dir);
        }
    }

    if let Some(disp) = resolved_x11_display {
        envs.push(("DISPLAY".into(), disp));
    }

    args.push(target);
    (crate::resolve_ssh_binary(), args, envs, cleanup)
}

// ---------------------------------------------------------------------------
// 7. Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_protocol_frames_with_cjk_base64_cwd() {
        let nonce = "a1b2c3d4";
        let cwd_b64 = base64::engine::general_purpose::STANDARD.encode("E:\\项目\\测试目录".as_bytes());
        let host_b64 = base64::engine::general_purpose::STANDARD.encode("DEV-PC".as_bytes());
        let user_b64 = base64::engine::general_purpose::STANDARD.encode("alice".as_bytes());
        let os_b64 = base64::engine::general_purpose::STANDARD.encode("Ubuntu 24.04".as_bytes());
        let kn_b64 = base64::engine::general_purpose::STANDARD.encode("6.8.0".as_bytes());

        assert_eq!(
            parse_protocol_frame("__AITM_a1b2c3d4_C__", nonce),
            Some(ProtocolFrame::CommandStart { seq: None })
        );
        assert_eq!(
            parse_protocol_frame("__AITM_a1b2c3d4_C_7__", nonce),
            Some(ProtocolFrame::CommandStart { seq: Some(7) })
        );
        assert_eq!(
            parse_protocol_frame(
                &format!("__AITM_a1b2c3d4_D_127|{}|{}|{}__", cwd_b64, host_b64, user_b64),
                nonce
            ),
            Some(ProtocolFrame::CommandEnd {
                exit_code: 127,
                cwd: "E:\\项目\\测试目录".into(),
                hostname: "DEV-PC".into(),
                user: "alice".into(),
                seq: None,
            })
        );
        assert_eq!(
            parse_protocol_frame(
                &format!("__AITM_a1b2c3d4_D_0|{}|{}|{}|42__", cwd_b64, host_b64, user_b64),
                nonce
            ),
            Some(ProtocolFrame::CommandEnd {
                exit_code: 0,
                cwd: "E:\\项目\\测试目录".into(),
                hostname: "DEV-PC".into(),
                user: "alice".into(),
                seq: Some(42),
            })
        );
        assert_eq!(
            parse_protocol_frame(
                &format!(
                    "__AITM_a1b2c3d4_READY_{}|{}|{}|{}|{}|zsh__",
                    cwd_b64, host_b64, user_b64, os_b64, kn_b64
                ),
                nonce
            ),
            Some(ProtocolFrame::Ready {
                cwd: "E:\\项目\\测试目录".into(),
                hostname: "DEV-PC".into(),
                user: "alice".into(),
                os_name: "Ubuntu 24.04".into(),
                os_kernel: "6.8.0".into(),
                shell_kind: ShellKind::Zsh,
            })
        );
        // Wrong nonce must be ignored
        assert_eq!(parse_protocol_frame("__AITM_deadbeef_C__", nonce), None);
    }

    #[test]
    fn vt_grid_handles_alt_screen_across_fragmented_chunks() {
        let mut vt = VtGrid::new(80, 24);
        let r1 = vt.feed("hello\r\n\x1b[?104");
        assert!(r1.alt_screen_transitions.is_empty());
        assert!(!vt.in_alt_screen);

        let r2 = vt.feed("9hINSIDE_VIM\x1b[?1049lworld\r\n");
        assert_eq!(r2.alt_screen_transitions, vec![true, false]);
        assert!(!vt.in_alt_screen);

        let lines = vt.extract_logical_lines_since(0);
        let joined: String = lines.iter().map(|l| l.plain.as_str()).collect::<Vec<_>>().join("|");
        assert!(joined.contains("hello"));
        assert!(joined.contains("world"));
        assert!(!joined.contains("INSIDE_VIM"));
    }

    #[test]
    fn vt_grid_handles_cr_progress_and_soft_wrap_rejoin() {
        let mut vt = VtGrid::new(20, 10);
        vt.feed("Downloading 20%\rDownloading 100%\r\n");
        vt.feed("0123456789abcdefghijKLMNOP\r\n");
        let lines = vt.extract_logical_lines_since(0);
        assert_eq!(lines[0].plain, "Downloading 100%");
        assert_eq!(lines[1].plain, "0123456789abcdefghijKLMNOP");
    }

    #[test]
    fn vt_grid_parses_native_osc_133_and_osc_7() {
        let mut vt = VtGrid::new(80, 24);
        let res = vt.feed("\x1b]133;A\x07\x1b]7;file://host/var/log%20dir\x07\x1b]133;C\x07ok\r\n\x1b]133;D;42\x07");
        assert_eq!(
            res.osc_signals,
            vec![
                OscNativeSignal::PromptStart,
                OscNativeSignal::Cwd("/var/log dir".into()),
                OscNativeSignal::CommandStart,
                OscNativeSignal::CommandEnd(42),
            ]
        );
    }

    #[test]
    fn switch_classifier_distinguishes_switches_from_linux() {
        assert!(looks_like_network_switch_banner("Warning: Huawei VRP\n<Core-SW-01>"));
        assert!(looks_like_network_switch_banner("New H3C Technologies\n[H3C-Core]"));
        assert!(looks_like_network_switch_banner("\n<SwitchA>"));
        assert!(!looks_like_network_switch_banner("Welcome to Ubuntu 24.04 LTS\n[root@web01 ~]# "));
        assert!(!looks_like_network_switch_banner("Last login: Mon Dec 1\nubuntu@ip-10-0-0-1:~$ "));
    }

    #[test]
    fn password_prompt_hint_detects_bilingual_prompts() {
        assert!(line_looks_like_password_prompt("[sudo] password for root: "));
        assert!(line_looks_like_password_prompt("请输入密码："));
        assert!(line_looks_like_password_prompt("Enter API Key: "));
        assert!(!line_looks_like_password_prompt("Total memory: 16GB"));
        assert!(!line_looks_like_password_prompt("Enter name: "));
    }

    #[test]
    fn vt_grid_clear_screen_preserves_monotonic_abs_rows() {
        let mut vt = VtGrid::new(80, 24);
        vt.feed("line1\r\nline2\r\n\r\n\r\n");
        let before_clear = vt.abs_cursor_row();
        assert!(before_clear >= 4);
        vt.feed("\x1b[2J\x1b[H");
        let after_clear = vt.abs_cursor_row();
        assert!(after_clear > before_clear, "abs_cursor_row must not regress after CSI 2 J");
        vt.feed("__AITM_dead1234_D_0|||__\r\n");
        let lines = vt.extract_logical_lines_since(after_clear);
        assert!(lines.iter().any(|l| parse_protocol_frame(&l.plain, "dead1234").is_some()));
    }

    #[test]
    fn launcher_rewriter_and_native_canvas_classifier_work() {
        let nonce = "cafebabe";
        let loader = build_nested_posix_loader_cmd(nonce, 120, 36, true);
        // Critical quoting safety invariant for both Linux Bash/Zsh AND Windows PowerShell:
        assert!(!loader.contains('$'), "loader must not contain `$` to prevent outer double-quote expansion");
        assert!(!loader.contains('"'), "loader must not contain double quotes");
        assert!(loader.contains("exec bash --rcfile /tmp/.ait_r_"), "loader must launch single exec bash --rcfile with self-deleting 0600 hook");

        // Hook script must prioritize `id -un` over `$USER` so non-login `su` reports `root`,
        // and stay 100% strict POSIX `sh`-parseable (no `${BASH_VERSINFO[0]}` or bare Zsh array syntax)
        // so Alpine/BusyBox `ash` and Debian `dash` containers execute it cleanly.
        let hook = build_posix_hook_script(nonce, true, true, false);
        assert!(hook.contains("$(id -un 2>/dev/null||printf '%s' \"${USER:-}\")"));
        assert!(!hook.contains("BASH_VERSINFO["), "must not contain bash array syntax that breaks BusyBox ash/dash");
        assert!(loader.contains("ENV=/tmp/.ait_r_"), "loader must support Alpine/BusyBox POSIX sh via ENV");

        // Deferred NativeCanvas telnet guards (zero screen jump on missing command / Connection refused / Trying...)
        assert!(should_abort_pending_native_canvas("bash: telnet: command not found...\nInstall package 'telnet'? [N/y]"));
        assert!(should_abort_pending_native_canvas("Trying 10.0.0.1...\ntelnet: Unable to connect to remote host: Connection refused"));
        assert!(!should_promote_telnet_native_canvas("Trying 10.0.0.1...\n"));
        assert!(should_promote_telnet_native_canvas("Trying 10.0.0.28...\nConnected to 10.0.0.28.\nEscape character is '^]'.\n"));
        assert!(should_promote_telnet_native_canvas("**** Copyright New H3C ****\nlogin: "));

        // Zero command-name whitelist for ALL TUIs & line-oriented REPLs: `telnet`, `mysql`, `sqlplus`,
        // `python3`, `redis-cli`, `top`, `claude`, `watch` all launch as `LauncherPlan::Normal` and
        // promote dynamically at runtime via CSI VT signals or idle-cursor REPL prompt detection!
        for cmd in [
            "telnet 10.0.0.28",
            "mysql -u root -p",
            "sqlplus / as sysdba",
            "python3",
            "python3 app.py",
            "redis-cli ping",
            "redis-cli -h 127.0.0.1",
            "top",
            "watch df -h",
        ] {
            assert_eq!(
                classify_and_rewrite_command(cmd, ShellKind::Bash, nonce, 120, 36),
                LauncherPlan::Normal,
                "expected Normal (zero whitelist) for `{}`",
                cmd
            );
        }
        assert_eq!(
            classify_and_rewrite_command("claude", ShellKind::PowerShell, nonce, 120, 36),
            LauncherPlan::Normal
        );

        // Protocol-standard Primary-Buffer TUI detection unit tests:
        // 1. Linux procps-ng `top` emits CSI ?1h + ?25l + H + 2J
        let mut vt_top = VtGrid::new(120, 30);
        let res_top = vt_top.feed("\x1b[?1h\x1b=\x1b[?25l\x1b[H\x1b[2Jtop - 19:20:05");
        assert!(res_top.tui_signals.app_cursor_keys);
        assert!(res_top.tui_signals.hidden_cursor_clear_screen);
        assert!(should_promote_primary_tui(&res_top.tui_signals, "top", 5));
        assert!(!should_promote_primary_tui(&res_top.tui_signals, "clear", 5));

        // 2. Claude Code / Ink / Codex / Gemini emit ?2026h, ?2004h, ?1004h, or Kitty `>1u`
        let mut vt_claude = VtGrid::new(120, 30);
        let res_sync = vt_claude.feed("\x1b[?2026h\x1b[?25lAccessing workspace:");
        assert!(res_sync.tui_signals.sync_output);
        assert!(should_promote_primary_tui(&res_sync.tui_signals, "claude", 10));

        let mut vt_bp = VtGrid::new(120, 30);
        let res_bp = vt_bp.feed("\x1b[?2004h\x1b[>1u");
        assert!(res_bp.tui_signals.bracketed_paste);
        assert!(res_bp.tui_signals.kitty_keyboard);
        assert!(should_promote_primary_tui(&res_bp.tui_signals, "codex", 10));

        // 3. ConPTY 2D cursor takeover above output_start_abs_row (e.g. Claude/top on Windows ConPTY)
        let mut vt_conpty = VtGrid::new(120, 30);
        vt_conpty.feed("line0\r\nline1\r\nline2\r\nline3\r\nline4\r\nline5\r\n");
        let start_row = vt_conpty.abs_cursor_row();
        let res_jump = vt_conpty.feed("\x1b[?25l\x1b[2;1HAccessing workspace:");
        assert!(should_promote_primary_tui(&res_jump.tui_signals, "claude", start_row));

        // 3b. ConPTY `top` on a fresh SSH tab (`output_start_abs_row = 1`) where ConPTY strips `?1h` and omits `2J`
        let mut vt_fresh_top = VtGrid::new(120, 30);
        let res_fresh = vt_fresh_top.feed("\x1b[?25l\x1b[Htop - 20:36:28 up 1 day");
        assert!(res_fresh.tui_signals.hidden_cursor_home_draw);
        assert!(should_promote_primary_tui(&res_fresh.tui_signals, "top", 1));
        assert!(!should_promote_primary_tui(&res_fresh.tui_signals, "Clear-Host", 1));
        // Repeated frame at row 0 still reports min_repositioned_abs_row = Some(0)
        let res_fresh_2 = vt_fresh_top.feed("\x1b[1;1Htop - 20:36:31 up 1 day");
        assert_eq!(res_fresh_2.tui_signals.min_repositioned_abs_row, Some(0));

        // 4. Normal linear commands & progress bars (curl `\r`, docker pull `CSI 2A` within own output) MUST NOT promote
        let mut vt_prog = VtGrid::new(120, 30);
        vt_prog.feed("cmd\r\n");
        let cmd_start = vt_prog.abs_cursor_row();
        vt_prog.feed("layer1: 10%\r\nlayer2: 20%\r\nlayer3: 30%\r\n");
        let res_prog = vt_prog.feed("\x1b[2A\x1b[2Klayer1: 99%\r\n");
        assert!(!should_promote_primary_tui(&res_prog.tui_signals, "docker pull alpine", cmd_start));

        // 5. DSR `CSI 6n` cursor position query detection
        let mut vt_dsr = VtGrid::new(120, 30);
        let res_dsr = vt_dsr.feed("hello\x1b[6n");
        assert!(res_dsr.tui_signals.dsr_cursor_pos_requested);

        // 6. PowerShell pre-clear ordering: `[Console]::Clear()` MUST precede `__ait_c;`
        let ps_wire = build_wire_command(ShellKind::PowerShell, "node", None, false, true);
        assert_eq!(ps_wire, "[Console]::Clear(); __ait_c; node\r");

        // 7. PowerShell Clear-Host (`CSI 1;1H` without `CSI 2J`) reports dirty_row_range on row 0/1
        let mut vt_ch = VtGrid::new(80, 24);
        vt_ch.feed("r0\r\nr1\r\nr2\r\nr3\r\nr4\r\nr5\r\n");
        let prev_scan = vt_ch.abs_cursor_row() + 1;
        let res_ch = vt_ch.feed("\x1b[1;1H   \x1b[2;1H__AITM_cafebabe_D_0|||__\r\n");
        let (dlo, dhi) = res_ch.dirty_row_range.expect("expected dirty_row_range");
        assert!(dlo < prev_scan && dhi < prev_scan);
        let recovered = vt_ch.extract_logical_lines_since(dlo);
        assert!(recovered.iter().any(|l| parse_protocol_frame(&l.plain, "cafebabe").is_some()));

        // Nested Zsh loader invariants (single base64 copy, zero `$`/`"`, launches real `zsh -i` via ZDOTDIR)
        let zsh_loader = build_nested_zsh_loader_cmd(nonce, 120, 36);
        assert!(!zsh_loader.contains('$'), "zsh loader must not contain `$`");
        assert!(!zsh_loader.contains('"'), "zsh loader must not contain double quotes");
        assert!(zsh_loader.contains("ZDOTDIR=/tmp/.ait_z_cafebabe exec zsh -i"));
        assert!(zsh_loader.len() < 3900, "zsh loader must stay under Linux N_TTY_BUF_SIZE=4096 (got {})", zsh_loader.len());
        match classify_and_rewrite_command("zsh", ShellKind::Bash, nonce, 120, 36) {
            LauncherPlan::HookedNested { rewritten, .. } => {
                assert!(rewritten.contains("ZDOTDIR=/tmp/.ait_z_"));
                assert!(rewritten.contains("exec zsh -i"));
            }
            other => panic!("expected HookedNested for bare zsh, got {:?}", other),
        }
        match classify_and_rewrite_command("docker exec -it dev zsh", ShellKind::Bash, nonce, 120, 36) {
            LauncherPlan::HookedNested { rewritten, .. } => {
                assert!(rewritten.starts_with("docker exec -it dev sh -c \""));
                assert!(rewritten.contains("exec zsh -i"));
            }
            other => panic!("expected HookedNested for docker exec zsh, got {:?}", other),
        }

        // Ephemeral VtGrid with ignore_alt_mode renders Alt-Screen (`less`/`vim`) content cleanly
        let mut alt_vt = VtGrid::new(80, 24);
        alt_vt.ignore_alt_mode = true;
        alt_vt.feed("\x1b[?1049h\x1b[H\x1b[2JLINE_119\r\nLINE_120\r\n");
        let rendered: String = alt_vt
            .extract_logical_lines_since(0)
            .into_iter()
            .map(|l| l.plain)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(rendered.contains("LINE_120"), "rendered={}", rendered);

        // Hooked nested launchers (su, sudo, ssh from Linux AND PowerShell, docker/kubectl, bare bash)
        match classify_and_rewrite_command("su", ShellKind::Bash, nonce, 120, 36) {
            LauncherPlan::HookedNested { rewritten, allow_raw_fallback, .. } => {
                assert!(rewritten.starts_with("su -c \"stty cols 120 rows 36"));
                assert!(!allow_raw_fallback);
            }
            other => panic!("expected HookedNested for su, got {:?}", other),
        }
        match classify_and_rewrite_command("su - root", ShellKind::Bash, nonce, 120, 36) {
            LauncherPlan::HookedNested { rewritten, .. } => {
                assert!(rewritten.starts_with("su -c \""));
                assert!(rewritten.ends_with("\" - root"));
            }
            other => panic!("expected HookedNested for su - root, got {:?}", other),
        }
        match classify_and_rewrite_command("sudo -i", ShellKind::Bash, nonce, 120, 36) {
            LauncherPlan::HookedNested { rewritten, allow_raw_fallback, .. } => {
                assert!(rewritten.starts_with("sudo sh -c \""));
                assert!(allow_raw_fallback);
            }
            other => panic!("expected HookedNested for sudo -i, got {:?}", other),
        }
        match classify_and_rewrite_command("ssh root@10.0.2.19", ShellKind::PowerShell, nonce, 120, 36) {
            LauncherPlan::HookedNested { rewritten, allow_raw_fallback, .. } => {
                assert!(rewritten.starts_with("ssh -t root@10.0.2.19 \""));
                assert!(allow_raw_fallback);
            }
            other => panic!("expected HookedNested for PowerShell ssh, got {:?}", other),
        }
        match classify_and_rewrite_command("docker exec -it nginx bash", ShellKind::Bash, nonce, 120, 36) {
            LauncherPlan::HookedNested { rewritten, .. } => {
                assert!(rewritten.starts_with("docker exec -it nginx sh -c \""));
            }
            other => panic!("expected HookedNested for docker exec, got {:?}", other),
        }
        match classify_and_rewrite_command("bash", ShellKind::Bash, nonce, 120, 36) {
            LauncherPlan::HookedNested { rewritten, .. } => {
                assert!(rewritten.starts_with("sh -c \""));
            }
            other => panic!("expected HookedNested for bare bash, got {:?}", other),
        }

        // Non-nested / one-shot commands must remain Normal
        assert_eq!(
            classify_and_rewrite_command("ssh root@10.0.2.19 uptime", ShellKind::Bash, nonce, 120, 36),
            LauncherPlan::Normal
        );
        assert_eq!(
            classify_and_rewrite_command("su -c id", ShellKind::Bash, nonce, 120, 36),
            LauncherPlan::Normal
        );
        assert_eq!(
            classify_and_rewrite_command("ping www.baidu.com", ShellKind::Bash, nonce, 120, 36),
            LauncherPlan::Normal
        );
        assert_eq!(
            classify_and_rewrite_command("vim /etc/hosts", ShellKind::Bash, nonce, 120, 36),
            LauncherPlan::Normal
        );

        // NativeCanvas protocol noise stripping (both legacy `_C__` and monotonic `_C_<seq>__`) & ESC c alt-screen reset
        assert_eq!(
            strip_native_canvas_protocol_noise(" __ait_c; telnet 10.0.0.28\r\n__AITM_4aecafe5_C__\r\nTrying 10.0.0.28...\r\n", true),
            "Trying 10.0.0.28...\r\n"
        );
        assert_eq!(
            strip_native_canvas_protocol_noise(" __ait_c; python\r\n__AITM_4aecafe5_C_12__\r\nPython 3.11.0\r\n>>> ", true),
            "Python 3.11.0\r\n>>> "
        );
        assert_eq!(
            strip_native_canvas_protocol_noise("Trying 10.0.0.28...\r\n__AITM_4aecafe5_D_1|a|b|c__\r\n", false),
            "Trying 10.0.0.28..."
        );

        // ConPTY `C`-coalescing recovery: strong primary-buffer TUI signals (like `top`) pass
        // `has_unambiguous_primary_tui_signal`, while Bash 5.1 readline `?2004h` and `clear` do not.
        let mut vt_pending_top = VtGrid::new(120, 36);
        let r_ptop = vt_pending_top.feed("\x1b[?25l\x1b[1;1Htop - 21:00:00 up 1 day");
        assert!(has_unambiguous_primary_tui_signal(&r_ptop.tui_signals, "top"));
        assert!(!has_unambiguous_primary_tui_signal(&r_ptop.tui_signals, "clear"));

        let mut vt_bp = VtGrid::new(120, 36);
        let r_bp = vt_bp.feed("\x1b[?2004h");
        assert!(!has_unambiguous_primary_tui_signal(&r_bp.tui_signals, "ls"));
        assert!(!should_promote_primary_tui(&r_bp.tui_signals, "mysql", 0));

        // Bare `libedit` smkx (`CSI ?1h`) without 2D cursor/hidden-cursor signals also stays a REPL
        let mut vt_libedit = VtGrid::new(120, 36);
        let r_le = vt_libedit.feed("\x1b[?1h\x1b=mysql> ");
        assert!(!has_unambiguous_primary_tui_signal(&r_le.tui_signals, "mysql"));
        assert!(!should_promote_primary_tui(&r_le.tui_signals, "mysql", 0));

        // Bash 4.4+/5.x hook emits monotonic sequenced `C` markers via `PS0`
        let bash_hook = build_posix_hook_script(nonce, false, false, true);
        assert!(bash_hook.contains("shopt -s promptvars"));
        assert!(bash_hook.contains(&format!("PS0='\\n__AITM_{}_C_${{__ait_c_next}}__\\n'", nonce)));

        // Nested loader must stay compact (< 2400 bytes, well under Linux N_TTY_BUF_SIZE = 4096)
        // AND restore `/dev/tty` job control via `script -q -c` when `su -c` detaches controlling TTY
        let compact_loader = build_nested_posix_loader_cmd(nonce, 120, 36, false);
        assert!(
            compact_loader.contains("(: </dev/tty)") && compact_loader.contains("exec script -q -c"),
            "nested loader must re-attach PTY job control when /dev/tty is absent"
        );
        assert!(
            compact_loader.len() < 2400,
            "nested loader unexpectedly large: {} bytes",
            compact_loader.len()
        );

        // Zero-whitelist runtime idle-cursor classification (REPLs vs inline prompts vs progress/streaming)
        for repl in [
            "SQL> ",
            "RMAN> ",
            "LSNRCTL> ",
            "mysql> ",
            "MariaDB [(none)]> ",
            "postgres=# ",
            "gsql=> ",
            "db2 => ",
            "127.0.0.1:6379> ",
            "sqlite> ",
            ">>> ",
            "> ",
            "(gdb) ",
            "In [1]: ",
            "custom-erp-cli> ",
            "<H3C>",
        ] {
            assert_eq!(
                classify_idle_cursor_line(repl, ""),
                IdleCursorKind::ReplPrompt,
                "expected ReplPrompt for `{}`",
                repl
            );
        }
        assert_eq!(
            classify_idle_cursor_line("Username: ", "Connected to 10.0.0.28.\nEscape character is '^]'.\n"),
            IdleCursorKind::ReplPrompt
        );
        for inline_prompt in [
            "Password: ",
            "[sudo] password for root: ",
            "Is this ok [y/d/N]: ",
            "Do you want to continue? [Y/n] ",
            "Are you sure you want to continue connecting (yes/no)? ",
            "Enter name: ",
            "Command (m for help): ",
        ] {
            assert_eq!(
                classify_idle_cursor_line(inline_prompt, ""),
                IdleCursorKind::InlineInputPrompt,
                "expected InlineInputPrompt for `{}`",
                inline_prompt
            );
        }
        for streaming in [
            "",
            "   ",
            "########## 42.3%",
            "12.5 MB/s ETA 0:10",
            "Compiling core... ",
            "</div>",
            "<html lang=\"en\">",
            "This is a long prose log line pointing ->",
        ] {
            assert_eq!(
                classify_idle_cursor_line(streaming, ""),
                IdleCursorKind::Streaming,
                "expected Streaming for `{}`",
                streaming
            );
        }
        // `current_cursor_line_plain` preserves exact trailing space for cursor-aligned NativeCanvas seeding
        let mut vt_sql = VtGrid::new(80, 24);
        vt_sql.feed("Connected to Oracle\r\nSQL> ");
        assert_eq!(vt_sql.current_cursor_line_plain(), "SQL> ");
        // ConPTY REPL resize-repaint guard drops full-viewport history dumps & CSI r;cH cursor jumps
        // but never drops real REPL output or authenticated `__AITM_` markers
        assert!(is_conpty_repl_resize_repaint("\x1b[?25l\x1b[1;1H tail -n 150 ~/.bash_history\r\nSQL> "));
        assert!(is_conpty_repl_resize_repaint("\x1b[Hdf -h\r\n"));
        assert!(is_conpty_repl_resize_repaint("\x1b[12;7Hmysql> "));
        assert!(is_conpty_repl_resize_repaint("\x1b[2Jmysql> "));
        assert!(!is_conpty_repl_resize_repaint("SQL> SELECT 1 FROM dual;\r\n"));
        assert!(!is_conpty_repl_resize_repaint("mysql> SHOW DATABASES;\r\n"));
        assert!(!is_conpty_repl_resize_repaint("\x1b[1;1H__AITM_cafebabe_D_0|a|b|c|1__\r\n"));
        // Nested loader restores `erase '^?'` before `script` captures termios so `/u1/usr/oracle/.profile` never leaves `^H`
        assert!(compact_loader.contains("erase '^?'"));

        // Primary-buffer 2D TUI (`top`) multi-frame suppression preserves post-TUI output only
        let mut vt_top = VtGrid::new(80, 10);
        vt_top.feed("\x1b[?25l\x1b[H\x1b[2Jtop - 21:00:01\r\nTasks: 100\r\n");
        let mut suppress_until = vt_top.max_populated_abs_row() + 1;
        vt_top.feed("\x1b[?25l\x1b[H\x1b[2Jtop - 21:00:04\r\nTasks: 101\r\n");
        suppress_until = suppress_until.max(vt_top.max_populated_abs_row() + 1);
        vt_top.feed("\x1b[10;1H\x1b[?1l\x1b>\x1b[?25h\x1b[K\r\n");
        suppress_until = suppress_until.max(vt_top.max_populated_abs_row() + 1);
        let d_start = vt_top.abs_cursor_row();
        vt_top.feed("__AITM_cafebabe_D_0|||1__\r\n");
        let top_out: Vec<LogicalLine> = vt_top
            .extract_logical_lines_since(suppress_until)
            .into_iter()
            .filter(|row| row.end_abs_row < d_start)
            .collect();
        assert!(top_out.is_empty(), "expected zero stacked top frames on exit, got {:?}", top_out.len());

        // ConPTY stale resize-repaint stripping keeps only the clean SIGWINCH full-screen redraw
        assert_eq!(
            slice_from_fullscreen_redraw("stty size\r\n28 113\r\n\x1b[H\x1b[2Jtop - 22:15:00"),
            Some("\x1b[H\x1b[2Jtop - 22:15:00")
        );
        assert_eq!(slice_from_fullscreen_redraw("stty size\r\n28 113\r\n"), None);

        let mut vt = VtGrid::new(80, 24);
        vt.feed("\x1b[?1049hALT");
        assert!(vt.in_alt_screen);
        let ris = vt.feed("\x1bcPRIMARY");
        assert!(!vt.in_alt_screen);
        assert_eq!(ris.alt_screen_transitions, vec![false]);

        // Coalesced ConPTY pre-`C` wrapped command echo (`CSI 5;1H` + Bash 5.1 `?2004h`) + `curl -#`
        // progress bar MUST NOT falsely promote `curl -#` into NativeCanvas.
        let mut vt_curl = VtGrid::new(120, 36);
        vt_curl.feed("\r\n\r\n\r\n\r\n\r\n");
        let coalesced_curl = format!(
            "\x1b[?2004h\x1b[5;1H __ait_c; curl -# -L -o /tmp/a.img https://example.com/a.img\r\n__AITM_{}_C_1__\r\n\x1b[?25l\x1b[8;1H####  12.3%\x1b[?25h",
            nonce
        );
        let (pre_c, post_c) = split_at_c_marker(&coalesced_curl, nonce).expect("expected C split");
        vt_curl.feed(pre_c);
        vt_curl.clear_pending_home_draw();
        let output_start = vt_curl.abs_cursor_row();
        let post_curl_res = vt_curl.feed(post_c);
        assert!(
            !should_promote_primary_tui(&post_curl_res.tui_signals, "curl -# -L -o /tmp/a.img https://example.com/a.img", output_start),
            "curl -# with coalesced pre-C echo must stay in Block Stream"
        );

        // Coalesced `C` marker followed immediately by `top` still promotes cleanly on the first chunk
        let mut vt_coalesced_top = VtGrid::new(120, 36);
        let coalesced_top = format!(
            "\x1b[1;1H __ait_c; top\r\n__AITM_{}_C_2__\r\n\x1b[?25l\x1b[1;1Htop - 23:55:00 up 1 day\r\nTasks: 120\r\n%Cpu(s): 1.0",
            nonce
        );
        let (pre_t, post_t) = split_at_c_marker(&coalesced_top, nonce).expect("expected top C split");
        vt_coalesced_top.feed(pre_t);
        vt_coalesced_top.clear_pending_home_draw();
        let top_start = vt_coalesced_top.abs_cursor_row();
        let post_top_res = vt_coalesced_top.feed(post_t);
        assert!(
            should_promote_primary_tui(&post_top_res.tui_signals, "top", top_start),
            "coalesced C + top must still promote to NativeCanvas"
        );

        // ConPTY temporary cursor-blink on row 0 (`\x1b[?25l\x1b[1;1H#### 10%\x1b[?25h`) must NOT
        // set `hidden_cursor_home_draw` or promote a progress bar sitting on row 0.
        let mut vt_row0_blink = VtGrid::new(120, 36);
        let r_blink = vt_row0_blink.feed("\x1b[?25l\x1b[1;1H####  10.0%\x1b[?25h");
        assert!(!r_blink.tui_signals.hidden_cursor_home_draw);
        assert!(!should_promote_primary_tui(&r_blink.tui_signals, "curl -# https://example.com", 0));

        // Inline primary-buffer TUI (e.g. Windows PowerShell ConPTY `claude`) starting at row 5:
        // seeding `alt_screen_buf` with `\x1b[2J\x1b[6;1H` (matching `cmd_start_vp_row + 1`) keeps
        // subsequent ConPTY absolute `CSI r;c H` partial diffs aligned to the exact row (zero overlap).
        let mut vt_live = VtGrid::new(120, 28);
        let pre_cmd = format!("Width Height\r\n-----\r\n  120\r\n __ait_c; claude\r\n__AITM_{}_C_1__\r\n", nonce);
        vt_live.feed(&pre_cmd);
        let start_vp_row = vt_live.cursor_row;
        let start_vp_col = vt_live.cursor_col;
        assert_eq!(start_vp_row, 5);
        let claude_init = "\x1b[?2026hSecurity guide\r\n\r\n> 1. Yes, I trust this folder\r\n  2. No, exit";
        let conpty_arrow_diff = "\x1b[8;1H \x1b[9;1H>";
        vt_live.feed(claude_init);
        vt_live.feed(conpty_arrow_diff);

        let mut alt_vt = VtGrid::new(120, 28);
        alt_vt.ignore_alt_mode = true;
        let seeded = format!("\x1b[2J\x1b[{};{}H{}", start_vp_row + 1, start_vp_col + 1, claude_init);
        alt_vt.feed(&seeded);
        alt_vt.feed(conpty_arrow_diff);
        let alt_text: String = alt_vt
            .extract_logical_lines_since(0)
            .into_iter()
            .map(|l| l.plain)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(alt_text.contains("Security guide"), "Security guide must remain intact, got:\n{}", alt_text);
        assert!(alt_text.contains("  1. Yes, I trust this folder"), "row 8 cursor should clear cleanly, got:\n{}", alt_text);
        assert!(alt_text.contains("> 2. No, exit"), "row 9 cursor should move to option 2 cleanly, got:\n{}", alt_text);
    }

    #[test]
    fn split_repl_statements_handles_sql_plsql_python_and_generic() {
        // 1. Two Oracle SELECT statements separated by a blank line (exact real-world case)
        let dg_sql = "SELECT NAME, VALUE, DATUM_TIME FROM V$DATAGUARD_STATS WHERE NAME IN ('transport lag', 'apply lag');\n\nSELECT PROCESS, STATUS, SEQUENCE#, BLOCK# FROM V$MANAGED_STANDBY WHERE PROCESS LIKE 'MRP%';";
        let dg_parts = split_repl_statements(dg_sql, "SQL> ");
        assert_eq!(dg_parts.len(), 2);
        assert!(dg_parts[0].starts_with("SELECT NAME, VALUE"));
        assert!(dg_parts[1].starts_with("SELECT PROCESS, STATUS"));

        // 2. SQL*Plus meta commands + multi-line SELECT (with blank line inside SELECT stripped safely)
        let meta_sql = "SET LINESIZE 200\nSET PAGESIZE 50\n-- check lag\nSELECT\n  NAME,\n\n  VALUE\nFROM V$DATAGUARD_STATS;";
        let meta_parts = split_repl_statements(meta_sql, "SQL> ");
        assert_eq!(meta_parts.len(), 3);
        assert_eq!(meta_parts[0], "SET LINESIZE 200");
        assert_eq!(meta_parts[1], "SET PAGESIZE 50");
        assert_eq!(meta_parts[2], "SELECT\n  NAME,\n  VALUE\nFROM V$DATAGUARD_STATS;");

        // 3. Oracle PL/SQL block with internal semicolons + `/` terminator followed by SELECT
        let plsql = "BEGIN\n  DBMS_OUTPUT.PUT_LINE('a;b');\n  NULL;\nEND;\n/\nSELECT 'x;y' FROM DUAL;";
        let plsql_parts = split_repl_statements(plsql, "SQL> ");
        assert_eq!(plsql_parts.len(), 2);
        assert!(plsql_parts[0].starts_with("BEGIN") && plsql_parts[0].ends_with('/'));
        assert_eq!(plsql_parts[1], "SELECT 'x;y' FROM DUAL;");

        // 4. Multiple MySQL statements on same line + psql backslash commands
        let my_parts = split_repl_statements("SHOW DATABASES; USE demo;\nSHOW TABLES;", "mysql> ");
        assert_eq!(my_parts, vec!["SHOW DATABASES;", "USE demo;", "SHOW TABLES;"]);
        let pg_parts = split_repl_statements("\\l\n\\dt\nSELECT 1;", "postgres=# ");
        assert_eq!(pg_parts, vec!["\\l", "\\dt", "SELECT 1;"]);

        // 5. Python REPL groups indented block with committing trailing newline
        let py_parts = split_repl_statements("import os\nfor i in range(2):\n    print(i)\nprint('ok')", ">>> ");
        assert_eq!(py_parts.len(), 3);
        assert_eq!(py_parts[0], "import os");
        assert_eq!(py_parts[1], "for i in range(2):\n    print(i)\n");
        assert_eq!(py_parts[2], "print('ok')");

        // 6. Generic / switch / redis REPL splits non-empty lines sequentially
        let sw_parts = split_repl_statements("display version\n\ndisplay ip interface brief", "<Huawei>");
        assert_eq!(sw_parts, vec!["display version", "display ip interface brief"]);
    }
}
