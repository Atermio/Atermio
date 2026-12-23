//! `DeviceSession`: the single-writer actor (Phase 3).
//!
//! ```text
//!   CommandSource ─▶┐                         ┌─▶ EventSink
//!                   │   DeviceSession<T,C,E>  │
//!   Transport.read ─▶ TelnetFilter ─▶ charset ─▶ ScreenEngine ─▶ Classifier
//!   Transport.write ◀── only this task writes: replies, keys, commands, answers
//! ```
//!
//! * **Runtime-free.** `run()` is a plain `async fn`. No `select!`: each loop turn drains the
//!   command source (non-blocking `try_recv(now_ms)`), then does one `Transport::read` with a
//!   short timeout (`poll_ms`). Commands therefore wait at most `poll_ms`. With
//!   `ReplayTransport` the clock is virtual, so tests are deterministic and instant.
//! * **Quiet points.** Classification happens only when nothing arrived or was written for
//!   `quiet_ms` (transport clock). Between quiet points committed lines are streamed out every
//!   `flush_ms` without classifying.
//! * **One command at a time** (`Run`). While one is active, user bytes (`SendRaw`) and later
//!   runs are queued; `Interrupt` preempts immediately.
//! * `Run` sequence: clear pending input (vendor chain, one step per quiet point) -> send line
//!   -> page automatically / ask the business layer (`NeedInput`) / wait -> done when a prompt
//!   is back after data arrived.
//! * Secrets: `Answer{secret:true}` is written but never copied into any event or log.

use std::collections::VecDeque;
use std::time::Duration;

use crate::charset::{Charset, CharsetDecoder};
use crate::classify::{Classifier, ScreenState};
use crate::engine::ScreenEngine;
use crate::profile::VendorProfile;
use crate::telnet::{encode_outgoing, TelnetConfig, TelnetFilter};
use crate::transport::{ReadEvent, Transport};

// ------------------------------------------------------------------ public types

#[derive(Debug, Clone)]
pub struct SessionConfig {
    /// Silence needed before classifying.
    pub quiet_ms: u64,
    /// Interval for streaming committed lines while output keeps flowing.
    pub flush_ms: u64,
    /// Read timeout per loop turn = command latency.
    pub poll_ms: u64,
    /// A run with no data for this long (not waiting for an answer) times out.
    pub idle_timeout_ms: u64,
    /// Hard cap for one run.
    pub total_timeout_ms: u64,
    /// After a clear step, wait at least this long for the device before trying the next step.
    pub clear_step_wait_ms: u64,
    pub max_capture_lines: usize,
    pub max_pages: u32,
    pub profile: VendorProfile,
    pub charset: Charset,
    /// `Some`: raw Telnet (IAC filter, CR NUL). `None`: SSH pty / serial.
    pub telnet: Option<TelnetConfig>,
    pub hostname_hint: Option<String>,
    pub rows: u16,
    pub cols: u16,
    /// Run the profile's paging-disable commands once the first prompt is reached.
    pub auto_disable_paging: bool,
    /// Stream raw UTF-8 bytes to the UI terminal emulator (after IAC & charset decoding).
    pub emit_raw: bool,
    /// Mid-session replay or known prompt: skip Starting phase, begin immediately in Ready phase.
    pub assume_ready: Option<String>,
    /// Settle window for non-Pager NeedInput before emitting (defaults to 0 for instant tests, 120 for real).
    pub ask_settle_ms: u64,
    /// Timeout for initial prompt arrival before failing with timeout.
    pub startup_timeout_ms: u64,
}

impl SessionConfig {
    pub fn new(profile: VendorProfile) -> Self {
        SessionConfig {
            quiet_ms: 40,
            flush_ms: 100,
            poll_ms: 20,
            idle_timeout_ms: 30_000,
            total_timeout_ms: 600_000,
            clear_step_wait_ms: 300,
            max_capture_lines: 200_000,
            max_pages: 20_000,
            profile,
            charset: Charset::Utf8,
            telnet: None,
            hostname_hint: None,
            rows: 50,
            cols: 200,
            auto_disable_paging: false,
            emit_raw: true,
            assume_ready: None,
            ask_settle_ms: 0,
            startup_timeout_ms: 30_000,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunOpts {
    /// Press the pager key automatically (AI channel). `false`: ask via `NeedInput`.
    pub auto_page: bool,
}

impl Default for RunOpts {
    fn default() -> Self {
        RunOpts { auto_page: true }
    }
}

/// Business layer -> session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    /// User keystrokes, passed through. Queued while a `Run` is active.
    SendRaw(Vec<u8>),
    /// AI channel command (single line, no CR/LF). `id` must not be 0 (0 = login).
    Run { id: u64, line: String, opts: RunOpts },
    /// Answer to `NeedInput`. `submit`: append Enter (`false` for single-key answers).
    /// Login questions before the first prompt use `id: 0`.
    Answer { id: u64, text: String, secret: bool, submit: bool },
    /// Ctrl-C now; aborts the active run.
    Interrupt,
    Resize { cols: u16, rows: u16 },
    Close,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Completed,
    TimedOut,
    Interrupted,
    /// The pending input could not be cleared; nothing was sent.
    ClearFailed,
    /// The line contained CR/LF.
    Rejected,
    PageLimit,
    Closed,
}

/// Session -> business layer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    /// Raw UTF-8 bytes for xterm.js (after Telnet IAC stripping and charset decoding).
    Raw(Vec<u8>),
    /// Newly committed output lines (streamed).
    Output(Vec<String>),
    /// Classifier result, only when it changed.
    State(ScreenState),
    Bell(u32),
    /// First prompt reached.
    Ready { prompt: String },
    /// The device wants input: answer with `Command::Answer { id, .. }`.
    NeedInput { id: u64, state: ScreenState },
    Done { id: u64, lines: Vec<String>, end_prompt: Option<String>, outcome: Outcome, truncated: bool },
    Diag(String),
    Closed(Option<String>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionEnd {
    Closed,
    Eof,
    Error(String),
    SinkGone,
}

pub enum Recv {
    Cmd(Command),
    Empty,
    /// No more commands will ever come: the session closes.
    Closed,
}

pub trait CommandSource {
    /// Non-blocking. `now_ms` is the transport clock (lets tests schedule commands in virtual time).
    fn try_recv(&mut self, now_ms: u64) -> Recv;
}

pub trait EventSink {
    /// `false`: the receiver is gone, the session stops.
    fn send(&mut self, event: Event) -> bool;
}

impl EventSink for Vec<Event> {
    fn send(&mut self, event: Event) -> bool {
        self.push(event);
        true
    }
}

/// Commands released at given virtual times (tests, scripts).
#[derive(Debug, Default)]
pub struct ScriptSource {
    pending: VecDeque<(u64, Command)>,
    close_when_empty: bool,
}

impl ScriptSource {
    pub fn new(cmds: impl IntoIterator<Item = (u64, Command)>) -> Self {
        let mut v: Vec<_> = cmds.into_iter().collect();
        v.sort_by_key(|c| c.0);
        ScriptSource { pending: v.into(), close_when_empty: false }
    }
    pub fn close_when_empty(mut self) -> Self {
        self.close_when_empty = true;
        self
    }
}

impl CommandSource for ScriptSource {
    fn try_recv(&mut self, now_ms: u64) -> Recv {
        match self.pending.front() {
            Some((t, _)) if *t <= now_ms => Recv::Cmd(self.pending.pop_front().expect("front").1),
            Some(_) => Recv::Empty,
            None if self.close_when_empty => Recv::Closed,
            None => Recv::Empty,
        }
    }
}

// ------------------------------------------------------------------ internals

type Flow = Result<(), SessionEnd>;

#[derive(Debug, Clone, PartialEq, Eq)]
enum Step {
    Clearing,
    Waiting,
    Awaiting,
}

#[derive(Debug)]
struct Active {
    id: u64,
    line: String,
    opts: RunOpts,
    internal: bool,
    step: Step,
    started: u64,
    last_progress: u64,
    step_at: u64,
    clear_idx: usize,
    wake_probes: u8,
    last_wake_at: u64,
    saw_data: bool,
    echo_done: bool,
    echo_matched: usize,
    echo_pending: Vec<String>,
    lines: Vec<String>,
    truncated: bool,
    pages: u32,
}

/// Strips an optional leading switch prompt (`<SW>`, `[SW-view]`, `Switch(config)#`, `Router>`)
/// from a trimmed command echo line.
fn strip_echo_prompt_prefix(trimmed: &str) -> &str {
    if trimmed.starts_with('<') {
        if let Some(i) = trimmed.find('>') {
            let inner = &trimmed[1..i];
            if !inner.is_empty() && !inner.contains(' ') {
                return trimmed[i + 1..].trim();
            }
        }
    } else if trimmed.starts_with('[') {
        if let Some(i) = trimmed.find(']') {
            let inner = &trimmed[1..i];
            if !inner.is_empty() && !inner.contains(' ') {
                return trimmed[i + 1..].trim();
            }
        }
    } else {
        for delim in ['#', '>'] {
            if let Some(i) = trimmed.find(delim) {
                let prefix = &trimmed[..i];
                if !prefix.is_empty() && !prefix.contains(' ') {
                    return trimmed[i + 1..].trim();
                }
            }
        }
    }
    trimmed
}

/// Consumes `chunk` as a prefix of `remaining`, tolerating wrap-boundary ASCII whitespace.
fn consume_echo_chunk(remaining: &str, chunk: &str) -> Option<usize> {
    if chunk.is_empty() || remaining.is_empty() {
        return None;
    }
    if remaining.starts_with(chunk) {
        return Some(chunk.len());
    }
    let rem_trimmed = remaining.trim_start();
    let ws = remaining.len() - rem_trimmed.len();
    if ws > 0 && rem_trimmed.starts_with(chunk) {
        return Some(ws + chunk.len());
    }
    None
}

/// Detects unsolicited console syslog / trap lines emitted asynchronously by Cisco IOS, Ruijie RGOS,
/// H3C Comware, or Huawei VRP switches (e.g. `*Mar  4 18:21:55.426: %LINEPROTO-5-UPDOWN: ...`,
/// `%SYS-5-CONFIG_I: ...`, `%%01IFNET/4/LINK_STATE(l): ...`).
/// Explicitly does NOT match CLI syntax errors such as `% Invalid input detected` (space after `%`).
fn is_unsolicited_syslog_line(line: &str) -> bool {
    let t = line.trim();
    if t.is_empty() {
        return false;
    }
    // Huawei / H3C double-percent syslog header (`%%01...`)
    if t.contains("%%") {
        return true;
    }
    // Cisco IOS / Ruijie RGOS standard `%FACILITY-SEV-MNEMONIC:` (e.g. `%LINEPROTO-5-UPDOWN:`)
    let bytes = t.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] == b'%' {
            let rest = &t[i + 1..];
            if let Some(colon) = rest.find(':') {
                let tag = &rest[..colon];
                if !tag.is_empty() && !tag.contains(' ') {
                    let mut parts = tag.split('-');
                    if let (Some(fac), Some(sev), Some(mnem)) = (parts.next(), parts.next(), parts.next()) {
                        if fac.len() >= 2
                            && fac.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                            && sev.len() == 1
                            && sev.chars().all(|c| ('0'..='7').contains(&c))
                            && mnem.len() >= 2
                        {
                            return true;
                        }
                    }
                }
            }
        }
    }
    // H3C Comware timestamped syslog (`%Jan  1 00:01:23:456 2026 Host IFNET/3/PHY_UPDOWN:`)
    if (t.starts_with('%') || t.starts_with('#')) && t.contains('/') && t.contains(':') {
        if let Some(second) = t.chars().nth(1) {
            if second.is_ascii_alphabetic() {
                return true;
            }
        }
    }
    false
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Starting,
    Ready,
}

const INTERNAL_ID_BASE: u64 = u64::MAX - 1000;

pub struct DeviceSession<T: Transport, C: CommandSource, E: EventSink> {
    t: T,
    cmds: C,
    ev: E,
    cfg: SessionConfig,
    tel: Option<TelnetFilter>,
    dec: CharsetDecoder,
    eng: ScreenEngine,
    cls: Classifier,
    phase: Phase,
    active: Option<Active>,
    run_q: VecDeque<(u64, String, RunOpts, bool)>,
    raw_q: VecDeque<Vec<u8>>,
    dirty: bool,
    want_eval: bool,
    last_touch: u64,
    last_flush: u64,
    last_state: Option<ScreenState>,
    internal_seq: u64,
    cmds_closed: bool,
    need_input_settle: Option<(ScreenState, u64)>,
    sent_startup_wakeup: bool,
}

impl<T: Transport, C: CommandSource, E: EventSink> DeviceSession<T, C, E> {
    pub fn new(t: T, cmds: C, ev: E, cfg: SessionConfig) -> Self {
        let mut cls = Classifier::new();
        if let Some(h) = &cfg.hostname_hint {
            cls.seed_hostname(h);
        }
        let (phase, last_state) = if let Some(p) = &cfg.assume_ready {
            cls.seed_hostname(p.trim_matches(['<', '>', '[', ']', '#', '$', '%']));
            (Phase::Ready, Some(ScreenState::Prompt { prompt: p.clone(), learned: true }))
        } else {
            (Phase::Starting, None)
        };
        DeviceSession {
            tel: cfg.telnet.clone().map(TelnetFilter::new),
            dec: CharsetDecoder::new(cfg.charset),
            eng: ScreenEngine::new(cfg.rows, cfg.cols),
            cls,
            t,
            cmds,
            ev,
            cfg,
            phase,
            active: None,
            run_q: VecDeque::new(),
            raw_q: VecDeque::new(),
            dirty: false,
            want_eval: false,
            last_touch: 0,
            last_flush: 0,
            last_state,
            internal_seq: 0,
            cmds_closed: false,
            need_input_settle: None,
            sent_startup_wakeup: false,
        }
    }

    pub fn into_parts(self) -> (T, C, E) {
        (self.t, self.cmds, self.ev)
    }

    pub fn events(&self) -> &E {
        &self.ev
    }

    pub fn screen(&self) -> crate::engine::Snapshot {
        self.eng.snapshot()
    }

    pub fn state(&self) -> Option<&ScreenState> {
        self.last_state.as_ref()
    }

    /// Drive the session until it ends.
    pub async fn run(&mut self) -> SessionEnd {
        match self.run_inner().await {
            Ok(()) => SessionEnd::Closed,
            Err(end) => end,
        }
    }

    async fn run_inner(&mut self) -> Flow {
        loop {
            let now = self.t.now_ms();
            loop {
                match self.cmds.try_recv(now) {
                    Recv::Cmd(c) => self.on_command(c).await?,
                    Recv::Empty => break,
                    Recv::Closed => {
                        self.cmds_closed = true;
                        break;
                    }
                }
            }
            if self.cmds_closed {
                return self.close().await;
            }
            self.pump();

            match self.t.read(Duration::from_millis(self.cfg.poll_ms.max(1))).await {
                Ok(ReadEvent::Data(d)) => self.on_data(&d).await?,
                Ok(ReadEvent::Diag(d)) => {
                    let s = String::from_utf8_lossy(&d).trim_end().to_string();
                    self.emit(Event::Diag(s))?;
                }
                Ok(ReadEvent::Timeout) => {}
                Ok(ReadEvent::Eof) => return self.on_eof().await,
                Err(e) => return self.fail(format!("read: {e}")).await,
            }
            self.tick().await?;
        }
    }

    // -------------------------------------------------------------- plumbing

    fn emit(&mut self, e: Event) -> Flow {
        if self.ev.send(e) {
            Ok(())
        } else {
            Err(SessionEnd::SinkGone)
        }
    }

    fn touch(&mut self) {
        self.last_touch = self.t.now_ms();
    }

    /// Write bytes exactly as given.
    async fn wire(&mut self, bytes: &[u8]) -> Flow {
        if bytes.is_empty() {
            return Ok(());
        }
        match self.t.write_all(bytes).await {
            Ok(()) => Ok(()),
            Err(e) => self.fail(format!("write: {e}")).await,
        }
    }

    /// Write application bytes (Telnet-encoded when needed) and restart the quiet window.
    async fn send(&mut self, bytes: &[u8]) -> Flow {
        let out = if self.tel.is_some() { encode_outgoing(bytes) } else { bytes.to_vec() };
        self.wire(&out).await?;
        self.touch();
        Ok(())
    }

    async fn fail(&mut self, msg: String) -> Flow {
        self.finish_active(Outcome::Closed)?;
        let _ = self.emit(Event::Closed(Some(msg.clone())));
        Err(SessionEnd::Error(msg))
    }

    async fn close(&mut self) -> Flow {
        self.finish_active(Outcome::Closed)?;
        let _ = self.t.close().await;
        self.emit(Event::Closed(None))?;
        Err(SessionEnd::Closed)
    }

    async fn on_eof(&mut self) -> Flow {
        // Nothing more will arrive: what is on screen is final, so evaluate it now instead of
        // waiting for a quiet window that cannot elapse (e.g. a prompt followed by close).
        if self.dirty || self.want_eval {
            self.evaluate().await?;
        }
        self.flush_output()?;
        self.finish_active(Outcome::Closed)?;
        self.emit(Event::Closed(None))?;
        Err(SessionEnd::Eof)
    }

    // -------------------------------------------------------------- commands

    async fn on_command(&mut self, c: Command) -> Flow {
        let now = self.t.now_ms();
        match c {
            Command::SendRaw(b) => {
                if self.active.is_some() {
                    self.raw_q.push_back(b);
                } else {
                    self.send(&b).await?;
                }
            }
            Command::Run { id, line, opts } => {
                if id == 0 || line.contains(['\r', '\n']) {
                    self.emit(Event::Done { id, lines: vec![], end_prompt: None, outcome: Outcome::Rejected, truncated: false })?;
                } else {
                    self.run_q.push_back((id, line, opts, false));
                }
            }
            Command::Answer { id, text, secret, submit } => {
                let awaiting = matches!(&self.active, Some(a) if a.id == id && a.step == Step::Awaiting);
                if self.phase == Phase::Starting && id == 0 || awaiting {
                    let mut b = text.into_bytes();
                    if submit {
                        b.extend_from_slice(&self.cfg.profile.enter);
                    }
                    self.send(&b).await?;
                    if let Some(a) = self.active.as_mut().filter(|_| awaiting) {
                        a.step = Step::Waiting;
                        a.saw_data = false;
                        a.last_progress = now;
                    }
                    let _ = secret; // never stored or echoed in events
                } else {
                    self.emit(Event::Diag(format!("answer for id {id} ignored: nothing is waiting for it")))?;
                }
            }
            Command::Interrupt => {
                self.send(&[0x03]).await?;
                self.finish_active(Outcome::Interrupted)?;
                self.want_eval = true;
            }
            Command::Resize { cols, rows } => {
                self.eng.resize(rows, cols);
                if let Some(tel) = self.tel.as_mut() {
                    let b = tel.set_window(cols, rows);
                    self.wire(&b).await?;
                }
                if self.t.caps().resize {
                    if let Err(e) = self.t.resize(cols, rows).await {
                        self.emit(Event::Diag(format!("resize: {e}")))?;
                    }
                }
            }
            Command::Close => return self.close().await,
        }
        Ok(())
    }

    /// Start the next queued run when the session is idle.
    fn pump(&mut self) {
        if self.phase != Phase::Ready || self.active.is_some() {
            return;
        }
        if let Some((id, line, opts, internal)) = self.run_q.pop_front() {
            let now = self.t.now_ms();
            self.active = Some(Active {
                id,
                line,
                opts,
                internal,
                step: Step::Clearing,
                started: now,
                last_progress: now,
                step_at: now,
                clear_idx: 0,
                wake_probes: 0,
                last_wake_at: 0,
                saw_data: false,
                echo_done: false,
                echo_matched: 0,
                echo_pending: Vec::new(),
                lines: Vec::new(),
                truncated: false,
                pages: 0,
            });
            self.want_eval = true;
        }
    }

    fn finish_active(&mut self, outcome: Outcome) -> Flow {
        let Some(mut a) = self.active.take() else { return Ok(()) };
        if !a.echo_pending.is_empty() {
            let pending = std::mem::take(&mut a.echo_pending);
            for l in &pending {
                if a.lines.len() < self.cfg.max_capture_lines {
                    a.lines.push(l.clone());
                } else {
                    a.truncated = true;
                }
            }
            if !a.internal {
                self.emit(Event::Output(pending))?;
            }
        }
        let end_prompt = self.last_state.as_ref().and_then(|s| s.prompt()).map(str::to_string);
        if a.internal {
            let head: Vec<_> = a.lines.iter().take(3).cloned().collect();
            self.emit(Event::Diag(format!("`{}` -> {:?} {:?}", a.line, outcome, head)))?;
        } else {
            self.emit(Event::Done { id: a.id, lines: a.lines, end_prompt, outcome, truncated: a.truncated })?;
        }
        Ok(())
    }

    /// After a run ends: release queued user keystrokes.
    async fn after_run(&mut self) -> Flow {
        while let Some(b) = self.raw_q.pop_front() {
            self.send(&b).await?;
        }
        Ok(())
    }

    // -------------------------------------------------------------- data path

    async fn on_data(&mut self, raw: &[u8]) -> Flow {
        let decoded_in = match self.tel.as_mut() {
            Some(tel) => {
                let o = tel.feed(raw);
                if !o.replies.is_empty() {
                    self.wire(&o.replies).await?; // negotiation answers: never to the screen
                }
                o.data
            }
            None => raw.to_vec(),
        };
        let utf8 = self.dec.decode(&decoded_in);
        if utf8.is_empty() {
            // Pure Telnet IAC negotiation / keepalive frames carry zero visible bytes;
            // do not mark the screen dirty or trigger spurious re-evaluation while awaiting input.
            return Ok(());
        }
        if self.cfg.emit_raw {
            self.emit(Event::Raw(utf8.clone()))?;
        }
        self.eng.feed(&utf8);
        let now = self.t.now_ms();
        self.dirty = true;
        self.last_touch = now;
        if let Some(a) = self.active.as_mut() {
            a.last_progress = now;
            if a.step == Step::Waiting {
                a.saw_data = true;
            }
        }
        Ok(())
    }

    fn flush_output(&mut self) -> Flow {
        self.last_flush = self.t.now_ms();
        let mut lines = self.eng.drain_committed();
        if lines.is_empty() {
            return Ok(());
        }
        if let Some(a) = self.active.as_mut() {
            if matches!(a.step, Step::Waiting | Step::Awaiting) {
                if !a.echo_done {
                    let cmd = a.line.trim().to_string();
                    if cmd.is_empty() {
                        a.echo_done = true;
                    } else {
                        let mut emitted: Vec<String> = Vec::with_capacity(lines.len());
                        for l in lines {
                            if a.echo_done {
                                emitted.push(l);
                                continue;
                            }
                            let trimmed = l.trim();
                            if a.echo_matched == 0 {
                                let body = strip_echo_prompt_prefix(trimmed);
                                let single_match = l.trim_end().ends_with(&cmd)
                                    || body == cmd
                                    || body
                                        .strip_prefix('$')
                                        .is_some_and(|t| t.trim_end().len() >= 12 && cmd.ends_with(t.trim_end()));
                                if single_match {
                                    a.echo_done = true;
                                    continue;
                                }
                                if let Some(consumed) = consume_echo_chunk(&cmd, body) {
                                    if consumed < cmd.len() {
                                        a.echo_matched = consumed;
                                        a.echo_pending.push(l);
                                        continue;
                                    }
                                    a.echo_done = true;
                                    continue;
                                }
                                a.echo_done = true;
                                emitted.push(l);
                            } else {
                                let remaining = &cmd[a.echo_matched..];
                                if let Some(consumed) = consume_echo_chunk(remaining, trimmed) {
                                    a.echo_matched += consumed;
                                    if cmd[a.echo_matched..].trim().is_empty() {
                                        a.echo_pending.clear();
                                        a.echo_done = true;
                                        continue;
                                    }
                                    if a.echo_pending.len() < 11 {
                                        a.echo_pending.push(l);
                                        continue;
                                    }
                                }
                                emitted.append(&mut a.echo_pending);
                                a.echo_matched = 0;
                                a.echo_done = true;
                                emitted.push(l);
                            }
                        }
                        lines = emitted;
                    }
                }
                for l in &lines {
                    if a.lines.len() < self.cfg.max_capture_lines {
                        a.lines.push(l.clone());
                    } else {
                        a.truncated = true;
                    }
                }
            }
        }
        if lines.is_empty() {
            return Ok(());
        }
        self.emit(Event::Output(lines))
    }

    // -------------------------------------------------------------- timers

    async fn tick(&mut self) -> Flow {
        let now = self.t.now_ms();
        if self.dirty && now.saturating_sub(self.last_flush) >= self.cfg.flush_ms {
            self.flush_output()?;
        }
        if (self.dirty || self.want_eval) && now.saturating_sub(self.last_touch) >= self.cfg.quiet_ms {
            self.evaluate().await?;
        }
        if self.phase == Phase::Starting
            && self.tel.is_none()
            && !self.run_q.is_empty()
            && !self.sent_startup_wakeup
            && !self.dirty
            && !self.want_eval
            && self.need_input_settle.is_none()
            && now >= self.cfg.quiet_ms.saturating_mul(3)
            && now.saturating_sub(self.last_touch) >= self.cfg.quiet_ms.saturating_mul(3)
            && !matches!(
                self.last_state,
                Some(
                    ScreenState::Login { .. }
                        | ScreenState::Password { .. }
                        | ScreenState::Confirm { .. }
                        | ScreenState::Input { .. }
                )
            )
        {
            self.sent_startup_wakeup = true;
            let enter = self.cfg.profile.enter.clone();
            self.send(&enter).await?;
        }
        if self.phase == Phase::Starting && now >= self.cfg.startup_timeout_ms {
            return self.fail(format!("startup timed out after {} ms waiting for first prompt", self.cfg.startup_timeout_ms)).await;
        }
        let timed_out = match &self.active {
            Some(a) if a.step != Step::Awaiting => {
                now.saturating_sub(a.last_progress) >= self.cfg.idle_timeout_ms || now.saturating_sub(a.started) >= self.cfg.total_timeout_ms
            }
            _ => false,
        };
        if timed_out {
            self.send(&[0x03]).await?; // leave the device in a known state
            self.finish_active(Outcome::TimedOut)?;
            self.after_run().await?;
        }
        Ok(())
    }

    // -------------------------------------------------------------- quiet point

    async fn evaluate(&mut self) -> Flow {
        let activity = std::mem::take(&mut self.dirty);
        self.want_eval = false;
        self.flush_output()?;
        let bells = self.eng.take_bells();
        if bells > 0 {
            self.emit(Event::Bell(bells))?;
        }
        let snap = self.eng.snapshot();
        let st = self.cls.observe(&snap, activity);
        let changed = self.last_state.as_ref() != Some(&st);
        let re_emitted_after_rx = activity
            && matches!(
                st,
                ScreenState::Prompt { .. }
                    | ScreenState::PromptWithInput { .. }
                    | ScreenState::Pager
            );
        if changed || re_emitted_after_rx {
            self.last_state = Some(st.clone());
            self.emit(Event::State(st.clone()))?;
        }
        match self.phase {
            Phase::Starting => self.eval_starting(st, changed),
            Phase::Ready => self.eval_ready(st, activity).await,
        }
    }

    fn eval_starting(&mut self, st: ScreenState, changed: bool) -> Flow {
        match &st {
            ScreenState::Prompt { prompt, .. } => {
                self.phase = Phase::Ready;
                self.emit(Event::Ready { prompt: prompt.clone() })?;
                if self.cfg.auto_disable_paging {
                    for cmd in self.cfg.profile.paging_disable.clone().into_iter().rev() {
                        self.internal_seq += 1;
                        self.run_q.push_front((INTERNAL_ID_BASE + self.internal_seq, cmd, RunOpts::default(), true));
                    }
                }
            }
            ScreenState::Login { .. }
            | ScreenState::Password { .. }
            | ScreenState::Confirm { .. }
            | ScreenState::Input { .. }
            | ScreenState::AnyKey
                if changed =>
            {
                self.emit(Event::NeedInput { id: 0, state: st })?;
            }
            _ => {}
        }
        Ok(())
    }

    async fn eval_ready(&mut self, st: ScreenState, activity: bool) -> Flow {
        let Some(step) = self.active.as_ref().map(|a| a.step.clone()) else { return Ok(()) };
        match step {
            Step::Clearing => self.eval_clearing(st, activity).await,
            Step::Waiting => self.eval_waiting(st).await,
            Step::Awaiting => Ok(()),
        }
    }

    async fn eval_clearing(&mut self, st: ScreenState, activity: bool) -> Flow {
        let now = self.t.now_ms();
        match st {
            ScreenState::Prompt { .. } => {
                // Discard any residual screen lines from pre-command probes or raw keystrokes
                let _ = self.eng.drain_committed();
                let (line, id) = {
                    let a = self.active.as_ref().expect("active");
                    (a.line.clone(), a.id)
                };
                let _ = id;
                let mut b = line.into_bytes();
                b.extend_from_slice(&self.cfg.profile.enter);
                self.send(&b).await?;
                if let Some(a) = self.active.as_mut() {
                    a.step = Step::Waiting;
                    a.saw_data = false;
                    a.last_progress = now;
                }
            }
            ScreenState::PromptWithInput { input, .. } => {
                let (idx, step_at) = {
                    let a = self.active.as_ref().expect("active");
                    (a.clear_idx, a.step_at)
                };
                if idx > 0 && !activity && now.saturating_sub(step_at) < self.cfg.clear_step_wait_ms {
                    self.want_eval = true; // the device may still be answering the previous step
                    return Ok(());
                }
                // If an unsolicited console syslog was printed directly onto the prompt line without
                // a leading CR/LF (e.g. `Switch(config)#*Mar 4 ...: %LINEPROTO-5-UPDOWN: ...`),
                // it is NOT in the CLI input buffer: send a harmless Enter to repaint the prompt
                // rather than backspaces / Ctrl-C (which would exit Cisco config mode!).
                if is_unsolicited_syslog_line(input.trim()) && idx < 3 {
                    let enter = self.cfg.profile.enter.clone();
                    self.send(&enter).await?;
                    if let Some(a) = self.active.as_mut() {
                        a.clear_idx += 1;
                        a.step_at = now;
                        a.last_progress = now;
                    }
                    self.want_eval = true;
                    return Ok(());
                }
                let Some(step) = self.cfg.profile.clear.get(idx).cloned() else {
                    self.finish_active(Outcome::ClearFailed)?;
                    return self.after_run().await;
                };
                let bytes = self.cfg.profile.clear_bytes(&step, &input);
                self.send(&bytes).await?;
                if let Some(a) = self.active.as_mut() {
                    a.clear_idx += 1;
                    a.step_at = now;
                }
                self.want_eval = true;
            }
            ScreenState::Pager => {
                let quit = self.cfg.profile.pager.quit.clone();
                self.send(&quit).await?;
                self.want_eval = true;
            }
            ScreenState::AnyKey => {
                let (idx, step_at) = {
                    let a = self.active.as_ref().expect("active");
                    (a.clear_idx, a.step_at)
                };
                if idx > 0 && !activity && now.saturating_sub(step_at) < self.cfg.clear_step_wait_ms {
                    self.want_eval = true;
                    return Ok(());
                }
                let enter = self.cfg.profile.enter.clone();
                self.send(&enter).await?;
                if let Some(a) = self.active.as_mut() {
                    a.clear_idx += 1;
                    a.step_at = now;
                }
                self.want_eval = true;
            }
            ScreenState::Unknown { .. } => {
                // On serial/telnet consoles without `logging synchronous`, unsolicited syslog lines
                // (e.g. `*Mar 4 ...: %LINEPROTO-5-UPDOWN: ...\r\n`) leave the cursor on a blank line
                // (`Unknown`), without reprinting `Switch(config)#`. Once the line is quiet, send a
                // harmless bare Enter to repaint the active prompt without altering CLI view!
                if activity {
                    self.want_eval = true;
                    return Ok(());
                }
                let (idx, step_at) = {
                    let a = self.active.as_ref().expect("active");
                    (a.clear_idx, a.step_at)
                };
                if idx == 0 || (idx < 3 && now.saturating_sub(step_at) >= self.cfg.clear_step_wait_ms) {
                    let enter = self.cfg.profile.enter.clone();
                    self.send(&enter).await?;
                    if let Some(a) = self.active.as_mut() {
                        a.clear_idx += 1;
                        a.step_at = now;
                        a.last_progress = now;
                    }
                    self.want_eval = true;
                } else if idx < 3 {
                    self.want_eval = true;
                }
            }
            _ => {} // login/confirm/password or other state: wait for next quiet point
        }
        Ok(())
    }

    async fn eval_waiting(&mut self, st: ScreenState) -> Flow {
        let now = self.t.now_ms();
        // A bare prompt only means "done" after the device reacted: data arrived since the
        // send AND the command's echo line was committed (or a tentative echo prefix was buffered
        // and the device already returned to its prompt). Otherwise the prompt on screen is
        // the OLD one (slow device, stray BEL, keepalive).
        let (id, auto_page, reacted) = {
            let a = self.active.as_ref().expect("active");
            (a.id, a.opts.auto_page, a.saw_data && (a.echo_done || !a.echo_pending.is_empty()))
        };
        match st {
            ScreenState::Pager if auto_page => {
                let (pages, over) = {
                    let a = self.active.as_mut().expect("active");
                    a.pages += 1;
                    (a.pages, a.pages > self.cfg.max_pages)
                };
                let _ = pages;
                if over {
                    let quit = self.cfg.profile.pager.quit.clone();
                    self.send(&quit).await?;
                    self.finish_active(Outcome::PageLimit)?;
                    return self.after_run().await;
                }
                let next = self.cfg.profile.pager.next.clone();
                self.send(&next).await?;
                if let Some(a) = self.active.as_mut() {
                    a.last_progress = now;
                }
            }
            s @ (ScreenState::Confirm { .. }
            | ScreenState::Input { .. }
            | ScreenState::Login { .. }
            | ScreenState::Password { .. }
            | ScreenState::AnyKey
            | ScreenState::FullScreen) => {
                if self.cfg.ask_settle_ms > 0 {
                    match &self.need_input_settle {
                        Some((cand, at)) if cand == &s => {
                            if now.saturating_sub(*at) < self.cfg.ask_settle_ms {
                                self.want_eval = true;
                                return Ok(());
                            }
                            self.need_input_settle = None;
                        }
                        _ => {
                            self.need_input_settle = Some((s, now));
                            self.want_eval = true;
                            return Ok(());
                        }
                    }
                }
                if let Some(a) = self.active.as_mut() {
                    a.step = Step::Awaiting;
                }
                self.emit(Event::NeedInput { id, state: s })?;
            }
            s @ ScreenState::Pager => {
                if let Some(a) = self.active.as_mut() {
                    a.step = Step::Awaiting;
                }
                self.emit(Event::NeedInput { id, state: s })?;
            }
            ScreenState::Prompt { .. } if reacted => {
                self.finish_active(Outcome::Completed)?;
                self.after_run().await?;
            }
            ScreenState::Unknown { ref line } if reacted && line.trim().is_empty() => {
                // If an unsolicited console syslog arrived immediately after the command finished
                // (pushing the prompt off the cursor line onto a blank line before `quiet_ms`),
                // gently nudge the console with a single Enter after 250ms quiet to recover the prompt.
                let (ended_with_syslog, probes, last_wake) = {
                    let a = self.active.as_ref().expect("active");
                    let last_non_empty = a.lines.iter().rev().find(|l| !l.trim().is_empty());
                    let is_sys = last_non_empty.is_some_and(|l| is_unsolicited_syslog_line(l));
                    (is_sys, a.wake_probes, a.last_wake_at)
                };
                if ended_with_syslog && probes < 2 {
                    if now.saturating_sub(self.last_touch) >= 250
                        && (probes == 0 || now.saturating_sub(last_wake) >= self.cfg.clear_step_wait_ms)
                    {
                        let enter = self.cfg.profile.enter.clone();
                        self.send(&enter).await?;
                        if let Some(a) = self.active.as_mut() {
                            a.wake_probes += 1;
                            a.last_wake_at = now;
                            a.last_progress = now;
                        }
                    }
                    self.want_eval = true;
                }
            }
            _ => {}
        }
        Ok(())
    }
}
