use std::io;
use std::time::{Duration, Instant};
use replaykit::classify::ScreenState;
use replaykit::profile::VendorProfile;
use replaykit::session::{Command, CommandSource, DeviceSession, Event, EventSink, Recv, RunOpts, SessionConfig};
use replaykit::telnet::TelnetConfig;
use replaykit::transport::{Caps, ReadEvent, Transport};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{broadcast, mpsc};

pub struct TokioTcpTransport {
    stream: tokio::net::TcpStream,
    start_time: Instant,
}

impl TokioTcpTransport {
    pub fn new(stream: tokio::net::TcpStream) -> Self {
        Self { stream, start_time: Instant::now() }
    }
}

impl Transport for TokioTcpTransport {
    fn caps(&self) -> Caps {
        Caps { resize: false, exec_channel: false }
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
    async fn resize(&mut self, _cols: u16, _rows: u16) -> io::Result<()> { Ok(()) }
    async fn close(&mut self) -> io::Result<()> { self.stream.shutdown().await }
}

pub struct ChannelCommandSource {
    rx: mpsc::Receiver<Command>,
}

impl CommandSource for ChannelCommandSource {
    fn try_recv(&mut self, _now_ms: u64) -> Recv {
        match self.rx.try_recv() {
            Ok(cmd) => Recv::Cmd(cmd),
            Err(mpsc::error::TryRecvError::Empty) => Recv::Empty,
            Err(mpsc::error::TryRecvError::Disconnected) => Recv::Closed,
        }
    }
}

pub struct ChannelEventSink {
    tx: broadcast::Sender<Event>,
}

impl EventSink for ChannelEventSink {
    fn send(&mut self, event: Event) -> bool {
        let _ = self.tx.send(event);
        true
    }
}

#[tokio::test]
async fn test_ruijie_enable_and_show_run() {
    println!("\n=== Testing Ruijie 10.7.0.9 enable + show run ===");
    let stream = tokio::net::TcpStream::connect("10.7.0.9:23").await.unwrap();
    let transport = TokioTcpTransport::new(stream);
    let (cmd_tx, cmd_rx) = mpsc::channel::<Command>(32);
    let (b_tx, mut b_rx) = broadcast::channel::<Event>(128);

    let mut cfg = SessionConfig::new(VendorProfile::ruijie());
    cfg.hostname_hint = Some("JXXF_Jifang_sw9".into());
    cfg.telnet = Some(TelnetConfig::default());
    cfg.rows = 24;
    cfg.cols = 80;
    cfg.ask_settle_ms = 40;
    cfg.startup_timeout_ms = 10_000;

    let source = ChannelCommandSource { rx: cmd_rx };
    let sink = ChannelEventSink { tx: b_tx.clone() };
    let mut session = DeviceSession::new(transport, source, sink, cfg);

    let session_handle = tokio::spawn(async move {
        session.run().await
    });

    // 1. Login
    let mut ready = false;
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(10) {
        if let Ok(ev) = b_rx.recv().await {
            match ev {
                Event::NeedInput { id, state: ScreenState::Login { .. } } => {
                    cmd_tx.send(Command::Answer { id, text: "admin".into(), secret: false, submit: true }).await.unwrap();
                }
                Event::NeedInput { id, state: ScreenState::Password { .. } } => {
                    cmd_tx.send(Command::Answer { id, text: "admin#2019".into(), secret: true, submit: true }).await.unwrap();
                }
                Event::Ready { prompt } => {
                    println!("Logged in! Initial prompt: {prompt}");
                    ready = true;
                    break;
                }
                _ => {}
            }
        }
    }
    assert!(ready, "Login failed");

    // 2. Test probe 'show run?' in unprivileged mode
    println!("\n--- Step 1: Probe 'show run?' in > mode ---");
    cmd_tx.send(Command::SendRaw(b"show run?".to_vec())).await.unwrap();

    let probe_start = Instant::now();
    while probe_start.elapsed() < Duration::from_millis(1500) {
        if let Ok(ev) = tokio::time::timeout(Duration::from_millis(200), b_rx.recv()).await {
            match ev {
                Ok(Event::Output(lines)) => {
                    println!("Probe Output: {:?}", lines);
                }
                Ok(Event::State(st)) => {
                    println!("Probe State: {:?}", st);
                }
                Ok(other) => {
                    println!("Probe Other: {:?}", other);
                }
                Err(_) => {}
            }
        }
    }

    // Clean up with backspaces
    let backspaces = vec![0x08; "show run".chars().count() + 1];
    cmd_tx.send(Command::SendRaw(backspaces)).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;

    // Check prompt state after backspaces
    while let Ok(ev) = b_rx.try_recv() {
        println!("After backspaces event: {:?}", ev);
    }

    // Now send '?' again!
    println!("\n--- Step 1b: Probe '?' again after cleanup ---");
    cmd_tx.send(Command::SendRaw(b"?".to_vec())).await.unwrap();
    let probe2_start = Instant::now();
    while probe2_start.elapsed() < Duration::from_millis(1500) {
        if let Ok(ev) = tokio::time::timeout(Duration::from_millis(200), b_rx.recv()).await {
            match ev {
                Ok(Event::Output(lines)) => {
                    println!("Probe2 Output: {:?}", lines);
                }
                Ok(Event::State(st)) => {
                    println!("Probe2 State: {:?}", st);
                }
                _ => {}
            }
        }
    }

    let _ = cmd_tx.send(Command::SendRaw(vec![0x08])).await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    // 3. Run 'show running-config' in unprivileged mode
    println!("\n--- Step 1: Run 'show running-config' in > mode ---");
    cmd_tx.send(Command::Run {
        id: 101,
        line: "show running-config".into(),
        opts: RunOpts::default(),
    }).await.unwrap();

    let mut run1_done = false;
    while let Ok(ev) = b_rx.recv().await {
        match ev {
            Event::Done { id, outcome, lines, end_prompt, .. } if id == 101 => {
                println!("Done 101: outcome={:?}, end_prompt={:?}", outcome, end_prompt);
                for (idx, line) in lines.iter().enumerate() {
                    println!("Line {}: len={}, repr={:?}, bytes={:?}", idx, line.len(), line, line.as_bytes());
                }
                run1_done = true;
                break;
            }
            _ => {}
        }
    }
    assert!(run1_done);

    // 3. Run 'enable' command
    println!("\n--- Step 2: Run 'enable' command ---");
    cmd_tx.send(Command::Run {
        id: 102,
        line: "enable".into(),
        opts: RunOpts::default(),
    }).await.unwrap();

    let mut enable_done = false;
    while let Ok(ev) = b_rx.recv().await {
        match ev {
            Event::NeedInput { id, state } => {
                println!("NeedInput 102: id={}, state={:?}", id, state);
                if matches!(state, ScreenState::Password { .. }) {
                    println!("-> Sending enable password 'admin#2019'");
                    cmd_tx.send(Command::Answer {
                        id,
                        text: "admin#2019".into(),
                        secret: true,
                        submit: true,
                    }).await.unwrap();
                }
            }
            Event::Done { id, outcome, lines, end_prompt, .. } if id == 102 => {
                println!("Done 102: outcome={:?}, end_prompt={:?}, lines={:?}", outcome, end_prompt, lines);
                enable_done = true;
                break;
            }
            Event::Output(l) => {
                println!("Output 102: {:?}", l);
            }
            _ => {}
        }
    }
    assert!(enable_done);

    // Test 'terminal length 0'
    println!("\n--- Step 2c: Test 'terminal length 0' ---");
    cmd_tx.send(Command::Run {
        id: 1025,
        line: "terminal length 0".into(),
        opts: RunOpts::default(),
    }).await.unwrap();
    while let Ok(ev) = b_rx.recv().await {
        if let Event::Done { id, outcome, lines, .. } = ev {
            if id == 1025 {
                println!("Done terminal length 0: outcome={:?}, lines={:?}", outcome, lines);
                break;
            }
        }
    }

    // 4. Test probe 'show run?' in privileged (#) mode
    println!("\n--- Step 2b: Probe 'show run?' in # mode ---");
    cmd_tx.send(Command::SendRaw(b"show run?".to_vec())).await.unwrap();
    let probe_priv_start = Instant::now();
    while probe_priv_start.elapsed() < Duration::from_millis(1500) {
        if let Ok(ev) = tokio::time::timeout(Duration::from_millis(200), b_rx.recv()).await {
            match ev {
                Ok(Event::Output(lines)) => {
                    println!("Priv Probe Output: {:?}", lines);
                }
                Ok(Event::State(st)) => {
                    println!("Priv Probe State: {:?}", st);
                }
                _ => {}
            }
        }
    }
    // Clean up with backspaces
    let backspaces = vec![0x08; "show run".chars().count() + 1];
    cmd_tx.send(Command::SendRaw(backspaces)).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;

    // 4. Run 'show run' in privileged mode (# mode)
    println!("\n--- Step 3: Run 'show run' in # mode ---");
    cmd_tx.send(Command::Run {
        id: 103,
        line: "show run".into(),
        opts: RunOpts { auto_page: true },
    }).await.unwrap();

    let mut show_run_priv_done = false;
    while let Ok(ev) = b_rx.recv().await {
        match ev {
            Event::Done { id, outcome, lines, end_prompt, .. } if id == 103 => {
                println!("Done 103: outcome={:?}, end_prompt={:?}, total lines={}", outcome, end_prompt, lines.len());
                show_run_priv_done = true;
                break;
            }
            _ => {}
        }
    }
    assert!(show_run_priv_done);

    let _ = cmd_tx.send(Command::Close).await;
    let _ = tokio::time::timeout(Duration::from_secs(2), session_handle).await;
}
