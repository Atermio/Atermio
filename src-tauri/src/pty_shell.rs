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
    /// Zero-width combining marks / ZWJ sequences / variation selectors attached to `ch`
    extra: String,
}

impl VtCell {
    fn blank() -> Self {
        Self {
            ch: ' ',
            sgr: String::new(),
            width: 1,
            extra: String::new(),
        }
    }

    /// Blank cell carrying only the active background color (xterm Background Color Erase).
    fn blank_with_bg(bg_sgr: &str) -> Self {
        Self {
            ch: ' ',
            sgr: bg_sgr.to_string(),
            width: 1,
            extra: String::new(),
        }
    }
}

/// A single SGR color value (16-color index, 256-color index, or 24-bit truecolor).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum VtColor {
    /// Basic/bright palette index encoded as the raw SGR code (30-37 / 90-97 for fg, 40-47 / 100-107 for bg)
    Basic(u16),
    Indexed(u8),
    Rgb(u8, u8, u8),
}

/// Structured, accumulating SGR state (bold + red stays bold-red; `22`/`39` reset individually).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct VtStyle {
    bold: bool,
    dim: bool,
    italic: bool,
    underline: bool,
    blink: bool,
    inverse: bool,
    hidden: bool,
    strike: bool,
    fg: Option<VtColor>,
    bg: Option<VtColor>,
}

impl VtStyle {
    fn is_default(&self) -> bool {
        *self == VtStyle::default()
    }

    fn push_color(parts: &mut Vec<String>, color: VtColor, is_fg: bool) {
        match color {
            VtColor::Basic(code) => parts.push(code.to_string()),
            VtColor::Indexed(i) => parts.push(format!("{};5;{}", if is_fg { 38 } else { 48 }, i)),
            VtColor::Rgb(r, g, b) => {
                parts.push(format!("{};2;{};{};{}", if is_fg { 38 } else { 48 }, r, g, b))
            }
        }
    }

    /// Canonical SGR escape for this style (empty string for the default style).
    fn to_sgr(&self) -> String {
        if self.is_default() {
            return String::new();
        }
        let mut parts: Vec<String> = Vec::new();
        if self.bold {
            parts.push("1".into());
        }
        if self.dim {
            parts.push("2".into());
        }
        if self.italic {
            parts.push("3".into());
        }
        if self.underline {
            parts.push("4".into());
        }
        if self.blink {
            parts.push("5".into());
        }
        if self.inverse {
            parts.push("7".into());
        }
        if self.hidden {
            parts.push("8".into());
        }
        if self.strike {
            parts.push("9".into());
        }
        if let Some(c) = self.fg {
            Self::push_color(&mut parts, c, true);
        }
        if let Some(c) = self.bg {
            Self::push_color(&mut parts, c, false);
        }
        format!("\x1b[{}m", parts.join(";"))
    }

    /// SGR escape carrying only the background color (used for BCE erase cells).
    fn bg_only_sgr(&self) -> String {
        match self.bg {
            Some(c) => {
                let mut parts = Vec::new();
                Self::push_color(&mut parts, c, false);
                format!("\x1b[{}m", parts.join(";"))
            }
            None => String::new(),
        }
    }

    /// Applies an SGR parameter string (`1;31`, `38;5;208`, `38:2::255:0:0`, `0`, empty) cumulatively.
    fn apply(&mut self, params: &str) {
        if params.trim().is_empty() {
            *self = VtStyle::default();
            return;
        }
        // Normalize ISO-8613-6 colon sub-parameters (`38:2::r:g:b`, `38:5:n`) into a flat list
        let mut codes: Vec<Option<u32>> = Vec::new();
        for group in params.split(';') {
            if group.contains(':') {
                let sub: Vec<&str> = group.split(':').collect();
                let head = sub.first().and_then(|s| s.parse::<u32>().ok());
                match head {
                    Some(38) | Some(48) | Some(58) => {
                        let mode = sub.get(1).and_then(|s| s.parse::<u32>().ok());
                        codes.push(head);
                        codes.push(mode);
                        if mode == Some(2) {
                            // `38:2:<colorspace>:r:g:b` or `38:2:r:g:b`
                            let rest: Vec<&str> = sub[2..].to_vec();
                            let rgb: Vec<&str> = if rest.len() >= 4 { rest[1..4].to_vec() } else { rest };
                            for v in rgb {
                                codes.push(v.parse::<u32>().ok());
                            }
                        } else if mode == Some(5) {
                            codes.push(sub.get(2).and_then(|s| s.parse::<u32>().ok()));
                        }
                    }
                    Some(4) => {
                        // `4:0` = no underline, `4:x` = some underline style
                        let style = sub.get(1).and_then(|s| s.parse::<u32>().ok()).unwrap_or(1);
                        codes.push(Some(if style == 0 { 24 } else { 4 }));
                    }
                    _ => codes.push(head),
                }
            } else {
                codes.push(if group.is_empty() { Some(0) } else { group.parse::<u32>().ok() });
            }
        }

        let mut i = 0usize;
        while i < codes.len() {
            let Some(code) = codes[i] else {
                i += 1;
                continue;
            };
            match code {
                0 => *self = VtStyle::default(),
                1 => self.bold = true,
                2 => self.dim = true,
                3 => self.italic = true,
                4 => self.underline = true,
                5 | 6 => self.blink = true,
                7 => self.inverse = true,
                8 => self.hidden = true,
                9 => self.strike = true,
                21 => self.underline = true,
                22 => {
                    self.bold = false;
                    self.dim = false;
                }
                23 => self.italic = false,
                24 => self.underline = false,
                25 => self.blink = false,
                27 => self.inverse = false,
                28 => self.hidden = false,
                29 => self.strike = false,
                30..=37 | 90..=97 => self.fg = Some(VtColor::Basic(code as u16)),
                39 => self.fg = None,
                40..=47 | 100..=107 => self.bg = Some(VtColor::Basic(code as u16)),
                49 => self.bg = None,
                38 | 48 | 58 => {
                    let mode = codes.get(i + 1).copied().flatten();
                    match mode {
                        Some(5) => {
                            let idx = codes.get(i + 2).copied().flatten().unwrap_or(0).min(255) as u8;
                            if code == 38 {
                                self.fg = Some(VtColor::Indexed(idx));
                            } else if code == 48 {
                                self.bg = Some(VtColor::Indexed(idx));
                            }
                            i += 2;
                        }
                        Some(2) => {
                            let r = codes.get(i + 2).copied().flatten().unwrap_or(0).min(255) as u8;
                            let g = codes.get(i + 3).copied().flatten().unwrap_or(0).min(255) as u8;
                            let b = codes.get(i + 4).copied().flatten().unwrap_or(0).min(255) as u8;
                            if code == 38 {
                                self.fg = Some(VtColor::Rgb(r, g, b));
                            } else if code == 48 {
                                self.bg = Some(VtColor::Rgb(r, g, b));
                            }
                            i += 4;
                        }
                        _ => {}
                    }
                }
                59 => {}
                _ => {}
            }
            i += 1;
        }
    }
}

/// Maps DEC Special Graphics (`ESC ( 0`) characters to Unicode box-drawing equivalents.
fn dec_special_graphics(ch: char) -> char {
    match ch {
        '`' => '◆',
        'a' => '▒',
        'f' => '°',
        'g' => '±',
        'j' => '┘',
        'k' => '┐',
        'l' => '┌',
        'm' => '└',
        'n' => '┼',
        'o' => '⎺',
        'p' => '⎻',
        'q' => '─',
        'r' => '⎼',
        's' => '⎽',
        't' => '├',
        'u' => '┤',
        'v' => '┴',
        'w' => '┬',
        'x' => '│',
        'y' => '≤',
        'z' => '≥',
        '{' => 'π',
        '|' => '≠',
        '}' => '£',
        '~' => '·',
        other => other,
    }
}

/// Pending multi-chunk string control sequence (OSC / DCS / APC / PM / SOS) being consumed.
#[derive(Debug, Clone)]
struct PendingStringSeq {
    /// `]` for OSC, `P` DCS, `_` APC, `^` PM, `X` SOS
    kind: char,
    /// Body collected so far (only retained for OSC and only up to `OSC_BODY_MAX`)
    body: String,
    /// True when the previous chunk ended with ESC (possible split `ESC \` string terminator)
    esc_pending: bool,
    /// Number of body characters consumed so far (hard-capped)
    consumed: usize,
}

const OSC_BODY_MAX: usize = 4096;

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

/// Returns true for zero-width code points that attach to the preceding cell
/// (combining marks, ZWJ/ZWNJ/ZWSP, bidi marks, variation selectors, medial Hangul jamo).
fn is_zero_width_char(ch: char) -> bool {
    let cp = ch as u32;
    (0x0300..=0x036F).contains(&cp)
        || (0x0483..=0x0489).contains(&cp)
        || (0x0591..=0x05BD).contains(&cp)
        || (0x0610..=0x061A).contains(&cp)
        || (0x064B..=0x065F).contains(&cp)
        || (0x0E31..=0x0E31).contains(&cp)
        || (0x0E34..=0x0E3A).contains(&cp)
        || (0x0E47..=0x0E4E).contains(&cp)
        || (0x1160..=0x11FF).contains(&cp)
        || (0x1AB0..=0x1AFF).contains(&cp)
        || (0x1DC0..=0x1DFF).contains(&cp)
        || (0x200B..=0x200F).contains(&cp)
        || cp == 0x2060
        || (0x20D0..=0x20FF).contains(&cp)
        || (0xFE00..=0xFE0F).contains(&cp)
        || (0xFE20..=0xFE2F).contains(&cp)
        || cp == 0xFEFF
        || (0xE0100..=0xE01EF).contains(&cp)
}

/// Fast East Asian / Emoji display-width helper (1 or 2 terminal cells).
fn char_display_width(ch: char) -> u8 {
    let cp = ch as u32;
    // Emoji with default emoji presentation inside otherwise-narrow symbol blocks
    if matches!(
        cp,
        0x231A..=0x231B
            | 0x23E9..=0x23EC
            | 0x23F0
            | 0x23F3
            | 0x25FD..=0x25FE
            | 0x2614..=0x2615
            | 0x2648..=0x2653
            | 0x267F
            | 0x2693
            | 0x26A1
            | 0x26AA..=0x26AB
            | 0x26BD..=0x26BE
            | 0x26C4..=0x26C5
            | 0x26CE
            | 0x26D4
            | 0x26EA
            | 0x26F2..=0x26F3
            | 0x26F5
            | 0x26FA
            | 0x26FD
            | 0x2705
            | 0x270A..=0x270B
            | 0x2728
            | 0x274C
            | 0x274E
            | 0x2753..=0x2755
            | 0x2757
            | 0x2795..=0x2797
            | 0x27B0
            | 0x27BF
            | 0x2B1B..=0x2B1C
            | 0x2B50
            | 0x2B55
            | 0x1F004
            | 0x1F0CF
            | 0x1F18E
            | 0x1F191..=0x1F19A
            | 0x1F200..=0x1F2FF
            | 0x1F680..=0x1F6FF
            | 0x1FA70..=0x1FAFF
    ) {
        return 2;
    }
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
        || (0x1F300..=0x1F64F).contains(&cp)
        || (0x1F900..=0x1F9FF).contains(&cp)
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
            if !cell.extra.is_empty() {
                out.push_str(&cell.extra);
            }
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
        if !cell.extra.is_empty() {
            out.push_str(&cell.extra);
        }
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
    /// Structured accumulating SGR state; `current_sgr` is always its canonical rendering
    style: VtStyle,
    saved_style: VtStyle,
    pending_escape: String,
    /// Multi-chunk OSC/DCS/APC/PM/SOS string currently being consumed (never leaks into the grid)
    pending_string: Option<PendingStringSeq>,
    /// DEC Special Graphics designations for G0 / G1 and the active SO/SI shift state
    g0_graphics: bool,
    g1_graphics: bool,
    shift_out: bool,
    /// Horizontal tab stops (default every 8 columns; HTS/TBC adjust them)
    tab_stops: Vec<bool>,
    /// DECAWM autowrap (`CSI ?7h/l`)
    autowrap: bool,
    /// Last printed graphic character (for `CSI b` REP)
    last_printed: Option<char>,
    /// Live DEC private mode state (not just one-shot signals)
    pub mode_bracketed_paste: bool,
    pub mode_app_cursor: bool,
    pub mode_mouse_tracking: bool,
    pub mode_focus_reporting: bool,
    /// True once the running program emitted `CSI ?9001h` (Windows ConPTY Win32 Input Mode)
    pub saw_win32_input_mode: bool,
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
            style: VtStyle::default(),
            saved_style: VtStyle::default(),
            pending_escape: String::new(),
            pending_string: None,
            g0_graphics: false,
            g1_graphics: false,
            shift_out: false,
            tab_stops: (0..cols).map(|c| c > 0 && c % 8 == 0).collect(),
            autowrap: true,
            last_printed: None,
            mode_bracketed_paste: false,
            mode_app_cursor: false,
            mode_mouse_tracking: false,
            mode_focus_reporting: false,
            saw_win32_input_mode: false,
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

    /// Returns the highest absolute row index currently containing any non-blank cell on the
    /// visible screen (`None` if the visible screen is completely blank). Unlike
    /// `max_populated_abs_row`, a blank cursor row advanced by a trailing `\r\n` is NOT counted,
    /// so post-TUI summary lines written on that row (e.g. `claude --resume`) are never swallowed.
    pub fn max_nonblank_abs_row(&self) -> Option<usize> {
        let sb_base = self.dropped_scrollback + self.scrollback.length_compat();
        for r in (0..self.rows).rev() {
            if self.screen[r].cells.iter().any(|c| c.width != 0 && c.ch != ' ') {
                return Some(sb_base + r);
            }
        }
        None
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
        self.tab_stops = (0..nc)
            .map(|c| self.tab_stops.get(c).copied().unwrap_or(c > 0 && c % 8 == 0))
            .collect();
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

    fn put_char(&mut self, raw_ch: char) {
        // DEC Special Graphics charset translation (`ESC ( 0` + optional SO/SI shift)
        let graphics = if self.shift_out { self.g1_graphics } else { self.g0_graphics };
        let ch = if graphics && ('`'..='~').contains(&raw_ch) {
            dec_special_graphics(raw_ch)
        } else {
            raw_ch
        };

        // Zero-width combining marks / ZWJ / variation selectors attach to the previous cell
        if is_zero_width_char(ch) {
            let row_idx = self.cursor_row;
            let mut col = if self.pending_wrap {
                self.cursor_col
            } else {
                self.cursor_col.saturating_sub(1)
            };
            if let Some(row) = self.screen.get_mut(row_idx) {
                if col < row.cells.len() && row.cells[col].width == 0 && col > 0 {
                    col -= 1;
                }
                if col < row.cells.len() && (self.cursor_col > 0 || self.pending_wrap) {
                    if row.cells[col].extra.len() < 32 {
                        row.cells[col].extra.push(ch);
                    }
                }
            }
            return;
        }

        let w = char_display_width(ch) as usize;
        if self.pending_wrap {
            if self.autowrap {
                self.cursor_col = 0;
                self.line_feed(true);
            } else {
                self.pending_wrap = false;
            }
        }
        if w == 2 && self.cursor_col == self.cols - 1 {
            if self.autowrap {
                self.screen[self.cursor_row].cells[self.cursor_col] = VtCell::blank();
                self.cursor_col = 0;
                self.line_feed(true);
            } else {
                self.cursor_col = self.cols.saturating_sub(2);
            }
        }
        self.last_printed = Some(ch);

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
                extra: String::new(),
            };
            if w == 2 && self.cursor_col + 1 < self.cols {
                if row.cells[self.cursor_col + 1].width == 2 && self.cursor_col + 2 < self.cols {
                    row.cells[self.cursor_col + 2] = VtCell::blank();
                }
                row.cells[self.cursor_col + 1] = VtCell {
                    ch: ' ',
                    sgr: self.current_sgr.clone(),
                    width: 0,
                    extra: String::new(),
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

    /// Repairs orphaned wide-char halves on a row after column-shifting / erase operations
    /// (`CSI P`, `CSI @`, `CSI X`, `CSI K`) so no dangling placeholder or half glyph remains.
    fn fix_wide_boundaries(&mut self, row_idx: usize) {
        let cols = self.cols;
        let Some(row) = self.screen.get_mut(row_idx) else { return };
        for c in 0..row.cells.len() {
            if row.cells[c].width == 0 {
                let has_lead = c > 0 && row.cells[c - 1].width == 2;
                if !has_lead {
                    row.cells[c] = VtCell::blank();
                }
            } else if row.cells[c].width == 2 {
                let has_tail = c + 1 < cols && c + 1 < row.cells.len() && row.cells[c + 1].width == 0;
                if !has_tail {
                    row.cells[c] = VtCell::blank();
                }
            }
        }
    }

    /// Blank erase cell honoring Background Color Erase (BCE)
    fn erase_cell(&self) -> VtCell {
        if self.style.bg.is_some() {
            VtCell::blank_with_bg(&self.style.bg_only_sgr())
        } else {
            VtCell::blank()
        }
    }

    fn apply_sgr(&mut self, params: &str) {
        self.style.apply(params);
        self.current_sgr = self.style.to_sgr();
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
                // Track live DEC private mode state (readline toggles `?2004h/l` around every prompt)
                match p.trim() {
                    "1" => self.mode_app_cursor = enabling,
                    "7" => {
                        self.autowrap = enabling;
                        if !enabling {
                            self.pending_wrap = false;
                        }
                    }
                    "1000" | "1002" | "1003" => self.mode_mouse_tracking = enabling,
                    "1004" => self.mode_focus_reporting = enabling,
                    "2004" => self.mode_bracketed_paste = enabling,
                    "9001" if enabling => self.saw_win32_input_mode = true,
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

        // Ignore other private / intermediate-prefixed sequences (secondary DA `CSI >c`, soft reset `CSI !p`,
        // Kitty keyboard pop/query `CSI <u` / `CSI =1u` / `CSI ?u`, XTMODKEYS `CSI >4;2m`, etc.).
        // Without this, `CSI <u` would be misinterpreted as `CSI u` (restore cursor) and jump the cursor.
        if is_private
            || raw_params.starts_with('>')
            || raw_params.starts_with('!')
            || raw_params.starts_with('<')
            || raw_params.starts_with('=')
            || raw_params.contains('$')
            || raw_params.contains('"')
            || raw_params.contains(' ')
        {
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
                let blank = self.erase_cell();
                let cur_row = self.cursor_row;
                let row = &mut self.screen[cur_row];
                match mode {
                    0 => {
                        for c in self.cursor_col..self.cols {
                            row.cells[c] = blank.clone();
                        }
                    }
                    1 => {
                        for c in 0..=self.cursor_col.min(self.cols - 1) {
                            row.cells[c] = blank.clone();
                        }
                    }
                    2 => {
                        for c in 0..self.cols {
                            row.cells[c] = blank.clone();
                        }
                    }
                    _ => {}
                }
                self.pending_wrap = false;
                self.fix_wide_boundaries(cur_row);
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
                let blank = self.erase_cell();
                for c in self.cursor_col..end {
                    self.screen[self.cursor_row].cells[c] = blank.clone();
                }
                let cur_row = self.cursor_row;
                self.fix_wide_boundaries(cur_row);
            }
            'P' => {
                let n = p0(1).min(self.cols - self.cursor_col);
                let blank = self.erase_cell();
                let cur_row = self.cursor_row;
                let row = &mut self.screen[cur_row];
                row.cells.drain(self.cursor_col..(self.cursor_col + n));
                for _ in 0..n {
                    row.cells.push(blank.clone());
                }
                self.fix_wide_boundaries(cur_row);
            }
            '@' => {
                let n = p0(1).min(self.cols - self.cursor_col);
                let blank = self.erase_cell();
                let cur_row = self.cursor_row;
                let row = &mut self.screen[cur_row];
                for _ in 0..n {
                    row.cells.insert(self.cursor_col, blank.clone());
                }
                row.cells.truncate(self.cols);
                self.fix_wide_boundaries(cur_row);
            }
            'L' => {
                // IL: insert blank lines at the cursor row inside the scroll region
                if self.cursor_row >= self.scroll_top && self.cursor_row <= self.scroll_bottom {
                    let n = p0(1).min(self.scroll_bottom - self.cursor_row + 1);
                    for _ in 0..n {
                        self.screen.remove(self.scroll_bottom);
                        self.screen.insert(self.cursor_row, VtRow::blank(self.cols, false));
                    }
                    self.cursor_col = 0;
                    self.pending_wrap = false;
                }
            }
            'M' => {
                // DL: delete lines at the cursor row inside the scroll region
                if self.cursor_row >= self.scroll_top && self.cursor_row <= self.scroll_bottom {
                    let n = p0(1).min(self.scroll_bottom - self.cursor_row + 1);
                    for _ in 0..n {
                        self.screen.remove(self.cursor_row);
                        self.screen.insert(self.scroll_bottom, VtRow::blank(self.cols, false));
                    }
                    self.cursor_col = 0;
                    self.pending_wrap = false;
                }
            }
            'b' => {
                // REP: repeat the last printed graphic character
                if let Some(last) = self.last_printed {
                    let n = p0(1).min(self.cols * self.rows);
                    for _ in 0..n {
                        self.put_char(last);
                    }
                }
            }
            'I' => {
                // CHT: cursor forward N tab stops
                for _ in 0..p0(1) {
                    self.advance_tab();
                }
            }
            'Z' => {
                // CBT: cursor backward N tab stops
                for _ in 0..p0(1) {
                    let mut c = self.cursor_col;
                    while c > 0 {
                        c -= 1;
                        if self.tab_stops.get(c).copied().unwrap_or(false) {
                            break;
                        }
                    }
                    self.cursor_col = c;
                }
                self.pending_wrap = false;
            }
            'g' => {
                // TBC: clear tab stop at cursor (0) or all tab stops (3)
                match nums.first().copied().unwrap_or(0) {
                    0 => {
                        if let Some(t) = self.tab_stops.get_mut(self.cursor_col) {
                            *t = false;
                        }
                    }
                    3 => {
                        for t in self.tab_stops.iter_mut() {
                            *t = false;
                        }
                    }
                    _ => {}
                }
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
                self.saved_style = self.style;
            }
            'u' => {
                self.cursor_row = self.saved_row.min(self.rows - 1);
                self.cursor_col = self.saved_col.min(self.cols - 1);
                self.style = self.saved_style;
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

    /// Advances the cursor to the next horizontal tab stop (or the last column).
    fn advance_tab(&mut self) {
        let mut c = self.cursor_col + 1;
        while c < self.cols && !self.tab_stops.get(c).copied().unwrap_or(false) {
            c += 1;
        }
        self.cursor_col = c.min(self.cols - 1);
        self.pending_wrap = false;
    }

    /// Consumes the body of a pending string control sequence starting at `start`.
    /// Returns the index of the first character after the sequence (or `chars.len()` when the
    /// terminator has not arrived yet, keeping the state in `pending_string`).
    fn consume_string_seq(&mut self, chars: &[char], start: usize, result: &mut VtFeedResult) -> usize {
        let Some(mut st) = self.pending_string.take() else {
            return start;
        };
        // Hard cap so a broken program that never terminates its string cannot swallow output forever
        const STRING_SEQ_MAX: usize = 262_144;
        let mut j = start;
        while j < chars.len() {
            let c = chars[j];
            if st.esc_pending {
                st.esc_pending = false;
                if c == '\\' {
                    self.finish_string_seq(st, result);
                    return j + 1;
                }
                // ESC followed by anything else cancels the string; reprocess that ESC when possible
                return if j > start { j - 1 } else { j };
            }
            if c == '\x07' || c == '\u{9c}' {
                self.finish_string_seq(st, result);
                return j + 1;
            }
            if c == '\x1b' {
                st.esc_pending = true;
                j += 1;
                continue;
            }
            st.consumed += 1;
            if st.kind == ']' && st.body.len() < OSC_BODY_MAX {
                st.body.push(c);
            }
            if st.consumed > STRING_SEQ_MAX {
                return j + 1;
            }
            j += 1;
        }
        self.pending_string = Some(st);
        j
    }

    fn finish_string_seq(&mut self, st: PendingStringSeq, result: &mut VtFeedResult) {
        if st.kind == ']' && st.body.len() < OSC_BODY_MAX {
            self.handle_osc(&st.body, result);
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

        // Resume a multi-chunk OSC/DCS/APC/PM/SOS string so its payload never leaks into the grid
        if self.pending_string.is_some() {
            i = self.consume_string_seq(&chars, 0, &mut result);
        }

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
                } else if matches!(next, ']' | 'P' | '_' | '^' | 'X') {
                    // String control sequences: OSC (`ESC ]`), DCS (`ESC P`), APC (`ESC _`),
                    // PM (`ESC ^`), SOS (`ESC X`). Consumed until BEL / ST (`ESC \`), even across chunks.
                    self.pending_string = Some(PendingStringSeq {
                        kind: next,
                        body: String::new(),
                        esc_pending: false,
                        consumed: 0,
                    });
                    i = self.consume_string_seq(&chars, i + 2, &mut result);
                    continue;
                } else if next == '(' || next == ')' || next == '*' || next == '+' {
                    if i + 2 >= len {
                        self.pending_escape.extend(&chars[i..]);
                        break;
                    }
                    let designator = chars[i + 2];
                    if next == '(' {
                        self.g0_graphics = designator == '0';
                    } else if next == ')' {
                        self.g1_graphics = designator == '0';
                    }
                    i += 3;
                    continue;
                } else if next == '#' || next == '%' || next == ' ' {
                    // DECALN / charset-select / ANSI conformance: 3-byte sequences with no grid effect
                    if i + 2 >= len {
                        self.pending_escape.extend(&chars[i..]);
                        break;
                    }
                    i += 3;
                    continue;
                } else if next == 'D' {
                    // IND: move down one line (scrolling inside the region) without carriage return
                    if !self.in_alt_screen {
                        self.line_feed(false);
                    }
                    i += 2;
                    continue;
                } else if next == 'E' {
                    // NEL: carriage return + line feed
                    if !self.in_alt_screen {
                        self.cursor_col = 0;
                        self.line_feed(false);
                    }
                    i += 2;
                    continue;
                } else if next == 'H' {
                    // HTS: set a horizontal tab stop at the cursor column
                    if !self.in_alt_screen {
                        if let Some(t) = self.tab_stops.get_mut(self.cursor_col) {
                            *t = true;
                        }
                    }
                    i += 2;
                    continue;
                } else if next == '7' {
                    if !self.in_alt_screen {
                        self.saved_row = self.cursor_row;
                        self.saved_col = self.cursor_col;
                        self.saved_sgr = self.current_sgr.clone();
                        self.saved_style = self.style;
                    }
                    i += 2;
                    continue;
                } else if next == '8' {
                    if !self.in_alt_screen {
                        self.cursor_row = self.saved_row.min(self.rows - 1);
                        self.cursor_col = self.saved_col.min(self.cols - 1);
                        self.style = self.saved_style;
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
                    self.style = VtStyle::default();
                    self.saved_style = VtStyle::default();
                    self.g0_graphics = false;
                    self.g1_graphics = false;
                    self.shift_out = false;
                    self.autowrap = true;
                    self.mode_bracketed_paste = false;
                    self.mode_app_cursor = false;
                    self.mode_mouse_tracking = false;
                    self.mode_focus_reporting = false;
                    self.scroll_top = 0;
                    self.scroll_bottom = self.rows - 1;
                    self.tab_stops = (0..self.cols).map(|c| c > 0 && c % 8 == 0).collect();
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
                '\n' | '\x0b' | '\x0c' => {
                    let was_conpty_wrap = self.conpty_over_col_wrap;
                    self.conpty_over_col_wrap = false;
                    self.line_feed(was_conpty_wrap);
                }
                '\x08' => {
                    self.cursor_col = self.cursor_col.saturating_sub(1);
                    self.pending_wrap = false;
                }
                '\t' => {
                    self.advance_tab();
                }
                '\x0e' => self.shift_out = true,
                '\x0f' => self.shift_out = false,
                '\x07' | '\x00' => {}
                c if (c as u32) < 0x20 => {}
                // DEL and 8-bit C1 controls (e.g. stray U+009B) are never printable
                c if (0x7F..=0x9F).contains(&(c as u32)) => {}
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

        let mut clamped_start = start_abs_row.max(self.dropped_scrollback);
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

        // If the requested start row landed in the middle of a soft-wrapped logical line
        // (common for rolling recent-screen windows), rewind to the head of that wrapped line
        // so protocol/bootstrap filters see the complete logical line rather than a bare tail slice.
        let mut rewind = 0usize;
        while clamped_start > self.dropped_scrollback
            && rewind < 48
            && get_row(clamped_start).map_or(false, |r| r.wrapped)
        {
            clamped_start -= 1;
            rewind += 1;
        }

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

    /// Returns the plain text of every visible screen row (trailing spaces trimmed).
    pub fn screen_lines_plain(&self) -> Vec<String> {
        self.screen
            .iter()
            .map(|row| row_to_string(row, false, true))
            .collect()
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
        prompt: String,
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
        prompt: String,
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
        let raw_prompt = parts.get(5).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let prompt = normalize_shell_prompt(&raw_prompt, &user, &hostname, &cwd);
        return Some(ProtocolFrame::CommandEnd {
            exit_code,
            cwd,
            hostname,
            user,
            seq,
            prompt,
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
        let raw_prompt = parts.get(6).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let prompt = normalize_shell_prompt(&raw_prompt, &user, &hostname, &cwd);
        return Some(ProtocolFrame::Ready {
            cwd,
            hostname,
            user,
            os_name,
            os_kernel,
            shell_kind,
            prompt,
        });
    }

    None
}

/// Normalizes a raw shell prompt (`PS1`/`PROMPT`) captured from a POSIX shell (`ksh`, `bash`, `zsh`, `sh`)
/// into a clean single-line display prompt matching Native Terminal (e.g. `<toptst:/u1/toptst>`,
/// `[root@ks ~]#`, `ubuntu@web01:~$`, `(venv) [root@ks app]#`).
/// Strips readline `\x01`/`\x02` markers, CSI/OSC escape sequences (including window-title OSC 0),
/// expands fallback Bash < 4.4 `\u`/`\h`/`\w`/`\W`/`\$` and unexpanded `$PWD` tokens, and returns `""`
/// for bare/generic prompts (`$`, `#`, `bash-5.1$`) so the frontend uses its structured fallback.
fn normalize_shell_prompt(raw: &str, user: &str, hostname: &str, cwd: &str) -> String {
    if raw.trim().is_empty() {
        return String::new();
    }
    let no_ctrl: String = raw
        .chars()
        .filter(|&c| c != '\x01' && c != '\x02' && c != '\r')
        .collect();
    let mut cleaned = strip_ansi_simple(&no_ctrl);

    // Fallback expansion for Bash < 4.4 (where `${_ap@P}` is unavailable) or inherited Bash PS1
    if cleaned.contains('\\') {
        let short_host = hostname.split('.').next().unwrap_or(hostname);
        let tilde_cwd = if cwd.is_empty() {
            "~".to_string()
        } else if (user == "root" && cwd == "/root")
            || (!user.is_empty() && cwd == format!("/home/{}", user))
        {
            "~".to_string()
        } else if user == "root" && cwd.starts_with("/root/") {
            format!("~{}", &cwd["/root".len()..])
        } else if !user.is_empty() && cwd.starts_with(&format!("/home/{}/", user)) {
            format!("~{}", &cwd[format!("/home/{}", user).len()..])
        } else {
            cwd.to_string()
        };
        let short_dir = if tilde_cwd == "~" || tilde_cwd == "/" {
            tilde_cwd.clone()
        } else {
            tilde_cwd
                .trim_end_matches('/')
                .rsplit('/')
                .next()
                .filter(|s| !s.is_empty())
                .unwrap_or("~")
                .to_string()
        };
        let mut expanded = String::with_capacity(cleaned.len());
        let chars: Vec<char> = cleaned.chars().collect();
        let mut i = 0usize;
        while i < chars.len() {
            if chars[i] == '\\' && i + 1 < chars.len() {
                match chars[i + 1] {
                    '[' | ']' | 'a' => {
                        i += 2;
                        continue;
                    }
                    'u' => {
                        expanded.push_str(user);
                        i += 2;
                        continue;
                    }
                    'h' => {
                        expanded.push_str(short_host);
                        i += 2;
                        continue;
                    }
                    'H' => {
                        expanded.push_str(hostname);
                        i += 2;
                        continue;
                    }
                    'w' => {
                        expanded.push_str(&tilde_cwd);
                        i += 2;
                        continue;
                    }
                    'W' => {
                        expanded.push_str(&short_dir);
                        i += 2;
                        continue;
                    }
                    '$' => {
                        expanded.push(if user == "root" { '#' } else { '$' });
                        i += 2;
                        continue;
                    }
                    'n' => {
                        expanded.push('\n');
                        i += 2;
                        continue;
                    }
                    '\\' => {
                        expanded.push('\\');
                        i += 2;
                        continue;
                    }
                    'e' => {
                        i += 2;
                        if i < chars.len() && chars[i] == '[' {
                            i += 1;
                            while i < chars.len() {
                                let code = chars[i] as u32;
                                i += 1;
                                if (0x40..=0x7E).contains(&code) {
                                    break;
                                }
                            }
                        } else if i < chars.len() && chars[i] == ']' {
                            i += 1;
                            while i < chars.len() {
                                if chars[i] == '\x07' {
                                    i += 1;
                                    break;
                                }
                                if chars[i] == '\\' && i + 1 < chars.len() && chars[i + 1] == 'a' {
                                    i += 2;
                                    break;
                                }
                                i += 1;
                            }
                        }
                        continue;
                    }
                    '0' if i + 3 < chars.len() && chars[i + 2] == '3' && chars[i + 3] == '3' => {
                        i += 4;
                        if i < chars.len() && chars[i] == '[' {
                            i += 1;
                            while i < chars.len() {
                                let code = chars[i] as u32;
                                i += 1;
                                if (0x40..=0x7E).contains(&code) {
                                    break;
                                }
                            }
                        } else if i < chars.len() && chars[i] == ']' {
                            i += 1;
                            while i < chars.len() {
                                if chars[i] == '\x07' {
                                    i += 1;
                                    break;
                                }
                                if chars[i] == '\\' && i + 1 < chars.len() && chars[i + 1] == 'a' {
                                    i += 2;
                                    break;
                                }
                                i += 1;
                            }
                        }
                        continue;
                    }
                    _ => {}
                }
            }
            expanded.push(chars[i]);
            i += 1;
        }
        cleaned = expanded;
    }

    if !cwd.is_empty() && (cleaned.contains("$PWD") || cleaned.contains("${PWD}")) {
        cleaned = cleaned.replace("${PWD}", cwd).replace("$PWD", cwd);
    }
    if !user.is_empty() && (cleaned.contains("$USER") || cleaned.contains("$LOGNAME")) {
        cleaned = cleaned.replace("$USER", user).replace("$LOGNAME", user);
    }

    // Collapse multi-line prompts cleanly (joining 2-line Starship/Oh-My-Zsh prompts whose last line is a bare sigil)
    let non_empty: Vec<&str> = cleaned
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let candidate = match non_empty.as_slice() {
        [] => return String::new(),
        [only] => (*only).to_string(),
        [.., prev, last]
            if matches!(*last, "$" | "#" | "%" | ">" | "❯" | "➜" | "λ") =>
        {
            format!("{} {}", prev, last)
        }
        [.., last] => (*last).to_string(),
    };

    let t = candidate.trim();
    if t.is_empty() || t.len() > 160 {
        return String::new();
    }
    // Reject bare/generic uncustomized prompts so minimal shells/containers keep `[user@host dir]$`
    if matches!(t, "$" | "#" | "%" | ">" | ">>" | "❯" | "➜") {
        return String::new();
    }
    let lower = t.to_ascii_lowercase();
    let bare_shell = lower.trim_start_matches('-');
    if let Some(stem) = bare_shell.strip_suffix(['$', '#', '%', '>']) {
        let is_generic_name = matches!(stem, "bash" | "sh" | "dash" | "ash" | "ksh" | "zsh")
            || stem
                .strip_prefix("bash-")
                .or_else(|| stem.strip_prefix("sh-"))
                .or_else(|| stem.strip_prefix("ksh-"))
                .map_or(false, |ver| {
                    !ver.is_empty() && ver.bytes().all(|b| b.is_ascii_digit() || b == b'.')
                });
        if is_generic_name {
            return String::new();
        }
    }

    t.to_string()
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

/// Detects custom Unix/ERP angle-bracket path prompts such as TIPTOP `<toptst:/u1/toptst>`,
/// `<topprd:/u1/topprd>`, or `<user:~/work>`, excluding network switch prompts like `<H3C>`.
fn looks_like_angle_path_prompt(cur: &str) -> bool {
    if !(cur.starts_with('<') && cur.ends_with('>') && cur.len() >= 5 && cur.len() <= 96) {
        return false;
    }
    let inner = &cur[1..cur.len() - 1];
    !inner.is_empty()
        && !inner.chars().any(char::is_whitespace)
        && !inner.contains('?')
        && !inner.contains('<')
        && !inner.contains('>')
        && (inner.contains(":/") || inner.contains(":~"))
}

/// Detects an interactive `.profile` / bastion / ERP login menu or input prompt emitted right after
/// SSH authentication (e.g. TIPTOP ERP `Please Select (1)正式區:topprd ... *)Exit [1]:`, Oracle SID
/// selectors, JumpServer menus, or OTP/choice prompts) where blindly injecting the POSIX shell
/// bootstrap script would match `*)Exit` and immediately terminate the SSH connection.
pub fn looks_like_interactive_login_menu(text: &str) -> bool {
    let Some(last_raw) = text.lines().rev().find(|l| !l.trim().is_empty()) else {
        return false;
    };
    let last = last_raw.trim();
    if last.is_empty() {
        return false;
    }
    // Standard POSIX or custom `<env:/path>` shell prompts (e.g. `<toptst:/u1/toptst>`) are ready
    // for hook injection, never interactive login menus.
    if looks_like_strict_posix_prompt(last)
        || looks_like_angle_path_prompt(last)
        || matches!(last, "$" | "#" | "%")
    {
        return false;
    }
    let last_lower = last.to_ascii_lowercase();
    // Plain MOTD / Last-login lines before `.profile` finishes are not interactive prompts
    if last_lower.starts_with("last login:")
        || last_lower.starts_with("last failed login:")
        || last_lower.starts_with("activate the web console")
        || last_lower.starts_with("welcome to ")
    {
        return false;
    }

    // 1. Line ends with a classic prompt colon or question mark (`[1]:`, `请选择：`, `(yes/no)?`)
    let ends_prompt_punct =
        last.ends_with(':') || last.ends_with('：') || last.ends_with('?') || last.ends_with('？');
    if ends_prompt_punct && last.len() <= 220 && !last_lower.ends_with("http:") && !last_lower.ends_with("https:") {
        return true;
    }

    // 2. Numbered option list combined with menu/selection keywords
    let lower = text.to_ascii_lowercase();
    let has_numbered_choices = (text.contains("(1)") && text.contains("(2)"))
        || (text.contains("[1]") && text.contains("[2]"))
        || (text.contains("1)") && text.contains("2)"))
        || (text.contains("1.") && text.contains("2."));
    let has_menu_keyword = lower.contains("select")
        || lower.contains("choose")
        || lower.contains("choice")
        || lower.contains("menu")
        || lower.contains("exit")
        || lower.contains("quit")
        || text.contains("选择")
        || text.contains("選擇")
        || text.contains("选单")
        || text.contains("選單")
        || text.contains("请输入")
        || text.contains("請輸入");
    has_numbered_choices && has_menu_keyword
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
            // `virsh # `-style single-word prompts ending with ` #` (never shell `user@host:~# `)
            if let Some(head) = trimmed.strip_suffix(" #") {
                if !head.is_empty()
                    && !head.contains(' ')
                    && head.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                {
                    return IdleCursorKind::ReplPrompt;
                }
            }
            // Bracketed device / tool prompts: `[bluetooth]# `, `[Huawei]`, `[~HUAWEI-GigabitEthernet0/0/1]`,
            // `[zk: localhost:2181(CONNECTED) 0]` (excluding shell `[root@host ~]# `)
            if trimmed.starts_with('[')
                && !trimmed.contains('@')
                && trimmed.chars().nth(1).map_or(false, |c| !c.is_whitespace())
            {
                let body_end = trimmed.trim_end_matches(['#', '>', '$']).trim_end();
                if body_end.ends_with(']') && trimmed.len() <= 48 {
                    return IdleCursorKind::ReplPrompt;
                }
            }
            // ClickHouse `host :) ` and DuckDB `D ` prompts
            if trimmed.ends_with(":)") || trimmed == "D" {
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

/// Returns true when `cursor_line` is a REPL continuation prompt for an unfinished statement
/// (`    -> `, `postgres-# `, `... `, `   ...: `, `   ...> `, SQL*Plus `  2  `, sqlcmd `2> `),
/// relative to the REPL's primary prompt fingerprint.
pub fn is_repl_continuation_prompt(cursor_line: &str, primary_prompt: &str) -> bool {
    let cur = cursor_line.trim_end();
    let trimmed = cur.trim();
    if trimmed.is_empty() {
        return false;
    }
    let primary = primary_prompt.trim();
    if !primary.is_empty() && trimmed == primary {
        return false;
    }
    // MySQL / MariaDB / SQLite / Python / Node / mongosh / IPython / ClickHouse continuation shapes
    if matches!(
        trimmed,
        "->" | "'>" | "\">" | "`>" | "/*>" | "..." | "...>" | "...:" | ":-]" | ">>"
    ) {
        return true;
    }
    if trimmed.ends_with("...:") && trimmed.starts_with("...") {
        return true;
    }
    // PostgreSQL family: primary `db=#` / `db=>` -> continuation `db-#`, `db'#`, `db(#`, `db*#`, `db"#`, `db$#`
    if let Some(stem) = primary.strip_suffix("=#").or_else(|| primary.strip_suffix("=>")) {
        let term = if primary.ends_with('#') { '#' } else { '>' };
        for marker in ['-', '\'', '(', '*', '"', '$'] {
            if trimmed == format!("{}{}{}", stem, marker, term) {
                return true;
            }
        }
    }
    // SQL*Plus / RMAN / DM line-number continuation (`  2  `)
    if trimmed.chars().all(|c| c.is_ascii_digit()) && cur.starts_with(' ') {
        return true;
    }
    // SQL Server sqlcmd `2>` while primary is `1>`
    if let (Some(cur_n), Some(pri_n)) = (
        trimmed.strip_suffix('>').and_then(|s| s.trim().parse::<u32>().ok()),
        primary.strip_suffix('>').and_then(|s| s.trim().parse::<u32>().ok()),
    ) {
        return cur_n > pri_n;
    }
    // irb `irb(main):002:0*` nesting-level continuation
    if trimmed.starts_with("irb(") && trimmed.ends_with('*') {
        return true;
    }
    // Generic: indented continuation while the primary prompt is not indented
    if !primary.is_empty()
        && cur.starts_with(' ')
        && !primary_prompt.starts_with(' ')
        && trimmed.len() <= 16
        && (trimmed.ends_with('>') || trimmed.ends_with(':') || trimmed.ends_with("..."))
    {
        return true;
    }
    false
}

/// Strict POSIX shell prompt detector used ONLY after a deterministic shell launcher
/// (`user@host:~$ `, `[user@host dir]# `, `bash-5.1$ `, `sh-4.4# `, `/ # `, `~ $ `, `/app # `).
/// Deliberately excludes REPL (`>`, `=#`) and network-device (`<X>`, `[X]`, `Router#`) prompts.
pub fn looks_like_strict_posix_prompt(cursor_line: &str) -> bool {
    let cur = cursor_line.trim_end();
    if cur.is_empty() || cur.len() > 160 {
        return false;
    }
    let last = cur.chars().last().unwrap_or(' ');
    if last != '$' && last != '#' && last != '%' {
        return false;
    }
    let body = cur[..cur.len() - 1].trim_end();
    if body.is_empty() || body.ends_with('=') || body.ends_with('-') {
        return false;
    }
    // user@host[:path] or [user@host dir]
    if body.contains('@') {
        let at = body.find('@').unwrap_or(0);
        return at > 0 && !body.starts_with('<');
    }
    // bash-5.1 / sh-4.4 / zsh-5.8
    if let Some((name, ver)) = body.split_once('-') {
        if matches!(name, "bash" | "sh" | "zsh" | "ksh" | "dash")
            && !ver.is_empty()
            && ver.chars().all(|c| c.is_ascii_digit() || c == '.')
        {
            return true;
        }
    }
    // BusyBox / container prompts: `/ #`, `~ $`, `/app #`, `/var/www/html #`
    let body_trim = body.trim();
    (body_trim.starts_with('/') || body_trim.starts_with('~'))
        && !body_trim.contains(' ')
        && cur.ends_with(&format!(" {}", last))
}

/// Detects genuine post-login-menu shell prompts (standard POSIX prompts plus Unix/ERP custom
/// `<env:/path>` prompts such as TIPTOP `<toptst:/u1/toptst>` or `<topprd:/u1/topprd>`), while
/// strictly rejecting interactive login menus (`Please Select ... [1]:`), password/OTP prompts,
/// and network switch prompts (`<H3C>`, `<Huawei>`, `[Switch]`).
pub fn looks_like_post_menu_shell_prompt(cursor_line: &str) -> bool {
    let cur = cursor_line.trim();
    if cur.is_empty() || cur.len() > 160 {
        return false;
    }
    if line_looks_like_password_prompt(cur) || looks_like_interactive_login_menu(cur) {
        return false;
    }
    looks_like_strict_posix_prompt(cursor_line) || looks_like_angle_path_prompt(cur)
}

/// Returns true when cleaned text arriving on an idle Block Stream PTY contains genuine
/// background/detached process output (e.g. TIPTOP `menu` / `fglrun` GUI timeout errors,
/// `[1]+ Done ...` background job notices, `wall` broadcasts), rejecting empty chunks, bare `^C`,
/// shell prompt redraws, and internal `__AITM_` protocol lines.
pub fn is_meaningful_idle_async_output(clean_output: &str) -> bool {
    for raw_line in clean_output.lines() {
        let plain = strip_ansi_simple(raw_line);
        let t = plain.trim();
        if t.is_empty() {
            continue;
        }
        if matches!(t, "^C" | "^D" | "$" | "#" | "%" | ">") {
            continue;
        }
        if is_aitm_protocol_or_bootstrap_line(t) {
            continue;
        }
        if looks_like_strict_posix_prompt(t) || looks_like_post_menu_shell_prompt(t) {
            continue;
        }
        // PowerShell bare idle prompt (`PS C:\Users\...>`)
        if t.starts_with("PS ") && t.ends_with('>') && t.len() <= 160 && t.contains('\\') {
            continue;
        }
        return true;
    }
    false
}

/// Looser end-of-statement prompt shape accepted only while a REPL statement is running
/// (e.g. Cisco `Router#` after `enable`, `virsh #`): short line ending with a prompt sigil.
pub fn looks_like_loose_repl_prompt(cursor_line: &str) -> bool {
    let trimmed = cursor_line.trim();
    if trimmed.is_empty() || trimmed.len() > 64 || trimmed.split_whitespace().count() > 4 {
        return false;
    }
    let last = trimmed.chars().last().unwrap_or(' ');
    matches!(last, '>' | '#' | '$' | '%' | ']' | ')')
}

/// Primary-buffer pager prompt awaiting a single keystroke (`--More--`, `---- More ----`, `(END)`, `:`).
pub fn looks_like_primary_pager_prompt(cursor_line: &str) -> bool {
    let t = cursor_line.trim();
    if t.is_empty() {
        return false;
    }
    let lower = t.to_ascii_lowercase();
    t == ":"
        || lower == "(end)"
        || lower.contains("--more--")
        || lower.contains("-- more --")
        || lower.contains("---- more ----")
        || (lower.starts_with("--more") && lower.ends_with(')'))
}

/// Derives a stable program key for per-program REPL view preferences from the launching command
/// (`sudo -u postgres psql` -> `psql`, `docker exec -it db mysql -uroot -p` -> `mysql`).
pub fn repl_program_key(raw_command: &str) -> String {
    let tokens: Vec<&str> = raw_command.split_whitespace().collect();
    let base = |t: &str| -> String {
        let b = t.rsplit(['/', '\\']).next().unwrap_or(t).to_ascii_lowercase();
        b.trim_end_matches(".exe").to_string()
    };
    let mut idx = 0usize;
    while idx < tokens.len() {
        let t = tokens[idx];
        let b = base(t);
        if t.contains('=') && !t.starts_with('-') {
            idx += 1;
            continue;
        }
        match b.as_str() {
            "sudo" | "env" | "nice" | "nohup" | "time" | "exec" | "command" => {
                idx += 1;
                while idx < tokens.len() && tokens[idx].starts_with('-') {
                    let flag = tokens[idx];
                    idx += 1;
                    if matches!(flag, "-u" | "-g" | "-n" | "-C") && idx < tokens.len() {
                        idx += 1;
                    }
                }
                continue;
            }
            "docker" | "podman" | "nerdctl" | "kubectl" | "oc" | "crictl" => {
                // Skip to the program after the container/pod target (or after `--`)
                if let Some(dd) = tokens.iter().position(|x| *x == "--") {
                    if dd + 1 < tokens.len() {
                        return base(tokens[dd + 1]);
                    }
                    return b;
                }
                let needed = if matches!(tokens.get(idx + 1).copied(), Some("compose")) { 3 } else { 2 };
                let mut j = idx + 1;
                let mut positional = 0usize;
                while j < tokens.len() {
                    let tj = tokens[j];
                    if tj.starts_with('-') {
                        if matches!(
                            tj,
                            "-u" | "--user" | "-w" | "--workdir" | "-e" | "--env" | "-c" | "--container" | "-n" | "--namespace"
                        ) && j + 1 < tokens.len()
                        {
                            j += 1;
                        }
                        j += 1;
                        continue;
                    }
                    positional += 1;
                    if positional > needed {
                        return base(tj);
                    }
                    j += 1;
                }
                return b;
            }
            _ => return b,
        }
    }
    String::new()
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
        || lower.contains("failed to run command")
        || lower.contains("executable file not found")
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
    shell_kind: ShellKind,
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
            } = classify_and_rewrite_command(&inner_cmd, shell_kind, inner_nonce, cols, rows)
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

    // 4. Container / Kubernetes interactive shells:
    //    `docker|podman|nerdctl exec|run -it <target> [--] <shell> [-l|-i|--login]`,
    //    `docker compose exec <svc> <shell>` / `docker-compose exec <svc> <shell>` (TTY by default unless `-T`),
    //    `kubectl|oc exec -it <pod> [-c x] -- <shell> [-l]`, `crictl exec -it <id> <shell>`,
    //    `lxc|incus exec <ctr> -- <shell>`, `oc rsh <pod>` (defaults to `/bin/sh`).
    let is_compose = (first == "docker" || first == "podman") && rest.first().copied() == Some("compose");
    let is_compose_bin = first == "docker-compose" || first == "podman-compose";
    if matches!(
        first.as_str(),
        "docker" | "podman" | "kubectl" | "nerdctl" | "crictl" | "oc" | "lxc" | "incus" | "docker-compose" | "podman-compose"
    ) {
        // Locate the trailing shell token, allowing only flag tokens (`-l`, `-i`, `--login`) after it
        let mut shell_idx: Option<usize> = None;
        for (k, t) in rest.iter().enumerate().rev() {
            let b = t.rsplit('/').next().unwrap_or(t);
            if matches!(b, "bash" | "sh" | "zsh" | "ash" | "dash") {
                shell_idx = Some(k);
                break;
            }
            if !t.starts_with('-') {
                break;
            }
        }
        let has_tty_flag = rest.iter().any(|t| {
            *t == "-it"
                || *t == "-ti"
                || (t.starts_with('-') && !t.starts_with("--") && t.contains('i') && t.contains('t'))
        }) || (rest.iter().any(|t| *t == "-i" || *t == "--interactive")
            && rest.iter().any(|t| *t == "-t" || *t == "--tty"));
        let no_tty = rest.iter().any(|t| *t == "-T" || *t == "--no-TTY" || *t == "--no-tty");
        let sub_has = |s: &str| rest.iter().any(|t| *t == s);

        // `oc rsh <pod>` without command -> `oc rsh <pod> sh -c "<loader>"`
        if first == "oc" && rest.first().copied() == Some("rsh") && shell_idx.is_none() {
            let positional = rest.iter().skip(1).filter(|t| !t.starts_with('-')).count();
            if positional == 1 {
                let rewritten = format!("{}oc {} sh -c \"{}\"", env_prefix, rest.join(" "), loader);
                return LauncherPlan::HookedNested {
                    rewritten,
                    inner_nonce: inner_nonce.to_string(),
                    allow_raw_fallback: false,
                };
            }
            return LauncherPlan::Normal;
        }

        let interactive_ok = if is_compose || is_compose_bin {
            sub_has("exec") && !no_tty
        } else if first == "lxc" || first == "incus" {
            sub_has("exec") && sub_has("--")
        } else {
            (sub_has("exec") || sub_has("run")) && has_tty_flag
        };

        if let Some(si) = shell_idx {
            if interactive_ok && si >= 2 {
                let last_base = rest[si].rsplit('/').next().unwrap_or(rest[si]);
                let prefix_args = rest[..si].join(" ");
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

    // 4b. `chroot <dir>` / `nsenter <opts>` without a command run `$SHELL`: hook them deterministically
    if (first == "chroot" || first == "nsenter") && shell_kind != ShellKind::PowerShell {
        let bare_login = if first == "chroot" {
            rest.iter().filter(|t| !t.starts_with('-')).count() == 1
        } else {
            let mut k = 0usize;
            let mut has_cmd = false;
            while k < rest.len() {
                let t = rest[k];
                if matches!(t, "-t" | "--target" | "-S" | "--setuid" | "-G" | "--setgid" | "-w" | "--wd" | "-r" | "--root") {
                    k += 2;
                    continue;
                }
                if !t.starts_with('-') {
                    has_cmd = true;
                    break;
                }
                k += 1;
            }
            !has_cmd
        };
        if bare_login {
            let joined = rest.join(" ");
            let rewritten = if joined.is_empty() {
                format!("{}{} sh -c \"{}\"", env_prefix, first, loader)
            } else {
                format!("{}{} {} sh -c \"{}\"", env_prefix, first, joined, loader)
            };
            return LauncherPlan::HookedNested {
                rewritten,
                inner_nonce: inner_nonce.to_string(),
                allow_raw_fallback: true,
            };
        }
        return LauncherPlan::Normal;
    }

    // 5a. Windows PowerShell host: `bash` (WSL / Git Bash) and `wsl [-d <distro>] [-u <user>] [~]`.
    //     Never rewrite to `sh` here: Windows has no `sh` on PATH by default.
    if shell_kind == ShellKind::PowerShell {
        if first == "bash" || first == "bash.exe" {
            let has_cmd_or_script = rest.iter().any(|t| *t == "-c" || !t.starts_with('-'));
            if !has_cmd_or_script {
                let rewritten = format!("{}bash -c \"{}\"", env_prefix, loader);
                return LauncherPlan::HookedNested {
                    rewritten,
                    inner_nonce: inner_nonce.to_string(),
                    allow_raw_fallback: false,
                };
            }
            return LauncherPlan::Normal;
        }
        if first == "wsl" || first == "wsl.exe" {
            let mut k = 0usize;
            let mut kept: Vec<&str> = Vec::new();
            while k < rest.len() {
                let t = rest[k];
                match t {
                    "-d" | "--distribution" | "-u" | "--user" | "--cd" => {
                        if k + 1 >= rest.len() {
                            return LauncherPlan::Normal;
                        }
                        kept.push(t);
                        kept.push(rest[k + 1]);
                        k += 2;
                    }
                    "~" => {
                        kept.push("--cd");
                        kept.push("~");
                        k += 1;
                    }
                    // Any command / exec / management flag means this is not a bare interactive login
                    _ => return LauncherPlan::Normal,
                }
            }
            let opts = if kept.is_empty() { String::new() } else { format!("{} ", kept.join(" ")) };
            let rewritten = format!("{}wsl {}-e sh -c \"{}\"", env_prefix, opts, loader);
            return LauncherPlan::HookedNested {
                rewritten,
                inner_nonce: inner_nonce.to_string(),
                allow_raw_fallback: false,
            };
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

/// Classifies launchers whose interactive shell can only be hooked AFTER launch (no safe rewrite):
/// - Deterministic: the launcher always ends in an interactive POSIX login shell.
/// - Inspect: `docker|podman|nerdctl run -it <img>` without a command, `docker attach`, `docker start -ai`
///   (the container's default program must be verified out-of-band before typing anything).
/// - Offer: `telnet` (a login may or may not reach a POSIX shell): only a one-click chip, never auto-write.
fn classify_deferred_hook(command: &str) -> DeferredHook {
    let raw = command.trim();
    if raw.is_empty()
        || raw.contains('\n')
        || raw.contains('|')
        || raw.contains(';')
        || raw.contains("&&")
        || raw.contains('>')
        || raw.contains('<')
    {
        return DeferredHook::None;
    }
    let mut tokens: Vec<&str> = raw.split_whitespace().collect();
    // Strip `sudo [flags]` and leading env assignments
    loop {
        if tokens.first().map_or(false, |t| t.contains('=') && !t.starts_with('-')) {
            tokens.remove(0);
            continue;
        }
        if tokens.first().copied() == Some("sudo") {
            tokens.remove(0);
            while tokens.first().map_or(false, |t| t.starts_with('-')) {
                let flag = tokens.remove(0);
                if matches!(flag, "-u" | "-g" | "-p" | "-C" | "-h") && !tokens.is_empty() {
                    tokens.remove(0);
                }
            }
            continue;
        }
        break;
    }
    if tokens.is_empty() {
        return DeferredHook::None;
    }
    let first = tokens[0].rsplit(['/', '\\']).next().unwrap_or(tokens[0]).to_ascii_lowercase();
    let rest = &tokens[1..];
    let has_flag = |f: &str| rest.iter().any(|t| *t == f);

    match first.as_str() {
        "vagrant" if rest.first().copied() == Some("ssh") && !has_flag("-c") && !has_flag("--command") && !has_flag("--") => {
            DeferredHook::Deterministic
        }
        "distrobox" | "toolbox" if rest.first().copied() == Some("enter") && !has_flag("--") && !has_flag("-e") && !has_flag("--exec") => {
            DeferredHook::Deterministic
        }
        "machinectl" if rest.first().copied() == Some("shell") && rest.len() <= 2 => DeferredHook::Deterministic,
        "lxc" | "incus" | "multipass" if rest.first().copied() == Some("shell") && rest.len() == 2 => DeferredHook::Deterministic,
        "minikube" if rest.first().copied() == Some("ssh") && rest.len() == 1 => DeferredHook::Deterministic,
        "telnet" => DeferredHook::Offer,
        "docker" | "podman" | "nerdctl" => {
            let engine = first.clone();
            if rest.first().copied() == Some("attach") && rest.len() >= 2 {
                if let Some(target) = rest.iter().skip(1).rev().find(|t| !t.starts_with('-')) {
                    return DeferredHook::Inspect { engine, target: target.to_string(), is_image: false };
                }
            }
            if rest.first().copied() == Some("start")
                && rest.iter().any(|t| t.starts_with('-') && !t.starts_with("--") && t.contains('a') && t.contains('i'))
            {
                if let Some(target) = rest.iter().skip(1).rev().find(|t| !t.starts_with('-')) {
                    return DeferredHook::Inspect { engine, target: target.to_string(), is_image: false };
                }
            }
            if rest.first().copied() == Some("run") {
                let has_tty = rest.iter().any(|t| {
                    *t == "-it" || *t == "-ti" || (t.starts_with('-') && !t.starts_with("--") && t.contains('i') && t.contains('t'))
                }) || (has_flag("-i") && has_flag("-t"))
                    || (has_flag("--interactive") && has_flag("--tty"));
                if !has_tty {
                    return DeferredHook::None;
                }
                // Skip option values to locate the image; anything after the image is a command
                const BOOL_FLAGS: &[&str] = &[
                    "-i", "-t", "-d", "-P", "--rm", "--privileged", "--init", "--read-only", "--interactive",
                    "--tty", "--detach", "--publish-all", "--no-healthcheck", "--oom-kill-disable", "--sig-proxy",
                ];
                let mut k = 1usize;
                let mut entrypoint: Option<String> = None;
                while k < rest.len() {
                    let t = rest[k];
                    if t == "--" {
                        k += 1;
                        break;
                    }
                    if !t.starts_with('-') {
                        break;
                    }
                    if let Some(v) = t.strip_prefix("--entrypoint=") {
                        entrypoint = Some(v.to_string());
                        k += 1;
                        continue;
                    }
                    if t == "--entrypoint" {
                        entrypoint = rest.get(k + 1).map(|s| s.to_string());
                        k += 2;
                        continue;
                    }
                    let is_bool = BOOL_FLAGS.contains(&t)
                        || t.contains('=')
                        || (!t.starts_with("--") && t.len() > 2 && t[1..].chars().all(|c| "itdP".contains(c)));
                    k += if is_bool { 1 } else { 2 };
                }
                if k >= rest.len() {
                    return DeferredHook::None;
                }
                let image = rest[k];
                let has_command = k + 1 < rest.len();
                if let Some(ep) = entrypoint {
                    let base = ep.rsplit('/').next().unwrap_or(&ep).to_string();
                    if matches!(base.as_str(), "bash" | "sh" | "zsh" | "ash" | "dash") && !has_command {
                        return DeferredHook::Deterministic;
                    }
                    return DeferredHook::None;
                }
                if has_command {
                    return DeferredHook::None;
                }
                return DeferredHook::Inspect { engine, target: image.to_string(), is_image: true };
            }
            DeferredHook::None
        }
        _ => DeferredHook::None,
    }
}

/// Decides from `docker inspect` output (`<entrypoint json>|<cmd json>` or `<path json>|<args json>`)
/// whether the container's default program is an interactive POSIX shell.
fn inspect_output_is_interactive_shell(output: &str) -> bool {
    let line = output.lines().map(str::trim).find(|l| l.contains('|')).unwrap_or("");
    let Some((a, b)) = line.split_once('|') else {
        return false;
    };
    let parse_list = |s: &str| -> Vec<String> {
        let s = s.trim();
        if s == "null" || s.is_empty() || s == "[]" {
            return Vec::new();
        }
        if s.starts_with('[') {
            return serde_json::from_str::<Vec<String>>(s).unwrap_or_default();
        }
        // `.Path` is a plain JSON string
        serde_json::from_str::<String>(s).map(|v| vec![v]).unwrap_or_default()
    };
    let is_shell = |p: &str| {
        let base = p.rsplit('/').next().unwrap_or(p);
        matches!(base, "bash" | "sh" | "zsh" | "ash" | "dash")
    };
    let only_shell_flags = |args: &[String]| args.iter().all(|x| matches!(x.as_str(), "-l" | "-i" | "--login"));
    let first = parse_list(a);
    let second = parse_list(b);
    if first.is_empty() {
        // image: no entrypoint -> CMD decides
        return !second.is_empty() && is_shell(&second[0]) && only_shell_flags(&second[1..]);
    }
    // image entrypoint (or container `.Path`) must itself be a shell with no command arguments
    is_shell(&first[0]) && only_shell_flags(&first[1..]) && (second.is_empty() || only_shell_flags(&second))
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
function global:prompt {{ $__ok = $?; $__ec = if ($null -ne $global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) {{ [int]$global:LASTEXITCODE }} elseif (-not $__ok) {{ 1 }} else {{ 0 }}; $global:LASTEXITCODE = 0; try {{ [Console]::TreatControlCAsInput = $false; [Console]::Out.Write((([char]27) + '[?9001l')) }} catch {{}}; $__c = __ait_b64 ((Get-Location).Path); $__h = __ait_b64 ($env:COMPUTERNAME); $__u = __ait_b64 ($env:USERNAME); if (-not $global:__ait_booted) {{ $global:__ait_booted = $true; $__o = __ait_b64 'Windows PowerShell'; $__k = __ait_b64 ($PSVersionTable.PSVersion.ToString()); [Console]::Out.WriteLine(''); [Console]::Out.WriteLine(('__AITM_' + $global:__ait_tok + '_READY_' + $__c + '|' + $__h + '|' + $__u + '|' + $__o + '|' + $__k + '|powershell__')); [Console]::Out.Flush(); return ' ' }}; if ($global:__ait_seq -le $global:__ait_dseq) {{ $global:__ait_seq = $global:__ait_dseq + 1 }}; $global:__ait_dseq = $global:__ait_seq; [Console]::Out.WriteLine(''); [Console]::Out.WriteLine(('__AITM_' + $global:__ait_tok + '_D_' + $__ec + '|' + $__c + '|' + $__h + '|' + $__u + '|' + $global:__ait_dseq + '__')); [Console]::Out.Flush(); return ' ' }}\r",
        n = nonce
    )
}

/// Builds the core POSIX shell integration script (pure in-memory, zero dotfiles modified).
/// Always prioritizes `id -un` over `$USER` so non-login `su` accurately reports `root`.
/// Caches static per-shell metadata (`hostname`, `id -un`, OS, kernel) once at boot so every
/// command completion spawns only one `base64` call for `$PWD`.
fn build_posix_hook_script(nonce: &str, load_profile: bool, load_bashrc: bool, include_zsh: bool) -> String {
    let mut rc = String::new();
    rc.push_str(&format!("rm -f /tmp/.ait_r_{} 2>/dev/null\n", nonce));
    if load_profile {
        rc.push_str("[ -r /etc/profile ]&&. /etc/profile 2>/dev/null\n");
    }
    if load_bashrc {
        rc.push_str("[ -r ~/.bashrc ]&&. ~/.bashrc 2>/dev/null\n");
    }
    rc.push_str("stty erase '^?' echoe echoke 2>/dev/null\n");
    let zsh_branch = if include_zsh {
        r#"elif [ -n "${ZSH_VERSION:-}" ];then
_ak=zsh;_ap="$PROMPT"
unsetopt PROMPT_SP PROMPT_CR 2>/dev/null
setopt NO_BEEP HIST_IGNORE_SPACE 2>/dev/null
eval 'precmd_functions=();preexec_functions=()'
PROMPT=;RPROMPT=
preexec(){ __ait_c;}
precmd(){ __ait_emit_d;}
"#
    } else {
        ""
    };
    let prompt_eval = if include_zsh {
        r#"if [ "$_ak" = zsh ];then [ "$PROMPT" ]&&{ _ap=$PROMPT;PROMPT=;};_at=$_ap;eval '_at=${(%)_ap}' 2>/dev/null
else [ "$PS1" ]&&{ case "${PS1% }" in *'#'|*'$'|*'>'|*'%'|*':'|*']') _ap=$PS1;;*) _ap="$PS1$_ap";;esac;PS1=;};_at=$_ap;[ $_ax = 1 ]&&eval '_at=${_ap@P}' 2>/dev/null;[ $_ak = sh ]&&case $_ap in *'"'*|*'\');;*) eval "_at=\"$_ap\"" 2>/dev/null;;esac;fi"#
    } else {
        r#"[ "$PS1" ]&&{ _ap=$PS1;PS1=;};_at=$_ap;[ $_ax = 1 ]&&eval '_at=${_ap@P}' 2>/dev/null;[ $_ak = sh ]&&case $_ap in *'"'*|*'\');;*) eval "_at=\"$_ap\"" 2>/dev/null;;esac"#
    };
    format!(
        r#"{rc}_ab=0;_as=0;_ad=0;_ax=0;__ait_c_next=1;_ak=sh;_ap=$PS1
_a6(){{ printf %s "$1"|base64|tr -d '\r\n';}}
_ah="$(_a6 "$( (hostname -s||hostname||echo $HOSTNAME)2>/dev/null)")|$(_a6 "$(id -un 2>/dev/null||printf '%s' "${{USER:-}}")")"
__ait_c(){{ _as=$((_as+1));printf '\n__AITM_{n}_C_%d__\n' $_as;}}
__ait_emit_d(){{
_ae=$?;_ai=0;_ac=$(_a6 "$PWD")
{peval}
_am=$(_a6 "$_at")
if [ $_ab = 0 ];then _ab=1
printf '\n__AITM_{n}_READY_%s__\n' "$_ac|$_ah|$(_a6 "$( (. /etc/os-release 2>/dev/null&&echo "${{PRETTY_NAME:-$NAME}}")||uname -s)")|$(_a6 "$(uname -r)")|$_ak|$_am"
return;fi
[ $_as -le $_ad ]&&_as=$((_ad+1))
_ad=$_as;__ait_c_next=$((_ad+1))
printf '\n__AITM_{n}_D_%s__\n' "$_ae|$_ac|$_ah|$_ad|$_am"
}}
if [ "${{BASH_VERSION:-}}" ];then
_ak=bash
HISTCONTROL=${{HISTCONTROL:+$HISTCONTROL:}}ignorespace
PS1=;PS2=;PROMPT_COMMAND=__ait_emit_d
case $BASH_VERSION in
[5-9].*|[1-9]?.*|4.[4-9].*) _ax=1;shopt -s promptvars 2>/dev/null;PS0='\n__AITM_{n}_C_${{__ait_c_next}}__\n';;
*) set +T 2>/dev/null;_ai=0;trap 'case $BASH_COMMAND in __ait_*);;*) [ $_ai = 0 ]&&{{ _ai=1;__ait_c;}};;esac' DEBUG;;
esac
{zsh}else
PS1=;PS2=;__ait_emit_d
fi
"#,
        rc = rc,
        n = nonce,
        zsh = zsh_branch,
        peval = prompt_eval,
    )
}

fn build_posix_bootstrap_line(nonce: &str, cols: u16, rows: u16) -> String {
    let script = build_posix_hook_script(nonce, false, false, true);
    let b64 = base64::engine::general_purpose::STANDARD.encode(script.as_bytes());
    // Leading space respects HISTCONTROL=ignorespace so the hook never pollutes shell history.
    // `printf '\033[2J\033[H'` wipes the echoed base64 bootstrap out of Windows ConPTY's Win32
    // screen buffer before `READY` so future ConPTY resize repaints never contain bootstrap lines.
    format!(
        " stty cols {} rows {} 2>/dev/null; printf '\\033[2J\\033[H'; eval \"$(printf '%s' '{}' | (base64 -d 2>/dev/null || base64 -D 2>/dev/null))\"\r",
        cols, rows, b64
    )
}

/// Chunked runtime POSIX bootstrap (each line <= 540 bytes) so shells with small interactive line
/// buffers (e.g. BusyBox `ash` editline ~1024-byte cap) never truncate the injected line mid-quote.
/// If `base64` is absent, `eval ""` finishes cleanly as a no-op and returns to the primary prompt.
fn build_posix_bootstrap_chunks(nonce: &str, cols: u16, rows: u16) -> Vec<String> {
    let script = build_posix_hook_script(nonce, false, false, true);
    let b64 = base64::engine::general_purpose::STANDARD.encode(script.as_bytes());
    let mut lines = Vec::new();
    for (i, chunk) in b64.as_bytes().chunks(500).enumerate() {
        let s = std::str::from_utf8(chunk).unwrap_or("");
        if i == 0 {
            lines.push(format!(" unset _ahb; _ahb='{}'\r", s));
        } else {
            lines.push(format!(" _ahb=\"$_ahb\"'{}'\r", s));
        }
    }
    lines.push(format!(
        " stty cols {} rows {} 2>/dev/null; printf '\\033[2J\\033[H'; eval \"$(printf '%s' \"$_ahb\" | (base64 -d 2>/dev/null || base64 -D 2>/dev/null))\"; unset _ahb\r",
        cols, rows
    ));
    lines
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
    prompt: String,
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
            prompt: self.prompt.clone(),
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
    /// Number of Ctrl+C / interrupt requests delivered to this active command
    cancel_attempts: u32,
    /// Timestamp of the first Ctrl+C attempt on this command (used to escalate repeated Ctrl+C on Windows ConPTY)
    first_cancel_at: Option<Instant>,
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
    /// Launcher-derived plan for injecting the shell Hook at runtime once a POSIX prompt appears
    /// (`docker run -it img`, `vagrant ssh`, failed nested loader rescue, ...)
    deferred_hook: DeferredHook,
    /// True once a runtime Hook injection (or inspection / offer) was attempted for this command
    runtime_hook_attempted: bool,
    /// Absolute VT row where AITerminal typed the runtime Hook bootstrap line (trimmed from the block)
    hook_injected_at_abs: Option<usize>,
    /// When the runtime Hook was injected (READY timeout -> generic shell-as-REPL fallback)
    hook_injected_at: Option<Instant>,
    /// Runtime Hook could not be installed (no base64 / exotic shell): segment by prompt instead
    hook_failed: bool,
    /// First time only "soft" TUI capability flags (`?1004h` focus / Kitty keyboard) were seen; the
    /// command is promoted to a 2D canvas only if real 2D drawing follows within a short window
    soft_tui_since: Option<Instant>,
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
            cancel_attempts: 0,
            first_cancel_at: None,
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
enum DeferredHook {
    None,
    /// The launcher semantically always ends in an interactive POSIX shell (`vagrant ssh`, `distrobox enter`)
    Deterministic,
    /// Must confirm out-of-band (`docker image inspect` / `docker inspect`) that the target runs a shell
    Inspect { engine: String, target: String, is_image: bool },
    /// Non-deterministic (e.g. `telnet` login): never auto-write, only offer a one-click chip
    Offer,
}

/// View mode of an active Smart REPL session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplViewMode {
    Blocks,
    Canvas,
}

impl ReplViewMode {
    fn as_str(&self) -> &'static str {
        match self {
            ReplViewMode::Blocks => "blocks",
            ReplViewMode::Canvas => "canvas",
        }
    }
}

/// A statement currently executing inside the foreground REPL.
#[derive(Debug, Clone)]
#[allow(dead_code)]
struct ReplStmtRun {
    exec_id: String,
    /// Absolute VT row of the prompt line the statement was submitted on
    start_abs: usize,
    prompt_at_submit: String,
    statement: String,
    started_at: Instant,
    /// Raw Alt-Screen pager chunks observed while this statement ran (for viewed-page backfill)
    alt_chunks: Vec<String>,
    alt_chunks_bytes: usize,
    saw_alt: bool,
    /// User / AI requested cancellation (Ctrl+C written into the REPL)
    cancel_requested: bool,
}

/// Smart REPL session state (mysql / psql / sqlplus / redis-cli / python / ...), layered on top of the
/// still-running outer launcher command.
#[derive(Debug, Clone)]
struct ReplSession {
    mode: ReplViewMode,
    dialect: String,
    launch_command: String,
    program_key: String,
    primary_prompt: String,
    /// Absolute row of the first REPL prompt (outer block keeps only rows above it as the banner)
    banner_end_abs_row: usize,
    /// Absolute row of the prompt line after the last completed statement
    last_stmt_end_abs_row: usize,
    banner_version: Option<String>,
    /// Generic fallback for unhookable shells: segment by the shell prompt
    is_shell_fallback: bool,
    running: Option<ReplStmtRun>,
    /// Statement left unfinished at a continuation prompt (`->`, `...`)
    in_continuation: bool,
    /// Absolute row where the canvas view was entered (archived as a raw block when returning to Blocks)
    canvas_entered_abs: Option<usize>,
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

/// Payload of `unified-pty-async-output` (background/detached process output while idle, or raw shell archive).
#[derive(Debug, Clone, Serialize)]
pub struct UnifiedAsyncOutputEvent {
    pub session_id: String,
    pub block_id: String,
    pub output: String,
    pub is_archive: bool,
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

/// Detects CSI Cursor Position targeting viewport row 1 (`CSI H`, `CSI ;cH`, `CSI 1H`, `CSI 1;cH`,
/// or `f` equivalents) — the hallmark of a full-viewport Windows ConPTY resize repaint.
#[allow(dead_code)]
fn contains_csi_home_row(chunk: &str) -> bool {
    let bytes = chunk.as_bytes();
    let mut i = 0usize;
    while i + 2 < bytes.len() {
        if bytes[i] == 0x1b && bytes[i + 1] == b'[' {
            let start = i + 2;
            let mut j = start;
            while j < bytes.len() && (bytes[j].is_ascii_digit() || bytes[j] == b';') {
                j += 1;
            }
            if j < bytes.len() && (bytes[j] == b'H' || bytes[j] == b'f') {
                let params = &chunk[start..j];
                let row_part = params.split(';').next().unwrap_or("");
                if row_part.is_empty() || row_part == "1" {
                    return true;
                }
            }
            i = j;
        } else {
            i += 1;
        }
    }
    false
}

/// Returns true if `chunk` contains a genuinely NEW, unconsumed protocol frame (`CommandStart`
/// with `seq > last_c_seq`, `CommandEnd` with `seq > last_d_seq`, or `Ready` matching
/// `pending_nest_nonce`). Old/already-consumed `__AITM_` markers (`C_1` where `1 <= last_c_seq`,
/// `D_1` where `1 <= last_d_seq`, `READY_`, `RAWON__`, `%s_RAWON__`) repainted from Windows
/// ConPTY's stale Win32 screen buffer return `false` so they never bypass resize-repaint suppression!
fn chunk_has_unconsumed_protocol_frame(
    chunk: &str,
    shell_stack: &[ShellFrame],
    pending_nest_nonce: &Option<String>,
) -> bool {
    if !chunk.contains("__AITM_") {
        return false;
    }
    let plain = strip_ansi_simple(chunk);
    for line in plain.lines() {
        let t = line.trim();
        if let Some(pn) = pending_nest_nonce {
            if matches!(parse_protocol_frame(t, pn), Some(ProtocolFrame::Ready { .. })) {
                return true;
            }
        }
        for f in shell_stack {
            match parse_protocol_frame(t, &f.nonce) {
                Some(ProtocolFrame::CommandStart { seq: Some(s) }) if s > f.last_c_seq => {
                    return true;
                }
                Some(ProtocolFrame::CommandEnd { seq: Some(s), .. }) if s > f.last_d_seq => {
                    return true;
                }
                _ => {}
            }
        }
    }
    false
}

/// Evaluates a PTY chunk arriving within `drop_repl_resize_until` after `ResizePseudoConsole`.
/// Returns `(should_drop_chunk, should_end_suppression_window)`.
/// - Any genuinely new unconsumed protocol frame (`D` exit / `Ready`) ends suppression immediately
///   and is processed normally `(false, true)`.
/// - Any ConPTY synthetic repaint chunk (starting with `CSI r;c H`, `CSI ?25l`, `CSI 2J`, stale
///   already-consumed `__AITM_` markers, internal bootstrap/`PS1=`/`history -s` lines, or any
///   continuation chunk once `in_burst` is true) is dropped atomically `(true, false)`.
fn classify_conpty_resize_chunk(
    chunk: &str,
    shell_stack: &[ShellFrame],
    pending_nest_nonce: &Option<String>,
    in_burst: bool,
) -> (bool, bool) {
    if chunk_has_unconsumed_protocol_frame(chunk, shell_stack, pending_nest_nonce) {
        return (false, true);
    }
    if in_burst
        || contains_csi_cursor_position(chunk)
        || chunk.contains("\x1b[?25l")
        || chunk.contains("\x1b[2J")
        || chunk.contains("__AITM_")
    {
        return (true, false);
    }
    let plain = strip_ansi_simple(chunk);
    if plain.lines().any(|l| is_aitm_protocol_or_bootstrap_line(l)) {
        return (true, false);
    }
    (false, false)
}

/// Lightweight VT100/ConPTY viewport cursor tracker used on Windows to translate absolute
/// `CSI <r>;<c>H` / `CSI <r>;<c>f` / `CSI <r>d` sequences emitted by ConPTY's `VtRenderer`
/// into relative cursor moves for `xterm.js` line-oriented REPL canvases (`mysql>`, `SQL>`, `psql`, `>>>`).
///
/// When `UnifiedAltScreenCanvas` opens for a Smart REPL, `initialHistory` prepends prior Block Stream
/// lines above the REPL banner, so `mysql>` sits at a different viewport row in `xterm.js` (e.g. row 28)
/// than inside Windows ConPTY's Win32 console buffer (e.g. row 22). Plain typed characters advance
/// sequentially, but as soon as `libedit` / `readline` refreshes the edit line (`;`, Backspace, Up/Left
/// arrow), ConPTY emits an absolute CUP targeting ConPTY's row (e.g. `\x1b[22;8Hexit;\x1b[K`), which
/// jumps `xterm.js` up onto the banner and overwrites earlier rows.
///
/// Tracking ConPTY's exact `(row, col, pending_wrap)` across EVERY PTY chunk (including dropped
/// resize-repaint bursts) and rewriting `CUP`/`HVP`/`VPA` + downward relative moves into exact
/// relative `CUU` (`\x1b[nA`), scroll-safe `LF` (`\n`), and `CHA` (`\x1b[cG`) keeps `xterm.js`
/// permanently locked onto the active prompt row regardless of history length or resizes.
#[derive(Debug, Clone, Default)]
#[cfg_attr(not(windows), allow(dead_code))]
struct ConptyCursor {
    row: usize,
    col: usize,
    pending_wrap: bool,
    saved_row: usize,
    saved_col: usize,
    saved_pending_wrap: bool,
    in_alt_screen: bool,
    alt_saved_row: usize,
    alt_saved_col: usize,
    alt_saved_pending_wrap: bool,
    last_printed: Option<char>,
    pending_escape: String,
    in_string_seq: bool,
    string_esc_pending: bool,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl ConptyCursor {
    fn on_resize(&mut self, cols: usize, rows: usize) {
        self.row = self.row.min(rows.saturating_sub(1));
        self.col = self.col.min(cols.saturating_sub(1));
        self.pending_wrap = false;
    }

    fn advance(&mut self, chunk: &str, cols: usize, rows: usize) {
        let _ = self.process(chunk, cols, rows, false);
    }

    fn relativize(&mut self, chunk: &str, cols: usize, rows: usize) -> String {
        self.process(chunk, cols, rows, true).unwrap_or_default()
    }

    fn advance_char(&mut self, ch: char, cols: usize, rows: usize) {
        if is_zero_width_char(ch) {
            return;
        }
        let w = char_display_width(ch) as usize;
        if self.pending_wrap {
            self.col = 0;
            if self.row + 1 < rows {
                self.row += 1;
            }
            self.pending_wrap = false;
        }
        if w == 2 && self.col == cols - 1 {
            self.col = 0;
            if self.row + 1 < rows {
                self.row += 1;
            }
        }
        self.last_printed = Some(ch);
        if self.col + w >= cols {
            self.col = cols - 1;
            self.pending_wrap = true;
        } else {
            self.col += w;
        }
    }

    fn process(&mut self, chunk: &str, cols: usize, rows: usize, relativize: bool) -> Option<String> {
        use std::fmt::Write as _;

        let cols = cols.max(1);
        let rows = rows.max(1);
        self.row = self.row.min(rows - 1);
        self.col = self.col.min(cols - 1);

        if chunk.is_empty() && self.pending_escape.is_empty() {
            return if relativize { Some(String::new()) } else { None };
        }

        let owned: String;
        let data: &str = if self.pending_escape.is_empty() {
            chunk
        } else {
            let mut combined = std::mem::take(&mut self.pending_escape);
            combined.push_str(chunk);
            owned = combined;
            &owned
        };

        // Explicit full-screen clears (e.g. `Ctrl+L` emitting `CSI 2J CSI H`) intentionally
        // reset the canvas to row 1, col 1 — pass through verbatim while still updating state.
        let allow_rewrite = relativize && !data.contains("\x1b[2J") && !data.contains("\x1b[3J");
        let mut out = if relativize {
            Some(String::with_capacity(data.len() + 16))
        } else {
            None
        };

        let chars: Vec<char> = data.chars().collect();
        let len = chars.len();
        let mut i = 0usize;

        while i < len {
            if self.in_string_seq {
                let c = chars[i];
                if self.string_esc_pending {
                    self.string_esc_pending = false;
                    self.in_string_seq = false;
                    if c == '\\' {
                        if let Some(ref mut o) = out {
                            o.push(c);
                        }
                        i += 1;
                        continue;
                    }
                    // ESC followed by non-backslash terminates string; reprocess `c`
                    continue;
                }
                if let Some(ref mut o) = out {
                    o.push(c);
                }
                if c == '\x07' || c == '\u{9c}' {
                    self.in_string_seq = false;
                } else if c == '\x1b' {
                    self.string_esc_pending = true;
                }
                i += 1;
                continue;
            }

            let ch = chars[i];
            if ch == '\x1b' {
                if i + 1 >= len {
                    self.pending_escape.push('\x1b');
                    break;
                }
                let next = chars[i + 1];
                if next == '[' {
                    let mut j = i + 2;
                    let mut complete = false;
                    while j < len {
                        let code = chars[j] as u32;
                        if (0x40..=0x7E).contains(&code) {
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
                        if let Some(ref mut o) = out {
                            o.push(chars[i]);
                            o.push(chars[i + 1]);
                        }
                        i += 2;
                        continue;
                    }
                    let raw_params: String = chars[(i + 2)..j].iter().collect();
                    let final_ch = chars[j];
                    let raw_seq: String = chars[i..=j].iter().collect();
                    i = j + 1;

                    let is_private = raw_params.starts_with('?');
                    if is_private && (final_ch == 'h' || final_ch == 'l') {
                        let enabling = final_ch == 'h';
                        for p in raw_params[1..].split(';') {
                            if matches!(p.trim(), "1049" | "1047" | "47") {
                                if enabling && !self.in_alt_screen {
                                    self.alt_saved_row = self.row;
                                    self.alt_saved_col = self.col;
                                    self.alt_saved_pending_wrap = self.pending_wrap;
                                    self.in_alt_screen = true;
                                } else if !enabling && self.in_alt_screen {
                                    self.row = self.alt_saved_row.min(rows - 1);
                                    self.col = self.alt_saved_col.min(cols - 1);
                                    self.pending_wrap = self.alt_saved_pending_wrap;
                                    self.in_alt_screen = false;
                                }
                            }
                        }
                        if let Some(ref mut o) = out {
                            o.push_str(&raw_seq);
                        }
                        continue;
                    }

                    if self.in_alt_screen
                        || is_private
                        || raw_params.starts_with('>')
                        || raw_params.starts_with('!')
                        || raw_params.starts_with('<')
                        || raw_params.starts_with('=')
                        || raw_params.contains('$')
                        || raw_params.contains('"')
                        || raw_params.contains(' ')
                    {
                        if let Some(ref mut o) = out {
                            o.push_str(&raw_seq);
                        }
                        continue;
                    }

                    let nums: Vec<usize> = if raw_params.is_empty() {
                        Vec::new()
                    } else {
                        raw_params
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
                        'H' | 'f' => {
                            let target_row = p0(1).saturating_sub(1).min(rows - 1);
                            let target_col = p1(1).saturating_sub(1).min(cols - 1);
                            let delta = target_row as isize - self.row as isize;
                            if let Some(ref mut o) = out {
                                if allow_rewrite {
                                    if delta < 0 {
                                        let _ = write!(o, "\x1b[{}A", -delta);
                                    } else if delta > 0 {
                                        for _ in 0..delta {
                                            o.push('\n');
                                        }
                                    }
                                    let _ = write!(o, "\x1b[{}G", target_col + 1);
                                } else {
                                    o.push_str(&raw_seq);
                                }
                            }
                            self.row = target_row;
                            self.col = target_col;
                            self.pending_wrap = false;
                        }
                        'd' => {
                            let target_row = p0(1).saturating_sub(1).min(rows - 1);
                            let delta = target_row as isize - self.row as isize;
                            if let Some(ref mut o) = out {
                                if allow_rewrite {
                                    if delta < 0 {
                                        let _ = write!(o, "\x1b[{}A", -delta);
                                    } else if delta > 0 {
                                        for _ in 0..delta {
                                            o.push('\n');
                                        }
                                    }
                                } else {
                                    o.push_str(&raw_seq);
                                }
                            }
                            self.row = target_row;
                            self.pending_wrap = false;
                        }
                        'B' | 'e' => {
                            let n = p0(1);
                            let new_row = (self.row + n).min(rows - 1);
                            let delta = new_row.saturating_sub(self.row);
                            if let Some(ref mut o) = out {
                                if allow_rewrite {
                                    for _ in 0..delta {
                                        o.push('\n');
                                    }
                                } else {
                                    o.push_str(&raw_seq);
                                }
                            }
                            self.row = new_row;
                            self.pending_wrap = false;
                        }
                        'E' => {
                            let n = p0(1);
                            let new_row = (self.row + n).min(rows - 1);
                            let delta = new_row.saturating_sub(self.row);
                            if let Some(ref mut o) = out {
                                if allow_rewrite {
                                    for _ in 0..delta {
                                        o.push('\n');
                                    }
                                    o.push('\r');
                                } else {
                                    o.push_str(&raw_seq);
                                }
                            }
                            self.row = new_row;
                            self.col = 0;
                            self.pending_wrap = false;
                        }
                        'A' => {
                            self.row = self.row.saturating_sub(p0(1));
                            self.pending_wrap = false;
                            if let Some(ref mut o) = out {
                                o.push_str(&raw_seq);
                            }
                        }
                        'F' => {
                            self.row = self.row.saturating_sub(p0(1));
                            self.col = 0;
                            self.pending_wrap = false;
                            if let Some(ref mut o) = out {
                                o.push_str(&raw_seq);
                            }
                        }
                        'C' | 'a' => {
                            self.col = (self.col + p0(1)).min(cols - 1);
                            self.pending_wrap = false;
                            if let Some(ref mut o) = out {
                                o.push_str(&raw_seq);
                            }
                        }
                        'D' => {
                            self.col = self.col.saturating_sub(p0(1));
                            self.pending_wrap = false;
                            if let Some(ref mut o) = out {
                                o.push_str(&raw_seq);
                            }
                        }
                        'G' | '`' => {
                            self.col = p0(1).saturating_sub(1).min(cols - 1);
                            self.pending_wrap = false;
                            if let Some(ref mut o) = out {
                                o.push_str(&raw_seq);
                            }
                        }
                        'K' | 'J' => {
                            self.pending_wrap = false;
                            if let Some(ref mut o) = out {
                                o.push_str(&raw_seq);
                            }
                        }
                        'L' | 'M' => {
                            self.col = 0;
                            self.pending_wrap = false;
                            if let Some(ref mut o) = out {
                                o.push_str(&raw_seq);
                            }
                        }
                        'b' => {
                            if let Some(last) = self.last_printed {
                                let n = p0(1).min(cols * rows);
                                for _ in 0..n {
                                    self.advance_char(last, cols, rows);
                                }
                            }
                            if let Some(ref mut o) = out {
                                o.push_str(&raw_seq);
                            }
                        }
                        'I' => {
                            for _ in 0..p0(1) {
                                let next_tab = ((self.col / 8) + 1) * 8;
                                self.col = next_tab.min(cols - 1);
                            }
                            self.pending_wrap = false;
                            if let Some(ref mut o) = out {
                                o.push_str(&raw_seq);
                            }
                        }
                        'Z' => {
                            for _ in 0..p0(1) {
                                if self.col > 0 {
                                    self.col = ((self.col - 1) / 8) * 8;
                                }
                            }
                            self.pending_wrap = false;
                            if let Some(ref mut o) = out {
                                o.push_str(&raw_seq);
                            }
                        }
                        'r' => {
                            self.row = 0;
                            self.col = 0;
                            self.pending_wrap = false;
                            if let Some(ref mut o) = out {
                                o.push_str(&raw_seq);
                            }
                        }
                        's' => {
                            self.saved_row = self.row;
                            self.saved_col = self.col;
                            self.saved_pending_wrap = self.pending_wrap;
                            if let Some(ref mut o) = out {
                                o.push_str(&raw_seq);
                            }
                        }
                        'u' => {
                            self.row = self.saved_row.min(rows - 1);
                            self.col = self.saved_col.min(cols - 1);
                            self.pending_wrap = self.saved_pending_wrap;
                            if let Some(ref mut o) = out {
                                o.push_str(&raw_seq);
                            }
                        }
                        _ => {
                            if let Some(ref mut o) = out {
                                o.push_str(&raw_seq);
                            }
                        }
                    }
                    continue;
                } else if matches!(next, ']' | 'P' | '_' | '^' | 'X') {
                    if let Some(ref mut o) = out {
                        o.push(ch);
                        o.push(next);
                    }
                    self.in_string_seq = true;
                    self.string_esc_pending = false;
                    i += 2;
                    continue;
                } else if matches!(next, '(' | ')' | '*' | '+' | '#' | '%' | ' ') {
                    if i + 2 >= len {
                        self.pending_escape.extend(&chars[i..]);
                        break;
                    }
                    if let Some(ref mut o) = out {
                        o.push(chars[i]);
                        o.push(chars[i + 1]);
                        o.push(chars[i + 2]);
                    }
                    i += 3;
                    continue;
                } else {
                    if !self.in_alt_screen {
                        match next {
                            'D' => {
                                if self.row + 1 < rows {
                                    self.row += 1;
                                }
                                self.pending_wrap = false;
                            }
                            'E' => {
                                self.col = 0;
                                if self.row + 1 < rows {
                                    self.row += 1;
                                }
                                self.pending_wrap = false;
                            }
                            'M' => {
                                self.row = self.row.saturating_sub(1);
                                self.pending_wrap = false;
                            }
                            '7' => {
                                self.saved_row = self.row;
                                self.saved_col = self.col;
                                self.saved_pending_wrap = self.pending_wrap;
                            }
                            '8' => {
                                self.row = self.saved_row.min(rows - 1);
                                self.col = self.saved_col.min(cols - 1);
                                self.pending_wrap = self.saved_pending_wrap;
                            }
                            'c' => {
                                self.row = 0;
                                self.col = 0;
                                self.pending_wrap = false;
                            }
                            _ => {}
                        }
                    } else if next == 'c' {
                        self.in_alt_screen = false;
                        self.row = 0;
                        self.col = 0;
                        self.pending_wrap = false;
                    }
                    if let Some(ref mut o) = out {
                        o.push(ch);
                        o.push(next);
                    }
                    i += 2;
                    continue;
                }
            }

            if let Some(ref mut o) = out {
                o.push(ch);
            }
            if !self.in_alt_screen {
                match ch {
                    '\r' => {
                        self.col = 0;
                        self.pending_wrap = false;
                    }
                    '\n' | '\x0b' | '\x0c' => {
                        if self.row + 1 < rows {
                            self.row += 1;
                        }
                        self.pending_wrap = false;
                    }
                    '\x08' => {
                        self.col = self.col.saturating_sub(1);
                        self.pending_wrap = false;
                    }
                    '\t' => {
                        let next_tab = ((self.col / 8) + 1) * 8;
                        self.col = next_tab.min(cols - 1);
                        self.pending_wrap = false;
                    }
                    c if (c as u32) < 0x20 || (0x7F..=0x9F).contains(&(c as u32)) => {}
                    c => self.advance_char(c, cols, rows),
                }
            }
            i += 1;
        }

        out
    }
}

/// Returns true when a PTY chunk arriving immediately after resizing a line-oriented REPL
/// (`sqlplus`, `mysql`, `psql`, `python`, `gdb`) is a Windows ConPTY full-viewport primary-buffer
/// repaint (`CSI r;c H`, `CSI H`, `CSI 2J`, `CSI ?25l`) containing stale prior commands / history,
/// rather than genuine REPL output or an authenticated shell protocol marker (`__AITM_`).
#[allow(dead_code)]
fn is_conpty_repl_resize_repaint(chunk: &str) -> bool {
    if chunk.contains("__AITM_") {
        return false;
    }
    contains_csi_cursor_position(chunk)
        || chunk.contains("\x1b[?25l")
        || chunk.contains("\x1b[2J")
}

/// Auto-injects `-e LANG=C.UTF-8` into interactive `docker`/`podman`/`nerdctl` `exec` commands
/// when the caller did not specify a locale (`LANG=` / `LC_ALL=` / `LC_CTYPE=`). Official database
/// images (`mysql:8.0`, `mariadb`, `postgres`, `debian`) default to 7-bit `LANG=C`, under which
/// `mysql`'s `libedit` silently strips all non-ASCII UTF-8 (Chinese/CJK) characters typed or pasted
/// on a TTY. Setting `LANG=C.UTF-8` (without `LC_ALL`) enables full UTF-8 interactive input with
/// zero `setlocale` warnings on glibc and musl containers.
fn inject_container_utf8_locale(command: &str) -> Option<String> {
    let trimmed = command.trim();
    if trimmed.is_empty()
        || trimmed.contains("LANG=")
        || trimmed.contains("LC_ALL=")
        || trimmed.contains("LC_CTYPE=")
    {
        return None;
    }

    // Refuse commands with top-level unquoted shell chaining or pipes
    let mut in_sq = false;
    let mut in_dq = false;
    let mut escaped = false;
    for ch in trimmed.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if !in_sq && ch == '\\' {
            escaped = true;
            continue;
        }
        if !in_dq && ch == '\'' {
            in_sq = !in_sq;
            continue;
        }
        if !in_sq && ch == '"' {
            in_dq = !in_dq;
            continue;
        }
        if !in_sq && !in_dq && matches!(ch, ';' | '|' | '&' | '\n' | '\r') {
            return None;
        }
    }

    // Tokenize with byte offsets (outside quotes) to locate the exact `exec` subcommand span
    let bytes = trimmed.as_bytes();
    let mut spans: Vec<(usize, usize)> = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let start = i;
        let mut sq = false;
        let mut dq = false;
        let mut esc = false;
        while i < bytes.len() {
            let b = bytes[i];
            if esc {
                esc = false;
                i += 1;
                continue;
            }
            if !sq && b == b'\\' {
                esc = true;
                i += 1;
                continue;
            }
            if !dq && b == b'\'' {
                sq = !sq;
                i += 1;
                continue;
            }
            if !sq && b == b'"' {
                dq = !dq;
                i += 1;
                continue;
            }
            if !sq && !dq && b.is_ascii_whitespace() {
                break;
            }
            i += 1;
        }
        spans.push((start, i));
    }

    let tok = |idx: usize| -> &str { &trimmed[spans[idx].0..spans[idx].1] };
    let mut idx = 0usize;
    if idx < spans.len() && tok(idx) == "sudo" {
        idx += 1;
        while idx < spans.len() && tok(idx).starts_with('-') {
            let t = tok(idx);
            idx += 1;
            if matches!(t, "-u" | "-g" | "-C" | "-h" | "-p") && idx < spans.len() {
                idx += 1;
            }
        }
    }
    if idx + 1 >= spans.len() {
        return None;
    }

    let bin = tok(idx).rsplit('/').next().unwrap_or(tok(idx));
    let (exec_idx, is_compose) = if matches!(bin, "docker" | "podman" | "nerdctl") {
        if tok(idx + 1) == "exec" {
            (idx + 1, false)
        } else if tok(idx + 1) == "compose" && idx + 2 < spans.len() && tok(idx + 2) == "exec" {
            (idx + 2, true)
        } else {
            return None;
        }
    } else if bin == "docker-compose" && tok(idx + 1) == "exec" {
        (idx + 1, true)
    } else {
        return None;
    };

    // Inspect flags after `exec` up to the container/service positional argument
    let mut has_i = false;
    let mut has_t = false;
    let mut no_tty = false;
    let mut k = exec_idx + 1;
    while k < spans.len() {
        let t = tok(k);
        if !t.starts_with('-') {
            break;
        }
        if t == "-T" || t == "--no-TTY" || t == "--no-tty" {
            no_tty = true;
        } else if t == "-i" || t == "--interactive" {
            has_i = true;
        } else if t == "-t" || t == "--tty" {
            has_t = true;
        } else if t.starts_with('-') && !t.starts_with("--") {
            if t.contains('i') {
                has_i = true;
            }
            if t.contains('t') {
                has_t = true;
            }
        }
        if matches!(
            t,
            "-e" | "--env" | "--env-file" | "-u" | "--user" | "-w" | "--workdir" | "--index"
        ) {
            k += 2;
        } else {
            k += 1;
        }
    }

    let interactive = if is_compose { !no_tty } else { has_i && has_t };
    if !interactive || k >= spans.len() {
        return None;
    }

    let insert_pos = spans[exec_idx].1;
    let mut out = String::with_capacity(trimmed.len() + 18);
    out.push_str(&trimmed[..insert_pos]);
    out.push_str(" -e LANG=C.UTF-8");
    out.push_str(&trimmed[insert_pos..]);
    Some(out)
}

/// Renders the live `VtGrid` viewport 1-to-1 after a Windows ConPTY column-width resize repaint
/// (`ResizePseudoConsole`), clearing stale right-half cells (`CSI 2J CSI H`), filtering out any
/// `__AITM_` / wrapped-tail protocol rows (`Dg2XzY0|bash__`) without leaving artificial blank
/// holes over visible history, and parking the cursor at the exact `(cursor_row + 1, cursor_col + 1)` cell.
#[allow(dead_code)]
fn build_resized_viewport_seed(
    vt: &VtGrid,
    nonces: &[String],
    saw_app_cursor_keys: bool,
    saw_bracketed_paste: bool,
) -> String {
    use std::fmt::Write as _;

    let mut seed = String::new();
    if saw_app_cursor_keys {
        seed.push_str("\x1b[?1h");
    }
    if saw_bracketed_paste {
        seed.push_str("\x1b[?2004h");
    }
    seed.push_str("\x1b[2J\x1b[H");

    for (r, row) in vt.screen.iter().enumerate() {
        let plain = row_to_string(row, false, true);
        if plain.is_empty() {
            continue;
        }
        if nonces.iter().any(|n| plain.contains(n.as_str()))
            || is_aitm_protocol_or_bootstrap_line(&plain)
        {
            continue;
        }
        let colored = row_to_string(row, true, true);
        if !colored.is_empty() {
            let _ = write!(seed, "\x1b[{};1H{}", r + 1, colored);
        }
    }

    let cur_r = vt.cursor_row.min(vt.rows.saturating_sub(1)) + 1;
    let cur_c = vt.cursor_col.min(vt.cols.saturating_sub(1)) + 1;
    let _ = write!(seed, "\x1b[0m\x1b[{};{}H", cur_r, cur_c);
    seed
}

/// Builds a seamless linear `xterm.js` seed for same-PTY `NativeCanvas` promotion of line-oriented
/// REPLs (`mysql`, `sqlplus`, `psql`, `python`, `telnet`) starting at `start_abs_row`.
/// Emits continuous lines right after `initialHistory` (zero blank gap, preserving exact trailing
/// spaces on the active prompt row and stripping `__AITM_` / wrapped protocol tails) and restores
/// `?1h` / `?2004h` input modes.
fn build_native_canvas_seed_from(rt: &SessionRuntime, start_abs_row: usize) -> String {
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

fn build_native_canvas_seed(rt: &SessionRuntime) -> String {
    build_native_canvas_seed_from(rt, rt.active_cmd.output_start_abs_row)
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
    /// True when SSH login paused in `NativeCanvas` on an interactive `.profile`/ERP/bastion menu
    /// before injecting the root POSIX hook; once the user clicks "Enable Smart Blocks", the
    /// incoming `READY` frame replaces `shell_stack[0]` cleanly at depth 0.
    root_hook_pending: bool,
    /// When true on a `root_hook_pending` login-menu SSH session, automatically inject the POSIX hook
    /// once the user submits a menu choice and a genuine post-menu shell prompt settles cleanly.
    auto_hook_after_menu: bool,
    /// Set once the user submits a line (`\r`/`\n`) to an interactive login menu while `root_hook_pending`.
    login_menu_submitted: bool,
    /// Monotonic generation bumped on output or user stdin while `root_hook_pending` to debounce auto-hook.
    auto_hook_gen: u64,
    /// Concurrency guard preventing duplicate/interleaved manual + auto bootstrap chunk streams.
    hook_inject_in_progress: bool,
    /// Pre-hook live prompt captured from the cursor row on `root_hook_pending` login-menu SSH sessions
    /// (e.g. `<toptst:/u1/toptst>`) as a fallback if `$PS1` in the remote shell is empty.
    pre_hook_prompt_hint: String,
    /// Exact Windows ConPTY viewport cursor tracker (updated even across dropped resize repaints)
    /// used to relativize absolute `CUP`/`VPA` moves in line-oriented Smart REPL `NativeCanvas` views.
    conpty_cursor: ConptyCursor,
    /// First `VtGrid` absolute row eligible for unsolicited background output capture while `Idle`.
    idle_async_start_abs_row: usize,
    /// End row (`end_abs_row + 1`) of the currently emitted idle async burst.
    idle_async_committed_end_row: usize,
    /// Active burst block ID for grouping multi-chunk background output (e.g. GUI timeout errors).
    idle_async_burst_id: Option<String>,
    /// Last emitted output string for the active idle async burst (deduplication).
    idle_async_last_emitted: String,
    /// Timestamp of the last chunk emitted in the active idle async burst.
    idle_async_last_at: Instant,
    /// Monotonic counter for generating unique idle async block IDs.
    idle_async_seq: u64,
    cwd: String,
    hostname: String,
    user: String,
    os_name: String,
    os_kernel: String,
    prompt: String,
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
    /// or manual raw shell during which Windows ConPTY's multi-chunk stale full-viewport buffer repaint
    /// (`CSI 1;1H` / `CSI H` / `CSI ?25l` + continuation chunks) is discarded so prior commands,
    /// base64 bootstrap lines, or `history -s` wrappers never leak into `xterm.js` or overwrite reflowed text.
    drop_repl_resize_until: Option<Instant>,
    /// True once Chunk 1 of a Windows ConPTY resize repaint (`is_conpty_repl_resize_repaint`) has started
    /// inside `drop_repl_resize_until`, ensuring continuation chunks (Chunk 2..N without `CSI 1;1H`) are
    /// dropped atomically as part of the same repaint burst until deadline or user stdin.
    in_conpty_repaint_burst: bool,
    /// Deferred `(cols, rows)` resize queued while an active line-oriented REPL (`promoted_repl`) is
    /// running on the primary buffer so toggling UI drawers / split panes never triggers Windows ConPTY
    /// full-viewport primary-buffer repaints or `SIGWINCH` `rl_redisplay()` cursor desyncs. Flushed
    /// automatically when leaving the REPL or entering Alternate Screen (`CSI ?1049h`).
    pending_pty_resize: Option<(u16, u16)>,
    /// Set to true when a primary-buffer NativeCanvas TUI exits on Windows PowerShell ConPTY so the
    /// next block command clears ConPTY's internal screen buffer before `__ait_c`, preventing TUI repaint residue.
    needs_ps_pre_clear: bool,
    /// Set when a Windows ConPTY child enabled Win32/VT input mode or was interrupted in raw mode,
    /// so console input mode (`ENABLE_PROCESSED_INPUT`, clearing `ENABLE_VIRTUAL_TERMINAL_INPUT`)
    /// is restored cleanly before the next command runs.
    needs_win_console_reset: bool,
    /// Paired with `needs_win_console_reset`: also flush stray unread `^C` / `^[[67;..._` records.
    needs_win_input_flush: bool,
    /// Active Smart REPL session layered on the running launcher command
    repl: Option<ReplSession>,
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

/// Matches a soft-wrapped tail fragment of an `__AITM_<nonce>_READY_...|<shell>__` or
/// `__AITM_<nonce>_D_...|<seq>__` frame when a terminal wraps the Base64 marker across two
/// physical rows (e.g. `Dg2XzY0|bash__`).
fn is_wrapped_aitm_protocol_tail(plain: &str) -> bool {
    let t = plain.trim();
    if t.len() < 6 || !t.ends_with("__") {
        return false;
    }
    let body = &t[..t.len() - 2];
    let Some((prefix, last_seg)) = body.rsplit_once('|') else {
        return false;
    };
    if prefix.is_empty()
        || !prefix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'|' | b'-'))
    {
        return false;
    }
    matches!(last_seg, "bash" | "zsh" | "sh" | "pwsh" | "powershell")
        || (!last_seg.is_empty()
            && last_seg.len() <= 6
            && last_seg.bytes().all(|b| b.is_ascii_digit()))
}

/// Extracts cleaned output lines from logical lines slice, stripping protocol marker lines
/// across all active/nested shell nonces and trimming leading/trailing empty lines.
/// Detects AITerminal protocol markers (`__AITM_<hex>_(READY|C|D)_...`) from both active and
/// previously exited nested shells, as well as internal multiline/bootstrap loader echoes.
fn is_aitm_protocol_or_bootstrap_line(plain: &str) -> bool {
    if is_wrapped_aitm_protocol_tail(plain) {
        return true;
    }
    if let Some(pos) = plain.find("__AITM_") {
        let rest = &plain[pos + 7..];
        if let Some(sep) = rest.find('_') {
            if (4..=16).contains(&sep)
                && rest[..sep].bytes().all(|b| b.is_ascii_hexdigit())
            {
                let after = &rest[sep + 1..];
                if after.starts_with("READY_")
                    || after.starts_with("C_")
                    || after.starts_with("D_")
                    || after.starts_with("RAWON__")
                {
                    return true;
                }
            }
        }
    }
    plain.contains("__ait_mf=\"/tmp/.ait_ml_")
        || plain.contains("$__ait_mf")
        || plain.contains("__ait_mrc=")
        || plain.contains("/tmp/.ait_r_")
        || plain.contains("/tmp/.ait_z_")
        || plain.contains("(base64 -d||base64 -D)")
        || (plain.contains("stty cols ")
            && (plain.contains("base64 -d") || plain.contains("unset _ab") || plain.contains("unset _ahb")))
        || (plain.contains("history -s ") && plain.contains("base64 -d"))
        || (plain.contains("history -s '") && plain.contains("2>/dev/null;"))
        || (plain.contains("print -s '") && plain.contains("2>/dev/null;"))
        || (plain.contains(" -e LANG=C.UTF-8 ")
            && (plain.contains("docker exec ")
                || plain.contains("podman exec ")
                || plain.contains("nerdctl exec ")))
        || plain.contains("| (base64 -d 2>/dev/null || base64 -D 2>/dev/null))")
        || plain.contains("__AITM_%s_RAWON__")
        || plain.contains(" _ab='")
        || plain.contains(" _ab=\"$_ab\"'")
        || plain.trim_start().starts_with("_ab='")
        || plain.trim_start().starts_with("_ab=\"$_ab\"'")
        || plain.contains(" _ahb='")
        || plain.contains("unset _ahb;")
        || plain.contains(" _ahb=\"$_ahb\"'")
        || plain.trim_start().starts_with("_ahb='")
        || plain.trim_start().starts_with("_ahb=\"$_ahb\"'")
        || plain.contains("__ait_raw_on")
        || plain.contains("__ait_raw_off")
        || plain.contains("_ar=1;PROMPT=")
        || plain.contains("_ar=0;PROMPT=")
        || plain.contains("PROMPT_COMMAND=__ait_emit_d")
        || (plain.contains("PS1=") && plain.contains("__ait_emit_d"))
        || (plain.contains("PS1=") && plain.contains("_RAWON__"))
}

fn build_clean_output(lines: &[LogicalLine], nonces: &[String], trim_trailing_blanks: bool) -> (String, String) {
    let marker_prefixes: Vec<String> = nonces.iter().map(|n| format!("__AITM_{}_", n)).collect();
    let mut colored_lines: Vec<String> = Vec::with_capacity(lines.len());
    let mut last_non_empty_plain = String::new();
    let mut pending_ps_indent_shift: usize = 0;

    for l in lines {
        if marker_prefixes.iter().any(|p| l.plain.contains(p))
            || is_aitm_protocol_or_bootstrap_line(&l.plain)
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

/// Truncates a raw ANSI terminal stream (`alt_screen_buf` / `cmd_raw_since_start`) without cutting
/// mid-escape-sequence or mid-CR-progress-bar when there are no `\n` newlines in the buffer.
fn truncate_tail_ansi_safe(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut start = s.len() - max_bytes;
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    let tail = &s[start..];
    // Snap forward to the earliest clean frame boundary (`\n`, `\r`, or `\x1b`)
    if let Some(pos) = tail.find(|c| matches!(c, '\n' | '\r' | '\x1b')) {
        if tail.as_bytes()[pos] == b'\x1b' {
            start += pos;
        } else {
            start += pos + 1;
        }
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
            (
                String::new(),
                clean_act,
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
                rt.last_resize_at = Instant::now();
                if rt.in_native_canvas && rt.active_cmd.promoted_fullscreen_tui {
                    // Arm ConPTY stale-buffer repaint guard BEFORE `ResizePseudoConsole` fires
                    // strictly for full-screen clear TUIs (e.g. `top`) that emit `CSI 2J` on SIGWINCH.
                    rt.drop_native_until_redraw = Some(Instant::now() + Duration::from_millis(450));
                }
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
#[allow(dead_code)]
fn split_sql_repl_statements(input: &str) -> Vec<String> {
    split_sql_repl_statements_ex(input, "")
}

/// Returns the byte length of a PostgreSQL dollar-quote opener/closer (`$$` or `$tag$`) starting at
/// `i`, or `None` when the `$` at `i` is not a dollar-quote delimiter (e.g. Oracle `v$session`).
fn dollar_quote_tag_len(bytes: &[u8], i: usize) -> Option<usize> {
    if bytes.get(i) != Some(&b'$') {
        return None;
    }
    if i > 0 {
        let prev = bytes[i - 1];
        if prev.is_ascii_alphanumeric() || prev == b'_' || prev == b'$' {
            return None;
        }
    }
    let mut j = i + 1;
    while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
        if j == i + 1 && bytes[j].is_ascii_digit() {
            return None;
        }
        j += 1;
    }
    if j < bytes.len() && bytes[j] == b'$' {
        Some(j - i + 1)
    } else {
        None
    }
}

/// Dialect-aware SQL statement splitter. `dialect`: `"oracle"` enables PL/SQL `/` terminators,
/// `"postgres"` disables them (PostgreSQL `CREATE FUNCTION ... $$ ... $$;` ends with `;`),
/// `"sqlserver"` splits on standalone `GO` batch separators only, `""` = auto (legacy behavior
/// plus PostgreSQL dollar-quote awareness).
fn split_sql_repl_statements_ex(input: &str, dialect: &str) -> Vec<String> {
    let normalized = input.replace("\r\n", "\n").replace('\r', "\n");
    if dialect == "sqlserver" {
        // sqlcmd executes nothing until `GO`: keep each batch (including its `GO` line) as one unit
        let mut out: Vec<String> = Vec::new();
        let mut buf: Vec<&str> = Vec::new();
        for line in normalized.lines() {
            if buf.is_empty() && line.trim().is_empty() {
                continue;
            }
            buf.push(line);
            if line.trim().eq_ignore_ascii_case("go") {
                out.push(buf.join("\n").trim().to_string());
                buf.clear();
            }
        }
        if !buf.is_empty() {
            let tail = buf.join("\n").trim().to_string();
            if !tail.is_empty() {
                out.push(tail);
            }
        }
        return out;
    }
    let allow_plsql_slash = dialect != "postgres";
    let allow_dollar_quotes = dialect != "oracle" && dialect != "mysql";
    let mut out: Vec<String> = Vec::new();
    let mut buf: Vec<String> = Vec::new();
    let mut in_single_quote = false;
    let mut in_double_quote = false;
    let mut in_block_comment = false;
    let mut in_plsql_block = false;
    let mut delimiter = ";".to_string();
    // Active PostgreSQL dollar-quote tag (`$$` or `$fn$`) spanning lines
    let mut dollar_tag: Option<String> = None;

    let flush_buf = |buf: &mut Vec<String>, out: &mut Vec<String>| {
        let joined = buf.join("\n").trim().to_string();
        if !joined.is_empty() {
            out.push(joined);
        }
        buf.clear();
    };

    for raw_line in normalized.lines() {
        let trimmed = raw_line.trim();
        let outside_state =
            !in_single_quote && !in_double_quote && !in_block_comment && dollar_tag.is_none();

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
            if allow_plsql_slash && starts_plsql_block(trimmed) {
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
            if let Some(ref tag) = dollar_tag {
                let tb = tag.as_bytes();
                if i + tb.len() <= bytes.len() && &bytes[i..i + tb.len()] == tb {
                    i += tb.len();
                    dollar_tag = None;
                } else {
                    i += 1;
                }
                continue;
            }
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
            if allow_dollar_quotes && bytes[i] == b'$' {
                if let Some(tag_len) = dollar_quote_tag_len(bytes, i) {
                    dollar_tag = Some(raw_line[i..i + tag_len].to_string());
                    i += tag_len;
                    continue;
                }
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
    split_repl_statements_for(input, prompt_hint, "")
}

/// Infers the SQL splitting dialect from the live prompt when no explicit dialect is known.
fn sql_split_dialect_from_prompt(prompt_hint: &str) -> &'static str {
    let p = prompt_hint.trim();
    let low = p.to_ascii_lowercase();
    if p.ends_with("SQL>") || low.starts_with("rman>") {
        "oracle"
    } else if low.ends_with("=#") || low.ends_with("=>") || low.contains("postgres") {
        "postgres"
    } else if low.contains("mysql") || low.contains("mariadb") || low.contains("obclient") {
        "mysql"
    } else if p.strip_suffix('>').map_or(false, |n| !n.is_empty() && n.trim().chars().all(|c| c.is_ascii_digit())) {
        "sqlserver"
    } else {
        ""
    }
}

/// Dialect-aware variant of [`split_repl_statements`]; `dialect` comes from the Smart REPL session
/// (`mysql`, `postgres`, `oracle`, `sqlserver`, `sqlite`, `python`, ...) and overrides prompt sniffing.
fn split_repl_statements_for(input: &str, prompt_hint: &str, dialect: &str) -> Vec<String> {
    let normalized = input.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if dialect == "python" {
        return split_python_repl_statements(&normalized);
    }
    let explicit_sql = matches!(
        dialect,
        "mysql" | "postgres" | "oracle" | "sqlserver" | "sqlite" | "clickhouse" | "duckdb"
    );
    if explicit_sql {
        return split_sql_repl_statements_ex(&normalized, dialect);
    }
    if matches!(dialect, "redis" | "mongo" | "node") {
        let lines: Vec<String> = normalized
            .lines()
            .map(|l| l.trim_end().to_string())
            .filter(|l| !l.trim().is_empty())
            .collect();
        return if lines.is_empty() { vec![trimmed.to_string()] } else { lines };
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
        return split_sql_repl_statements_ex(&normalized, sql_split_dialect_from_prompt(prompt_hint));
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
// ---------------------------------------------------------------------------

/// Outcome of waiting for a submitted REPL statement to settle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReplSettle {
    /// The REPL returned to a primary prompt
    Complete,
    /// The REPL is waiting at a continuation prompt (`->`, `...`) for the rest of the statement
    Continuation,
    /// The REPL (outer launcher command) exited or the session closed
    Exited,
}

/// Removes the REPL's echo of the submitted statement (`mysql> SELECT 1;`, `    -> FROM t;`) from the
/// head of the statement output, comparing plain text so syntax-highlighted echoes still match.
fn strip_statement_echo(lines: Vec<LogicalLine>, prompt: &str, statement: &str, primary: &str) -> Vec<LogicalLine> {
    let stmt_lines: Vec<&str> = statement
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect();
    let prompt_trim = prompt.trim();
    let mut skip = 0usize;
    let mut s_idx = 0usize;
    while skip < lines.len() && s_idx < stmt_lines.len() {
        let plain = lines[skip].plain.trim_end();
        let s = stmt_lines[s_idx];
        if !plain.ends_with(s) {
            break;
        }
        let raw_prefix = &plain[..plain.len() - s.len()];
        let prefix = raw_prefix.trim();
        let prefix_ok = prefix.is_empty()
            || prefix == prompt_trim
            || (prefix.len() <= 48
                && (is_repl_continuation_prompt(raw_prefix, primary)
                    || is_repl_continuation_prompt(prefix, primary)
                    || classify_idle_cursor_line(prefix, "") == IdleCursorKind::ReplPrompt
                    || looks_like_loose_repl_prompt(prefix)));
        if !prefix_ok {
            break;
        }
        skip += 1;
        s_idx += 1;
    }
    let mut rest: Vec<LogicalLine> = lines.into_iter().skip(skip).collect();
    // A bare primary prompt echo (empty statement) or bare continuation prompt residue (`...`, `->`)
    // left after closing an indented Python/SQL block carries no user-facing output.
    while let Some(first) = rest.first() {
        let t = first.plain.trim();
        let is_bare_primary = !prompt_trim.is_empty() && t == prompt_trim;
        let is_bare_cont = !t.is_empty()
            && t.len() <= 8
            && is_repl_continuation_prompt(&first.plain, primary);
        if is_bare_primary || is_bare_cont {
            rest.remove(0);
        } else {
            break;
        }
    }
    rest
}

/// Rebuilds the pages a user actually viewed inside an Alt-Screen pager (`less` spawned by `psql`)
/// from the raw chunks: renders each chunk through an ephemeral grid, snapshots the screen whenever the
/// cursor rests on the pager status row, and stitches consecutive pages by their overlapping lines.
/// The result is explicitly partial: rows the user never paged to were never transmitted.
fn merge_pager_snapshots(chunks: &[String], cols: usize, rows: usize) -> String {
    let mut vt = VtGrid::new(cols, rows);
    vt.ignore_alt_mode = true;
    let mut acc: Vec<String> = Vec::new();
    for chunk in chunks {
        vt.feed(chunk);
        if vt.cursor_row + 1 < vt.rows {
            continue;
        }
        let mut snap = vt.screen_lines_plain();
        // Drop the pager status / prompt row (`:`, `(END)`, `lines 1-23`)
        snap.pop();
        while snap.last().map_or(false, |l| l.trim().is_empty() || l.trim() == "~") {
            snap.pop();
        }
        if snap.is_empty() {
            continue;
        }
        if acc.is_empty() {
            acc = snap;
            continue;
        }
        // Largest k such that the tail of `acc` equals the head of `snap`
        let max_k = snap.len().min(acc.len()).min(400);
        let mut overlap = 0usize;
        for k in (1..=max_k).rev() {
            if acc[acc.len() - k..] == snap[..k] {
                overlap = k;
                break;
            }
        }
        if overlap == snap.len() {
            continue;
        }
        acc.extend(snap.into_iter().skip(overlap));
        if acc.len() > 20_000 {
            break;
        }
    }
    acc.join("\n")
}

impl UnifiedPtyManager {
    /// Types the eval-only POSIX bootstrap (no temp files, works on read-only root filesystems) into a
    /// verified interactive shell and arms the nested-frame READY handshake.
    /// Sends the bootstrap in <=540-byte chunks so shells with small line buffers (e.g. BusyBox `ash`)
    /// never truncate the command mid-quote.
    fn inject_runtime_hook(sess: &Arc<UnifiedPtySession>, existing_nonce: Option<String>) {
        let (nonce, cols, rows) = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !rt.alive || rt.active_cmd.phase != ActiveCmdPhase::Running {
                return;
            }
            let nonce = existing_nonce
                .unwrap_or_else(|| format!("{:x}", uuid::Uuid::new_v4().as_u128() & 0xFFFF_FFFF));
            rt.pending_nest_nonce = Some(nonce.clone());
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
    fn spawn_inspect_then_hook(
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
                Some(true) => Self::inject_runtime_hook(&sess, None),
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
    fn enter_repl_session(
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
            rt.drop_repl_resize_until = None;
            rt.in_conpty_repaint_burst = false;
            rt.alt_screen_buf = seed_str.clone();
            rt.alt_screen_seq = if seed_str.is_empty() { 0 } else { 1 };
            Some(UnifiedAltScreenEvent {
                session_id: session_id.to_string(),
                active: true,
                mode: "native".to_string(),
                allow_hook_inject: false,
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
    fn repl_event_snapshot(rt: &SessionRuntime, session_id: &str, archived: Option<String>) -> Option<UnifiedReplEvent> {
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
                let repl = rt.repl.as_ref().unwrap();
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
                let repl = rt.repl.as_ref().unwrap();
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
            None,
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
        // errors, switch prompts, or interactive `.profile`/ERP/bastion login menus).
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

                if !injected && cur_len > 0 {
                    if looks_like_network_switch_banner(&rt.pre_ready_plain) {
                        rt.detected_switch = true;
                        break;
                    }
                    if let Some(auth_err) = looks_like_ssh_auth_error(&rt.pre_ready_plain) {
                        rt.boot_error = Some(auth_err);
                        break;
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
                            let state_ev = rt.state_snapshot(&session_id);
                            drop(rt);
                            let _ = app.emit(
                                "unified-pty-alt-screen",
                                UnifiedAltScreenEvent {
                                    session_id: session_id.clone(),
                                    active: true,
                                    mode: "native".to_string(),
                                    allow_hook_inject: true,
                                    initial_data: if seed.is_empty() { None } else { Some(seed) },
                                },
                            );
                            let _ = app.emit("unified-pty-state", state_ev);
                            return Ok(info);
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
                in_conpty_repaint_burst: false,
                pending_pty_resize: None,
                needs_ps_pre_clear: false,
                needs_win_console_reset: false,
                needs_win_input_flush: false,
                repl: None,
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
                                        rt.alt_screen_buf.clear();
                                        rt.alt_screen_seq = 0;
                                        emit_alt_transitions.push((false, "alt_screen", false, None));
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
                                    } else if rt.active_cmd.promoted_primary_tui {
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
                                    if let Some(out_chunk) = payload_to_send {
                                        #[cfg(windows)]
                                        let out_chunk = if (rt.repl.is_some()
                                            || rt.active_cmd.promoted_repl)
                                            && !was_alt
                                            && !rt.vt.in_alt_screen
                                            && !rt.active_cmd.promoted_primary_tui
                                        {
                                            pre_conpty_cursor.relativize(
                                                &out_chunk,
                                                rt.vt.cols,
                                                rt.vt.rows,
                                            )
                                        } else {
                                            out_chunk
                                        };
                                        if !out_chunk.is_empty() {
                                            rt.alt_screen_buf.push_str(&out_chunk);
                                            if rt.alt_screen_buf.len() > 65536 {
                                                rt.alt_screen_buf = truncate_tail_ansi_safe(
                                                    &rt.alt_screen_buf,
                                                    48000,
                                                );
                                            }
                                            rt.alt_screen_seq += 1;
                                            forward_alt_chunk = Some(UnifiedAltDataChunk {
                                                data: out_chunk,
                                                seq: rt.alt_screen_seq,
                                            });
                                        }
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
                                            rt.drop_native_until_redraw = None;
                                            rt.drop_repl_resize_until = None;
                                            rt.in_conpty_repaint_burst = false;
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
                                                let extract_from = if rt.active_cmd.promoted_fullscreen_tui
                                                    && was_native_before_d
                                                {
                                                    // Full-screen primary-buffer TUIs (e.g. `top`, `watch`) paint the
                                                    // entire viewport until exit and carry their last frame inside the
                                                    // collapsed TUI summary card; suppress every frame row up to `D`.
                                                    l.start_abs_row
                                                } else if rt.active_cmd.promoted_primary_tui {
                                                    // Inline/hybrid primary-buffer TUIs (e.g. `claude`, `codex`) may
                                                    // print post-exit summary lines below the suppressed frame; clamp
                                                    // to `l.start_abs_row` so equality never falls back and leaks rows.
                                                    base_extract_from
                                                        .max(rt.active_cmd.tui_suppress_until_abs_row)
                                                        .min(l.start_abs_row)
                                                } else {
                                                    base_extract_from
                                                };
                                                let all_cmd_lines = rt.vt.extract_logical_lines_since(extract_from);
                                                // Smart REPL launcher: the statements already live in their own blocks, so
                                                // the launcher block keeps only the banner plus the exit tail (`Bye`).
                                                let repl_ranges = rt
                                                    .repl
                                                    .as_ref()
                                                    .map(|r| (r.banner_end_abs_row, r.last_stmt_end_abs_row));
                                                let cmd_slice: Vec<LogicalLine> = all_cmd_lines
                                                    .into_iter()
                                                    .filter(|row| row.end_abs_row < l.start_abs_row)
                                                    .filter(|row| match repl_ranges {
                                                        Some((banner_end, last_end)) => {
                                                            row.end_abs_row < banner_end
                                                                || (last_end != usize::MAX && row.start_abs_row > last_end)
                                                        }
                                                        None => true,
                                                    })
                                                    .collect();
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
                                            rt.active_cmd.used_interactive_canvas = true;
                                            rt.active_cmd.promoted_primary_tui = true;
                                            let is_fullscreen_tui = sigs.hidden_cursor_clear_screen
                                                || sigs.hidden_cursor_home_draw
                                                || slice_from_fullscreen_redraw(&rt.cmd_raw_since_start).is_some();
                                            rt.active_cmd.promoted_fullscreen_tui = is_fullscreen_tui;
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
                        if let Some(async_ev) = async_output_event {
                            let _ = app_reader.emit("unified-pty-async-output", async_ev);
                        }
                        if let Some(st) = state_event {
                            let _ = app_reader.emit("unified-pty-state", st);
                        }
                        if let Some(ev) = repl_exit_event {
                            let _ = app_reader.emit("unified-pty-repl", ev);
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
            let pending_nest_nonce_is_some = pending_nest_nonce.is_some();
            rt.pending_nest_nonce = pending_nest_nonce;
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
            let _ = app.emit("unified-pty-state", st);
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
                && rt.repl.is_none()
                && last_flush.elapsed() >= Duration::from_millis(80)
            {
                let nonces = rt.all_nonces();
                let live_lines = rt
                    .vt
                    .extract_logical_lines_since(rt.active_cmd.output_start_abs_row);
                let (live_out, active_line) = build_clean_output(&live_lines, &nonces, false);
                let idle_ms = rt.active_cmd.last_output_at.elapsed().as_millis();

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
                        // Emit `unified-pty-repl` BEFORE `unified-pty-alt-screen` so the launcher block
                        // holds the banner (`replHeader`) before `UnifiedAltScreenCanvas` snapshots history.
                        let _ = app.emit("unified-pty-repl", repl_ev);
                        if let Some(ev) = alt_ev {
                            let _ = app.emit("unified-pty-alt-screen", ev);
                        }
                        let _ = app.emit("unified-pty-state", st);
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
        let (initial_data, state_ev, repl_ev, allow_hook_inject) = {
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
            (seed, rt.state_snapshot(session_id), repl_ev, allow_hook)
        };
        sess.apply_pending_pty_resize();
        let _ = app.emit(
            "unified-pty-alt-screen",
            UnifiedAltScreenEvent {
                session_id: session_id.to_string(),
                active: true,
                mode: "native".to_string(),
                allow_hook_inject,
                initial_data,
            },
        );
        if let Some(ev) = repl_ev {
            let _ = app.emit("unified-pty-repl", ev);
        }
        let _ = app.emit("unified-pty-state", state_ev);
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
        let (state_ev, stream_ev, repl_ev) = {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            if !rt.in_native_canvas && !rt.vt.in_alt_screen {
                return Ok(());
            }
            rt.pending_native_canvas = None;
            rt.drop_repl_resize_until = None;
            rt.in_conpty_repaint_burst = false;
            rt.in_native_canvas = false;
            rt.vt.in_alt_screen = false;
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
                (rt.state_snapshot(session_id), None, ev)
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
                (rt.state_snapshot(session_id), stream, None)
            }
        };
        sess.apply_pending_pty_resize();
        if let Some(upd) = stream_ev {
            let _ = app.emit("unified-pty-stream", upd);
        }
        if let Some(ev) = repl_ev {
            let _ = app.emit("unified-pty-repl", ev);
        }
        let _ = app.emit("unified-pty-state", state_ev);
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

    // First drop entire internal protocol / bootstrap / raw-toggle / `history -s` lines cleanly
    // BEFORE cutting inline `__AITM_` spans (so `PS1=...;printf '\n__AITM_%s_RAWON__\n'` is deleted
    // whole-line instead of leaving half-eaten `PS1=...;printf '\n\n'`).
    let mut line_filtered = String::with_capacity(body.len());
    for seg in body.split_inclusive('\n') {
        let plain_seg = strip_ansi_simple(seg);
        if !plain_seg.trim_start().starts_with("__AITM_")
            && is_aitm_protocol_or_bootstrap_line(&plain_seg)
        {
            continue;
        }
        line_filtered.push_str(seg);
    }

    if !line_filtered.contains("__AITM_") {
        line_filtered
    } else {
        // Strip any remaining inline/trailing `__AITM_<nonce>_...__` marker spans cleanly
        let mut buf = String::with_capacity(line_filtered.len());
        let mut rest = line_filtered.as_str();
        while let Some(m_idx) = rest.find("__AITM_") {
            let before = rest[..m_idx].trim_end_matches(['\r', '\n']);
            buf.push_str(before);
            let after_prefix = &rest[m_idx + 7..];
            if let Some(end_rel) = after_prefix.find("__") {
                rest = after_prefix[end_rel + 2..].trim_start_matches(['\r', '\n']);
            } else {
                rest = "";
                break;
            }
        }
        buf.push_str(rest);
        buf
    }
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
                prompt: String::new(),
            })
        );
        let prompt_b64 = base64::engine::general_purpose::STANDARD.encode("<toptst:/u1/toptst> ".as_bytes());
        assert_eq!(
            parse_protocol_frame(
                &format!("__AITM_a1b2c3d4_D_0|{}|{}|{}|42|{}__", cwd_b64, host_b64, user_b64, prompt_b64),
                nonce
            ),
            Some(ProtocolFrame::CommandEnd {
                exit_code: 0,
                cwd: "E:\\项目\\测试目录".into(),
                hostname: "DEV-PC".into(),
                user: "alice".into(),
                seq: Some(42),
                prompt: "<toptst:/u1/toptst>".into(),
            })
        );
        assert_eq!(
            parse_protocol_frame(
                &format!(
                    "__AITM_a1b2c3d4_READY_{}|{}|{}|{}|{}|zsh|{}__",
                    cwd_b64, host_b64, user_b64, os_b64, kn_b64, prompt_b64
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
                prompt: "<toptst:/u1/toptst>".into(),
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

        // Interactive `.profile` / ERP / bastion login menus (e.g. TIPTOP `*)Exit [1]:`) MUST be
        // detected so SSH login enters NativeCanvas instead of typing bootstrap into `*)Exit`!
        assert!(looks_like_interactive_login_menu(
            "Last login: Sat Dec  5 17:00:37 2026 from 10.0.101.12\n\nPlease Select (1)正式區:topprd (2)測試區:toptst (3)標準區:topstd (4)Patch:toppth *)Exit [1]:"
        ));
        assert!(looks_like_interactive_login_menu("请选择要登录的环境 [1-3]："));
        assert!(looks_like_interactive_login_menu("Enter ORACLE_SID [orcl]: "));
        assert!(looks_like_interactive_login_menu("Verification code: "));
        // Normal POSIX prompts and plain `Last login:` banners must NOT trigger login-menu mode
        assert!(!looks_like_interactive_login_menu("Last login: Sat Dec  5 17:00:37 2026 from 10.0.101.12\n[root@ks ~]# "));
        assert!(!looks_like_interactive_login_menu("Welcome to Ubuntu 24.04 LTS\nubuntu@web01:~$ "));
        assert!(!looks_like_interactive_login_menu("Last login: Sat Dec  5 17:00:37 2026 from 10.0.101.12"));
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

    #[test]
    fn vt_grid_fidelity_sgr_il_dl_strings_charsets_and_widths() {
        // Accumulating SGR: bold + red stays bold red; `22` drops only bold
        let mut vt = VtGrid::new(40, 5);
        vt.feed("\x1b[1m\x1b[31mA\x1b[22mB\x1b[0mC");
        let colored = vt.extract_logical_lines_since(0)[0].colored.clone();
        assert!(colored.contains("\x1b[1;31mA"), "colored={:?}", colored);
        assert!(colored.contains("\x1b[31mB"), "colored={:?}", colored);

        // IL / DL inside the screen
        let mut vt = VtGrid::new(20, 5);
        vt.feed("l1\r\nl2\r\nl3");
        vt.feed("\x1b[2;1H\x1b[L");
        let rows = vt.screen_lines_plain();
        assert_eq!(rows[0], "l1");
        assert_eq!(rows[1], "");
        assert_eq!(rows[2], "l2");
        vt.feed("\x1b[1;1H\x1b[2M");
        let rows = vt.screen_lines_plain();
        assert_eq!(rows[0], "l2");

        // DCS / APC payloads and long OSC never leak into the grid, even split across chunks
        let mut vt = VtGrid::new(40, 5);
        vt.feed("a\x1bP+q544e\x1b\\b\x1b_hidden-apc");
        vt.feed("-payload\x07c");
        let long_osc = format!("\x1b]0;{}\x07d", "x".repeat(5000));
        vt.feed(&long_osc);
        assert_eq!(vt.screen_lines_plain()[0], "abcd");

        // Kitty keyboard pop `CSI <u` must not act as `CSI u` (restore cursor)
        let mut vt = VtGrid::new(40, 5);
        vt.feed("ab\x1b[s\r\nxyz\x1b[<u!");
        assert_eq!(vt.screen_lines_plain()[1], "xyz!");

        // DEC Special Graphics line drawing
        let mut vt = VtGrid::new(40, 5);
        vt.feed("\x1b(0lqqk\x1b(B ok");
        assert_eq!(vt.screen_lines_plain()[0], "\u{250c}\u{2500}\u{2500}\u{2510} ok");

        // Combining marks / VS16 are zero width; CJK is two cells
        let mut vt = VtGrid::new(40, 5);
        vt.feed("e\u{0301}|\u{4e2d}\u{6587}|\u{2764}\u{fe0f}|");
        let line = vt.screen_lines_plain()[0].clone();
        assert!(line.starts_with("e\u{0301}|\u{4e2d}\u{6587}|"), "line={:?}", line);
        assert_eq!(vt.cursor_col, 1 + 1 + 4 + 1 + 1 + 1);

        // REP repeats the last printed char; live bracketed-paste mode state toggles
        let mut vt = VtGrid::new(40, 5);
        vt.feed("-\x1b[4b");
        assert_eq!(vt.screen_lines_plain()[0], "-----");
        vt.feed("\x1b[?2004h");
        assert!(vt.mode_bracketed_paste);
        vt.feed("\x1b[?2004l");
        assert!(!vt.mode_bracketed_paste);
    }

    #[test]
    fn repl_prompt_shapes_continuation_and_strict_shell_detection() {
        for p in ["virsh # ", "[bluetooth]# ", "[Huawei]", "localhost :) ", "D "] {
            assert_eq!(classify_idle_cursor_line(p, ""), IdleCursorKind::ReplPrompt, "prompt {:?}", p);
        }
        // Shell prompts are not REPL prompts
        for p in ["root@abc:/# ", "[root@host ~]# ", "bash-5.1$ "] {
            assert_ne!(classify_idle_cursor_line(p, ""), IdleCursorKind::ReplPrompt, "shell {:?}", p);
        }
        // Continuation prompts relative to the primary prompt
        assert!(is_repl_continuation_prompt("    -> ", "mysql> "));
        assert!(is_repl_continuation_prompt("postgres-# ", "postgres=# "));
        assert!(is_repl_continuation_prompt("postgres(# ", "postgres=# "));
        assert!(is_repl_continuation_prompt("... ", ">>> "));
        assert!(is_repl_continuation_prompt("   ...: ", "In [3]: "));
        assert!(is_repl_continuation_prompt("  2  ", "SQL> "));
        assert!(is_repl_continuation_prompt("2> ", "1> "));
        assert!(!is_repl_continuation_prompt("mysql> ", "mysql> "));
        assert!(!is_repl_continuation_prompt("MariaDB [test]> ", "MariaDB [(none)]> "));
        // Strict POSIX shell prompts (runtime Hook injection precondition)
        for p in ["root@c0ffee:/# ", "[app@web01 html]$ ", "bash-5.1$ ", "/ # ", "~ $ ", "/var/www # "] {
            assert!(looks_like_strict_posix_prompt(p), "strict {:?}", p);
        }
        for p in ["mysql> ", "postgres=# ", "<Huawei>", "[Huawei]", "Router#", "Password: ", ">>> ", "virsh # "] {
            assert!(!looks_like_strict_posix_prompt(p), "not strict {:?}", p);
        }
        assert!(looks_like_primary_pager_prompt("--More--(42%)"));
        assert!(looks_like_primary_pager_prompt("(END)"));
        assert!(looks_like_primary_pager_prompt(":"));
        assert_eq!(repl_program_key("sudo -u postgres psql -d app"), "psql");
        assert_eq!(repl_program_key("docker exec -it db mysql -uroot -p"), "mysql");
        assert_eq!(repl_program_key("kubectl exec -it pg-0 -- psql -U app"), "psql");
        assert_eq!(repl_program_key("docker compose exec redis redis-cli"), "redis-cli");
    }

    #[test]
    fn launcher_rewrites_and_deferred_hook_classification() {
        let nonce = "cafebabe";
        let hooked = |cmd: &str, kind: ShellKind| match classify_and_rewrite_command(cmd, kind, nonce, 120, 36) {
            LauncherPlan::HookedNested { rewritten, .. } => Some(rewritten),
            LauncherPlan::Normal => None,
        };
        let r = hooked("docker compose exec web bash", ShellKind::Bash).expect("compose exec");
        assert!(r.starts_with("docker compose exec web sh -c \""), "{}", r);
        assert!(hooked("docker compose exec -T web bash", ShellKind::Bash).is_none());
        let r = hooked("kubectl exec -it pod-0 -c app -- bash -l", ShellKind::Bash).expect("kubectl --");
        assert!(r.starts_with("kubectl exec -it pod-0 -c app -- sh -c \""), "{}", r);
        assert!(hooked("docker exec -it db sh -c ls", ShellKind::Bash).is_none());
        assert!(hooked("oc rsh mypod", ShellKind::Bash).unwrap().starts_with("oc rsh mypod sh -c \""));
        assert!(hooked("lxc exec c1 -- bash", ShellKind::Bash).is_some());
        assert!(hooked("chroot /mnt/sysroot", ShellKind::Bash).unwrap().starts_with("chroot /mnt/sysroot sh -c \""));
        assert!(hooked("chroot /mnt/sysroot ls", ShellKind::Bash).is_none());
        assert!(hooked("nsenter -t 1 -m -u -i -n -p", ShellKind::Bash).is_some());
        // Windows PowerShell host: never rewrite to `sh`
        let r = hooked("bash", ShellKind::PowerShell).expect("ps bash");
        assert!(r.starts_with("bash -c \""), "{}", r);
        let r = hooked("wsl -d Ubuntu", ShellKind::PowerShell).expect("ps wsl");
        assert!(r.starts_with("wsl -d Ubuntu -e sh -c \""), "{}", r);
        assert!(hooked("wsl ls -la", ShellKind::PowerShell).is_none());

        assert_eq!(
            classify_deferred_hook("docker run -it --rm -e A=1 -v /a:/b ubuntu:22.04"),
            DeferredHook::Inspect { engine: "docker".into(), target: "ubuntu:22.04".into(), is_image: true }
        );
        assert_eq!(classify_deferred_hook("docker run -it nginx nginx -g 'daemon off;'"), DeferredHook::None);
        assert_eq!(classify_deferred_hook("docker run -d nginx"), DeferredHook::None);
        assert_eq!(classify_deferred_hook("docker run -it --entrypoint bash img"), DeferredHook::Deterministic);
        assert_eq!(
            classify_deferred_hook("docker attach web"),
            DeferredHook::Inspect { engine: "docker".into(), target: "web".into(), is_image: false }
        );
        assert_eq!(classify_deferred_hook("vagrant ssh"), DeferredHook::Deterministic);
        assert_eq!(classify_deferred_hook("vagrant ssh -c uptime"), DeferredHook::None);
        assert_eq!(classify_deferred_hook("telnet 10.0.0.1"), DeferredHook::Offer);

        assert!(inspect_output_is_interactive_shell("null|[\"/bin/bash\"]"));
        assert!(inspect_output_is_interactive_shell("[]|[\"sh\"]"));
        assert!(!inspect_output_is_interactive_shell("[\"/docker-entrypoint.sh\"]|[\"nginx\",\"-g\",\"daemon off;\"]"));
        assert!(inspect_output_is_interactive_shell("\"bash\"|[]"));
        assert!(!inspect_output_is_interactive_shell("\"node\"|[\"server.js\"]"));
    }

    #[test]
    fn sql_splitter_dialect_awareness_echo_strip_and_pager_merge() {
        // PostgreSQL dollar-quoted function bodies are never split at inner `;`, and CREATE FUNCTION
        // does not wait for an Oracle `/` terminator
        let pg = "CREATE FUNCTION f() RETURNS int AS $$\nBEGIN\n  RETURN 1;\nEND;\n$$ LANGUAGE plpgsql;\nSELECT f();";
        let parts = split_repl_statements(pg, "postgres=# ");
        assert_eq!(parts.len(), 2, "parts={:?}", parts);
        assert!(parts[0].ends_with("LANGUAGE plpgsql;"));
        assert_eq!(parts[1], "SELECT f();");
        let do_block = split_repl_statements("DO $tag$ BEGIN PERFORM 1; END $tag$;\nSELECT 2;", "app=> ");
        assert_eq!(do_block.len(), 2, "do_block={:?}", do_block);
        // Oracle `v$session` is not a dollar quote
        let ora = split_repl_statements("SELECT sid FROM v$session;\nSELECT 1 FROM dual;", "SQL> ");
        assert_eq!(ora.len(), 2);
        // SQL Server batches split only on GO
        let go = split_repl_statements_for("SELECT 1;\nSELECT 2;\nGO\nSELECT 3\nGO", "1> ", "sqlserver");
        assert_eq!(go, vec!["SELECT 1;\nSELECT 2;\nGO", "SELECT 3\nGO"]);

        // Echo stripping keeps only the statement output
        let mk = |rows: &[&str]| -> Vec<LogicalLine> {
            rows.iter()
                .enumerate()
                .map(|(i, r)| LogicalLine {
                    start_abs_row: i,
                    end_abs_row: i,
                    plain: r.to_string(),
                    colored: r.to_string(),
                })
                .collect()
        };
        let out = strip_statement_echo(
            mk(&["mysql> SELECT 1", "    -> FROM dual;", "+---+", "| 1 |", "+---+"]),
            "mysql> ",
            "SELECT 1\nFROM dual;",
            "mysql> ",
        );
        assert_eq!(out.iter().map(|l| l.plain.as_str()).collect::<Vec<_>>(), vec!["+---+", "| 1 |", "+---+"]);

        // Pager pages viewed in `less` are stitched by overlap and the status row is dropped
        let page1 = "\x1b[H\x1b[2Jrow1\r\nrow2\r\nrow3\r\nrow4\x1b[5;1H:";
        let page2 = "\x1b[H\x1b[2Jrow3\r\nrow4\r\nrow5\r\nrow6\x1b[5;1H(END)";
        let merged = merge_pager_snapshots(&[page1.to_string(), page2.to_string()], 20, 5);
        assert_eq!(merged, "row1\nrow2\nrow3\nrow4\nrow5\nrow6");

        // Bare continuation prompt residue (`...`) is stripped after Python def blocks
        let py_out = strip_statement_echo(
            mk(&[">>> def f(x):", "...     return x * 2", "..."]),
            ">>> ",
            "def f(x):\n    return x * 2",
            ">>> ",
        );
        assert!(py_out.is_empty(), "expected no ... residue, got {:?}", py_out);

        // Protocol & chunked bootstrap lines are stripped regardless of active nonce stack
        assert!(is_aitm_protocol_or_bootstrap_line("__AITM_b3bdb523_READY_Lw==|a|b|c|d|bash__"));
        assert!(is_aitm_protocol_or_bootstrap_line("__AITM_b3bdb523_C_1__"));
        assert!(is_aitm_protocol_or_bootstrap_line("__AITM_b3bdb523_D_0|Lw==|a|b|1__"));
        assert!(is_aitm_protocol_or_bootstrap_line(" _ab='cm0gLWYg'"));
        assert!(is_aitm_protocol_or_bootstrap_line(" _ab=\"$_ab\"'abc'"));
        assert!(!is_aitm_protocol_or_bootstrap_line("SELECT 1 FROM dual;"));

        // Chunked runtime POSIX bootstrap stays <= 560 bytes per line (safe for BusyBox editline)
        let chunks = build_posix_bootstrap_chunks("deadbeef", 120, 36);
        assert!(chunks.len() >= 2);
        for c in &chunks {
            assert!(c.len() <= 560, "chunk too long for BusyBox editline: {} bytes", c.len());
            assert!(c.starts_with(' '), "chunk must start with space for ignorespace");
        }

        // Oracle PL/SQL line-number continuation echo (`  2  `) is stripped cleanly
        let ora_out = strip_statement_echo(
            mk(&[
                "SQL> DECLARE",
                "  2    v_x NUMBER := 1;",
                "  3  BEGIN",
                "  4    NULL;",
                "  5  END;",
                "  6  /",
                "PL/SQL procedure successfully completed.",
            ]),
            "SQL> ",
            "DECLARE\n  v_x NUMBER := 1;\nBEGIN\n  NULL;\nEND;\n/",
            "SQL> ",
        );
        assert_eq!(
            ora_out.iter().map(|l| l.plain.as_str()).collect::<Vec<_>>(),
            vec!["PL/SQL procedure successfully completed."]
        );

        // ANSI-safe tail truncation never cuts mid-CSI or mid-CR progress bar
        let pb_stream = "\x1b[1;1H[==== 10% ====]\r\x1b[1;1H[======== 50% ====]\r\x1b[1;1H[=========== 100%]";
        let cut = truncate_tail_ansi_safe(pb_stream, 30);
        assert!(
            cut.starts_with('\x1b') || cut.starts_with("[==========="),
            "expected clean ANSI/CR boundary, got {:?}",
            cut
        );

        // VtGrid tracks Win32 Input Mode (`CSI ?9001h`) so Windows ConPTY self-heals on command exit
        let mut vt_9001 = VtGrid::new(80, 24);
        assert!(!vt_9001.saw_win32_input_mode);
        vt_9001.feed("\x1b[?9001hhello");
        assert!(vt_9001.saw_win32_input_mode);
    }

    #[test]
    fn win_descendant_filter_protects_root_shell_and_conhost() {
        let entries = vec![
            (100u32, 1u32, "aiterminal.exe".to_string()),
            (200, 100, "conhost.exe".to_string()),
            (300, 100, "powershell.exe".to_string()),
            (400, 300, "wsl.exe".to_string()),
            (401, 400, "conhost.exe".to_string()),
            (402, 400, "OpenConsole.exe".to_string()),
            (403, 400, "dism.exe".to_string()),
            (500, 999, "unrelated.exe".to_string()),
        ];
        let targets = collect_descendant_pids(300, 100, &entries);
        // Deepest child first (`dism.exe`), then direct child (`wsl.exe`); never root shell or conhost
        assert_eq!(targets, vec![403, 400]);

        #[cfg(all(windows, target_pointer_width = "64"))]
        assert_eq!(
            std::mem::size_of::<win_console::ProcessEntry32W>(),
            568,
            "PROCESSENTRY32W ABI layout mismatch on 64-bit Windows"
        );
    }

    #[test]
    fn primary_tui_split_chunk_and_fullscreen_exit_leak_zero_rows() {
        // Simulate `top` painting rows 0..7 in chunk 1 with hidden cursor, then finishing the last
        // 2 rows (`19 root ...` / `20 root ...`) and restoring `?25h` in chunk 2 before exiting.
        let mut vt = VtGrid::new(100, 10);
        let base_extract_from = 0usize;
        let mut suppress_until = 0usize;

        let was_hidden_1 = vt.cursor_hidden;
        let res1 = vt.feed(
            "\x1b[?25l\x1b[H\x1b[2Jtop - 13:00:00 up 1 day\r\nTasks: 100\r\nPID USER PR NI\r\n 1 root 20 0 systemd\r\n",
        );
        if was_hidden_1 || vt.cursor_hidden || res1.tui_signals.hidden_cursor_clear_screen {
            if let Some(max_nb) = vt.max_nonblank_abs_row() {
                suppress_until = suppress_until.max(max_nb + 1);
            }
        }

        // Chunk 2 arrives with cursor ALREADY hidden from chunk 1, paints bottom 2 rows, ends with ?25h
        let was_hidden_2 = vt.cursor_hidden;
        assert!(was_hidden_2, "cursor should remain hidden between chunk 1 and chunk 2");
        let res2 = vt.feed(
            "   19 root 20 0 0 0 0 S 0.0 0.0 0:00.05 rcu_exp_gp_kthr\r\n   20 root rt 0 0 0 0 S 0.0 0.0 0:00.77 migration/0\x1b[?25h",
        );
        assert!(!vt.cursor_hidden, "chunk 2 restored cursor visible");
        assert!(res2.tui_signals.min_repositioned_abs_row.is_none());
        if was_hidden_2 || vt.cursor_hidden {
            if let Some(max_nb) = vt.max_nonblank_abs_row() {
                suppress_until = suppress_until.max(max_nb + 1);
            }
        }

        // `top` jumps to bottom row, restores modes, emits newline, and shell emits `D` marker
        vt.feed("\x1b[10;1H\x1b[?1l\x1b>\r\n");
        let d_start = vt.abs_cursor_row();
        vt.feed("__AITM_cafebabe_D_0|||1__\r\n");

        // Case 1: clamped primary-TUI extraction suppresses both trailing rows even when equal to d_start
        let clamped_from = base_extract_from.max(suppress_until).min(d_start);
        let leaked: Vec<LogicalLine> = vt
            .extract_logical_lines_since(clamped_from)
            .into_iter()
            .filter(|row| row.end_abs_row < d_start)
            .filter(|row| !row.plain.trim().is_empty())
            .collect();
        assert!(
            leaked.is_empty(),
            "expected zero leaked top rows after split-chunk ?25h exit, got {:?}",
            leaked.iter().map(|r| &r.plain).collect::<Vec<_>>()
        );

        // Case 2: inline primary TUI (`claude`) printing post-exit resume hint AFTER `?25h\r\n` still keeps both lines
        let mut vt_claude = VtGrid::new(100, 12);
        let _ = vt_claude.feed("\x1b[?25l\x1b[1;1HClaude TUI frame line 1\r\nframe line 2\x1b[?25h\r\n");
        let claude_suppress = vt_claude.max_nonblank_abs_row().map_or(0, |r| r + 1);
        // Now cursor is visible; Claude prints post-exit summary line below the suppressed TUI frame
        vt_claude.feed("Resume this session with:\r\nclaude --resume abc-123\r\n");
        let claude_d_start = vt_claude.abs_cursor_row();
        vt_claude.feed("__AITM_cafebabe_D_0|||2__\r\n");
        let claude_from = 0usize.max(claude_suppress).min(claude_d_start);
        let claude_lines: Vec<String> = vt_claude
            .extract_logical_lines_since(claude_from)
            .into_iter()
            .filter(|row| row.end_abs_row < claude_d_start)
            .map(|row| row.plain)
            .filter(|s| !s.trim().is_empty())
            .collect();
        assert_eq!(
            claude_lines,
            vec!["Resume this session with:", "claude --resume abc-123"]
        );
    }

    #[test]
    fn viewport_canvas_seed_preserves_exact_row_coords_and_filters_protocol() {
        let mut vt = VtGrid::new(80, 10);
        // Row 0: visible host history (kept on column-resize repaint so there is zero blank hole)
        vt.feed("prior host command\r\n");
        // Row 1: protocol marker (must be filtered without shifting lower rows)
        vt.feed("__AITM_deadbeef_C_1__\r\n");
        // Row 2: MySQL banner
        vt.feed("Welcome to the MySQL monitor.\r\n");
        // Row 3: active prompt with trailing space (`mysql> `, cursor_col == 7)
        vt.feed("mysql> ");

        let nonces = vec!["deadbeef".to_string()];
        let seed = build_resized_viewport_seed(&vt, &nonces, true, true);

        assert!(seed.starts_with("\x1b[?1h\x1b[?2004h\x1b[2J\x1b[H"));
        assert!(seed.contains("\x1b[1;1Hprior host command"));
        assert!(!seed.contains("__AITM_deadbeef"));
        // Exact 1-based row coordinates: row 2 -> `\x1b[3;1H`, row 3 -> `\x1b[4;1H`
        assert!(seed.contains("\x1b[3;1HWelcome to the MySQL monitor."));
        assert!(seed.contains("\x1b[4;1Hmysql>"));
        // Exact final cursor position: row 4, col 8 (after trailing space in `"mysql> "`)
        assert!(seed.ends_with("\x1b[0m\x1b[4;8H"), "unexpected seed tail: {:?}", seed);

        // Wrapped READY tail (`Dg2XzY0|bash__`) is filtered out while preserving seamless history
        assert!(is_aitm_protocol_or_bootstrap_line("Dg2XzY0|bash__"));
        assert!(!is_aitm_protocol_or_bootstrap_line("mysql> SELECT 1;"));
        assert_eq!(
            strip_native_canvas_protocol_noise("Dg2XzY0|bash__\r\nmysql> ", false),
            "mysql> "
        );
        let mut vt_conpty = VtGrid::new(100, 10);
        vt_conpty.feed("Dg2XzY0|bash__\r\n");
        vt_conpty.feed("docker ps\r\n");
        vt_conpty.feed("Welcome to the MySQL monitor.\r\n");
        vt_conpty.feed("mysql> ");
        let repainted_seed = build_resized_viewport_seed(&vt_conpty, &nonces, false, false);
        assert!(!repainted_seed.contains("Dg2XzY0|bash__"));
        assert!(repainted_seed.contains("\x1b[2;1Hdocker ps"));
        assert!(repainted_seed.contains("\x1b[3;1HWelcome to the MySQL monitor."));
        assert!(repainted_seed.contains("\x1b[4;1Hmysql>"));
        assert!(repainted_seed.ends_with("\x1b[0m\x1b[4;8H"));

        // Interactive container exec commands automatically inherit `-e LANG=C.UTF-8` so `mysql`
        // (`libedit`) accepts UTF-8 Chinese input instead of silently stripping non-ASCII bytes.
        assert_eq!(
            inject_container_utf8_locale("docker exec -it bd22aa6cfe53 sh -c 'mysql -uroot -p\"$MYSQL_ROOT_PASSWORD\"'").as_deref(),
            Some("docker exec -e LANG=C.UTF-8 -it bd22aa6cfe53 sh -c 'mysql -uroot -p\"$MYSQL_ROOT_PASSWORD\"'")
        );
        assert_eq!(
            inject_container_utf8_locale("sudo docker compose exec db mysql -uroot").as_deref(),
            Some("sudo docker compose exec -e LANG=C.UTF-8 db mysql -uroot")
        );
        // Respects explicit user locale and never alters non-interactive or piped commands
        assert_eq!(inject_container_utf8_locale("docker exec -it -e LANG=zh_CN.UTF-8 db mysql"), None);
        assert_eq!(inject_container_utf8_locale("docker exec db ls -la"), None);
        assert_eq!(inject_container_utf8_locale("docker exec -it db mysql | tee out.log"), None);
    }

    #[test]
    fn csi_home_row_matches_conpty_full_repaint_and_ignores_lower_rows() {
        assert!(contains_csi_home_row("\x1b[H"));
        assert!(contains_csi_home_row("\x1b[?25l\x1b[1;1Hmysql> "));
        assert!(contains_csi_home_row("\x1b[1;5Hbanner"));
        assert!(contains_csi_home_row("\x1b[;1Hbanner"));
        assert!(contains_csi_home_row("\x1b[1Hbanner"));
        assert!(contains_csi_home_row("\x1b[1;1fbanner"));
        // Lower-row typing/editing updates must NOT trigger a full viewport clear
        assert!(!contains_csi_home_row("\x1b[25;8Ha"));
        assert!(!contains_csi_home_row("\x1b[12;7Hmysql> "));
        assert!(!contains_csi_home_row("\x1b[2;1Hsecond row"));
        assert!(!contains_csi_home_row("plain stdout text"));
    }

    #[test]
    fn post_menu_prompt_idle_async_and_resize_helpers_work() {
        // Post-menu shell prompt detection: accepts POSIX & TIPTOP `<env:/path>` prompts
        assert!(looks_like_post_menu_shell_prompt("<toptst:/u1/toptst>"));
        assert!(looks_like_post_menu_shell_prompt("<topprd:/u1/topprd> "));
        assert!(looks_like_post_menu_shell_prompt("[tiptop@T100-AP toptst]$ "));
        assert!(looks_like_post_menu_shell_prompt("ubuntu@web01:~$ "));
        assert!(looks_like_post_menu_shell_prompt("bash-5.1$ "));
        // Strictly rejects interactive login menus, network switches, password prompts, and dirty lines
        assert!(!looks_like_post_menu_shell_prompt(
            "Please Select (1)正式區:topprd (2)測試區:toptst (3)標準區:topstd (4)Patch:toppth *)Exit [1]:"
        ));
        assert!(!looks_like_post_menu_shell_prompt("<H3C>"));
        assert!(!looks_like_post_menu_shell_prompt("<Core-SW-01>"));
        assert!(!looks_like_post_menu_shell_prompt("<toptst:/u1/toptst> aaa"));
        assert!(!looks_like_post_menu_shell_prompt("Password: "));

        // Unsolicited idle background output classifier (e.g. Genero GUI timeout after `menu`)
        assert!(is_meaningful_idle_async_output(
            "FORMS statement error number -6300.\nCan not connect to GUI."
        ));
        assert!(is_meaningful_idle_async_output("[1]+  Done                    menu"));
        assert!(!is_meaningful_idle_async_output(""));
        assert!(!is_meaningful_idle_async_output("   \n\t  "));
        assert!(!is_meaningful_idle_async_output("^C\n<toptst:/u1/toptst> "));
        assert!(!is_meaningful_idle_async_output("[tiptop@T100-AP toptst]$ "));
        assert!(!is_meaningful_idle_async_output("PS E:\\AITerminal> "));
        assert!(!is_meaningful_idle_async_output("__AITM_deadbeef_D_0|||1__"));

        assert!(is_aitm_protocol_or_bootstrap_line(
            " history -s 'docker exec -it bd22aa6cfe53 sh -c mysql' 2>/dev/null; docker exec -e LANG=C.UTF-8 -it bd22aa6cfe53 sh -c mysql"
        ));
        assert!(is_aitm_protocol_or_bootstrap_line(
            " | (base64 -d 2>/dev/null || base64 -D 2>/dev/null))\""
        ));

        // Exact regression test for Windows ConPTY resize repaints carrying ALREADY-CONSUMED `__AITM_`
        // markers (`C_1` where `last_c_seq == 1`, `D_1` where `last_d_seq == 1`):
        // must be dropped `(true, false)` while genuinely NEW `D_2` exit markers end suppression `(false, true)`!
        let stack = vec![ShellFrame {
            nonce: "cafebabe".to_string(),
            shell_kind: ShellKind::Bash,
            cwd: "/root".to_string(),
            hostname: "ks".to_string(),
            user: "root".to_string(),
            os_name: "Linux".to_string(),
            os_kernel: "5.14".to_string(),
            prompt: "[root@ks ~]#".to_string(),
            is_local: false,
            last_c_seq: 1,
            last_d_seq: 1,
        }];
        // MySQL ConPTY repaint with `history -s` + already-consumed `C_1` + cursor jump `\x1b[20;7H`: DROPPED!
        assert_eq!(
            classify_conpty_resize_chunk(
                "\x1b[?25l\x1b[4;1H history -s 'docker exec -it bd22aa6cfe53 sh -c mysql' 2>/dev/null;\r\n__AITM_cafebabe_C_1__\r\nmysql: [Warning]\r\nmysql> \x1b[20;7H",
                &stack,
                &None,
                false,
            ),
            (true, false)
        );
        // Continuation chunk 2 of the same ConPTY repaint burst (`in_burst = true`): DROPPED!
        assert_eq!(
            classify_conpty_resize_chunk(
                "docker exec -e LANG=C.UTF-8 -it bd22aa6cfe53 sh -c mysql\r\nmysql> ",
                &stack,
                &None,
                true,
            ),
            (true, false)
        );
        // Genuinely NEW `D_2` (`2 > last_d_seq`) when `mysql` exits during resize window: NOT dropped!
        assert_eq!(
            classify_conpty_resize_chunk(
                "\x1b[1;1HBye\r\n__AITM_cafebabe_D_0|Lw==|a|b|2__\r\n",
                &stack,
                &None,
                true,
            ),
            (false, true)
        );

        // Chunked POSIX bootstrap resets `_ahb`, does not clobber `_ab`, and stays <= 560 bytes/chunk
        let chunks = build_posix_bootstrap_chunks("deadbeef", 120, 36);
        assert!(chunks.len() >= 2);
        assert!(chunks[0].starts_with(" unset _ahb; _ahb='"));
        assert!(chunks.last().unwrap().contains("unset _ahb"));
        for c in &chunks {
            assert!(c.len() <= 560, "chunk too long: {} bytes", c.len());
        }
        // Nested loader remains well below Linux N_TTY_BUF_SIZE (4096 bytes)
        let nested_loader = build_nested_posix_loader_cmd("deadbeef", 120, 36, false);
        assert!(
            nested_loader.len() < 2400,
            "nested loader unexpectedly large: {} bytes",
            nested_loader.len()
        );
        assert!(is_aitm_protocol_or_bootstrap_line(" unset _ahb; _ahb='cm0g'"));
    }

    #[test]
    fn conpty_cursor_relativizes_repl_cup_and_tracks_dropped_resizes() {
        // 1. Exact reproduction of the MySQL cursor jump onto banner (`Oracle exit;`):
        //    ConPTY has `mysql> ` on row 22 (0-based 21), col 8 (0-based 7), while `xterm.js`
        //    has `mysql> ` on row 28 because `initialHistory` prepended 14 prior Block Stream rows.
        //    Typing `exit` advances sequentially; typing `;` causes ConPTY to emit `\x1b[22;8Hexit;\x1b[K`.
        //    Relativization MUST turn `\x1b[22;8H` into `\x1b[8G` (same row, col 8) — ZERO upward jump!
        let mut cur = ConptyCursor::default();
        cur.advance("\x1b[22;1Hmysql> ", 111, 31);
        assert_eq!((cur.row, cur.col), (21, 7));

        let typed_exit = cur.relativize("exit", 111, 31);
        assert_eq!(typed_exit, "exit");
        assert_eq!((cur.row, cur.col), (21, 11));

        let semicolon_redraw = cur.relativize("\x1b[?25l\x1b[22;8Hexit;\x1b[K\x1b[?25h", 111, 31);
        assert_eq!(semicolon_redraw, "\x1b[?25l\x1b[8Gexit;\x1b[K\x1b[?25h");
        assert_eq!((cur.row, cur.col), (21, 12));

        // 2. Dropped ConPTY resize repaint updates `ConptyCursor` to new row 19 without emitting to xterm.js:
        //    next redraw `\x1b[19;8Hexit\x1b[K` STILL computes delta = 0 -> `\x1b[8Gexit\x1b[K`!
        cur.on_resize(140, 35);
        cur.advance("\x1b[?25l\x1b[1;1Hmysql: [Warning]\r\nmysql> \x1b[19;8H\x1b[?25h", 140, 35);
        assert_eq!((cur.row, cur.col), (18, 7));
        assert_eq!(
            cur.relativize("\x1b[19;8HSELECT 1;\x1b[K", 140, 35),
            "\x1b[8GSELECT 1;\x1b[K"
        );

        // 3. Multi-line wrapped SQL editing moving UP 1 row (`delta = -1`) and DOWN 1 row (`delta = +1`):
        let mut wrap_cur = ConptyCursor::default();
        wrap_cur.advance("\x1b[23;5H", 100, 31);
        assert_eq!(
            wrap_cur.relativize("\x1b[22;8HSELECT 1;\x1b[K\x1b[23;1H\x1b[K\x1b[22;17H", 100, 31),
            "\x1b[1A\x1b[8GSELECT 1;\x1b[K\n\x1b[1G\x1b[K\x1b[1A\x1b[17G"
        );
        assert_eq!((wrap_cur.row, wrap_cur.col), (21, 16));

        // 4. Downward CUP + VPA + CUD use scroll-safe `\n` so xterm.js scrolls cleanly when at bottom row:
        let mut down_cur = ConptyCursor::default();
        down_cur.advance("\x1b[22;12H", 100, 31);
        assert_eq!(
            down_cur.relativize("\x1b[23;1H+---+\x1b[24;1H| 1 |", 100, 31),
            "\n\x1b[1G+---+\n\x1b[1G| 1 |"
        );
        assert_eq!(down_cur.relativize("\x1b[24d", 100, 31), "");
        assert_eq!(down_cur.relativize("\x1b[23d", 100, 31), "\x1b[1A");
        assert_eq!(down_cur.relativize("\x1b[2B", 100, 31), "\n\n");

        // 5. Split CSI sequence across two read() chunks is buffered cleanly without breaking CUP rewrite:
        let mut split_cur = ConptyCursor::default();
        split_cur.advance("\x1b[22;8H", 100, 31);
        let p1 = split_cur.relativize("abc\x1b[22;", 100, 31);
        let p2 = split_cur.relativize("8Hxyz\x1b[K", 100, 31);
        assert_eq!(p1, "abc");
        assert_eq!(p2, "\x1b[8Gxyz\x1b[K");

        // 6. Explicit full-screen clear (`Ctrl+L` emitting `CSI 2J CSI H`) passes through verbatim:
        let mut clr_cur = ConptyCursor::default();
        clr_cur.advance("\x1b[22;8H", 100, 31);
        assert_eq!(
            clr_cur.relativize("\x1b[2J\x1b[Hmysql> ", 100, 31),
            "\x1b[2J\x1b[Hmysql> "
        );
        assert_eq!((clr_cur.row, clr_cur.col), (0, 7));

        // 7. Alt-screen pager (`less` inside `psql`) preserves primary cursor across `?1049h` / `?1049l`:
        let mut alt_cur = ConptyCursor::default();
        alt_cur.advance("\x1b[22;8H", 100, 31);
        alt_cur.advance("\x1b[?1049h\x1b[1;1HPAGER ROW\x1b[?1049l", 100, 31);
        assert_eq!((alt_cur.row, alt_cur.col), (21, 7));
        assert_eq!(alt_cur.relativize("\x1b[22;8H\\q\x1b[K", 100, 31), "\x1b[8G\\q\x1b[K");
    }

    #[test]
    fn native_prompt_normalization_and_repl_cur_abs_seed_work() {
        // TIPTOP ERP ksh native prompt (expanded & unexpanded `$PWD` fallback)
        assert_eq!(
            normalize_shell_prompt("<toptst:/u1/toptst> ", "tiptop", "T100-AP", "/u1/toptst"),
            "<toptst:/u1/toptst>"
        );
        assert_eq!(
            normalize_shell_prompt("<toptst:$PWD> ", "tiptop", "T100-AP", "/u1/toptst/ap"),
            "<toptst:/u1/toptst/ap>"
        );
        // Ubuntu/Debian Bash 5 PS1 with OSC 0 window title + readline \x01/\x02 + ANSI SGR colors
        assert_eq!(
            normalize_shell_prompt(
                "\x01\x1b]0;ubuntu@web01: ~/app\x07\x02\x01\x1b[01;32m\x02ubuntu@web01\x01\x1b[00m\x02:\x01\x1b[01;34m\x02~/app\x01\x1b[00m\x02$ ",
                "ubuntu",
                "web01",
                "/home/ubuntu/app"
            ),
            "ubuntu@web01:~/app$"
        );
        // CentOS 7 / Bash 4.2 fallback expansion (`\u`, `\h`, `\W`, `\$`, `\[...\]`)
        assert_eq!(
            normalize_shell_prompt(
                "\\[\\e[32m\\][\\u@\\h \\W]\\$\\[\\e[0m\\] ",
                "root",
                "db01.corp.local",
                "/root"
            ),
            "[root@db01 ~]#"
        );
        // 2-line Starship-style prompt collapses cleanly
        assert_eq!(
            normalize_shell_prompt("\n~/proj (main)\n❯ ", "dev", "mac", "/home/dev/proj"),
            "~/proj (main) ❯"
        );
        // Bare/generic shell prompts fall back to empty so structured `[user@host dir]$` renders
        assert_eq!(normalize_shell_prompt("$ ", "user", "host", "/tmp"), "");
        assert_eq!(normalize_shell_prompt("# ", "root", "host", "/root"), "");
        assert_eq!(normalize_shell_prompt("bash-5.1# ", "root", "host", "/root"), "");
        assert_eq!(normalize_shell_prompt("-sh-4.2$ ", "user", "host", "/tmp"), "");

        // Smart REPL `cur_abs` seed emits strictly the live prompt line (never replaying banner or old queries)
        let mut vt = VtGrid::new(100, 24);
        vt.feed("mysql: [Warning] Using a password...\r\nWelcome to the MySQL monitor.\r\nmysql> SHOW DATABASES;\r\n+---+\r\n| a |\r\n+---+\r\nmysql> ");
        let cur_abs = vt.abs_cursor_row();
        let prompt_only = vt.extract_logical_lines_since(cur_abs);
        let (clean_prompt_only, _) = build_clean_output(&prompt_only, &[], true);
        assert_eq!(clean_prompt_only, "mysql>");
        let cur_plain = vt.current_cursor_line_plain();
        assert_eq!(cur_plain, "mysql> ");

        // POSIX hook script syntax safety: never emit broken `*[]` brackets or unquoted `>` in `case` patterns,
        // verify syntax with real `bash -n` and `sh -n` when available, and ensure `<toptst:/u1/toptst>`
        // is never misclassified as an active interactive login menu.
        let shell_bins: Vec<&str> = [
            "/bin/sh",
            "/bin/bash",
            r"C:\Program Files\Git\bin\sh.exe",
            r"C:\Program Files\Git\bin\bash.exe",
        ]
        .into_iter()
        .filter(|p| std::path::Path::new(p).exists())
        .collect();
        for (lp, lb, iz) in [(false, false, true), (true, true, false), (false, true, false)] {
            let script = build_posix_hook_script("deadbeef", lp, lb, iz);
            assert!(
                !script.contains("*[]"),
                "broken POSIX bracket glob in hook script"
            );
            assert!(
                script.contains("stty erase '^?'"),
                "stty erase ^? must stay single-quoted for glob safety"
            );
            for sh_bin in &shell_bins {
                let mut child = std::process::Command::new(sh_bin)
                    .arg("-n")
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .spawn()
                    .expect("spawn shell for -n syntax check");
                if let Some(mut stdin) = child.stdin.take() {
                    use std::io::Write as _;
                    stdin.write_all(script.as_bytes()).expect("write script to shell -n");
                }
                let out = child.wait_with_output().expect("wait shell -n");
                assert!(
                    out.status.success(),
                    "shell `{}` rejected hook script (lp={}, lb={}, iz={}): stderr={}",
                    sh_bin,
                    lp,
                    lb,
                    iz,
                    String::from_utf8_lossy(&out.stderr)
                );
            }
        }
        // Also execute the POSIX `sh` prompt-expansion path in real `sh` (when available) to verify
        // `<toptst:$PWD> ` expands cleanly to `<toptst:/...>` with zero stderr.
        if let Some(sh_bin) = shell_bins.first() {
            let script = build_posix_hook_script("deadbeef", false, false, true);
            let test_cmd = format!(
                "PS1='<toptst:$PWD> '; unset BASH_VERSION ZSH_VERSION; eval \"$(cat <<'__AIT_EOF__'\n{}\n__AIT_EOF__\n)\"",
                script
            );
            let out = std::process::Command::new(sh_bin)
                .arg("-c")
                .arg(&test_cmd)
                .output()
                .expect("run POSIX hook eval test");
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            assert!(
                out.status.success() && stderr.trim().is_empty(),
                "POSIX hook runtime eval failed: status={:?}, stderr={:?}",
                out.status,
                stderr
            );
            assert!(
                stdout.contains("__AITM_deadbeef_READY_"),
                "POSIX hook did not emit READY marker: stdout={:?}",
                stdout
            );
        }
        assert!(!looks_like_interactive_login_menu("<toptst:/u1/toptst> "));
        assert!(looks_like_post_menu_shell_prompt("<toptst:/u1/toptst> "));
        assert!(!looks_like_interactive_login_menu("<toptst:/u1/"));
        assert!(looks_like_interactive_login_menu(
            "Please Select (1)正式區:topprd (2)測試區:toptst (3)標準區:topstd (4)Patch:toppth *)Exit [1]:"
        ));
    }
}

/// Pure BFS descendant collector (deepest-first) used by Windows forced child-tree stop.
/// Strictly excludes `root_pid` (the tab's PowerShell process), `self_pid` (AITerminal itself),
/// and console host processes (`conhost.exe`, `openconsole.exe`).
fn collect_descendant_pids(
    root_pid: u32,
    self_pid: u32,
    entries: &[(u32, u32, String)],
) -> Vec<u32> {
    use std::collections::{HashSet, VecDeque};
    let mut visited: HashSet<u32> = HashSet::new();
    visited.insert(root_pid);
    visited.insert(self_pid);

    let mut queue: VecDeque<u32> = VecDeque::new();
    queue.push_back(root_pid);
    let mut bfs_order: Vec<u32> = Vec::new();

    while let Some(parent) = queue.pop_front() {
        for (pid, ppid, exe) in entries {
            if *ppid != parent || *pid == 0 || !visited.insert(*pid) {
                continue;
            }
            let lower = exe.to_ascii_lowercase();
            if lower == "conhost.exe" || lower == "openconsole.exe" {
                continue;
            }
            bfs_order.push(*pid);
            queue.push_back(*pid);
        }
    }

    // Reverse BFS so grandchildren are terminated before their parent
    bfs_order.reverse();
    bfs_order
}

#[cfg(windows)]
pub fn win_helper_ctrl_c(target_pid: u32) -> i32 {
    win_console::helper_ctrl_c(target_pid)
}

#[cfg(windows)]
pub fn win_helper_reset_console(target_pid: u32, flush_input: bool) -> i32 {
    win_console::helper_reset_console(target_pid, flush_input)
}

#[cfg(windows)]
mod win_console {
    use super::collect_descendant_pids;
    use std::ffi::c_void;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    const INVALID_HANDLE_VALUE: *mut c_void = (-1isize) as *mut c_void;
    const GENERIC_READ: u32 = 0x8000_0000;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const OPEN_EXISTING: u32 = 3;
    const ENABLE_PROCESSED_INPUT: u32 = 0x0001;
    const ENABLE_LINE_INPUT: u32 = 0x0002;
    const ENABLE_ECHO_INPUT: u32 = 0x0004;
    const ENABLE_VIRTUAL_TERMINAL_INPUT: u32 = 0x0200;
    const CTRL_C_EVENT: u32 = 0;
    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const PROCESS_TERMINATE: u32 = 0x0001;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    #[repr(C)]
    pub(crate) struct ProcessEntry32W {
        pub dw_size: u32,
        pub cnt_usage: u32,
        pub th32_process_id: u32,
        pub th32_default_heap_id: usize,
        pub th32_module_id: u32,
        pub cnt_threads: u32,
        pub th32_parent_process_id: u32,
        pub pc_pri_class_base: i32,
        pub dw_flags: u32,
        pub sz_exe_file: [u16; 260],
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn FreeConsole() -> i32;
        fn AttachConsole(dw_process_id: u32) -> i32;
        fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *const c_void,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: *mut c_void,
        ) -> *mut c_void;
        fn GetConsoleMode(h_console_handle: *mut c_void, lp_mode: *mut u32) -> i32;
        fn SetConsoleMode(h_console_handle: *mut c_void, dw_mode: u32) -> i32;
        fn FlushConsoleInputBuffer(h_console_input: *mut c_void) -> i32;
        fn WriteConsoleW(
            h_console_output: *mut c_void,
            lp_buffer: *const u16,
            n_number_of_chars_to_write: u32,
            lp_number_of_chars_written: *mut u32,
            lp_reserved: *mut c_void,
        ) -> i32;
        fn SetConsoleCtrlHandler(
            handler_routine: Option<unsafe extern "system" fn(u32) -> i32>,
            add: i32,
        ) -> i32;
        fn GenerateConsoleCtrlEvent(dw_ctrl_event: u32, dw_process_group_id: u32) -> i32;
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> *mut c_void;
        fn Process32FirstW(h_snapshot: *mut c_void, lppe: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(h_snapshot: *mut c_void, lppe: *mut ProcessEntry32W) -> i32;
        fn OpenProcess(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            dw_process_id: u32,
        ) -> *mut c_void;
        fn TerminateProcess(h_process: *mut c_void, u_exit_code: u32) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    /// Opens the attached console's real `CONIN$` or `CONOUT$` handle directly.
    /// Must NOT use `GetStdHandle` because the detached helper spawns with redirected `Stdio::null()`.
    unsafe fn open_console_device(name: &str) -> Option<*mut c_void> {
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        let h = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                std::ptr::null(),
                OPEN_EXISTING,
                0,
                std::ptr::null_mut(),
            )
        };
        if !h.is_null() && h != INVALID_HANDLE_VALUE {
            Some(h)
        } else {
            None
        }
    }

    pub fn helper_ctrl_c(target_pid: u32) -> i32 {
        unsafe {
            let _ = FreeConsole();
            if AttachConsole(target_pid) == 0 {
                return 1;
            }
            let mut mode: u32 = 0;
            let got_mode = if let Some(h_in) = open_console_device("CONIN$") {
                let ok = GetConsoleMode(h_in, &mut mode) != 0;
                let _ = CloseHandle(h_in);
                ok
            } else {
                false
            };
            if got_mode && (mode & ENABLE_PROCESSED_INPUT) != 0 {
                let has_vt_in = (mode & ENABLE_VIRTUAL_TERMINAL_INPUT) != 0;
                let _ = FreeConsole();
                return if has_vt_in { 12 } else { 10 };
            }
            let _ = SetConsoleCtrlHandler(None, 1);
            let ok = GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0);
            std::thread::sleep(Duration::from_millis(45));
            let _ = FreeConsole();
            if ok != 0 { 11 } else { 2 }
        }
    }

    pub fn helper_reset_console(target_pid: u32, flush_input: bool) -> i32 {
        unsafe {
            let _ = FreeConsole();
            if AttachConsole(target_pid) == 0 {
                return 1;
            }
            // Disable ConPTY Win32 Input Mode (`CSI ?9001l`) on CONOUT$ so ConPTY stops encoding
            // regular input bytes into `^[[Vk;Sc;Uc;Kd;Cs;Rc_` escape sequences.
            if let Some(h_out) = open_console_device("CONOUT$") {
                let seq: Vec<u16> = "\x1b[?9001l".encode_utf16().collect();
                let mut written: u32 = 0;
                let _ = WriteConsoleW(
                    h_out,
                    seq.as_ptr(),
                    seq.len() as u32,
                    &mut written,
                    std::ptr::null_mut(),
                );
                let _ = CloseHandle(h_out);
            }
            if let Some(h_in) = open_console_device("CONIN$") {
                let mut mode: u32 = 0;
                if GetConsoleMode(h_in, &mut mode) != 0 {
                    let restored = (mode
                        | ENABLE_PROCESSED_INPUT
                        | ENABLE_LINE_INPUT
                        | ENABLE_ECHO_INPUT)
                        & !ENABLE_VIRTUAL_TERMINAL_INPUT;
                    if restored != mode {
                        let _ = SetConsoleMode(h_in, restored);
                    }
                }
                if flush_input {
                    let _ = FlushConsoleInputBuffer(h_in);
                }
                let _ = CloseHandle(h_in);
            }
            let _ = FreeConsole();
            0
        }
    }

    fn run_self_helper(args: &[&str], timeout: Duration) -> Option<i32> {
        let exe = std::env::current_exe().ok()?;
        let mut child = Command::new(exe)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW)
            .spawn()
            .ok()?;
        let deadline = Instant::now() + timeout;
        loop {
            match child.try_wait() {
                Ok(Some(status)) => return status.code(),
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        return None;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(_) => return None,
            }
        }
    }

    pub fn invoke_ctrl_c(target_pid: u32) -> Option<i32> {
        let pid_str = target_pid.to_string();
        run_self_helper(&["--internal-win-ctrl-c", &pid_str], Duration::from_millis(1500))
    }

    pub fn invoke_reset_console(target_pid: u32, flush_input: bool) {
        let pid_str = target_pid.to_string();
        if flush_input {
            let _ = run_self_helper(
                &["--internal-win-reset-console", &pid_str, "flush"],
                Duration::from_millis(1500),
            );
        } else {
            let _ = run_self_helper(
                &["--internal-win-reset-console", &pid_str],
                Duration::from_millis(1500),
            );
        }
    }

    pub fn terminate_child_tree(root_pid: u32) -> usize {
        let mut entries: Vec<(u32, u32, String)> = Vec::new();
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap.is_null() || snap == INVALID_HANDLE_VALUE {
                return 0;
            }
            let mut pe: ProcessEntry32W = std::mem::zeroed();
            pe.dw_size = std::mem::size_of::<ProcessEntry32W>() as u32;
            if Process32FirstW(snap, &mut pe) != 0 {
                loop {
                    let nul = pe
                        .sz_exe_file
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(pe.sz_exe_file.len());
                    let exe = String::from_utf16_lossy(&pe.sz_exe_file[..nul]);
                    entries.push((pe.th32_process_id, pe.th32_parent_process_id, exe));
                    if Process32NextW(snap, &mut pe) == 0 {
                        break;
                    }
                }
            }
            let _ = CloseHandle(snap);
        }

        let targets = collect_descendant_pids(root_pid, std::process::id(), &entries);
        let mut terminated = 0usize;
        for pid in targets {
            unsafe {
                let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
                if !h.is_null() {
                    if TerminateProcess(h, 130) != 0 {
                        terminated += 1;
                    }
                    let _ = CloseHandle(h);
                }
            }
        }
        terminated
    }
}
