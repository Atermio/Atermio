//! `RecordingTransport`: wraps any transport and records the traffic as a `Fixture`.
//! This is how real-device captures get made: connect with the wrapper in place, do the
//! scenario, then `into_fixture`. Call `Fixture::redact_literals` before committing.
//!
//! Accuracy note: timestamps are taken when `read` returns. For tight timing, the real
//! transport should stamp arrival time in its I/O thread; the quiet-period logic
//! only needs ~10 ms accuracy.

use std::io;
use std::time::Duration;

use crate::fixture::{Dir, Event, Fixture, Meta, Setup};
use crate::transport::{Caps, ReadEvent, Transport};

pub struct RecordingTransport<T: Transport> {
    inner: T,
    events: Vec<Event>,
    secret_next: bool,
    resizes: Vec<(u16, u16)>,
}

impl<T: Transport> RecordingTransport<T> {
    pub fn new(inner: T) -> Self {
        RecordingTransport { inner, events: Vec::new(), secret_next: false, resizes: Vec::new() }
    }

    /// The next `write_all` is a password / secret: its bytes are replaced by
    /// `<secret>` plus the original trailing CR/LF and flagged `secret: true`.
    /// Call this BEFORE writing the password.
    pub fn mark_next_write_secret(&mut self) {
        self.secret_next = true;
    }

    pub fn events(&self) -> &[Event] {
        &self.events
    }

    pub fn resizes(&self) -> &[(u16, u16)] {
        &self.resizes
    }

    pub fn into_inner(self) -> T {
        self.inner
    }

    pub fn into_fixture(self, id: impl Into<String>, meta: Meta) -> Fixture {
        Fixture {
            schema: crate::fixture::SCHEMA_VERSION,
            id: id.into(),
            meta,
            setup: Setup::default(),
            events: self.events,
            final_expect: None,
            chunking: Vec::new(),
        }
    }
}

impl<T: Transport> Transport for RecordingTransport<T> {
    fn caps(&self) -> Caps {
        self.inner.caps()
    }

    fn now_ms(&self) -> u64 {
        self.inner.now_ms()
    }

    async fn read(&mut self, timeout: Duration) -> io::Result<ReadEvent> {
        let ev = self.inner.read(timeout).await?;
        let t = self.inner.now_ms();
        match &ev {
            ReadEvent::Data(b) => self.events.push(Event::from_bytes(t, Dir::Rx, b)),
            ReadEvent::Diag(b) => self.events.push(Event::from_bytes(t, Dir::Diag, b)),
            ReadEvent::Timeout | ReadEvent::Eof => {}
        }
        Ok(ev)
    }

    async fn write_all(&mut self, data: &[u8]) -> io::Result<()> {
        self.inner.write_all(data).await?;
        let t = self.inner.now_ms();
        if std::mem::take(&mut self.secret_next) {
            let mut placeholder = b"<secret>".to_vec();
            let tail: Vec<u8> = data
                .iter()
                .rev()
                .take_while(|b| **b == b'\r' || **b == b'\n')
                .copied()
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect();
            if tail.is_empty() {
                placeholder.push(b'\r');
            } else {
                placeholder.extend(tail);
            }
            let mut ev = Event::from_bytes(t, Dir::Tx, &placeholder);
            ev.secret = true;
            self.events.push(ev);
        } else {
            self.events.push(Event::from_bytes(t, Dir::Tx, data));
        }
        Ok(())
    }

    async fn resize(&mut self, cols: u16, rows: u16) -> io::Result<()> {
        self.inner.resize(cols, rows).await?;
        self.resizes.push((cols, rows));
        Ok(())
    }

    async fn close(&mut self) -> io::Result<()> {
        self.inner.close().await
    }
}
