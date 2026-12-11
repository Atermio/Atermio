//! Pure synchronous VT100/ANSI screen-buffer emulator (`VtGrid`) for Unified PTY sessions.
//! Zero OS/Tauri I/O dependencies — independently unit- and property-testable.

use std::collections::VecDeque;

// ---------------------------------------------------------------------------
// 2. Fast Synchronous Rust VT100/ANSI Screen-Buffer Grid (`VtGrid`)
// ---------------------------------------------------------------------------

pub(super) const VT_MAX_SCROLLBACK: usize = 6000;
pub(super) const STREAM_SNAPSHOT_MAX_BYTES: usize = 262_144;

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
pub(super) struct VtRow {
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
pub(super) fn is_zero_width_char(ch: char) -> bool {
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
pub(super) fn char_display_width(ch: char) -> u8 {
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

pub(super) fn row_to_string(row: &VtRow, preserve_colors: bool, trim_trailing: bool) -> String {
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

fn row_prefix_to_string(row: &VtRow, col_limit: usize, preserve_colors: bool) -> String {
    let end = col_limit.min(row.cells.len());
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

/// Cursor-stamped native OSC 133 / OSC 7 signal captured at the exact moment `VtGrid::feed`
/// parsed the sequence, so coalesced single-chunk bursts (`133;C` + stdout + `133;D` + `133;A` + prompt)
/// retain exact row boundaries and partial-line snapshots before later characters overwrite them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OscSignalEvent {
    pub signal: OscNativeSignal,
    pub abs_row: usize,
    pub cursor_col: usize,
    pub logical_start_abs_row: usize,
    pub line_prefix_plain: Option<String>,
    pub line_prefix_colored: Option<String>,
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
    /// Lowest absolute VT row that received non-space text after explicit cursor positioning
    /// (`CSI H` / `CSI f`) or hidden-cursor upward movement (`CSI A`). Pure cursor moves that
    /// never paint text (such as Windows ConPTY emitting `\x1b[?25l\x1b[H\x1b[?25h` when a
    /// streaming command sets or resets a DECSTBM scroll region via `CSI r`) are NOT recorded.
    pub min_repositioned_abs_row: Option<usize>,
    /// Terminal Device Status Report cursor-position query (`CSI 6n`)
    pub dsr_cursor_pos_requested: bool,
}

#[derive(Debug, Clone, Default)]
pub struct VtFeedResult {
    pub alt_screen_transitions: Vec<bool>,
    pub osc_signals: Vec<OscNativeSignal>,
    pub osc_events: Vec<OscSignalEvent>,
    pub tui_signals: VtTuiSignals,
    /// Minimum & maximum absolute VT row that received non-space text during this `feed()` call.
    /// Allows marker scanning to recover cleanly when Windows PowerShell `Clear-Host` resets
    /// cursor to `(0, 0)` via `CSI 1;1H` without emitting `CSI 2J`.
    pub dirty_row_range: Option<(usize, usize)>,
}

pub struct VtGrid {
    pub(super) cols: usize,
    pub(super) rows: usize,
    pub(super) screen: Vec<VtRow>,
    pub(super) scrollback: VecDeque<VtRow>,
    pub(super) dropped_scrollback: usize,
    pub(super) cursor_row: usize,
    pub(super) cursor_col: usize,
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
    /// Transient flag set when `CSI H`/`CSI f` moved to viewport row 0 while `cursor_hidden`
    pending_home_draw_check: bool,
    /// Transient flag set when `CSI H`/`CSI f` (or hidden-cursor `CSI A`) moved the cursor,
    /// deferring `min_repositioned_abs_row` until non-space text is actually drawn.
    pending_reposition_draw: bool,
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
            scrollback: VecDeque::new(),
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
            pending_reposition_draw: false,
        }
    }

    pub fn abs_cursor_row(&self) -> usize {
        self.dropped_scrollback + self.scrollback.length_compat() + self.cursor_row
    }

    #[cfg(test)]
    pub(super) fn viewport_plain_rows(&self) -> Vec<String> {
        self.screen
            .iter()
            .map(|r| row_to_string(r, false, true))
            .collect()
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

    /// Resets any pending row-0 home-draw and cursor-reposition probes across a `C`/`D` protocol
    /// marker boundary so pre-command ConPTY echo positioning never bleeds into the next command.
    pub fn clear_pending_home_draw(&mut self) {
        self.pending_home_draw_check = false;
        self.pending_reposition_draw = false;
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
                // If truncation severed a 2-column wide character at the rightmost column,
                // blank the orphaned lead cell so it cannot wrap/overflow on viewport resync.
                if let Some(last) = row.cells.last_mut() {
                    if last.width > 1 {
                        *last = VtCell::blank();
                    }
                }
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
        self.pending_home_draw_check = false;
        self.pending_reposition_draw = false;
    }

    fn push_scrollback(&mut self, row: VtRow) {
        self.scrollback.push_back(row);
        while self.scrollback.len() > VT_MAX_SCROLLBACK {
            self.scrollback.pop_front();
            self.dropped_scrollback += 1;
        }
    }

    fn scroll_up(&mut self, count: usize) {
        for _ in 0..count {
            if self.scroll_top == 0 && self.scroll_bottom == self.rows - 1 {
                let top = self.screen.remove(0);
                self.push_scrollback(top);
                self.screen.push(VtRow::blank(self.cols, false));
            } else if self.scroll_top < self.scroll_bottom && self.scroll_bottom < self.rows {
                let top = self.screen.remove(self.scroll_top);
                // Top-anchored partial scroll regions (e.g. apt/dpkg `DPkg::Progress-Fancy`
                // `\x1b[1;<rows-1>r` with a pinned bottom progress row) match xterm/VTE by
                // preserving scrolled-off top rows in scrollback instead of dropping history
                // and causing ±height oscillation as wrapped lines leave row 0.
                if self.scroll_top == 0 && !self.in_alt_screen {
                    self.push_scrollback(top);
                }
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
                self.pending_reposition_draw = true;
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
                    self.pending_reposition_draw = true;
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
                let start_col = if self.pending_wrap {
                    self.cols
                } else {
                    self.cursor_col
                };
                let row = &mut self.screen[cur_row];
                match mode {
                    0 => {
                        for c in start_col..self.cols {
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
                self.fix_wide_boundaries(cur_row);
            }
            'J' => {
                let mode = nums.first().copied().unwrap_or(0);
                let start_col = if self.pending_wrap {
                    self.cols
                } else {
                    self.cursor_col
                };
                match mode {
                    0 => {
                        for c in start_col..self.cols {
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
                        self.pending_wrap = false;
                    }
                    _ => {}
                }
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
                self.pending_home_draw_check = false;
                self.pending_reposition_draw = false;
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
                self.pending_home_draw_check = false;
                self.pending_reposition_draw = false;
            }
            _ => {}
        }
    }

    /// Captures the active logical line up to `self.cursor_col` (joining preceding soft-wrapped
    /// rows when present), returning `(logical_start_abs_row, rendered_text)`.
    fn current_logical_line_prefix_with_start(&self, preserve_colors: bool) -> (usize, String) {
        let abs_cur = self.abs_cursor_row();
        if self.cursor_col == 0 || self.cursor_row >= self.screen.len() {
            return (abs_cur, String::new());
        }
        let sb_len = self.scrollback.len();
        let get_row = |abs_idx: usize| -> Option<&VtRow> {
            let rel = abs_idx.checked_sub(self.dropped_scrollback)?;
            if rel < sb_len {
                self.scrollback.get(rel)
            } else {
                self.screen.get(rel - sb_len)
            }
        };
        let mut start_abs = abs_cur;
        let mut rewind = 0usize;
        while start_abs > self.dropped_scrollback
            && rewind < 48
            && get_row(start_abs).map_or(false, |r| r.wrapped)
        {
            start_abs -= 1;
            rewind += 1;
        }
        let mut out = String::new();
        for abs_idx in start_abs..abs_cur {
            if let Some(r) = get_row(abs_idx) {
                out.push_str(&row_to_string(r, preserve_colors, false));
            }
        }
        if let Some(cur_row) = self.screen.get(self.cursor_row) {
            out.push_str(&row_prefix_to_string(cur_row, self.cursor_col, preserve_colors));
        }
        (start_abs, out)
    }

    fn push_osc_signal(&self, result: &mut VtFeedResult, signal: OscNativeSignal) {
        let abs_row = self.abs_cursor_row();
        let cursor_col = self.cursor_col;
        let (logical_start_abs_row, line_prefix_plain, line_prefix_colored) = match &signal {
            OscNativeSignal::PromptEnd if cursor_col > 0 => {
                let (ls, plain) = self.current_logical_line_prefix_with_start(false);
                (ls, Some(plain), None)
            }
            OscNativeSignal::CommandEnd(_) if cursor_col > 0 => {
                let (ls, colored) = self.current_logical_line_prefix_with_start(true);
                (ls, None, Some(colored))
            }
            _ => (abs_row, None, None),
        };
        result.osc_signals.push(signal.clone());
        result.osc_events.push(OscSignalEvent {
            signal,
            abs_row,
            cursor_col,
            logical_start_abs_row,
            line_prefix_plain,
            line_prefix_colored,
        });
    }

    fn handle_osc(&mut self, body: &str, result: &mut VtFeedResult) {
        if let Some(rest) = body.strip_prefix("133;") {
            if rest == "A" || rest.starts_with("A;") {
                self.push_osc_signal(result, OscNativeSignal::PromptStart);
            } else if rest == "B" || rest.starts_with("B;") {
                self.push_osc_signal(result, OscNativeSignal::PromptEnd);
            } else if rest == "C" || rest.starts_with("C;") {
                self.push_osc_signal(result, OscNativeSignal::CommandStart);
            } else if rest == "D" {
                self.push_osc_signal(result, OscNativeSignal::CommandEnd(0));
            } else if let Some(code_part) = rest.strip_prefix("D;") {
                let ec = code_part
                    .split(';')
                    .next()
                    .and_then(|s| s.trim().parse::<i32>().ok())
                    .unwrap_or(0);
                self.push_osc_signal(result, OscNativeSignal::CommandEnd(ec));
            }
        } else if let Some(rest) = body.strip_prefix("7;file://") {
            if let Some(slash_idx) = rest.find('/') {
                let path_part = &rest[slash_idx..];
                if !path_part.is_empty() {
                    self.push_osc_signal(
                        result,
                        OscNativeSignal::Cwd(percent_decode_simple(path_part)),
                    );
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
        if !self.cursor_hidden {
            self.pending_home_draw_check = false;
            self.pending_reposition_draw = false;
        }
        let mut result = VtFeedResult {
            alt_screen_transitions: Vec::new(),
            osc_signals: Vec::new(),
            osc_events: Vec::new(),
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
                        self.pending_home_draw_check = false;
                        self.pending_reposition_draw = false;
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
                    self.pending_home_draw_check = false;
                    self.pending_reposition_draw = false;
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
                        if self.pending_reposition_draw {
                            result.tui_signals.min_repositioned_abs_row = Some(
                                result
                                    .tui_signals
                                    .min_repositioned_abs_row
                                    .map_or(abs_r, |prev| prev.min(abs_r)),
                            );
                            self.pending_reposition_draw = false;
                        }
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

        // When a top-anchored scroll region pins a live status bar below `scroll_bottom`
        // (e.g. `apt`'s `Progress: [ 9%] [...]` on the bottom viewport row), collapse the empty
        // viewport-padding rows between the latest scrolling output and the pinned status row so
        // Block Stream renders the progress bar steadily without blank-gap jumps.
        if self.scroll_top == 0 && self.scroll_bottom + 1 < self.rows {
            let pinned_start_abs = self.dropped_scrollback + sb_len + self.scroll_bottom + 1;
            if let Some(first_pinned_idx) = lines
                .iter()
                .position(|l| l.start_abs_row >= pinned_start_abs)
            {
                let has_pinned_content = lines[first_pinned_idx..]
                    .iter()
                    .any(|l| !l.plain.trim().is_empty());
                if has_pinned_content && first_pinned_idx > 0 {
                    let mut keep_end = first_pinned_idx;
                    while keep_end > 0 && lines[keep_end - 1].plain.trim().is_empty() {
                        keep_end -= 1;
                    }
                    if keep_end < first_pinned_idx {
                        lines.drain(keep_end..first_pinned_idx);
                    }
                }
            }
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

    /// Serializes the entire visible viewport (`0..self.rows`) into a self-contained, lossless ANSI
    /// frame preserving full per-cell SGR styling (including full-width reverse-video bars like
    /// `top`'s `PID USER ...` header), DEC private modes, cursor visibility, and exact cursor position.
    /// Uses explicit 1-based `\x1b[{r};1H` row positioning with zero trailing newlines so writing it
    /// into an equal-sized `xterm.js` canvas can never spill rows into scrollback.
    pub fn render_viewport_ansi(&self) -> String {
        let mut out = String::with_capacity(self.rows * (self.cols + 24) + 80);
        // Paint every row 1..=rows in-place via explicit CUP + EL (`\x1b[r;1H...\x1b[K`) wrapped in
        // Synchronized Output (`?2026h/l`) without a blanking `CSI 2J` so resyncs are 100% flicker-free.
        out.push_str("\x1b[?2026h\x1b[?25l\x1b[0m");
        if self.mode_app_cursor {
            out.push_str("\x1b[?1h");
        }
        if self.mode_bracketed_paste {
            out.push_str("\x1b[?2004h");
        }
        if self.mode_mouse_tracking {
            out.push_str("\x1b[?1000h");
        }
        if self.mode_focus_reporting {
            out.push_str("\x1b[?1004h");
        }
        for (r_idx, row) in self.screen.iter().take(self.rows).enumerate() {
            // Trim only trailing UNSTYLED spaces so full-width styled bars (reverse video / bg fill) stay intact
            let mut end = row.cells.len();
            while end > 0 {
                let c = &row.cells[end - 1];
                if c.width == 1 && c.ch == ' ' && c.sgr.is_empty() {
                    end -= 1;
                } else {
                    break;
                }
            }
            out.push_str(&format!("\x1b[{};1H", r_idx + 1));
            let mut active_sgr = "";
            let mut col_used = 0usize;
            for cell in &row.cells[..end] {
                if cell.width == 0 {
                    continue;
                }
                let w = cell.width as usize;
                if col_used + w > self.cols {
                    break;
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
                col_used += w;
            }
            if !active_sgr.is_empty() {
                out.push_str("\x1b[0m");
            }
            out.push_str("\x1b[K");
        }
        let cur_r = self.cursor_row.min(self.rows.saturating_sub(1)) + 1;
        let cur_c = self.cursor_col.min(self.cols.saturating_sub(1)) + 1;
        out.push_str(&format!("\x1b[{};{}H", cur_r, cur_c));
        if !self.cursor_hidden {
            out.push_str("\x1b[?25h");
        }
        out.push_str("\x1b[?2026l");
        out
    }

    /// Returns true if any visible viewport row contains a wide reverse-video highlight bar
    /// (>= 8 cells with SGR inverse attribute `7`), characteristic of full-screen curses /
    /// bastion selector TUIs (e.g. DAS-Security `[GateShell]`, `dialog`, `whiptail`).
    pub fn has_inverse_video_bar(&self) -> bool {
        self.screen.iter().take(self.rows).any(|row| {
            let mut inverse_cells = 0usize;
            for cell in &row.cells {
                if cell.width == 0 || cell.sgr.is_empty() {
                    continue;
                }
                let s = cell.sgr.as_str();
                if s.contains("[7m")
                    || s.contains("[7;")
                    || s.contains(";7m")
                    || s.contains(";7;")
                {
                    inverse_cells += cell.width as usize;
                    if inverse_cells >= 8 {
                        return true;
                    }
                }
            }
            false
        })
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
impl<T> VecLenCompat for VecDeque<T> {
    fn length_compat(&self) -> usize {
        self.len()
    }
}

pub(super) fn percent_decode_simple(s: &str) -> String {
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


#[cfg(test)]
mod vt_proptests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn top_render_viewport_ansi_preserves_reverse_header_and_zero_scroll_spill() {
        let mut vt = VtGrid::new(90, 12);
        // Frame 1: real procps-ng top startup sequence (`?1h`, `?25l`, `CSI H CSI 2J`, static `Tasks:` & reverse-video `PID USER`)
        vt.feed("\x1b[?1h\x1b=\x1b[?25l");
        let frame1 = concat!(
            "\x1b[H\x1b[2J",
            "top - 12:16:55 up 4 days, 10:45,  5 users,  load average: 0.00, 0.01, 0.00\x1b[K\r\n",
            "Tasks: 270 total,   1 running, 269 sleeping,   0 stopped,   0 zombie\x1b[K\r\n",
            "%Cpu(s):  0.3 us,  0.5 sy,  0.0 ni, 99.2 id,  0.0 wa,  0.0 hi,  0.0 si,  0.0 st\x1b[K\r\n",
            "MiB Mem :  11959.4 total,   8157.3 free,    816.1 used,   3310.0 buff/cache\x1b[K\r\n",
            "MiB Swap:   4096.0 total,   4096.0 free,      0.0 used.  11143.3 avail Mem\x1b[K\r\n",
            "\x1b[K\r\n",
            "\x1b[7m    PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND            \x1b[m\x1b[K\r\n",
            "      1 root      20   0   22228  13568   9600 S   0.0   0.1   0:50.39 systemd\x1b[K\r\n",
            "      2 root      20   0       0      0      0 S   0.0   0.0   0:00.32 kthreadd\x1b[K"
        );
        vt.feed(frame1);

        // Simulate 50 ConPTY differential updates (bare CSI H + selective row updates skipping unchanged Tasks: & PID USER!)
        for tick in 0..50u32 {
            let delta = format!(
                "\x1b[1;1Htop - 12:17:{:02} up 4 days, 10:45,  5 users,  load average: 0.05, 0.02, 0.01\x1b[K\x1b[8;1H  93889 _mta-sts  20   0  809056  38124  15744 S   1.0   0.3  45:06.63 mta-sts-daemon\x1b[K\x1b[9;1H      1 root      20   0   22228  13568   9600 S   0.0   0.1   0:50.39 systemd\x1b[K\x1b[10;1H      2 root      20   0       0      0      0 S   0.0   0.0   0:00.32 kthreadd\x1b[K",
                tick % 60
            );
            vt.feed(&delta);
        }

        // Render authoritative ANSI viewport snapshot and replay into a brand-new equal-sized VT grid
        let snapshot = vt.render_viewport_ansi();
        assert!(snapshot.contains("\x1b[?2026h") && snapshot.ends_with("\x1b[?2026l"));
        assert!(snapshot.contains("\x1b[7m"), "reverse-video header SGR must survive snapshot");

        let mut mirror = VtGrid::new(90, 12);
        mirror.feed(&snapshot);
        assert_eq!(mirror.scrollback.len(), 0, "snapshot must never spill rows into scrollback");
        assert!(mirror.cursor_hidden, "cursor visibility state must survive snapshot");
        assert!(mirror.mode_app_cursor, "DECCKM ?1h mode must survive snapshot");

        let lines = mirror.screen_lines_plain();
        assert!(lines[0].starts_with("top - 12:17:49"), "row 0={}", lines[0]);
        assert!(lines[1].starts_with("Tasks: 270 total"), "row 1={}", lines[1]);
        assert!(lines[6].contains("PID USER") && lines[6].contains("COMMAND"), "row 6={}", lines[6]);
        assert!(lines[7].contains("mta-sts-daemon"), "row 7={}", lines[7]);
        assert!(lines[8].contains("systemd"), "row 8={}", lines[8]);
        // Verify systemd appears exactly ONCE (no frozen duplicate on row 7!)
        let systemd_count = lines.iter().filter(|l| l.contains("systemd")).count();
        assert_eq!(systemd_count, 1, "lines={:?}", lines);
    }

    #[test]
    fn resize_to_odd_width_blanks_severed_trailing_wide_char_without_scroll_spill() {
        let mut vt = VtGrid::new(78, 13);
        vt.feed("字\x1b[1000b");
        vt.resize(25, 5);
        vt.feed("\r");
        let snap = vt.render_viewport_ansi();
        let mut replay = VtGrid::new(vt.cols, vt.rows);
        replay.feed(&snap);
        assert_eq!(replay.scrollback.len(), 0);
        assert!(replay.cursor_row < replay.rows);
        assert!(replay.cursor_col < replay.cols);
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(64))]

        #[test]
        fn vt_grid_never_panics_and_keeps_cursor_in_bounds(
            chunks in prop::collection::vec(
                prop::string::string_regex("([a-zA-Z0-9 中文字🚀\r\n\t]|\\x1b\\[[0-9;?]{0,8}[A-Za-z]|\\x1b\\]0;[^\\x07]{0,12}\\x07){0,40}").unwrap(),
                1..12
            ),
            init_cols in 20usize..120,
            init_rows in 5usize..40,
            new_cols in 20usize..120,
            new_rows in 5usize..40,
        ) {
            let mut vt = VtGrid::new(init_cols, init_rows);
            for (idx, chunk) in chunks.iter().enumerate() {
                vt.feed(chunk);
                prop_assert!(vt.cursor_row < vt.rows);
                prop_assert!(vt.cursor_col < vt.cols);
                if idx == chunks.len() / 2 {
                    vt.resize(new_cols, new_rows);
                    prop_assert!(vt.cursor_row < vt.rows);
                    prop_assert!(vt.cursor_col < vt.cols);
                }
            }
            let snap = vt.render_viewport_ansi();
            let mut replay = VtGrid::new(vt.cols, vt.rows);
            replay.feed(&snap);
            prop_assert_eq!(replay.scrollback.len(), 0);
            prop_assert!(replay.cursor_row < replay.rows);
            prop_assert!(replay.cursor_col < replay.cols);
        }
    }
}
