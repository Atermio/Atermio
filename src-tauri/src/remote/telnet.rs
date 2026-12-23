//! Legacy single-shot & persistent Telnet network-device channel engine,
//! IAC protocol negotiation, prompt tracking, and switch line reset helpers.

use super::{
    apply_backspaces, clean_switch_final_output, clean_telnet_pager_markers, format_network_error,
    is_interactive_prompt_text, is_telnet_prompt, probe_switch_help_streaming, CommandOutputResult,
    EchoFeedResult, RemoteSessionConfig, SwitchEchoTracker, PERSISTENT_SSH_SHELLS,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Executes Telnet command with basic IAC protocol negotiation
pub fn run_telnet_command(
    host: &str,
    port: u16,
    user: Option<&str>,
    password: Option<&str>,
    command: &str,
    timeout_ms: u64,
) -> Result<CommandOutputResult, String> {
    let start = Instant::now();
    let addr_str = format!("{}:{}", host, port);
    let socket_addrs: Vec<SocketAddr> = addr_str
        .to_socket_addrs()
        .map_err(|e| format!("Failed to resolve Telnet host address [{}]: {}", addr_str, e))?
        .collect();

    if socket_addrs.is_empty() {
        return Err(format!("Failed to resolve Telnet host: {}", host));
    }

    let mut stream = TcpStream::connect_timeout(&socket_addrs[0], Duration::from_millis(5000))
        .map_err(|e| format!("Failed to connect to Telnet host [{}]: {}", addr_str, e))?;

    stream
        .set_read_timeout(Some(Duration::from_millis(500)))
        .map_err(|e| format!("Failed to set read timeout: {}", e))?;
    stream
        .set_write_timeout(Some(Duration::from_millis(3000)))
        .map_err(|e| format!("Failed to set write timeout: {}", e))?;

    let mut output_bytes = Vec::new();
    let mut buf = [0u8; 1024];
    let max_wait = Duration::from_millis(timeout_ms.max(2000));
    let read_start = Instant::now();
    let mut command_sent = false;
    let mut user_sent = user.is_none();
    let mut pass_sent = password.is_none();

    while read_start.elapsed() < max_wait {
        match stream.read(&mut buf) {
            Ok(n) if n > 0 => {
                let chunk = &buf[..n];
                // Handle Telnet IAC command (0xFF)
                let mut clean_chunk = Vec::new();
                let mut i = 0;
                while i < chunk.len() {
                    if chunk[i] == 0xFF && i + 2 < chunk.len() {
                        let iac_cmd = chunk[i + 1];
                        let opt = chunk[i + 2];
                        // Reject complex negotiations (DO/WILL -> WONT/DONT)
                        let response = match iac_cmd {
                            251 => vec![0xFF, 254, opt], // WILL -> DONT
                            252 => vec![0xFF, 254, opt], // WONT -> DONT
                            253 => vec![0xFF, 252, opt], // DO -> WONT
                            254 => vec![0xFF, 252, opt], // DONT -> WONT
                            _ => vec![],
                        };
                        if !response.is_empty() {
                            let _ = stream.write_all(&response);
                        }
                        i += 3;
                    } else {
                        clean_chunk.push(chunk[i]);
                        i += 1;
                    }
                }

                output_bytes.extend_from_slice(&clean_chunk);
                let current_str = String::from_utf8_lossy(&output_bytes);

                // Handle login prompts (Login / Username / Password)
                if !user_sent && (current_str.contains("login:") || current_str.contains("Username:") || current_str.contains("user:")) {
                    if let Some(u) = user {
                        let _ = stream.write_all(format!("{}\r\n", u).as_bytes());
                        user_sent = true;
                    }
                } else if user_sent && !pass_sent && (current_str.contains("Password:") || current_str.contains("password:")) {
                    if let Some(p) = password {
                        let _ = stream.write_all(format!("{}\r\n", p).as_bytes());
                        pass_sent = true;
                    }
                } else if !command_sent && (user_sent && pass_sent) {
                    // Ready: send command payload
                    std::thread::sleep(Duration::from_millis(100));
                    let _ = stream.write_all(format!("{}\r\n", command).as_bytes());
                    command_sent = true;
                } else if command_sent && read_start.elapsed() > Duration::from_millis(600) {
                    // Command sent and response received
                    break;
                }
            }
            Ok(_) => {
                std::thread::sleep(Duration::from_millis(30));
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::TimedOut => {
                if command_sent && !output_bytes.is_empty() {
                    break;
                }
                if !command_sent && (user_sent && pass_sent) {
                    let _ = stream.write_all(format!("{}\r\n", command).as_bytes());
                    command_sent = true;
                }
            }
            Err(_) => {
                break;
            }
        }
    }

    let stdout = String::from_utf8_lossy(&output_bytes).to_string();
    let duration_ms = start.elapsed().as_millis() as u64;

    Ok(CommandOutputResult {
        stdout,
        stderr: String::new(),
        exit_code: 0,
        duration_ms,
        cwd: None,
        hostname: None,
    })
}

/// Spawns underlying SSH client process (supports askpass credential injection and ProxyJump)

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct TelnetConnectResult {
    pub banner: String,
    pub is_logged_in: bool,
    pub prompt: Option<String>,
    pub needs_user: bool,
    pub needs_password: bool,
    #[serde(default)]
    pub interactive_prompt: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct TelnetAuthResult {
    pub output: String,
    pub is_logged_in: bool,
    pub prompt: Option<String>,
    pub needs_password: bool,
    #[serde(default)]
    pub interactive_prompt: Option<String>,
    pub error: Option<String>,
}

pub struct PersistentTelnetSession {
    pub stream: TcpStream,
    pub host: String,
    pub port: u16,
    pub user: Option<String>,
    pub is_logged_in: bool,
    pub last_prompt: String,
}

pub(super) static PERSISTENT_TELNET_SESSIONS: Mutex<Option<HashMap<String, Arc<Mutex<PersistentTelnetSession>>>>> = Mutex::new(None);

pub fn process_telnet_iac(stream: &mut TcpStream, buf: &[u8]) -> Vec<u8> {
    let mut clean = Vec::new();
    let mut i = 0;
    while i < buf.len() {
        if buf[i] == 0xFF && i + 2 < buf.len() {
            let iac_cmd = buf[i + 1];
            let opt = buf[i + 2];
            let response = match iac_cmd {
                251 => vec![0xFF, 254, opt],
                252 => vec![0xFF, 254, opt],
                253 => vec![0xFF, 252, opt],
                254 => vec![0xFF, 252, opt],
                _ => vec![],
            };
            if !response.is_empty() {
                let _ = stream.write_all(&response);
            }
            i += 3;
        } else {
            clean.push(buf[i]);
            i += 1;
        }
    }
    clean
}

/// Retrieves the last detected prompt string for a live Telnet or SSH Switch session
pub fn get_telnet_session_prompt(session_id: &str) -> Option<String> {
    if let Some(prompt) = crate::device::manager::get_active_prompt(session_id) {
        if !prompt.is_empty() {
            return Some(prompt);
        }
    }

    {
        let guard = PERSISTENT_TELNET_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prompt) = guard.as_ref()
            .and_then(|map| map.get(session_id))
            .map(|arc| {
                let sess = arc.lock().unwrap_or_else(|e| e.into_inner());
                sess.last_prompt.clone()
            })
        {
            if !prompt.is_empty() {
                return Some(prompt);
            }
        }
    }

    let guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
    guard.as_ref()
        .and_then(|map| map.get(session_id))
        .and_then(|arc| {
            let shell = arc.lock().unwrap_or_else(|e| e.into_inner());
            if shell.is_switch && !shell.last_prompt.is_empty() {
                Some(shell.last_prompt.clone())
            } else {
                None
            }
        })
}

pub(super) static TELNET_INPUT_SENDERS: Mutex<Option<HashMap<String, std::sync::mpsc::Sender<String>>>> = Mutex::new(None);
pub(super) static SSH_SWITCH_INPUT_SENDERS: Mutex<Option<HashMap<String, std::sync::mpsc::Sender<String>>>> = Mutex::new(None);

pub fn send_telnet_input(session_id: &str, input: &str) -> Result<(), String> {
    let effective_input = if input == " "
        || input == "AUTO_PAGE_ALL"
        || input == "STOP_AUTO_PAGE"
        || input == "PAGER_STOP"
        || input == "PAGER_QUIT"
        || input == "\x03"
    {
        input.to_string()
    } else if input.ends_with('\r') {
        input.to_string()
    } else if input.ends_with("\r\n") {
        input.to_string()
    } else if input.ends_with('\n') {
        format!("{}\r", input.trim_end_matches('\n'))
    } else {
        format!("{}\r", input)
    };

    // 1. Deliver to active Telnet streaming command channel
    let telnet_sender = {
        let mut guard = TELNET_INPUT_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_mut().and_then(|m| m.get(session_id).cloned())
    };
    if let Some(sender) = telnet_sender {
        sender.send(effective_input.clone()).map_err(|e| format!("Failed to deliver telnet input: {}", e))?;
        return Ok(());
    }

    // 2. Deliver to active SSH switch streaming command channel
    let ssh_sender = {
        let mut guard = SSH_SWITCH_INPUT_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_mut().and_then(|m| m.get(session_id).cloned())
    };
    if let Some(sender) = ssh_sender {
        sender.send(effective_input.clone()).map_err(|e| format!("Failed to deliver switch input: {}", e))?;
        return Ok(());
    }

    // Never transmit internal control tokens directly onto a raw device wire when no active command listener exists
    let is_internal_control = matches!(
        input,
        "AUTO_PAGE_ALL" | "STOP_AUTO_PAGE" | "PAGER_STOP" | "PAGER_QUIT"
    );
    if is_internal_control {
        return Ok(());
    }

    // 3. Direct write fallback for Telnet stream
    let sess_arc = {
        let mut guard = PERSISTENT_TELNET_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_mut().and_then(|m| m.get(session_id).cloned())
    };
    if let Some(arc) = sess_arc {
        let mut sess = arc.lock().unwrap_or_else(|e| e.into_inner());
        sess.stream.write_all(effective_input.as_bytes()).map_err(|e| format!("Failed to write to telnet stream: {}", e))?;
        let _ = sess.stream.flush();
        return Ok(());
    }

    // 4. Direct write fallback for SSH switch shell
    let ssh_arc = {
        let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_mut().and_then(|m| m.get(session_id).cloned())
    };
    if let Some(arc) = ssh_arc {
        let mut shell = arc.lock().unwrap_or_else(|e| e.into_inner());
        if shell.is_switch && shell.alive {
            let _ = shell.stdin.write_all(effective_input.as_bytes()).and_then(|_| shell.stdin.flush());
            return Ok(());
        }
    }

    Ok(())
}

pub fn read_telnet_chunk(stream: &mut TcpStream, max_wait_ms: u64) -> String {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(50)));
    let mut output_bytes = Vec::new();
    let mut buf = [0u8; 2048];
    let start = Instant::now();
    let max_wait = Duration::from_millis(max_wait_ms);
    let mut last_activity = Instant::now();

    while start.elapsed() < max_wait {
        match stream.read(&mut buf) {
            Ok(n) if n > 0 => {
                last_activity = Instant::now();
                let clean = process_telnet_iac(stream, &buf[..n]);
                output_bytes.extend_from_slice(&clean);
                let text = String::from_utf8_lossy(&output_bytes);
                let lower = text.to_lowercase();
                if is_telnet_prompt(&text)
                    || lower.contains("login:")
                    || lower.contains("username:")
                    || lower.contains("password:")
                    || lower.contains("login failed")
                    || lower.contains("incorrect")
                    || lower.contains("authentication failed")
                    || lower.contains("permission denied")
                {
                    std::thread::sleep(Duration::from_millis(50));
                    while let Ok(extra) = stream.read(&mut buf) {
                        if extra == 0 { break; }
                        let clean_extra = process_telnet_iac(stream, &buf[..extra]);
                        output_bytes.extend_from_slice(&clean_extra);
                    }
                    break;
                }
            }
            Ok(_) => {
                // Ok(0) means TCP socket closed
                break;
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::TimedOut || e.kind() == std::io::ErrorKind::WouldBlock => {
                let text = String::from_utf8_lossy(&output_bytes);
                let lower = text.to_lowercase();
                let has_marker = is_telnet_prompt(&text)
                    || lower.contains("login:")
                    || lower.contains("username:")
                    || lower.contains("password:")
                    || lower.contains("login failed")
                    || lower.contains("incorrect")
                    || lower.contains("authentication failed")
                    || lower.contains("permission denied");

                // Only complete on idle timeout if a meaningful auth prompt/failure or switch prompt has been received
                if has_marker && last_activity.elapsed() >= Duration::from_millis(300) {
                    break;
                }
                // If only echo or blank whitespace has arrived so far, keep waiting for the switch CPU to finish auth!
            }
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&output_bytes).to_string()
}

pub fn connect_telnet_session(
    sess: &RemoteSessionConfig,
    language: Option<&str>,
) -> Result<TelnetConnectResult, String> {
    let host = sess.host.as_deref().unwrap_or("127.0.0.1");
    let port = sess.port.unwrap_or(23);
    let addr_str = format!("{}:{}", host, port);
    let socket_addrs: Vec<SocketAddr> = addr_str
        .to_socket_addrs()
        .map_err(|e| format_network_error(&e, language))?
        .collect();

    if socket_addrs.is_empty() {
        let is_zh = language.map(|l| l.starts_with("zh")).unwrap_or(false);
        return Err(if is_zh {
            format!("主机 '{}' 未解析到有效 IP 地址", host)
        } else {
            format!("Host '{}' has no resolved IP address", host)
        });
    }

    let mut stream = TcpStream::connect_timeout(&socket_addrs[0], Duration::from_millis(4000))
        .map_err(|e| format_network_error(&e, language))?;

    let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(3000)));

    let mut banner = read_telnet_chunk(&mut stream, 2000);
    if banner.trim().is_empty() {
        let _ = stream.write_all(b"\r\n");
        banner = read_telnet_chunk(&mut stream, 1500);
    }

    let mut is_logged_in = false;
    let mut detected_prompt = None;
    let mut needs_user = false;
    let mut needs_password = false;
    let banner_lower = banner.to_lowercase();

    if let Some(user) = sess.user.as_deref().filter(|u| !u.trim().is_empty()) {
        if banner_lower.contains("login:") || banner_lower.contains("username:") {
            let _ = stream.write_all(format!("{}\r\n", user).as_bytes());
            let pass_prompt = read_telnet_chunk(&mut stream, 2000);
            let pass_lower = pass_prompt.to_lowercase();
            if let Some(pass) = sess.password.as_deref() {
                if pass_lower.contains("password:") {
                    let _ = stream.write_all(format!("{}\r\n", pass).as_bytes());
                    let after_auth = read_telnet_chunk(&mut stream, 2500);
                    if is_telnet_prompt(&after_auth) {
                        is_logged_in = true;
                        let last_line = after_auth.lines().last().unwrap_or("").trim().to_string();
                        detected_prompt = Some(last_line);
                    } else if after_auth.to_lowercase().contains("fail") || after_auth.to_lowercase().contains("invalid") {
                        let is_zh = language.map(|l| l.starts_with("zh")).unwrap_or(false);
                        return Err(if is_zh {
                            "登录认证失败，请检查用户名或密码。".to_string()
                        } else {
                            "Authentication failed. Please check username or password.".to_string()
                        });
                    }
                }
            } else {
                needs_password = true;
                banner = format!("{}{}", banner, pass_prompt);
            }
        }
    } else {
        if banner_lower.contains("login:") || banner_lower.contains("username:") {
            needs_user = true;
        } else if banner_lower.contains("password:") {
            needs_password = true;
        } else if is_telnet_prompt(&banner) {
            is_logged_in = true;
            let last_line = banner.lines().last().unwrap_or("").trim().to_string();
            detected_prompt = Some(last_line);
        }
    }

    // Always strip trailing auth prompts from banner so it never duplicates in UI
    let trimmed_b = banner.trim_end();
    let trimmed_b_lower = trimmed_b.to_lowercase();
    if trimmed_b_lower.ends_with("login:") {
        banner = trimmed_b[..trimmed_b.len().saturating_sub(6)].trim_end().to_string();
    } else if trimmed_b_lower.ends_with("username:") {
        banner = trimmed_b[..trimmed_b.len().saturating_sub(9)].trim_end().to_string();
    } else if trimmed_b_lower.ends_with("password:") {
        banner = trimmed_b[..trimmed_b.len().saturating_sub(9)].trim_end().to_string();
    }

    let prompt_val = detected_prompt.clone().unwrap_or_else(|| {
        if is_logged_in {
            format!("{}>", host)
        } else {
            String::new()
        }
    });

    let persistent = PersistentTelnetSession {
        stream,
        host: host.to_string(),
        port,
        user: sess.user.clone(),
        is_logged_in,
        last_prompt: prompt_val,
    };

    {
        let mut guard = PERSISTENT_TELNET_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        map.insert(sess.id.clone(), Arc::new(Mutex::new(persistent)));
    }

    Ok(TelnetConnectResult {
        banner,
        is_logged_in,
        prompt: detected_prompt,
        needs_user,
        needs_password,
        interactive_prompt: None,
        error: None,
    })
}

pub fn send_telnet_login_credential(
    session_id: &str,
    input_text: &str,
    stage: &str,
    language: Option<&str>,
) -> Result<TelnetAuthResult, String> {
    let sess_arc = {
        let mut guard = PERSISTENT_TELNET_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        map.get(session_id).cloned()
    };

    let is_zh = language.map(|l| l.starts_with("zh")).unwrap_or(false);
    let sess_arc = sess_arc.ok_or_else(|| {
        if is_zh {
            "Telnet 连接未建立或已断开，请重新连接。".to_string()
        } else {
            "Telnet connection not established or disconnected. Please reconnect.".to_string()
        }
    })?;

    let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
    let _ = sess.stream.write_all(format!("{}\r\n", input_text).as_bytes());
    let _ = sess.stream.flush();
    let resp = read_telnet_chunk(&mut sess.stream, 4500);

    if stage == "user" {
        let needs_pass = resp.contains("Password:") || resp.contains("password:");
        let is_logged = is_telnet_prompt(&resp);
        if is_logged {
            sess.is_logged_in = true;
            let last_line = resp.lines().last().unwrap_or("").trim().to_string();
            sess.last_prompt = last_line.clone();
            return Ok(TelnetAuthResult {
                output: String::new(),
                is_logged_in: true,
                prompt: Some(last_line),
                needs_password: false,
                interactive_prompt: None,
                error: None,
            });
        }
        return Ok(TelnetAuthResult {
            output: String::new(),
            is_logged_in: false,
            prompt: None,
            needs_password: needs_pass,
            interactive_prompt: None,
            error: None,
        });
    }

    // stage == "password"
    if is_telnet_prompt(&resp) {
        sess.is_logged_in = true;
        let last_line = resp.lines().last().unwrap_or("").trim().to_string();
        sess.last_prompt = last_line.clone();
        Ok(TelnetAuthResult {
            output: String::new(),
            is_logged_in: true,
            prompt: Some(last_line),
            needs_password: false,
            interactive_prompt: None,
            error: None,
        })
    } else {
        let err_msg = if is_zh {
            "密码错误或认证失败，请重试。".to_string()
        } else {
            "Authentication failed, please try again.".to_string()
        };
        Ok(TelnetAuthResult {
            output: String::new(),
            is_logged_in: false,
            prompt: None,
            needs_password: false,
            interactive_prompt: None,
            error: Some(err_msg),
        })
    }
}

pub fn execute_persistent_telnet_command(
    session_id: &str,
    command: &str,
    timeout_ms: u64,
) -> Result<CommandOutputResult, String> {
    let start = Instant::now();
    let sess_arc = {
        let mut guard = PERSISTENT_TELNET_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        map.get(session_id).cloned()
    };

    let sess_arc = sess_arc.ok_or_else(|| "Telnet session disconnected".to_string())?;
    let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());

    let _ = sess.stream.write_all(format!("{}\r\n", command).as_bytes());
    let mut output = read_telnet_chunk(&mut sess.stream, timeout_ms.max(2500));

    let trimmed_cmd = command.trim();
    if output.starts_with(trimmed_cmd) {
        output = output[trimmed_cmd.len()..].trim_start_matches("\r\n").to_string();
    }

    Ok(CommandOutputResult {
        stdout: output,
        stderr: String::new(),
        exit_code: 0,
        duration_ms: start.elapsed().as_millis() as u64,
        cwd: None,
        hostname: Some(sess.host.clone()),
    })
}

pub fn close_telnet_session(session_id: &str) {
    let mut guard = PERSISTENT_TELNET_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(map) = guard.as_mut() {
        map.remove(session_id);
    }
}

/// Fast liveliness check for an established Telnet TCP connection
pub fn check_telnet_session_alive(session_id: &str) -> bool {
    let sess_arc = {
        let mut guard = PERSISTENT_TELNET_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        map.get(session_id).cloned()
    };
    let Some(arc) = sess_arc else { return false; };
    let sess = arc.lock().unwrap_or_else(|e| e.into_inner());
    let _ = sess.stream.set_nonblocking(true);
    let mut check_buf = [0u8; 1024];
    let is_dead = match sess.stream.peek(&mut check_buf) {
        Ok(0) => true,
        Ok(n) if n > 0 => {
            let peeked = String::from_utf8_lossy(&check_buf[..n]).to_lowercase();
            peeked.contains("timed out")
                || peeked.contains("timeout")
                || peeked.contains("closed by")
                || peeked.contains("connection closed")
                || peeked.contains("disconnect")
        }
        Err(ref e) if e.kind() == std::io::ErrorKind::ConnectionReset
            || e.kind() == std::io::ErrorKind::ConnectionAborted
            || e.kind() == std::io::ErrorKind::BrokenPipe
            || e.kind() == std::io::ErrorKind::NotConnected => true,
        _ => false,
    };
    let _ = sess.stream.set_nonblocking(false);
    if is_dead {
        drop(sess);
        close_telnet_session(session_id);
        false
    } else {
        true
    }
}

pub fn run_telnet_command_streaming<F, C>(
    sess: &RemoteSessionConfig,
    _execution_id: &str,
    command: &str,
    mut on_chunk: F,
    is_cancelled: C,
    auto_page_default: bool,
) -> Result<CommandOutputResult, String>
where
    F: FnMut(&str),
    C: Fn() -> bool,
{
    let start = Instant::now();
    let session_id = &sess.id;
    let mut auto_page = auto_page_default;

    // 1. Get or re-establish persistent Telnet session
    let sess_arc = {
        let mut guard = PERSISTENT_TELNET_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        if let Some(existing) = map.get(session_id) {
            Arc::clone(existing)
        } else {
            drop(guard);
            connect_telnet_session(sess, None)?;
            let mut guard2 = PERSISTENT_TELNET_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            let map2 = guard2.get_or_insert_with(HashMap::new);
            Arc::clone(map2.get(session_id).ok_or_else(|| "Failed to get persistent Telnet session".to_string())?)
        }
    };

    let mut sess_guard = sess_arc.lock().unwrap_or_else(|e| e.into_inner());

    // Instant liveliness check: probe socket to see if remote switch closed connection (FIN/EOF)
    let _ = sess_guard.stream.set_nonblocking(true);
    let mut check_buf = [0u8; 1];
    let is_closed = match sess_guard.stream.peek(&mut check_buf) {
        Ok(0) => true,
        Err(ref e) if e.kind() == std::io::ErrorKind::ConnectionReset
            || e.kind() == std::io::ErrorKind::ConnectionAborted
            || e.kind() == std::io::ErrorKind::BrokenPipe
            || e.kind() == std::io::ErrorKind::NotConnected => true,
        _ => false,
    };
    if is_closed {
        drop(sess_guard);
        close_telnet_session(session_id);
        return Err("Telnet connection closed by remote switch (session timed out or disconnected)".to_string());
    }

    // Flush any stale unread bytes in socket receive buffer before sending command
    let mut drain_buf = [0u8; 2048];
    while let Ok(n) = sess_guard.stream.read(&mut drain_buf) {
        if n == 0 {
            drop(sess_guard);
            close_telnet_session(session_id);
            return Err("Telnet connection closed by remote switch (session timed out or disconnected)".to_string());
        }
    }
    let _ = sess_guard.stream.set_nonblocking(false);

    // Register active input channel with RAII unregistration guard
    let (input_tx, input_rx) = std::sync::mpsc::channel::<String>();
    {
        let mut senders_guard = TELNET_INPUT_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
        let map = senders_guard.get_or_insert_with(HashMap::new);
        map.insert(session_id.to_string(), input_tx);
    }

    struct SenderCleanup<'a>(&'a str);
    impl<'a> Drop for SenderCleanup<'a> {
        fn drop(&mut self) {
            let mut senders_guard = TELNET_INPUT_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(map) = senders_guard.as_mut() {
                map.remove(self.0);
            }
        }
    }
    let _cleanup = SenderCleanup(session_id);

    // Write command to switch (help queries with '?' use probe_switch_help directly to prevent executing commands with CRLF)
    let trimmed_cmd = command.trim();
    let is_help_query = trimmed_cmd.ends_with('?') || trimmed_cmd.ends_with('？');
    if is_help_query {
        drop(sess_guard);
        drop(_cleanup);
        match probe_switch_help_streaming(
            session_id,
            trimmed_cmd,
            auto_page_default,
            |line| on_chunk(line),
            &is_cancelled,
        ) {
            Ok(help_text) => {
                return Ok(CommandOutputResult {
                    stdout: help_text,
                    stderr: String::new(),
                    exit_code: 0,
                    duration_ms: start.elapsed().as_millis() as u64,
                    cwd: None,
                    hostname: None,
                });
            }
            Err(e) => {
                return Err(e);
            }
        }
    }

    let raw_cmd_lines: Vec<&str> = command
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect();
    let effective_lines: Vec<&str> = if raw_cmd_lines.is_empty() {
        vec![""]
    } else {
        raw_cmd_lines
    };

    let mut full_output = String::new();
    let mut line_buffer = String::new();
    let mut last_emitted_interactive_prompt: Option<String> = None;
    let mut buf = [0u8; 4096];
    let trimmed_cmd = command.trim();
    let mut last_activity = Instant::now();
    let max_idle = Duration::from_secs(60);

    for (cmd_idx, current_line) in effective_lines.iter().enumerate() {
        if is_cancelled() {
            break;
        }

        // Drain any residual bytes in TCP socket buffer before sending command
        let _ = sess_guard.stream.set_nonblocking(true);
        let mut pre_drain = [0u8; 4096];
        while let Ok(n) = sess_guard.stream.read(&mut pre_drain) {
            if n == 0 { break; }
        }
        let _ = sess_guard.stream.set_nonblocking(false);

        // Send current command line to switch
        let line_payload = format!("{}\r\n", current_line);
        if let Err(e) = sess_guard.stream.write_all(line_payload.as_bytes()).and_then(|_| sess_guard.stream.flush()) {
            drop(sess_guard);
            close_telnet_session(session_id);
            return Err(format!("Telnet session write failed (connection lost): {}", e));
        }

        let line_start_len = full_output.len();
        let trimmed_line = current_line.trim();
        let mut echo_tracker = SwitchEchoTracker::new(if cmd_idx == 0 || effective_lines.len() == 1 {
            trimmed_line
        } else {
            ""
        });
        let mut has_seen_line_output = false;

        loop {
            // 1. Check if user cancelled execution / pressed Ctrl+C
            if is_cancelled() {
                // Send clean Ctrl+C (\x03) only; never append 'q' or '\r\n' which can trigger 'quit' on H3C/Huawei switches
                let _ = sess_guard.stream.write_all(b"\x03");
                let _ = sess_guard.stream.flush();
                std::thread::sleep(Duration::from_millis(80));
                let _ = sess_guard.stream.set_nonblocking(true);
                while let Ok(n) = sess_guard.stream.read(&mut buf) {
                    if n == 0 { break; }
                    let chunk = String::from_utf8_lossy(&buf[..n]);
                    full_output.push_str(&chunk);
                }
                let _ = sess_guard.stream.set_nonblocking(false);

                let trimmed = full_output.trim_end();
                if let Some(last_line) = trimmed.lines().last() {
                    let l = last_line.trim();
                    if is_telnet_prompt(l) {
                        sess_guard.last_prompt = l.to_string();
                    }
                }

                let cleaned_stdout = clean_switch_final_output(&full_output, trimmed_cmd);
                return Ok(CommandOutputResult {
                    stdout: cleaned_stdout,
                    stderr: "^C".to_string(),
                    exit_code: 130,
                    duration_ms: start.elapsed().as_millis() as u64,
                    cwd: None,
                    hostname: Some(sess_guard.last_prompt.clone()),
                });
            }

            // 2. Process user interactive input (Space, Enter, Q, C, Ctrl+C during pager, or auto-page toggle)
            while let Ok(user_input) = input_rx.try_recv() {
                last_activity = Instant::now();
                let is_stop = user_input == "\x03"
                    || user_input == "q"
                    || user_input == "Q"
                    || user_input == "c"
                    || user_input == "C"
                    || user_input == "PAGER_STOP"
                    || user_input == "PAGER_QUIT";

                if is_stop {
                    // Send single 'q' to exit switch pager cleanly without appending \r\n (which would execute 'quit')
                    let _ = sess_guard.stream.write_all(b"q");
                    let _ = sess_guard.stream.flush();
                    std::thread::sleep(Duration::from_millis(80));
                    let _ = sess_guard.stream.set_nonblocking(true);
                    while let Ok(n) = sess_guard.stream.read(&mut buf) {
                        if n == 0 { break; }
                        let chunk = String::from_utf8_lossy(&buf[..n]);
                        full_output.push_str(&chunk);
                    }
                    let _ = sess_guard.stream.set_nonblocking(false);

                    let trimmed = full_output.trim_end();
                    if let Some(last_line) = trimmed.lines().last() {
                        let l = last_line.trim();
                        if is_telnet_prompt(l) {
                            sess_guard.last_prompt = l.to_string();
                        }
                    }

                    let cleaned_stdout = clean_switch_final_output(&full_output, trimmed_cmd);
                    return Ok(CommandOutputResult {
                        stdout: cleaned_stdout,
                        stderr: String::new(),
                        exit_code: 0,
                        duration_ms: start.elapsed().as_millis() as u64,
                        cwd: None,
                        hostname: Some(sess_guard.last_prompt.clone()),
                    });
                } else if user_input == "AUTO_PAGE_ALL" {
                    auto_page = true;
                    let _ = sess_guard.stream.write_all(b" ");
                    let _ = sess_guard.stream.flush();
                } else if user_input == "STOP_AUTO_PAGE" {
                    auto_page = false;
                } else {
                    last_emitted_interactive_prompt = None;
                    let _ = sess_guard.stream.write_all(user_input.as_bytes());
                    let _ = sess_guard.stream.flush();
                }
            }

            if last_activity.elapsed() > max_idle {
                break;
            }

            // Fast advance if auto-page is active and line_buffer contains pager marker
            if auto_page && (line_buffer.contains("---- More") || line_buffer.contains("--More--")) {
                let _ = sess_guard.stream.write_all(b" ");
                let _ = sess_guard.stream.flush();
                line_buffer.clear();
            }

            let _ = sess_guard.stream.set_read_timeout(Some(Duration::from_millis(40)));
            match sess_guard.stream.read(&mut buf) {
                Ok(n) if n > 0 => {
                    last_activity = Instant::now();
                    let clean = process_telnet_iac(&mut sess_guard.stream, &buf[..n]);
                    let raw_chunk = crate::pty::decode_pty_bytes_smart(&clean);
                    let chunk_str = raw_chunk.replace("\r\r\n", "\r\n").replace("\r\0", "");

                    line_buffer.push_str(&chunk_str);
                    full_output.push_str(&chunk_str);

                    // Stream lines in real-time only when full newline is reached (prevents partial word chops)
                    while let Some(pos) = line_buffer.find('\n') {
                        let raw_line = line_buffer[..pos].to_string();
                        line_buffer = line_buffer[pos + 1..].to_string();

                        let line_clean = apply_backspaces(&raw_line);
                        let line_trimmed_cr = line_clean.trim_end_matches('\r');
                        let mut line_final = clean_telnet_pager_markers(line_trimmed_cr);
                        if line_final.ends_with("^C") {
                            line_final = line_final.trim_end_matches("^C").trim_end().to_string();
                        }
                        let t = line_final.trim();

                        let is_prompt_line = (t.starts_with('<') && t.contains('>'))
                            || (t.starts_with('[') && t.contains(']'))
                            || is_telnet_prompt(t);
                        if is_help_query && (t.starts_with('%') || (is_prompt_line && t != "<cr>" && !t.contains("  "))) {
                            continue;
                        }
                        if !has_seen_line_output && !echo_tracker.is_done() {
                            match echo_tracker.feed(&line_final) {
                                EchoFeedResult::ConsumedSingle
                                | EchoFeedResult::ConsumedWrapped
                                | EchoFeedResult::Buffered => {
                                    continue;
                                }
                                EchoFeedResult::NotEcho { flushed } => {
                                    for pending in flushed {
                                        let pt = pending.trim();
                                        if !pt.is_empty() && !is_telnet_prompt(pt) {
                                            has_seen_line_output = true;
                                            on_chunk(&pending);
                                        }
                                    }
                                }
                            }
                        }
                        if t.is_empty() {
                            if full_output.len() > line_start_len && !raw_line.trim().contains("---- More") {
                                on_chunk("");
                            }
                        } else if !is_telnet_prompt(t)
                            && t != "^C"
                            && !t.starts_with("^C")
                        {
                            has_seen_line_output = true;
                            on_chunk(&line_final);
                        }
                    }

                    // If pagination indicator appears without newline (---- More ----), emit it so UI pager activates
                    if line_buffer.contains("---- More") || line_buffer.contains("--More--") {
                        if auto_page {
                            let _ = sess_guard.stream.write_all(b" ");
                            let _ = sess_guard.stream.flush();
                            line_buffer.clear();
                        } else {
                            let more_clean = apply_backspaces(&line_buffer);
                            let t = more_clean.trim_end_matches('\r');
                            let line_final = clean_telnet_pager_markers(t);
                            let ft = line_final.trim();
                            if ft == "---- More ----" || ft == "--More--" || (ft.starts_with("---- More") && ft.ends_with("----")) {
                                on_chunk(ft);
                                line_buffer.clear();
                            } else if !ft.is_empty() {
                                on_chunk(&line_final);
                                line_buffer.clear();
                            }
                        }
                    } else if is_interactive_prompt_text(&line_buffer) {
                        // Real-time emission of interactive prompts without newline (e.g. [Y/N]:, login:, Password:)
                        let prompt_clean = apply_backspaces(&line_buffer);
                        let t = prompt_clean.trim_end_matches('\r');
                        let line_final = clean_telnet_pager_markers(t);
                        let ft = line_final.trim();
                        if !ft.is_empty() {
                            if last_emitted_interactive_prompt.as_deref() != Some(ft) {
                                last_emitted_interactive_prompt = Some(ft.to_string());
                                on_chunk(&line_final);
                            }
                            line_buffer.clear();
                        }
                    }

                    // Check if prompt has returned for this command line
                    let section = &full_output[line_start_len..];
                    let trimmed = section.trim_end();
                    if let Some(last_line) = trimmed.lines().last() {
                        let last_clean = apply_backspaces(last_line);
                        let last_no_pager = clean_telnet_pager_markers(last_clean.trim_end_matches('\r'));
                        let l = last_no_pager.trim();
                        if is_telnet_prompt(l) && (!trimmed_line.is_empty() || !section.trim().is_empty()) {
                            sess_guard.last_prompt = l.to_string();
                            // Brief wait to ensure no trailing bytes for this command
                            std::thread::sleep(Duration::from_millis(35));
                            while let Ok(extra_n) = sess_guard.stream.read(&mut buf) {
                                if extra_n == 0 { break; }
                                let extra_clean = process_telnet_iac(&mut sess_guard.stream, &buf[..extra_n]);
                                let extra_raw = crate::pty::decode_pty_bytes_smart(&extra_clean);
                                let extra_str = extra_raw.replace("\r\r\n", "\r\n").replace("\r\0", "");
                                line_buffer.push_str(&extra_str);
                                full_output.push_str(&extra_str);
                                while let Some(pos) = line_buffer.find('\n') {
                                    let raw_line = line_buffer[..pos].to_string();
                                    line_buffer = line_buffer[pos + 1..].to_string();
                                    let line_clean = apply_backspaces(&raw_line);
                                    let line_trimmed_cr = line_clean.trim_end_matches('\r');
                                    let line_final = clean_telnet_pager_markers(line_trimmed_cr);
                                    let t = line_final.trim();
                                    if !has_seen_line_output && !echo_tracker.is_done() {
                                        match echo_tracker.feed(&line_final) {
                                            EchoFeedResult::ConsumedSingle
                                            | EchoFeedResult::ConsumedWrapped
                                            | EchoFeedResult::Buffered => {
                                                continue;
                                            }
                                            EchoFeedResult::NotEcho { flushed } => {
                                                for pending in flushed {
                                                    let pt = pending.trim();
                                                    if !pt.is_empty() && !is_telnet_prompt(pt) {
                                                        has_seen_line_output = true;
                                                        on_chunk(&pending);
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    if !t.is_empty() && !is_telnet_prompt(t) {
                                        has_seen_line_output = true;
                                        on_chunk(&line_final);
                                    }
                                }
                            }
                            break;
                        }
                    }
                }
                Ok(0) => {
                    // Remote closed TCP connection during command execution (FIN/EOF)
                    drop(sess_guard);
                    close_telnet_session(session_id);
                    return Err("Telnet connection closed by remote switch (session timed out or disconnected)".to_string());
                }
                Ok(_) => {
                    std::thread::sleep(Duration::from_millis(15));
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::TimedOut || e.kind() == std::io::ErrorKind::WouldBlock => {
                    if !line_buffer.trim().is_empty() {
                        let clean = apply_backspaces(&line_buffer);
                        let trimmed_cr = clean.trim_end_matches('\r');
                        let line_final = clean_telnet_pager_markers(trimmed_cr);
                        let ft = line_final.trim();
                        if !ft.is_empty() && !is_telnet_prompt(ft) && ft != "---- More ----" && ft != "--More--" {
                            on_chunk(&line_final);
                            line_buffer.clear();
                        }
                    }
                    let section = &full_output[line_start_len..];
                    let trimmed = section.trim_end();
                    if let Some(last_line) = trimmed.lines().last() {
                        let last_clean = apply_backspaces(last_line);
                        let last_no_pager = clean_telnet_pager_markers(last_clean.trim_end_matches('\r'));
                        let l = last_no_pager.trim();
                        if is_telnet_prompt(l) && (!trimmed_line.is_empty() || !section.trim().is_empty()) {
                            sess_guard.last_prompt = l.to_string();
                            break;
                        }
                    }
                }
                Err(e) => {
                    drop(sess_guard);
                    close_telnet_session(session_id);
                    return Err(format!("Telnet connection error: {}", e));
                }
            }
        }

        if last_activity.elapsed() > max_idle {
            break;
        }

        // Small pacing delay between batch commands so switch processor is ready
        if cmd_idx + 1 < effective_lines.len() {
            std::thread::sleep(Duration::from_millis(60));
        }
    }

    // Flush any remaining characters in line_buffer
    if !line_buffer.is_empty() {
        let remaining_clean = apply_backspaces(&line_buffer);
        let line_trimmed_cr = remaining_clean.trim_end_matches('\r');
        let mut line_final = clean_telnet_pager_markers(line_trimmed_cr);
        if line_final.ends_with("^C") {
            line_final = line_final.trim_end_matches("^C").trim_end().to_string();
        }
        let t = line_final.trim();
        if !t.is_empty() && !is_telnet_prompt(t) && t != trimmed_cmd && t != "---- More ----" && t != "--More--" && t != "^C" && !t.starts_with("^C") {
            on_chunk(&line_final);
        }
    }

    // Clean final stdout
    let final_stdout = clean_switch_final_output(&full_output, trimmed_cmd);

    let is_error_output = final_stdout.contains("% Ambiguous command")
        || final_stdout.contains("% Unrecognized command")
        || final_stdout.contains("% Incomplete command")
        || final_stdout.contains("% Invalid input")
        || final_stdout.contains("% Wrong parameter");

    let exit_code = if is_error_output { 1 } else { 0 };
    let duration_ms = start.elapsed().as_millis() as u64;

    // Guard prompt from pager residual
    if sess_guard.last_prompt.contains("More") || sess_guard.last_prompt.contains("----") {
        sess_guard.last_prompt = format!("{}>", sess.host.as_deref().unwrap_or("telnet"));
    }

    Ok(CommandOutputResult {
        stdout: final_stdout,
        stderr: String::new(),
        exit_code,
        duration_ms,
        cwd: None,
        hostname: Some(sess_guard.last_prompt.clone()),
    })
}

pub fn cancel_telnet_command(session_id: &str) -> Result<(), String> {
    let sess_arc = {
        let mut guard = PERSISTENT_TELNET_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        map.get(session_id).cloned()
    };

    if let Some(arc) = sess_arc {
        let mut sess = arc.lock().unwrap_or_else(|e| e.into_inner());
        // Send Ctrl+C (0x03) followed by CRLF to abort command in switch
        let _ = sess.stream.write_all(&[0x03, 0x0D, 0x0A]);
    }
    Ok(())
}

/// Cancels any in-progress command line or pager on the switch CLI
/// and drains until the switch re-prints a clean prompt line.
pub fn cancel_and_clean_switch_line(stream: &mut TcpStream) {
    drain_and_reset_switch_prompt(stream);
}

/// Resets switch CLI line by exiting pager if active, sending backspaces to clear the input buffer,
/// then sending \r\n on the empty line to reset the switch prompt cleanly.
pub fn drain_and_reset_switch_prompt(stream: &mut TcpStream) {
    // 1. Drain any residual bytes already in the TCP socket buffer
    let _ = stream.set_nonblocking(true);
    let mut drain_buf = [0u8; 4096];
    while let Ok(n) = stream.read(&mut drain_buf) {
        if n == 0 { break; }
    }
    let _ = stream.set_nonblocking(false);

    // 2. Send 'q' to abort any pagination pause (---- More ----)
    let _ = stream.write_all(b"q").and_then(|_| stream.flush());
    std::thread::sleep(Duration::from_millis(30));

    // 3. Clear line using 80 backspaces (\x08) - cleanly erases typed buffer without triggering Enter
    let backspaces = vec![0x08u8; 80];
    let _ = stream.write_all(&backspaces).and_then(|_| stream.flush());
    std::thread::sleep(Duration::from_millis(35));

    // 4. Send \r\n on the empty line to prompt switch for a clean line and flush residual buffers
    let _ = stream.write_all(b"\r\n").and_then(|_| stream.flush());

    // 5. Drain until fresh switch prompt arrives
    let _ = stream.set_read_timeout(Some(Duration::from_millis(30)));
    let mut buf = [0u8; 1024];
    let mut received = Vec::new();
    let start = Instant::now();
    while start.elapsed() < Duration::from_millis(400) {
        match stream.read(&mut buf) {
            Ok(n) if n > 0 => {
                received.extend_from_slice(&buf[..n]);
                let s = String::from_utf8_lossy(&received);
                if is_telnet_prompt(s.trim()) || s.contains('>') || s.contains(']') {
                    break;
                }
            }
            Ok(_) => break,
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {
                continue;
            }
            Err(_) => break,
        }
    }
    let _ = stream.set_nonblocking(true);
    while let Ok(n) = stream.read(&mut drain_buf) {
        if n == 0 { break; }
    }
    let _ = stream.set_nonblocking(false);
}
