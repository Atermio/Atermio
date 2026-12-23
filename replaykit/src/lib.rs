//! Phase 1 test foundation: `Transport` abstraction, fixture format, replay and recording.
//!
//! Layering (bottom to top):
//!
//! ```text
//!   real I/O (TcpStream / ssh child / serial)  or  ReplayTransport
//!        │  raw bytes, exactly as on the wire (IAC NOT yet stripped)
//!   Transport  ← recording point (RecordingTransport)
//!        │
//!   protocol layer (Telnet IAC state machine, GBK/UTF-8 decoder)   [Phase 2]
//!        │
//!   screen engine (vt100 grid) + classify()                        [Phase 2]
//!        │
//!   DeviceSession actor (state machine)                            [Phase 3]
//! ```

pub mod charset;
pub mod chunking;
pub mod engine;
pub mod fixture;
pub mod profile;
pub mod session;
pub mod recorder;
pub mod classify;
pub mod replay;
pub mod telnet;
pub mod testutil;
pub mod transport;

pub use chunking::ChunkSpec;
pub use classify::{Classifier, ScreenState};
pub use telnet::{TelnetConfig, TelnetFilter};
pub use engine::{Diagnostics, ScreenEngine, Snapshot};
pub use fixture::{Dir, Event, Expect, Fixture, FixtureError, Meta};
pub use recorder::RecordingTransport;
pub use replay::{Checkpoint, ReplayMode, ReplayReport, ReplayTransport};
pub use transport::{Caps, ReadEvent, Transport};

/// Render bytes as an escaped ASCII string for error messages (`\r`, `\x1b`, ...).
pub fn escape_bytes(data: &[u8]) -> String {
    data.iter()
        .flat_map(|b| std::ascii::escape_default(*b))
        .map(char::from)
        .collect()
}
