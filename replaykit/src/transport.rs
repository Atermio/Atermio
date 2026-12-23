use std::future::Future;
use std::io;
use std::time::Duration;

/// What a single `read` call produced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadEvent {
    /// Bytes from the device's main stream, exactly as received: before Telnet IAC
    /// stripping and before any text decoding. Chunk boundaries are arbitrary (TCP
    /// does not preserve them), so consumers must never assume a chunk is a line.
    Data(Vec<u8>),
    /// Out-of-band diagnostics that must never reach the screen model, e.g. the
    /// stderr of a local `ssh` child process (auth failures, host-key warnings).
    Diag(Vec<u8>),
    /// Nothing arrived within the timeout.
    Timeout,
    /// The peer closed the connection (or the child exited).
    Eof,
}

/// Static capabilities, so upper layers can degrade instead of guessing.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Caps {
    /// `resize` really changes the remote window size.
    /// `false` for `ssh -tt` with piped stdin (no local PTY): only `COLUMNS` tricks remain.
    pub resize: bool,
    /// A separate exec channel exists (OpenSSH multiplexing / russh). Telnet and serial: `false`.
    pub exec_channel: bool,
}

/// Byte transport to one device session.
///
/// Design decisions:
///
/// * **Async, generic (not `dyn`).** The Phase 3 actor must `select!` between "user
///   intent channel" and "transport read"; native `async fn` in traits needs no
///   `async_trait` and no allocation. For the Tauri state map use enum dispatch
///   (`enum AnyTransport { Telnet(..), SshPty(..), Serial(..), Replay(..) }`) that
///   forwards every method, rather than `Box<dyn Transport>`.
/// * **The transport owns the clock.** `now_ms` is a monotonic millisecond counter.
///   Real transports use `Instant`; `ReplayTransport` uses a virtual clock that only
///   advances through `read` timeouts and recorded delays. All "quiet for ~40 ms"
///   logic must therefore read `now_ms()` and never `std::time::Instant::now()` or
///   `sleep`, otherwise replay tests become slow and flaky.
/// * **`read` is cancel-safe**: if the returned future is dropped before it
///   completes, no bytes are lost (required for `select!`).
/// * **`write_all` flushes**; when it returns `Ok` the bytes are handed to the OS.
///
/// Blocking implementations (today's `TcpStream` + `set_read_timeout`) can implement
/// this with `tokio::task::spawn_blocking`, or be replaced by tokio's `TcpStream`.
pub trait Transport: Send {
    fn caps(&self) -> Caps;

    /// Monotonic milliseconds since the session started.
    fn now_ms(&self) -> u64;

    /// Wait up to `timeout` for bytes.
    fn read(
        &mut self,
        timeout: Duration,
    ) -> impl Future<Output = io::Result<ReadEvent>> + Send;

    fn write_all(&mut self, data: &[u8]) -> impl Future<Output = io::Result<()>> + Send;

    /// Change the remote window size. Returns `Ok(())` (a no-op) when
    /// `caps().resize` is `false`; callers check the capability if they care.
    fn resize(&mut self, cols: u16, rows: u16) -> impl Future<Output = io::Result<()>> + Send;

    fn close(&mut self) -> impl Future<Output = io::Result<()>> + Send;
}
