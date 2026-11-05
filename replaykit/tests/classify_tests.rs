use replaykit::classify::{Classifier, ScreenState as S};
use replaykit::telnet::{TelnetConfig, TelnetFilter};
use replaykit::{ChunkSpec, ScreenEngine, Snapshot};

fn snap(line: &str) -> Snapshot {
    let mut e = ScreenEngine::new(24, 200);
    e.feed(line.as_bytes());
    e.snapshot()
}

fn cls(line: &str) -> S {
    Classifier::new().classify(&snap(line))
}

fn known(host: &str) -> Classifier {
    let mut c = Classifier::new();
    c.seed_hostname(host);
    c
}

#[test]
fn pager_variants() {
    for l in ["---- More ----", " ---- More ---- ", "--More--", "-- More --", "--More-- (45%)"] {
        assert_eq!(cls(l), S::Pager, "{l:?}");
    }
    assert_ne!(cls("-- Moreover this is text"), S::Pager);
    assert_ne!(cls("more"), S::Pager);
}

#[test]
fn password_and_login() {
    for l in ["Password:", "Password: ", "Enter password:", "[sudo] password for ops: ", "Enter passphrase for key '/home/x/.ssh/id':", "密码："] {
        assert!(matches!(cls(l), S::Password { .. }), "{l:?} -> {:?}", cls(l));
    }
    for l in ["Login: ", "login:", "Username:", "switch login: ", "用户名:"] {
        assert!(matches!(cls(l), S::Login { .. }), "{l:?} -> {:?}", cls(l));
    }
    // not a request: no trailing colon / part of a sentence
    assert!(matches!(cls("Password policy applied"), S::Unknown { .. }));
}

#[test]
fn confirm_defaults() {
    let c = |l: &str| cls(l);
    assert_eq!(
        c("The current configuration will be written to the device. Are you sure? [Y/N]:"),
        S::Confirm { question: "The current configuration will be written to the device. Are you sure? [Y/N]:".into(), default: None }
    );
    assert!(matches!(c("Proceed with reload? [confirm]"), S::Confirm { default: Some(true), .. }));
    assert!(matches!(c("Continue? [Y/n] "), S::Confirm { default: Some(true), .. }));
    assert!(matches!(c("Overwrite? [y/N]"), S::Confirm { default: Some(false), .. }));
    assert!(matches!(c("Do it (yes/no)?"), S::Confirm { .. }));
    // the hint in the middle of text that continues is not a pending question
    assert!(matches!(c("answer [Y/N] is expected here, please wait"), S::Unknown { .. }));
}

#[test]
fn input_with_default_value() {
    let s = cls("Please input the file name(*.cfg)[flash:/startup.cfg]");
    assert_eq!(s, S::Input { label: "Please input the file name(*.cfg)[flash:/startup.cfg]".into(), default: "flash:/startup.cfg".into() });
    assert!(matches!(cls("Destination filename [startup-config]?"), S::Input { .. }));
    // a Comware view prompt must NOT be taken for an input
    assert!(matches!(cls("[SW-TEST-01]"), S::Prompt { .. }));
    assert!(matches!(cls("[SW-TEST-01-GigabitEthernet1/0/1]"), S::Prompt { .. }));
}

#[test]
fn any_key_and_fullscreen_and_blank() {
    assert_eq!(cls("Press any key to continue"), S::AnyKey);
    assert!(matches!(cls(""), S::Unknown { .. }));
    assert!(matches!(cls("   "), S::Unknown { .. }));
    let mut e = ScreenEngine::new(5, 40);
    e.feed(b"\x1b[?1049hTOP");
    assert_eq!(Classifier::new().classify(&e.snapshot()), S::FullScreen);
}

#[test]
fn prompt_shapes_vendors() {
    let p = |l: &str| match cls(l) {
        S::Prompt { prompt, learned: false } => prompt,
        other => panic!("{l:?} -> {other:?}"),
    };
    assert_eq!(p("<SW-TEST-01>"), "<SW-TEST-01>");
    assert_eq!(p("[SW-TEST-01]"), "[SW-TEST-01]");
    assert_eq!(p("[~SW-TEST-01]"), "[~SW-TEST-01]");
    assert_eq!(p("Router#"), "Router#");
    assert_eq!(p("Router>"), "Router>");
    assert_eq!(p("Router(config-if)#"), "Router(config-if)#");
    assert_eq!(p("ops@web01:~/app$ "), "ops@web01:~/app$ ");
    assert_eq!(p("[root@web01 ~]# "), "[root@web01 ~]# ");
    assert_eq!(p("bash-5.1$ "), "bash-5.1$ ");
    assert_eq!(p("PS C:\\Users\\ops> "), "PS C:\\Users\\ops> ");
    assert_eq!(p("C:\\Windows\\system32>"), "C:\\Windows\\system32>");
}

#[test]
fn prompt_with_input_keeps_trailing_space() {
    match cls("<SW-TEST-01>dis cu ") {
        S::PromptWithInput { prompt, input, learned: false } => {
            assert_eq!(prompt, "<SW-TEST-01>");
            assert_eq!(input, "dis cu ", "trailing space is significant");
        }
        o => panic!("{o:?}"),
    }
    assert!(matches!(cls("Router#show run"), S::PromptWithInput { .. }));
    assert!(matches!(cls("ops@h:~$ ls -la | grep x"), S::PromptWithInput { input, .. } if input == "ls -la | grep x"));
}

#[test]
fn banner_and_output_text_are_not_prompts() {
    for l in ["<<< Authorized access only >>>", "Building configuration...", "vlan 5", " description VM", "#", "Total: 5 > 3", "ls > out", "cost 5$ per month", "version 7.1.070, Release 6616"] {
        assert!(matches!(cls(l), S::Unknown { .. }), "{l:?} -> {:?}", cls(l));
    }
}

#[test]
fn known_host_wins_over_suffix_rules() {
    // What the user typed must never turn a prompt line into a password / confirm request.
    let c = known("SW-TEST-01");
    let s = c.classify(&snap("<SW-TEST-01>display password:"));
    assert!(matches!(s, S::PromptWithInput { learned: true, .. }), "{s:?}");
    let s = c.classify(&snap("<SW-TEST-01>save [Y/N]"));
    assert!(matches!(s, S::PromptWithInput { learned: true, .. }), "{s:?}");
}

#[test]
fn known_host_makes_the_family_known() {
    let c = known("SW-TEST-01");
    for l in ["<SW-TEST-01>", "[SW-TEST-01]", "[SW-TEST-01-Vlan-interface1]", "[~SW-TEST-01-GigabitEthernet1/0/1]dis th"] {
        let s = c.classify(&snap(l));
        assert!(matches!(s, S::Prompt { learned: true, .. } | S::PromptWithInput { learned: true, .. }), "{l:?} {s:?}");
    }
    // another device's prompt is only provisional
    assert!(matches!(c.classify(&snap("<OTHER>")), S::Prompt { learned: false, .. }));
    // a host that merely shares a prefix is not the family
    assert!(matches!(c.classify(&snap("[SW-TEST-010]")), S::Prompt { learned: false, .. }));
    let cisco = known("Router");
    assert!(matches!(cisco.classify(&snap("Router(config-router)#")), S::Prompt { learned: true, .. }));
}

#[test]
fn learning_needs_two_sightings_with_activity() {
    let mut c = Classifier::new();
    let s = snap("<SW-TEST-01>");
    assert!(matches!(c.observe(&s, true), S::Prompt { learned: false, .. }));
    // idle polling the same screen does not promote
    for _ in 0..10 {
        assert!(matches!(c.observe(&s, false), S::Prompt { learned: false, .. }));
    }
    assert!(c.known_hosts().is_empty());
    // output + prompt again -> learned
    assert!(matches!(c.observe(&snap("<SW-TEST-01>"), true), S::Prompt { learned: true, .. }));
    assert_eq!(c.known_hosts(), ["SW-TEST-01"]);
    // and now the Comware view is known too
    assert!(matches!(c.classify(&snap("[SW-TEST-01]")), S::Prompt { learned: true, .. }));
}

#[test]
fn a_prompt_with_input_counts_as_a_sighting() {
    let mut c = Classifier::new();
    c.observe(&snap("Router#"), true);
    let s = c.observe(&snap("Router#show ver"), true);
    assert!(matches!(s, S::PromptWithInput { learned: true, .. }), "{s:?}");
}

#[test]
fn state_names_match_fixture_vocabulary() {
    assert_eq!(cls("---- More ----").fixture_state(), "PAGING");
    assert_eq!(cls("Login:").fixture_state(), "LOGIN_USER");
    assert_eq!(cls("Password:").fixture_state(), "LOGIN_PASSWORD");
    assert_eq!(cls("Are you sure? [Y/N]:").fixture_state(), "AWAIT_INPUT");
    assert_eq!(cls("<SW>").fixture_state(), "IDLE");
}

// ---------------------------------------------------------------- full pipeline over fixtures

/// raw rx bytes -> TelnetFilter -> ScreenEngine -> Classifier, checkpoint by checkpoint.
#[test]
fn every_fixture_checkpoint_state_matches_under_every_chunking() {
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
        let host = fx.meta.device.clone().or_else(|| fx.setup.hostname.clone());
        for plan in ChunkSpec::default_plans() {
            let mut t = ReplayTransport::new(&fx, &plan, ReplayMode::Passive).unwrap();
            let mut tel = TelnetFilter::new(TelnetConfig::default());
            let mut eng = ScreenEngine::new(24, 200);
            let mut cl = Classifier::new();
            if let Some(h) = &host {
                cl.seed_hostname(h);
            }
            let mut seen = Vec::new();
            block_on(async {
                loop {
                    match t.read(Duration::from_millis(50)).await.unwrap() {
                        ReadEvent::Data(d) => eng.feed(&tel.feed(&d).data),
                        ReadEvent::Eof => break,
                        ReadEvent::Timeout | ReadEvent::Diag(_) => {}
                    }
                    for cp in t.take_checkpoints() {
                        let st = cl.classify(&eng.snapshot());
                        seen.push((cp, st));
                    }
                }
                for cp in t.take_checkpoints() {
                    seen.push((cp, cl.classify(&eng.snapshot())));
                }
            });
            for (cp, st) in seen {
                if let Some(want) = &cp.expect.state {
                    // AWAIT_INPUT also covers states we classify more precisely
                    assert_eq!(st.fixture_state(), want, "{} event #{} under {plan}: {st:?}", path.display(), cp.event_index);
                }
                if let Some(p) = &cp.expect.prompt {
                    assert_eq!(st.prompt(), Some(p.as_str()), "{} event #{} under {plan}", path.display(), cp.event_index);
                }
            }
        }
        checked += 1;
    }
    assert!(checked >= 5);
}
