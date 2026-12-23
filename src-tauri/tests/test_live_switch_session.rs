use std::io;
use std::time::{Duration, Instant};
use replaykit::classify::ScreenState;
use replaykit::profile::VendorProfile;
use replaykit::session::{Command, CommandSource, DeviceSession, Event, EventSink, Outcome, Recv, RunOpts, SessionConfig};
use replaykit::telnet::TelnetConfig;
use replaykit::transport::{Caps, ReadEvent, Transport};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;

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
    tx: mpsc::UnboundedSender<Event>,
}

impl EventSink for ChannelEventSink {
    fn send(&mut self, event: Event) -> bool {
        self.tx.send(event).is_ok()
    }
}

#[tokio::test]
async fn test_live_h3c_switch_device_session() {
    println!("\n=== Connecting to real H3C switch at 10.0.0.27:23 ===");
    let stream = match tokio::net::TcpStream::connect("10.0.0.27:23").await {
        Ok(s) => s,
        Err(e) => {
            eprintln!("Skipping live switch test (switch unreachable): {e}");
            return;
        }
    };

    let transport = TokioTcpTransport::new(stream);
    let (cmd_tx, cmd_rx) = mpsc::channel::<Command>(32);
    let (event_tx, mut event_rx) = mpsc::unbounded_channel::<Event>();

    let mut cfg = SessionConfig::new(VendorProfile::h3c());
    cfg.hostname_hint = Some("SW-TEST-01".into());
    cfg.telnet = Some(TelnetConfig::default());
    cfg.rows = 24;
    cfg.cols = 80;
    cfg.ask_settle_ms = 40;
    cfg.startup_timeout_ms = 10_000;

    let source = ChannelCommandSource { rx: cmd_rx };
    let sink = ChannelEventSink { tx: event_tx };
    let mut session = DeviceSession::new(transport, source, sink, cfg);

    let session_handle = tokio::spawn(async move {
        session.run().await
    });

    let mut ready = false;
    let mut version_done = false;
    let mut save_done = false;

    let timeout_deadline = Instant::now() + Duration::from_secs(30);

    while Instant::now() < timeout_deadline {
        match tokio::time::timeout(Duration::from_millis(500), event_rx.recv()).await {
            Ok(Some(ev)) => {
                match &ev {
                    Event::NeedInput { id, state } => {
                        println!("[EVENT] NeedInput (id={}, state={:?})", id, state);
                        match state {
                            ScreenState::Login { .. } => {
                                println!("-> Answering username 'admin'");
                                cmd_tx.send(Command::Answer {
                                    id: *id,
                                    text: "admin".into(),
                                    secret: false,
                                    submit: true,
                                }).await.unwrap();
                            }
                            ScreenState::Password { .. } => {
                                println!("-> Answering password '<secret>'");
                                cmd_tx.send(Command::Answer {
                                    id: *id,
                                    text: "KS@dmin@2022".into(),
                                    secret: true,
                                    submit: true,
                                }).await.unwrap();
                            }
                            ScreenState::Confirm { default, question } => {
                                println!("-> Answering Confirm (question={:?}, default={:?}) with 'Y'", question, default);
                                cmd_tx.send(Command::Answer {
                                    id: *id,
                                    text: "Y".into(),
                                    secret: false,
                                    submit: true,
                                }).await.unwrap();
                            }
                            ScreenState::Input { label, default } => {
                                println!("-> Got INPUT NeedInput (label={:?}, default={:?}), answering with empty submit (Enter)", label, default);
                                cmd_tx.send(Command::Answer {
                                    id: *id,
                                    text: "".into(),
                                    secret: false,
                                    submit: true,
                                }).await.unwrap();
                            }
                            ScreenState::Pager => {
                                println!("-> Got PAGER NeedInput! Answering with ' '");
                                cmd_tx.send(Command::Answer {
                                    id: *id,
                                    text: " ".into(),
                                    secret: false,
                                    submit: false,
                                }).await.unwrap();
                            }
                            _ => {
                                println!("-> Unhandled NeedInput state: {:?}", state);
                            }
                        }
                    }
                    Event::Ready { prompt } => {
                        println!("[EVENT] Session is Ready! Prompt: {prompt}");
                        ready = true;
                        // 1. First command: display current-configuration with manual paging
                        println!("-> Running command: int gi1/0/10");
                        cmd_tx.send(Command::Run {
                            id: 100,
                            line: "int gi1/0/10".into(),
                            opts: RunOpts::default(),
                        }).await.unwrap();
                    }
                    Event::Output(lines) => {
                        println!("[EVENT] Output chunk: {} lines -> {:?}", lines.len(), lines);
                    }
                    Event::Done { id, outcome, lines, end_prompt, .. } => {
                        println!("[EVENT] Command Done (id={}, outcome={:?}, end_prompt={:?}, lines={})", id, outcome, end_prompt, lines.len());
                        if *id == 100 {
                            assert_eq!(*outcome, Outcome::Completed);
                            println!("-> int gi1/0/10 completed! Now running display current-configuration (manual paging)");
                            cmd_tx.send(Command::Run {
                                id: 101,
                                line: "display current-configuration".into(),
                                opts: RunOpts { auto_page: false },
                            }).await.unwrap();
                        } else if *id == 101 {
                            assert_eq!(*outcome, Outcome::Completed);
                            version_done = true;
                            // 3. Third command: interactive save (test confirmation flow)
                            println!("-> Running command: save");
                            cmd_tx.send(Command::Run {
                                id: 102,
                                line: "save".into(),
                                opts: RunOpts::default(),
                            }).await.unwrap();
                        } else if *id == 102 {
                            assert_eq!(*outcome, Outcome::Completed);
                            save_done = true;
                            break;
                        }
                    }
                    Event::Raw(bytes) => {
                        print!("{}", String::from_utf8_lossy(bytes));
                    }
                    Event::State(st) => {
                        println!("[EVENT] State: {:?}", st);
                    }
                    Event::Closed(reason) => {
                        println!("[EVENT] Session closed: {:?}", reason);
                        break;
                    }
                    Event::Diag(d) => {
                        println!("[DIAG] {}", d);
                    }
                    Event::Bell(_) => {}
                }
            }
            Ok(None) => break,
            Err(_) => {}
        }
    }

    assert!(ready, "Session should have reached Ready state");
    assert!(version_done, "Version command should have completed");
    assert!(save_done, "Save command should have completed");

    // Cleanly close session
    let _ = cmd_tx.send(Command::Close).await;
    let _ = tokio::time::timeout(Duration::from_secs(3), session_handle).await;
    println!("\n=== Live H3C switch test PASSED! Both commands completed successfully! ===");
}
