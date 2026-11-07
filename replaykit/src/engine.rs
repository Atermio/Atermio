//! Virtual screen engine (Phase 2, step 1).
//!
//! Input: **UTF-8 bytes** (after the Telnet IAC filter and the charset decoder).
//! Output: a [`Snapshot`] of the live screen, a stream of **committed lines**
//! (final text, soft-wraps joined, trailing spaces trimmed) and a bell counter.
//!
//! Why it exists: device CLIs rewrite the cursor line (pager erase = `CR + 15 spaces + CR`,
//! backspace echo = `ESC[1D ESC[J`, `?` redraw). Line-splitting parsers see the intermediate
//! garbage; a terminal emulator sees the result.
//!
//! Design (verified by the vt100 0.18.1 spike, scenarios A-H in `tests/engine_tests.rs`):
//!
//! * `scrollback_capacity = 0`, so `on_scroll` fires exactly once per row pushed off the top.
//! * A row is also *committed* when it is above the cursor row at drain time, even if it has
//!   not scrolled yet (a 3-line `display clock` never scrolls on a 24-row screen). Rows taken
//!   this way are remembered (`taken`, by hash) so that they are not emitted again when they
//!   later scroll off, and are re-emitted if their content changes (clear screen, redraw).
//! * Soft-wrapped rows (`row_wrapped`) are joined into one logical line. A trailing wrapped
//!   group is held back until its continuation arrives.
//! * `feed` only feeds. `drain_committed` does the bookkeeping, so call it at **quiet points**.
//!   The same bytes in any chunking give the same result as long as drain is called at the
//!   same logical points (that is what `tests/engine_tests.rs` checks).
//! * While the alternate screen is active (`vi`, `top`) nothing is committed.

use std::collections::VecDeque;
use std::hash::{Hash, Hasher};
use std::num::NonZeroU16;

use vt100::capture::{basic_formatted_to_plain, BasicFormattedCaptureState, RowContents};
use vt100::{Callbacks, Parser, Screen};

/// Default geometry: wide enough that a prompt plus a long command rarely wraps.
pub const DEFAULT_ROWS: u16 = 50;
pub const DEFAULT_COLS: u16 = 200;
const MAX_DIAG_SAMPLES: usize = 16;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Diagnostics {
    pub unhandled_csi: u64,
    pub unhandled_escape: u64,
    pub unhandled_osc: u64,
    pub unhandled_control: u64,
    pub unhandled_char: u64,
    /// Rows pushed off the alternate screen (dropped on purpose).
    pub alt_rows_dropped: u64,
    /// First few unhandled sequences, human readable (for fixtures / bug reports).
    pub samples: Vec<String>,
}

/// State of the live screen at the moment of the call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    pub rows: u16,
    pub cols: u16,
    pub cursor_row: u16,
    pub cursor_col: u16,
    pub alt_screen: bool,
    /// Logical line up to the cursor (soft-wrapped rows above are included).
    /// **Exact cells, trailing spaces kept**: `"<SW>dis cu "`. Empty cells show as spaces.
    pub line_to_cursor: String,
    /// Whole logical cursor line, `trim_end`ed (what the device displays after the cursor too).
    pub line_full: String,
}

#[derive(Debug, Clone)]
struct Row {
    text: String,
    wrapped: bool,
}

#[derive(Default)]
struct Sink {
    rows: Vec<Row>,
    bells: u32,
    visual_bells: u32,
    diag: Diagnostics,
}

impl Sink {
    fn note(&mut self, s: String) {
        if self.diag.samples.len() < MAX_DIAG_SAMPLES {
            self.diag.samples.push(s);
        }
    }
}

impl Callbacks for Sink {
    fn on_scroll(&mut self, row: RowContents<'_>, alt: bool) {
        if alt {
            self.diag.alt_rows_dropped += 1;
            return;
        }
        let mut st = BasicFormattedCaptureState::new();
        let mut raw = String::new();
        // Writing a row sets `newline_pending = !wrapped`; a second write with a clone of the
        // state therefore starts with '\n' iff the row was NOT soft-wrapped.
        if row.write_formatted_basic(&mut raw, &mut st).is_err() {
            return;
        }
        let mut probe = String::new();
        let _ = row.write_formatted_basic(&mut probe, &mut st.clone());
        let wrapped = !probe.starts_with('\n');
        let mut text: String = basic_formatted_to_plain(&raw).collect();
        if !wrapped {
            text.truncate(text.trim_end().len());
        }
        self.rows.push(Row { text, wrapped });
    }
    fn audible_bell(&mut self, _: &mut Screen) {
        self.bells += 1;
    }
    fn visual_bell(&mut self, _: &mut Screen) {
        self.visual_bells += 1;
    }
    fn unhandled_csi(&mut self, _: &mut Screen, i1: Option<u8>, i2: Option<u8>, params: &[&[u16]], c: char) {
        self.diag.unhandled_csi += 1;
        self.note(format!("CSI i1={i1:?} i2={i2:?} params={params:?} final={c:?}"));
    }
    fn unhandled_escape(&mut self, _: &mut Screen, i1: Option<u8>, i2: Option<u8>, b: u8) {
        self.diag.unhandled_escape += 1;
        self.note(format!("ESC i1={i1:?} i2={i2:?} final={b:#04x}"));
    }
    fn unhandled_osc(&mut self, _: &mut Screen, params: &[&[u8]]) {
        self.diag.unhandled_osc += 1;
        let p: Vec<String> = params.iter().map(|x| String::from_utf8_lossy(x).into_owned()).collect();
        self.note(format!("OSC {p:?}"));
    }
    fn unhandled_control(&mut self, _: &mut Screen, b: u8) {
        self.diag.unhandled_control += 1;
        self.note(format!("CTL {b:#04x}"));
    }
    fn unhandled_char(&mut self, _: &mut Screen, c: char) {
        self.diag.unhandled_char += 1;
        self.note(format!("CHAR {c:?}"));
    }
}

fn fp(s: &str) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    s.trim_end().hash(&mut h);
    h.finish()
}

fn nz(n: u16) -> NonZeroU16 {
    NonZeroU16::new(n.max(1)).expect("max(1)")
}

pub struct ScreenEngine {
    parser: Parser<Sink>,
    /// Fingerprints of visible rows `0..taken.len()` already committed.
    taken: VecDeque<u64>,
    /// Committed physical rows not yet returned (a wrapped tail may be held back).
    queue: Vec<Row>,
}

impl Default for ScreenEngine {
    fn default() -> Self {
        Self::new(DEFAULT_ROWS, DEFAULT_COLS)
    }
}

impl ScreenEngine {
    pub fn new(rows: u16, cols: u16) -> Self {
        ScreenEngine {
            parser: Parser::new_with_callbacks(nz(rows), nz(cols), 0, Sink::default()),
            taken: VecDeque::new(),
            queue: Vec::new(),
        }
    }

    /// Feed UTF-8 bytes (any chunking, including a split multibyte char or a split ESC sequence).
    pub fn feed(&mut self, utf8: &[u8]) {
        self.parser.process(utf8);
    }

    /// Number of BEL characters seen since the last call.
    pub fn take_bells(&mut self) -> u32 {
        std::mem::take(&mut self.parser.callbacks_mut().bells)
    }

    pub fn diagnostics(&self) -> &Diagnostics {
        &self.parser.callbacks().diag
    }

    pub fn size(&self) -> (u16, u16) {
        let (r, c) = self.parser.screen().size();
        (r.get(), c.get())
    }

    pub fn snapshot(&self) -> Snapshot {
        let s = self.parser.screen();
        let (rows, cols) = self.size();
        let (cr, cc) = s.cursor_position();

        // Walk up over soft-wrapped rows to find where the logical line starts.
        let mut start = cr;
        while start > 0 && s.row_wrapped(start - 1) {
            start -= 1;
        }
        let mut to_cursor = String::new();
        for r in start..=cr {
            let end = if r == cr { cc } else { cols };
            for c in 0..end {
                if let Some(cell) = s.cell(r, c) {
                    if cell.is_wide_continuation() {
                        continue;
                    }
                    if cell.has_contents() {
                        to_cursor.push_str(cell.contents());
                    } else {
                        to_cursor.push(' ');
                    }
                }
            }
        }
        // Full logical line: the rows from `start`, then the rest of the cursor row.
        let all: Vec<String> = s.rows(0, cols).collect();
        let mut full = String::new();
        for r in start..=cr {
            if let Some(t) = all.get(r as usize) {
                full.push_str(t);
            }
        }
        let mut line_full = full.trim_end().to_string();
        // rows() omits never-written cells; the exact prefix may be longer (spaces up to cursor).
        if line_full.chars().count() < to_cursor.trim_end().chars().count() {
            line_full = to_cursor.trim_end().to_string();
        }
        Snapshot {
            rows,
            cols,
            cursor_row: cr,
            cursor_col: cc,
            alt_screen: s.alternate_screen(),
            line_to_cursor: to_cursor,
            line_full,
        }
    }

    /// Return lines that became final since the last call. Call at quiet points.
    pub fn drain_committed(&mut self) -> Vec<String> {
        self.absorb_scrolled();
        if !self.parser.screen().alternate_screen() {
            self.take_visible();
        }
        self.join()
    }

    /// Resize the virtual terminal (`Parser::set_size`). Rows already committed are not
    /// emitted again; rows pushed off by shrinking are committed once.
    pub fn resize(&mut self, rows: u16, cols: u16) {
        if self.parser.screen().alternate_screen() {
            self.parser.set_size(nz(rows), nz(cols));
            return;
        }
        // Commit what is final now so that the rows shrinking pushes off are recognised.
        self.absorb_scrolled();
        self.take_visible();
        self.parser.set_size(nz(rows), nz(cols));
        self.absorb_scrolled();
        // Everything above the cursor was committed just before the resize, so whatever sits
        // above the cursor now is either those rows or padding: growing the grid with
        // `scrollback_capacity = 0` inserts blank rows at the TOP and moves the cursor down
        // (observed in 0.18.1), shrinking pushes rows off (absorbed above). Re-fingerprint
        // instead of treating the shift as a rewrite.
        let s = self.parser.screen();
        let (_, w) = s.size();
        let all: Vec<String> = s.rows(0, w.get()).collect();
        let (cr, _) = s.cursor_position();
        self.taken = all.iter().take(cr as usize).map(|t| fp(t)).collect();
    }

    // ------------------------------------------------------------ internals

    fn absorb_scrolled(&mut self) {
        let rows = std::mem::take(&mut self.parser.callbacks_mut().rows);
        for r in rows {
            match self.taken.pop_front() {
                // Same content that was already committed from the visible grid: skip.
                Some(f) if f == fp(&r.text) => {}
                // Content changed after it was taken, or it was never taken: commit it.
                _ => self.queue.push(r),
            }
        }
    }

    fn take_visible(&mut self) {
        let s = self.parser.screen();
        let (_, w) = s.size();
        let all: Vec<String> = s.rows(0, w.get()).collect();
        let (cr, _) = s.cursor_position();
        // Rows we believe are taken but that were rewritten since: forget from there on.
        for i in 0..self.taken.len() {
            let wrapped = s.row_wrapped(i as u16);
            let mut text = all.get(i).cloned().unwrap_or_default();
            if !wrapped {
                text.truncate(text.trim_end().len());
            }
            if fp(&text) != self.taken[i] {
                self.taken.truncate(i);
                break;
            }
        }
        let end = (cr as usize).min(all.len());
        for (i, row_text) in all.iter().enumerate().take(end).skip(self.taken.len()) {
            let wrapped = s.row_wrapped(i as u16);
            let mut text = row_text.clone();
            if !wrapped {
                text.truncate(text.trim_end().len());
            }
            self.taken.push_back(fp(&text));
            self.queue.push(Row { text, wrapped });
        }
    }

    fn join(&mut self) -> Vec<String> {
        let mut out = Vec::new();
        let mut start = 0;
        let mut cur = String::new();
        for (i, row) in self.queue.iter().enumerate() {
            cur.push_str(&row.text);
            if !row.wrapped {
                out.push(cur.trim_end().to_string());
                cur.clear();
                start = i + 1;
            }
        }
        self.queue.drain(..start);
        out
    }
}
