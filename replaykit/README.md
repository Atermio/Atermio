# replaykit: Phase 1 test foundation

`Transport` trait + fixture format + `ReplayTransport` + `RecordingTransport`.
Does **not** change any existing behaviour: it only adds the ability to replay and record.

Verified: `cargo test` (22 tests) and `cargo clippy --all-targets` clean on rustc 1.97.
`rust-version = "1.75"` (needed for `async fn` in traits) is declared but not tested on 1.75.

## Files

| File | Purpose |
|---|---|
| `src/transport.rs` | `Transport` trait, `ReadEvent`, `Caps` |
| `src/fixture.rs` | serde structs for schema 1, hex helpers, validation, `redact_literals` |
| `src/chunking.rs` | `ChunkSpec`: recorded / bytewise / random:seed:max / split_at_cr_lf / split_at_esc / split_at_iac |
| `src/replay.rs` | `ReplayTransport` (Passive and Interactive), virtual clock, checkpoints, report |
| `src/recorder.rs` | `RecordingTransport<T>` wraps a real transport and writes a `Fixture` |
| `tests/` | 22 tests + 5 sample fixtures (all `synthetic: true`) |

## Decisions worth knowing

* **Async, generic, no `dyn`.** The Phase 3 actor needs `select!` over (user intent, transport read). Use enum dispatch for the Tauri state map.
* **The transport owns the clock.** Quiet-period logic reads `now_ms()`; never `Instant::now()` / `sleep`. In replay the clock is virtual, so a 20-minute session replays in microseconds.
* **Record raw bytes below the Telnet IAC filter and the decoder.** Otherwise the protocol layer is never tested.
* **`Diag` stream** exists because `ssh -tt` child stderr must never reach the screen (today it is mixed into `line_tx` with a magic prefix).
* **`Caps.resize`**: `false` for the current `ssh -tt` + piped stdin (no local PTY). Only `COLUMNS` tricks remain.

## Replay modes

* `Passive`: rx/diag delivered by recorded time, tx skipped, any writes accepted and logged. For testing the **receive path** (screen engine, classify, shadow comparison vs the old parser). A new implementation may send different keys than the recording and still pass.
* `Interactive { strict_tx }`: an rx that follows a tx is released only after the client wrote that tx; relative delay is preserved (`effective_t = t + (write_time - t_tx)`). For testing the **state machine**. `strict_tx` compares bytes; tx may arrive in pieces; `secret` tx accepts any bytes up to the first CR/LF (CR NUL handled).
* A client that never writes gets `TimedOut` after `stall_limit_ms` virtual ms instead of hanging the test.

## Fixture semantics (for Phase 2/3 consumers)

An event's `expect` is evaluated after that event is **fully delivered** (rx) or **fully written** (tx); `ReplayTransport::take_checkpoints()` returns them. Under random chunking an event arrives in several `read`s at the same virtual instant; a consumer must reach the same conclusion as soon as the last piece is in, and must not decide on a half-delivered event (decide at quiet points).

* `cursor_line`: screen text of the cursor row; **trailing spaces are significant** (`"<SW>dis cu "`).
* `committed`: lines newly scrolled above the cursor row **by this event only**.
* unknown keys (`pending_input`, `kind`, ...) go to `expect.extra`, so assertions can grow without touching this crate.
* The invariant to test: **the same fixture must give the same final screen / state under every chunking plan.**

## Capturing real device traffic

```rust
let mut t = RecordingTransport::new(real_transport);
// ... drive the scenario; before writing a password:
t.mark_next_write_secret();
t.write_all(b"the-password\r").await?;
// ... then:
let mut fx = t.into_fixture("h3c-comware7-save-flow", Meta { vendor: "h3c".into(), os: "comware7".into(),
    transport: "ssh-pty".into(), ..Meta::default() });
fx.redact_literals(&[("BL3F-JG10-10.0.0.27", "SW-TEST-01"), ("10.0.0.27", "192.0.2.27")])?;
fx.meta.sanitized = true;
std::fs::write("tests/fixtures/xxx.json", fx.to_json_pretty()?)?;
```

Checklist before committing a capture: remove `synthetic`, set `device` / `sw_version` / `captured`, run `redact_literals` (a pattern split across two events is not found; grep the JSON for IPs, accounts, community strings by eye once), keep the original keystrokes and timing.

## Not included (next steps)

* Real transports (`TelnetTransport`, `SshPtyTransport`, serial). For `SshPtyTransport`: `caps().resize = false`, child stderr → `ReadEvent::Diag`, **return raw chunks** (do not split on `\r`/`\n` in the reader thread).
* Telnet IAC filter as a streaming state machine (SB/SE, `IAC IAC`, `CR NUL`, split across reads). `split_at_iac` is there to test it.
* Screen engine, `classify()`, state machine: these are Phase 2/3, they consume `ReplayTransport`.
* `tx_log()` holds real bytes, including secrets, because tests need them: never log it.

## Phase 2, step 1: `ScreenEngine` (`src/engine.rs`)

`vt100 = "=0.18.1"` (pinned on purpose). `feed(utf8)`, `snapshot()`, `drain_committed()`, `take_bells()`, `resize()`, `diagnostics()`.
`tests/engine_tests.rs`: spike scenarios A-H plus resize/alt-screen/clear-screen/fixture-replay tests (24 tests).

* `drain_committed()` is the only place that does bookkeeping: call it at quiet points, not per byte (per byte also works for ordinary output, see test `e_draining_after_every_chunk...`).
* `snapshot().line_to_cursor` keeps trailing spaces (exact cells) and joins soft-wrapped rows; `line_full` is trimmed.
* Rows above the cursor are committed even if they have not scrolled; they are remembered by hash so a later scroll does not emit them twice.
* A trailing soft-wrapped group is held until its continuation is final.
* vt100 0.18.1 quirk found by tests: growing the grid with scrollback 0 inserts blank rows at the top and moves the cursor down. `resize` re-fingerprints for this.
* Not handled (by design): rewrites of already committed rows by cursor-up redraws produce a second emission of the changed row; alt screen output is dropped.
* Input must be UTF-8 after the IAC filter and decoder. Split multibyte chars / split ESC are fine.

## Phase 2, step 2: `telnet.rs` + `classify.rs`

Pipeline: `Transport.read -> TelnetFilter.feed -> (data -> ScreenEngine, replies -> Transport.write_all) -> Classifier.observe(snapshot, activity)`.

* `TelnetFilter`: streaming IAC state machine, `CR NUL -> CR`, `IAC IAC`, SB/SE (bounded), answers TTYPE / NAWS / ECHO / SGA, refuses the rest, never answers a state it is already in. `set_window()` returns NAWS bytes. `encode_outgoing()` for tx (IAC doubling, `CR -> CR NUL`). Replies must go to the wire, never to the screen.
* `Classifier`: `Prompt / PromptWithInput / Pager / Confirm{default} / Input{default} / Password / Login / AnyKey / FullScreen / Unknown`. Rule order is documented at the top of `classify.rs`. Known prompts are matched BEFORE suffix rules, so typed text cannot look like a password/confirm request.
* Prompt learning: `seed_hostname()` or two sightings with `activity=true` in between. A known host makes `<h>`, `[h-view]`, `h(config)#` known. Provisional prompts carry `learned:false`: a DeviceSession should not send commands on them blindly after a long silence.
* Finding from the real `save` fixture: third prompt kind `(To leave the existing filename unchanged, press the enter key):` is `Input{default:""}`.
* Limits: a multi-line question is classified from the cursor line only; localisation lists (Chinese etc.) are minimal; `Unknown` means "keep waiting", never "send".

## Phase 3: `session.rs`, `profile.rs`, `charset.rs`

`DeviceSession<T: Transport, C: CommandSource, E: EventSink>`; `run()` is a plain `async fn` (no runtime dependency, no `select!`).
Tokio wiring (business layer): implement `CommandSource::try_recv` over `mpsc::Receiver::try_recv` and `EventSink::send` over `Sender::try_send`/`send` (return `false` when closed), then `tokio::spawn(async move { s.run().await })`.
`poll_ms` (default 20) is the command latency; every loop turn is one `Transport::read(poll_ms)`.

* **Commands**: `SendRaw`, `Run{id,line,opts}`, `Answer{id,text,secret,submit}`, `Interrupt`, `Resize`, `Close`. `id 0` is reserved for login questions before the first prompt.
* **Events**: `Output`, `State` (on change), `Bell`, `Ready`, `NeedInput{id,state}`, `Done{id,lines,end_prompt,outcome,truncated}`, `Diag`, `Closed`.
* **Run**: clear pending input (vendor chain, one step per quiet point, a slow device gets `clear_step_wait_ms`) -> send -> auto-page / `NeedInput` / wait -> `Done` when a prompt is back AND the device reacted (data arrived and the echo line was committed). Outcomes: Completed, TimedOut, Interrupted, ClearFailed, Rejected (CR/LF in line or id 0), PageLimit, Closed.
* **Queueing**: runs are serialized; `SendRaw` during a run is held until it ends; `Interrupt` preempts.
* **Answers**: `submit:false` for single-key answers (no Enter). A secret answer is written and never copied into an event.
* **EOF** is a quiet point: what is on screen is final (prompt + close completes the run).
* `SessionConfig::auto_disable_paging` runs the profile's paging-disable commands silently (`Diag` only) after the first prompt.
* `VendorProfile::{h3c,huawei,cisco,linux}`: clear chain, pager keys, paging-disable, backspace byte. No Ctrl-K on H3C/Huawei; Ctrl-X not in the chain until a capture confirms it.
* `charset.rs`: streaming GBK/UTF-8 -> UTF-8 (split multibyte chars safe).
* Not in this step: login retry policy, `startup_timeout`, per-command `idle_timeout` override, output rate limiting for the sink (the sink decides), OSC 133 markers.
