use replaykit::telnet::*;
use replaykit::ChunkSpec;

fn run(cfg: TelnetConfig, raw: &[u8], spec: ChunkSpec) -> Output {
    let mut f = TelnetFilter::new(cfg);
    let mut total = Output::default();
    for c in spec.split(raw, 0) {
        let o = f.feed(&c);
        total.data.extend(o.data);
        total.replies.extend(o.replies);
    }
    total
}

fn all_plans() -> Vec<ChunkSpec> {
    let mut v = ChunkSpec::default_plans();
    v.extend((0..40).map(|seed| ChunkSpec::Random { seed, max: 4 }));
    v
}

#[test]
fn real_h3c_opening_negotiation() {
    // Seen on 10.0.0.27: DO TTYPE, DO TSPEED(32), DO XDISPLOC(35)... then WILL ECHO, WILL SGA
    let raw = [
        &[IAC, DO, 24, IAC, DO, 32, IAC, DO, 35, IAC, DO, 39][..],
        &[IAC, WILL, 1, IAC, WILL, 3][..],
        &[IAC, DO, 31][..],
        b"\r\nLogin: ",
    ]
    .concat();
    let o = run(TelnetConfig::default(), &raw, ChunkSpec::Recorded);
    assert_eq!(o.data, b"\r\nLogin: ");
    let r = &o.replies;
    let has = |x: &[u8]| r.windows(x.len()).any(|w| w == x);
    assert!(has(&[IAC, WILL, 24]), "TTYPE accepted");
    assert!(has(&[IAC, WONT, 32]) && has(&[IAC, WONT, 35]) && has(&[IAC, WONT, 39]), "others refused");
    assert!(has(&[IAC, DO, 1]) && has(&[IAC, DO, 3]), "ECHO and SGA accepted");
    assert!(has(&[IAC, WILL, 31]), "NAWS accepted");
    assert!(has(&[IAC, SB, 31, 0, 200, 0, 50, IAC, SE]), "NAWS size 200x50");
}

#[test]
fn output_and_replies_are_identical_under_every_chunking() {
    let raw = [
        &[IAC, DO, 24, IAC, WILL, 1, IAC, WILL, 3, IAC, DO, 31][..],
        b"a\r\0b\r\nc",
        &[IAC, IAC],
        b"d",
        &[IAC, SB, 24, 1, IAC, SE],
        b"e\r\0\r\0               \r\0f",
        &[IAC, 241], // NOP
        b"g",
    ]
    .concat();
    let want = run(TelnetConfig::default(), &raw, ChunkSpec::Recorded);
    assert_eq!(want.data, [b"a\rb\r\nc".as_slice(), &[0xFF], b"de\r\r               \rfg"].concat());
    for p in all_plans() {
        assert_eq!(run(TelnetConfig::default(), &raw, p), want, "plan {p}");
    }
}

#[test]
fn cr_nul_is_normalised_but_cr_lf_and_lone_nul_are_kept() {
    let o = run(TelnetConfig::default(), b"x\r\0y\r\nz\0w", ChunkSpec::Recorded);
    assert_eq!(o.data, b"x\ry\r\nz\0w");
    // CR at the end of one read, NUL at the start of the next
    let mut f = TelnetFilter::new(TelnetConfig::default());
    let a = f.feed(b"ab\r");
    let b = f.feed(b"\0cd");
    assert_eq!([a.data, b.data].concat(), b"ab\rcd");
}

#[test]
fn pager_erase_arrives_clean_for_the_engine() {
    // the exact sequence reported from the real switch
    let raw = b"---- More ----\r\0\r\0               \r\0#\r\n";
    let o = run(TelnetConfig::default(), raw, ChunkSpec::Bytewise);
    assert_eq!(o.data, b"---- More ----\r\r               \r#\r\n");
    // ...and note that CR CR is two CRs: harmless for a terminal.
}

#[test]
fn iac_iac_is_a_data_byte_and_does_not_leak_into_the_next_command() {
    let o = run(TelnetConfig::default(), &[IAC, IAC, IAC, WILL, 1, b'x'], ChunkSpec::Bytewise);
    assert_eq!(o.data, [0xFF, b'x']);
    assert_eq!(o.replies, [IAC, DO, 1]);
}

#[test]
fn does_not_answer_a_state_it_is_already_in() {
    let mut f = TelnetFilter::new(TelnetConfig::default());
    let first = f.feed(&[IAC, WILL, 1]);
    let again = f.feed(&[IAC, WILL, 1]);
    assert_eq!(first.replies, [IAC, DO, 1]);
    assert!(again.replies.is_empty(), "no loop with a peer that repeats itself");
    let d1 = f.feed(&[IAC, DO, 3]);
    let d2 = f.feed(&[IAC, DO, 3]);
    assert_eq!(d1.replies, [IAC, WILL, 3]);
    assert!(d2.replies.is_empty());
    // peer withdraws: we acknowledge once
    assert_eq!(f.feed(&[IAC, DONT, 3]).replies, [IAC, WONT, 3]);
    assert!(f.feed(&[IAC, DONT, 3]).replies.is_empty());
}

#[test]
fn terminal_type_subnegotiation() {
    let mut f = TelnetFilter::new(TelnetConfig { terminal_type: "vt100".into(), window: None });
    assert_eq!(f.feed(&[IAC, DO, 24]).replies, [IAC, WILL, 24]);
    let r = f.feed(&[IAC, SB, 24, 1, IAC, SE]).replies;
    assert_eq!(r, [&[IAC, SB, 24, 0][..], b"vt100", &[IAC, SE]].concat());
    // window None: NAWS refused
    assert_eq!(f.feed(&[IAC, DO, 31]).replies, [IAC, WONT, 31]);
}

#[test]
fn naws_resize_and_iac_escaping() {
    let mut f = TelnetFilter::new(TelnetConfig::default());
    assert!(f.set_window(100, 30).is_empty(), "not negotiated yet: nothing to send");
    f.feed(&[IAC, DO, 31]);
    assert!(f.naws_active());
    // 255 columns contains the byte 0xFF in the low byte: must be doubled
    assert_eq!(f.set_window(255, 24), [IAC, SB, 31, 0, 255, 255, 0, 24, IAC, SE]);
}

#[test]
fn unterminated_subnegotiation_is_bounded_and_garbage_does_not_panic() {
    let mut f = TelnetFilter::new(TelnetConfig::default());
    let mut raw = vec![IAC, SB, 99];
    raw.extend(std::iter::repeat_n(7u8, 100_000));
    f.feed(&raw);
    let o = f.feed(&[IAC, SE, b'o', b'k']);
    assert_eq!(o.data, b"ok");
    // malformed: IAC then a random byte inside SB
    let o = f.feed(&[IAC, SB, 1, IAC, 77, b'z']);
    assert_eq!(o.data, b"z");
}

#[test]
fn encode_outgoing_matches_what_a_telnet_client_sends() {
    assert_eq!(encode_outgoing(b"admin\r"), b"admin\r\0");
    assert_eq!(encode_outgoing(b"a\r\nb"), b"a\r\nb");
    assert_eq!(encode_outgoing(&[0xFF, b'x']), [0xFF, 0xFF, b'x']);
    // round trip through our own filter
    let mut f = TelnetFilter::new(TelnetConfig::default());
    let wire = encode_outgoing(b"q\rw\r\n\xffz");
    assert_eq!(f.feed(&wire).data, b"q\rw\r\n\xffz");
}
