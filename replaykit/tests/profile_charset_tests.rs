use replaykit::charset::{Charset, CharsetDecoder};
use replaykit::profile::{ClearStep, VendorProfile};
use replaykit::ChunkSpec;

#[test]
fn gbk_is_decoded_identically_under_every_chunking() {
    // "显示当前配置 <SW>" in GBK
    let (bytes, _, _) = encoding_rs::GBK.encode("显示当前配置 <SW>\r\n");
    let mut want = None;
    for plan in ChunkSpec::default_plans().into_iter().chain((0..30).map(|seed| ChunkSpec::Random { seed, max: 3 })) {
        let mut d = CharsetDecoder::new(Charset::Gbk);
        let mut out = Vec::new();
        for c in plan.split(&bytes, 0) {
            out.extend(d.decode(&c));
        }
        assert_eq!(String::from_utf8(out.clone()).unwrap(), "显示当前配置 <SW>\r\n", "{plan}");
        want.get_or_insert(out);
    }
}

#[test]
fn utf8_split_char_and_garbage_do_not_panic() {
    let mut d = CharsetDecoder::new(Charset::Utf8);
    let s = "配置".as_bytes();
    let mut out = d.decode(&s[..2]);
    out.extend(d.decode(&s[2..]));
    assert_eq!(String::from_utf8(out).unwrap(), "配置");
    let g = d.decode(&[0xff, 0xfe, b'a']);
    assert!(String::from_utf8(g).unwrap().ends_with('a'), "invalid bytes become U+FFFD");
}

#[test]
fn presets_have_the_documented_shape() {
    let h = VendorProfile::h3c();
    assert_eq!(h.clear, vec![ClearStep::ExactBackspaces { margin: 0 }, ClearStep::CtrlC]);
    assert!(!h.clear.contains(&ClearStep::Keys(vec![0x0b])), "never Ctrl-K on H3C/Huawei");
    assert_eq!(h.paging_disable, ["screen-length disable"]);
    assert_eq!(VendorProfile::huawei().paging_disable, ["screen-length 0 temporary"]);
    assert_eq!(VendorProfile::cisco().paging_disable, ["terminal length 0"]);
    assert!(VendorProfile::linux().paging_disable.is_empty());
    assert_eq!(VendorProfile::linux().backspace, 0x7f);
    assert_eq!(VendorProfile::h3c().pager.quit, [0x03]);
    assert_eq!(VendorProfile::cisco().pager.quit, b"q");
    for n in ["h3c", "Comware", "HUAWEI", "ios", "bash"] {
        assert!(VendorProfile::by_name(n).is_some(), "{n}");
    }
    assert!(VendorProfile::by_name("juniper").is_none());
}

#[test]
fn exact_backspaces_count_characters_not_columns() {
    let p = VendorProfile::h3c();
    let step = ClearStep::ExactBackspaces { margin: 0 };
    assert_eq!(p.clear_bytes(&step, "dis cu "), vec![0x08; 7]);
    assert_eq!(p.clear_bytes(&step, "显示 ab"), vec![0x08; 5], "2 wide chars + space + 2 = 5 chars (9 columns)");
    assert_eq!(p.clear_bytes(&ClearStep::ExactBackspaces { margin: 2 }, "ab"), vec![0x08; 4]);
    assert_eq!(VendorProfile::linux().clear_bytes(&step, "ls"), vec![0x7f; 2]);
}
