use std::collections::HashMap;
use std::net::ToSocketAddrs;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use replaykit::classify::ScreenState;
use replaykit::profile::VendorProfile;
use replaykit::session::{
    Command, DeviceSession, Event, Outcome, RunOpts, SessionConfig,
};
use replaykit::telnet::TelnetConfig;
use tauri::AppHandle;
use tokio::sync::{broadcast, mpsc};

use crate::device::channel::{TauriDeviceEventSink, TokioCommandSource};
use crate::device::transport::TokioTcpTransport;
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
    pub is_alive: Arc<AtomicBool>,
    pub active_cmd_id: Arc<AtomicU64>,
    pub host: String,
    pub port: u16,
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

        let transport = TokioTcpTransport::new(stream);
        let (cmd_tx, cmd_rx) = mpsc::channel::<Command>(64);
        let (broadcast_tx, mut initial_rx) = broadcast::channel::<Event>(256);

        let last_prompt = Arc::new(Mutex::new(None));
        let is_logged_in = Arc::new(AtomicBool::new(false));
        let current_state = Arc::new(Mutex::new(ScreenState::Unknown { line: String::new() }));
        let active_stream_id = Arc::new(Mutex::new(None));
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

        let mut cfg = SessionConfig::new(profile);
        cfg.hostname_hint = Some(host.clone());
        cfg.telnet = Some(TelnetConfig::default());
        cfg.rows = 24;
        cfg.cols = 80;
        cfg.ask_settle_ms = 40;
        cfg.startup_timeout_ms = 12_000;

        let source = TokioCommandSource::new(cmd_rx);
        let sink = TauriDeviceEventSink::new(
            session_id.clone(),
            Some(app.clone()),
            Arc::clone(&last_prompt),
            Arc::clone(&is_logged_in),
            Arc::clone(&current_state),
            Arc::clone(&active_stream_id),
            broadcast_tx.clone(),
        );

        let mut session = DeviceSession::new(transport, source, sink, cfg);
        let is_alive_clone = Arc::clone(&is_alive);
        let is_logged_in_clone = Arc::clone(&is_logged_in);

        let task_handle = tokio::spawn(async move {
            let _ = session.run().await;
            is_alive_clone.store(false, Ordering::SeqCst);
            is_logged_in_clone.store(false, Ordering::SeqCst);
        });

        let active_session = Arc::new(ActiveDeviceSession {
            session_id: session_id.clone(),
            cmd_tx: cmd_tx.clone(),
            broadcast_tx: broadcast_tx.clone(),
            last_prompt: Arc::clone(&last_prompt),
            is_logged_in: Arc::clone(&is_logged_in),
            current_state: Arc::clone(&current_state),
            active_stream_id: Arc::clone(&active_stream_id),
            is_alive: Arc::clone(&is_alive),
            active_cmd_id: Arc::clone(&active_cmd_id),
            host,
            port,
            banner: Arc::clone(&banner_text),
            _task_handle: task_handle,
        });

        {
            let mut guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(session_id.clone(), Arc::clone(&active_session));
        }

        // Automated initial authentication sequence
        let user_opt = sess_cfg.user.clone().filter(|u| !u.trim().is_empty());
        let pass_opt = sess_cfg.password.clone().filter(|p| !p.trim().is_empty());

        let timeout_deadline = Instant::now() + Duration::from_secs(12);
        let mut banner_lines = Vec::new();

        while Instant::now() < timeout_deadline {
            match tokio::time::timeout(Duration::from_millis(300), initial_rx.recv()).await {
                Ok(Ok(ev)) => match ev {
                    Event::Output(lines) => {
                        banner_lines.extend(lines);
                    }
                    Event::NeedInput { id, state } => {
                        match state {
                            ScreenState::Login { .. } => {
                                if let Some(ref u) = user_opt {
                                    let _ = cmd_tx.send(Command::Answer {
                                        id,
                                        text: u.clone(),
                                        secret: false,
                                        submit: true,
                                    }).await;
                                } else {
                                    let banner = banner_lines.join("\n");
                                    *banner_text.lock().unwrap_or_else(|e| e.into_inner()) = banner.clone();
                                    return Ok(TelnetConnectResult {
                                        banner,
                                        is_logged_in: false,
                                        prompt: None,
                                        needs_user: true,
                                        needs_password: false,
                                        error: None,
                                    });
                                }
                            }
                            ScreenState::Password { .. } => {
                                if let Some(ref p) = pass_opt {
                                    let _ = cmd_tx.send(Command::Answer {
                                        id,
                                        text: p.clone(),
                                        secret: true,
                                        submit: true,
                                    }).await;
                                } else {
                                    let banner = banner_lines.join("\n");
                                    *banner_text.lock().unwrap_or_else(|e| e.into_inner()) = banner.clone();
                                    return Ok(TelnetConnectResult {
                                        banner,
                                        is_logged_in: false,
                                        prompt: None,
                                        needs_user: false,
                                        needs_password: true,
                                        error: None,
                                    });
                                }
                            }
                            _ => {}
                        }
                    }
                    Event::Ready { prompt } => {
                        let banner = banner_lines.join("\n");
                        *banner_text.lock().unwrap_or_else(|e| e.into_inner()) = banner.clone();
                        return Ok(TelnetConnectResult {
                            banner,
                            is_logged_in: true,
                            prompt: Some(prompt),
                            needs_user: false,
                            needs_password: false,
                            error: None,
                        });
                    }
                    Event::Closed(reason) => {
                        return Err(format!("Telnet session closed during startup: {:?}", reason));
                    }
                    _ => {}
                },
                Ok(Err(_)) => {
                    // Channel lagged or closed
                    break;
                }
                Err(_) => {
                    // Receive timed out, continue checking deadline
                }
            }
        }

        // If loop finished without Ready: check if we got a prompt
        if is_logged_in.load(Ordering::SeqCst) {
            let banner = banner_lines.join("\n");
            *banner_text.lock().unwrap_or_else(|e| e.into_inner()) = banner.clone();
            let prompt = last_prompt.lock().unwrap_or_else(|e| e.into_inner()).clone();
            Ok(TelnetConnectResult {
                banner,
                is_logged_in: true,
                prompt,
                needs_user: false,
                needs_password: false,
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
                error: Some(if is_zh {
                    "登录认证超时或凭证不正确".to_string()
                } else {
                    "Login authentication timed out or invalid credentials".to_string()
                }),
            })
        }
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

        let mut rx = sess.broadcast_tx.subscribe();
        let is_secret = stage == "password";

        sess.cmd_tx
            .send(Command::Answer {
                id: 0,
                text: input_text.to_string(),
                secret: is_secret,
                submit: true,
            })
            .await
            .map_err(|e| format!("Failed to deliver credential: {}", e))?;

        let timeout_deadline = Instant::now() + Duration::from_secs(8);
        let mut output_lines = Vec::new();

        while Instant::now() < timeout_deadline {
            match tokio::time::timeout(Duration::from_millis(300), rx.recv()).await {
                Ok(Ok(ev)) => match ev {
                    Event::Output(lines) => {
                        output_lines.extend(lines);
                    }
                    Event::NeedInput { state, .. } => match state {
                        ScreenState::Password { .. } => {
                            return Ok(TelnetAuthResult {
                                output: output_lines.join("\n"),
                                is_logged_in: false,
                                prompt: None,
                                needs_password: true,
                                error: None,
                            });
                        }
                        ScreenState::Login { .. } => {
                            let is_zh = language.map(|l| l.starts_with("zh")).unwrap_or(false);
                            return Ok(TelnetAuthResult {
                                output: output_lines.join("\n"),
                                is_logged_in: false,
                                prompt: None,
                                needs_password: false,
                                error: Some(if is_zh {
                                    "用户名或密码错误，请重新输入".to_string()
                                } else {
                                    "Incorrect username or password, please try again".to_string()
                                }),
                            });
                        }
                        _ => {}
                    },
                    Event::Ready { prompt } => {
                        return Ok(TelnetAuthResult {
                            output: output_lines.join("\n"),
                            is_logged_in: true,
                            prompt: Some(prompt),
                            needs_password: false,
                            error: None,
                        });
                    }
                    Event::Closed(reason) => {
                        return Err(format!("Session closed: {:?}", reason));
                    }
                    _ => {}
                },
                Ok(Err(_)) => break,
                Err(_) => {}
            }
        }

        if sess.is_logged_in.load(Ordering::SeqCst) {
            let prompt = sess.last_prompt.lock().unwrap_or_else(|e| e.into_inner()).clone();
            Ok(TelnetAuthResult {
                output: output_lines.join("\n"),
                is_logged_in: true,
                prompt,
                needs_password: false,
                error: None,
            })
        } else {
            let is_zh = language.map(|l| l.starts_with("zh")).unwrap_or(false);
            Ok(TelnetAuthResult {
                output: output_lines.join("\n"),
                is_logged_in: false,
                prompt: None,
                needs_password: false,
                error: Some(if is_zh {
                    "认证超时，未收到有效设备响应".to_string()
                } else {
                    "Authentication timeout: no valid response from device".to_string()
                }),
            })
        }
    }

    /// Queries interactive CLI command autocomplete help ('?') on the remote device without submitting a newline.
    pub async fn probe_help(&self, session_id: &str, current_input: &str) -> Result<String, String> {
        let sess = {
            let guard = GLOBAL_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(session_id).cloned().ok_or_else(|| {
                format!("Active device session '{}' not found", session_id)
            })?
        };

        let base_input = current_input.trim_end_matches(['?', '？']).to_string();
        let cmd_to_send = format!("{}?", base_input);

        let mut rx = sess.broadcast_tx.subscribe();
        let _ = sess.cmd_tx.send(Command::SendRaw(cmd_to_send.clone().into_bytes())).await;

        let deadline = Instant::now() + Duration::from_millis(600);
        let mut help_lines = Vec::new();
        let mut got_output = false;

        while Instant::now() < deadline {
            let wait_time = if got_output {
                Duration::from_millis(60)
            } else {
                Duration::from_millis(150)
            };

            match tokio::time::timeout(wait_time, rx.recv()).await {
                Ok(Ok(Event::Output(lines))) => {
                    for line in lines {
                        let t = line.trim();
                        if t.is_empty() {
                            continue;
                        }
                        // Skip probe command echo lines (e.g. "show run?", "<SW>show run?", "show run")
                        if t == cmd_to_send
                            || t == base_input
                            || t.ends_with(&cmd_to_send)
                            || t.ends_with(&format!(">{}", cmd_to_send))
                            || t.ends_with(&format!("#{}", cmd_to_send))
                            || t.ends_with(&format!("]{}", cmd_to_send))
                        {
                            continue;
                        }

                        // Clean out any trailing device prompt string that was glued to the end without newline
                        let clean_line = if let Some(idx) = line.rfind('<') {
                            if line[idx..].contains('>') {
                                line[..idx].trim_end().to_string()
                            } else {
                                line
                            }
                        } else if let Some(idx) = line.rfind(&format!("{}>", base_input)) {
                            line[..idx].trim_end().to_string()
                        } else {
                            line
                        };

                        let clean_trim = clean_line.trim();
                        if clean_trim.is_empty()
                            || clean_trim == cmd_to_send
                            || clean_trim == base_input
                            || clean_trim.ends_with(&cmd_to_send)
                        {
                            continue;
                        }

                        if !help_lines.contains(&clean_line) {
                            help_lines.push(clean_line);
                            got_output = true;
                        }
                    }
                }
                Ok(Ok(Event::State(ScreenState::PromptWithInput { .. })))
                | Ok(Ok(Event::State(ScreenState::Prompt { .. }))) => {
                    if !help_lines.is_empty() {
                        break;
                    }
                }
                Err(_) => {
                    // Quiet window elapsed: once output has arrived and no more bytes arrive, finish immediately
                    if got_output {
                        break;
                    }
                }
                _ => {}
            }
        }

        // Clean up probed text so device prompt buffer remains clean:
        // Send exact backspaces to erase the typed characters from the switch line buffer.
        if !base_input.is_empty() {
            let backspaces = vec![0x08; base_input.chars().count()];
            let _ = sess.cmd_tx.send(Command::SendRaw(backspaces)).await;
            let cleanup_deadline = Instant::now() + Duration::from_millis(50);
            while Instant::now() < cleanup_deadline {
                match tokio::time::timeout(Duration::from_millis(25), rx.recv()).await {
                    Ok(Ok(Event::State(ScreenState::Prompt { .. }))) => break,
                    _ => {}
                }
            }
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
        let cursor = cursor_pos.min(input.len());
        let before_cursor = &input[..cursor];
        let replace_start = before_cursor.rfind(' ').map(|idx| idx + 1).unwrap_or(0);
        let raw_token = &before_cursor[replace_start..];

        let help_output = match self.probe_help(session_id, before_cursor).await {
            Ok(out) => out,
            Err(_) => {
                return crate::completion::TabCompletionResult {
                    token: raw_token.to_string(),
                    replace_start,
                    replace_end: before_cursor.len(),
                    candidates: Vec::new(),
                };
            }
        };

        let candidates = parse_switch_help_candidates(&help_output, raw_token);

        crate::completion::TabCompletionResult {
            token: raw_token.to_string(),
            replace_start,
            replace_end: before_cursor.len(),
            candidates,
        }
    }

    /// Executes a command on the active device session with streaming chunks and cancellation.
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

        // Attach active stream execution_id for command-output-chunk emission
        *sess.active_stream_id.lock().unwrap_or_else(|e| e.into_inner()) = Some(execution_id.to_string());

        let cmd_id = NEXT_CMD_ID.fetch_add(1, Ordering::SeqCst);
        sess.active_cmd_id.store(cmd_id, Ordering::SeqCst);
        let mut rx = sess.broadcast_tx.subscribe();
        // Discard any residual broadcast events before new command dispatches
        while rx.try_recv().is_ok() {}

        // Send Command::Run to the actor
        if let Err(e) = sess
            .cmd_tx
            .send(Command::Run {
                id: cmd_id,
                line: command.to_string(),
                opts: RunOpts { auto_page: is_ai },
            })
            .await
        {
            sess.active_cmd_id.store(0, Ordering::SeqCst);
            *sess.active_stream_id.lock().unwrap_or_else(|e| e.into_inner()) = None;
            return Err(format!("Failed to dispatch command to session actor: {}", e));
        }

        let mut output_lines: Vec<String> = Vec::new();
        let cmd_tx_clone = sess.cmd_tx.clone();

        let res = loop {
            if is_cancelled() {
                let _ = cmd_tx_clone.send(Command::Interrupt).await;
            }

            match tokio::time::timeout(Duration::from_millis(50), rx.recv()).await {
                Ok(Ok(ev)) => match ev {
                    Event::Output(lines) => {
                        output_lines.extend(lines);
                    }
                    Event::Done {
                        id,
                        outcome,
                        lines,
                        end_prompt,
                        ..
                    } if id == cmd_id => {
                        let final_lines = if lines.is_empty() {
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
                            Outcome::Closed => (1, "Connection closed by remote device".to_string()),
                        };

                        // Inspect switch output for command syntax or permission errors:
                        // Network appliances (H3C, Huawei, Cisco, Ruijie) print error banners (% Invalid input, etc.)
                        // rather than process exit codes. Map such errors to exit_code: 1 without modifying stderr
                        // since final_lines already contains the exact raw switch error output in stdout.
                        if exit_code == 0 && detect_switch_error(&final_lines).is_some() {
                            exit_code = 1;
                        }

                        let stdout = final_lines.join("\n");
                        let hostname = end_prompt.or_else(|| sess.last_prompt.lock().unwrap_or_else(|e| e.into_inner()).clone());

                        break Ok(CommandOutputResult {
                            stdout,
                            stderr,
                            exit_code,
                            duration_ms: start.elapsed().as_millis() as u64,
                            cwd: None,
                            hostname,
                        });
                    }
                    Event::Closed(reason) => {
                        break Err(format!("Device session disconnected during execution: {:?}", reason));
                    }
                    _ => {}
                },
                Ok(Err(_)) => {
                    // Buffer lagged or closed
                }
                Err(_) => {
                    // Receive timeout, check cancellation on next iteration
                }
            }
        };

        // Detach execution stream ID and clear active cmd id
        sess.active_cmd_id.store(0, Ordering::SeqCst);
        *sess.active_stream_id.lock().unwrap_or_else(|e| e.into_inner()) = None;
        res
    }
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
