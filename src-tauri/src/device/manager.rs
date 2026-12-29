use std::collections::HashMap;
use std::net::ToSocketAddrs;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use replaykit::classify::ScreenState;
use replaykit::profile::VendorProfile;
use replaykit::session::{
    Command, DeviceSession, Event, Outcome, RunOpts, SessionConfig, SessionEnd,
};
use replaykit::telnet::TelnetConfig;
use tauri::{AppHandle, Emitter};
use tokio::sync::{broadcast, mpsc};

use crate::device::channel::{format_need_input_line, TauriDeviceEventSink, TokioCommandSource};
use crate::device::transport::{AnyTransport, SerialOpenConfig, SerialPortTransport, TokioTcpTransport};
use crate::remote::{RemoteSessionConfig, TelnetAuthResult, TelnetConnectResult};
use crate::CommandOutputResult;

static NEXT_CMD_ID: AtomicU64 = AtomicU64::new(1);

/// Global registry of active network device sessions.
static GLOBAL_SESSIONS: LazyLock<Mutex<HashMap<String, Arc<ActiveDeviceSession>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Returns the last prompt recorded for an active device session, if one exists.
pub fn get_active_prompt(session_id: &str) -> Option<String> {
    let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    guard.get(session_id).and_then(|s| s.last_prompt.lock().unwrap_or_else(|e| e.into_inner()).clone())
}

/// Represents an active, managed network device session running the DeviceSession actor.
pub struct ActiveDeviceSession {
    pub session_id: String,
    pub cmd_tx: mpsc::Sender<Command>,
    pub broadcast_tx: broadcast::Sender<Event>,
    pub last_prompt: Arc<Mutex<Option<String>>>,
    pub is_logged_in: Arc<AtomicBool>,
    pub current_state: Arc<Mutex<ScreenState>>,
    pub active_stream_id: Arc<Mutex<Option<String>>>,
    pub emit_unsolicited: Arc<AtomicBool>,
    pub is_alive: Arc<AtomicBool>,
    pub active_cmd_id: Arc<AtomicU64>,
    pub host: String,
    pub port: u16,
    pub pager_quit: Vec<u8>,
    pub banner: Arc<Mutex<String>>,
    _task_handle: tokio::task::JoinHandle<()>,
}

#[derive(Clone, Default)]
pub struct DeviceSessionManager;

impl DeviceSessionManager {
    pub fn new() -> Self {
        Self
    }

    /// Checks if a session with the given ID exists and is still alive.
    pub fn has_session(&self, id: &str) -> bool {
        let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(sess) = guard.get(id) {
            sess.is_alive.load(Ordering::SeqCst)
        } else {
            false
        }
    }

    /// Resolves an already-open Serial session ID either by exact `preferred_id` or by matching hardware `port_name` (e.g. `COM3`),
    /// preventing exclusive OS serial-port lock collisions (`Access is denied`) when AI Copilot executes commands.
    pub fn resolve_serial_session_id(&self, preferred_id: &str, port_name: &str) -> Option<String> {
        let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        if !preferred_id.is_empty() {
            if let Some(sess) = guard.get(preferred_id) {
                if sess.is_alive.load(Ordering::SeqCst) {
                    return Some(sess.session_id.clone());
                }
            }
        }
        let target_port = port_name.trim();
        if !target_port.is_empty() {
            for sess in guard.values() {
                if sess.is_alive.load(Ordering::SeqCst)
                    && sess.host.trim().eq_ignore_ascii_case(target_port)
                {
                    return Some(sess.session_id.clone());
                }
            }
        }
        None
    }

    /// Resolves an already-open Telnet session ID either by exact `preferred_id` or by matching `(host, port)`.
    pub fn resolve_telnet_session_id(
        &self,
        preferred_id: &str,
        host: &str,
        port: u16,
    ) -> Option<String> {
        let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        if !preferred_id.is_empty() {
            if let Some(sess) = guard.get(preferred_id) {
                if sess.is_alive.load(Ordering::SeqCst) {
                    return Some(sess.session_id.clone());
                }
            }
        }
        let target_host = host.trim();
        if !target_host.is_empty() {
            for sess in guard.values() {
                if sess.is_alive.load(Ordering::SeqCst)
                    && sess.host.trim().eq_ignore_ascii_case(target_host)
                    && sess.port == port
                {
                    return Some(sess.session_id.clone());
                }
            }
        }
        None
    }

    /// Checks whether the underlying connection is alive.
    pub fn is_alive(&self, id: &str) -> bool {
        self.has_session(id)
    }

    /// Returns the last detected prompt string for the session.
    pub fn get_prompt(&self, id: &str) -> Option<String> {
        get_active_prompt(id)
    }

    /// Returns the currently active command ID (if awaiting input like Pager/Confirm/Password), or 0 if idle.
    pub fn get_active_cmd_id(&self, id: &str) -> u64 {
        let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(id).map(|s| s.active_cmd_id.load(Ordering::SeqCst)).unwrap_or(0)
    }

    /// Answers the currently active awaiting command (e.g. Pager space, Confirm Y/N, Password).
    pub fn answer_active(
        &self,
        id: &str,
        text: &str,
        secret: bool,
        submit: bool,
    ) -> Result<(), String> {
        let sess = {
            let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(id).cloned().ok_or_else(|| format!("Session '{}' not found", id))?
        };
        let req_id = sess.active_cmd_id.load(Ordering::SeqCst);
        let cmd = Command::Answer {
            id: req_id,
            text: text.to_string(),
            secret,
            submit,
        };
        if sess.cmd_tx.try_send(cmd).is_err() {
            let cmd_tx = sess.cmd_tx.clone();
            let answer_cmd = Command::Answer {
                id: req_id,
                text: text.to_string(),
                secret,
                submit,
            };
            tauri::async_runtime::spawn(async move {
                let _ = cmd_tx.send(answer_cmd).await;
            });
        }
        Ok(())
    }

    /// Sends raw user keystrokes to the device session (for interactive terminal tabs).
    pub fn send_raw(&self, id: &str, data: &[u8]) -> Result<(), String> {
        let sess = {
            let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(id).cloned().ok_or_else(|| format!("Session '{}' not found", id))?
        };

        let cmd = Command::SendRaw(data.to_vec());
        if sess.cmd_tx.try_send(cmd).is_err() {
            let cmd_tx = sess.cmd_tx.clone();
            let payload = data.to_vec();
            tauri::async_runtime::spawn(async move {
                let _ = cmd_tx.send(Command::SendRaw(payload)).await;
            });
        }

        Ok(())
    }

    /// Answers an interactive NeedInput prompt.
    pub fn answer(
        &self,
        id: &str,
        req_id: u64,
        text: &str,
        secret: bool,
        submit: bool,
    ) -> Result<(), String> {
        let sess = {
            let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(id).cloned().ok_or_else(|| format!("Session '{}' not found", id))?
        };

        let cmd = Command::Answer {
            id: req_id,
            text: text.to_string(),
            secret,
            submit,
        };
        if sess.cmd_tx.try_send(cmd).is_err() {
            let cmd_tx = sess.cmd_tx.clone();
            let answer_cmd = Command::Answer {
                id: req_id,
                text: text.to_string(),
                secret,
                submit,
            };
            tauri::async_runtime::spawn(async move {
                let _ = cmd_tx.send(answer_cmd).await;
            });
        }

        Ok(())
    }

    /// Quits an active device pagination (`--More--`) using the vendor's clean pager-quit byte sequence,
    /// or falls back to `Interrupt` if a `Command::Run` is currently active.
    pub fn quit_pager(&self, id: &str) -> Result<(), String> {
        let sess = {
            let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(id).cloned().ok_or_else(|| format!("Session '{}' not found", id))?
        };
        if sess.active_cmd_id.load(Ordering::SeqCst) > 0 {
            return self.interrupt(id);
        }
        let quit_bytes = if sess.pager_quit.is_empty() {
            b"q".to_vec()
        } else {
            sess.pager_quit.clone()
        };
        if sess.cmd_tx.try_send(Command::SendRaw(quit_bytes.clone())).is_err() {
            let cmd_tx = sess.cmd_tx.clone();
            tauri::async_runtime::spawn(async move {
                let _ = cmd_tx.send(Command::SendRaw(quit_bytes)).await;
            });
        }
        Ok(())
    }

    /// Sends an interrupt (Ctrl+C) to cancel any running command.
    pub fn interrupt(&self, id: &str) -> Result<(), String> {
        let sess = {
            let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(id).cloned().ok_or_else(|| format!("Session '{}' not found", id))?
        };

        if sess.cmd_tx.try_send(Command::Interrupt).is_err() {
            let cmd_tx = sess.cmd_tx.clone();
            tauri::async_runtime::spawn(async move {
                let _ = cmd_tx.send(Command::Interrupt).await;
            });
        }

        Ok(())
    }

    /// Resizes the virtual terminal window and issues NAWS window negotiation if applicable.
    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let sess = {
            let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(id).cloned().ok_or_else(|| format!("Session '{}' not found", id))?
        };

        if sess.cmd_tx.try_send(Command::Resize { cols, rows }).is_err() {
            let cmd_tx = sess.cmd_tx.clone();
            tauri::async_runtime::spawn(async move {
                let _ = cmd_tx.send(Command::Resize { cols, rows }).await;
            });
        }

        Ok(())
    }

    /// Closes and cleans up a device session.
    pub fn close_session(&self, id: &str) {
        let opt_sess = {
            let mut guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(id)
        };

        if let Some(sess) = opt_sess {
            sess.is_alive.store(false, Ordering::SeqCst);
            sess.is_logged_in.store(false, Ordering::SeqCst);
            if sess.cmd_tx.try_send(Command::Close).is_err() {
                let cmd_tx = sess.cmd_tx.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = cmd_tx.send(Command::Close).await;
                });
            }
        }
    }

    /// Closes all active managed device sessions holding a given physical serial port (e.g. `COM9`)
    /// so Native Terminal (`RawSerialManager`) can acquire the exclusive OS COM handle cleanly.
    pub fn close_sessions_for_port(&self, port_name: &str) {
        let target = port_name.trim();
        if target.is_empty() {
            return;
        }
        let matching_ids: Vec<String> = {
            let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .iter()
                .filter(|(_, s)| s.host.trim().eq_ignore_ascii_case(target))
                .map(|(k, _)| k.clone())
                .collect()
        };
        for id in matching_ids {
            self.close_session(&id);
        }
    }

    /// Closes all active Telnet/Serial managed device sessions cleanly on application exit.
    pub fn close_all(&self) {
        let all_ids: Vec<String> = {
            let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            guard.keys().cloned().collect()
        };
        for id in all_ids {
            self.close_session(&id);
        }
    }

    /// Establishes or retrieves a Telnet session using the DeviceSession actor.
    pub async fn connect_telnet(
        &self,
        app: AppHandle,
        sess_cfg: &RemoteSessionConfig,
        language: Option<&str>,
    ) -> Result<TelnetConnectResult, String> {
        let session_id = sess_cfg.id.clone();
        let host = sess_cfg.host.as_deref().unwrap_or("127.0.0.1").to_string();
        let port = sess_cfg.port.unwrap_or(23);

        // Check if an existing healthy session is already established
        {
            let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = guard.get(&session_id) {
                if existing.is_alive.load(Ordering::SeqCst) && existing.is_logged_in.load(Ordering::SeqCst) {
                    let banner = existing.banner.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    let prompt = existing.last_prompt.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    return Ok(TelnetConnectResult {
                        banner,
                        is_logged_in: true,
                        prompt,
                        needs_user: false,
                        needs_password: false,
                        interactive_prompt: None,
                        error: None,
                    });
                }
            }
        }

        // Clean up any stale dead session
        self.close_session(&session_id);

        let is_zh = language.map(|l| l.starts_with("zh")).unwrap_or(false);
        let addr_str = format!("{}:{}", host, port);
        let socket_addrs: Vec<std::net::SocketAddr> = addr_str
            .to_socket_addrs()
            .map_err(|e| format!("Failed to resolve {}: {}", addr_str, e))?
            .collect();

        if socket_addrs.is_empty() {
            return Err(if is_zh {
                format!("主机 '{}' 未解析到有效 IP 地址", host)
            } else {
                format!("Host '{}' has no resolved IP address", host)
            });
        }

        let stream = tokio::time::timeout(
            Duration::from_millis(4000),
            tokio::net::TcpStream::connect(&socket_addrs[0]),
        )
        .await
        .map_err(|_| {
            if is_zh {
                format!("连接超时 (4000ms): 目标主机未响应 [{}]", addr_str)
            } else {
                format!("Connection timeout (4000ms): host unresponsive [{}]", addr_str)
            }
        })?
        .map_err(|e| format!("TCP connection failed: {}", e))?;

        let transport = AnyTransport::Telnet(TokioTcpTransport::new(stream));
        let (cmd_tx, cmd_rx) = mpsc::channel::<Command>(64);
        let (broadcast_tx, mut initial_rx) = broadcast::channel::<Event>(256);

        let last_prompt = Arc::new(Mutex::new(None));
        let is_logged_in = Arc::new(AtomicBool::new(false));
        let current_state = Arc::new(Mutex::new(ScreenState::Unknown { line: String::new() }));
        let active_stream_id = Arc::new(Mutex::new(None));
        let emit_unsolicited = Arc::new(AtomicBool::new(false));
        let is_alive = Arc::new(AtomicBool::new(true));
        let active_cmd_id = Arc::new(AtomicU64::new(0));
        let banner_text = Arc::new(Mutex::new(String::new()));

        // Select vendor profile based on session config hints
        let profile = if let Some(ref dt) = sess_cfg.device_type {
            VendorProfile::by_name(dt).unwrap_or_else(VendorProfile::h3c)
        } else {
            let name_lower = sess_cfg.name.to_lowercase();
            if name_lower.contains("huawei") || name_lower.contains("vrp") {
                VendorProfile::huawei()
            } else if name_lower.contains("cisco") || name_lower.contains("ios") {
                VendorProfile::cisco()
            } else if name_lower.contains("ruijie") || name_lower.contains("rgos") {
                VendorProfile::ruijie()
            } else if name_lower.contains("zte") || name_lower.contains("maipu") || name_lower.contains("arista") {
                VendorProfile::cisco()
            } else if name_lower.contains("linux") {
                VendorProfile::linux()
            } else {
                VendorProfile::h3c()
            }
        };

        let pager_quit = profile.pager.quit.clone();
        let mut cfg = SessionConfig::new(profile);
        cfg.hostname_hint = Some(host.clone());
        cfg.telnet = Some(TelnetConfig::default());
        cfg.rows = 40;
        cfg.cols = 132;
        cfg.flush_ms = 25;
        cfg.quiet_ms = 35;
        cfg.ask_settle_ms = 40;
        cfg.startup_timeout_ms = 120_000;

        let source = TokioCommandSource::new(cmd_rx);
        let sink = TauriDeviceEventSink::new(
            session_id.clone(),
            Some(app.clone()),
            Arc::clone(&last_prompt),
            Arc::clone(&is_logged_in),
            Arc::clone(&current_state),
            Arc::clone(&active_stream_id),
            Arc::clone(&emit_unsolicited),
            broadcast_tx.clone(),
            sess_cfg.encoding.clone(),
        );

        let mut session = DeviceSession::new(transport, source, sink, cfg);
        let is_alive_clone = Arc::clone(&is_alive);
        let is_logged_in_clone = Arc::clone(&is_logged_in);
        let session_id_task = session_id.clone();
        let host_task = host.clone();
        let app_task = app.clone();

        let task_handle = tokio::spawn(async move {
            let end = session.run().await;
            let was_expected_close = !is_alive_clone.swap(false, Ordering::SeqCst);
            is_logged_in_clone.store(false, Ordering::SeqCst);
            {
                let mut guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(cur) = guard.get(&session_id_task) {
                    if Arc::ptr_eq(&cur.is_alive, &is_alive_clone) {
                        guard.remove(&session_id_task);
                    }
                }
            }
            if !was_expected_close {
                let reason = match end {
                    SessionEnd::Error(e) => e,
                    SessionEnd::Eof => format!("Telnet connection '{}' closed by remote host", host_task),
                    SessionEnd::Closed | SessionEnd::SinkGone => {
                        format!("Telnet connection '{}' closed", host_task)
                    }
                };
                let _ = app_task.emit(
                    "device-disconnected",
                    serde_json::json!({
                        "session_id": session_id_task,
                        "reason": reason,
                    }),
                );
            }
        });

        let active_session = Arc::new(ActiveDeviceSession {
            session_id: session_id.clone(),
            cmd_tx: cmd_tx.clone(),
            broadcast_tx: broadcast_tx.clone(),
            last_prompt: Arc::clone(&last_prompt),
            is_logged_in: Arc::clone(&is_logged_in),
            current_state: Arc::clone(&current_state),
            active_stream_id: Arc::clone(&active_stream_id),
            emit_unsolicited: Arc::clone(&emit_unsolicited),
            is_alive: Arc::clone(&is_alive),
            active_cmd_id: Arc::clone(&active_cmd_id),
            host,
            port,
            pager_quit,
            banner: Arc::clone(&banner_text),
            _task_handle: task_handle,
        });

        {
            let mut guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(session_id.clone(), Arc::clone(&active_session));
        }

        // Automated initial authentication & setup dialog inspection sequence
        let user_opt = sess_cfg.user.clone().filter(|u| !u.trim().is_empty());
        let pass_opt = sess_cfg.password.clone().filter(|p| !p.trim().is_empty());
        let mut used_auto_auth = false;

        let timeout_deadline = Instant::now() + Duration::from_secs(12);
        let mut banner_lines = Vec::new();

        while Instant::now() < timeout_deadline {
            match tokio::time::timeout(Duration::from_millis(300), initial_rx.recv()).await {
                Ok(Ok(ev)) => match ev {
                    Event::Output(lines) => {
                        banner_lines.extend(lines);
                    }
                    Event::NeedInput { id, state } => match &state {
                        ScreenState::AnyKey => {
                            banner_lines.push("Press RETURN to get started!".to_string());
                            let _ = cmd_tx
                                .send(Command::Answer {
                                    id,
                                    text: String::new(),
                                    secret: false,
                                    submit: true,
                                })
                                .await;
                        }
                        ScreenState::Login { .. } => {
                            if let Some(ref u) = user_opt {
                                used_auto_auth = true;
                                let _ = cmd_tx
                                    .send(Command::Answer {
                                        id,
                                        text: u.clone(),
                                        secret: false,
                                        submit: true,
                                    })
                                    .await;
                            } else {
                                let prompt_line = format_need_input_line(&state).map(|(l, _)| l);
                                let banner = banner_lines.join("\n");
                                *banner_text.lock().unwrap_or_else(|e| e.into_inner()) = banner.clone();
                                emit_unsolicited.store(true, Ordering::SeqCst);
                                return Ok(TelnetConnectResult {
                                    banner,
                                    is_logged_in: false,
                                    prompt: None,
                                    needs_user: true,
                                    needs_password: false,
                                    interactive_prompt: prompt_line,
                                    error: None,
                                });
                            }
                        }
                        ScreenState::Password { .. } => {
                            if let Some(ref p) = pass_opt {
                                used_auto_auth = true;
                                let _ = cmd_tx
                                    .send(Command::Answer {
                                        id,
                                        text: p.clone(),
                                        secret: true,
                                        submit: true,
                                    })
                                    .await;
                            } else {
                                let prompt_line = format_need_input_line(&state).map(|(l, _)| l);
                                let banner = banner_lines.join("\n");
                                *banner_text.lock().unwrap_or_else(|e| e.into_inner()) = banner.clone();
                                emit_unsolicited.store(true, Ordering::SeqCst);
                                return Ok(TelnetConnectResult {
                                    banner,
                                    is_logged_in: false,
                                    prompt: None,
                                    needs_user: false,
                                    needs_password: true,
                                    interactive_prompt: prompt_line,
                                    error: None,
                                });
                            }
                        }
                        ScreenState::Confirm { .. } | ScreenState::Input { .. } => {
                            let prompt_line = format_need_input_line(&state).map(|(l, _)| l);
                            let banner = banner_lines.join("\n");
                            *banner_text.lock().unwrap_or_else(|e| e.into_inner()) = banner.clone();
                            emit_unsolicited.store(true, Ordering::SeqCst);
                            return Ok(TelnetConnectResult {
                                banner,
                                is_logged_in: false,
                                prompt: None,
                                needs_user: false,
                                needs_password: false,
                                interactive_prompt: prompt_line,
                                error: None,
                            });
                        }
                        _ => {}
                    },
                    Event::Ready { prompt } => {
                        let banner = clean_auto_login_banner(&banner_lines, user_opt.as_deref(), used_auto_auth);
                        *banner_text.lock().unwrap_or_else(|e| e.into_inner()) = banner.clone();
                        emit_unsolicited.store(true, Ordering::SeqCst);
                        return Ok(TelnetConnectResult {
                            banner,
                            is_logged_in: true,
                            prompt: Some(prompt),
                            needs_user: false,
                            needs_password: false,
                            interactive_prompt: None,
                            error: None,
                        });
                    }
                    Event::Closed(reason) => {
                        return Err(format!("Telnet session closed during startup: {:?}", reason));
                    }
                    _ => {}
                },
                Ok(Err(_)) => {
                    break;
                }
                Err(_) => {}
            }
        }

        emit_unsolicited.store(true, Ordering::SeqCst);
        if is_logged_in.load(Ordering::SeqCst) {
            let banner = clean_auto_login_banner(&banner_lines, user_opt.as_deref(), used_auto_auth);
            *banner_text.lock().unwrap_or_else(|e| e.into_inner()) = banner.clone();
            let prompt = last_prompt.lock().unwrap_or_else(|e| e.into_inner()).clone();
            Ok(TelnetConnectResult {
                banner,
                is_logged_in: true,
                prompt,
                needs_user: false,
                needs_password: false,
                interactive_prompt: None,
                error: None,
            })
        } else {
            let banner = banner_lines.join("\n");
            *banner_text.lock().unwrap_or_else(|e| e.into_inner()) = banner.clone();
            Ok(TelnetConnectResult {
                banner,
                is_logged_in: false,
                prompt: None,
                needs_user: user_opt.is_none(),
                needs_password: pass_opt.is_none(),
                interactive_prompt: None,
                error: Some(if is_zh {
                    "登录认证超时或凭证不正确".to_string()
                } else {
                    "Login authentication timed out or invalid credentials".to_string()
                }),
            })
        }
    }

    /// Establishes or retrieves a persistent Serial Console session using the DeviceSession actor.
    pub async fn connect_serial(
        &self,
        app: AppHandle,
        sess_cfg: &RemoteSessionConfig,
        language: Option<&str>,
    ) -> Result<TelnetConnectResult, String> {
        let session_id = sess_cfg.id.clone();
        let port_name = sess_cfg
            .serial_port
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("COM1")
            .to_string();
        let baud_rate = sess_cfg.baud_rate.unwrap_or(9600);
        let data_bits = sess_cfg.data_bits.unwrap_or(8);
        let stop_bits = sess_cfg.stop_bits.unwrap_or(1);
        let parity = sess_cfg.parity.clone().unwrap_or_else(|| "none".to_string());
        let flow_control = sess_cfg
            .flow_control
            .clone()
            .unwrap_or_else(|| "none".to_string());

        // Reuse existing healthy serial session if already open
        {
            let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = guard.get(&session_id) {
                if existing.is_alive.load(Ordering::SeqCst) {
                    let banner = existing.banner.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    let prompt = existing.last_prompt.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    let cur_st = existing.current_state.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    let interactive_prompt = if existing.is_logged_in.load(Ordering::SeqCst) {
                        None
                    } else {
                        format_need_input_line(&cur_st).map(|(l, _)| l)
                    };
                    return Ok(TelnetConnectResult {
                        banner,
                        is_logged_in: existing.is_logged_in.load(Ordering::SeqCst),
                        prompt,
                        needs_user: matches!(cur_st, ScreenState::Login { .. }),
                        needs_password: matches!(cur_st, ScreenState::Password { .. }),
                        interactive_prompt,
                        error: None,
                    });
                }
            }
        }

        self.close_session(&session_id);

        let is_zh = language.map(|l| l.starts_with("zh")).unwrap_or(false);
        let open_cfg = SerialOpenConfig {
            port_name: port_name.clone(),
            baud_rate,
            data_bits,
            stop_bits,
            parity,
            flow_control,
            dtr: true,
            rts: true,
            encoding: sess_cfg.encoding.clone(),
        };

        let serial_transport = SerialPortTransport::open(&open_cfg).map_err(|e| {
            if is_zh {
                format!("无法打开串口 '{}' ({} bps): {}", port_name, baud_rate, e)
            } else {
                e
            }
        })?;
        let transport = AnyTransport::Serial(serial_transport);

        let (cmd_tx, cmd_rx) = mpsc::channel::<Command>(64);
        let (broadcast_tx, mut initial_rx) = broadcast::channel::<Event>(256);

        let last_prompt = Arc::new(Mutex::new(None));
        let is_logged_in = Arc::new(AtomicBool::new(false));
        let current_state = Arc::new(Mutex::new(ScreenState::Unknown { line: String::new() }));
        let active_stream_id = Arc::new(Mutex::new(None));
        let emit_unsolicited = Arc::new(AtomicBool::new(false));
        let is_alive = Arc::new(AtomicBool::new(true));
        let active_cmd_id = Arc::new(AtomicU64::new(0));
        let banner_text = Arc::new(Mutex::new(String::new()));

        let profile = if let Some(ref dt) = sess_cfg.device_type {
            VendorProfile::by_name(dt).unwrap_or_else(VendorProfile::h3c)
        } else {
            let name_lower = sess_cfg.name.to_lowercase();
            if name_lower.contains("huawei") || name_lower.contains("vrp") {
                VendorProfile::huawei()
            } else if name_lower.contains("cisco") || name_lower.contains("ios") {
                VendorProfile::cisco()
            } else if name_lower.contains("ruijie") || name_lower.contains("rgos") {
                VendorProfile::ruijie()
            } else if name_lower.contains("linux") || name_lower.contains("tty") {
                VendorProfile::linux()
            } else {
                VendorProfile::h3c()
            }
        };

        let pager_quit = profile.pager.quit.clone();
        let mut cfg = SessionConfig::new(profile);
        cfg.hostname_hint = Some(port_name.clone());
        cfg.telnet = None; // Raw UART serial stream, no Telnet IAC negotiation
        cfg.rows = 40;
        cfg.cols = 132;
        cfg.flush_ms = 25;
        cfg.quiet_ms = 40;
        cfg.ask_settle_ms = 40;
        // Never prematurely terminate an open RS-232/UART port while a switch is booting or sitting in Setup Dialog
        cfg.startup_timeout_ms = 86_400_000;

        let source = TokioCommandSource::new(cmd_rx);
        let sink = TauriDeviceEventSink::new(
            session_id.clone(),
            Some(app.clone()),
            Arc::clone(&last_prompt),
            Arc::clone(&is_logged_in),
            Arc::clone(&current_state),
            Arc::clone(&active_stream_id),
            Arc::clone(&emit_unsolicited),
            broadcast_tx.clone(),
            sess_cfg.encoding.clone(),
        );

        let mut session = DeviceSession::new(transport, source, sink, cfg);
        let is_alive_clone = Arc::clone(&is_alive);
        let is_logged_in_clone = Arc::clone(&is_logged_in);
        let session_id_task = session_id.clone();
        let port_name_task = port_name.clone();
        let app_task = app.clone();

        let task_handle = tokio::spawn(async move {
            let end = session.run().await;
            let was_expected_close = !is_alive_clone.swap(false, Ordering::SeqCst);
            is_logged_in_clone.store(false, Ordering::SeqCst);
            {
                let mut guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(cur) = guard.get(&session_id_task) {
                    if Arc::ptr_eq(&cur.is_alive, &is_alive_clone) {
                        guard.remove(&session_id_task);
                    }
                }
            }
            if !was_expected_close {
                let reason = match end {
                    SessionEnd::Error(e) => e,
                    SessionEnd::Eof => format!("Serial port '{}' disconnected", port_name_task),
                    SessionEnd::Closed | SessionEnd::SinkGone => {
                        format!("Serial port '{}' closed", port_name_task)
                    }
                };
                let _ = app_task.emit(
                    "device-disconnected",
                    serde_json::json!({
                        "session_id": session_id_task,
                        "reason": reason,
                    }),
                );
            }
        });

        let active_session = Arc::new(ActiveDeviceSession {
            session_id: session_id.clone(),
            cmd_tx: cmd_tx.clone(),
            broadcast_tx: broadcast_tx.clone(),
            last_prompt: Arc::clone(&last_prompt),
            is_logged_in: Arc::clone(&is_logged_in),
            current_state: Arc::clone(&current_state),
            active_stream_id: Arc::clone(&active_stream_id),
            emit_unsolicited: Arc::clone(&emit_unsolicited),
            is_alive: Arc::clone(&is_alive),
            active_cmd_id: Arc::clone(&active_cmd_id),
            host: port_name.clone(),
            port: (baud_rate.min(65535)) as u16,
            pager_quit,
            banner: Arc::clone(&banner_text),
            _task_handle: task_handle,
        });

        {
            let mut guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(session_id.clone(), Arc::clone(&active_session));
        }

        let user_opt = sess_cfg.user.clone().filter(|u| !u.trim().is_empty());
        let pass_opt = sess_cfg.password.clone().filter(|p| !p.trim().is_empty());
        let mut used_auto_auth = false;
        let started_at = Instant::now();
        let hard_deadline = started_at + Duration::from_millis(8000);
        let mut last_rx_at = started_at;
        let mut saw_any_rx = false;
        let mut sent_wakeup = false;
        let mut banner_lines = Vec::new();

        while Instant::now() < hard_deadline {
            // Only send a gentle CR wakeup pulse if the UART line has been completely silent for 280ms;
            // never interrupt an appliance that is already actively streaming boot or setup banner text!
            if !saw_any_rx && !sent_wakeup && started_at.elapsed() >= Duration::from_millis(280) {
                sent_wakeup = true;
                let _ = cmd_tx.send(Command::SendRaw(b"\r".to_vec())).await;
            }

            // If idle after wakeup (no prompt/dialog arrived) or finished streaming multi-line 9600-baud banner, exit cleanly
            if started_at.elapsed() >= Duration::from_millis(1600)
                && last_rx_at.elapsed() >= Duration::from_millis(750)
            {
                break;
            }

            match tokio::time::timeout(Duration::from_millis(120), initial_rx.recv()).await {
                Ok(Ok(ev)) => match ev {
                    Event::Raw(_) => {
                        saw_any_rx = true;
                        last_rx_at = Instant::now();
                    }
                    Event::Output(lines) => {
                        saw_any_rx = true;
                        last_rx_at = Instant::now();
                        banner_lines.extend(lines);
                    }
                    Event::NeedInput { id, state } => {
                        saw_any_rx = true;
                        last_rx_at = Instant::now();
                        match &state {
                            ScreenState::AnyKey => {
                                banner_lines.push("Press RETURN to get started!".to_string());
                                let _ = cmd_tx
                                    .send(Command::Answer {
                                        id,
                                        text: String::new(),
                                        secret: false,
                                        submit: true,
                                    })
                                    .await;
                            }
                            ScreenState::Login { .. } => {
                                if let Some(ref u) = user_opt {
                                    used_auto_auth = true;
                                    let _ = cmd_tx
                                        .send(Command::Answer {
                                            id,
                                            text: u.clone(),
                                            secret: false,
                                            submit: true,
                                        })
                                        .await;
                                } else {
                                    let prompt_line = format_need_input_line(&state).map(|(l, _)| l);
                                    let banner = banner_lines.join("\n");
                                    *banner_text.lock().unwrap_or_else(|e| e.into_inner()) = banner.clone();
                                    emit_unsolicited.store(true, Ordering::SeqCst);
                                    return Ok(TelnetConnectResult {
                                        banner,
                                        is_logged_in: false,
                                        prompt: None,
                                        needs_user: true,
                                        needs_password: false,
                                        interactive_prompt: prompt_line,
                                        error: None,
                                    });
                                }
                            }
                            ScreenState::Password { .. } => {
                                if let Some(ref p) = pass_opt {
                                    used_auto_auth = true;
                                    let _ = cmd_tx
                                        .send(Command::Answer {
                                            id,
                                            text: p.clone(),
                                            secret: true,
                                            submit: true,
                                        })
                                        .await;
                                } else {
                                    let prompt_line = format_need_input_line(&state).map(|(l, _)| l);
                                    let banner = banner_lines.join("\n");
                                    *banner_text.lock().unwrap_or_else(|e| e.into_inner()) = banner.clone();
                                    emit_unsolicited.store(true, Ordering::SeqCst);
                                    return Ok(TelnetConnectResult {
                                        banner,
                                        is_logged_in: false,
                                        prompt: None,
                                        needs_user: false,
                                        needs_password: true,
                                        interactive_prompt: prompt_line,
                                        error: None,
                                    });
                                }
                            }
                            ScreenState::Confirm { .. } | ScreenState::Input { .. } => {
                                let prompt_line = format_need_input_line(&state).map(|(l, _)| l);
                                let banner = banner_lines.join("\n");
                                *banner_text.lock().unwrap_or_else(|e| e.into_inner()) = banner.clone();
                                emit_unsolicited.store(true, Ordering::SeqCst);
                                return Ok(TelnetConnectResult {
                                    banner,
                                    is_logged_in: false,
                                    prompt: None,
                                    needs_user: false,
                                    needs_password: false,
                                    interactive_prompt: prompt_line,
                                    error: None,
                                });
                            }
                            _ => {}
                        }
                    }
                    Event::Ready { prompt } => {
                        let banner = clean_auto_login_banner(&banner_lines, user_opt.as_deref(), used_auto_auth);
                        *banner_text.lock().unwrap_or_else(|e| e.into_inner()) = banner.clone();
                        emit_unsolicited.store(true, Ordering::SeqCst);
                        return Ok(TelnetConnectResult {
                            banner,
                            is_logged_in: true,
                            prompt: Some(prompt),
                            needs_user: false,
                            needs_password: false,
                            interactive_prompt: None,
                            error: None,
                        });
                    }
                    Event::Closed(reason) => {
                        return Err(format!("Serial session closed during startup: {:?}", reason));
                    }
                    _ => {}
                },
                Ok(Err(_)) => break,
                Err(_) => {}
            }
        }

        // Physical serial port is open and alive even if target MCU/board does not emit a CLI prompt yet
        is_logged_in.store(true, Ordering::SeqCst);
        emit_unsolicited.store(true, Ordering::SeqCst);
        let banner = clean_auto_login_banner(&banner_lines, user_opt.as_deref(), used_auto_auth);
        *banner_text.lock().unwrap_or_else(|e| e.into_inner()) = banner.clone();
        let prompt = last_prompt.lock().unwrap_or_else(|e| e.into_inner()).clone();
        Ok(TelnetConnectResult {
            banner,
            is_logged_in: true,
            prompt,
            needs_user: false,
            needs_password: false,
            interactive_prompt: None,
            error: None,
        })
    }

    /// Handles credential submission for interactive username / password prompts.
    pub async fn send_telnet_login_credential(
        &self,
        session_id: &str,
        input_text: &str,
        stage: &str,
        language: Option<&str>,
    ) -> Result<TelnetAuthResult, String> {
        let sess = {
            let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(session_id).cloned().ok_or_else(|| {
                let is_zh = language.map(|l| l.starts_with("zh")).unwrap_or(false);
                if is_zh {
                    format!("会话 '{}' 不存在或已断开", session_id)
                } else {
                    format!("Session '{}' not found or disconnected", session_id)
                }
            })?
        };

        // Temporarily suppress unsolicited event broadcast while collecting synchronous auth/setup response
        struct UnsolicitedRestoreGuard(Arc<AtomicBool>);
        impl Drop for UnsolicitedRestoreGuard {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        sess.emit_unsolicited.store(false, Ordering::SeqCst);
        let _restore_guard = UnsolicitedRestoreGuard(Arc::clone(&sess.emit_unsolicited));

        let pre_prompt = {
            let st = sess.current_state.lock().unwrap_or_else(|e| e.into_inner()).clone();
            format_need_input_line(&st).map(|(l, _)| l.trim().to_string()).unwrap_or_default()
        };
        let input_trimmed = input_text.trim().to_string();

        let mut rx = sess.broadcast_tx.subscribe();
        while rx.try_recv().is_ok() {}
        let is_secret = stage == "password";

        if sess.is_logged_in.load(Ordering::SeqCst) && sess.active_cmd_id.load(Ordering::SeqCst) == 0 {
            sess.cmd_tx
                .send(Command::SendRaw(format!("{}\r", input_text).into_bytes()))
                .await
                .map_err(|e| format!("Failed to deliver setup input: {}", e))?;
        } else {
            sess.cmd_tx
                .send(Command::Answer {
                    id: 0,
                    text: input_text.to_string(),
                    secret: is_secret,
                    submit: true,
                })
                .await
                .map_err(|e| format!("Failed to deliver credential: {}", e))?;
        }

        let filter_echo_lines = |lines: Vec<String>, discovered_prompt: Option<&str>| -> String {
            let dp = discovered_prompt.map(str::trim).unwrap_or("");
            let mut stripped_echo = false;
            let mut res = Vec::new();
            for line in lines {
                let t = line.trim();
                if t.is_empty() && res.is_empty() {
                    continue;
                }
                if !dp.is_empty() && t == dp {
                    continue;
                }
                if !stripped_echo {
                    let matches_echo = (!input_trimmed.is_empty() && t == input_trimmed)
                        || (!pre_prompt.is_empty()
                            && (t == pre_prompt
                                || t == format!("{}{}", pre_prompt, input_trimmed)
                                || t == format!("{} {}", pre_prompt, input_trimmed)))
                        || (!input_trimmed.is_empty()
                            && (t.ends_with(&format!(": {}", input_trimmed))
                                || t.ends_with(&format!(":{}", input_trimmed))
                                || t.ends_with(&format!("? {}", input_trimmed))
                                || t.ends_with(&format!("?{}", input_trimmed))));
                    if matches_echo {
                        stripped_echo = true;
                        continue;
                    }
                }
                res.push(line);
            }
            res.join("\n")
        };

        let timeout_deadline = Instant::now() + Duration::from_secs(9);
        let mut last_activity = Instant::now();
        let mut sent_wakeup_cr = false;
        let mut output_lines = Vec::new();

        while Instant::now() < timeout_deadline {
            match tokio::time::timeout(Duration::from_millis(250), rx.recv()).await {
                Ok(Ok(ev)) => match ev {
                    Event::Raw(_) => {
                        last_activity = Instant::now();
                    }
                    Event::Output(lines) => {
                        last_activity = Instant::now();
                        output_lines.extend(lines);
                    }
                    Event::NeedInput { id, state } => {
                        last_activity = Instant::now();
                        match &state {
                            ScreenState::AnyKey => {
                                // e.g. Cisco prints "Press RETURN to get started!" after answering "no" to initial setup dialog
                                let _ = sess
                                    .cmd_tx
                                    .send(Command::Answer {
                                        id,
                                        text: String::new(),
                                        secret: false,
                                        submit: true,
                                    })
                                    .await;
                            }
                            ScreenState::Password { .. } => {
                                let prompt_line = format_need_input_line(&state).map(|(l, _)| l);
                                return Ok(TelnetAuthResult {
                                    output: filter_echo_lines(output_lines, None),
                                    is_logged_in: false,
                                    prompt: None,
                                    needs_password: true,
                                    interactive_prompt: prompt_line,
                                    error: None,
                                });
                            }
                            ScreenState::Login { .. } => {
                                let prompt_line = format_need_input_line(&state).map(|(l, _)| l);
                                let is_zh = language.map(|l| l.starts_with("zh")).unwrap_or(false);
                                return Ok(TelnetAuthResult {
                                    output: filter_echo_lines(output_lines, None),
                                    is_logged_in: false,
                                    prompt: None,
                                    needs_password: false,
                                    interactive_prompt: prompt_line,
                                    error: Some(if is_zh {
                                        "用户名或密码错误，请重新输入".to_string()
                                    } else {
                                        "Incorrect username or password, please try again".to_string()
                                    }),
                                });
                            }
                            ScreenState::Confirm { .. } | ScreenState::Input { .. } => {
                                let prompt_line = format_need_input_line(&state).map(|(l, _)| l);
                                return Ok(TelnetAuthResult {
                                    output: filter_echo_lines(output_lines, None),
                                    is_logged_in: false,
                                    prompt: None,
                                    needs_password: false,
                                    interactive_prompt: prompt_line,
                                    error: None,
                                });
                            }
                            _ => {}
                        }
                    }
                    Event::Ready { prompt } => {
                        let clean_out = filter_echo_lines(output_lines, Some(&prompt));
                        return Ok(TelnetAuthResult {
                            output: clean_out,
                            is_logged_in: true,
                            prompt: Some(prompt),
                            needs_password: false,
                            interactive_prompt: None,
                            error: None,
                        });
                    }
                    Event::State(ScreenState::Prompt { prompt, .. }) => {
                        sess.is_logged_in.store(true, Ordering::SeqCst);
                        let clean_out = filter_echo_lines(output_lines, Some(&prompt));
                        return Ok(TelnetAuthResult {
                            output: clean_out,
                            is_logged_in: true,
                            prompt: Some(prompt),
                            needs_password: false,
                            interactive_prompt: None,
                            error: None,
                        });
                    }
                    Event::Closed(reason) => {
                        return Err(format!("Session closed: {:?}", reason));
                    }
                    _ => {}
                },
                Ok(Err(_)) => break,
                Err(_) => {
                    // After answering Cisco initial configuration dialog ("no"), IOS prints interface state logs
                    // and waits silently for a RETURN before printing `Switch>`. Send one gentle CR after 1.3s quiet.
                    if stage == "setup"
                        && !sent_wakeup_cr
                        && last_activity.elapsed() >= Duration::from_millis(1300)
                    {
                        sent_wakeup_cr = true;
                        let _ = sess.cmd_tx.send(Command::SendRaw(b"\r".to_vec())).await;
                    }
                }
            }
        }

        if sess.is_logged_in.load(Ordering::SeqCst) {
            let prompt = sess.last_prompt.lock().unwrap_or_else(|e| e.into_inner()).clone();
            Ok(TelnetAuthResult {
                output: output_lines.join("\n"),
                is_logged_in: true,
                prompt,
                needs_password: false,
                interactive_prompt: None,
                error: None,
            })
        } else {
            let is_zh = language.map(|l| l.starts_with("zh")).unwrap_or(false);
            Ok(TelnetAuthResult {
                output: output_lines.join("\n"),
                is_logged_in: false,
                prompt: None,
                needs_password: false,
                interactive_prompt: None,
                error: Some(if is_zh {
                    "认证或设备响应超时，请按回车重试".to_string()
                } else {
                    "Device response timed out, press Enter to retry".to_string()
                }),
            })
        }
    }

    /// Queries interactive CLI command autocomplete help ('?') on the remote device without submitting a newline.
    /// When `execution_id` is `Some`, streams cleaned lines in real time via `command-output-chunk` and preserves
    /// full interactive `--More--` pagination (`Space` / `Enter` / `Show All` / `Q`) until completion or cancellation.
    pub async fn probe_help<C>(
        &self,
        app: Option<&AppHandle>,
        session_id: &str,
        current_input: &str,
        execution_id: Option<&str>,
        is_cancelled: C,
    ) -> Result<String, String>
    where
        C: Fn() -> bool,
    {
        let sess = {
            let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(session_id).cloned().ok_or_else(|| {
                format!("Active device session '{}' not found", session_id)
            })?
        };

        let base_input = current_input.trim_end_matches(['?', '？']).to_string();
        let cmd_to_send = format!("{}?", base_input);

        struct UnsolicitedProbeGuard {
            flag: Arc<AtomicBool>,
            prev: bool,
        }
        impl Drop for UnsolicitedProbeGuard {
            fn drop(&mut self) {
                self.flag.store(self.prev, Ordering::SeqCst);
            }
        }
        let prev_unsolicited = sess.emit_unsolicited.swap(false, Ordering::SeqCst);
        let _probe_guard = UnsolicitedProbeGuard {
            flag: Arc::clone(&sess.emit_unsolicited),
            prev: prev_unsolicited,
        };

        let mut rx = sess.broadcast_tx.subscribe();
        while rx.try_recv().is_ok() {}
        let _ = sess.cmd_tx.send(Command::SendRaw(cmd_to_send.clone().into_bytes())).await;

        let started_at = Instant::now();
        let mut last_activity = started_at;
        let mut help_lines: Vec<String> = Vec::new();
        let mut got_output = false;
        let mut in_pager = false;
        let mut auto_pages: u32 = 0;
        let mut residual_input: Option<String> = if base_input.is_empty() {
            None
        } else {
            Some(base_input.clone())
        };

        loop {
            if is_cancelled() {
                if in_pager {
                    let quit_bytes = if sess.pager_quit.is_empty() {
                        b"q".to_vec()
                    } else {
                        sess.pager_quit.clone()
                    };
                    let _ = sess.cmd_tx.send(Command::SendRaw(quit_bytes)).await;
                }
                break;
            }

            // Timeout policy:
            // - While paused at interactive `--More--`, keep waiting up to 5 minutes per page for user Space/Enter/Q.
            // - Otherwise, exit quickly once quiet if no Prompt state arrived, or after 900ms if nothing arrived at all.
            if in_pager {
                if last_activity.elapsed() >= Duration::from_secs(300) {
                    let _ = sess.cmd_tx.send(Command::SendRaw(b"q".to_vec())).await;
                    break;
                }
            } else if got_output {
                if last_activity.elapsed() >= Duration::from_millis(140) {
                    break;
                }
            } else if started_at.elapsed() >= Duration::from_millis(900) {
                break;
            }

            match tokio::time::timeout(Duration::from_millis(30), rx.recv()).await {
                Ok(Ok(Event::Raw(_))) => {
                    last_activity = Instant::now();
                }
                Ok(Ok(Event::Output(lines))) => {
                    last_activity = Instant::now();
                    in_pager = false;
                    let known_prompt = sess.last_prompt.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    let kp_trim = known_prompt.as_deref().map(str::trim).unwrap_or("");

                    for line in lines {
                        let t = line.trim();
                        if t.is_empty() {
                            continue;
                        }
                        // Skip probe command echo lines (e.g. "?", "Switch>?", "show run?", "<SW>show run?", "Switch>")
                        if t == cmd_to_send
                            || t == base_input
                            || (!kp_trim.is_empty() && t == kp_trim)
                            || t.ends_with(&cmd_to_send)
                            || t.ends_with(&format!(">{}", cmd_to_send))
                            || t.ends_with(&format!("> {}", cmd_to_send))
                            || t.ends_with(&format!("#{}", cmd_to_send))
                            || t.ends_with(&format!("# {}", cmd_to_send))
                            || t.ends_with(&format!("]{}", cmd_to_send))
                        {
                            continue;
                        }

                        // Clean out any trailing device prompt string glued without newline
                        let clean_line = if !kp_trim.is_empty() && line.contains(kp_trim) {
                            if let Some(idx) = line.rfind(kp_trim) {
                                line[..idx].trim_end().to_string()
                            } else {
                                line
                            }
                        } else if let Some(idx) = line.rfind('<') {
                            if line[idx..].contains('>') && !line[idx..].contains("<cr>") {
                                line[..idx].trim_end().to_string()
                            } else {
                                line
                            }
                        } else if !base_input.is_empty() {
                            if let Some(idx) = line.rfind(&format!(">{}", base_input)) {
                                let prefix = &line[..idx];
                                let host_start = prefix.rfind(' ').map(|p| p + 1).unwrap_or(0);
                                line[..host_start].trim_end().to_string()
                            } else if let Some(idx) = line.rfind(&format!("#{}", base_input)) {
                                let prefix = &line[..idx];
                                let host_start = prefix.rfind(' ').map(|p| p + 1).unwrap_or(0);
                                line[..host_start].trim_end().to_string()
                            } else {
                                line
                            }
                        } else {
                            line
                        };

                        let clean_trim = clean_line.trim();
                        if clean_trim.is_empty()
                            || clean_trim == cmd_to_send
                            || clean_trim == base_input
                            || (!kp_trim.is_empty() && clean_trim == kp_trim)
                            || clean_trim.ends_with(&cmd_to_send)
                        {
                            continue;
                        }

                        got_output = true;
                        if let (Some(app_handle), Some(exec_id)) = (app, execution_id) {
                            let _ = app_handle.emit(
                                "command-output-chunk",
                                serde_json::json!({
                                    "execution_id": exec_id,
                                    "line": clean_line,
                                }),
                            );
                        }
                        help_lines.push(clean_line);
                    }
                }
                Ok(Ok(Event::State(ScreenState::Pager)))
                | Ok(Ok(Event::NeedInput { state: ScreenState::Pager, .. })) => {
                    last_activity = Instant::now();
                    if let (Some(app_handle), Some(exec_id)) = (app, execution_id) {
                        if !in_pager {
                            in_pager = true;
                            let _ = app_handle.emit(
                                "command-output-chunk",
                                serde_json::json!({
                                    "execution_id": exec_id,
                                    "line": "---- More ----",
                                }),
                            );
                        }
                    } else if auto_pages < 8 {
                        // Silent background Tab completion: automatically advance pages to gather all candidates
                        auto_pages += 1;
                        let _ = sess.cmd_tx.send(Command::SendRaw(b" ".to_vec())).await;
                    } else {
                        let quit_bytes = if sess.pager_quit.is_empty() {
                            b"q".to_vec()
                        } else {
                            sess.pager_quit.clone()
                        };
                        let _ = sess.cmd_tx.send(Command::SendRaw(quit_bytes)).await;
                        break;
                    }
                }
                Ok(Ok(Event::State(ScreenState::PromptWithInput { input, .. }))) => {
                    residual_input = if input.is_empty() { None } else { Some(input) };
                    if got_output || in_pager {
                        break;
                    }
                }
                Ok(Ok(Event::State(ScreenState::Prompt { .. }))) => {
                    residual_input = None;
                    if got_output || in_pager || base_input.is_empty() {
                        break;
                    }
                }
                Ok(Ok(Event::Closed(_))) => break,
                _ => {}
            }
        }

        // Erase any residual characters left in the switch's CLI line buffer without blocking UI response
        if let Some(rem) = residual_input.filter(|s| !s.is_empty()) {
            let backspaces = vec![0x08; rem.chars().count()];
            let _ = sess.cmd_tx.send(Command::SendRaw(backspaces)).await;
        }

        Ok(help_lines.join("\n"))
    }

    /// Probes live autocomplete candidates directly against the connected device hardware.
    pub async fn probe_completion(
        &self,
        session_id: &str,
        input: &str,
        cursor_pos: usize,
    ) -> crate::completion::TabCompletionResult {
        let cursor = crate::completion::utf16_offset_to_utf8_byte_index(input, cursor_pos);
        let before_cursor = &input[..cursor];
        let replace_start_utf8 = before_cursor.rfind(' ').map(|idx| idx + 1).unwrap_or(0);
        let raw_token = &before_cursor[replace_start_utf8..];
        let replace_start =
            crate::completion::utf8_byte_index_to_utf16_offset(input, replace_start_utf8);
        let replace_end =
            crate::completion::utf8_byte_index_to_utf16_offset(input, before_cursor.len());

        let help_output = match self
            .probe_help(None, session_id, before_cursor, None, || false)
            .await
        {
            Ok(out) => out,
            Err(_) => {
                return crate::completion::TabCompletionResult {
                    token: raw_token.to_string(),
                    replace_start,
                    replace_end,
                    candidates: Vec::new(),
                };
            }
        };

        let candidates = parse_switch_help_candidates(&help_output, raw_token);

        crate::completion::TabCompletionResult {
            token: raw_token.to_string(),
            replace_start,
            replace_end,
            candidates,
        }
    }

    /// Executes single-line or multi-line commands sequentially on the active device session
    /// with streaming chunks, automatic `--More--` handling (when `is_ai` is true), and early-stop
    /// error detection so failed view transitions (`system-view` / `configure terminal` / `interface`)
    /// never execute subsequent lines in the wrong switch CLI view.
    pub async fn execute_command<C>(
        &self,
        session_id: &str,
        execution_id: &str,
        command: &str,
        is_ai: bool,
        is_cancelled: C,
    ) -> Result<CommandOutputResult, String>
    where
        C: Fn() -> bool + Send + 'static,
    {
        let start = Instant::now();
        let sess = {
            let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(session_id).cloned().ok_or_else(|| {
                format!("Active device session '{}' not found", session_id)
            })?
        };

        let raw_steps: Vec<String> = command
            .lines()
            .map(|l| l.trim_end_matches('\r').trim().to_string())
            .filter(|l| !l.is_empty())
            .collect();
        let step_lines = if raw_steps.is_empty() {
            vec![String::new()]
        } else {
            raw_steps
        };

        // Attach active stream execution_id for command-output-chunk emission
        *sess.active_stream_id.lock().unwrap_or_else(|e| e.into_inner()) = Some(execution_id.to_string());

        let mut aggregated_lines: Vec<String> = Vec::new();
        let mut final_exit_code: i32 = 0;
        let mut final_stderr = String::new();
        let mut latest_hostname: Option<String> = None;
        let mut fatal_err: Option<String> = None;

        'step_loop: for step_cmd in &step_lines {
            if is_cancelled() {
                final_exit_code = 130;
                final_stderr = "^C".to_string();
                break;
            }

            let cmd_id = NEXT_CMD_ID.fetch_add(1, Ordering::SeqCst);
            sess.active_cmd_id.store(cmd_id, Ordering::SeqCst);
            let mut rx = sess.broadcast_tx.subscribe();
            while rx.try_recv().is_ok() {}

            if let Err(e) = sess
                .cmd_tx
                .send(Command::Run {
                    id: cmd_id,
                    line: step_cmd.clone(),
                    opts: RunOpts { auto_page: is_ai },
                })
                .await
            {
                fatal_err = Some(format!("Failed to dispatch command to session actor: {}", e));
                break;
            }

            let mut output_lines: Vec<String> = Vec::new();
            let cmd_tx_clone = sess.cmd_tx.clone();
            let mut ai_auto_answers: u8 = 0;
            let mut last_auto_prompt: Option<String> = None;
            let step_lower = step_cmd.trim().to_ascii_lowercase();
            let is_safe_export_or_save = (step_lower.starts_with("copy ")
                || step_lower.starts_with("tftp ")
                || step_lower.starts_with("ftp ")
                || step_lower == "save"
                || step_lower.starts_with("save ")
                || step_lower == "write"
                || step_lower.starts_with("write "))
                && !step_lower.contains("erase")
                && !step_lower.contains("delete")
                && !step_lower.contains("reload")
                && !step_lower.contains("format");

            loop {
                if is_cancelled() {
                    let _ = cmd_tx_clone.send(Command::Interrupt).await;
                }

                match tokio::time::timeout(Duration::from_millis(50), rx.recv()).await {
                    Ok(Ok(ev)) => match ev {
                        Event::Output(lines) => {
                            output_lines.extend(lines);
                        }
                        Event::NeedInput { id, state: ScreenState::AnyKey } if id == cmd_id => {
                            // e.g. Cisco IOS Serial `Switch# exit` logs out con0 and displays
                            // "Switch con0 is now available / Press RETURN to get started."
                            // Automatically send RETURN so the console wakes cleanly into `Switch>`
                            // (or proceeds to a `Password:` prompt if console login is enabled).
                            let _ = cmd_tx_clone
                                .send(Command::Answer {
                                    id,
                                    text: String::new(),
                                    secret: false,
                                    submit: true,
                                })
                                .await;
                        }
                        Event::NeedInput {
                            id,
                            state: ScreenState::Input { label, default },
                        } if id == cmd_id && is_ai && !default.is_empty() && ai_auto_answers < 6 => {
                            // Autonomous AI switch transfers (e.g. Cisco `copy running-config tftp://<ip>/<file>`):
                            // accept bracketed defaults automatically unless the exact same prompt repeats (indicating rejection).
                            if last_auto_prompt.as_deref() == Some(label.as_str()) {
                                let _ = cmd_tx_clone.send(Command::Interrupt).await;
                            } else {
                                last_auto_prompt = Some(label);
                                ai_auto_answers += 1;
                                let _ = cmd_tx_clone
                                    .send(Command::Answer {
                                        id,
                                        text: String::new(),
                                        secret: false,
                                        submit: true,
                                    })
                                    .await;
                            }
                        }
                        Event::NeedInput {
                            id,
                            state: ScreenState::Confirm { question, default },
                        } if id == cmd_id && is_ai && is_safe_export_or_save && ai_auto_answers < 6 => {
                            if last_auto_prompt.as_deref() == Some(question.as_str()) {
                                let _ = cmd_tx_clone.send(Command::Interrupt).await;
                            } else {
                                last_auto_prompt = Some(question);
                                ai_auto_answers += 1;
                                let ans = if default == Some(true) {
                                    String::new()
                                } else {
                                    "y".to_string()
                                };
                                let _ = cmd_tx_clone
                                    .send(Command::Answer {
                                        id,
                                        text: ans,
                                        secret: false,
                                        submit: true,
                                    })
                                    .await;
                            }
                        }
                        Event::Done {
                            id,
                            outcome,
                            lines,
                            end_prompt,
                            ..
                        } if id == cmd_id => {
                            let step_out = if lines.is_empty() {
                                output_lines
                            } else {
                                lines
                            };

                            let (mut exit_code, stderr) = match outcome {
                                Outcome::Completed => (0, String::new()),
                                Outcome::Interrupted => (130, "^C".to_string()),
                                Outcome::TimedOut => (124, "Command execution timed out".to_string()),
                                Outcome::ClearFailed => (1, "Failed to clear pending input buffer".to_string()),
                                Outcome::Rejected => (2, "Command line was rejected".to_string()),
                                Outcome::PageLimit => (0, String::new()),
                                Outcome::Closed => {
                                    if crate::remote::is_switch_exit_command(step_cmd) {
                                        (0, "__ATERMIO_SESSION_EXITED__".to_string())
                                    } else {
                                        (1, "Connection closed by remote device".to_string())
                                    }
                                }
                            };

                            if exit_code == 0 && stderr.is_empty() && detect_switch_error(&step_out).is_some() {
                                exit_code = 1;
                            }

                            if step_lines.len() > 1 && !step_cmd.is_empty() {
                                let prompt_label = latest_hostname
                                    .clone()
                                    .or_else(|| sess.last_prompt.lock().unwrap_or_else(|e| e.into_inner()).clone())
                                    .unwrap_or_default();
                                if prompt_label.is_empty() {
                                    aggregated_lines.push(format!("> {}", step_cmd));
                                } else {
                                    aggregated_lines.push(format!("{} {}", prompt_label, step_cmd));
                                }
                            }
                            aggregated_lines.extend(step_out);

                            if end_prompt.is_some() {
                                latest_hostname = end_prompt;
                            }

                            if stderr == "__ATERMIO_SESSION_EXITED__" {
                                final_exit_code = 0;
                                final_stderr = stderr;
                                break 'step_loop;
                            }

                            if exit_code != 0 {
                                final_exit_code = exit_code;
                                final_stderr = stderr;
                                break 'step_loop;
                            }
                            break;
                        }
                        Event::Closed(reason) => {
                            if crate::remote::is_switch_exit_command(step_cmd) {
                                final_exit_code = 0;
                                final_stderr = "__ATERMIO_SESSION_EXITED__".to_string();
                            } else {
                                fatal_err = Some(format!("Device session disconnected during execution: {:?}", reason));
                            }
                            break 'step_loop;
                        }
                        _ => {}
                    },
                    Ok(Err(_)) => {}
                    Err(_) => {}
                }
            }
        }

        // Detach execution stream ID and clear active cmd id
        sess.active_cmd_id.store(0, Ordering::SeqCst);
        *sess.active_stream_id.lock().unwrap_or_else(|e| e.into_inner()) = None;

        if let Some(err) = fatal_err {
            return Err(err);
        }

        let hostname = latest_hostname
            .or_else(|| sess.last_prompt.lock().unwrap_or_else(|e| e.into_inner()).clone());

        Ok(CommandOutputResult {
            stdout: aggregated_lines.join("\n"),
            stderr: final_stderr,
            exit_code: final_exit_code,
            duration_ms: start.elapsed().as_millis() as u64,
            cwd: None,
            hostname,
        })
    }
}

/// Strips automated credential handshake lines (`login: admin`, `Username: admin`, `Password:`, etc.)
/// from the initial Telnet/Serial banner when saved credentials completed authentication automatically,
/// while preserving the device's genuine copyright/welcome MOTD banner.
fn clean_auto_login_banner(lines: &[String], auto_user: Option<&str>, used_auto_auth: bool) -> String {
    if !used_auto_auth {
        return lines.join("\n");
    }
    let user_trim = auto_user.map(str::trim).unwrap_or("");
    let mut kept: Vec<&str> = Vec::with_capacity(lines.len());
    for line in lines {
        let t = line.trim();
        let lower = t.to_ascii_lowercase();
        let is_login_prompt = lower == "login:"
            || lower == "username:"
            || lower == "user name:"
            || lower == "user:"
            || lower == "password:"
            || lower == "passcode:"
            || lower == "login as:"
            || lower.starts_with("login:")
            || lower.starts_with("username:")
            || lower.starts_with("user name:")
            || lower.starts_with("password:")
            || lower.starts_with("passcode:")
            || lower == "user access verification"
            || (!user_trim.is_empty() && t == user_trim);
        if is_login_prompt {
            continue;
        }
        kept.push(line.as_str());
    }
    while kept.first().is_some_and(|l| l.trim().is_empty()) {
        kept.remove(0);
    }
    while kept.last().is_some_and(|l| l.trim().is_empty()) {
        kept.pop();
    }
    kept.join("\n")
}

/// Inspects command execution output lines from network switches to detect command errors.
/// Network switches (H3C, Huawei, Cisco, Ruijie) print error banners rather than returning Unix exit codes.
fn detect_switch_error(lines: &[String]) -> Option<String> {
    for line in lines {
        let trimmed = line.trim();
        if trimmed.starts_with('%') {
            let lower = trimmed.to_lowercase();
            if lower.contains("invalid input")
                || lower.contains("unrecognized command")
                || lower.contains("unknown command")
                || lower.contains("ambiguous command")
                || lower.contains("incomplete command")
                || lower.contains("wrong parameter")
                || lower.contains("too many parameters")
                || lower.contains("bad command")
                || lower.contains("syntax error")
            {
                return Some(trimmed.to_string());
            }
        } else if trimmed.starts_with("Error:") || trimmed.starts_with("error:") {
            return Some(trimmed.to_string());
        }
    }
    None
}

/// Extracts valid command autocomplete candidates from real switch/router CLI '?' help responses.
/// Works uniformly across Cisco, Ruijie, H3C, Huawei, ZTE, Maipu, and other vendors without offline command tables.
pub fn parse_switch_help_candidates(raw_text: &str, token: &str) -> Vec<String> {
    let token_lower = token.to_lowercase();
    let mut candidates = Vec::new();

    for line in raw_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('%')
            || trimmed.starts_with('^')
            || trimmed.starts_with('(')
            || trimmed.contains("---- More")
            || trimmed.contains("--More--")
            || trimmed.ends_with(':')
            || trimmed.ends_with('>')
            || trimmed.ends_with('#')
            || trimmed.ends_with(']')
        {
            continue;
        }

        let has_col_gap = line.contains("  ");
        if has_col_gap {
            let cols: Vec<&str> = trimmed
                .split("  ")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .collect();
            if cols.len() >= 2 && cols[1].contains(' ') {
                let cmd = cols[0].trim_matches(|c: char| !c.is_alphanumeric() && c != '-' && c != '_' && c != '/');
                if !cmd.is_empty() && cmd != "cr" && (token_lower.is_empty() || cmd.to_lowercase().starts_with(&token_lower)) {
                    if !candidates.contains(&cmd.to_string()) {
                        candidates.push(cmd.to_string());
                    }
                }
            } else {
                for col in cols {
                    let cmd = col.trim_matches(|c: char| !c.is_alphanumeric() && c != '-' && c != '_' && c != '/');
                    if !cmd.is_empty() && cmd != "cr" && (token_lower.is_empty() || cmd.to_lowercase().starts_with(&token_lower)) {
                        if !candidates.contains(&cmd.to_string()) {
                            candidates.push(cmd.to_string());
                        }
                    }
                }
            }
        } else {
            for p in trimmed.split_whitespace() {
                let cmd = p.trim_matches(|c: char| !c.is_alphanumeric() && c != '-' && c != '_' && c != '/');
                if !cmd.is_empty() && cmd != "cr" && (token_lower.is_empty() || cmd.to_lowercase().starts_with(&token_lower)) {
                    if !candidates.contains(&cmd.to_string()) {
                        candidates.push(cmd.to_string());
                    }
                }
            }
        }
    }

    candidates
}
