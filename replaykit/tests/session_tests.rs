//! DeviceSession tests: ReplayTransport (virtual clock) + scripted commands.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::Rc;

use replaykit::session::*;
use replaykit::testutil::block_on;
use replaykit::telnet::TelnetConfig;
use replaykit::classify::ScreenState;
use replaykit::profile::VendorProfile;
use replaykit::{ChunkSpec, Fixture, ReplayMode, ReplayTransport};

type Shared = Rc<RefCell<Vec<Event>>>;

struct Sink(Shared);
impl EventSink for Sink {
    fn send(&mut self, e: Event) -> bool {
        self.0.borrow_mut().push(e);
        true
    }
}

/// Scripted commands by virtual time + canned answers released when the session asks.
struct Pilot {
    script: ScriptSource,
    shared: Shared,
    seen: usize,
    answers: VecDeque<Command>,
    out: VecDeque<Command>,
}
impl CommandSource for Pilot {
    fn try_recv(&mut self, now: u64) -> Recv {
        if let Recv::Cmd(c) = self.script.try_recv(now) {
            return Recv::Cmd(c);
        }
        {
            let evs = self.shared.borrow();
            while self.seen < evs.len() {
                if matches!(evs[self.seen], Event::NeedInput { .. }) {
                    if let Some(a) = self.answers.pop_front() {
                        self.out.push_back(a);
                    }
                }
                self.seen += 1;
            }
        }
        match self.out.pop_front() {
            Some(c) => Recv::Cmd(c),
            None => Recv::Empty,
        }
    }
}

struct Outcome {
    events: Vec<Event>,
    end: SessionEnd,
    replay: ReplayTransport,
}

fn fixture(events: &str) -> Fixture {
    Fixture::from_json(&format!(
        r#"{{"schema":1,"id":"t","meta":{{"vendor":"h3c","os":"comware7","transport":"test","synthetic":true}},"setup":{{}},"events":[{events}]}}"#
    ))
    .unwrap()
}

fn h3c_cfg() -> SessionConfig {
    SessionConfig::new(VendorProfile::h3c())
}

fn run(fx: &Fixture, plan: ChunkSpec, mode: ReplayMode, cfg: SessionConfig, script: Vec<(u64, Command)>, answers: Vec<Command>) -> Outcome {
    let shared: Shared = Rc::default();
    let t = ReplayTransport::new(fx, &plan, mode).unwrap();
    let pilot = Pilot { script: ScriptSource::new(script), shared: shared.clone(), seen: 0, answers: answers.into(), out: VecDeque::new() };
    let mut s = DeviceSession::new(t, pilot, Sink(shared.clone()), cfg);
    let end = block_on(s.run());
    let (replay, _, _) = s.into_parts();
    let events = shared.borrow().clone();
    Outcome { events, end, replay }
}

fn strict() -> ReplayMode {
    ReplayMode::Interactive { strict_tx: true }
}

fn run_cmd(id: u64, line: &str) -> Command {
    Command::Run { id, line: line.into(), opts: RunOpts::default() }
}

fn answer(id: u64, text: &str) -> Command {
    Command::Answer { id, text: text.into(), secret: false, submit: true }
}

fn done(events: &[Event], id: u64) -> (Vec<String>, Option<String>, replaykit::session::Outcome) {
    events
        .iter()
        .find_map(|e| match e {
            Event::Done { id: i, lines, end_prompt, outcome, .. } if *i == id => Some((lines.clone(), end_prompt.clone(), *outcome)),
            _ => None,
        })
        .unwrap_or_else(|| panic!("no Done for {id}: {events:#?}"))
}

fn plans() -> Vec<ChunkSpec> {
    let mut v = ChunkSpec::default_plans();
    v.extend((10..20).map(|seed| ChunkSpec::Random { seed, max: 6 }));
    v
}

fn lines(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

// ------------------------------------------------------------------ the real `save` flow

fn save_fixture() -> Fixture {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/h3c_save_confirm_synthetic.json");
    Fixture::from_json(&std::fs::read_to_string(path).unwrap()).unwrap()
}

#[test]
fn save_flow_confirm_input_confirm_byte_exact_under_every_chunking() {
    for plan in plans() {
        let o = run(
            &save_fixture(),
            plan,
            strict(),
            h3c_cfg(),
            vec![(1000, run_cmd(1, "save"))],
            vec![answer(1, "y"), answer(1, ""), answer(1, "y")],
        );
        let asks: Vec<_> = o.events.iter().filter_map(|e| if let Event::NeedInput { state, .. } = e { Some(state.clone()) } else { None }).collect();
        assert_eq!(asks.len(), 3, "{plan}: {:#?}", o.events);
        assert!(matches!(asks[0], ScreenState::Confirm { default: None, .. }), "{plan}");
        assert!(matches!(asks[1], ScreenState::Input { .. }), "{plan}");
        assert!(matches!(asks[2], ScreenState::Confirm { .. }), "{plan}");
        let (lines, end, outcome) = done(&o.events, 1);
        assert_eq!(outcome, replaykit::session::Outcome::Completed, "{plan}");
        assert_eq!(end.as_deref(), Some("<SW-TEST-01>"));
        assert!(lines.iter().any(|l| l.contains("Saved the current configuration")), "{plan}: {lines:?}");
        assert!(!lines.iter().any(|l| l.ends_with("save")), "echo of the command is dropped");
        // tx was byte-exact: save\r y\r \r y\r
        assert_eq!(o.replay.tx_log(), b"save\ry\r\ry\r", "{plan}");
        assert!(o.replay.finish().is_clean(), "{plan}");
        assert_eq!(o.end, SessionEnd::Eof);
    }
}

// ------------------------------------------------------------------ pager

const PAGER: &str = r#"
 {"t":0,"dir":"rx","text":"<SW-TEST-01>"},
 {"t":1000,"dir":"tx","text":"display current-configuration\r"},
 {"t":1030,"dir":"rx","text":"display current-configuration\r\nvlan 5\r\n description VM\r\n#\r\n---- More ----"},
 {"t":1900,"dir":"tx","text":" "},
 {"t":1930,"dir":"rx","text":"\r               \r#\r\nvlan 6 to 7\r\n---- More ----"},
 {"t":2800,"dir":"tx","text":" "},
 {"t":2830,"dir":"rx","text":"\r               \r#\r\nreturn\r\n<SW-TEST-01>"}"#;

#[test]
fn pager_is_paged_automatically_and_output_is_clean() {
    let fx = fixture(PAGER);
    for plan in plans() {
        let o = run(&fx, plan, strict(), h3c_cfg(), vec![(1000, run_cmd(7, "display current-configuration"))], vec![]);
        let (l, end, outcome) = done(&o.events, 7);
        assert_eq!(outcome, replaykit::session::Outcome::Completed, "{plan}");
        assert_eq!(l, lines(&["vlan 5", " description VM", "#", "#", "vlan 6 to 7", "#", "return"]), "{plan}");
        assert_eq!(end.as_deref(), Some("<SW-TEST-01>"));
        assert_eq!(o.replay.tx_log(), b"display current-configuration\r  ", "{plan}");
        assert!(o.replay.finish().is_clean(), "{plan}");
    }
}

#[test]
fn pager_without_auto_page_asks_the_business_layer() {
    let fx = fixture(PAGER);
    let opts = RunOpts { auto_page: false };
    let o = run(
        &fx,
        ChunkSpec::Recorded,
        strict(),
        h3c_cfg(),
        vec![(1000, Command::Run { id: 3, line: "display current-configuration".into(), opts })],
        vec![
            Command::Answer { id: 3, text: " ".into(), secret: false, submit: false },
            Command::Answer { id: 3, text: " ".into(), secret: false, submit: false },
        ],
    );
    let asks = o.events.iter().filter(|e| matches!(e, Event::NeedInput { state: ScreenState::Pager, .. })).count();
    assert_eq!(asks, 2);
    assert_eq!(done(&o.events, 3).2, replaykit::session::Outcome::Completed);
    assert!(o.replay.finish().is_clean());
}

#[test]
fn page_limit_stops_a_runaway_pager() {
    let fx = fixture(PAGER);
    let mut cfg = h3c_cfg();
    cfg.max_pages = 1;
    let o = run(&fx, ChunkSpec::Recorded, ReplayMode::Interactive { strict_tx: false }, cfg, vec![(1000, run_cmd(4, "display current-configuration"))], vec![]);
    assert_eq!(done(&o.events, 4).2, replaykit::session::Outcome::PageLimit);
    assert!(o.replay.tx_log().ends_with(&[0x03]), "Ctrl-C quits the pager on H3C");
}

// ------------------------------------------------------------------ clearing a half-typed line

const CLEAR_OK: &str = r#"
 {"t":0,"dir":"rx","text":"<SW-TEST-01>"},
 {"t":500,"dir":"tx","text":"dis cu"},
 {"t":520,"dir":"rx","text":"dis cu"},
 {"t":1000,"dir":"tx","text":"\b\b\b\b\b\b"},
 {"t":1030,"dir":"rx","text":"\u001b[1D\u001b[J\u001b[1D\u001b[J\u001b[1D\u001b[J\u001b[1D\u001b[J\u001b[1D\u001b[J\u001b[1D\u001b[J"},
 {"t":1100,"dir":"tx","text":"display clock\r"},
 {"t":1130,"dir":"rx","text":"display clock\r\n10:00:00 UTC Thu 11/05/2026\r\n<SW-TEST-01>"}"#;

#[test]
fn half_typed_input_is_cleared_with_exact_backspaces_before_the_command() {
    let fx = fixture(CLEAR_OK);
    for plan in plans() {
        let o = run(
            &fx,
            plan,
            strict(),
            h3c_cfg(),
            vec![(500, Command::SendRaw(b"dis cu".to_vec())), (1000, run_cmd(2, "display clock"))],
            vec![],
        );
        let (l, _, outcome) = done(&o.events, 2);
        assert_eq!(outcome, replaykit::session::Outcome::Completed, "{plan}");
        assert_eq!(l, lines(&["10:00:00 UTC Thu 11/05/2026"]), "{plan}");
        assert!(o.replay.finish().is_clean(), "{plan}");
        assert!(!o.events.iter().any(|e| matches!(e, Event::Bell(_))), "margin 0: no BEL");
    }
}

#[test]
fn clear_chain_falls_back_to_ctrl_c_when_backspaces_do_nothing() {
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"<SW-TEST-01>"},
 {"t":500,"dir":"tx","text":"dis cu"},
 {"t":520,"dir":"rx","text":"dis cu"},
 {"t":1000,"dir":"tx","text":"\b\b\b\b\b\b"},
 {"t":1400,"dir":"tx","text":"\u0003"},
 {"t":1430,"dir":"rx","text":"^C\r\n<SW-TEST-01>"},
 {"t":1500,"dir":"tx","text":"display clock\r"},
 {"t":1530,"dir":"rx","text":"display clock\r\n10:00:00\r\n<SW-TEST-01>"}"#,
    );
    let o = run(
        &fx,
        ChunkSpec::Recorded,
        strict(),
        h3c_cfg(),
        vec![(500, Command::SendRaw(b"dis cu".to_vec())), (1000, run_cmd(2, "display clock"))],
        vec![],
    );
    assert_eq!(done(&o.events, 2).0, lines(&["10:00:00"]));
    assert!(o.replay.finish().is_clean());
}

#[test]
fn clear_failure_sends_nothing() {
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"<SW-TEST-01>"},
 {"t":500,"dir":"tx","text":"dis cu"},
 {"t":520,"dir":"rx","text":"dis cu"},
 {"t":60000,"dir":"rx","text":""}"#,
    );
    let mut cfg = h3c_cfg();
    cfg.profile.clear = vec![]; // nothing to try
    let o = run(&fx, ChunkSpec::Recorded, ReplayMode::Interactive { strict_tx: false }, cfg, vec![(500, Command::SendRaw(b"dis cu".to_vec())), (1000, run_cmd(2, "display clock"))], vec![]);
    assert_eq!(done(&o.events, 2).2, replaykit::session::Outcome::ClearFailed);
    assert_eq!(o.replay.tx_log(), b"dis cu", "the command itself was never sent");
}

// ------------------------------------------------------------------ interrupt, timeout, queueing

#[test]
fn interrupt_preempts_the_active_run() {
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"<SW-TEST-01>"},
 {"t":1000,"dir":"tx","text":"ping 10.9.9.9\r"},
 {"t":1030,"dir":"rx","text":"ping 10.9.9.9\r\nPING 10.9.9.9: 56 data bytes\r\nRequest time out\r\n"},
 {"t":3000,"dir":"tx","text":"\u0003"},
 {"t":3030,"dir":"rx","text":"^C\r\n--- ping statistics ---\r\n<SW-TEST-01>"}"#,
    );
    let o = run(&fx, ChunkSpec::Recorded, strict(), h3c_cfg(), vec![(1000, run_cmd(5, "ping 10.9.9.9")), (3000, Command::Interrupt)], vec![]);
    let (l, _, outcome) = done(&o.events, 5);
    assert_eq!(outcome, replaykit::session::Outcome::Interrupted);
    assert_eq!(l, lines(&["PING 10.9.9.9: 56 data bytes", "Request time out"]));
    assert!(o.replay.finish().is_clean());
}

#[test]
fn silent_device_times_out_and_gets_ctrl_c() {
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"<SW-TEST-01>"},
 {"t":1000,"dir":"tx","text":"display clock\r"},
 {"t":100000,"dir":"rx","text":"late"}"#,
    );
    let mut cfg = h3c_cfg();
    cfg.idle_timeout_ms = 500;
    let o = run(&fx, ChunkSpec::Recorded, ReplayMode::Interactive { strict_tx: false }, cfg, vec![(1000, run_cmd(6, "display clock"))], vec![]);
    assert_eq!(done(&o.events, 6).2, replaykit::session::Outcome::TimedOut);
    assert_eq!(o.replay.tx_log(), b"display clock\r\x03");
}

#[test]
fn user_keystrokes_during_a_run_are_queued_until_it_ends() {
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"<SW-TEST-01>"},
 {"t":1000,"dir":"tx","text":"display clock\r"},
 {"t":1100,"dir":"rx","text":"display clock\r\n10:00:00\r\n<SW-TEST-01>"},
 {"t":2000,"dir":"tx","text":"q"}"#,
    );
    // 'q' arrives while the run is active: it must not be written before the prompt is back
    let o = run(&fx, ChunkSpec::Recorded, strict(), h3c_cfg(), vec![(1000, run_cmd(1, "display clock")), (1040, Command::SendRaw(b"q".to_vec()))], vec![]);
    assert_eq!(o.replay.tx_log(), b"display clock\rq");
    assert!(o.replay.finish().is_clean());
}

#[test]
fn runs_are_serialized_in_order() {
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"<SW-TEST-01>"},
 {"t":1000,"dir":"tx","text":"display clock\r"},
 {"t":1050,"dir":"rx","text":"display clock\r\n10:00:00\r\n<SW-TEST-01>"},
 {"t":1200,"dir":"tx","text":"display version\r"},
 {"t":1250,"dir":"rx","text":"display version\r\nVersion 7.1\r\n<SW-TEST-01>"}"#,
    );
    let o = run(&fx, ChunkSpec::Bytewise, strict(), h3c_cfg(), vec![(1000, run_cmd(1, "display clock")), (1001, run_cmd(2, "display version"))], vec![]);
    assert_eq!(done(&o.events, 1).0, lines(&["10:00:00"]));
    assert_eq!(done(&o.events, 2).0, lines(&["Version 7.1"]));
    assert!(o.replay.finish().is_clean());
}

#[test]
fn a_command_without_output_still_completes_after_the_echo() {
    // The prompt on screen BEFORE the echo arrives must not count as "done".
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"<SW-TEST-01>"},
 {"t":1000,"dir":"tx","text":"system-view\r"},
 {"t":1400,"dir":"rx","text":"system-view\r\n"},
 {"t":1410,"dir":"rx","text":"[SW-TEST-01]"}"#,
    );
    let o = run(&fx, ChunkSpec::Recorded, strict(), h3c_cfg(), vec![(1000, run_cmd(1, "system-view"))], vec![]);
    let (l, end, outcome) = done(&o.events, 1);
    assert_eq!(outcome, replaykit::session::Outcome::Completed);
    assert!(l.is_empty());
    assert_eq!(end.as_deref(), Some("[SW-TEST-01]"));
}

// ------------------------------------------------------------------ startup, telnet, misc

#[test]
fn telnet_login_negotiates_asks_for_credentials_and_hides_the_password() {
    let fx = Fixture::from_json(
        &std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/telnet_login_secret_synthetic.json")).unwrap(),
    )
    .unwrap();
    let mut cfg = h3c_cfg();
    cfg.telnet = Some(TelnetConfig::default());
    for plan in plans() {
        let o = run(
            &fx,
            plan,
            ReplayMode::Interactive { strict_tx: false },
            cfg.clone(),
            vec![],
            vec![
                answer(0, "admin"),
                Command::Answer { id: 0, text: "Sup3r-Secret!".into(), secret: true, submit: true },
            ],
        );
        let asks: Vec<_> = o.events.iter().filter_map(|e| if let Event::NeedInput { id, state } = e { Some((*id, state.clone())) } else { None }).collect();
        assert_eq!(asks.len(), 2, "{plan}: {:#?}", o.events);
        assert!(matches!(asks[0], (0, ScreenState::Login { .. })));
        assert!(matches!(asks[1], (0, ScreenState::Password { .. })));
        assert!(o.events.iter().any(|e| matches!(e, Event::Ready { prompt } if prompt == "<SW-TEST-01>")), "{plan}");
        let tx = o.replay.tx_log();
        // negotiation answers went to the wire, CR became CR NUL, and the secret is only on the wire
        assert!(tx.windows(3).any(|w| w == [255, 253, 1]), "DO ECHO");
        assert!(tx.windows(7).any(|w| w == b"admin\r\0"));
        assert!(!format!("{:?}", o.events).contains("Sup3r"), "the secret never appears in an event");
    }
}

#[test]
fn first_prompt_triggers_ready_and_paging_disable_runs_silently() {
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"<SW-TEST-01>"},
 {"t":500,"dir":"tx","text":"screen-length disable\r"},
 {"t":530,"dir":"rx","text":"screen-length disable\r\n<SW-TEST-01>"},
 {"t":1000,"dir":"tx","text":"display clock\r"},
 {"t":1030,"dir":"rx","text":"display clock\r\n10:00\r\n<SW-TEST-01>"}"#,
    );
    let mut cfg = h3c_cfg();
    cfg.auto_disable_paging = true;
    let o = run(&fx, ChunkSpec::Recorded, strict(), cfg, vec![(1000, run_cmd(1, "display clock"))], vec![]);
    assert!(o.events.iter().any(|e| matches!(e, Event::Ready { .. })));
    assert!(o.events.iter().any(|e| matches!(e, Event::Diag(m) if m.contains("screen-length disable"))));
    let dones = o.events.iter().filter(|e| matches!(e, Event::Done { .. })).count();
    assert_eq!(dones, 1, "the internal run does not produce a Done for the business layer");
    assert!(o.replay.finish().is_clean());
}

#[test]
fn bad_requests_are_rejected_or_ignored_not_fatal() {
    let fx = fixture(r#"{"t":0,"dir":"rx","text":"<SW-TEST-01>"},{"t":5000,"dir":"rx","text":""}"#);
    let o = run(
        &fx,
        ChunkSpec::Recorded,
        ReplayMode::Passive,
        h3c_cfg(),
        vec![(1000, run_cmd(1, "display clock\r\nreload")), (1100, run_cmd(0, "x")), (1200, answer(9, "y"))],
        vec![],
    );
    assert_eq!(done(&o.events, 1).2, replaykit::session::Outcome::Rejected);
    assert_eq!(done(&o.events, 0).2, replaykit::session::Outcome::Rejected);
    assert!(o.events.iter().any(|e| matches!(e, Event::Diag(m) if m.contains("ignored"))));
    assert!(o.replay.tx_log().is_empty(), "nothing reached the wire");
}

#[test]
fn close_command_and_eof_both_end_the_session_with_a_closed_event() {
    let fx = fixture(r#"{"t":0,"dir":"rx","text":"<SW-TEST-01>"},{"t":50000,"dir":"rx","text":"x"}"#);
    let o = run(&fx, ChunkSpec::Recorded, ReplayMode::Passive, h3c_cfg(), vec![(1000, Command::Close)], vec![]);
    assert_eq!(o.end, SessionEnd::Closed);
    assert!(matches!(o.events.last(), Some(Event::Closed(None))));

    let o = run(&fx, ChunkSpec::Recorded, ReplayMode::Passive, h3c_cfg(), vec![], vec![]);
    assert_eq!(o.end, SessionEnd::Eof);
    assert!(matches!(o.events.last(), Some(Event::Closed(None))));
}

#[test]
fn eof_during_a_run_completes_it_as_closed() {
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"<SW-TEST-01>"},
 {"t":1000,"dir":"tx","text":"reboot\r"},
 {"t":1030,"dir":"rx","text":"reboot\r\npartial"}"#,
    );
    let o = run(&fx, ChunkSpec::Recorded, strict(), h3c_cfg(), vec![(1000, run_cmd(1, "reboot"))], vec![]);
    let (l, _, outcome) = done(&o.events, 1);
    assert_eq!(outcome, replaykit::session::Outcome::Closed);
    assert_eq!(l, lines(&[]), "the unfinished last line is not output");
    assert_eq!(o.end, SessionEnd::Eof);
}

#[test]
fn sink_gone_stops_the_session() {
    struct Gone;
    impl EventSink for Gone {
        fn send(&mut self, _: Event) -> bool {
            false
        }
    }
    let fx = fixture(r#"{"t":0,"dir":"rx","text":"<SW-TEST-01>"}"#);
    let t = ReplayTransport::new(&fx, &ChunkSpec::Recorded, ReplayMode::Passive).unwrap();
    let mut s = DeviceSession::new(t, ScriptSource::default(), Gone, h3c_cfg());
    assert_eq!(block_on(s.run()), SessionEnd::SinkGone);
}

#[test]
fn hostname_hint_makes_the_first_prompt_known_and_resize_reaches_naws() {
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","hex":"ff fd 1f"},
 {"t":10,"dir":"rx","text":"<SW-TEST-01>"},
 {"t":6000,"dir":"rx","text":""}"#,
    );
    let mut cfg = h3c_cfg();
    cfg.telnet = Some(TelnetConfig::default());
    cfg.hostname_hint = Some("SW-TEST-01".into());
    let o = run(&fx, ChunkSpec::Recorded, ReplayMode::Passive, cfg, vec![(2000, Command::Resize { cols: 120, rows: 30 })], vec![]);
    assert!(o.events.iter().any(|e| matches!(e, Event::State(ScreenState::Prompt { learned: true, .. }))));
    let tx = o.replay.tx_log();
    assert!(tx.windows(9).any(|w| w == [255, 250, 31, 0, 120, 0, 30, 255, 240]), "NAWS 120x30: {tx:?}");
}

// ------------------------------------------------------------------ guards found by mutation testing

#[test]
fn stray_data_before_the_echo_does_not_end_the_run_on_the_old_prompt() {
    // BEL arrives 200 ms after the send and the echo only at 1600: the prompt on screen in
    // between is the OLD one.
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"<SW-TEST-01>"},
 {"t":1000,"dir":"tx","text":"display clock\r"},
 {"t":1200,"dir":"rx","text":"\u0007"},
 {"t":1600,"dir":"rx","text":"display clock\r\n10:00\r\n<SW-TEST-01>"}"#,
    );
    let o = run(&fx, ChunkSpec::Recorded, strict(), h3c_cfg(), vec![(1000, run_cmd(1, "display clock"))], vec![]);
    let (l, _, outcome) = done(&o.events, 1);
    assert_eq!(outcome, replaykit::session::Outcome::Completed);
    assert_eq!(l, lines(&["10:00"]), "the result is not cut short");
}

#[test]
fn a_slow_device_gets_time_to_answer_a_clear_step_before_the_next_one() {
    // The device echoes the backspaces 150 ms later (> quiet window of 40 ms). Escalating to
    // Ctrl-C at the first quiet point would add an unexpected \x03 here.
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"<SW-TEST-01>"},
 {"t":500,"dir":"tx","text":"dis cu"},
 {"t":520,"dir":"rx","text":"dis cu"},
 {"t":1000,"dir":"tx","text":"\b\b\b\b\b\b"},
 {"t":1150,"dir":"rx","text":"\u001b[1D\u001b[J\u001b[1D\u001b[J\u001b[1D\u001b[J\u001b[1D\u001b[J\u001b[1D\u001b[J\u001b[1D\u001b[J"},
 {"t":1200,"dir":"tx","text":"display clock\r"},
 {"t":1230,"dir":"rx","text":"display clock\r\n10:00\r\n<SW-TEST-01>"}"#,
    );
    let o = run(
        &fx,
        ChunkSpec::Recorded,
        strict(),
        h3c_cfg(),
        vec![(500, Command::SendRaw(b"dis cu".to_vec())), (1000, run_cmd(2, "display clock"))],
        vec![],
    );
    assert_eq!(done(&o.events, 2).0, lines(&["10:00"]));
    assert!(o.replay.finish().is_clean());
}

#[test]
fn test_live_fixtures_through_session() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    
    // 1. Pager live fixture: with initial prompt, auto-paging completes cleanly
    let pager_path = dir.join("h3c_pager_live.json");
    if pager_path.exists() {
        let mut fx = Fixture::from_json(&std::fs::read_to_string(&pager_path).unwrap()).unwrap();
        fx.events.insert(0, replaykit::Event {
            t: 0,
            dir: replaykit::Dir::Rx,
            text: Some("<SW-TEST-01>".into()),
            hex: None,
            secret: false,
            expect: None,
            note: None,
        });
        let mut cfg = h3c_cfg();
        cfg.telnet = Some(TelnetConfig::default());
        let o = run(
            &fx,
            ChunkSpec::Recorded,
            ReplayMode::Interactive { strict_tx: false },
            cfg,
            vec![(0, run_cmd(1, "display current-configuration"))],
            vec![],
        );
        let (lines, end, outcome) = done(&o.events, 1);
        assert_eq!(outcome, replaykit::session::Outcome::Completed);
        assert_eq!(end.as_deref(), Some("<SW-TEST-01>"));
        assert_eq!(lines.len(), 46);
        let rep = o.replay.finish();
        assert!(rep.is_clean());
    }

    // 2. Telnet login live fixture: negotiates IAC, asks login/password, concealed secret
    let login_path = dir.join("telnet_login_secret_live.json");
    if login_path.exists() {
        let fx = Fixture::from_json(&std::fs::read_to_string(&login_path).unwrap()).unwrap();
        let mut cfg = h3c_cfg();
        cfg.telnet = Some(TelnetConfig::default());
        let o = run(
            &fx,
            ChunkSpec::Recorded,
            ReplayMode::Interactive { strict_tx: false },
            cfg,
            vec![],
            vec![
                answer(0, "admin"),
                Command::Answer { id: 0, text: "KS@dmin@2022".into(), secret: true, submit: true },
            ],
        );
        assert!(o.events.iter().any(|e| matches!(e, Event::Ready { prompt } if prompt == "<SW-TEST-01>")));
        let rep = o.replay.finish();
        assert!(rep.unconsumed.is_empty());
    }
}

#[test]
fn cisco_serial_initial_setup_dialog_and_command_execution() {
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"\r\n         --- System Configuration Dialog ---\r\n\r\nEnable secret warning\r\n----------------------------------\r\nIn order to access the device manager, an enable secret is required\r\nWould you like to enter the initial configuration dialog? [yes/no]: "},
 {"t":300,"dir":"tx","text":"no\r"},
 {"t":350,"dir":"rx","text":"no\r\n\r\nPress RETURN to get started!"},
 {"t":500,"dir":"tx","text":"\r"},
 {"t":540,"dir":"rx","text":"\r\nSwitch>"},
 {"t":590,"dir":"tx","text":"terminal length 0\r"},
 {"t":630,"dir":"rx","text":"terminal length 0\r\nSwitch>"},
 {"t":800,"dir":"tx","text":"show version\r"},
 {"t":850,"dir":"rx","text":"show version\r\nCisco IOS Software, C2960 Software\r\nSwitch>"}"#,
    );
    let mut cfg = SessionConfig::new(VendorProfile::cisco());
    cfg.auto_disable_paging = true;
    cfg.quiet_ms = 40;
    cfg.flush_ms = 20;
    cfg.ask_settle_ms = 30;
    cfg.startup_timeout_ms = 86_400_000;
    let o = run(
        &fx,
        ChunkSpec::Recorded,
        strict(),
        cfg,
        vec![(100, run_cmd(1, "show version"))],
        vec![answer(0, "no"), answer(0, "")],
    );
    assert!(o.events.iter().any(|e| matches!(e, Event::NeedInput { id: 0, state: ScreenState::Confirm { .. } })));
    assert!(o.events.iter().any(|e| matches!(e, Event::Ready { prompt } if prompt == "Switch>")));
    assert_eq!(done(&o.events, 1).0, lines(&["Cisco IOS Software, C2960 Software"]));
    assert!(o.replay.finish().is_clean());
}

#[test]
fn raw_question_mark_help_preserves_multipage_pager_states_and_prompt_return() {
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"Switch>"},
 {"t":100,"dir":"tx","text":"?"},
 {"t":130,"dir":"rx","text":"?\r\nExec commands:\r\n  access-enable  Create a temporary Access-List entry\r\n  --More-- "},
 {"t":250,"dir":"tx","text":" "},
 {"t":280,"dir":"rx","text":"\r           \r  enable         Turn on privileged commands\r\n  --More-- "},
 {"t":400,"dir":"tx","text":"q"},
 {"t":430,"dir":"rx","text":"\r           \rSwitch>"}"#,
    );
    let mut cfg = SessionConfig::new(VendorProfile::cisco());
    cfg.quiet_ms = 30;
    cfg.flush_ms = 20;
    let o = run(
        &fx,
        ChunkSpec::Recorded,
        strict(),
        cfg,
        vec![
            (100, Command::SendRaw(b"?".to_vec())),
            (250, Command::SendRaw(b" ".to_vec())),
            (400, Command::SendRaw(b"q".to_vec())),
        ],
        vec![],
    );
    let pager_states = o
        .events
        .iter()
        .filter(|e| matches!(e, Event::State(ScreenState::Pager)))
        .count();
    assert_eq!(pager_states, 2, "both --More-- pages must emit State(Pager)");
    assert!(
        matches!(
            o.events.iter().rev().find(|e| matches!(e, Event::State(_))),
            Some(Event::State(ScreenState::Prompt { prompt, .. })) if prompt == "Switch>"
        ),
        "returning to Switch> after quitting pager must re-emit State(Prompt)"
    );
    assert!(o.replay.finish().is_clean());
}

#[test]
fn cisco_serial_enable_exit_wakes_press_return_to_user_prompt() {
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"Switch#"},
 {"t":100,"dir":"tx","text":"exit\r"},
 {"t":130,"dir":"rx","text":"exit\r\n\r\nSwitch con0 is now available\r\n\r\nPress RETURN to get started."},
 {"t":300,"dir":"tx","text":"\r"},
 {"t":340,"dir":"rx","text":"\r\nSwitch>"}"#,
    );
    let mut cfg = SessionConfig::new(VendorProfile::cisco());
    cfg.quiet_ms = 30;
    cfg.flush_ms = 20;
    cfg.ask_settle_ms = 20;
    let o = run(
        &fx,
        ChunkSpec::Recorded,
        strict(),
        cfg,
        vec![(100, run_cmd(1, "exit"))],
        vec![answer(1, "")],
    );
    assert!(o.events.iter().any(|e| matches!(e, Event::NeedInput { id: 1, state: ScreenState::AnyKey })));
    assert_eq!(done(&o.events, 1).1.as_deref(), Some("Switch>"));
    assert!(
        o.events.iter().any(|e| matches!(
            e,
            Event::Done { id: 1, end_prompt: Some(p), outcome: replaykit::session::Outcome::Completed, .. } if p == "Switch>"
        )),
        "after answering AnyKey with RETURN, Cisco enable exit must land cleanly on Switch>"
    );
    assert!(o.replay.finish().is_clean());
}

#[test]
fn cisco_serial_unsolicited_syslog_before_command_wakes_prompt_without_ctrl_c() {
    // Reproduces Cisco console without `logging synchronous`:
    // 1. Switch sits at `Switch(config)#`
    // 2. Unsolicited `%LINEPROTO-5-UPDOWN` arrives ending with `\r\n`, leaving cursor on blank line
    // 3. User runs `do show ip interface brief` -> must wake prompt with `\r` (NOT hang or send Ctrl-C!)
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"Switch(config)#"},
 {"t":100,"dir":"rx","text":"\r\n*Mar  4 18:21:55.426: %LINEPROTO-5-UPDOWN: Line protocol on Interface FastEthernet0/29, changed state to up\r\n"},
 {"t":300,"dir":"tx","text":"\r"},
 {"t":330,"dir":"rx","text":"\r\nSwitch(config)#"},
 {"t":370,"dir":"tx","text":"do show ip interface brief\r"},
 {"t":400,"dir":"rx","text":"do show ip interface brief\r\nInterface              IP-Address      OK? Method Status                Protocol\r\nVlan1                  10.0.101.50     YES manual up                    up\r\nSwitch(config)#"}"#,
    );
    let mut cfg = SessionConfig::new(VendorProfile::cisco());
    cfg.quiet_ms = 30;
    cfg.flush_ms = 20;
    let o = run(
        &fx,
        ChunkSpec::Recorded,
        strict(),
        cfg,
        vec![(300, run_cmd(1, "do show ip interface brief"))],
        vec![],
    );
    let (out, end_prompt, outcome) = done(&o.events, 1);
    assert_eq!(outcome, replaykit::session::Outcome::Completed);
    assert_eq!(end_prompt.as_deref(), Some("Switch(config)#"));
    assert!(out.iter().any(|l| l.contains("10.0.101.50")));
    assert!(o.replay.finish().is_clean());
}

#[test]
fn cisco_serial_unsolicited_syslog_right_after_command_recovers_prompt() {
    // Unsolicited syslog arrives right after command prompt before quiet settle, pushing cursor to blank line
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"Switch(config)#"},
 {"t":100,"dir":"tx","text":"interface Vlan1\r"},
 {"t":120,"dir":"rx","text":"interface Vlan1\r\nSwitch(config-if)#\r\n*Mar  4 18:22:22.446: %LINEPROTO-5-UPDOWN: Line protocol on Interface Vlan1, changed state to up\r\n"},
 {"t":400,"dir":"tx","text":"\r"},
 {"t":430,"dir":"rx","text":"\r\nSwitch(config-if)#"}"#,
    );
    let mut cfg = SessionConfig::new(VendorProfile::cisco());
    cfg.quiet_ms = 30;
    cfg.flush_ms = 20;
    let o = run(
        &fx,
        ChunkSpec::Recorded,
        strict(),
        cfg,
        vec![(100, run_cmd(1, "interface Vlan1"))],
        vec![],
    );
    let (_out, end_prompt, outcome) = done(&o.events, 1);
    assert_eq!(outcome, replaykit::session::Outcome::Completed);
    assert_eq!(end_prompt.as_deref(), Some("Switch(config-if)#"));
    assert!(o.replay.finish().is_clean());
}

#[test]
fn nested_telnet_prompts_for_login_and_completes_on_new_switch_prompt() {
    // Reproduces nested `telnet 10.0.0.1` inside an already-logged-in Telnet switch session:
    // 1. Outer switch is Ready at `<BL3F-JG10-10.0.0.27>`
    // 2. Running `telnet 10.0.0.1` outputs banner + `login:` -> must emit NeedInput(Login) immediately (NOT time out!)
    // 3. Answering `admin` -> outputs `Password:` -> emits NeedInput(Password)
    // 4. Answering secret -> reaches `<SZNS_10D#1-10.0.0.1>` and completes cleanly!
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"<BL3F-JG10-10.0.0.27>"},
 {"t":100,"dir":"tx","text":"telnet 10.0.0.1\r"},
 {"t":130,"dir":"rx","text":"telnet 10.0.0.1\r\nTrying 10.0.0.1 ...\r\nConnected to 10.0.0.1 ...\r\nlogin: "},
 {"t":260,"dir":"tx","text":"admin\r"},
 {"t":290,"dir":"rx","text":"admin\r\nPassword: "},
 {"t":420,"dir":"tx","text":"s3cr3t\r"},
 {"t":460,"dir":"rx","text":"\r\n<SZNS_10D#1-10.0.0.1>"}"#,
    );
    let mut cfg = SessionConfig::new(VendorProfile::h3c());
    cfg.quiet_ms = 30;
    cfg.flush_ms = 20;
    let o = run(
        &fx,
        ChunkSpec::Recorded,
        strict(),
        cfg,
        vec![(100, run_cmd(1, "telnet 10.0.0.1"))],
        vec![
            answer(1, "admin"),
            Command::Answer { id: 1, text: "s3cr3t".into(), secret: true, submit: true },
        ],
    );
    assert!(o.events.iter().any(|e| matches!(e, Event::NeedInput { id: 1, state: ScreenState::Login { .. } })));
    assert!(o.events.iter().any(|e| matches!(e, Event::NeedInput { id: 1, state: ScreenState::Password { .. } })));
    let (_out, end_prompt, outcome) = done(&o.events, 1);
    assert_eq!(outcome, replaykit::session::Outcome::Completed);
    assert_eq!(end_prompt.as_deref(), Some("<SZNS_10D#1-10.0.0.1>"));
    assert!(o.replay.finish().is_clean());
}

#[test]
fn h3c_long_command_80col_wrapped_echo_is_stripped_cleanly() {
    let cmd = "rule per tcp source 10.29.13.229 0 destination 172.0.3.24 0 destination-port range 1433 143";
    let fx = fixture(
        r#"
 {"t":0,"dir":"rx","text":"[SZNS_10D#25F_7506E_Core-acl-ipv4-adv-3201]"},
 {"t":100,"dir":"tx","text":"rule per tcp source 10.29.13.229 0 destination 172.0.3.24 0 destination-port range 1433 143\r"},
 {"t":110,"dir":"rx","text":"rule per tcp source 10.29.13.229 0 de\r\nstination 172.0.3.24 0 destination-port range 1433 143\r\n[SZNS_10D#25F_7506E_Core-acl-ipv4-adv-3201]"}"#,
    );
    let mut cfg = SessionConfig::new(VendorProfile::h3c());
    cfg.cols = 80;
    cfg.quiet_ms = 30;
    cfg.flush_ms = 20;
    let o = run(&fx, ChunkSpec::Recorded, strict(), cfg, vec![(100, run_cmd(1, cmd))], vec![]);
    let (out, end_prompt, outcome) = done(&o.events, 1);
    assert_eq!(outcome, replaykit::session::Outcome::Completed);
    assert_eq!(end_prompt.as_deref(), Some("[SZNS_10D#25F_7506E_Core-acl-ipv4-adv-3201]"));
    assert!(out.is_empty(), "wrapped 80-col command echo must be stripped completely, got: {out:?}");
    assert!(o.replay.finish().is_clean());
}




