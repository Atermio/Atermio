use std::io::ErrorKind;
use std::path::PathBuf;
use std::time::Duration;

use replaykit::testutil::block_on;
use replaykit::*;

// ------------------------------------------------------------------ helpers

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

fn load(name: &str) -> Fixture {
    Fixture::from_path(fixtures_dir().join(name)).unwrap_or_else(|e| panic!("{name}: {e}"))
}

fn all_fixtures() -> Vec<(String, Fixture)> {
    let mut names: Vec<String> = std::fs::read_dir(fixtures_dir())
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.ends_with(".json"))
        .collect();
    names.sort();
    names.into_iter().map(|n| (n.clone(), load(&n))).collect()
}

fn ms(n: u64) -> Duration {
    Duration::from_millis(n)
}

struct Drained {
    rx: Vec<u8>,
    reads: usize,
    checkpoints: Vec<Checkpoint>,
    end_clock: u64,
}

fn drain_passive(f: &Fixture, spec: &ChunkSpec) -> Drained {
    let mut t = ReplayTransport::new(f, spec, ReplayMode::Passive).unwrap();
    let mut d = Drained { rx: Vec::new(), reads: 0, checkpoints: Vec::new(), end_clock: 0 };
    block_on(async {
        loop {
            match t.read(ms(50)).await.unwrap() {
                ReadEvent::Data(b) => {
                    d.rx.extend(b);
                    d.reads += 1;
                }
                ReadEvent::Diag(_) | ReadEvent::Timeout => {}
                ReadEvent::Eof => break,
            }
        }
    });
    d.checkpoints = t.take_checkpoints();
    d.end_clock = t.clock_ms();
    d
}

fn interactive(f: &Fixture, strict: bool) -> ReplayTransport {
    ReplayTransport::new(f, &ChunkSpec::Recorded, ReplayMode::Interactive { strict_tx: strict }).unwrap()
}

/// Read until `needle` has appeared in the accumulated data; returns everything read.
async fn read_until<T: Transport>(t: &mut T, needle: &str) -> Vec<u8> {
    let mut acc = Vec::new();
    for _ in 0..10_000 {
        match t.read(ms(50)).await.unwrap() {
            ReadEvent::Data(b) => acc.extend(b),
            ReadEvent::Eof => panic!("EOF before `{needle}`; got `{}`", escape_bytes(&acc)),
            _ => {}
        }
        if String::from_utf8_lossy(&acc).contains(needle) {
            return acc;
        }
    }
    panic!("never saw `{needle}`");
}

// ------------------------------------------------------------ fixture files

#[test]
fn all_fixture_files_load_and_validate() {
    let all = all_fixtures();
    assert!(all.len() >= 5, "expected the sample fixtures, found {}", all.len());
    for (name, f) in &all {
        f.validate().unwrap_or_else(|e| panic!("{name}: {e}"));
        if name.contains("synthetic") {
            assert!(f.meta.synthetic, "{name}: the bundled samples are transcribed, they must say so");
        } else {
            assert!(!f.meta.synthetic, "{name}: live captures must have synthetic = false");
        }
    }
}

#[test]
fn json_round_trip_is_lossless() {
    for (name, f) in all_fixtures() {
        let json = f.to_json_pretty().unwrap();
        let back = Fixture::from_json(&json).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(back, f, "{name}");
    }
}

#[test]
fn validation_rejects_bad_fixtures() {
    let base = |events: &str| {
        format!(
            r#"{{"id":"x","meta":{{"vendor":"v","os":"o","transport":"t"}},"events":[{events}]}}"#
        )
    };
    // time going backwards
    assert!(Fixture::from_json(&base(
        r#"{"t":10,"dir":"rx","text":"a"},{"t":5,"dir":"rx","text":"b"}"#
    ))
    .is_err());
    // both text and hex
    assert!(Fixture::from_json(&base(r#"{"t":0,"dir":"rx","text":"a","hex":"61"}"#)).is_err());
    // neither
    assert!(Fixture::from_json(&base(r#"{"t":0,"dir":"rx"}"#)).is_err());
    // odd hex
    assert!(Fixture::from_json(&base(r#"{"t":0,"dir":"rx","hex":"6"}"#)).is_err());
    // secret on rx
    assert!(Fixture::from_json(&base(r#"{"t":0,"dir":"rx","text":"a\r","secret":true}"#)).is_err());
    // secret tx without terminator
    assert!(Fixture::from_json(&base(r#"{"t":0,"dir":"tx","text":"<secret>","secret":true}"#)).is_err());
    // typo in a key is an error, not silently ignored
    assert!(Fixture::from_json(&base(r#"{"t":0,"dirr":"rx","text":"a"}"#)).is_err());
    // good one for contrast
    assert!(Fixture::from_json(&base(r#"{"t":0,"dir":"rx","text":"a"}"#)).is_ok());
}

#[test]
fn hex_accepts_spaces_and_rejects_garbage() {
    use replaykit::fixture::{decode_hex, encode_hex};
    assert_eq!(decode_hex("0d 0a").unwrap(), vec![0x0d, 0x0a]);
    assert_eq!(decode_hex("0d0a,ff").unwrap(), vec![0x0d, 0x0a, 0xff]);
    assert!(decode_hex("0 d").is_err());
    assert!(decode_hex("zz").is_err());
    assert_eq!(encode_hex(&[0, 255, 16]), "00 ff 10");
}

#[test]
fn redact_literals_scrubs_payloads_and_assertions_but_not_secrets() {
    let mut f = Fixture::from_json(
        r#"{
          "id": "redact",
          "meta": {"vendor":"h3c","os":"comware7","transport":"ssh-pty"},
          "setup": {"hostname": "BL3F-JG10-10.0.0.27"},
          "events": [
            {"t":0,"dir":"rx","text":"<BL3F-JG10-10.0.0.27>","expect":{"prompt":"<BL3F-JG10-10.0.0.27>"}},
            {"t":1,"dir":"rx","hex":"ff fd 18"},
            {"t":2,"dir":"tx","hex":"3c 73 65 63 72 65 74 3e 0d","secret":true}
          ]
        }"#,
    )
    .unwrap();
    let n = f.redact_literals(&[("BL3F-JG10-10.0.0.27", "SW-TEST-01")]).unwrap();
    assert_eq!(n, 3); // payload + expect.prompt + setup.hostname
    assert_eq!(f.events[0].bytes().unwrap(), b"<SW-TEST-01>");
    assert_eq!(f.setup.hostname.as_deref(), Some("SW-TEST-01"));
    assert_eq!(f.events[1].bytes().unwrap(), vec![0xff, 0xfd, 0x18]);
    assert!(f.to_json_pretty().unwrap().find("10.0.0.27").is_none());
}

// ---------------------------------------------------------------- chunking

#[test]
fn split_points_are_where_the_strategy_promises() {
    let cr_lf = ChunkSpec::SplitAtCrLf.split(b"ab\r\ncd\r\n", 0);
    assert_eq!(
        cr_lf,
        vec![b"ab".to_vec(), b"\r".to_vec(), b"\n".to_vec(), b"cd".to_vec(), b"\r".to_vec(), b"\n".to_vec()]
    );

    let esc = ChunkSpec::SplitAtEsc.split(b"a\x1b[1Db", 0);
    assert_eq!(esc, vec![b"a".to_vec(), b"\x1b".to_vec(), b"[".to_vec(), b"1Db".to_vec()]);

    let iac = ChunkSpec::SplitAtIac.split(&[0x61, 0xff, 0xfd, 0x18, 0x62], 0);
    assert_eq!(iac, vec![vec![0x61], vec![0xff], vec![0xfd], vec![0x18, 0x62]]);

    assert_eq!(ChunkSpec::Bytewise.split(b"abc", 0).len(), 3);
    assert_eq!(ChunkSpec::Recorded.split(b"abc", 0), vec![b"abc".to_vec()]);
    assert!(ChunkSpec::Bytewise.split(b"", 0).is_empty());
}

#[test]
fn random_chunking_is_deterministic_bounded_and_lossless() {
    let data: Vec<u8> = (0..=255u8).cycle().take(2000).collect();
    let spec = ChunkSpec::Random { seed: 42, max: 5 };
    let a = spec.split(&data, 7);
    let b = spec.split(&data, 7);
    assert_eq!(a, b, "same seed + salt must give the same cuts");
    assert_ne!(a, ChunkSpec::Random { seed: 43, max: 5 }.split(&data, 7));
    assert_ne!(a, spec.split(&data, 8), "salt (event index) must change the cuts");
    assert!(a.iter().all(|c| !c.is_empty() && c.len() <= 5));
    assert_eq!(a.concat(), data);
}

#[test]
fn chunk_spec_parse_display_and_serde() {
    assert_eq!("random:7:3".parse::<ChunkSpec>().unwrap(), ChunkSpec::Random { seed: 7, max: 3 });
    assert_eq!("random:5".parse::<ChunkSpec>().unwrap(), ChunkSpec::Random { seed: 5, max: 8 });
    for s in ["recorded", "bytewise", "split_at_cr_lf", "split_at_esc", "split_at_iac", "random:1:8"] {
        assert_eq!(s.parse::<ChunkSpec>().unwrap().to_string(), s);
    }
    for bad in ["random", "random:x", "random:1:0", "random:1:2:3", "bogus", ""] {
        assert!(bad.parse::<ChunkSpec>().is_err(), "`{bad}` should not parse");
    }
    let v: Vec<ChunkSpec> = serde_json::from_str(r#"["recorded","random:1"]"#).unwrap();
    assert_eq!(v, vec![ChunkSpec::Recorded, ChunkSpec::Random { seed: 1, max: 8 }]);
}

// ------------------------------------------------------------ passive replay

#[test]
fn byte_stream_and_checkpoints_are_identical_under_every_chunking() {
    for (name, f) in all_fixtures() {
        let want_rx = f.rx_stream().unwrap();
        let want_cp: Vec<usize> =
            f.events.iter().enumerate().filter(|(_, e)| e.expect.is_some()).map(|(i, _)| i).collect();

        for spec in f.chunking_plans() {
            let d = drain_passive(&f, &spec);
            assert_eq!(d.rx, want_rx, "{name} under {spec}: reassembled stream differs");
            let got_cp: Vec<usize> = d.checkpoints.iter().map(|c| c.event_index).collect();
            assert_eq!(got_cp, want_cp, "{name} under {spec}: checkpoints differ");
            let last_t = f.events.last().unwrap().t;
            assert!(d.end_clock >= last_t.saturating_sub(1), "{name}: clock {} < last event {last_t}", d.end_clock);
        }
    }
}

#[test]
fn chunking_really_changes_what_the_consumer_sees() {
    let f = load("h3c_pager_synthetic.json");
    let total = f.rx_stream().unwrap().len();
    assert!(drain_passive(&f, &ChunkSpec::Recorded).reads < 6);
    assert_eq!(drain_passive(&f, &ChunkSpec::Bytewise).reads, total);
    assert!(drain_passive(&f, &ChunkSpec::SplitAtCrLf).reads > 10);
}

#[test]
fn recorded_events_arrive_at_their_recorded_virtual_time() {
    let f = load("telnet_login_secret_synthetic.json");
    let mut t = ReplayTransport::new(&f, &ChunkSpec::Recorded, ReplayMode::Passive).unwrap();
    block_on(async {
        assert!(matches!(t.read(ms(10_000)).await.unwrap(), ReadEvent::Data(_)));
        assert_eq!(t.now_ms(), 5);
        assert!(matches!(t.read(ms(10_000)).await.unwrap(), ReadEvent::Data(_)));
        assert_eq!(t.now_ms(), 40);
    });
}

#[test]
fn read_timeout_advances_the_virtual_clock_without_sleeping() {
    let f = load("h3c_pager_synthetic.json"); // first rx at t=35
    let mut t = ReplayTransport::new(&f, &ChunkSpec::Recorded, ReplayMode::Passive).unwrap();
    block_on(async {
        for expected_clock in [10, 20, 30] {
            assert_eq!(t.read(ms(10)).await.unwrap(), ReadEvent::Timeout);
            assert_eq!(t.now_ms(), expected_clock);
        }
        assert!(matches!(t.read(ms(10)).await.unwrap(), ReadEvent::Data(_)));
        assert_eq!(t.now_ms(), 35);
    });
}

#[test]
fn passive_mode_accepts_any_writes_and_logs_them() {
    let f = load("h3c_save_confirm_synthetic.json");
    let mut t = ReplayTransport::new(&f, &ChunkSpec::Recorded, ReplayMode::Passive).unwrap();
    block_on(async {
        t.write_all(b"whatever the new code decides to send").await.unwrap();
        t.resize(120, 40).await.unwrap();
    });
    assert_eq!(t.tx_log(), b"whatever the new code decides to send");
    assert_eq!(t.resizes(), &[(120, 40)]);
}

// -------------------------------------------------------- interactive replay

#[test]
fn interactive_gates_rx_on_tx_and_preserves_relative_delay() {
    let f = load("telnet_login_secret_synthetic.json");
    let mut t = interactive(&f, true);
    block_on(async {
        read_until(&mut t, "Login: ").await;

        // The device answers only after the client has typed something.
        assert_eq!(t.read(ms(50)).await.unwrap(), ReadEvent::Timeout);
        assert_eq!(t.read(ms(50)).await.unwrap(), ReadEvent::Timeout);

        let c = t.clock_ms();
        t.write_all(&[0x61, 0x64, 0x6d, 0x69, 0x6e, 0x0d, 0x00]).await.unwrap();

        // Recorded: reply came 30 ms after the tx. Still 30 ms here, whatever `c` is.
        assert_eq!(t.read(ms(29)).await.unwrap(), ReadEvent::Timeout);
        assert!(matches!(t.read(ms(1)).await.unwrap(), ReadEvent::Data(_)));
        assert_eq!(t.clock_ms(), c + 30);
    });
}

#[test]
fn strict_tx_rejects_wrong_bytes_and_recovers_when_corrected() {
    let f = load("telnet_login_secret_synthetic.json");
    let mut t = interactive(&f, true);
    block_on(async {
        read_until(&mut t, "Login: ").await;
        let err = t.write_all(b"root\r\0").await.unwrap_err();
        assert_eq!(err.kind(), ErrorKind::InvalidData);
        assert!(err.to_string().contains("tx event #2"), "{err}");
        // The mismatch did not consume the event: the right bytes still work.
        t.write_all(&[0x61, 0x64, 0x6d, 0x69, 0x6e, 0x0d, 0x00]).await.unwrap();
        read_until(&mut t, "Password: ").await;
    });
    assert!(!t.finish().problems.is_empty());
}

#[test]
fn tx_may_be_written_in_pieces() {
    let f = load("h3c_save_confirm_synthetic.json");
    let mut t = interactive(&f, true);
    block_on(async {
        read_until(&mut t, "<SW-TEST-01>").await;
        for piece in [&b"s"[..], b"a", b"ve", b"\r"] {
            t.write_all(piece).await.unwrap();
        }
        read_until(&mut t, "[Y/N]:").await;
    });
}

#[test]
fn secret_tx_accepts_any_content_split_across_writes() {
    let f = load("telnet_login_secret_synthetic.json");
    let mut t = interactive(&f, true);
    block_on(async {
        read_until(&mut t, "Login: ").await;
        t.write_all(&[0x61, 0x64, 0x6d, 0x69, 0x6e, 0x0d, 0x00]).await.unwrap();
        read_until(&mut t, "Password: ").await;

        t.write_all(b"hunt").await.unwrap(); // no terminator yet: event stays open
        t.write_all(b"er2\r\0").await.unwrap(); // CR NUL completes it, NUL is swallowed

        read_until(&mut t, "<SW-TEST-01>").await;
        assert_eq!(t.read(ms(50)).await.unwrap(), ReadEvent::Eof);
    });
    let cps = t.take_checkpoints();
    assert!(cps.iter().any(|c| c.expect.prompt.as_deref() == Some("<SW-TEST-01>")));
    assert!(t.finish().is_clean());
}

#[test]
fn stalled_client_fails_the_test_instead_of_hanging() {
    let f = load("telnet_login_secret_synthetic.json");
    let mut t = interactive(&f, true).with_stall_limit_ms(1_000);
    let err = block_on(async {
        read_until(&mut t, "Login: ").await;
        // 1 000 virtual ms limit / 100 ms per read: must fail within ~11 reads.
        for _ in 0..100 {
            if let Err(e) = t.read(ms(100)).await {
                return e;
            }
        }
        panic!("replay never reported the stalled client");
    });
    assert_eq!(err.kind(), ErrorKind::TimedOut);
    assert!(err.to_string().contains("tx event #2"), "{err}");
}

#[test]
fn writing_before_the_device_has_spoken_is_flagged() {
    let f = load("h3c_pager_synthetic.json");

    let mut strict = interactive(&f, true);
    // fixture starts with a tx, so this one is fine...
    block_on(async { strict.write_all(b"display current-configuration\r").await.unwrap() });
    // ...but typing ahead now (next event is rx, not yet read) is an error in strict mode
    let err = block_on(async { strict.write_all(b"x").await.unwrap_err() });
    assert_eq!(err.kind(), ErrorKind::InvalidData);

    let mut lenient = interactive(&f, false);
    block_on(async {
        lenient.write_all(b"display current-configuration\r").await.unwrap();
        lenient.write_all(b"x").await.unwrap(); // tolerated...
    });
    assert!(!lenient.finish().problems.is_empty(), "...but still reported");
}

#[test]
fn lenient_mode_checks_length_not_content() {
    let f = load("telnet_login_secret_synthetic.json");
    let mut t = interactive(&f, false);
    block_on(async {
        read_until(&mut t, "Login: ").await;
        t.write_all(b"xxxxxxx").await.unwrap(); // 7 bytes, different content: accepted
        read_until(&mut t, "Password: ").await;
    });
}

#[test]
fn report_lists_what_was_never_completed() {
    let f = load("h3c_save_confirm_synthetic.json");
    let mut t = interactive(&f, true);
    block_on(async {
        read_until(&mut t, "<SW-TEST-01>").await;
    });
    let r = t.finish();
    assert!(!r.is_clean());
    assert_eq!(r.consumed_events, 1);
    assert_eq!(r.unconsumed.first(), Some(&1));
}

// ------------------------------------------------------------------ recorder

#[test]
fn recorder_captures_a_session_and_never_stores_the_secret() {
    let f = load("telnet_login_secret_synthetic.json");
    let inner = interactive(&f, false);
    let mut rec = RecordingTransport::new(inner);
    block_on(async {
        read_until(&mut rec, "Login: ").await;
        rec.write_all(b"admin\r\0").await.unwrap();
        read_until(&mut rec, "Password: ").await;
        rec.mark_next_write_secret();
        rec.write_all(b"hunter2\r\0").await.unwrap();
        read_until(&mut rec, "<SW-TEST-01>").await;
    });
    let captured = rec.into_fixture(
        "captured",
        Meta { vendor: "generic".into(), os: "x".into(), transport: "telnet".into(), ..Meta::default() },
    );
    captured.validate().unwrap();

    let json = captured.to_json_pretty().unwrap();
    assert!(!json.contains("hunter2"));
    assert_eq!(Fixture::from_json(&json).unwrap(), captured);
    assert_eq!(captured.rx_stream().unwrap(), f.rx_stream().unwrap());

    let secret = captured.events.iter().find(|e| e.secret).expect("secret event recorded");
    assert_eq!(secret.dir, Dir::Tx);
    assert_eq!(secret.bytes().unwrap(), b"<secret>\r");
    // IAC bytes are not valid UTF-8, so they were stored as hex
    assert!(captured.events[0].hex.is_some());

    // and the capture replays
    for spec in ChunkSpec::default_plans() {
        assert_eq!(drain_passive(&captured, &spec).rx, f.rx_stream().unwrap());
    }
}
