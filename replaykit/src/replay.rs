//! `ReplayTransport`: plays a `Fixture` back through the `Transport` trait.
//!
//! Two modes, for two kinds of test:
//!
//! * [`ReplayMode::Passive`]: every `rx`/`diag` event is delivered at its recorded
//!   time; `tx` events are skipped and anything the client writes is accepted and only
//!   logged. Use it to test the *receive path* (screen engine, classify, IAC filter,
//!   decoder), including shadow-mode comparison against the old parser. A new
//!   implementation may send different keystrokes than the recording and still pass.
//! * [`ReplayMode::Interactive`]: an `rx` event that follows a `tx` event is only
//!   released after the client has written that `tx`. Use it to test the
//!   *state machine* (it must say the right thing at the right time). With
//!   `strict_tx` the written bytes must equal the recorded ones.
//!
//! Time is virtual: `now_ms()` advances only through `read` timeouts and recorded
//! delays, so replaying a 20-minute session takes microseconds, and "quiet for 40 ms"
//! logic is deterministic.
//!
//! In interactive mode, when a `tx` completes at virtual time `W`, all following events
//! are shifted so that their recorded delay *relative to that tx* is preserved
//! (`effective_t = t + (W - t_tx)`).

use std::collections::VecDeque;
use std::io;
use std::time::Duration;

use crate::chunking::ChunkSpec;
use crate::escape_bytes;
use crate::fixture::{Dir, Expect, Fixture, FixtureError};
use crate::transport::{Caps, ReadEvent, Transport};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayMode {
    Passive,
    Interactive { strict_tx: bool },
}

/// An event that has been fully delivered (rx/diag) or fully written (tx) and carries
/// an `expect` block. The consumer evaluates it against its own state.
#[derive(Debug, Clone, PartialEq)]
pub struct Checkpoint {
    pub event_index: usize,
    pub expect: Expect,
}

#[derive(Debug, Clone, Default)]
pub struct ReplayReport {
    pub total_events: usize,
    /// Events fully delivered/written (or skipped, in passive mode).
    pub consumed_events: usize,
    /// Indices of events never completed (still waiting for a write, or not yet read).
    pub unconsumed: Vec<usize>,
    /// Byte mismatches and unexpected writes seen in interactive mode.
    pub problems: Vec<String>,
}

impl ReplayReport {
    pub fn is_clean(&self) -> bool {
        self.unconsumed.is_empty() && self.problems.is_empty()
    }
}

struct Prepared {
    t: u64,
    dir: Dir,
    bytes: Vec<u8>,
    secret: bool,
    expect: Option<Expect>,
}

pub struct ReplayTransport {
    events: Vec<Prepared>,
    chunking: ChunkSpec,
    mode: ReplayMode,
    caps: Caps,

    cursor: usize,
    pending: VecDeque<Vec<u8>>,
    pending_diag: bool,
    pending_idx: usize,

    clock_ms: u64,
    offset_ms: i64,
    /// Bytes of the current tx event already matched.
    tx_matched: usize,
    /// Virtual ms spent waiting for the client to write.
    idle_ms: u64,
    stall_limit_ms: u64,

    checkpoints: Vec<Checkpoint>,
    tx_log: Vec<u8>,
    resizes: Vec<(u16, u16)>,
    problems: Vec<String>,
    closed: bool,
    ignore_negotiation_writes: bool,
}

impl ReplayTransport {
    pub fn new(fixture: &Fixture, chunking: &ChunkSpec, mode: ReplayMode) -> Result<Self, FixtureError> {
        fixture.validate()?;
        let mut events = Vec::with_capacity(fixture.events.len());
        for e in &fixture.events {
            events.push(Prepared {
                t: e.t,
                dir: e.dir,
                bytes: e.bytes()?,
                secret: e.secret,
                expect: e.expect.clone(),
            });
        }
        Ok(ReplayTransport {
            events,
            chunking: *chunking,
            mode,
            caps: Caps { resize: true, exec_channel: false },
            cursor: 0,
            pending: VecDeque::new(),
            pending_diag: false,
            pending_idx: 0,
            clock_ms: 0,
            offset_ms: 0,
            tx_matched: 0,
            idle_ms: 0,
            stall_limit_ms: 60_000,
            checkpoints: Vec::new(),
            tx_log: Vec::new(),
            resizes: Vec::new(),
            problems: Vec::new(),
            closed: false,
            ignore_negotiation_writes: false,
        })
    }

    pub fn with_ignore_negotiation_writes(mut self, yes: bool) -> Self {
        self.ignore_negotiation_writes = yes;
        self
    }

    /// Interactive mode: fail `read` with `TimedOut` once the client has not written a
    /// required `tx` for this many *virtual* milliseconds (default 60 000).
    pub fn with_stall_limit_ms(mut self, ms: u64) -> Self {
        self.stall_limit_ms = ms;
        self
    }

    pub fn with_caps(mut self, caps: Caps) -> Self {
        self.caps = caps;
        self
    }

    pub fn clock_ms(&self) -> u64 {
        self.clock_ms
    }

    /// Everything the client wrote, in order (also in passive mode).
    pub fn tx_log(&self) -> &[u8] {
        &self.tx_log
    }

    pub fn resizes(&self) -> &[(u16, u16)] {
        &self.resizes
    }

    /// Take the checkpoints completed since the last call.
    pub fn take_checkpoints(&mut self) -> Vec<Checkpoint> {
        std::mem::take(&mut self.checkpoints)
    }

    pub fn finish(self) -> ReplayReport {
        let mut unconsumed: Vec<usize> = Vec::new();
        if !self.pending.is_empty() {
            unconsumed.push(self.pending_idx);
        }
        unconsumed.extend(self.cursor..self.events.len());
        ReplayReport {
            total_events: self.events.len(),
            consumed_events: self.events.len() - unconsumed.len(),
            unconsumed,
            problems: self.problems,
        }
    }

    // ------------------------------------------------------------ internals

    fn complete_event(&mut self, idx: usize) {
        if let Some(x) = &self.events[idx].expect {
            self.checkpoints.push(Checkpoint { event_index: idx, expect: x.clone() });
        }
    }

    fn wait_for_client(&mut self, timeout_ms: u64, idx: usize) -> io::Result<ReadEvent> {
        let step = timeout_ms.max(1);
        self.clock_ms += step;
        self.idle_ms += step;
        if self.idle_ms > self.stall_limit_ms {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!(
                    "replay stalled: waiting {} virtual ms for the client to write tx event #{idx} ({})",
                    self.idle_ms,
                    escape_bytes(&self.events[idx].bytes)
                ),
            ));
        }
        Ok(ReadEvent::Timeout)
    }

    fn do_read(&mut self, timeout_ms: u64) -> io::Result<ReadEvent> {
        loop {
            if let Some(chunk) = self.pending.pop_front() {
                let idx = self.pending_idx;
                let diag = self.pending_diag;
                if self.pending.is_empty() {
                    self.complete_event(idx);
                }
                return Ok(if diag { ReadEvent::Diag(chunk) } else { ReadEvent::Data(chunk) });
            }
            if self.cursor >= self.events.len() {
                return Ok(ReadEvent::Eof);
            }
            let idx = self.cursor;
            let (t, dir) = (self.events[idx].t, self.events[idx].dir);
            match dir {
                Dir::Tx => match self.mode {
                    ReplayMode::Passive => {
                        self.cursor += 1;
                        self.complete_event(idx);
                    }
                    ReplayMode::Interactive { .. } => return self.wait_for_client(timeout_ms, idx),
                },
                Dir::Rx | Dir::Diag => {
                    let eff = (t as i64 + self.offset_ms).max(0) as u64;
                    if eff > self.clock_ms.saturating_add(timeout_ms) {
                        self.clock_ms += timeout_ms;
                        return Ok(ReadEvent::Timeout);
                    }
                    self.clock_ms = self.clock_ms.max(eff);
                    self.idle_ms = 0;
                    self.cursor += 1;
                    let chunks = self.chunking.split(&self.events[idx].bytes, idx as u64);
                    if chunks.is_empty() {
                        self.complete_event(idx);
                        continue;
                    }
                    self.pending = chunks.into();
                    self.pending_diag = dir == Dir::Diag;
                    self.pending_idx = idx;
                }
            }
        }
    }

    fn finish_tx(&mut self, idx: usize) {
        self.offset_ms = self.clock_ms as i64 - self.events[idx].t as i64;
        self.tx_matched = 0;
        self.idle_ms = 0;
        self.cursor += 1;
        self.complete_event(idx);
    }

    fn do_write(&mut self, mut data: &[u8]) -> io::Result<()> {
        if self.closed {
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, "replay transport is closed"));
        }
        self.tx_log.extend_from_slice(data);
        let strict = match self.mode {
            ReplayMode::Passive => return Ok(()),
            ReplayMode::Interactive { strict_tx } => strict_tx,
        };

        while !data.is_empty() {
            let idx = self.cursor;
            if idx >= self.events.len() || self.events[idx].dir != Dir::Tx {
                if self.ignore_negotiation_writes && data.iter().all(|b| matches!(*b, 255 | 250..=254 | 0..=32)) {
                    return Ok(());
                }
                let next = match self.events.get(idx) {
                    Some(e) => format!("next fixture event #{idx} is {:?}", e.dir),
                    None => "fixture has no more events".to_string(),
                };
                let msg = format!("unexpected write of `{}`: {next}", escape_bytes(data));
                self.problems.push(msg.clone());
                return if strict { Err(io::Error::new(io::ErrorKind::InvalidData, msg)) } else { Ok(()) };
            }

            if self.events[idx].secret {
                // Content is a placeholder: accept anything up to and including the first CR/LF.
                match data.iter().position(|b| *b == b'\r' || *b == b'\n') {
                    Some(p) => {
                        // Telnet sends Enter as CR NUL: swallow the NUL written with the CR.
                        let skip = if data[p] == b'\r' && data.get(p + 1) == Some(&0) { 2 } else { 1 };
                        data = &data[p + skip..];
                        self.finish_tx(idx);
                    }
                    None => data = &[],
                }
                continue;
            }

            let total = self.events[idx].bytes.len();
            let n = (total - self.tx_matched).min(data.len());
            if strict {
                let expected = &self.events[idx].bytes[self.tx_matched..self.tx_matched + n];
                if expected != &data[..n] {
                    let msg = format!(
                        "tx event #{idx} mismatch at byte {}: expected `{}`, client wrote `{}`",
                        self.tx_matched,
                        escape_bytes(&self.events[idx].bytes),
                        escape_bytes(&data[..n])
                    );
                    self.problems.push(msg.clone());
                    return Err(io::Error::new(io::ErrorKind::InvalidData, msg));
                }
            }
            self.tx_matched += n;
            data = &data[n..];
            if self.tx_matched == total {
                self.finish_tx(idx);
            }
        }
        Ok(())
    }
}

impl Transport for ReplayTransport {
    fn caps(&self) -> Caps {
        self.caps
    }

    fn now_ms(&self) -> u64 {
        self.clock_ms
    }

    async fn read(&mut self, timeout: Duration) -> io::Result<ReadEvent> {
        self.do_read(timeout.as_millis() as u64)
    }

    async fn write_all(&mut self, data: &[u8]) -> io::Result<()> {
        self.do_write(data)
    }

    async fn resize(&mut self, cols: u16, rows: u16) -> io::Result<()> {
        self.resizes.push((cols, rows));
        Ok(())
    }

    async fn close(&mut self) -> io::Result<()> {
        self.closed = true;
        Ok(())
    }
}
