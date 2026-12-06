//! Windows ConPTY resize-repaint classification and relative-cursor VT100 stream translator
//! (`ConptyCursor`) for line-oriented REPL canvases (`mysql>`, `SQL>`, `psql`, `>>>`).

use super::protocol::{parse_protocol_frame, ProtocolFrame};
use super::vt::{char_display_width, is_zero_width_char};
use super::{is_aitm_protocol_or_bootstrap_line, strip_ansi_simple, ShellFrame};

/// Detects CSI Cursor Position (`CSI H`, `CSI r;c H`, `CSI r;c f`) sequences commonly emitted
/// by Windows ConPTY during full-viewport resize repaints.
pub(super) fn contains_csi_cursor_position(chunk: &str) -> bool {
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
pub(super) fn contains_csi_home_row(chunk: &str) -> bool {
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
/// `pending_nest_nonce`). Old/already-consumed `__AITM_` markers repainted from Windows
/// ConPTY's stale Win32 screen buffer return `false` so they never bypass resize-repaint suppression.
pub(super) fn chunk_has_unconsumed_protocol_frame(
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
pub(super) fn classify_conpty_resize_chunk(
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
    if plain.lines().any(is_aitm_protocol_or_bootstrap_line) {
        return (true, false);
    }
    (false, false)
}

/// Lightweight VT100/ConPTY viewport cursor tracker used on Windows to translate absolute
/// `CSI <r>;<c>H` / `CSI <r>;<c>f` / `CSI <r>d` sequences emitted by ConPTY's `VtRenderer`
/// into relative cursor moves for `xterm.js` line-oriented REPL canvases (`mysql>`, `SQL>`, `psql`, `>>>`).
#[derive(Debug, Clone, Default)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(super) struct ConptyCursor {
    pub(super) row: usize,
    pub(super) col: usize,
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
    pub(super) fn on_resize(&mut self, cols: usize, rows: usize) {
        self.row = self.row.min(rows.saturating_sub(1));
        self.col = self.col.min(cols.saturating_sub(1));
        self.pending_wrap = false;
    }

    pub(super) fn advance(&mut self, chunk: &str, cols: usize, rows: usize) {
        let _ = self.process(chunk, cols, rows, false);
    }

    pub(super) fn relativize(&mut self, chunk: &str, cols: usize, rows: usize) -> String {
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
/// repaint rather than genuine REPL output or an authenticated shell protocol marker (`__AITM_`).
#[allow(dead_code)]
pub(super) fn is_conpty_repl_resize_repaint(chunk: &str) -> bool {
    if chunk.contains("__AITM_") {
        return false;
    }
    contains_csi_cursor_position(chunk)
        || chunk.contains("\x1b[?25l")
        || chunk.contains("\x1b[2J")
}

#[cfg(test)]
mod conpty_cursor_proptests {
    use super::*;
    use proptest::prelude::*;

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(64))]
        #[test]
        fn conpty_cursor_relativize_never_panics_and_stays_in_bounds(
            chunks in prop::collection::vec(
                prop::string::string_regex("([a-zA-Z0-9 中文\r\n\t\x08]|\\x1b\\[[0-9;?]{0,8}[A-Za-z]|\\x1b\\]0;[^\\x07]{0,8}\\x07){0,30}").unwrap(),
                1..10
            ),
            cols in 10usize..120,
            rows in 4usize..40,
        ) {
            let mut cur = ConptyCursor::default();
            for chunk in &chunks {
                let _ = cur.relativize(chunk, cols, rows);
                prop_assert!(cur.row < rows);
                prop_assert!(cur.col < cols);
            }
            cur.on_resize(20, 5);
            prop_assert!(cur.row < 5);
            prop_assert!(cur.col < 20);
        }
    }
}
