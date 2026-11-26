use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use replaykit::transport::{Caps, ReadEvent, Transport};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;

/// Configuration parameters for opening a hardware or virtual serial port.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SerialOpenConfig {
    pub port_name: String,
    pub baud_rate: u32,
    pub data_bits: u8,
    pub stop_bits: u8,
    pub parity: String,
    pub flow_control: String,
    pub dtr: bool,
    pub rts: bool,
}

impl Default for SerialOpenConfig {
    fn default() -> Self {
        Self {
            port_name: "COM1".to_string(),
            baud_rate: 9600,
            data_bits: 8,
            stop_bits: 1,
            parity: "none".to_string(),
            flow_control: "none".to_string(),
            dtr: true,
            rts: true,
        }
    }
}

pub fn open_configured_serial_port(
    cfg: &SerialOpenConfig,
    read_timeout_ms: u64,
) -> Result<Box<dyn serialport::SerialPort>, String> {
    let d_bits = match cfg.data_bits {
        5 => serialport::DataBits::Five,
        6 => serialport::DataBits::Six,
        7 => serialport::DataBits::Seven,
        _ => serialport::DataBits::Eight,
    };

    let s_bits = match cfg.stop_bits {
        2 => serialport::StopBits::Two,
        _ => serialport::StopBits::One,
    };

    let p_bits = match cfg.parity.trim().to_lowercase().as_str() {
        "even" => serialport::Parity::Even,
        "odd" => serialport::Parity::Odd,
        _ => serialport::Parity::None,
    };

    let flow = match cfg.flow_control.trim().to_lowercase().as_str() {
        "software" | "xonxoff" | "xon/xoff" => serialport::FlowControl::Software,
        "hardware" | "rtscts" | "rts/cts" => serialport::FlowControl::Hardware,
        _ => serialport::FlowControl::None,
    };

    let mut port = serialport::new(&cfg.port_name, cfg.baud_rate)
        .data_bits(d_bits)
        .stop_bits(s_bits)
        .parity(p_bits)
        .flow_control(flow)
        .timeout(Duration::from_millis(read_timeout_ms.max(10)))
        .open()
        .map_err(|e| {
            format!(
                "Failed to open serial port '{}' ({} baud): {}",
                cfg.port_name, cfg.baud_rate, e
            )
        })?;

    let _ = port.write_data_terminal_ready(cfg.dtr);
    let _ = port.write_request_to_send(cfg.rts);

    Ok(port)
}

/// Opens a hardware serial port with brief retry backoff so rapid Native <-> Smart mode handoffs
/// wait cleanly for the previous worker thread to finish its 12ms read poll and release the OS COM handle.
pub fn open_configured_serial_port_with_retry(
    cfg: &SerialOpenConfig,
    read_timeout_ms: u64,
) -> Result<Box<dyn serialport::SerialPort>, String> {
    let mut last_err = String::new();
    for attempt in 0..14 {
        match open_configured_serial_port(cfg, read_timeout_ms) {
            Ok(port) => return Ok(port),
            Err(e) => {
                let lower = e.to_lowercase();
                let is_busy_lock = lower.contains("access is denied")
                    || lower.contains("拒绝访问")
                    || lower.contains("permission denied")
                    || lower.contains("busy")
                    || lower.contains("in use");
                last_err = e;
                if !is_busy_lock || attempt == 13 {
                    break;
                }
                std::thread::sleep(Duration::from_millis(35));
            }
        }
    }
    Err(last_err)
}

enum SerialIoCmd {
    Write(Vec<u8>),
    SendBreak(u64),
    SetControlLines { dtr: Option<bool>, rts: Option<bool> },
    Close,
}

/// Transport wrapping a cross-platform serialport connection via a cancel-safe async bridge.
/// Avoids `SerialPort::try_clone()` which is unsupported on several Windows USB-UART drivers.
pub struct SerialPortTransport {
    rx: mpsc::UnboundedReceiver<io::Result<Vec<u8>>>,
    tx: std::sync::mpsc::Sender<SerialIoCmd>,
    alive: Arc<AtomicBool>,
    start_time: Instant,
}

fn is_serial_port_present(port_name: &str) -> bool {
    let target = port_name.trim();
    if target.is_empty() {
        return false;
    }
    serialport::available_ports()
        .map(|ports| ports.iter().any(|p| p.port_name.trim().eq_ignore_ascii_case(target)))
        .unwrap_or(true)
}

impl SerialPortTransport {
    pub fn open(cfg: &SerialOpenConfig) -> Result<Self, String> {
        let mut port = open_configured_serial_port_with_retry(cfg, 12)?;
        let (data_tx, data_rx) = mpsc::unbounded_channel::<io::Result<Vec<u8>>>();
        let (cmd_tx, cmd_rx) = std::sync::mpsc::channel::<SerialIoCmd>();
        let alive = Arc::new(AtomicBool::new(true));
        let alive_worker = Arc::clone(&alive);
        let port_name_watch = cfg.port_name.clone();
        let existed_in_enum = is_serial_port_present(&port_name_watch);

        std::thread::spawn(move || {
            let mut buf = [0u8; 2048];
            let mut last_health_check = Instant::now();
            let mut last_enum_check = Instant::now();
            while alive_worker.load(Ordering::SeqCst) {
                // 1. Drain all queued outbound write/control commands first
                while let Ok(cmd) = cmd_rx.try_recv() {
                    match cmd {
                        SerialIoCmd::Write(bytes) => {
                            if let Err(e) = port.write_all(&bytes).and_then(|_| port.flush()) {
                                let _ = data_tx.send(Err(e));
                                alive_worker.store(false, Ordering::SeqCst);
                                return;
                            }
                        }
                        SerialIoCmd::SendBreak(duration_ms) => {
                            if port.set_break().is_ok() {
                                std::thread::sleep(Duration::from_millis(duration_ms.clamp(50, 1000)));
                                let _ = port.clear_break();
                            }
                        }
                        SerialIoCmd::SetControlLines { dtr, rts } => {
                            if let Some(d) = dtr {
                                let _ = port.write_data_terminal_ready(d);
                            }
                            if let Some(r) = rts {
                                let _ = port.write_request_to_send(r);
                            }
                        }
                        SerialIoCmd::Close => {
                            alive_worker.store(false, Ordering::SeqCst);
                            return;
                        }
                    }
                }

                // 2. Perform bounded non-blocking/short-timeout read
                match port.read(&mut buf) {
                    Ok(n) if n > 0 => {
                        last_health_check = Instant::now();
                        last_enum_check = Instant::now();
                        if data_tx.send(Ok(buf[..n].to_vec())).is_err() {
                            break;
                        }
                    }
                    Ok(_) => {}
                    Err(ref e)
                        if e.kind() == io::ErrorKind::TimedOut
                            || e.kind() == io::ErrorKind::WouldBlock
                            || e.kind() == io::ErrorKind::Interrupted => {}
                    Err(e) => {
                        let _ = data_tx.send(Err(e));
                        break;
                    }
                }

                // 3. Proactive USB-UART surprise-removal detection while idle
                if last_health_check.elapsed() >= Duration::from_millis(600) {
                    last_health_check = Instant::now();
                    if let Err(e) = port.bytes_to_read() {
                        let _ = data_tx.send(Err(io::Error::new(
                            io::ErrorKind::BrokenPipe,
                            format!("Serial port '{}' disconnected: {}", port_name_watch, e),
                        )));
                        break;
                    }
                }
                if existed_in_enum && last_enum_check.elapsed() >= Duration::from_millis(1200) {
                    last_enum_check = Instant::now();
                    if !is_serial_port_present(&port_name_watch) {
                        let _ = data_tx.send(Err(io::Error::new(
                            io::ErrorKind::BrokenPipe,
                            format!("Serial port '{}' disconnected (device removed)", port_name_watch),
                        )));
                        break;
                    }
                }
            }
            alive_worker.store(false, Ordering::SeqCst);
        });

        Ok(Self {
            rx: data_rx,
            tx: cmd_tx,
            alive,
            start_time: Instant::now(),
        })
    }

    pub fn send_break(&self, duration_ms: u64) -> Result<(), String> {
        self.tx
            .send(SerialIoCmd::SendBreak(duration_ms))
            .map_err(|e| format!("Failed to send serial break signal: {}", e))
    }

    pub fn set_control_lines(&self, dtr: Option<bool>, rts: Option<bool>) -> Result<(), String> {
        self.tx
            .send(SerialIoCmd::SetControlLines { dtr, rts })
            .map_err(|e| format!("Failed to update serial DTR/RTS lines: {}", e))
    }
}

impl Drop for SerialPortTransport {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::SeqCst);
        let _ = self.tx.send(SerialIoCmd::Close);
    }
}

impl Transport for SerialPortTransport {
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
        match tokio::time::timeout(timeout, self.rx.recv()).await {
            Ok(Some(Ok(bytes))) => Ok(ReadEvent::Data(bytes)),
            Ok(Some(Err(e))) => Err(e),
            Ok(None) => Ok(ReadEvent::Eof),
            Err(_) => Ok(ReadEvent::Timeout),
        }
    }

    async fn write_all(&mut self, data: &[u8]) -> io::Result<()> {
        self.tx
            .send(SerialIoCmd::Write(data.to_vec()))
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "Serial port closed"))
    }

    async fn resize(&mut self, _cols: u16, _rows: u16) -> io::Result<()> {
        Ok(())
    }

    async fn close(&mut self) -> io::Result<()> {
        self.alive.store(false, Ordering::SeqCst);
        let _ = self.tx.send(SerialIoCmd::Close);
        Ok(())
    }
}

/// Transport wrapping a Tokio TcpStream for network Telnet connections.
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

/// Enum-dispatched device transport supporting both Telnet TCP and Serial UART sessions.
pub enum AnyTransport {
    Telnet(TokioTcpTransport),
    Serial(SerialPortTransport),
}

impl Transport for AnyTransport {
    fn caps(&self) -> Caps {
        match self {
            AnyTransport::Telnet(t) => t.caps(),
            AnyTransport::Serial(s) => s.caps(),
        }
    }

    fn now_ms(&self) -> u64 {
        match self {
            AnyTransport::Telnet(t) => t.now_ms(),
            AnyTransport::Serial(s) => s.now_ms(),
        }
    }

    async fn read(&mut self, timeout: Duration) -> io::Result<ReadEvent> {
        match self {
            AnyTransport::Telnet(t) => t.read(timeout).await,
            AnyTransport::Serial(s) => s.read(timeout).await,
        }
    }

    async fn write_all(&mut self, data: &[u8]) -> io::Result<()> {
        match self {
            AnyTransport::Telnet(t) => t.write_all(data).await,
            AnyTransport::Serial(s) => s.write_all(data).await,
        }
    }

    async fn resize(&mut self, cols: u16, rows: u16) -> io::Result<()> {
        match self {
            AnyTransport::Telnet(t) => t.resize(cols, rows).await,
            AnyTransport::Serial(s) => s.resize(cols, rows).await,
        }
    }

    async fn close(&mut self) -> io::Result<()> {
        match self {
            AnyTransport::Telnet(t) => t.close().await,
            AnyTransport::Serial(s) => s.close().await,
        }
    }
}

struct RawSerialHandle {
    tx: std::sync::mpsc::Sender<SerialIoCmd>,
    alive: Arc<AtomicBool>,
    port_name: String,
    broadcast_tx: tokio::sync::broadcast::Sender<String>,
}

/// Manages raw interactive full-duplex serial sessions for `NativeTerminal` (xterm + ZMODEM).
/// Emits `pty-data-{id}` and `pty-exit-{id}` events identical to native PTY sessions.
#[derive(Clone, Default)]
pub struct RawSerialManager {
    sessions: Arc<Mutex<HashMap<String, RawSerialHandle>>>,
}

impl RawSerialManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn has_session(&self, id: &str) -> bool {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .get(id)
            .map(|h| h.alive.load(Ordering::SeqCst))
            .unwrap_or(false)
    }

    pub fn spawn(
        &self,
        app: AppHandle,
        id: String,
        cfg: SerialOpenConfig,
    ) -> Result<(), String> {
        self.close(&id);
        self.close_by_port(&cfg.port_name);

        let mut port = open_configured_serial_port_with_retry(&cfg, 12)?;
        let (cmd_tx, cmd_rx) = std::sync::mpsc::channel::<SerialIoCmd>();
        let (broadcast_tx, _) = tokio::sync::broadcast::channel::<String>(256);
        let broadcast_worker = broadcast_tx.clone();
        let port_name_saved = cfg.port_name.clone();
        let alive = Arc::new(AtomicBool::new(true));
        let alive_worker = Arc::clone(&alive);
        let sessions_arc = Arc::clone(&self.sessions);

        let data_event = format!("pty-data-{}", id);
        let exit_event = format!("pty-exit-{}", id);
        let id_worker = id.clone();
        let port_name_watch = cfg.port_name.clone();
        let existed_in_enum = is_serial_port_present(&port_name_watch);

        // Emit serial connection banner so user immediately sees UART link parameters
        let parity_short = match cfg.parity.to_lowercase().as_str() {
            "even" => "E",
            "odd" => "O",
            _ => "N",
        };
        let banner = format!(
            "\x1b[32m[SERIAL CONNECTED] {} @ {} {}-{}-{} (Flow: {})\x1b[0m\r\n",
            cfg.port_name,
            cfg.baud_rate,
            cfg.data_bits,
            parity_short,
            cfg.stop_bits,
            cfg.flow_control.to_uppercase()
        );
        let _ = app.emit(&data_event, banner);

        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            let mut carry: Vec<u8> = Vec::new();
            let mut exit_code: i32 = 0;
            let mut last_health_check = Instant::now();
            let mut last_enum_check = Instant::now();

            while alive_worker.load(Ordering::SeqCst) {
                while let Ok(cmd) = cmd_rx.try_recv() {
                    match cmd {
                        SerialIoCmd::Write(bytes) => {
                            if port.write_all(&bytes).and_then(|_| port.flush()).is_err() {
                                exit_code = 1;
                                alive_worker.store(false, Ordering::SeqCst);
                                break;
                            }
                        }
                        SerialIoCmd::SendBreak(duration_ms) => {
                            if port.set_break().is_ok() {
                                std::thread::sleep(Duration::from_millis(duration_ms.clamp(50, 1000)));
                                let _ = port.clear_break();
                            }
                        }
                        SerialIoCmd::SetControlLines { dtr, rts } => {
                            if let Some(d) = dtr {
                                let _ = port.write_data_terminal_ready(d);
                            }
                            if let Some(r) = rts {
                                let _ = port.write_request_to_send(r);
                            }
                        }
                        SerialIoCmd::Close => {
                            alive_worker.store(false, Ordering::SeqCst);
                            break;
                        }
                    }
                }

                if !alive_worker.load(Ordering::SeqCst) {
                    break;
                }

                match port.read(&mut buf) {
                    Ok(n) if n > 0 => {
                        last_health_check = Instant::now();
                        last_enum_check = Instant::now();
                        carry.extend_from_slice(&buf[..n]);
                        let valid_up_to = match std::str::from_utf8(&carry) {
                            Ok(_) => carry.len(),
                            Err(e) => {
                                if e.error_len().is_some() {
                                    carry.len()
                                } else {
                                    e.valid_up_to()
                                }
                            }
                        };
                        if valid_up_to > 0 {
                            let chunk: Vec<u8> = carry.drain(..valid_up_to).collect();
                            let text = String::from_utf8_lossy(&chunk).to_string();
                            let _ = broadcast_worker.send(text.clone());
                            let _ = app.emit(&data_event, text);
                        }
                    }
                    Ok(_) => {}
                    Err(ref e)
                        if e.kind() == io::ErrorKind::TimedOut
                            || e.kind() == io::ErrorKind::WouldBlock
                            || e.kind() == io::ErrorKind::Interrupted => {}
                    Err(_) => {
                        exit_code = 1;
                        break;
                    }
                }

                if last_health_check.elapsed() >= Duration::from_millis(600) {
                    last_health_check = Instant::now();
                    if port.bytes_to_read().is_err() {
                        exit_code = 1;
                        break;
                    }
                }
                if existed_in_enum && last_enum_check.elapsed() >= Duration::from_millis(1200) {
                    last_enum_check = Instant::now();
                    if !is_serial_port_present(&port_name_watch) {
                        exit_code = 1;
                        break;
                    }
                }
            }

            if !carry.is_empty() {
                let tail = String::from_utf8_lossy(&carry).to_string();
                let _ = broadcast_worker.send(tail.clone());
                let _ = app.emit(&data_event, tail);
            }
            if exit_code != 0 {
                let notice = format!(
                    "\r\n\x1b[31m[SERIAL DISCONNECTED] {} removed or connection lost\x1b[0m\r\n",
                    port_name_watch
                );
                let _ = app.emit(&data_event, notice);
            }
            alive_worker.store(false, Ordering::SeqCst);
            let mut guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(&id_worker);
            drop(guard);
            let _ = app.emit(&exit_event, exit_code);
        });

        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(
            id,
            RawSerialHandle {
                tx: cmd_tx,
                alive,
                port_name: port_name_saved,
                broadcast_tx,
            },
        );
        Ok(())
    }

    /// Finds an active raw serial session ID by preferred ID or physical COM port name.
    pub fn resolve_open_port_id(&self, preferred_id: &str, port_name: &str) -> Option<String> {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if !preferred_id.is_empty() {
            if let Some(h) = guard.get(preferred_id) {
                if h.alive.load(Ordering::SeqCst) {
                    return Some(preferred_id.to_string());
                }
            }
        }
        let target = port_name.trim();
        if !target.is_empty() {
            for (k, h) in guard.iter() {
                if h.alive.load(Ordering::SeqCst) && h.port_name.trim().eq_ignore_ascii_case(target) {
                    return Some(k.clone());
                }
            }
        }
        None
    }

    /// Executes a command over an already-open Native Serial session without re-opening the OS COM handle.
    pub async fn execute_command_tap(
        &self,
        id: &str,
        command: &str,
    ) -> Result<crate::CommandOutputResult, String> {
        let (tx, mut rx) = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let h = guard
                .get(id)
                .filter(|h| h.alive.load(Ordering::SeqCst))
                .ok_or_else(|| format!("Serial session '{}' is not open", id))?;
            (h.tx.clone(), h.broadcast_tx.subscribe())
        };
        while rx.try_recv().is_ok() {}

        let started = Instant::now();
        let cmd_trim = command.trim();
        let payload = format!("{}\r", cmd_trim);
        tx.send(SerialIoCmd::Write(payload.into_bytes()))
            .map_err(|e| format!("Serial write failed: {}", e))?;

        let hard_deadline = started + Duration::from_secs(20);
        let mut last_rx = started;
        let mut collected = String::new();
        let mut pages = 0u32;

        while Instant::now() < hard_deadline {
            match tokio::time::timeout(Duration::from_millis(80), rx.recv()).await {
                Ok(Ok(chunk)) => {
                    last_rx = Instant::now();
                    collected.push_str(&chunk);
                    let tail = collected
                        .lines()
                        .last()
                        .map(str::trim)
                        .unwrap_or("");
                    if (tail.contains("--More--") || tail.contains("---- More")) && pages < 50 {
                        pages += 1;
                        let _ = tx.send(SerialIoCmd::Write(b" ".to_vec()));
                    }
                }
                Ok(Err(_)) => break,
                Err(_) => {
                    if !collected.is_empty() && last_rx.elapsed() >= Duration::from_millis(320) {
                        let tail = collected.lines().last().map(str::trim).unwrap_or("");
                        if tail.ends_with('>') || tail.ends_with('#') || tail.ends_with(']') || last_rx.elapsed() >= Duration::from_millis(700) {
                            break;
                        }
                    } else if collected.is_empty() && started.elapsed() >= Duration::from_millis(2500) {
                        break;
                    }
                }
            }
        }

        let norm = collected.replace("\r\n", "\n").replace('\r', "\n");
        let mut raw_lines: Vec<&str> = norm.lines().collect();
        if let Some(first) = raw_lines.first().map(|l| l.trim()) {
            if first == cmd_trim || first.ends_with(cmd_trim) {
                raw_lines.remove(0);
            }
        }
        if let Some(last) = raw_lines.last().map(|l| l.trim()) {
            if (last.ends_with('>') || last.ends_with('#') || last.ends_with(']')) && !last.contains(' ') {
                raw_lines.pop();
            }
        }
        let clean_lines: Vec<&str> = raw_lines
            .into_iter()
            .filter(|l| {
                let t = l.trim();
                !t.contains("--More--") && !t.contains("---- More")
            })
            .collect();

        Ok(crate::CommandOutputResult {
            stdout: clean_lines.join("\n"),
            stderr: String::new(),
            exit_code: 0,
            duration_ms: started.elapsed().as_millis() as u64,
            cwd: None,
            hostname: None,
        })
    }

    pub fn write(&self, id: &str, data: &[u8]) -> Result<(), String> {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = guard.get(id) {
            handle
                .tx
                .send(SerialIoCmd::Write(data.to_vec()))
                .map_err(|e| format!("Serial write failed: {}", e))
        } else {
            Err(format!("Serial session '{}' not found", id))
        }
    }

    pub fn send_break(&self, id: &str, duration_ms: u64) -> Result<(), String> {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = guard.get(id) {
            handle
                .tx
                .send(SerialIoCmd::SendBreak(duration_ms))
                .map_err(|e| format!("Serial break failed: {}", e))
        } else {
            Err(format!("Serial session '{}' not found", id))
        }
    }

    pub fn set_control_lines(
        &self,
        id: &str,
        dtr: Option<bool>,
        rts: Option<bool>,
    ) -> Result<(), String> {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = guard.get(id) {
            handle
                .tx
                .send(SerialIoCmd::SetControlLines { dtr, rts })
                .map_err(|e| format!("Serial control line update failed: {}", e))
        } else {
            Err(format!("Serial session '{}' not found", id))
        }
    }

    pub fn close(&self, id: &str) {
        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = guard.remove(id) {
            handle.alive.store(false, Ordering::SeqCst);
            let _ = handle.tx.send(SerialIoCmd::Close);
        }
    }

    pub fn close_by_port(&self, port_name: &str) {
        let target = port_name.trim();
        if target.is_empty() {
            return;
        }
        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let matching_ids: Vec<String> = guard
            .iter()
            .filter(|(_, h)| h.port_name.trim().eq_ignore_ascii_case(target))
            .map(|(k, _)| k.clone())
            .collect();
        for id in matching_ids {
            if let Some(handle) = guard.remove(&id) {
                handle.alive.store(false, Ordering::SeqCst);
                let _ = handle.tx.send(SerialIoCmd::Close);
            }
        }
    }
}
