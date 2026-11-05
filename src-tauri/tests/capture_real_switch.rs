use std::io;
use std::time::{Duration, Instant};
use replaykit::{Caps, Meta, ReadEvent, RecordingTransport, Transport};
use replaykit::fixture::{Dir, Event, Fixture, Setup};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub struct TokioTcpTransport {
    stream: tokio::net::TcpStream,
    start_time: Instant,
}

impl TokioTcpTransport {
    pub fn new(stream: tokio::net::TcpStream) -> Self {
        Self {
            stream,
            start_time: Instant::now(),
        }
    }
}

impl Transport for TokioTcpTransport {
    fn caps(&self) -> Caps {
        Caps {
            resize: false,
            exec_channel: false,
        }
    }

    fn now_ms(&self) -> u64 {
        self.start_time.elapsed().as_millis() as u64
    }

    async fn read(&mut self, timeout: Duration) -> io::Result<ReadEvent> {
        let mut buf = [0u8; 4096];
        match tokio::time::timeout(timeout, self.stream.read(&mut buf)).await {
            Ok(Ok(0)) => Ok(ReadEvent::Eof),
            Ok(Ok(n)) => Ok(ReadEvent::Data(buf[..n].to_vec())),
            Ok(Err(e)) => Err(e),
            Err(_) => Ok(ReadEvent::Timeout),
        }
    }

    async fn write_all(&mut self, data: &[u8]) -> io::Result<()> {
        self.stream.write_all(data).await?;
        self.stream.flush().await
    }

    async fn resize(&mut self, _cols: u16, _rows: u16) -> io::Result<()> {
        Ok(())
    }

    async fn close(&mut self) -> io::Result<()> {
        self.stream.shutdown().await
    }
}

#[tokio::test]
#[ignore] // Run manually with: cargo test --test capture_real_switch -- --nocapture --ignored
async fn test_capture_real_h3c_session() {
    println!("\n=== Connecting to 10.0.0.27:23 ===");
    let stream = match tokio::net::TcpStream::connect("10.0.0.27:23").await {
        Ok(s) => s,
        Err(e) => {
            eprintln!("Failed to connect to 10.0.0.27:23: {e}");
            return;
        }
    };

    let raw_transport = TokioTcpTransport::new(stream);
    let mut rec = RecordingTransport::new(raw_transport);

    let mut accumulated = Vec::new();
    let mut logged_in = false;
    let mut prompt_seen = false;

    // Phase 1: Wait for login banner / username prompt
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(10) {
        match rec.read(Duration::from_millis(500)).await.unwrap() {
            ReadEvent::Data(b) => {
                accumulated.extend_from_slice(&b);
                let text = String::from_utf8_lossy(&accumulated);
                println!("[RX RAW {:?}] -> {}", b, String::from_utf8_lossy(&b));

                let lower = text.to_lowercase();
                if (lower.contains("login:") || lower.contains("username:")) && !logged_in {
                    println!("--> Sending username: admin");
                    rec.write_all(b"admin\r\n").await.unwrap();
                    logged_in = true;
                    accumulated.clear();
                } else if lower.contains("password:") && logged_in {
                    println!("--> Sending password: <secret>");
                    rec.mark_next_write_secret();
                    rec.write_all(b"KS@dmin@2022\r\n").await.unwrap();
                    accumulated.clear();
                } else if text.contains("<") && text.contains(">") {
                    println!("--> Prompt received! Prompt: {}", text.trim());
                    prompt_seen = true;
                    break;
                }
            }
            ReadEvent::Timeout => {
                let text = String::from_utf8_lossy(&accumulated);
                if text.contains("<") && text.contains(">") {
                    prompt_seen = true;
                    break;
                }
                // If switch is quiet, send an initial CRLF to nudge it
                if accumulated.is_empty() {
                    println!("--> Sending CRLF to prompt switch");
                    rec.write_all(b"\r\n").await.unwrap();
                }
            }
            ReadEvent::Eof => {
                println!("EOF received");
                break;
            }
            _ => {}
        }
    }

    if !prompt_seen {
        eprintln!("Did not reach prompt!");
        return;
    }

    println!("\n=== Successfully logged in! Testing Question Mark Probing ===");
    // 1. Keyword probe: dis cu? (without CRLF)
    tokio::time::sleep(Duration::from_millis(300)).await;
    println!("--> Sending: dis cu?");
    rec.write_all(b"dis cu?").await.unwrap();

    let mut probe_rx = Vec::new();
    let p_start = Instant::now();
    while p_start.elapsed() < Duration::from_millis(1500) {
        if let Ok(ReadEvent::Data(b)) = rec.read(Duration::from_millis(200)).await {
            probe_rx.extend_from_slice(&b);
            println!("[PROBE RX {:?}] -> {}", b, String::from_utf8_lossy(&b));
        }
    }

    // Clear line: send 10 backspaces + CRLF
    println!("--> Clearing line with 20 backspaces + CRLF");
    rec.write_all(&[0x08u8; 20]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    rec.write_all(b"\r\n").await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    while let Ok(ReadEvent::Data(_)) = rec.read(Duration::from_millis(100)).await {}

    // 2. Argument probe: dis cu ? (with space, without CRLF)
    println!("\n--> Sending: dis cu ?");
    rec.write_all(b"dis cu ?").await.unwrap();
    let p_start2 = Instant::now();
    while p_start2.elapsed() < Duration::from_millis(1500) {
        if let Ok(ReadEvent::Data(b)) = rec.read(Duration::from_millis(200)).await {
            println!("[SPACE PROBE RX {:?}] -> {}", b, String::from_utf8_lossy(&b));
        }
    }

    // Clear line with 20 backspaces + CRLF
    rec.write_all(&[0x08u8; 20]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    rec.write_all(b"\r\n").await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    while let Ok(ReadEvent::Data(_)) = rec.read(Duration::from_millis(100)).await {}

    // 3. Testing Pager and Pager Erase bytes
    println!("\n=== Testing Pager: display current-configuration ===");
    rec.write_all(b"display current-configuration\r\n").await.unwrap();
    let mut in_pager = false;
    let pg_start = Instant::now();
    while pg_start.elapsed() < Duration::from_secs(5) {
        if let Ok(ReadEvent::Data(b)) = rec.read(Duration::from_millis(300)).await {
            let s = String::from_utf8_lossy(&b);
            println!("[PAGER RX {:?}] -> {}", b, s);
            if s.contains("---- More ----") || s.contains("--More--") {
                in_pager = true;
                println!("\n>>> SAW PAGER! Sending space b' ' to observe exact erase sequence <<<");
                tokio::time::sleep(Duration::from_millis(200)).await;
                rec.write_all(b" ").await.unwrap();
                break;
            }
        }
    }

    if in_pager {
        // Collect page 2 and erase sequence
        let pg_start2 = Instant::now();
        while pg_start2.elapsed() < Duration::from_millis(1500) {
            if let Ok(ReadEvent::Data(b)) = rec.read(Duration::from_millis(200)).await {
                println!("[AFTER SPACE RX {:?}] -> {}", b, String::from_utf8_lossy(&b));
            }
        }
        // Quit pager with 'q'
        println!("--> Quitting pager with 'q'");
        rec.write_all(b"q").await.unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        while let Ok(ReadEvent::Data(_)) = rec.read(Duration::from_millis(100)).await {}
    }

    // 4. Testing Backspace
    println!("\n=== Testing Backspace sequence ===");
    rec.write_all(b"display curren").await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    while let Ok(ReadEvent::Data(b)) = rec.read(Duration::from_millis(100)).await {
        println!("[TYPE RX {:?}] -> {}", b, String::from_utf8_lossy(&b));
    }
    println!("--> Sending single Backspace b'\\x08'");
    rec.write_all(&[0x08u8]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    while let Ok(ReadEvent::Data(b)) = rec.read(Duration::from_millis(100)).await {
        println!("[BS RX {:?}] -> {}", b, String::from_utf8_lossy(&b));
    }
    rec.write_all(&[0x08u8; 15]).await.unwrap();
    rec.write_all(b"\r\n").await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    while let Ok(ReadEvent::Data(_)) = rec.read(Duration::from_millis(100)).await {}

    println!("\n=== Recording completed! Generating Fixture ===");
    let mut fx = rec.into_fixture(
        "h3c-live-captured",
        Meta {
            vendor: "h3c".into(),
            os: "comware7".into(),
            transport: "telnet".into(),
            cols: 80,
            rows: 24,
            device: Some("H3C-S5560".into()),
            sw_version: Some("Comware v7".into()),
            sanitized: false,
            synthetic: false,
            captured: Some("2026-11-04".into()),
            notes: Some("Live capture from 10.0.0.27".into()),
        },
    );

    // Redact literals
    let redacted = fx.redact_literals(&[
        ("BL3F-JG10-10.0.0.27", "SW-TEST-01"),
        ("10.0.0.27", "192.0.2.27"),
    ]).expect("redact failed");
    println!("Redacted {} sensitive instances", redacted);
    fx.meta.sanitized = true;

    println!("Total recorded events: {}", fx.events.len());
    let json = fx.to_json_pretty().unwrap();
    println!("--- JSON Preview (first 1000 chars) ---\n{}", &json[..json.len().min(1000)]);

    std::fs::write("target/live_h3c_captured.json", &json).expect("failed to write output");
    println!("Saved raw capture to target/live_h3c_captured.json");
}

#[tokio::test]
#[ignore]
async fn test_capture_real_h3c_save() {
    println!("\n=== Connecting to 10.0.0.27:23 for SAVE capture ===");
    let stream = tokio::net::TcpStream::connect("10.0.0.27:23").await.expect("connect failed");
    let raw_transport = TokioTcpTransport::new(stream);
    let mut rec = RecordingTransport::new(raw_transport);

    let mut accumulated = Vec::new();
    let mut logged_in = false;
    let mut prompt_seen = false;

    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(10) {
        match rec.read(Duration::from_millis(500)).await.unwrap() {
            ReadEvent::Data(b) => {
                accumulated.extend_from_slice(&b);
                let text = String::from_utf8_lossy(&accumulated);
                let lower = text.to_lowercase();
                if (lower.contains("login:") || lower.contains("username:")) && !logged_in {
                    rec.write_all(b"admin\r\n").await.unwrap();
                    logged_in = true;
                    accumulated.clear();
                } else if lower.contains("password:") && logged_in {
                    rec.mark_next_write_secret();
                    rec.write_all(b"KS@dmin@2022\r\n").await.unwrap();
                    accumulated.clear();
                } else if text.contains("<") && text.contains(">") {
                    prompt_seen = true;
                    break;
                }
            }
            ReadEvent::Timeout => {
                if accumulated.is_empty() {
                    rec.write_all(b"\r\n").await.unwrap();
                }
            }
            _ => {}
        }
    }

    assert!(prompt_seen, "login failed");
    tokio::time::sleep(Duration::from_millis(400)).await;
    while let Ok(ReadEvent::Data(_)) = rec.read(Duration::from_millis(100)).await {}

    // Now execute save sequence
    println!("--> Sending: save\\r\\n");
    rec.write_all(b"save\r\n").await.unwrap();

    // Step 1: wait for [Y/N]:
    let mut s_buf = Vec::new();
    let s_start = Instant::now();
    while s_start.elapsed() < Duration::from_secs(5) {
        if let Ok(ReadEvent::Data(b)) = rec.read(Duration::from_millis(200)).await {
            s_buf.extend_from_slice(&b);
            let s = String::from_utf8_lossy(&s_buf);
            println!("[SAVE S1 RX {:?}] -> {}", b, String::from_utf8_lossy(&b));
            if s.contains("[Y/N]") || s.contains("Are you sure?") {
                break;
            }
        }
    }

    // Send 'y\r\n'
    println!("--> Sending: y\\r\\n");
    tokio::time::sleep(Duration::from_millis(300)).await;
    rec.write_all(b"y\r\n").await.unwrap();

    // Step 2: wait for filename prompt
    s_buf.clear();
    let s_start2 = Instant::now();
    while s_start2.elapsed() < Duration::from_secs(5) {
        if let Ok(ReadEvent::Data(b)) = rec.read(Duration::from_millis(200)).await {
            s_buf.extend_from_slice(&b);
            let s = String::from_utf8_lossy(&s_buf);
            println!("[SAVE S2 RX {:?}] -> {}", b, String::from_utf8_lossy(&b));
            if s.contains("press the enter key") || s.contains("file name") {
                break;
            }
        }
    }

    // Send '\r\n'
    println!("--> Sending Enter: \\r\\n");
    tokio::time::sleep(Duration::from_millis(300)).await;
    rec.write_all(b"\r\n").await.unwrap();

    // Step 3: wait for overwrite [Y/N]
    s_buf.clear();
    let s_start3 = Instant::now();
    while s_start3.elapsed() < Duration::from_secs(5) {
        if let Ok(ReadEvent::Data(b)) = rec.read(Duration::from_millis(200)).await {
            s_buf.extend_from_slice(&b);
            let s = String::from_utf8_lossy(&s_buf);
            println!("[SAVE S3 RX {:?}] -> {}", b, String::from_utf8_lossy(&b));
            if s.contains("overwrite?") || s.contains("[Y/N]") {
                break;
            }
        }
    }

    // Send 'y\r\n'
    println!("--> Sending: y\\r\\n");
    tokio::time::sleep(Duration::from_millis(300)).await;
    rec.write_all(b"y\r\n").await.unwrap();

    // Step 4: wait for successfully and final prompt
    let s_start4 = Instant::now();
    while s_start4.elapsed() < Duration::from_secs(10) {
        if let Ok(ReadEvent::Data(b)) = rec.read(Duration::from_millis(300)).await {
            println!("[SAVE S4 RX {:?}] -> {}", b, String::from_utf8_lossy(&b));
            let s = String::from_utf8_lossy(&b);
            if s.contains("<") && s.contains(">") {
                println!("--> Saw prompt after save!");
                break;
            }
        }
    }

    let mut fx = rec.into_fixture(
        "h3c-comware7-save-live",
        Meta {
            vendor: "h3c".into(),
            os: "comware7".into(),
            transport: "telnet".into(),
            cols: 80,
            rows: 24,
            device: Some("H3C-S5560".into()),
            sw_version: Some("Comware v7".into()),
            sanitized: false,
            synthetic: false,
            captured: Some("2026-11-04".into()),
            notes: Some("Live capture of multi-step save from 10.0.0.27".into()),
        },
    );

    fx.redact_literals(&[
        ("BL3F-JG10-10.0.0.27", "SW-TEST-01"),
        ("10.0.0.27", "192.0.2.27"),
    ]).unwrap();
    fx.meta.sanitized = true;

    let json = fx.to_json_pretty().unwrap();
    std::fs::write("target/live_h3c_save.json", &json).expect("failed to write output");
    println!("Saved raw save capture to target/live_h3c_save.json");
}

#[test]
fn export_real_fixtures_to_replaykit() {
    let captured_path = "target/live_h3c_captured.json";
    let save_path = "target/live_h3c_save.json";

    if !std::path::Path::new(captured_path).exists() || !std::path::Path::new(save_path).exists() {
        eprintln!("Raw capture files not found yet; run live captures first");
        return;
    }

    let raw_cap: Fixture = Fixture::from_path(captured_path).expect("load captured");
    let raw_save: Fixture = Fixture::from_path(save_path).expect("load save");

    let fixtures_dir = std::path::Path::new("../replaykit/tests/fixtures");

    // 1. Export h3c_save_confirm_live.json
    let mut save_fx = raw_save.clone();
    save_fx.id = "h3c-comware7-save-multistep-live".into();
    save_fx.meta.synthetic = false;
    save_fx.meta.notes = Some("LIVE capture from 10.0.0.27 (H3C Comware 7). Three-step confirmation flow.".into());
    // Normalize timestamps starting from t=0
    let t0 = save_fx.events[0].t;
    for ev in &mut save_fx.events {
        ev.t = ev.t.saturating_sub(t0);
    }
    let save_json = save_fx.to_json_pretty().unwrap();
    std::fs::write(fixtures_dir.join("h3c_save_confirm_live.json"), save_json).unwrap();
    println!("Exported h3c_save_confirm_live.json");

    // 2. Export telnet_login_secret_live.json (events 0..=8 of raw_cap, ending at initial prompt)
    let login_events: Vec<Event> = raw_cap.events[..=8].to_vec();
    let mut login_fx = Fixture {
        schema: 1,
        id: "telnet-login-secret-live".into(),
        meta: Meta {
            vendor: "h3c".into(),
            os: "comware7".into(),
            transport: "telnet".into(),
            cols: 80,
            rows: 24,
            device: Some("H3C-S5560".into()),
            sw_version: Some("Comware v7".into()),
            sanitized: true,
            synthetic: false,
            captured: Some("2026-11-04".into()),
            notes: Some("LIVE capture from 10.0.0.27 with IAC negotiation, username, and secret password".into()),
        },
        setup: Setup::default(),
        events: login_events,
        final_expect: None,
        chunking: Vec::new(),
    };
    let t0_login = login_fx.events[0].t;
    for ev in &mut login_fx.events {
        ev.t = ev.t.saturating_sub(t0_login);
    }
    let login_json = login_fx.to_json_pretty().unwrap();
    std::fs::write(fixtures_dir.join("telnet_login_secret_live.json"), login_json).unwrap();
    println!("Exported telnet_login_secret_live.json");

    // 3. Export h3c_pager_live.json
    // Find the event where command display current-configuration is sent
    let pager_start_idx = raw_cap.events.iter().position(|e| {
        e.dir == Dir::Tx && e.text.as_deref().unwrap_or("").contains("display current-configuration")
    }).expect("find pager start");
    let pager_end_idx = raw_cap.events.iter().position(|e| {
        e.dir == Dir::Tx && e.text.as_deref().unwrap_or("") == "q"
    }).expect("find pager end");

    // Include the 'q' quit response (which is the prompt)
    let pager_events: Vec<Event> = raw_cap.events[pager_start_idx..=pager_end_idx + 1].to_vec();
    let mut pager_fx = Fixture {
        schema: 1,
        id: "h3c-comware7-display-pager-live".into(),
        meta: Meta {
            vendor: "h3c".into(),
            os: "comware7".into(),
            transport: "telnet".into(),
            cols: 80,
            rows: 24,
            device: Some("H3C-S5560".into()),
            sw_version: Some("Comware v7".into()),
            sanitized: true,
            synthetic: false,
            captured: Some("2026-11-04".into()),
            notes: Some("LIVE capture of H3C pager. Confirms erase sequence uses CR + 15 spaces + CR.".into()),
        },
        setup: Setup { hostname: Some("SW-TEST-01".into()), state: Some("IDLE".into()), ..Setup::default() },
        events: pager_events,
        final_expect: None,
        chunking: Vec::new(),
    };
    let t0_pager = pager_fx.events[0].t;
    for ev in &mut pager_fx.events {
        ev.t = ev.t.saturating_sub(t0_pager);
    }
    let pager_json = pager_fx.to_json_pretty().unwrap();
    std::fs::write(fixtures_dir.join("h3c_pager_live.json"), pager_json).unwrap();
    println!("Exported h3c_pager_live.json");

    // 4. Export h3c_backspace_live.json
    let bs_start_idx = raw_cap.events.iter().position(|e| {
        e.dir == Dir::Tx && e.text.as_deref().unwrap_or("").contains("display curren")
    }).expect("find backspace test start");
    let bs_events: Vec<Event> = raw_cap.events[bs_start_idx..].to_vec();
    let mut bs_fx = Fixture {
        schema: 1,
        id: "h3c-comware7-backspace-live".into(),
        meta: Meta {
            vendor: "h3c".into(),
            os: "comware7".into(),
            transport: "telnet".into(),
            cols: 80,
            rows: 24,
            device: Some("H3C-S5560".into()),
            sw_version: Some("Comware v7".into()),
            sanitized: true,
            synthetic: false,
            captured: Some("2026-11-04".into()),
            notes: Some("LIVE capture of Backspace key. Confirms H3C sends ESC[1D ESC[J (CSI 1 D + CSI J).".into()),
        },
        setup: Setup { hostname: Some("SW-TEST-01".into()), state: Some("IDLE".into()), ..Setup::default() },
        events: bs_events,
        final_expect: None,
        chunking: Vec::new(),
    };
    let t0_bs = bs_fx.events[0].t;
    for ev in &mut bs_fx.events {
        ev.t = ev.t.saturating_sub(t0_bs);
    }
    let bs_json = bs_fx.to_json_pretty().unwrap();
    std::fs::write(fixtures_dir.join("h3c_backspace_live.json"), bs_json).unwrap();
    println!("Exported h3c_backspace_live.json");

    // 5. Export h3c_help_probe_live.json (dis cu?)
    let probe_start = raw_cap.events.iter().position(|e| {
        e.dir == Dir::Tx && e.text.as_deref().unwrap_or("") == "dis cu?"
    }).expect("find probe start");
    let probe_end = raw_cap.events.iter().enumerate().position(|(i, e)| {
        i > probe_start && e.dir == Dir::Rx && e.text.as_deref().unwrap_or("").contains("<SW-TEST-01>dis cu")
    }).expect("find probe end");
    let probe_events: Vec<Event> = raw_cap.events[probe_start..=probe_end].to_vec();
    let mut probe_fx = Fixture {
        schema: 1,
        id: "h3c-comware7-help-probe-live".into(),
        meta: Meta {
            vendor: "h3c".into(),
            os: "comware7".into(),
            transport: "telnet".into(),
            cols: 80,
            rows: 24,
            device: Some("H3C-S5560".into()),
            sw_version: Some("Comware v7".into()),
            sanitized: true,
            synthetic: false,
            captured: Some("2026-11-04".into()),
            notes: Some("LIVE capture of keyword probe 'dis cu?'. Prompt redrawn without CRLF.".into()),
        },
        setup: Setup { hostname: Some("SW-TEST-01".into()), state: Some("IDLE".into()), ..Setup::default() },
        events: probe_events,
        final_expect: None,
        chunking: Vec::new(),
    };
    let t0_p = probe_fx.events[0].t;
    for ev in &mut probe_fx.events {
        ev.t = ev.t.saturating_sub(t0_p);
    }
    let probe_json = probe_fx.to_json_pretty().unwrap();
    std::fs::write(fixtures_dir.join("h3c_help_probe_live.json"), probe_json).unwrap();
    println!("Exported h3c_help_probe_live.json");

    // 6. Export h3c_help_probe_space_live.json (dis cu ?)
    let space_start = raw_cap.events.iter().position(|e| {
        e.dir == Dir::Tx && e.text.as_deref().unwrap_or("") == "dis cu ?"
    }).expect("find space probe start");
    let space_end = raw_cap.events.iter().enumerate().position(|(i, e)| {
        i > space_start && e.dir == Dir::Rx && e.text.as_deref().unwrap_or("").contains("<SW-TEST-01>dis cu ")
    }).expect("find space probe end");
    let space_events: Vec<Event> = raw_cap.events[space_start..=space_end].to_vec();
    let mut space_fx = Fixture {
        schema: 1,
        id: "h3c-comware7-help-probe-space-live".into(),
        meta: Meta {
            vendor: "h3c".into(),
            os: "comware7".into(),
            transport: "telnet".into(),
            cols: 80,
            rows: 24,
            device: Some("H3C-S5560".into()),
            sw_version: Some("Comware v7".into()),
            sanitized: true,
            synthetic: false,
            captured: Some("2026-11-04".into()),
            notes: Some("LIVE capture of argument probe 'dis cu ?' with trailing space.".into()),
        },
        setup: Setup { hostname: Some("SW-TEST-01".into()), state: Some("IDLE".into()), ..Setup::default() },
        events: space_events,
        final_expect: None,
        chunking: Vec::new(),
    };
    let t0_sp = space_fx.events[0].t;
    for ev in &mut space_fx.events {
        ev.t = ev.t.saturating_sub(t0_sp);
    }
    let space_json = space_fx.to_json_pretty().unwrap();
    std::fs::write(fixtures_dir.join("h3c_help_probe_space_live.json"), space_json).unwrap();
    println!("Exported h3c_help_probe_space_live.json");
}
