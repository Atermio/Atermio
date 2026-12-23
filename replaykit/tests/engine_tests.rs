//! ScreenEngine tests. A-H are the vt100 spike scenarios, now permanent.

use replaykit::{ChunkSpec, ScreenEngine};

fn eng(rows: u16, cols: u16) -> ScreenEngine {
    ScreenEngine::new(rows, cols)
}

fn lines(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

/// Feed `data` cut by `spec`, draining only at the end.
fn run_chunked(rows: u16, cols: u16, data: &[u8], spec: ChunkSpec) -> (Vec<String>, replaykit::Snapshot, u32) {
    let mut e = eng(rows, cols);
    for c in spec.split(data, 0) {
        e.feed(&c);
    }
    let bells = e.take_bells();
    let snap = e.snapshot();
    (e.drain_committed(), snap, bells)
}

// ---------------------------------------------------------------- A: pager erase

#[test]
fn a_pager_erase_cr_spaces_cr_leaves_no_garbage() {
    let mut e = eng(24, 80);
    e.feed(b"display current-configuration\r\nvlan 5\r\n description VM\r\n#\r\n---- More ----");
    assert_eq!(e.snapshot().line_to_cursor, "---- More ----");

    // Device erases the pager line, then continues printing.
    e.feed(b"\r               \r#\r\nvlan 6 to 7\r\n<SW-TEST-01>");
    let snap = e.snapshot();
    assert_eq!(snap.line_to_cursor, "<SW-TEST-01>");
    assert_eq!(snap.cursor_row, 6);
    assert_eq!(
        e.drain_committed(),
        lines(&["display current-configuration", "vlan 5", " description VM", "#", "#", "vlan 6 to 7"])
    );
}

#[test]
fn a_pager_erase_on_telnet_stream_after_nul_strip_is_the_same() {
    // Telnet layer is expected to turn `CR NUL` into `CR`; the engine must still behave if a
    // stray NUL reaches it (NUL is ignored by vt100, not printed).
    let mut with_nul = eng(24, 80);
    with_nul.feed(b"x\r\n---- More ----\r\0               \r\0#\r\n<SW>");
    let mut plain = eng(24, 80);
    plain.feed(b"x\r\n---- More ----\r               \r#\r\n<SW>");
    assert_eq!(with_nul.drain_committed(), plain.drain_committed());
}

// ---------------------------------------------------------------- B: backspace echo

#[test]
fn b_backspace_echo_esc_1d_esc_j() {
    let mut e = eng(24, 80);
    e.feed(b"<SW-TEST-01>dis cu");
    e.feed(b"\x1b[1D\x1b[J");
    let s = e.snapshot();
    assert_eq!(s.line_to_cursor, "<SW-TEST-01>dis c");
    assert_eq!((s.cursor_row, s.cursor_col), (0, 17));
    assert_eq!(e.take_bells(), 0);

    // BEL: device complains when deleting from an empty buffer.
    e.feed(b"\x07");
    assert_eq!(e.take_bells(), 1);
    assert_eq!(e.take_bells(), 0, "counter is reset by take");
    // cursor line was never committed
    assert!(e.drain_committed().is_empty());
}

// ---------------------------------------------------------------- C: trailing space

#[test]
fn c_trailing_space_is_significant_in_line_to_cursor_only() {
    let mut e = eng(24, 80);
    e.feed(b"<SW-TEST-01>dis cu ");
    let s = e.snapshot();
    assert_eq!(s.cursor_col, 19);
    assert_eq!(s.line_to_cursor, "<SW-TEST-01>dis cu ", "exact, trailing space kept");
    assert_eq!(s.line_full, "<SW-TEST-01>dis cu", "full line is trimmed");
    // and the prompt-relative pending input is recoverable
    assert_eq!(&s.line_to_cursor["<SW-TEST-01>".len()..], "dis cu ");
}

#[test]
fn c_question_mark_redraw_without_newline_keeps_buffer() {
    // `?` is a live key: device prints help, then redraws prompt + buffer, no newline.
    let mut e = eng(24, 80);
    e.feed(b"<SW>dis ?");
    e.feed(b"\r\n  display  Display current system information\r\n<SW>dis ");
    let s = e.snapshot();
    assert_eq!(s.line_to_cursor, "<SW>dis ");
    assert_eq!(e.drain_committed(), lines(&["<SW>dis ?", "  display  Display current system information"]));
}

// ---------------------------------------------------------------- D: wide chars

#[test]
fn d_wide_chars_columns_are_not_chars() {
    let mut e = eng(24, 80);
    e.feed("<SW>显示 ab".as_bytes());
    let s = e.snapshot();
    assert_eq!(s.cursor_col, 11, "4 + 2*2 + 1 + 2 columns");
    assert_eq!(s.line_to_cursor, "<SW>显示 ab");
    assert_eq!(s.line_to_cursor.chars().count(), 9);
}

#[test]
fn d_wide_chars_survive_scroll_and_commit() {
    let mut e = eng(3, 40);
    e.feed("显示 vlan\r\n配置\r\nc\r\nd\r\n".as_bytes());
    assert_eq!(e.drain_committed(), lines(&["显示 vlan", "配置", "c", "d"]));
}

// ---------------------------------------------------------------- E: chunking invariance

fn tricky_stream() -> Vec<u8> {
    "display\r\n显示 vlan\r\n\x1b[1D\x1b[Jab\x07\r\n---- More ----\r               \r#\r\n<SW>".as_bytes().to_vec()
}

#[test]
fn e_same_result_under_every_chunking_plan() {
    let data = tricky_stream();
    let (l0, s0, b0) = run_chunked(5, 40, &data, ChunkSpec::Recorded);
    assert_eq!(b0, 1);
    for spec in ChunkSpec::default_plans() {
        let (l, s, b) = run_chunked(5, 40, &data, spec);
        assert_eq!((&l, &s, b), (&l0, &s0, b0), "plan {spec}");
    }
    for seed in 0..50 {
        let spec = ChunkSpec::Random { seed, max: 5 };
        let (l, s, b) = run_chunked(5, 40, &data, spec);
        assert_eq!((&l, &s, b), (&l0, &s0, b0), "plan {spec}");
    }
}

#[test]
fn e_draining_after_every_chunk_gives_the_same_lines() {
    // Quiet-point timing must not change *what* is committed for ordinary output.
    let data = tricky_stream();
    let (whole, _, _) = run_chunked(5, 40, &data, ChunkSpec::Recorded);
    let mut e = eng(5, 40);
    let mut got = Vec::new();
    for b in &data {
        e.feed(&[*b]);
        got.extend(e.drain_committed());
    }
    assert_eq!(got, whole);
}

// ---------------------------------------------------------------- F: scroll stream

#[test]
fn f_scrolled_rows_are_committed_exactly_once_in_order() {
    let mut e = eng(10, 80);
    for i in 0..30 {
        e.feed(format!("line {i}\r\n").as_bytes());
    }
    let got = e.drain_committed();
    let want: Vec<String> = (0..30).map(|i| format!("line {i}")).collect();
    assert_eq!(got, want);
    assert!(e.drain_committed().is_empty());
    assert_eq!(e.snapshot().line_to_cursor, "");
}

#[test]
fn f_drain_in_the_middle_neither_loses_nor_duplicates() {
    for step in [1usize, 3, 7, 9, 10, 11, 29] {
        let mut e = eng(10, 80);
        let mut got = Vec::new();
        for i in 0..60 {
            e.feed(format!("line {i}\r\n").as_bytes());
            if i % step == 0 {
                got.extend(e.drain_committed());
            }
        }
        got.extend(e.drain_committed());
        let want: Vec<String> = (0..60).map(|i| format!("line {i}")).collect();
        assert_eq!(got, want, "drain every {step}");
    }
}

// ---------------------------------------------------------------- G: soft wrap

#[test]
fn g_soft_wrapped_row_is_one_logical_line_on_screen() {
    let mut e = eng(10, 20);
    e.feed("A".repeat(45).as_bytes());
    let s = e.snapshot();
    assert_eq!((s.cursor_row, s.cursor_col), (2, 5));
    assert_eq!(s.line_to_cursor, "A".repeat(45), "wrapped prompt+command is one logical line");
    // held: the wrapped group is not final while the cursor is in it
    assert!(e.drain_committed().is_empty());
    e.feed(b"\r\nnext\r\n");
    assert_eq!(e.drain_committed(), vec!["A".repeat(45), "next".to_string()]);
}

#[test]
fn g_wrapped_line_scrolled_off_a_tiny_screen_is_joined() {
    let mut e = eng(3, 20);
    e.feed("A".repeat(45).as_bytes());
    e.feed(b"\r\nnext\r\nmore\r\nend");
    let got = e.drain_committed();
    assert_eq!(got, vec!["A".repeat(45), "next".to_string(), "more".to_string()]);
    assert_eq!(e.snapshot().line_to_cursor, "end");
}

#[test]
fn g_wrapped_group_split_between_scrolled_and_visible_rows() {
    // First rows of the wrapped line scroll away, the rest is still visible when drained.
    let mut e = eng(3, 10);
    e.feed("B".repeat(35).as_bytes());
    e.feed(b"\r\nz\r\n");
    assert_eq!(e.drain_committed(), vec!["B".repeat(35), "z".to_string()]);
}

// ---------------------------------------------------------------- H: resize

#[test]
fn h_shrinking_does_not_duplicate_or_lose_rows() {
    let mut e = eng(10, 80);
    for i in 0..9 {
        e.feed(format!("l{i}\r\n").as_bytes());
    }
    let mut got = e.drain_committed();
    e.resize(5, 80);
    got.extend(e.drain_committed());
    e.feed(b"l9\r\nl10\r\n");
    got.extend(e.drain_committed());
    let want: Vec<String> = (0..11).map(|i| format!("l{i}")).collect();
    assert_eq!(got, want);
}

#[test]
fn h_shrinking_without_a_prior_drain_still_commits_once() {
    let mut e = eng(10, 80);
    for i in 0..9 {
        e.feed(format!("l{i}\r\n").as_bytes());
    }
    e.resize(5, 80);
    let got = e.drain_committed();
    let want: Vec<String> = (0..9).map(|i| format!("l{i}")).collect();
    assert_eq!(got, want);
    assert_eq!(e.size(), (5, 80));
}

#[test]
fn h_growing_does_not_invent_blank_rows() {
    let mut e = eng(5, 80);
    for i in 0..8 {
        e.feed(format!("l{i}\r\n").as_bytes());
    }
    let mut got = e.drain_committed();
    e.resize(20, 80);
    e.feed(b"l8\r\n");
    got.extend(e.drain_committed());
    let want: Vec<String> = (0..9).map(|i| format!("l{i}")).collect();
    assert_eq!(got, want);
}

#[test]
fn h_changing_columns_does_not_duplicate() {
    let mut e = eng(10, 80);
    e.feed(b"one\r\ntwo\r\n");
    let mut got = e.drain_committed();
    e.resize(10, 120);
    e.feed(b"three\r\n");
    got.extend(e.drain_committed());
    assert_eq!(got, lines(&["one", "two", "three"]));
}

// ---------------------------------------------------------------- beyond A-H

#[test]
fn clear_screen_and_redraw_commits_the_new_content() {
    let mut e = eng(10, 40);
    e.feed(b"old1\r\nold2\r\n");
    assert_eq!(e.drain_committed(), lines(&["old1", "old2"]));
    e.feed(b"\x1b[2J\x1b[Hnew1\r\nnew2\r\n");
    assert_eq!(e.drain_committed(), lines(&["new1", "new2"]));
}

#[test]
fn alternate_screen_commits_nothing_and_main_screen_is_intact_afterwards() {
    let mut e = eng(5, 40);
    e.feed(b"before\r\n");
    assert_eq!(e.drain_committed(), lines(&["before"]));
    e.feed(b"\x1b[?1049h");
    for i in 0..20 {
        e.feed(format!("full screen {i}\r\n").as_bytes());
    }
    let s = e.snapshot();
    assert!(s.alt_screen);
    assert!(e.drain_committed().is_empty());
    e.feed(b"\x1b[?1049l");
    assert!(!e.snapshot().alt_screen);
    e.feed(b"after\r\n");
    assert_eq!(e.drain_committed(), lines(&["after"]));
}

#[test]
fn blank_lines_are_kept_as_empty_strings() {
    let mut e = eng(10, 40);
    e.feed(b"a\r\n\r\nb\r\n");
    assert_eq!(e.drain_committed(), lines(&["a", "", "b"]));
}

#[test]
fn unhandled_sequences_are_counted_not_printed() {
    let mut e = eng(5, 40);
    e.feed(b"\x1b]133;A\x07<SW>");
    assert_eq!(e.snapshot().line_to_cursor, "<SW>");
    let d = e.diagnostics();
    assert_eq!(d.unhandled_osc, 1, "OSC 133 is reported through unhandled_osc: {:?}", d.samples);
    assert!(d.samples[0].contains("133"));
}

#[test]
fn engine_is_send() {
    fn is_send<T: Send>() {}
    is_send::<ScreenEngine>();
}

// ---------------------------------------------------------------- fixtures through the engine

#[test]
fn fixtures_give_the_same_screen_under_every_chunking_plan() {
    use replaykit::testutil::block_on;
    use replaykit::{Fixture, ReadEvent, ReplayMode, ReplayTransport, Transport};
    use std::time::Duration;

    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let mut checked = 0;
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let fx = Fixture::from_json(&std::fs::read_to_string(&path).unwrap()).unwrap();
        // Raw Telnet bytes need the IAC filter first (not part of this step).
        if fx.rx_stream().unwrap().contains(&0xFF) {
            continue;
        }
        let mut baseline: Option<(Vec<String>, replaykit::Snapshot, u32)> = None;
        for plan in ChunkSpec::default_plans() {
            let mut t = ReplayTransport::new(&fx, &plan, ReplayMode::Passive).unwrap();
            let mut e = eng(24, 120);
            block_on(async {
                loop {
                    match t.read(Duration::from_millis(50)).await.unwrap() {
                        ReadEvent::Data(d) => e.feed(&d),
                        ReadEvent::Eof => break,
                        _ => {}
                    }
                }
            });
            let got = (e.drain_committed(), e.snapshot(), e.take_bells());
            match &baseline {
                None => baseline = Some(got),
                Some(b) => assert_eq!(&got, b, "{} under {plan}", path.display()),
            }
        }
        checked += 1;
    }
    assert!(checked >= 3, "expected several non-telnet fixtures, checked {checked}");
}
