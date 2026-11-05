//! Fixture file format (schema 1).
//!
//! Rules that keep fixtures trustworthy:
//! * Bytes are authoritative. An event carries exactly one of `text` (UTF-8, JSON
//!   escapes such as `\r`, `\u001b`) or `hex` (`"0d 0a ff fd 18"`). Use `hex` for
//!   anything that is not valid UTF-8 (Telnet IAC, GBK).
//! * Record at the lowest layer (before IAC stripping), with direction and a
//!   monotonic millisecond timestamp.
//! * `expect` blocks are evaluated by the consumer (screen engine / state machine) when
//!   the event has been fully delivered. Unknown keys are kept in `extra`, so Phase 2/3
//!   can add assertions without changing this crate.
//! * `secret: true` is only valid on `tx`; the stored bytes are a placeholder that must
//!   contain a CR or LF terminator.

use std::fmt;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::chunking::ChunkSpec;

pub const SCHEMA_VERSION: u32 = 1;

#[derive(Debug)]
pub enum FixtureError {
    Json(serde_json::Error),
    Io(std::io::Error),
    Invalid(String),
}

impl fmt::Display for FixtureError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FixtureError::Json(e) => write!(f, "fixture JSON error: {e}"),
            FixtureError::Io(e) => write!(f, "fixture I/O error: {e}"),
            FixtureError::Invalid(m) => write!(f, "invalid fixture: {m}"),
        }
    }
}
impl std::error::Error for FixtureError {}
impl From<serde_json::Error> for FixtureError {
    fn from(e: serde_json::Error) -> Self {
        FixtureError::Json(e)
    }
}
impl From<std::io::Error> for FixtureError {
    fn from(e: std::io::Error) -> Self {
        FixtureError::Io(e)
    }
}

fn is_false(b: &bool) -> bool {
    !*b
}
fn default_cols() -> u16 {
    80
}
fn default_rows() -> u16 {
    24
}
fn default_schema() -> u32 {
    SCHEMA_VERSION
}

// ---------------------------------------------------------------- top level

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Fixture {
    #[serde(default = "default_schema")]
    pub schema: u32,
    pub id: String,
    pub meta: Meta,
    #[serde(default)]
    pub setup: Setup,
    pub events: Vec<Event>,
    /// Whole-session assertions (evaluated by the consumer at the end).
    #[serde(default, rename = "final", skip_serializing_if = "Option::is_none")]
    pub final_expect: Option<FinalExpect>,
    /// Chunking strategies this fixture must pass under. Empty/absent = defaults.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub chunking: Vec<ChunkSpec>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Meta {
    pub vendor: String,
    pub os: String,
    /// "ssh-pty" | "telnet" | "serial" | ...
    pub transport: String,
    #[serde(default = "default_cols")]
    pub cols: u16,
    #[serde(default = "default_rows")]
    pub rows: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sw_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub captured: Option<String>,
    /// IPs, accounts, passwords, community strings have been removed.
    #[serde(default, skip_serializing_if = "is_false")]
    pub sanitized: bool,
    /// Hand-written / transcribed, NOT captured from a device. Replace before trusting.
    #[serde(default, skip_serializing_if = "is_false")]
    pub synthetic: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

impl Default for Meta {
    fn default() -> Self {
        Meta {
            vendor: String::new(),
            os: String::new(),
            transport: String::new(),
            cols: default_cols(),
            rows: default_rows(),
            device: None,
            sw_version: None,
            captured: None,
            sanitized: false,
            synthetic: false,
            notes: None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Setup {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
    /// Initial state the consumer should start from (e.g. "IDLE" for a fixture cut mid-session).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

// ------------------------------------------------------------------- events

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Dir {
    /// Client → device.
    Tx,
    /// Device → client, main stream.
    Rx,
    /// Out-of-band diagnostics (stderr of a local ssh child).
    Diag,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Event {
    /// Milliseconds since session start (monotonic, non-decreasing in file order).
    pub t: u64,
    pub dir: Dir,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hex: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub secret: bool,
    /// Checked after this event has been fully delivered (rx) or written (tx).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expect: Option<Expect>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl Event {
    /// Build an event from raw bytes, using `text` when the bytes are valid UTF-8, else `hex`.
    pub fn from_bytes(t: u64, dir: Dir, data: &[u8]) -> Event {
        let mut ev = Event { t, dir, text: None, hex: None, secret: false, expect: None, note: None };
        ev.set_bytes(data);
        ev
    }

    pub fn set_bytes(&mut self, data: &[u8]) {
        match std::str::from_utf8(data) {
            Ok(s) => {
                self.text = Some(s.to_owned());
                self.hex = None;
            }
            Err(_) => {
                self.hex = Some(encode_hex(data));
                self.text = None;
            }
        }
    }

    /// The event's payload. Errors unless exactly one of `text` / `hex` is present.
    pub fn bytes(&self) -> Result<Vec<u8>, FixtureError> {
        match (&self.text, &self.hex) {
            (Some(t), None) => Ok(t.as_bytes().to_vec()),
            (None, Some(h)) => decode_hex(h),
            (None, None) => Err(FixtureError::Invalid(format!("event at t={} has neither `text` nor `hex`", self.t))),
            (Some(_), Some(_)) => Err(FixtureError::Invalid(format!("event at t={} has both `text` and `hex`", self.t))),
        }
    }
}

/// Assertions after an event. The three typed fields cover what Phase 2 needs first;
/// anything else (`pending_input`, `kind`, `cursor_col`, ...) goes into `extra`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Expect {
    /// State machine state, e.g. "IDLE", "PAGING", "AWAIT_INPUT".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    /// Text of the screen's cursor line (trailing spaces significant).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor_line: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    /// Lines newly committed (scrolled above the cursor line) by this event.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub committed: Option<Vec<String>>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct FinalExpect {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_lines: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub forbid_substrings: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_state: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

// ----------------------------------------------------------------- behaviour

impl Fixture {
    pub fn from_json(s: &str) -> Result<Fixture, FixtureError> {
        let f: Fixture = serde_json::from_str(s)?;
        f.validate()?;
        Ok(f)
    }

    pub fn from_path(path: impl AsRef<Path>) -> Result<Fixture, FixtureError> {
        let s = std::fs::read_to_string(path)?;
        Fixture::from_json(&s)
    }

    pub fn to_json_pretty(&self) -> Result<String, FixtureError> {
        Ok(serde_json::to_string_pretty(self)?)
    }

    /// Chunking plans to run: the fixture's own list, or the defaults.
    pub fn chunking_plans(&self) -> Vec<ChunkSpec> {
        if self.chunking.is_empty() {
            ChunkSpec::default_plans()
        } else {
            self.chunking.clone()
        }
    }

    /// Concatenation of all `rx` payloads: what the consumer must have seen after a full replay.
    pub fn rx_stream(&self) -> Result<Vec<u8>, FixtureError> {
        let mut out = Vec::new();
        for e in self.events.iter().filter(|e| e.dir == Dir::Rx) {
            out.extend(e.bytes()?);
        }
        Ok(out)
    }

    pub fn validate(&self) -> Result<(), FixtureError> {
        let bad = |m: String| Err(FixtureError::Invalid(format!("{}: {m}", self.id)));
        if self.schema != SCHEMA_VERSION {
            return bad(format!("schema {} not supported (expected {SCHEMA_VERSION})", self.schema));
        }
        if self.id.trim().is_empty() {
            return Err(FixtureError::Invalid("empty id".into()));
        }
        let mut last_t = 0u64;
        for (i, e) in self.events.iter().enumerate() {
            if e.t < last_t {
                return bad(format!("event #{i}: t={} goes backwards (previous {last_t})", e.t));
            }
            last_t = e.t;
            let bytes = e.bytes()?;
            if e.secret {
                if e.dir != Dir::Tx {
                    return bad(format!("event #{i}: `secret` is only valid on tx"));
                }
                if !bytes.iter().any(|b| *b == b'\r' || *b == b'\n') {
                    return bad(format!("event #{i}: secret tx placeholder needs a CR/LF terminator"));
                }
            }
        }
        Ok(())
    }

    /// Replace literal strings (hostnames, IPs, accounts, community strings) in all
    /// non-secret payloads and in the text assertions. Returns the number of replacements.
    /// Limitation: a pattern split across two events is not found.
    pub fn redact_literals(&mut self, pairs: &[(&str, &str)]) -> Result<usize, FixtureError> {
        let mut count = 0;
        for e in self.events.iter_mut().filter(|e| !e.secret) {
            let mut bytes = e.bytes()?;
            let mut changed = false;
            for (from, to) in pairs {
                let (nb, n) = replace_bytes(&bytes, from.as_bytes(), to.as_bytes());
                if n > 0 {
                    bytes = nb;
                    count += n;
                    changed = true;
                }
            }
            if changed {
                e.set_bytes(&bytes);
            }
            if let Some(x) = e.expect.as_mut() {
                for (from, to) in pairs {
                    count += redact_opt(&mut x.cursor_line, from, to);
                    count += redact_opt(&mut x.prompt, from, to);
                    if let Some(lines) = x.committed.as_mut() {
                        for l in lines.iter_mut() {
                            count += redact_str(l, from, to);
                        }
                    }
                }
            }
        }
        for (from, to) in pairs {
            count += redact_opt(&mut self.setup.hostname, from, to);
            if let Some(fe) = self.final_expect.as_mut() {
                if let Some(lines) = fe.output_lines.as_mut() {
                    for l in lines.iter_mut() {
                        count += redact_str(l, from, to);
                    }
                }
            }
        }
        Ok(count)
    }
}

fn redact_str(s: &mut String, from: &str, to: &str) -> usize {
    let n = s.matches(from).count();
    if n > 0 {
        *s = s.replace(from, to);
    }
    n
}
fn redact_opt(s: &mut Option<String>, from: &str, to: &str) -> usize {
    s.as_mut().map(|v| redact_str(v, from, to)).unwrap_or(0)
}

fn replace_bytes(hay: &[u8], from: &[u8], to: &[u8]) -> (Vec<u8>, usize) {
    if from.is_empty() || hay.len() < from.len() {
        return (hay.to_vec(), 0);
    }
    let mut out = Vec::with_capacity(hay.len());
    let mut n = 0;
    let mut i = 0;
    while i < hay.len() {
        if hay[i..].starts_with(from) {
            out.extend_from_slice(to);
            i += from.len();
            n += 1;
        } else {
            out.push(hay[i]);
            i += 1;
        }
    }
    (out, n)
}

// ---------------------------------------------------------------------- hex

pub fn encode_hex(data: &[u8]) -> String {
    let mut s = String::with_capacity(data.len() * 3);
    for (i, b) in data.iter().enumerate() {
        if i > 0 {
            s.push(' ');
        }
        s.push_str(&format!("{b:02x}"));
    }
    s
}

/// Accepts pairs of hex digits separated by whitespace or commas: `"0d 0a"`, `"0d0a"`.
pub fn decode_hex(s: &str) -> Result<Vec<u8>, FixtureError> {
    let mut out = Vec::with_capacity(s.len() / 2);
    let mut hi: Option<u8> = None;
    for c in s.chars() {
        if c.is_whitespace() || c == ',' {
            if hi.is_some() {
                return Err(FixtureError::Invalid(format!("hex: separator inside a byte in `{s}`")));
            }
            continue;
        }
        let v = c
            .to_digit(16)
            .ok_or_else(|| FixtureError::Invalid(format!("hex: bad digit `{c}` in `{s}`")))? as u8;
        match hi.take() {
            Some(h) => out.push((h << 4) | v),
            None => hi = Some(v),
        }
    }
    if hi.is_some() {
        return Err(FixtureError::Invalid(format!("hex: odd number of digits in `{s}`")));
    }
    Ok(out)
}
