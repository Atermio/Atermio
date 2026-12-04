use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct RemoteSessionConfig {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub session_type: String, // "local", "ssh", "telnet", "serial", "rdp", "vnc", "spice"
    pub host: Option<String>,
    pub port: Option<u16>,
    pub user: Option<String>,
    pub password: Option<String>,
    pub key_path: Option<String>,
    pub jump_host: Option<String>,
    pub serial_port: Option<String>,
    pub baud_rate: Option<u32>,
    pub data_bits: Option<u8>,
    pub stop_bits: Option<u8>,
    pub parity: Option<String>,
    #[serde(default)]
    pub flow_control: Option<String>,
    #[serde(default)]
    pub ssh_algorithms: Option<String>,
    #[serde(default)]
    pub device_type: Option<String>,
    #[serde(default)]
    pub x11_forwarding: Option<bool>,
    #[serde(default)]
    pub x11_display: Option<String>,
    #[serde(default)]
    pub remote_command: Option<String>,
    #[serde(default)]
    pub proxy_command: Option<String>,
    #[serde(default)]
    pub managed_key_id: Option<String>,
    #[serde(default)]
    pub totp_entry_id: Option<String>,
}

/// Helper to determine if a session targets a network switch/router appliance rather than standard Linux server.
pub fn is_network_device_session(sess: &RemoteSessionConfig) -> bool {
    if let Some(ref dt) = sess.device_type {
        let dt_lower = dt.to_lowercase();
        if dt_lower.contains("switch") || dt_lower.contains("router") || dt_lower.contains("network") {
            return true;
        }
        if dt_lower.contains("server") || dt_lower.contains("linux") {
            return false;
        }
    }
    let name_lower = sess.name.to_lowercase();
    if name_lower.contains("switch") || name_lower.contains("交换机") || name_lower.contains("router") || name_lower.contains("路由器") {
        return true;
    }
    false
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CommandOutputResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub duration_ms: u64,
    pub cwd: Option<String>,
    pub hostname: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SerialPortDetail {
    pub port_name: String,
    pub port_type: String,
    pub description: String,
    pub vid: Option<u16>,
    pub pid: Option<u16>,
}

/// Dynamically enumerates available physical and virtual serial ports with USB hardware metadata
pub fn get_available_serial_ports_detailed() -> Result<Vec<SerialPortDetail>, String> {
    match serialport::available_ports() {
        Ok(ports) => {
            let mut details: Vec<SerialPortDetail> = ports
                .into_iter()
                .map(|p| {
                    let (port_type, description, vid, pid) = match p.port_type {
                        serialport::SerialPortType::UsbPort(info) => {
                            let mut parts = Vec::new();
                            if let Some(prod) = info.product.filter(|s| !s.trim().is_empty()) {
                                parts.push(prod.trim().to_string());
                            }
                            if let Some(mfg) = info.manufacturer.filter(|s| !s.trim().is_empty()) {
                                if !parts.iter().any(|existing| existing.contains(&mfg)) {
                                    parts.push(mfg.trim().to_string());
                                }
                            }
                            let desc = if parts.is_empty() {
                                format!("USB UART ({:04X}:{:04X})", info.vid, info.pid)
                            } else {
                                parts.join(" · ")
                            };
                            ("usb".to_string(), desc, Some(info.vid), Some(info.pid))
                        }
                        serialport::SerialPortType::BluetoothPort => {
                            ("bluetooth".to_string(), "Bluetooth SPP".to_string(), None, None)
                        }
                        serialport::SerialPortType::PciPort => {
                            ("pci".to_string(), "Hardware RS-232/PCI".to_string(), None, None)
                        }
                        serialport::SerialPortType::Unknown => {
                            ("serial".to_string(), "Standard Serial Port".to_string(), None, None)
                        }
                    };
                    SerialPortDetail {
                        port_name: p.port_name,
                        port_type,
                        description,
                        vid,
                        pid,
                    }
                })
                .collect();
            details.sort_by(|a, b| a.port_name.cmp(&b.port_name));
            Ok(details)
        }
        Err(e) => Err(format!("Failed to enumerate serial ports: {}", e)),
    }
}

/// Dynamically enumerates available physical and virtual serial ports
pub fn get_available_serial_ports() -> Result<Vec<String>, String> {
    get_available_serial_ports_detailed().map(|list| list.into_iter().map(|p| p.port_name).collect())
}

/// Executes serial command and collects response output
pub fn run_serial_command(
    port_name: &str,
    baud_rate: u32,
    data_bits: u8,
    stop_bits: u8,
    parity: &str,
    flow_control: &str,
    command: &str,
    timeout_ms: u64,
) -> Result<CommandOutputResult, String> {
    let start = Instant::now();

    let d_bits = match data_bits {
        5 => serialport::DataBits::Five,
        6 => serialport::DataBits::Six,
        7 => serialport::DataBits::Seven,
        _ => serialport::DataBits::Eight,
    };

    let s_bits = match stop_bits {
        2 => serialport::StopBits::Two,
        _ => serialport::StopBits::One,
    };

    let p_bits = match parity.to_lowercase().as_str() {
        "even" => serialport::Parity::Even,
        "odd" => serialport::Parity::Odd,
        _ => serialport::Parity::None,
    };

    let f_ctrl = match flow_control.to_lowercase().as_str() {
        "software" | "xonxoff" | "xon/xoff" => serialport::FlowControl::Software,
        "hardware" | "rtscts" | "rts/cts" => serialport::FlowControl::Hardware,
        _ => serialport::FlowControl::None,
    };

    let mut port = serialport::new(port_name, baud_rate)
        .data_bits(d_bits)
        .stop_bits(s_bits)
        .parity(p_bits)
        .flow_control(f_ctrl)
        .timeout(Duration::from_millis(500))
        .open()
        .map_err(|e| format!("Failed to open serial port [{}] (baud rate: {}): {}", port_name, baud_rate, e))?;

    // Send command with normalized CRLF newline
    let normalized_cmd = command.replace("\r\n", "\n").replace('\r', "\n").replace('\n', "\r\n");
    let payload = format!("{}\r\n", normalized_cmd);
    port.write_all(payload.as_bytes())
        .map_err(|e| format!("Failed to write to serial port: {}", e))?;
    let _ = port.flush();

    // Loop reading serial output
    let mut output_bytes = Vec::new();
    let mut buf = [0u8; 1024];
    let max_wait = Duration::from_millis(timeout_ms.max(1000));
    let read_start = Instant::now();
    let mut last_data_time = Instant::now();

    while read_start.elapsed() < max_wait {
        match port.read(&mut buf) {
            Ok(n) if n > 0 => {
                output_bytes.extend_from_slice(&buf[..n]);
                last_data_time = Instant::now();
            }
            Ok(_) => {
                std::thread::sleep(Duration::from_millis(30));
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::TimedOut => {
                // Break if data arrived and no new bytes for 400ms
                if !output_bytes.is_empty() && last_data_time.elapsed() > Duration::from_millis(400) {
                    break;
                }
            }
            Err(e) => {
                if !output_bytes.is_empty() {
                    break;
                }
                return Err(format!("Serial port read error: {}", e));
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

static PERSISTENT_TELNET_SESSIONS: Mutex<Option<HashMap<String, Arc<Mutex<PersistentTelnetSession>>>>> = Mutex::new(None);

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

pub fn get_ssh_algorithm_args(mode: Option<&str>) -> Vec<String> {
    let mode_str = mode.unwrap_or("legacy");
    match mode_str {
        "standard" => Vec::new(),
        "all" => vec![
            "-o".into(),
            "HostKeyAlgorithms=+ssh-rsa,ssh-dss".into(),
            "-o".into(),
            "PubkeyAcceptedKeyTypes=+ssh-rsa,ssh-dss".into(),
            "-o".into(),
            "PubkeyAcceptedAlgorithms=+ssh-rsa,ssh-dss".into(),
            "-o".into(),
            "KexAlgorithms=+diffie-hellman-group1-sha1,diffie-hellman-group14-sha1,diffie-hellman-group-exchange-sha1,diffie-hellman-group-exchange-sha256".into(),
            "-o".into(),
            "Ciphers=+3des-cbc,aes128-cbc,aes192-cbc,aes256-cbc,aes128-ctr,aes192-ctr,aes256-ctr".into(),
            "-o".into(),
            "MACs=+hmac-sha1,hmac-sha1-96,hmac-md5,hmac-md5-96,hmac-sha2-256,hmac-sha2-512".into(),
        ],
        _ => vec![
            // "legacy" (default compatible)
            "-o".into(),
            "HostKeyAlgorithms=+ssh-rsa".into(),
            "-o".into(),
            "PubkeyAcceptedKeyTypes=+ssh-rsa".into(),
            "-o".into(),
            "PubkeyAcceptedAlgorithms=+ssh-rsa".into(),
            "-o".into(),
            "KexAlgorithms=+diffie-hellman-group1-sha1,diffie-hellman-group14-sha1,diffie-hellman-group-exchange-sha1,diffie-hellman-group-exchange-sha256".into(),
            "-o".into(),
            "Ciphers=+aes128-cbc,3des-cbc,aes192-cbc,aes256-cbc,aes128-ctr,aes192-ctr,aes256-ctr".into(),
            "-o".into(),
            "MACs=+hmac-sha1,hmac-sha1-96,hmac-md5,hmac-md5-96,hmac-sha2-256,hmac-sha2-512".into(),
        ],
    }
}

/// Creates an askpass script and temporary password file in an isolated directory.
/// When `otp_code` is provided, the askpass script inspects OpenSSH's prompt argument
/// and returns the OTP code for 2FA/MFA/Verification/OTP challenges while returning
/// the regular password for standard password prompts.
static ASKPASS_DIR_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

pub fn create_ssh_askpass_dir_with_otp(
    pass: &str,
    otp_code: Option<&str>,
    tag: &str,
) -> Option<(std::path::PathBuf, std::path::PathBuf)> {
    let temp_dir = std::env::temp_dir();
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let seq = ASKPASS_DIR_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let auth_dir = temp_dir.join(format!("aiterminal_auth_{}_{}_{}_{}", tag, std::process::id(), ts, seq));
    if std::fs::create_dir_all(&auth_dir).is_err() {
        return None;
    }
    let pwd_file = auth_dir.join("pwd.txt");
    if std::fs::write(&pwd_file, pass.as_bytes()).is_err() {
        let _ = std::fs::remove_dir_all(&auth_dir);
        return None;
    }
    let has_otp = otp_code.map(|c| !c.trim().is_empty()).unwrap_or(false);
    if let Some(code) = otp_code.filter(|c| !c.trim().is_empty()) {
        let otp_file = auth_dir.join("otp.txt");
        if std::fs::write(&otp_file, code.trim().as_bytes()).is_err() {
            let _ = std::fs::remove_dir_all(&auth_dir);
            return None;
        }
    }

    #[cfg(target_os = "windows")]
    let (script_name, script_content) = if has_otp {
        (
            "askpass.cmd",
            concat!(
                "@echo off\r\n",
                "set \"PROMPT=%*\"\r\n",
                "echo %PROMPT% | findstr /I \"verification otp mfa authenticator token passcode\" >nul\r\n",
                "if not errorlevel 1 (\r\n",
                "  type \"%~dp0otp.txt\"\r\n",
                ") else (\r\n",
                "  type \"%~dp0pwd.txt\"\r\n",
                ")\r\n"
            ),
        )
    } else {
        ("askpass.cmd", "@type \"%~dp0pwd.txt\"\r\n")
    };

    #[cfg(not(target_os = "windows"))]
    let (script_name, script_content) = if has_otp {
        (
            "askpass.sh",
            concat!(
                "#!/bin/sh\n",
                "PROMPT=$(printf '%s' \"$*\" | tr '[:upper:]' '[:lower:]')\n",
                "case \"$PROMPT\" in\n",
                "  *verification*|*otp*|*mfa*|*authenticator*|*token*|*passcode*) cat \"$(dirname \"$0\")/otp.txt\" ;;\n",
                "  *) cat \"$(dirname \"$0\")/pwd.txt\" ;;\n",
                "esac\n"
            ),
        )
    } else {
        ("askpass.sh", "#!/bin/sh\ncat \"$(dirname \"$0\")/pwd.txt\"\n")
    };

    let script_path = auth_dir.join(script_name);
    if std::fs::write(&script_path, script_content).is_err() {
        let _ = std::fs::remove_dir_all(&auth_dir);
        return None;
    }

    #[cfg(not(target_os = "windows"))]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o755));
    }

    Some((script_path, auth_dir))
}

/// Creates an askpass script and temporary password file in an isolated directory
pub fn create_ssh_askpass_dir(pass: &str, tag: &str) -> Option<(std::path::PathBuf, std::path::PathBuf)> {
    create_ssh_askpass_dir_with_otp(pass, None, tag)
}

pub fn is_interactive_prompt_text(s: &str) -> bool {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_lowercase();
    // 1. Explicit [Y/N] or (y/n) confirmation queries (save, public-key local create rsa, overwrite, etc.)
    if lower.contains("[y/n]") || lower.contains("(y/n)") || lower.contains("[yes/no]") || lower.contains("(yes/no)") {
        if trimmed.ends_with(':') || trimmed.ends_with('：') || trimmed.ends_with(']') || trimmed.ends_with(')') {
            return true;
        }
    }
    if (lower.contains("are you sure")
        || lower.contains("confirm to replace")
        || lower.contains("continue?[y/n]")
        || lower.contains("continue? [y/n]")
        || lower.contains("overwrite?[y/n]")
        || lower.contains("overwrite? [y/n]"))
        && (trimmed.ends_with(':') || trimmed.ends_with('：') || trimmed.ends_with(']') || trimmed.ends_with(')'))
    {
        return true;
    }
    // 2. Interactive prompts ending with ':' or '?' with explicit query keywords (login:, Password:, Please input the file name...:, [flash:/startup.cfg]:, modulus[default = 1024]:)
    let last_line = trimmed.lines().last().unwrap_or(trimmed).trim();
    let last_lower = last_line.to_lowercase();
    if last_line.ends_with(':') || last_line.ends_with('：') {
        if !last_line.starts_with('%') && (
            last_lower.contains("login")
            || last_lower.contains("username")
            || last_lower.contains("user name")
            || last_lower.contains("password")
            || last_lower.contains("passcode")
            || last_lower.contains("verification code")
            || last_lower.contains("authenticator")
            || last_lower.contains("mfa")
            || last_lower.contains("otp")
            || last_lower.contains("动态口令")
            || last_lower.contains("验证码")
            || last_lower.contains("please input")
            || last_lower.contains("press the enter key")
            || last_lower.contains("enter key")
            || last_lower.contains("file name")
            || last_lower.contains(".cfg")
            || last_lower.contains("modulus")
            || last_lower.contains("default =")
            || last_lower.contains("default:")
            || last_lower.contains("confirm")
            || last_lower.contains("sure")
            || last_lower.contains("[y/n]")
            || last_lower.contains("(y/n)")
        ) {
            return true;
        }
    }
    if last_line.ends_with(']') && (lower.contains("[y/n]") || lower.contains("(y/n)")) {
        return true;
    }
    false
}

pub fn is_telnet_prompt(s: &str) -> bool {
    let trimmed = s.trim_end();
    if trimmed.is_empty() || trimmed.ends_with(':') {
        return false;
    }
    if let Some(last_line) = trimmed.lines().last() {
        let l = last_line.trim();
        // Pager strings (---- More ----) are pagination pauses, never final switch prompts
        if l.contains("---- More") || l.contains("--More--") {
            return false;
        }
        // Exclude special CLI help indicators and syntax error messages
        if l == "<cr>" || l.starts_with('(') || l.starts_with('%') || l.starts_with('^') {
            return false;
        }
        // Configuration lines starting with '#' are comments or block dividers, NEVER device prompts
        if l.starts_with('#') {
            return false;
        }
        // Shell commands, redirects, or scripts are NEVER device prompts.
        // Note: match explicit shell redirect forms (` 2>`, `2>&`, `2>/`, ` 1>`, `1>&`, `1>/`)
        // instead of bare `"1>"` / `"2>"`, which would falsely reject switch prompts ending in `1` or `2`
        // (e.g. `<SW1>`, `<SZNS_10D#1-10.0.0.1>`, `<CORE-10.0.0.2>`, `Switch2>`).
        if l.contains(" 2>")
            || l.contains(" 1>")
            || l.contains("2>&")
            || l.contains("1>&")
            || l.contains("2>/")
            || l.contains("1>/")
            || l.contains("&>")
            || l.contains(">&")
            || l.contains("/dev/null")
            || l.contains("expand_aliases")
            || l.contains("shopt")
            || l.contains("export ")
            || l.contains("printf ")
            || l.contains("HISTFILE")
        {
            return false;
        }

        // 1. H3C Comware / Huawei VRP prompt: <hostname> or [hostname] or [hostname-view]
        // Examples: <BL3F-JG10-10.0.0.27>, <SZNS_10D#1-10.0.0.1>, [BL3F-JG10-10.0.0.27-Vlan-interface300]
        // IMPORTANT: If a line starts with '<' (or non-Linux '['), it MUST be closed with '>' (or ']')
        // so switch sysnames containing '#' (e.g. `<SZNS_10D#1>`) are never truncated mid-prompt!
        if l.starts_with('<') {
            if !l.ends_with('>') {
                return false;
            }
            let inner = l[1..l.len() - 1].trim();
            return !inner.is_empty()
                && !inner.contains(' ')
                && !inner.contains(';')
                && inner.chars().any(|c| c.is_alphanumeric());
        }
        if l.starts_with('[') && !l.contains('@') && !l.contains('~') {
            if !l.ends_with(']') {
                return false;
            }
            let inner = l[1..l.len() - 1].trim();
            return !inner.is_empty()
                && !inner.contains(' ')
                && !inner.contains(';')
                && inner.chars().any(|c| c.is_alphanumeric());
        }

        // 2. Cisco IOS / Arista EOS / Linux shell prompt: Hostname# or Hostname> or user@host:~$
        // Must end with '#', '>', or '$' and have an alphanumeric hostname before it (no spaces before prompt char)
        if l.ends_with('#') || l.ends_with('>') || l.ends_with('$') {
            // Linux prompt: [root@ks ~]# or user@host:~$
            if l.starts_with('[') && (l.contains('@') || l.contains('~')) {
                return true;
            }
            if l.contains('@') && l.contains(':') && !l.contains(';') {
                return true;
            }
            // Device prompt: single word or Name(config)#, no spaces
            if !l.contains(' ') && !l.contains(';') && !l.contains('|') && !l.contains('\'') && !l.contains('"') {
                let prefix = &l[..l.len() - 1].trim();
                if !prefix.is_empty() && prefix.chars().any(|c| c.is_alphanumeric()) {
                    if let Some(last_char) = prefix.chars().last() {
                        if last_char.is_alphanumeric() || last_char == ')' || last_char == ']' {
                            return true;
                        }
                    }
                }
            }
        }
    }
    false
}

/// Strips ANSI VT100 escape sequences, emulates line-cell overwrites for bare Carriage Return (\r),
/// cursor backspaces (\x08 / \x7f / CSI D), and line clear (CSI K).
pub fn apply_backspaces(s: &str) -> String {
    let mut out: Vec<u8> = Vec::new();
    let mut current_line: Vec<u8> = Vec::new();
    let mut col: usize = 0;

    let src = s.as_bytes();
    let len = src.len();
    let mut i = 0;

    while i < len {
        let b = src[i];

        if b == 0x1B {
            // Escape sequence
            if i + 1 < len {
                let next = src[i + 1];
                if next == b'[' {
                    // CSI sequence: ESC [ ... [0x40-0x7E]
                    let start_params = i + 2;
                    let mut p = start_params;
                    while p < len && (src[p] >= 0x20 && src[p] <= 0x3F) {
                        p += 1;
                    }
                    if p < len && src[p] >= 0x40 && src[p] <= 0x7E {
                        let final_byte = src[p];
                        let params_str = std::str::from_utf8(&src[start_params..p]).unwrap_or("");
                        let count = params_str.parse::<usize>().unwrap_or(1).max(1);

                        match final_byte {
                            b'D' => {
                                // Cursor Back (left)
                                col = col.saturating_sub(count);
                            }
                            b'C' => {
                                // Cursor Forward (right)
                                col += count;
                            }
                            b'K' => {
                                // Erase in line
                                if params_str == "2" {
                                    current_line.clear();
                                    col = 0;
                                } else if params_str == "1" {
                                    for idx in 0..col.min(current_line.len()) {
                                        current_line[idx] = b' ';
                                    }
                                } else {
                                    current_line.truncate(col);
                                }
                            }
                            b'J' => {
                                // Erase in display (CSI J): 0 or empty = from cursor to end of screen/line
                                if params_str == "2" {
                                    current_line.clear();
                                    col = 0;
                                } else {
                                    current_line.truncate(col);
                                }
                            }
                            b'H' | b'f' => {
                                // Cursor Position: 1-indexed line;col
                                if let Some((_, col_str)) = params_str.split_once(';') {
                                    let c = col_str.parse::<usize>().unwrap_or(1).max(1);
                                    col = c - 1;
                                } else {
                                    col = 0;
                                }
                            }
                            b'G' => {
                                // Cursor Horizontal Absolute
                                col = count.saturating_sub(1);
                            }
                            _ => {}
                        }
                        i = p + 1;
                        continue;
                    } else {
                        i += 2;
                        continue;
                    }
                } else if next == b']' {
                    // OSC sequence: ESC ] ... (BEL \x07 or ST \x1b\)
                    i += 2;
                    while i < len {
                        if src[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if src[i] == 0x1B && i + 1 < len && src[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                    continue;
                } else if next == b'(' || next == b')' || next == b'*' || next == b'+' {
                    // Character set designation: ESC ( B
                    i += if i + 2 < len { 3 } else { len - i };
                    continue;
                } else {
                    // 2-byte escape sequence: ESC <char>
                    i += 2;
                    continue;
                }
            } else {
                i += 1;
                continue;
            }
        } else if b == 0x08 || b == 0x7F {
            // Backspace / DEL: move cursor left 1 column
            col = col.saturating_sub(1);
            i += 1;
        } else if b == 0x07 || b == 0x00 {
            // Ignore BEL / NUL control characters (e.g. Comware backspace beep)
            i += 1;
        } else if b == b'\r' {
            if i + 1 < len && src[i + 1] == b'\n' {
                // CRLF: standard line ending
                if col < current_line.len() && current_line[col..].iter().all(|&c| c == b' ') {
                    current_line.truncate(col);
                }
                out.extend_from_slice(&current_line);
                out.push(b'\r');
                out.push(b'\n');
                current_line.clear();
                col = 0;
                i += 2;
            } else {
                // Bare Carriage Return: move cursor to column 0 for cell overwriting
                col = 0;
                i += 1;
            }
        } else if b == b'\n' {
            // Bare Newline: flush line
            if col < current_line.len() && current_line[col..].iter().all(|&c| c == b' ') {
                current_line.truncate(col);
            }
            out.extend_from_slice(&current_line);
            out.push(b'\n');
            current_line.clear();
            col = 0;
            i += 1;
        } else {
            // Regular printable character (or utf-8 continuation byte)
            if col < current_line.len() {
                current_line[col] = b;
            } else {
                while current_line.len() < col {
                    current_line.push(b' ');
                }
                current_line.push(b);
            }
            col += 1;
            i += 1;
        }
    }

    if col < current_line.len() && current_line[col..].iter().all(|&c| c == b' ') {
        current_line.truncate(col);
    }
    out.extend_from_slice(&current_line);

    String::from_utf8_lossy(&out).to_string()
}

/// Cleans embedded network device pager markers (e.g. "---- More ----", "--More--")
/// and strips any terminal erasure spaces left by switch paging prompts while preserving line indentation.
pub fn clean_telnet_pager_markers(line: &str) -> String {
    let trimmed = line.trim();
    // Do not alter error caret indicator lines: every leading space is column-significant for alignment!
    if trimmed == "^" {
        return line.to_string();
    }
    // If the line is purely a standalone pager marker, keep it for pager UI pause detection
    if trimmed == "---- More ----" || trimmed == "--More--" {
        return line.to_string();
    }
    if trimmed == "---- More" || trimmed == "----" {
        return String::new();
    }
    if trimmed.starts_with("---- More") && trimmed.ends_with("----") {
        return line.to_string();
    }
    if trimmed == "---- More" || trimmed == "----" {
        return String::new();
    }

    let mut result = line.to_string();

    // 1. Clean embedded Comware style "---- More ... ----" markers
    while let Some(start_idx) = result.find("---- More") {
        let search_start = start_idx + 9;
        if search_start <= result.len() {
            if let Some(end_rel) = result[search_start..].find("----") {
                let marker_end = search_start + end_rel + 4;
                let after = result[marker_end..].to_string();
                if after.trim().is_empty() {
                    result.truncate(start_idx);
                    break;
                } else {
                    let before = result[..start_idx].to_string();
                    let leading_spaces = after.chars().take_while(|c| *c == ' ').count();
                    let spaces_to_strip = if leading_spaces >= 15 { 15 } else { leading_spaces };
                    let cleaned_after = &after[spaces_to_strip..];
                    result = format!("{}{}", before, cleaned_after);
                }
            } else {
                break;
            }
        } else {
            break;
        }
    }

    // 2. Clean embedded Cisco style "--More--" markers
    while let Some(start_idx) = result.find("--More--") {
        let marker_end = start_idx + 8;
        let after = result[marker_end..].to_string();
        if after.trim().is_empty() {
            result.truncate(start_idx);
            break;
        } else {
            let before = result[..start_idx].to_string();
            let leading_spaces = after.chars().take_while(|c| *c == ' ').count();
            let spaces_to_strip = if leading_spaces >= 8 { 8 } else { leading_spaces };
            let cleaned_after = &after[spaces_to_strip..];
            result = format!("{}{}", before, cleaned_after);
        }
    }

    // 3. Strip switch pager erasure spaces (>= 15 leading spaces) left on lines
    let lead_spaces = result.chars().take_while(|c| *c == ' ').count();
    if lead_spaces >= 8 && result.trim().is_empty() {
        return String::new();
    }
    if lead_spaces >= 15 {
        let remainder = &result[15..];
        if remainder.starts_with(' ') {
            let inner_trimmed = remainder.trim_start();
            let first_word = inner_trimmed.split_whitespace().next().unwrap_or("").to_lowercase();
            const TOP_KEYWORDS: &[&str] = &[
                "#", "vlan", "interface", "undo", "sysname", "stp", "return", "quit",
                "display", "version", "telnet", "irf", "lldp", "password-recovery",
                "user-interface", "ip", "radius", "domain", "local-user", "acl"
            ];
            if TOP_KEYWORDS.contains(&first_word.as_str()) {
                result = remainder[1..].to_string();
            } else {
                result = remainder.to_string();
            }
        } else {
            result = remainder.to_string();
        }
    }

    result
}

/// Cleans switch terminal output: removes prompt echoes, trailing switch prompts,
/// standalone/embedded pager markers (---- More ----), and SIGINT (^C) indicators.
pub fn clean_switch_final_output(raw_output: &str, trimmed_cmd: &str) -> String {
    let normalized = apply_backspaces(raw_output)
        .replace("\r\r\n", "\n")
        .replace("\r\n", "\n")
        .replace("\r\0", "")
        .replace('\r', "\n");
    let mut s = normalized.trim_start_matches('\n');
    if !trimmed_cmd.is_empty() && s.starts_with(trimmed_cmd) {
        s = s[trimmed_cmd.len()..].trim_start_matches('\n');
    }

    let mut clean_s = s.to_string();
    let mut detected_prompt = String::new();
    loop {
        let trimmed = clean_s.trim_end();
        if let Some(last_line) = trimmed.lines().last() {
            let l = last_line.trim();
            if is_telnet_prompt(l) {
                if detected_prompt.is_empty() {
                    detected_prompt = l.to_string();
                }
                if let Some(idx) = clean_s.rfind(last_line) {
                    clean_s = clean_s[..idx].to_string();
                    continue;
                }
            }
        }
        break;
    }

    let mut clean_lines: Vec<String> = Vec::new();
    for line in clean_s.lines() {
        let line_clean = line.trim_end_matches('\r');
        let mut line_final = clean_telnet_pager_markers(line_clean);
        if line_final.ends_with("^C") {
            line_final = line_final.trim_end_matches("^C").trim_end().to_string();
        }
        let t = line_final.trim();
        if t == "<cr>"
            || t == "^C"
            || t.starts_with("^C")
            || t == "---- More ----"
            || t == "--More--"
            || t == "---- More"
            || t == "----"
            || t.contains("---- More")
            || (t.starts_with("---- More") && t.ends_with("----"))
            || is_telnet_prompt(t)
        {
            continue;
        }
        clean_lines.push(line_final);
    }

    // Strip echoed command from start of stdout if present
    let first_cmd = trimmed_cmd.lines().next().unwrap_or("").trim();
    if let Some(first) = clean_lines.first() {
        let ft = first.trim();
        let is_echo = if ft == trimmed_cmd || (!first_cmd.is_empty() && ft == first_cmd) {
            true
        } else if ft.ends_with(trimmed_cmd) || (!first_cmd.is_empty() && ft.ends_with(first_cmd)) {
            let cmd_to_strip = if ft.ends_with(trimmed_cmd) { trimmed_cmd } else { first_cmd };
            let prefix = ft[..ft.len() - cmd_to_strip.len()].trim();
            prefix.is_empty()
                || prefix.starts_with('<')
                || prefix.starts_with('[')
                || prefix.ends_with('#')
                || prefix.ends_with('>')
                || prefix.ends_with('$')
                || is_telnet_prompt(prefix)
        } else {
            false
        };
        if is_echo {
            clean_lines.remove(0);
        }
    }

    // Strip leading blank lines
    while let Some(first) = clean_lines.first() {
        if first.trim().is_empty() {
            clean_lines.remove(0);
        } else {
            break;
        }
    }

    // Strip trailing blank lines
    while let Some(last) = clean_lines.last() {
        if last.trim().is_empty() {
            clean_lines.pop();
        } else {
            break;
        }
    }

    clean_lines.join("\n")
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

static TELNET_INPUT_SENDERS: Mutex<Option<HashMap<String, std::sync::mpsc::Sender<String>>>> = Mutex::new(None);
static SSH_SWITCH_INPUT_SENDERS: Mutex<Option<HashMap<String, std::sync::mpsc::Sender<String>>>> = Mutex::new(None);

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
        match probe_switch_help(session_id, trimmed_cmd) {
            Ok(help_text) => {
                for line in help_text.lines() {
                    on_chunk(line);
                }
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
                    let raw_chunk = String::from_utf8_lossy(&clean);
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
                        let is_echo = (cmd_idx == 0 || effective_lines.len() == 1)
                            && (t == trimmed_line || (t.ends_with(trimmed_line) && (t.starts_with('<') || t.starts_with('['))));
                        if !t.is_empty()
                            && !is_telnet_prompt(t)
                            && !is_echo
                            && t != "^C"
                            && !t.starts_with("^C")
                        {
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
                            on_chunk(&line_final);
                            line_buffer.clear();
                        }
                    }

                    // Check if prompt has returned for this command line
                    let section = &full_output[line_start_len..];
                    let trimmed = section.trim_end();
                    if let Some(last_line) = trimmed.lines().last() {
                        let l = last_line.trim();
                        if is_telnet_prompt(l) && (!trimmed_line.is_empty() || !section.trim().is_empty()) {
                            sess_guard.last_prompt = l.to_string();
                            // Brief wait to ensure no trailing bytes for this command
                            std::thread::sleep(Duration::from_millis(35));
                            while let Ok(extra_n) = sess_guard.stream.read(&mut buf) {
                                if extra_n == 0 { break; }
                                let extra_clean = process_telnet_iac(&mut sess_guard.stream, &buf[..extra_n]);
                                let extra_raw = String::from_utf8_lossy(&extra_clean);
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
                                    let is_echo_extra = (cmd_idx == 0 || effective_lines.len() == 1)
                                        && (t == trimmed_line || (t.ends_with(trimmed_line) && (t.starts_with('<') || t.starts_with('['))));
                                    if !t.is_empty() && !is_telnet_prompt(t) && !is_echo_extra {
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
                        let l = last_line.trim();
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

pub fn spawn_ssh_child(
    host: &str,
    port: u16,
    user: Option<&str>,
    password: Option<&str>,
    key_path: Option<&str>,
    jump_host: Option<&str>,
    command: &str,
    ssh_algorithms: Option<&str>,
) -> Result<(std::process::Child, Option<std::path::PathBuf>), String> {
    let username = user.unwrap_or("root");
    let target = format!("{}@{}", username, host);

    #[cfg(target_os = "windows")]
    let null_host = "NUL";
    #[cfg(not(target_os = "windows"))]
    let null_host = "/dev/null";
    let known_hosts_arg = format!("UserKnownHostsFile={}", null_host);

    let mut cmd = std::process::Command::new(crate::resolve_ssh_binary());
    cmd.args(&[
        "-p",
        &port.to_string(),
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        &known_hosts_arg,
        "-o",
        "LogLevel=ERROR",
        "-o",
        "ConnectTimeout=6",
        "-o",
        "NumberOfPasswordPrompts=1",
        "-o",
        "BatchMode=no",
        "-T", // Disable pseudo-terminal allocation to prevent hang
        "-n", // Redirect stdin from /dev/null to prevent hanging
    ]);

    let algo_args = get_ssh_algorithm_args(ssh_algorithms);
    for arg in algo_args {
        cmd.arg(arg);
    }

    // Bastion proxy jump host support (ProxyJump)
    if let Some(jump) = jump_host {
        let trimmed_jump = jump.trim();
        if !trimmed_jump.is_empty() {
            cmd.args(&["-J", trimmed_jump]);
        }
    }

    if let Some(key) = key_path {
        if !key.is_empty() {
            cmd.args(&["-i", key]);
        }
    }

    // Configure askpass script for automated credential injection
    let mut temp_askpass_file: Option<std::path::PathBuf> = None;
    if let Some(pass) = password.filter(|p| !p.is_empty()) {
        if let Some((script_path, auth_dir)) = create_ssh_askpass_dir(pass, "mon") {
            cmd.env("SSH_ASKPASS", &script_path);
            cmd.env("SSH_ASKPASS_REQUIRE", "force");
            cmd.env("DISPLAY", "1");
            temp_askpass_file = Some(auth_dir);
        }
    }

    // Enable shell alias expansion and environment configuration loading
    // Define functions alongside aliases to prevent ll: command not found issues
    let wrapped_command = if command.starts_with("bash -c") || command.starts_with("sh -c") || command.starts_with("export TERM=") {
        command.to_string()
    } else {
        format!(
            "shopt -s expand_aliases 2>/dev/null; [ -f /etc/profile ] && . /etc/profile 2>/dev/null; [ -f /etc/bashrc ] && . /etc/bashrc 2>/dev/null; [ -f ~/.bash_profile ] && . ~/.bash_profile 2>/dev/null; [ -f ~/.bashrc ] && . ~/.bashrc 2>/dev/null; export TERM=xterm-256color COLORTERM=truecolor CLICOLOR=1 CLICOLOR_FORCE=1 FORCE_COLOR=1 CARGO_TERM_COLOR=always PY_COLORS=1; [ -z \"$LS_COLORS\" ] && command -v dircolors >/dev/null 2>&1 && eval \"$(dircolors -b 2>/dev/null)\"; unalias ll la 2>/dev/null; ll() {{ ls -l --color=always \"$@\"; }}; la() {{ ls -A --color=always \"$@\"; }};\n{}",
            command
        )
    };

    cmd.arg(&target);
    cmd.arg(&wrapped_command);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.stdin(std::process::Stdio::null());
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());

    let child = cmd.spawn().map_err(|e| {
        if let Some(ref p) = temp_askpass_file {
            let _ = std::fs::remove_file(p);
        }
        format!("Failed to launch SSH client (target: {}): {}", target, e)
    })?;

    Ok((child, temp_askpass_file))
}

/// Executes remote SSH command via OpenSSH client with non-blocking timeout
pub fn run_ssh_command(
    host: &str,
    port: u16,
    user: Option<&str>,
    password: Option<&str>,
    key_path: Option<&str>,
    jump_host: Option<&str>,
    command: &str,
    timeout_ms: u64,
) -> Result<CommandOutputResult, String> {
    let start = Instant::now();
    let (child, temp_askpass_file) = spawn_ssh_child(host, port, user, password, key_path, jump_host, command, None)?;
    let child_pid = child.id();

    let timeout = Duration::from_millis(timeout_ms.max(1500));
    let (tx, rx) = std::sync::mpsc::channel();

    // Use dedicated worker thread for wait_with_output to prevent pipe buffer deadlock
    std::thread::spawn(move || {
        let res = child.wait_with_output();
        let _ = tx.send(res);
    });

    let output_res = match rx.recv_timeout(timeout) {
        Ok(res) => res.map_err(|e| format!("Failed to read SSH output: {}", e)),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                let _ = std::process::Command::new("taskkill")
                    .args(&["/F", "/T", "/PID", &child_pid.to_string()])
                    .creation_flags(0x08000000)
                    .output();
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = std::process::Command::new("kill")
                    .args(&["-9", &child_pid.to_string()])
                    .output();
            }
            Err(format!("SSH execution timed out (exceeded {}s without response)", timeout.as_secs()))
        }
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
            Err("SSH process terminated abnormally".to_string())
        }
    };

    if let Some(ref p) = temp_askpass_file {
        if p.is_dir() {
            let _ = std::fs::remove_dir_all(p);
        } else {
            let _ = std::fs::remove_file(p);
        }
    }

    let output = output_res?;
    let duration_ms = start.elapsed().as_millis() as u64;

    let raw_stderr = decode_local_output(&output.stderr);
    let filtered_lines: Vec<&str> = raw_stderr
        .lines()
        .filter(|line| {
            let t = line.trim();
            !t.starts_with("Warning: Permanently added")
                && !t.contains("to the list of known hosts")
        })
        .collect();
    let clean_stderr = filtered_lines.join("\n");

    Ok(CommandOutputResult {
        stdout: decode_local_output(&output.stdout),
        stderr: clean_stderr,
        exit_code: output.status.code().unwrap_or(0),
        duration_ms,
        cwd: None,
        hostname: None,
    })
}

/// Persistent SSH interactive command channel for low latency (<30ms) execution
struct PersistentSshShell {
    child: std::process::Child,
    child_pid: u32,
    stdin: std::process::ChildStdin,
    line_rx: std::sync::mpsc::Receiver<String>,
    askpass_file: Option<std::path::PathBuf>,
    hostname: Option<String>,
    os_name: Option<String>,
    os_kernel: Option<String>,
    welcome_banner: Option<String>,
    alive: bool,
    is_switch: bool,
    x11_forwarding: bool,
    x11_display: Option<String>,
    last_prompt: String,
    last_cwd: Option<String>,
    last_cols: Option<u16>,
}

fn resolve_effective_x11_display(x11_forwarding: bool, x11_display: Option<&str>) -> Option<String> {
    if !x11_forwarding {
        return None;
    }
    Some(
        x11_display
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .or_else(crate::x11::get_active_x11_display_env)
            .unwrap_or_else(|| "127.0.0.1:0.0".to_string()),
    )
}

/// Returns whether a switch command is a view-exit / session-exit command (`quit`, `exit`, `logout`, etc.).
pub fn is_switch_exit_command(cmd: &str) -> bool {
    let lower = cmd.trim().to_ascii_lowercase();
    matches!(lower.as_str(), "quit" | "qui" | "q" | "exit" | "exi" | "ex" | "logout" | "bye")
}

static SSH_SWITCH_SESSION_IDS: Mutex<Option<std::collections::HashSet<String>>> = Mutex::new(None);
static RECONNECTING_SSH_SESSIONS: Mutex<Option<std::collections::HashSet<String>>> = Mutex::new(None);

fn mark_ssh_switch_session(session_id: &str, is_switch: bool) {
    let mut guard = SSH_SWITCH_SESSION_IDS.lock().unwrap_or_else(|e| e.into_inner());
    let set = guard.get_or_insert_with(std::collections::HashSet::new);
    if is_switch {
        set.insert(session_id.to_string());
    } else {
        set.remove(session_id);
    }
}

fn mark_ssh_reconnecting(session_id: &str, active: bool) {
    let mut guard = RECONNECTING_SSH_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    let set = guard.get_or_insert_with(std::collections::HashSet::new);
    if active {
        set.insert(session_id.to_string());
    } else {
        set.remove(session_id);
    }
}

fn is_ssh_reconnecting(session_id: &str) -> bool {
    let guard = RECONNECTING_SSH_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    guard.as_ref().map(|s| s.contains(session_id)).unwrap_or(false)
}

/// Returns whether the persistent SSH session is connected to a network switch CLI (non-blocking)
pub fn is_ssh_session_switch(session_id: &str) -> bool {
    {
        let guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(arc) = guard.as_ref().and_then(|map| map.get(session_id)) {
            if let Ok(shell) = arc.try_lock() {
                return shell.is_switch;
            }
        }
    }
    let guard = SSH_SWITCH_SESSION_IDS.lock().unwrap_or_else(|e| e.into_inner());
    guard.as_ref().map(|s| s.contains(session_id)).unwrap_or(false)
}

static PERSISTENT_SSH_SHELLS: Mutex<Option<HashMap<String, Arc<Mutex<PersistentSshShell>>>>> = Mutex::new(None);

fn kill_pid_tree(pid: u32) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill")
            .args(&["/F", "/T", "/PID", &pid.to_string()])
            .creation_flags(0x08000000)
            .output();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = std::process::Command::new("kill")
            .args(&["-9", &pid.to_string()])
            .output();
    }
}

fn spawn_ssh_child_process(
    host: &str,
    port: u16,
    user: Option<&str>,
    password: Option<&str>,
    key_path: Option<&str>,
    jump_host: Option<&str>,
    ssh_algorithms: Option<&str>,
    x11_forwarding: bool,
    x11_display: Option<&str>,
    use_pty: bool,
    remote_cmd: Option<&str>,
) -> Result<(std::process::Child, Option<std::path::PathBuf>), String> {
    let username = user.unwrap_or("root");
    let target = format!("{}@{}", username, host);

    #[cfg(target_os = "windows")]
    let null_host = "NUL";
    #[cfg(not(target_os = "windows"))]
    let null_host = "/dev/null";
    let known_hosts_arg = format!("UserKnownHostsFile={}", null_host);

    let mut cmd = std::process::Command::new(crate::resolve_ssh_binary());
    cmd.args(&[
        "-p",
        &port.to_string(),
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        &known_hosts_arg,
        "-o",
        "LogLevel=ERROR",
        "-o",
        "ConnectTimeout=5",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "GSSAPIAuthentication=no",
        "-o",
        "AddressFamily=inet",
        "-o",
        "TCPKeepAlive=yes",
        "-o",
        "IPQoS=lowdelay",
        "-o",
        "CheckHostIP=no",
        "-o",
        "CanonicalizeHostname=no",
        "-o",
        "NumberOfPasswordPrompts=1",
        "-o",
        "BatchMode=no",
    ]);

    if use_pty {
        cmd.arg("-tt");
    } else {
        cmd.arg("-T");
    }

    let algo_args = get_ssh_algorithm_args(ssh_algorithms);
    for arg in algo_args {
        cmd.arg(arg);
    }

    if key_path.is_none() || key_path.map(|k| k.is_empty()).unwrap_or(true) {
        if password.is_some() {
            cmd.args(&[
                "-o",
                "PubkeyAuthentication=no",
                "-o",
                "PreferredAuthentications=password,keyboard-interactive",
            ]);
        }
    }

    if let Some(jump) = jump_host {
        let trimmed_jump = jump.trim();
        if !trimmed_jump.is_empty() {
            cmd.args(&["-J", trimmed_jump]);
        }
    }

    if let Some(key) = key_path {
        if !key.is_empty() {
            cmd.args(&["-i", key]);
        }
    }

    if x11_forwarding {
        cmd.args(&[
            "-Y",
            "-C",
            "-o",
            "ForwardX11=yes",
            "-o",
            "ForwardX11Trusted=yes",
            "-o",
            "Compression=yes",
        ]);
    }

    let resolved_x11_display = if x11_forwarding {
        Some(
            x11_display
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .or_else(crate::x11::get_active_x11_display_env)
                .unwrap_or_else(|| "127.0.0.1:0.0".to_string()),
        )
    } else {
        None
    };

    let mut temp_askpass_file: Option<std::path::PathBuf> = None;
    if let Some(pass) = password.filter(|p| !p.is_empty()) {
        if let Some((script_path, auth_dir)) = create_ssh_askpass_dir(pass, "shell") {
            cmd.env("SSH_ASKPASS", &script_path);
            cmd.env("SSH_ASKPASS_REQUIRE", "force");
            if resolved_x11_display.is_none() {
                cmd.env("DISPLAY", "1");
            }
            temp_askpass_file = Some(auth_dir);
        }
    }
    if let Some(ref disp) = resolved_x11_display {
        cmd.env("DISPLAY", disp);
    }

    cmd.arg(&target);
    if let Some(rcmd) = remote_cmd {
        cmd.arg(rcmd);
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("CLICOLOR", "1");
    cmd.env("CLICOLOR_FORCE", "1");
    cmd.env("FORCE_COLOR", "1");
    cmd.env("CARGO_TERM_COLOR", "always");
    cmd.env("PY_COLORS", "1");
    cmd.stdin(std::process::Stdio::piped());
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());

    let child = cmd.spawn().map_err(|e| {
        if let Some(ref p) = temp_askpass_file {
            if p.is_dir() {
                let _ = std::fs::remove_dir_all(p);
            } else {
                let _ = std::fs::remove_file(p);
            }
        }
        format!("Failed to start persistent SSH channel (target: {}): {}", target, e)
    })?;

    Ok((child, temp_askpass_file))
}

/// Creates and handshakes a persistent SSH interactive shell pipe (supports Linux bash and Network Switch CLI)
fn spawn_persistent_ssh_shell(
    host: &str,
    port: u16,
    user: Option<&str>,
    password: Option<&str>,
    key_path: Option<&str>,
    jump_host: Option<&str>,
    initial_cwd: Option<&str>,
    ssh_algorithms: Option<&str>,
    x11_forwarding: bool,
    x11_display: Option<&str>,
    is_switch_hint: bool,
) -> Result<PersistentSshShell, String> {
    if !is_switch_hint {
        // =========================================================================
        // Phase 1: Standard Linux / Unix Server connection (uses -T and bootstrap exec bash)
        // =========================================================================
        let bootstrap_cmd = "export TERM=xterm-256color COLORTERM=truecolor CLICOLOR=1 CLICOLOR_FORCE=1 FORCE_COLOR=1 CARGO_TERM_COLOR=always PY_COLORS=1 ANSIBLE_FORCE_COLOR=1; export PYTHONUNBUFFERED=1; (exec bash --norc --noprofile -s 2>&1 || exec sh -s 2>&1)";
        let (mut child, temp_askpass_file) = spawn_ssh_child_process(
            host,
            port,
            user,
            password,
            key_path,
            jump_host,
            ssh_algorithms,
            x11_forwarding,
            x11_display,
            false, // use -T: disables PTY echo completely for Linux AST execution
            Some(bootstrap_cmd),
        )?;

        let child_pid = child.id();
        let mut stdin = child.stdin.take().ok_or("Failed to open SSH stdin pipe")?;
        let stdout = child.stdout.take().ok_or("Failed to open SSH stdout pipe")?;
        let (line_tx, line_rx) = std::sync::mpsc::channel::<String>();
        let line_tx_out = line_tx.clone();

        let (raw_tx, raw_rx) = std::sync::mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || {
            use std::io::Read;
            let mut reader = stdout;
            let mut chunk = [0u8; 4096];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if raw_tx.send(chunk[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
        });

        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let mut pending_cr = false;
            let mut just_flushed_prompt = false;
            loop {
                match raw_rx.recv_timeout(Duration::from_millis(120)) {
                    Ok(bytes) => {
                        for b in bytes {
                            if just_flushed_prompt {
                                just_flushed_prompt = false;
                                if b == b' ' {
                                    continue;
                                }
                            }
                            if b == b'\n' {
                                if pending_cr && buf.is_empty() {
                                    pending_cr = false;
                                    // Commit preceding CR line as a finalized CRLF line
                                    if line_tx_out.send("\n".to_string()).is_err() {
                                        return;
                                    }
                                } else {
                                    pending_cr = false;
                                    if !buf.is_empty() {
                                        let l = String::from_utf8_lossy(&buf).to_string();
                                        buf.clear();
                                        if line_tx_out.send(l).is_err() {
                                            return;
                                        }
                                    }
                                }
                            } else if b == b'\r' {
                                if !buf.is_empty() {
                                    let l = String::from_utf8_lossy(&buf).to_string();
                                    buf.clear();
                                    pending_cr = true;
                                    // Prefix standalone carriage-return updates with "\r" so UI overwrites in-place
                                    if line_tx_out.send(format!("\r{}", l)).is_err() {
                                        return;
                                    }
                                } else {
                                    pending_cr = true;
                                }
                            } else {
                                if pending_cr {
                                    pending_cr = false;
                                }
                                buf.push(b);
                                // Instant 0ms flush for well-known interactive prompts without trailing '\n'
                                let ends_cjk_punct =
                                    buf.ends_with("：".as_bytes()) || buf.ends_with("？".as_bytes());
                                if (b == b':' || b == b'?' || b == b' ' || ends_cjk_punct) && buf.len() >= 5 {
                                    let lower = String::from_utf8_lossy(&buf).to_ascii_lowercase();
                                    let trimmed_l = lower.trim_end();
                                    let is_prompt = trimmed_l.ends_with("[y/n]:")
                                        || trimmed_l.ends_with("[y/n]?")
                                        || trimmed_l.ends_with("[y/d/n]:")
                                        || trimmed_l.ends_with("(y/n):")
                                        || trimmed_l.ends_with("(y/n)?")
                                        || trimmed_l.ends_with("[yes/no]:")
                                        || trimmed_l.ends_with("(yes/no)?")
                                        || trimmed_l.ends_with("(yes/no/[fingerprint])?")
                                        || trimmed_l.ends_with("password:")
                                        || trimmed_l.ends_with("password：")
                                        || trimmed_l.ends_with("passphrase:")
                                        || trimmed_l.ends_with("passphrase：")
                                        || trimmed_l.ends_with("passcode:")
                                        || trimmed_l.ends_with("verify:")
                                        || trimmed_l.ends_with("username:")
                                        || trimmed_l.ends_with("login:")
                                        || trimmed_l.ends_with("密码:")
                                        || trimmed_l.ends_with("密码：")
                                        || trimmed_l.ends_with("口令:")
                                        || trimmed_l.ends_with("口令：")
                                        || trimmed_l.ends_with("continue?")
                                        || trimmed_l.ends_with("overwrite?")
                                        || trimmed_l.ends_with("proceed?")
                                        || trimmed_l.ends_with("again:")
                                        || trimmed_l.ends_with("again：")
                                        || ((trimmed_l.ends_with(':') || trimmed_l.ends_with('：'))
                                            && trimmed_l.len() <= 120
                                            && (trimmed_l.contains("password")
                                                || trimmed_l.contains("passphrase")
                                                || trimmed_l.contains("api key")
                                                || trimmed_l.contains("secret")
                                                || trimmed_l.contains("token")
                                                || trimmed_l.contains("密码")
                                                || trimmed_l.contains("密钥")
                                                || trimmed_l.contains("enter file")
                                                || trimmed_l.contains("save the key")
                                                || trimmed_l.contains("type 'yes'")
                                                || trimmed_l.ends_with("[]:")))
                                        || (trimmed_l.ends_with('?')
                                            && (trimmed_l.starts_with("rm:")
                                                || trimmed_l.starts_with("cp:")
                                                || trimmed_l.starts_with("mv:")))
                                        || (b == b' '
                                            && (lower.ends_with("[y/n] ")
                                                || lower.ends_with("[y/d/n] ")
                                                || lower.ends_with("(y/n) ")
                                                || lower.ends_with("[yes/no] ")));
                                    if is_prompt {
                                        let l = String::from_utf8_lossy(&buf).to_string();
                                        buf.clear();
                                        just_flushed_prompt = b != b' ';
                                        if line_tx_out.send(format!("\x1e{}", l)).is_err() {
                                            return;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        // Universal idle-prompt flush: if remote process paused >= 120ms on an unterminated
                        // short line ending in prompt punctuation (e.g. `请输入端口号：` or `Enter token> `),
                        // flush it immediately with the \x1e live-prompt sentinel so arbitrary unlisted scripts work inline!
                        if !buf.is_empty() && buf.len() <= 240 {
                            let s = String::from_utf8_lossy(&buf).to_string();
                            let trimmed = s.trim_end();
                            let looks_like_prompt = !trimmed.is_empty()
                                && !trimmed.contains("__AITERMINAL_")
                                && (trimmed.ends_with(':')
                                    || trimmed.ends_with('：')
                                    || trimmed.ends_with('?')
                                    || trimmed.ends_with('？')
                                    || trimmed.ends_with('>')
                                    || trimmed.ends_with(']')
                                    || trimmed.ends_with(')'));
                            if looks_like_prompt {
                                let last_was_space = s.ends_with(' ');
                                buf.clear();
                                just_flushed_prompt = !last_was_space;
                                if line_tx_out.send(format!("\x1e{}", s)).is_err() {
                                    return;
                                }
                            }
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
            if !buf.is_empty() {
                let _ = line_tx_out.send(String::from_utf8_lossy(&buf).to_string());
            }
        });

        if let Some(err_pipe) = child.stderr.take() {
            let line_tx_err = line_tx.clone();
            std::thread::spawn(move || {
                let reader = std::io::BufReader::new(err_pipe);
                for line_res in reader.lines() {
                    match line_res {
                        Ok(err_line) => {
                            let t = err_line.trim();
                            if !t.is_empty()
                                && !t.starts_with("Warning: Permanently added")
                                && !t.contains("to the list of known hosts")
                            {
                                if line_tx_err.send(format!("__AITERMINAL_SSH_ERR__\t{}", t)).is_err() {
                                    break;
                                }
                            }
                        }
                        Err(_) => break,
                    }
                }
            });
        }

        // Send Linux environment initialization and ready handshake probe
        let cd_init = match initial_cwd {
            Some(dir) if !dir.trim().is_empty() && dir.trim() != "~" => {
                let escaped = dir.trim().replace('\'', "'\\''");
                format!("cd '{}' 2>/dev/null;\n", escaped)
            }
            _ => String::new(),
        };
        let bg_job_helpers = concat!(
            "__aiterm_bg_seq=0\n",
            "__aiterm_bg_jobs=\"\"\n",
            "__aiterm_reap_jobs() {\n",
            "  [ -z \"$__aiterm_bg_jobs\" ] && return 0\n",
            "  __aiterm_keep=\"\"\n",
            "  __aiterm_noglob=0; case \"$-\" in *f*) __aiterm_noglob=1 ;; esac; set -f\n",
            "  __aiterm_old_ifs=\"$IFS\"\n",
            "  IFS='\n'\n",
            "  for __aiterm_entry in $__aiterm_bg_jobs; do\n",
            "    [ -z \"$__aiterm_entry\" ] && continue\n",
            "    __aiterm_jid=\"${__aiterm_entry%%|*}\"; __aiterm_rest=\"${__aiterm_entry#*|}\"\n",
            "    __aiterm_jpid=\"${__aiterm_rest%%|*}\"; __aiterm_rest=\"${__aiterm_rest#*|}\"\n",
            "    __aiterm_jrcf=\"${__aiterm_rest%%|*}\"; __aiterm_rest=\"${__aiterm_rest#*|}\"\n",
            "    __aiterm_jerrf=\"${__aiterm_rest%%|*}\"; __aiterm_jcmd=\"${__aiterm_rest#*|}\"\n",
            "    if [ -f \"$__aiterm_jrcf\" ]; then\n",
            "      __aiterm_jrc=\"$(cat \"$__aiterm_jrcf\" 2>/dev/null)\"\n",
            "      [ -z \"$__aiterm_jrc\" ] && __aiterm_jrc=0\n",
            "      if [ \"$__aiterm_jrc\" = \"0\" ]; then\n",
            "        printf \"[%s]+  Done                    %s\\n\" \"$__aiterm_jid\" \"$__aiterm_jcmd\"\n",
            "      else\n",
            "        printf \"[%s]+  Exit %-18s %s\\n\" \"$__aiterm_jid\" \"$__aiterm_jrc\" \"$__aiterm_jcmd\"\n",
            "        if [ -s \"$__aiterm_jerrf\" ]; then head -n 5 \"$__aiterm_jerrf\" 2>/dev/null; fi\n",
            "      fi\n",
            "      rm -f \"$__aiterm_jrcf\" \"$__aiterm_jerrf\" 2>/dev/null\n",
            "    elif ! kill -0 \"$__aiterm_jpid\" 2>/dev/null; then\n",
            "      printf \"[%s]+  Done                    %s\\n\" \"$__aiterm_jid\" \"$__aiterm_jcmd\"\n",
            "      rm -f \"$__aiterm_jrcf\" \"$__aiterm_jerrf\" 2>/dev/null\n",
            "    else\n",
            "      if [ -z \"$__aiterm_keep\" ]; then __aiterm_keep=\"$__aiterm_entry\"; else __aiterm_keep=\"${__aiterm_keep}\n${__aiterm_entry}\"; fi\n",
            "    fi\n",
            "  done\n",
            "  IFS=\"$__aiterm_old_ifs\"\n",
            "  [ \"$__aiterm_noglob\" = \"0\" ] && set +f\n",
            "  __aiterm_bg_jobs=\"$__aiterm_keep\"\n",
            "  [ -z \"$__aiterm_bg_jobs\" ] && __aiterm_bg_seq=0\n",
            "}\n",
            "__aiterm_list_jobs() {\n",
            "  __aiterm_reap_jobs\n",
            "  [ -z \"$__aiterm_bg_jobs\" ] && return 0\n",
            "  __aiterm_noglob=0; case \"$-\" in *f*) __aiterm_noglob=1 ;; esac; set -f\n",
            "  __aiterm_old_ifs=\"$IFS\"\n",
            "  IFS='\n'\n",
            "  for __aiterm_entry in $__aiterm_bg_jobs; do\n",
            "    [ -z \"$__aiterm_entry\" ] && continue\n",
            "    __aiterm_jid=\"${__aiterm_entry%%|*}\"; __aiterm_rest=\"${__aiterm_entry#*|}\"\n",
            "    __aiterm_jpid=\"${__aiterm_rest%%|*}\"; __aiterm_rest=\"${__aiterm_rest#*|}\"\n",
            "    __aiterm_jrcf=\"${__aiterm_rest%%|*}\"; __aiterm_rest=\"${__aiterm_rest#*|}\"\n",
            "    __aiterm_jerrf=\"${__aiterm_rest%%|*}\"; __aiterm_jcmd=\"${__aiterm_rest#*|}\"\n",
            "    if [ \"$1\" = \"-l\" ]; then\n",
            "      printf \"[%s]+ %s Running                 %s &\\n\" \"$__aiterm_jid\" \"$__aiterm_jpid\" \"$__aiterm_jcmd\"\n",
            "    else\n",
            "      printf \"[%s]+  Running                 %s &\\n\" \"$__aiterm_jid\" \"$__aiterm_jcmd\"\n",
            "    fi\n",
            "  done\n",
            "  IFS=\"$__aiterm_old_ifs\"\n",
            "  [ \"$__aiterm_noglob\" = \"0\" ] && set +f\n",
            "}\n",
        );
        let init_script = format!(
            "exec 2>&1\nshopt -s expand_aliases 2>/dev/null\n[ -f /etc/profile ] && . /etc/profile >/dev/null 2>&1\n[ -f /etc/bashrc ] && . /etc/bashrc >/dev/null 2>&1\n[ -f ~/.bash_profile ] && . ~/.bash_profile >/dev/null 2>&1\n[ -f ~/.bashrc ] && . ~/.bashrc >/dev/null 2>&1\nexport TERM=xterm-256color COLORTERM=truecolor CLICOLOR=1 CLICOLOR_FORCE=1 FORCE_COLOR=1 CARGO_TERM_COLOR=always PY_COLORS=1 ANSIBLE_FORCE_COLOR=1\n[ -z \"$LS_COLORS\" ] && command -v dircolors >/dev/null 2>&1 && eval \"$(dircolors -b 2>/dev/null)\"\nexport HISTFILE=\"${{HISTFILE:-$HOME/.bash_history}}\"\nhistory -r 2>/dev/null\nunalias ll la 2>/dev/null\nll() {{ ls -l --color=always \"$@\"; }}\nla() {{ ls -A --color=always \"$@\"; }}\n{}{}([ -s /run/motd.dynamic ] && cat /run/motd.dynamic 2>/dev/null || ([ -s /var/run/motd.dynamic ] && cat /var/run/motd.dynamic 2>/dev/null) || ([ -s /etc/motd ] && cat /etc/motd 2>/dev/null)); if [ -d /etc/motd.d ]; then for f in /etc/motd.d/*; do [ -f \"$f\" ] && [ -s \"$f\" ] && cat \"$f\" 2>/dev/null; done; fi;\nprintf \"__AITERMINAL_SHELL_READY__\\t%s\\t%s\\t%s\\n\" \"$(hostname -s 2>/dev/null || hostname 2>/dev/null || uname -n 2>/dev/null)\" \"$(. /etc/os-release 2>/dev/null && echo \"$PRETTY_NAME\" || uname -s 2>/dev/null)\" \"$(uname -srm 2>/dev/null)\"\n",
            bg_job_helpers, cd_init
        );
        let _ = stdin.write_all(init_script.as_bytes()).and_then(|_| stdin.flush());

        let wait_start = Instant::now();
        let mut ssh_errors: Vec<String> = Vec::new();
        let mut banner_lines: Vec<String> = Vec::new();
        let mut ready = false;
        let mut init_hostname: Option<String> = None;
        let mut init_os_name: Option<String> = None;
        let mut init_os_kernel: Option<String> = None;

        while wait_start.elapsed() < Duration::from_millis(8000) {
            match line_rx.recv_timeout(Duration::from_millis(25)) {
                Ok(line) => {
                    let trimmed = line.trim();
                    if trimmed == "__AITERMINAL_SHELL_READY__" || trimmed.starts_with("__AITERMINAL_SHELL_READY__\t") {
                        if let Some(rest) = trimmed.strip_prefix("__AITERMINAL_SHELL_READY__\t") {
                            let parts: Vec<&str> = rest.split('\t').collect();
                            if let Some(hn) = parts.first().map(|s| s.trim()).filter(|s| !s.is_empty()) {
                                init_hostname = Some(hn.to_string());
                            }
                            if let Some(os) = parts.get(1).map(|s| s.trim()).filter(|s| !s.is_empty()) {
                                init_os_name = Some(os.to_string());
                            }
                            if let Some(kern) = parts.get(2).map(|s| s.trim()).filter(|s| !s.is_empty()) {
                                init_os_kernel = Some(kern.to_string());
                            }
                        }
                        ready = true;
                        break;
                    } else if let Some(err_msg) = line.strip_prefix("__AITERMINAL_SSH_ERR__\t") {
                        let is_auth_failure = err_msg.to_lowercase().contains("permission denied")
                            || err_msg.to_lowercase().contains("authentication failed");
                        ssh_errors.push(err_msg.to_string());
                        if is_auth_failure {
                            break;
                        }
                    } else {
                        let t = line.trim();
                        if !t.is_empty() {
                            banner_lines.push(line);
                        }
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    if let Ok(Some(_status)) = child.try_wait() {
                        // Process exited immediately (e.g. switch rejected exec command)
                        break;
                    }
                    continue;
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }

        if ready {
            let welcome_banner = if banner_lines.is_empty() {
                None
            } else {
                Some(banner_lines.join("\n").trim().to_string())
            };

            return Ok(PersistentSshShell {
                child,
                child_pid,
                stdin,
                line_rx,
                askpass_file: temp_askpass_file,
                hostname: init_hostname,
                os_name: init_os_name,
                os_kernel: init_os_kernel,
                welcome_banner,
                alive: true,
                is_switch: false,
                x11_forwarding,
                x11_display: resolve_effective_x11_display(x11_forwarding, x11_display),
                last_prompt: String::new(),
                last_cwd: Some(
                    initial_cwd
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("~")
                        .to_string(),
                ),
                last_cols: None,
            });
        }

        // Clean up Phase 1 resources
        let _ = child.kill();
        std::thread::spawn(move || {
            kill_pid_tree(child_pid);
        });
        if let Some(ref p) = temp_askpass_file {
            if p.is_dir() {
                let _ = std::fs::remove_dir_all(p);
            } else {
                let _ = std::fs::remove_file(p);
            }
        }

        // If authentication failed on Phase 1, return error immediately
        if ssh_errors.iter().any(|e| {
            let el = e.to_lowercase();
            el.contains("permission denied") || el.contains("authentication failed")
        }) {
            return Err(format!("SSH connection failed: {}", ssh_errors.join("; ")));
        }
    }

    // =========================================================================
    // Phase 2: Network Switch / Router Appliance mode (uses -tt, NO bootstrap exec, NO bash init)
    // =========================================================================
    let (mut switch_child, switch_askpass) = spawn_ssh_child_process(
        host,
        port,
        user,
        password,
        key_path,
        jump_host,
        ssh_algorithms,
        x11_forwarding,
        x11_display,
        true, // use_pty = true (-tt)
        None, // interactive shell, no exec command
    )?;

    let switch_pid = switch_child.id();
    let mut switch_stdin = switch_child.stdin.take().ok_or("Failed to open SSH switch stdin pipe")?;
    let switch_stdout = switch_child.stdout.take().ok_or("Failed to open SSH switch stdout pipe")?;
    let (sw_tx, sw_rx) = std::sync::mpsc::channel::<String>();
    let sw_tx_out = sw_tx.clone();

    std::thread::spawn(move || {
        use std::io::Read;
        let mut reader = std::io::BufReader::new(switch_stdout);
        let mut buf = Vec::new();
        let mut byte = [0u8; 1];
        let mut just_flushed_prompt = false;
        while let Ok(1) = reader.read(&mut byte) {
            let b = byte[0];
            if just_flushed_prompt {
                just_flushed_prompt = false;
                if b == b' ' {
                    continue;
                }
            }
            if b == b'\n' || b == b'\r' {
                if !buf.is_empty() {
                    let l = String::from_utf8_lossy(&buf).to_string();
                    buf.clear();
                    // H3C/Huawei/Cisco switches erase `---- More ----` with `\r                \r`
                    // (or backspace-space-backspace runs). Never emit pure-erasure CR chunks as blank lines.
                    if b == b'\r' && apply_backspaces(&l).trim().is_empty() {
                        continue;
                    }
                    if sw_tx_out.send(l).is_err() {
                        break;
                    }
                }
            } else {
                buf.push(b);
                let curr_str = String::from_utf8_lossy(&buf);
                let trimmed = curr_str.trim();
                let is_pager = b == b'-' && (trimmed == "---- More ----" || trimmed == "--More--" || (trimmed.starts_with("---- More") && trimmed.ends_with("----")));
                let is_prompt = (b == b'>' || b == b']' || b == b'#') && is_telnet_prompt(trimmed);
                let is_delimiter = b == b':' || b == b')' || b == b']' || b == b'?';
                let is_interactive = is_delimiter && is_interactive_prompt_text(trimmed);

                if is_pager || is_prompt || is_interactive {
                    let l = curr_str.to_string();
                    buf.clear();
                    just_flushed_prompt = is_interactive;
                    if sw_tx_out.send(l).is_err() {
                        break;
                    }
                }
            }
        }
        if !buf.is_empty() {
            let _ = sw_tx_out.send(String::from_utf8_lossy(&buf).to_string());
        }
    });

    if let Some(err_pipe) = switch_child.stderr.take() {
        let sw_tx_err = sw_tx.clone();
        std::thread::spawn(move || {
            let reader = std::io::BufReader::new(err_pipe);
            for line_res in reader.lines() {
                match line_res {
                    Ok(err_line) => {
                        let t = err_line.trim();
                        if !t.is_empty()
                            && !t.starts_with("Warning: Permanently added")
                            && !t.contains("to the list of known hosts")
                        {
                            if sw_tx_err.send(format!("__AITERMINAL_SSH_ERR__\t{}", t)).is_err() {
                                break;
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
        });
    }

    // Send probe newline to trigger switch prompt if device is idle
    let _ = switch_stdin.write_all(b"\r\n").and_then(|_| switch_stdin.flush());

    let sw_wait_start = Instant::now();
    let mut sw_errors: Vec<String> = Vec::new();
    let mut sw_banner_lines: Vec<String> = Vec::new();
    let mut sw_ready = false;
    let mut sw_last_prompt = String::new();

    while sw_wait_start.elapsed() < Duration::from_millis(4500) {
        match sw_rx.recv_timeout(Duration::from_millis(25)) {
            Ok(line) => {
                if let Some(err_msg) = line.strip_prefix("__AITERMINAL_SSH_ERR__\t") {
                    let is_auth_failure = err_msg.to_lowercase().contains("permission denied")
                        || err_msg.to_lowercase().contains("authentication failed");
                    sw_errors.push(err_msg.to_string());
                    if is_auth_failure {
                        break;
                    }
                } else {
                    let clean = apply_backspaces(&line);
                    let t = clean.trim();
                    if !t.is_empty() {
                        if is_telnet_prompt(t) {
                            sw_last_prompt = t.to_string();
                            sw_ready = true;
                            break;
                        }
                        sw_banner_lines.push(clean);
                    }
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    if sw_ready {
        let welcome_banner = if sw_banner_lines.is_empty() {
            None
        } else {
            Some(sw_banner_lines.join("\n").trim().to_string())
        };

        let is_real_switch = is_switch_hint
            || (((sw_last_prompt.starts_with('<') && sw_last_prompt.ends_with('>'))
                || (sw_last_prompt.starts_with('[') && sw_last_prompt.ends_with(']') && !sw_last_prompt.contains('@'))
                || (!sw_last_prompt.contains('@') && (sw_last_prompt.ends_with('#') || sw_last_prompt.ends_with('>'))))
                && !sw_last_prompt.contains("shopt")
                && !sw_last_prompt.contains(" 2>")
                && !sw_last_prompt.contains("2>/")
                && !sw_last_prompt.contains("2>&")
                && !sw_last_prompt.contains("expand_aliases"));

        let (os_name, detected_hostname) = if is_real_switch {
            ("Network Switch CLI".to_string(), sw_last_prompt.clone())
        } else {
            // Extract clean hostname from Linux prompt: e.g. [root@ks ~]# -> ks, or user@ks:~$ -> ks
            let clean_hn = if let Some(at_idx) = sw_last_prompt.find('@') {
                let after_at = &sw_last_prompt[at_idx + 1..];
                let host_part = after_at
                    .split(&[' ', ':', '~', ']', '#', '$', '/'][..])
                    .next()
                    .unwrap_or("")
                    .trim();
                if !host_part.is_empty() {
                    host_part.to_string()
                } else {
                    host.to_string()
                }
            } else {
                host.to_string()
            };
            ("Linux".to_string(), clean_hn)
        };

        // When connected to a Linux/Unix server under PTY mode, disable echo to avoid leaking commands or scripts
        if !is_real_switch {
            let _ = switch_stdin.write_all(b"stty -echo 2>/dev/null\n").and_then(|_| switch_stdin.flush());
            let drain_start = Instant::now();
            while drain_start.elapsed() < Duration::from_millis(300) {
                if sw_rx.recv_timeout(Duration::from_millis(30)).is_err() {
                    break;
                }
            }
        }

        return Ok(PersistentSshShell {
            child: switch_child,
            child_pid: switch_pid,
            stdin: switch_stdin,
            line_rx: sw_rx,
            askpass_file: switch_askpass,
            hostname: Some(detected_hostname),
            os_name: Some(os_name),
            os_kernel: None,
            welcome_banner,
            alive: true,
            is_switch: is_real_switch,
            x11_forwarding,
            x11_display: resolve_effective_x11_display(x11_forwarding, x11_display),
            last_prompt: sw_last_prompt,
            last_cwd: None,
            last_cols: None,
        });
    }

    // Clean up Phase 2 resources on failure
    let _ = switch_child.kill();
    std::thread::spawn(move || {
        kill_pid_tree(switch_pid);
    });
    if let Some(ref p) = switch_askpass {
        if p.is_dir() {
            let _ = std::fs::remove_dir_all(p);
        } else {
            let _ = std::fs::remove_file(p);
        }
    }

    if !sw_errors.is_empty() {
        return Err(format!("SSH connection failed: {}", sw_errors.join("; ")));
    }
    Err("SSH handshake timed out, please verify network and credentials.".to_string())
}

/// Detects foreground package-manager, image-pull, or file-transfer commands whose native animated
/// progress bars require a real TTY (`isatty(1) == 1`). Wrapping them with `script -qefc` inside
/// the existing inline SSH channel keeps them smoothly in-place with zero full-screen jump.
fn is_inline_progress_command(cmd: &str) -> bool {
    let raw = cmd.trim();
    if raw.is_empty() || raw.contains('\n') {
        return false;
    }
    // Never wrap backgrounded, redirected, or piped commands
    if raw.ends_with('&') || raw.contains('|') || raw.contains('>') || raw.contains('<') {
        return false;
    }
    for seg in raw.split("&&").flat_map(|s| s.split(';')) {
        let s = seg.trim();
        if s.is_empty() {
            continue;
        }
        let mut parts = s.split_whitespace();
        let mut prog = match parts.next() {
            Some(p) => p,
            None => continue,
        };
        // Skip sudo / env / time wrappers
        while matches!(prog, "sudo" | "env" | "time" | "nice" | "ionice" | "nohup") || prog.contains('=') {
            prog = match parts.next() {
                Some(p) => p,
                None => break,
            };
        }
        let rest_tokens: Vec<&str> = parts.collect();
        if rest_tokens.iter().any(|&t| matches!(t, "-q" | "--quiet" | "-s" | "--silent" | "-h" | "--help" | "-V" | "--version")) {
            continue;
        }
        let pos: Vec<&str> = rest_tokens.iter().copied().filter(|t| !t.starts_with('-')).collect();
        let sub = pos.first().copied().unwrap_or("").to_ascii_lowercase();
        let sub2 = pos.get(1).copied().unwrap_or("").to_ascii_lowercase();
        let lower = prog.rsplit('/').next().unwrap_or(prog).to_ascii_lowercase();

        let matched = match lower.as_str() {
            "dnf" | "yum" | "apt" | "apt-get" | "zypper" | "apk" | "brew" => matches!(
                sub.as_str(),
                "install"
                    | "reinstall"
                    | "update"
                    | "upgrade"
                    | "dist-upgrade"
                    | "full-upgrade"
                    | "remove"
                    | "erase"
                    | "autoremove"
                    | "makecache"
                    | "download"
                    | "groupinstall"
                    | "add"
                    | "sync"
                    | "fetch"
            ),
            "pacman" => rest_tokens.iter().any(|t| t.starts_with('-') && (t.contains('S') || t.contains('U'))),
            "pip" | "pip3" | "uv" => matches!(sub.as_str(), "install" | "download" | "sync" | "pip"),
            "conda" | "mamba" => matches!(sub.as_str(), "install" | "create" | "update" | "upgrade"),
            "npm" | "pnpm" | "yarn" | "bun" => matches!(sub.as_str(), "i" | "install" | "add" | "up" | "update" | "upgrade" | "ci"),
            "cargo" => matches!(sub.as_str(), "build" | "install" | "update" | "fetch" | "check" | "test" | "run"),
            "docker" | "podman" | "nerdctl" | "crictl" | "ctr" => {
                matches!(sub.as_str(), "pull" | "push" | "build" | "buildx")
                    || (sub == "compose" && matches!(sub2.as_str(), "up" | "pull" | "build"))
                    || (sub == "image" && matches!(sub2.as_str(), "pull" | "push" | "build"))
            }
            "ollama" => matches!(sub.as_str(), "pull" | "push"),
            "wget" | "scp" | "rsync" | "pv" | "aria2c" | "axel" => !rest_tokens.is_empty(),
            "curl" => rest_tokens.iter().any(|&t| matches!(t, "-#" | "--progress-bar" | "-o" | "-O" | "--output")),
            "git" => matches!(sub.as_str(), "clone" | "fetch" | "pull" | "push"),
            "dd" => rest_tokens.iter().any(|t| t.eq_ignore_ascii_case("status=progress")),
            _ => false,
        };
        if matched {
            return true;
        }
    }
    false
}

/// Runtime self-learning cache of unlisted commands discovered to require `/dev/tty` (via `script -qefc`)
static DYNAMIC_INLINE_PTY_COMMANDS: Mutex<Option<std::collections::HashSet<String>>> = Mutex::new(None);

fn extract_base_binary_name(cmd: &str) -> Option<String> {
    let mut parts = cmd.trim().split_whitespace();
    let mut prog = parts.next()?;
    while matches!(prog, "sudo" | "env" | "time" | "nice" | "ionice" | "nohup") || prog.contains('=') {
        prog = parts.next()?;
    }
    let lower = prog.rsplit('/').next().unwrap_or(prog).to_ascii_lowercase();
    if lower.is_empty() {
        None
    } else {
        Some(lower)
    }
}

fn is_dynamically_learned_inline_pty(cmd: &str) -> bool {
    if let Some(bin) = extract_base_binary_name(cmd) {
        if let Ok(guard) = DYNAMIC_INLINE_PTY_COMMANDS.lock() {
            if let Some(ref set) = *guard {
                return set.contains(&bin);
            }
        }
    }
    false
}

fn remember_dynamic_inline_pty(cmd: &str) {
    if let Some(bin) = extract_base_binary_name(cmd) {
        if !is_trivial_no_stdin_command(&bin) {
            if let Ok(mut guard) = DYNAMIC_INLINE_PTY_COMMANDS.lock() {
                guard
                    .get_or_insert_with(std::collections::HashSet::new)
                    .insert(bin);
            }
        }
    }
}

/// Pure query / builtin utilities that never read interactive stdin, so we skip `mkfifo` overhead for them.
fn is_trivial_no_stdin_command(lower_bin: &str) -> bool {
    matches!(
        lower_bin,
        "cd" | "pwd"
            | "echo"
            | "printf"
            | "true"
            | "false"
            | "export"
            | "unset"
            | "alias"
            | "unalias"
            | "history"
            | "type"
            | "which"
            | "whereis"
            | "ls"
            | "ll"
            | "la"
            | "dir"
            | "df"
            | "du"
            | "free"
            | "ps"
            | "uname"
            | "uptime"
            | "whoami"
            | "id"
            | "groups"
            | "w"
            | "who"
            | "last"
            | "hostname"
            | "date"
            | "cal"
            | "env"
            | "printenv"
            | "dmesg"
            | "lsblk"
            | "lscpu"
            | "ip"
            | "ifconfig"
            | "ss"
            | "netstat"
            | "route"
            | "ping"
            | "traceroute"
            | "dig"
            | "nslookup"
            | "mkdir"
            | "rmdir"
            | "touch"
            | "chmod"
            | "chown"
            | "ln"
            | "stat"
            | "file"
            | "wc"
            | "head"
            | "tail"
            | "cat"
            | "grep"
            | "egrep"
            | "fgrep"
            | "find"
            | "locate"
            | "systemctl"
            | "journalctl"
            | "kill"
            | "pkill"
            | "killall"
            | "sleep"
    )
}

/// Inspects a short-lived non-PTY command's output to detect whether an unlisted binary aborted
/// immediately because it tried to read `/dev/tty` or hit EOF on an interactive prompt.
fn should_auto_retry_inline_pty(cmd: &str, lines: &[String], exit_code: i32, elapsed: Duration) -> bool {
    let raw = cmd.trim();
    if raw.is_empty()
        || raw.contains('\n')
        || raw.contains('|')
        || raw.contains('>')
        || raw.contains('<')
        || raw.contains("&&")
        || raw.contains(';')
        || raw.ends_with('&')
    {
        return false;
    }
    if elapsed > Duration::from_millis(2500) || lines.is_empty() || lines.len() > 8 {
        return false;
    }
    if let Some(bin) = extract_base_binary_name(raw) {
        if is_trivial_no_stdin_command(&bin) {
            return false;
        }
    }
    let joined = lines.join("\n");
    let lower = joined.to_ascii_lowercase();
    let explicit_tty_err = lower.contains("cannot open /dev/tty")
        || lower.contains("no tty present")
        || lower.contains("a terminal is required to read the password")
        || lower.contains("inappropriate ioctl for device")
        || lower.contains("stdin is not a tty")
        || lower.contains("the input device is not a tty")
        || lower.contains("must be run from a terminal")
        || lower.contains("must be run in a terminal")
        || lower.contains("tcgetattr");
    if explicit_tty_err {
        return true;
    }
    if let Some(last) = lines.iter().rev().find(|l| !l.trim().is_empty()) {
        let lt = last.trim().to_ascii_lowercase();
        let is_unanswered_prompt = lt == "password:"
            || lt == "verify:"
            || lt == "passphrase:"
            || lt == "密码:"
            || lt == "密码："
            || lt.ends_with("[y/n]:")
            || lt.ends_with("[y/n]?")
            || lt.ends_with("(y/n)?")
            || lt.ends_with("[yes/no]:")
            || lt.ends_with("(yes/no)?")
            || lt.ends_with("username:")
            || lt.ends_with("login:")
            || ((lt.ends_with(':') || lt.ends_with('：'))
                && lt.len() <= 80
                && (lt.ends_with("password:")
                    || lt.ends_with("password：")
                    || lt.ends_with("passphrase:")
                    || lt.ends_with("passphrase：")
                    || lt.ends_with("密码:")
                    || lt.ends_with("密码：")
                    || lt.ends_with("口令:")
                    || lt.ends_with("口令：")))
            || (exit_code != 0
                && lt.len() <= 80
                && !lt.starts_with("error")
                && !lt.contains("no such file")
                && !lt.contains("not found")
                && !lt.contains("permission denied")
                && (lt.ends_with("continue?") || lt.ends_with("overwrite?") || lt.ends_with("proceed?")));
        if is_unanswered_prompt {
            return true;
        }
    }
    false
}

/// Detects line-oriented interactive password / setup / confirmation tools that read from
/// `/dev/tty` or `getpass()` (e.g. `vncpasswd`, `passwd`, `smbpasswd`, `htpasswd`, `ssh-keygen`,
/// `ssh-copy-id`, `adduser`, `docker login`) so they run inside an inline PTY (`script -qefc`)
/// with a live stdin FIFO right in place — zero screen jump!
fn needs_inline_tty_prompt(cmd: &str) -> bool {
    let raw = cmd.trim();
    if raw.is_empty()
        || raw.contains('\n')
        || raw.ends_with('&')
        || raw.contains('|')
        || raw.contains('<')
    {
        return false;
    }
    if is_dynamically_learned_inline_pty(raw) {
        return true;
    }
    let mut parts = raw.split_whitespace();
    let mut prog = match parts.next() {
        Some(p) => p,
        None => return false,
    };
    while matches!(prog, "sudo" | "env" | "time" | "nice" | "ionice" | "nohup") || prog.contains('=') {
        prog = match parts.next() {
            Some(p) => p,
            None => return false,
        };
    }
    let lower = prog.rsplit('/').next().unwrap_or(prog).to_ascii_lowercase();
    let rest: Vec<&str> = parts.collect();
    if rest
        .iter()
        .any(|&t| matches!(t, "-h" | "--help" | "-V" | "--version"))
    {
        return false;
    }
    let sub = rest
        .iter()
        .copied()
        .find(|t| !t.starts_with('-'))
        .unwrap_or("")
        .to_ascii_lowercase();

    // Password utilities (*passwd except batch-only chpasswd/mkpasswd/makepasswd)
    if lower.ends_with("passwd") && !matches!(lower.as_str(), "chpasswd" | "mkpasswd" | "makepasswd") {
        if lower == "vncpasswd" || lower.ends_with("vncpasswd") {
            return !rest.iter().any(|&t| matches!(t, "-f" | "--filter"));
        }
        if matches!(lower.as_str(), "htpasswd" | "mosquitto_passwd") {
            return !rest
                .iter()
                .any(|t| *t == "--batch" || (t.starts_with('-') && !t.starts_with("--") && (t.contains('b') || t.contains('i') || t.contains('D'))));
        }
        if lower == "smbpasswd" {
            return !rest
                .iter()
                .any(|t| *t == "--stdin" || (t.starts_with('-') && !t.starts_with("--") && (t.contains('s') || t.contains('d') || t.contains('e'))));
        }
        if lower == "passwd" {
            return !rest.iter().any(|&t| {
                matches!(
                    t,
                    "--stdin" | "-S" | "--status" | "-d" | "--delete" | "-l" | "--lock" | "-u" | "--unlock" | "-e" | "--expire"
                )
            });
        }
        return !rest
            .iter()
            .any(|&t| matches!(t, "--stdin" | "--batch" | "--non-interactive" | "-f"));
    }

    // Local executable scripts (`./install.sh`, `./setup`) frequently prompt via `read` or `getpass`
    if prog.starts_with("./") {
        return true;
    }

    match lower.as_str() {
        "vncserver" => !rest
            .iter()
            .any(|&t| matches!(t, "-list" | "-kill" | "-version" | "--version")),
        "sh" | "bash" | "zsh" | "python" | "python3" => {
            !sub.is_empty()
                && !rest
                    .iter()
                    .any(|&t| matches!(t, "-c" | "-m" | "-e" | "-n"))
        }
        "x11vnc" => {
            if let Some(pos) = rest.iter().position(|t| t.eq_ignore_ascii_case("-storepasswd")) {
                let after = rest[pos + 1..]
                    .iter()
                    .take_while(|t| !t.starts_with('-'))
                    .count();
                after < 2
            } else {
                false
            }
        }
        "ssh-copy-id" | "kinit" | "keytool" => true,
        "ssh-keygen" => !rest.iter().any(|t| {
            t.starts_with('-')
                && !t.starts_with("--")
                && t[1..]
                    .chars()
                    .any(|c| matches!(c, 'R' | 'F' | 'H' | 'B' | 'l' | 'i' | 'e' | 'y' | 'Q' | 'M' | 'T' | 'N'))
        }),
        "mysql_secure_installation" | "mariadb-secure-installation" => {
            !rest.iter().any(|&t| matches!(t, "--non-interactive" | "--noninteractive"))
        }
        "adduser" => !rest
            .iter()
            .any(|&t| matches!(t, "--disabled-password" | "--disabled-login" | "--gecos")),
        "chsh" | "chfn" => !rest
            .iter()
            .any(|t| matches!(*t, "--shell" | "--list-shells") || (t.starts_with('-') && !t.starts_with("--") && t[1..].chars().any(|c| matches!(c, 's' | 'l' | 'f' | 'r' | 'w' | 'h' | 'o')))),
        "certbot" => !rest
            .iter()
            .any(|&t| matches!(t, "-n" | "--non-interactive" | "--noninteractive")),
        "gpg" | "gpg2" => rest.iter().any(|&t| {
            matches!(
                t,
                "--gen-key" | "--full-generate-key" | "--quick-generate-key" | "--edit-key" | "--passwd" | "-c" | "--symmetric" | "-d" | "--decrypt"
            )
        }) && !rest.iter().any(|&t| matches!(t, "--batch" | "--passphrase" | "--passphrase-fd" | "--passphrase-file")),
        "cryptsetup" => {
            matches!(
                sub.as_str(),
                "luksformat" | "open" | "luksopen" | "luksaddkey" | "lukschangekey" | "luksremovekey"
            ) && !rest
                .iter()
                .any(|t| *t == "-d" || *t == "-q" || *t == "--batch-mode" || t.starts_with("--key-file"))
        }
        "docker" | "podman" | "nerdctl" => {
            sub == "login"
                && !rest
                    .iter()
                    .any(|t| *t == "-p" || *t == "--password" || *t == "--password-stdin" || t.starts_with("--password="))
        }
        "npm" | "pnpm" | "yarn" => matches!(sub.as_str(), "login" | "adduser"),
        _ => false,
    }
}

/// Detects interactive file confirmation flags (`rm -i`, `cp -i`, `mv -i`).
fn is_interactive_file_op(cmd: &str) -> bool {
    let raw = cmd.trim();
    if raw.is_empty() || raw.contains('\n') || raw.ends_with('&') || raw.contains('|') {
        return false;
    }
    let mut parts = raw.split_whitespace();
    let mut prog = match parts.next() {
        Some(p) => p,
        None => return false,
    };
    while matches!(prog, "sudo" | "env" | "time") || prog.contains('=') {
        prog = match parts.next() {
            Some(p) => p,
            None => return false,
        };
    }
    let lower = prog.rsplit('/').next().unwrap_or(prog).to_ascii_lowercase();
    let rest: Vec<&str> = parts.collect();
    matches!(lower.as_str(), "rm" | "cp" | "mv") && rest.iter().any(|t| t.starts_with('-') && t.contains('i'))
}

/// Detects interactive shell `read` prompts (e.g. `read -rsp 'API Key: ' KEY; echo` or
/// a multi-line script containing `read -p ... VAR`) while excluding non-interactive
/// `echo x | read`, `read x <<< y`, and `while read ... done < file` idioms.
fn has_interactive_shell_read(cmd: &str) -> bool {
    let raw = cmd.trim();
    if raw.is_empty() {
        return false;
    }
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        // Split top-level segments by `;`, `&&`, `||` outside quotes
        let mut segs: Vec<String> = Vec::new();
        let mut cur = String::new();
        let mut in_s = false;
        let mut in_d = false;
        let mut esc = false;
        let chars: Vec<char> = trimmed.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let c = chars[i];
            if esc {
                cur.push(c);
                esc = false;
                i += 1;
                continue;
            }
            if c == '\\' && !in_s {
                cur.push(c);
                esc = true;
                i += 1;
                continue;
            }
            if c == '\'' && !in_d {
                in_s = !in_s;
                cur.push(c);
                i += 1;
                continue;
            }
            if c == '"' && !in_s {
                in_d = !in_d;
                cur.push(c);
                i += 1;
                continue;
            }
            if !in_s && !in_d {
                if c == '#' && (i == 0 || chars[i - 1].is_whitespace()) {
                    break;
                }
                if c == ';' {
                    segs.push(std::mem::take(&mut cur));
                    i += 1;
                    continue;
                }
                if (c == '&' || c == '|') && i + 1 < chars.len() && chars[i + 1] == c {
                    segs.push(std::mem::take(&mut cur));
                    i += 2;
                    continue;
                }
            }
            cur.push(c);
            i += 1;
        }
        if !cur.trim().is_empty() {
            segs.push(cur);
        }

        for seg in segs {
            let s = seg.trim();
            if s.is_empty() || s.contains("<<<") || s.contains('|') {
                continue;
            }
            // Skip file-redirected read (`read x < file`)
            if s.contains(" < ") || s.contains(" <") {
                continue;
            }
            let mut parts = s.split_whitespace();
            let mut tok = match parts.next() {
                Some(t) => t,
                None => continue,
            };
            while matches!(tok, "builtin" | "command") || (tok.contains('=') && !tok.starts_with('-')) {
                tok = match parts.next() {
                    Some(t) => t,
                    None => break,
                };
            }
            if tok == "read" {
                return true;
            }
        }
    }
    false
}

/// Returns true if a shell `read` invocation requires a real PTY (`script -qefc`) — specifically
/// when `-p` (bash suppresses `-p` prompt unless `[ -t 0 ]`), `-s` (no-echo secret), or `-n`/`-N` is used.
/// Plain `read` / `read var` / `read -r a b` reads directly from FIFO fd 3 via `bash` with zero PTY overhead.
fn shell_read_needs_tty(cmd: &str) -> bool {
    let raw = cmd.trim();
    if raw.is_empty() {
        return false;
    }
    for seg in raw.split(&[';', '\n'][..]) {
        let s = seg.trim();
        let mut parts = s.split_whitespace().peekable();
        while let Some(tok) = parts.next() {
            if matches!(tok, "&&" | "||" | "builtin" | "command") || (tok.contains('=') && !tok.starts_with('-')) {
                continue;
            }
            if tok == "read" {
                for opt in parts {
                    if opt == "--" {
                        break;
                    }
                    if !opt.starts_with('-') || opt.len() < 2 {
                        break;
                    }
                    if opt[1..].chars().any(|c| matches!(c, 'p' | 's' | 'n' | 'N')) {
                        return true;
                    }
                }
            }
            break;
        }
    }
    false
}

/// Extracts target shell variable names from a single-line `read` command
/// (e.g. `read -rsp 'API Key: ' KEY; echo` -> `["KEY"]`) so values read inside an
/// inline PTY subshell can be synced back into the parent persistent SSH shell.
fn extract_read_var_names(cmd: &str) -> Vec<String> {
    let raw = cmd.trim();
    if raw.is_empty() || raw.contains('\n') {
        return Vec::new();
    }
    // Extract first `;`-separated segment that invokes `read`
    let mut in_s = false;
    let mut in_d = false;
    let mut esc = false;
    let mut read_seg = String::new();
    for ch in raw.chars() {
        if esc {
            read_seg.push(ch);
            esc = false;
            continue;
        }
        if ch == '\\' && !in_s {
            read_seg.push(ch);
            esc = true;
            continue;
        }
        if ch == '\'' && !in_d {
            in_s = !in_s;
            read_seg.push(ch);
            continue;
        }
        if ch == '"' && !in_s {
            in_d = !in_d;
            read_seg.push(ch);
            continue;
        }
        if !in_s && !in_d && ch == ';' {
            if read_seg.trim_start().starts_with("read") {
                break;
            }
            read_seg.clear();
            continue;
        }
        read_seg.push(ch);
    }

    // Tokenize respecting quotes
    let mut tokens: Vec<String> = Vec::new();
    let mut cur = String::new();
    in_s = false;
    in_d = false;
    esc = false;
    for ch in read_seg.chars() {
        if esc {
            cur.push(ch);
            esc = false;
            continue;
        }
        if ch == '\\' && !in_s {
            esc = true;
            continue;
        }
        if ch == '\'' && !in_d {
            in_s = !in_s;
            continue;
        }
        if ch == '"' && !in_s {
            in_d = !in_d;
            continue;
        }
        if !in_s && !in_d && ch.is_whitespace() {
            if !cur.is_empty() {
                tokens.push(std::mem::take(&mut cur));
            }
            continue;
        }
        cur.push(ch);
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }

    let Some(read_pos) = tokens.iter().position(|t| t == "read") else {
        return Vec::new();
    };
    let mut vars = Vec::new();
    let mut idx = read_pos + 1;
    let mut after_double_dash = false;
    while idx < tokens.len() {
        let tok = &tokens[idx];
        if !after_double_dash && tok == "--" {
            after_double_dash = true;
            idx += 1;
            continue;
        }
        if !after_double_dash && tok.starts_with('-') && tok.len() > 1 {
            // Options taking a separate argument when they appear at the end of a flag cluster (e.g. -rsp 'API Key: ', -t 5, -n 1, -d :, -a arr, -i init, -u 3)
            let last_flag = tok.chars().last().unwrap_or(' ');
            if matches!(last_flag, 'p' | 'a' | 'd' | 'i' | 'n' | 'N' | 't' | 'u') {
                idx += 2;
            } else {
                idx += 1;
            }
            continue;
        }
        let is_valid_ident = !tok.is_empty()
            && tok
                .chars()
                .next()
                .map(|c| c.is_ascii_alphabetic() || c == '_')
                .unwrap_or(false)
            && tok.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        if is_valid_ident {
            vars.push(tok.clone());
        }
        idx += 1;
    }
    if vars.is_empty() {
        vars.push("REPLY".to_string());
    }
    vars
}

/// Detects single-line shell state-mutating commands (`VAR=...`, `BODY=$(...)`, `export ...`, `unset ...`)
/// that must run in the parent persistent SSH shell so variables persist across sequential commands.
fn is_parent_shell_state_command(trimmed_cmd: &str) -> bool {
    if trimmed_cmd.is_empty()
        || trimmed_cmd.contains('\n')
        || trimmed_cmd.ends_with('&')
        || trimmed_cmd.contains("<<<")
    {
        return false;
    }
    let first_word = trimmed_cmd.split_whitespace().next().unwrap_or("");
    if matches!(first_word, "export" | "unset" | "declare" | "typeset" | "readonly" | "alias" | "unalias")
        && !trimmed_cmd.contains(';')
        && !trimmed_cmd.contains("&&")
        && !trimmed_cmd.contains("||")
        && !trimmed_cmd.contains('|')
    {
        return true;
    }
    // Pure variable assignment: `IDENT=VALUE` with no trailing unquoted command token
    // (properly respects quotes and `$(...)` command substitutions like `BODY=$(python3 -c '...')`)
    let Some(eq_idx) = trimmed_cmd.find('=') else {
        return false;
    };
    let lhs = &trimmed_cmd[..eq_idx];
    if lhs.is_empty()
        || !lhs
            .chars()
            .next()
            .map(|c| c.is_ascii_alphabetic() || c == '_')
            .unwrap_or(false)
        || !lhs.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return false;
    }
    let rhs = &trimmed_cmd[eq_idx + 1..];
    let mut in_s = false;
    let mut in_d = false;
    let mut esc = false;
    let mut paren_depth = 0i32;
    let mut backtick = false;
    for ch in rhs.chars() {
        if esc {
            esc = false;
            continue;
        }
        if ch == '\\' && !in_s {
            esc = true;
            continue;
        }
        if ch == '\'' && !in_d && !backtick {
            in_s = !in_s;
            continue;
        }
        if ch == '"' && !in_s && !backtick {
            in_d = !in_d;
            continue;
        }
        if !in_s && !in_d {
            if ch == '`' {
                backtick = !backtick;
                continue;
            }
            if !backtick {
                if ch == '(' {
                    paren_depth += 1;
                    continue;
                }
                if ch == ')' && paren_depth > 0 {
                    paren_depth -= 1;
                    continue;
                }
                if paren_depth == 0 && (ch.is_whitespace() || matches!(ch, ';' | '|' | '&')) {
                    return false;
                }
            }
        }
    }
    !in_s && !in_d && !backtick && paren_depth == 0
}

/// Inline stdin FIFO + PTY pairing guard:
/// Always pair an open stdin FIFO (`<&3 3>&-`) with an inline PTY (`script -qefc`) so `isatty(1) == 1`
/// and libc stdout never 4KB-block-buffers a prompt into a silent deadlock!
/// Unlisted binaries run first with `</dev/null`, fail fast on EOF, and get auto-upgraded to inline PTY + FIFO.
fn needs_inline_stdin_fifo(cmd: &str) -> bool {
    is_inline_progress_command(cmd)
        || needs_inline_tty_prompt(cmd)
        || is_interactive_file_op(cmd)
        || has_interactive_shell_read(cmd)
}

/// Extracts the inner command when a single-line shell command ends with a standalone background `&`
/// (e.g. `firefox &` -> `Some("firefox")`), ignoring `&&`, `>&`, `<&`, `|&`, and `\&`.
fn extract_trailing_background_command(cmd: &str) -> Option<&str> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() || trimmed.contains('\n') || !trimmed.ends_with('&') {
        return None;
    }
    let before = &trimmed[..trimmed.len() - 1];
    if before.ends_with('&')
        || before.ends_with('>')
        || before.ends_with('<')
        || before.ends_with('|')
        || before.ends_with('\\')
    {
        return None;
    }
    let inner = before.trim_end();
    if inner.is_empty() {
        None
    } else {
        Some(inner)
    }
}

/// Non-blocking reap of finished background jobs on a persistent Linux SSH shell.
/// Returns `(reaped_output, has_remaining_jobs)`.
pub fn reap_ssh_background_jobs(session_id: &str) -> (String, bool) {
    let shell_arc = {
        let guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
        match guard.as_ref().and_then(|map| map.get(session_id)) {
            Some(arc) => Arc::clone(arc),
            None => return (String::new(), false),
        }
    };

    // Never block an actively executing command
    let mut shell = match shell_arc.try_lock() {
        Ok(s) => s,
        Err(_) => return (String::new(), true),
    };
    if !shell.alive || shell.is_switch {
        return (String::new(), false);
    }

    while shell.line_rx.try_recv().is_ok() {}
    let marker = "__AITERM_REAP_DONE__";
    let payload = format!(
        "{{\n__aiterm_reap_jobs 2>/dev/null\nprintf \"{}\\t%s\\n\" \"${{__aiterm_bg_jobs:+1}}\"\n}}\n",
        marker
    );
    if shell
        .stdin
        .write_all(payload.as_bytes())
        .and_then(|_| shell.stdin.flush())
        .is_err()
    {
        return (String::new(), false);
    }

    let deadline = Instant::now() + Duration::from_millis(600);
    let mut lines: Vec<String> = Vec::new();
    let mut has_remaining = false;
    let marker_prefix = format!("{}\t", marker);
    while Instant::now() < deadline {
        match shell.line_rx.recv_timeout(Duration::from_millis(30)) {
            Ok(line) => {
                if let Some(rest) = line.strip_prefix(&marker_prefix) {
                    has_remaining = rest.trim() == "1";
                    break;
                } else if !line.starts_with("__AITERMINAL_SSH_ERR__\t") {
                    lines.push(line);
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    (lines.join("\n").trim_end().to_string(), has_remaining)
}

/// Fast liveliness check for an established persistent SSH shell
pub fn check_ssh_session_alive(session_id: &str) -> bool {
    if is_ssh_reconnecting(session_id) {
        return true;
    }
    let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
    let Some(map) = guard.as_mut() else { return false; };
    let Some(shell_arc) = map.get(session_id).cloned() else { return false; };
    // Non-blocking lock: if a command is currently holding the shell mutex (e.g. ping / long command),
    // the persistent SSH session is actively in use and alive.
    let mut shell = match shell_arc.try_lock() {
        Ok(s) => s,
        Err(std::sync::TryLockError::WouldBlock) => return true,
        Err(std::sync::TryLockError::Poisoned(p)) => p.into_inner(),
    };
    if !shell.alive {
        map.remove(session_id);
        mark_ssh_switch_session(session_id, false);
        return false;
    }
    let is_dead = match shell.child.try_wait() {
        Ok(Some(_status)) => true,
        Ok(None) => false,
        Err(_) => true,
    };
    if is_dead {
        shell.alive = false;
        kill_pid_tree(shell.child_pid);
        let _ = shell.child.kill();
        map.remove(session_id);
        mark_ssh_switch_session(session_id, false);
        false
    } else {
        true
    }
}

/// Pre-warms persistent SSH command channel in background
pub fn prewarm_persistent_ssh_shell(sess: &RemoteSessionConfig) {
    let session_id = sess.id.clone();
    {
        let guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(map) = guard.as_ref() {
            if let Some(shell_arc) = map.get(&session_id) {
                if let Ok(shell) = shell_arc.try_lock() {
                    if shell.alive {
                        // Never tear down or overwrite an already-alive command channel from background prewarm
                        return;
                    }
                } else {
                    return;
                }
            }
        }
    }

    let host = sess.host.as_deref().unwrap_or("127.0.0.1");
    let port = sess.port.unwrap_or(22);
    let is_switch_hint = is_network_device_session(sess);
    if let Ok(shell) = spawn_persistent_ssh_shell(
        host,
        port,
        sess.user.as_deref(),
        sess.password.as_deref(),
        sess.key_path.as_deref(),
        sess.jump_host.as_deref(),
        None,
        sess.ssh_algorithms.as_deref(),
        sess.x11_forwarding.unwrap_or(false),
        sess.x11_display.as_deref(),
        is_switch_hint,
    ) {
        let is_sw = shell.is_switch;
        {
            let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            let map = guard.get_or_insert_with(HashMap::new);
            map.insert(session_id.clone(), Arc::new(Mutex::new(shell)));
        }
        mark_ssh_switch_session(&session_id, is_sw);
        crate::completion::prewarm_remote_host_commands(sess);
    }
}

/// Manually reconnects SSH session and re-establishes command channel and monitoring stream
pub fn reconnect_ssh_session(sess: &RemoteSessionConfig, cwd: Option<&str>) -> Result<SystemMetrics, String> {
    stop_session_monitor(&sess.id);

    let host = sess.host.as_deref().unwrap_or("127.0.0.1");
    let port = sess.port.unwrap_or(22);
    let is_switch_hint = is_network_device_session(sess);
    let new_shell = spawn_persistent_ssh_shell(
        host,
        port,
        sess.user.as_deref(),
        sess.password.as_deref(),
        sess.key_path.as_deref(),
        sess.jump_host.as_deref(),
        cwd,
        sess.ssh_algorithms.as_deref(),
        sess.x11_forwarding.unwrap_or(false),
        sess.x11_display.as_deref(),
        is_switch_hint,
    )?;

    let detected_hn = new_shell.hostname.clone();
    let detected_os = new_shell.os_name.clone().unwrap_or_else(|| "Linux".to_string());
    let detected_kernel = new_shell.os_kernel.clone();
    let welcome_banner = new_shell.welcome_banner.clone();
    let is_sw = new_shell.is_switch;

    {
        let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        map.insert(sess.id.clone(), Arc::new(Mutex::new(new_shell)));
    }
    mark_ssh_switch_session(&sess.id, is_sw);

    // Asynchronously start status bar monitoring and tab completion cache warmup
    let sess_bg = sess.clone();
    std::thread::spawn(move || {
        crate::completion::prewarm_remote_host_commands(&sess_bg);
        let _ = get_or_create_session_metrics(&sess_bg);
    });

    Ok(SystemMetrics {
        os_name: detected_os,
        os_kernel: detected_kernel,
        hostname: detected_hn,
        cpu_usage: 0.0,
        cpu_cores: 1,
        memory_used_mb: 0,
        memory_total_mb: 0,
        memory_percent: 0.0,
        disk_used_gb: 0.0,
        disk_total_gb: 0.0,
        disk_percent: 0.0,
        disks: Vec::new(),
        uptime: "Ready".to_string(),
        ip: host.to_string(),
        net_upload_speed: "0.0 KB/s".to_string(),
        net_download_speed: "0.0 KB/s".to_string(),
        welcome_banner,
    })
}

/// Identifies non-blocking, single-statement user commands (`ls`, `cd`, `pwd`, `ip addr`, `df -h`, etc.)
/// that can execute directly in the persistent shell without forking a job-controlled background subshell
/// or entering the `read -t` polling loop — cutting LAN execution latency to ~2ms in a single TCP packet!
fn is_fast_direct_ssh_command(trimmed_cmd: &str) -> bool {
    if trimmed_cmd.is_empty()
        || trimmed_cmd.contains('\n')
        || trimmed_cmd.contains('|')
        || trimmed_cmd.contains(';')
        || trimmed_cmd.contains("&&")
        || trimmed_cmd.contains("||")
        || trimmed_cmd.contains('<')
        || trimmed_cmd.contains('$')
        || trimmed_cmd.contains('`')
        || trimmed_cmd.ends_with('&')
    {
        return false;
    }
    let mut parts = trimmed_cmd.split_whitespace();
    let Some(prog) = parts.next() else {
        return false;
    };
    if prog.contains('/') || prog.contains('=') {
        return false;
    }
    let rest: Vec<&str> = parts.collect();
    if rest.iter().any(|&t| {
        matches!(
            t,
            "-f" | "-F" | "--follow" | "-w" | "--watch" | "-i" | "--interactive" | "monitor" | "mon"
        )
    }) {
        return false;
    }
    let lower = prog.to_ascii_lowercase();
    let sub = rest
        .iter()
        .copied()
        .find(|t| !t.starts_with('-'))
        .unwrap_or("")
        .to_ascii_lowercase();
    match lower.as_str() {
        "cd" | "pwd" | "echo" | "printf" | "true" | "false" | "export" | "unset" | "alias"
        | "unalias" | "history" | "type" | "which" | "whereis" | "umask" | "ls" | "ll" | "la"
        | "dir" | "df" | "free" | "uname" | "uptime" | "whoami" | "id" | "groups" | "w"
        | "who" | "last" | "hostname" | "hostnamectl" | "timedatectl" | "localectl" | "date"
        | "cal" | "env" | "printenv" | "lsblk" | "lscpu" | "lsmod" | "lspci" | "lsusb" | "arch"
        | "nproc" | "ps" | "ip" | "ifconfig" | "ss" | "netstat" | "route" | "arp" | "mkdir"
        | "rmdir" | "touch" | "chmod" | "chown" | "ln" | "stat" | "file" | "wc" | "mount"
        | "findmnt" | "blkid" | "swapon" | "sysctl" | "ulimit" | "getent" | "realpath"
        | "readlink" | "basename" | "dirname" | "md5sum" | "sha256sum" | "dmesg" => true,
        "cat" | "head" | "tail" => rest.iter().any(|t| !t.starts_with('-')),
        "systemctl" => matches!(
            sub.as_str(),
            "status" | "is-active" | "is-enabled" | "is-failed" | "list-units" | "list-unit-files" | "list-timers" | "list-sockets" | "show" | "cat"
        ),
        "docker" | "podman" => matches!(
            sub.as_str(),
            "ps" | "images" | "info" | "version" | "network" | "volume" | "inspect" | "stats"
        ) && (sub != "stats" || rest.iter().any(|t| *t == "--no-stream")),
        "git" => matches!(
            sub.as_str(),
            "status" | "branch" | "log" | "diff" | "show" | "remote" | "rev-parse" | "tag" | "config"
        ),
        _ => false,
    }
}

/// Helper to detect and filter out leaked internal bash compound execution AST statements
/// when an interactive PTY shell unexpectedly echoes commands.
fn is_leaked_bash_wrapper_line(s: &str) -> bool {
    let t = s.trim();
    if t == ">" || t == "{" || t == "}" || t == "} </dev/null" || t == "(" || t == ")" {
        return true;
    }
    t.starts_with("> ")
        || t.starts_with("export COLUMNS=")
        || t.starts_with("unset COLUMNS")
        || t.starts_with("export PYTHONUNBUFFERED=")
        || t.starts_with("set -m")
        || t.starts_with("set +m")
        || t.starts_with("trap ':' INT QUIT")
        || t.starts_with("trap ':' CHLD")
        || t.starts_with("trap - CHLD")
        || t.starts_with("history -s ")
        || t.starts_with("__aiterm_")
        || t.starts_with("while kill -0")
        || t.starts_with("if LC_NUMERIC=C read")
        || t.starts_with("if IFS= LC_NUMERIC=C read")
        || t.starts_with("if [ \"$__aiterm_")
        || t.starts_with("if [ \"$PWD\" != \"$__aiterm_")
        || t.starts_with("wait $__aiterm_")
        || (t.starts_with("cd '") && t.ends_with("2>/dev/null;"))
        || t == "cd ~ 2>/dev/null;"
}

/// Executes command through persistent SSH interactive channel with streaming output
pub fn run_ssh_command_streaming<F, C>(
    sess: &RemoteSessionConfig,
    execution_id: &str,
    command: &str,
    cwd: Option<&str>,
    term_cols: Option<u16>,
    mut on_chunk: F,
    is_cancelled: C,
) -> Result<CommandOutputResult, String>
where
    F: FnMut(&str),
    C: Fn() -> bool,
{
    let start = Instant::now();
    let session_id = &sess.id;
    let host = sess.host.as_deref().unwrap_or("127.0.0.1");
    let port = sess.port.unwrap_or(22);

    'attempt: for attempt in 0..2 {
        // 1. Get or create persistent SSH shell for session
        let shell_arc = {
            let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            let map = guard.get_or_insert_with(HashMap::new);
            if let Some(existing) = map.get(session_id) {
                Arc::clone(existing)
            } else {
                drop(guard);
                let is_switch_hint = is_network_device_session(sess);
                let new_shell = spawn_persistent_ssh_shell(
                    host,
                    port,
                    sess.user.as_deref(),
                    sess.password.as_deref(),
                    sess.key_path.as_deref(),
                    sess.jump_host.as_deref(),
                    cwd,
                    sess.ssh_algorithms.as_deref(),
                    sess.x11_forwarding.unwrap_or(false),
                    sess.x11_display.as_deref(),
                    is_switch_hint,
                )?;
                let is_sw = new_shell.is_switch;
                let arc = Arc::new(Mutex::new(new_shell));
                let mut guard2 = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
                guard2.get_or_insert_with(HashMap::new).insert(session_id.clone(), Arc::clone(&arc));
                mark_ssh_switch_session(session_id, is_sw);
                arc
            }
        };

        let desired_x11 = sess.x11_forwarding.unwrap_or(false);
        let desired_x11_display = resolve_effective_x11_display(desired_x11, sess.x11_display.as_deref());
        let mut shell = shell_arc.lock().unwrap_or_else(|e| e.into_inner());
        if !shell.alive
            || shell.x11_forwarding != desired_x11
            || shell.x11_display != desired_x11_display
        {
            drop(shell);
            let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(map) = guard.as_mut() {
                map.remove(session_id);
            }
            continue;
        }

        // Flush any stale data from pipe
        while shell.line_rx.try_recv().is_ok() {}

        if shell.is_switch {
            let trimmed_cmd = command.trim();

            // 1. Help query check (ends with '?' or '？') - probe switch help without CRLF
            let is_help_query = trimmed_cmd.ends_with('?') || trimmed_cmd.ends_with('？');
            if is_help_query {
                let sess_id = session_id.to_string();
                drop(shell);
                match probe_switch_help(&sess_id, trimmed_cmd) {
                    Ok(help_text) => {
                        for line in help_text.lines() {
                            on_chunk(line);
                        }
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

            // 2. Register active input channel for interactive switch input ([Y/N], pager, etc.)
            let (input_tx, input_rx) = std::sync::mpsc::channel::<String>();
            {
                let mut senders_guard = SSH_SWITCH_INPUT_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
                let map = senders_guard.get_or_insert_with(HashMap::new);
                map.insert(session_id.to_string(), input_tx);
            }

            struct SshInputCleanup<'a>(&'a str);
            impl<'a> Drop for SshInputCleanup<'a> {
                fn drop(&mut self) {
                    let mut senders_guard = SSH_SWITCH_INPUT_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(map) = senders_guard.as_mut() {
                        map.remove(self.0);
                    }
                }
            }
            let _cleanup = SshInputCleanup(session_id);

            // Flush any stale data from pipe before sending command
            let drain_start = Instant::now();
            while drain_start.elapsed() < Duration::from_millis(60) {
                if shell.line_rx.recv_timeout(Duration::from_millis(15)).is_err() {
                    break;
                }
            }
            while shell.line_rx.try_recv().is_ok() {}

            let mut full_output = String::new();
            let cmd_payload = format!("{}\r", trimmed_cmd);
            if shell.stdin.write_all(cmd_payload.as_bytes()).and_then(|_| shell.stdin.flush()).is_err() {
                shell.alive = false;
                kill_pid_tree(shell.child_pid);
                if let Some(p) = shell.askpass_file.take() {
                    if p.is_dir() {
                        let _ = std::fs::remove_dir_all(&p);
                    } else {
                        let _ = std::fs::remove_file(&p);
                    }
                }
                drop(shell);
                let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(map) = guard.as_mut() {
                    map.remove(session_id);
                }
                if attempt == 0 {
                    continue;
                }
                return Err("SSH switch session disconnected".to_string());
            }

            let start_time = Instant::now();
            let mut last_activity = Instant::now();
            let max_idle = Duration::from_secs(60);
            let mut has_seen_command_echo = false;
            let mut has_seen_any_output = false;
            let mut auto_page = false;
            let mut after_pager_erase = false;
            let mut disconnected_eof = false;
            let mut pending_inline_prompt = false;
            let mut pending_echo_answer: Option<String> = None;

            loop {
                if is_cancelled() {
                    // Send pure Ctrl+C (\x03) without trailing \r\n to avoid accidental blank-line/command execution
                    let _ = shell.stdin.write_all(b"\x03").and_then(|_| shell.stdin.flush());
                    let drain_cancel = Instant::now();
                    while drain_cancel.elapsed() < Duration::from_millis(200) {
                        match shell.line_rx.recv_timeout(Duration::from_millis(25)) {
                            Ok(line) => {
                                let clean_l = apply_backspaces(&line);
                                let tr = clean_l.trim();
                                if is_telnet_prompt(tr) {
                                    shell.last_prompt = tr.to_string();
                                    break;
                                }
                            }
                            Err(_) => break,
                        }
                    }
                    return Ok(CommandOutputResult {
                        stdout: clean_switch_final_output(&full_output, trimmed_cmd),
                        stderr: "^C".to_string(),
                        exit_code: 130,
                        duration_ms: start_time.elapsed().as_millis() as u64,
                        cwd: None,
                        hostname: Some(shell.last_prompt.clone()),
                    });
                }

                // Process interactive input (Space, Enter, Q, [Y/N], AUTO_PAGE_ALL, etc.)
                let mut pager_stopped = false;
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
                        // Send single 'q' ONLY to exit switch pager cleanly; never append \x03\r\n (which on H3C/Huawei runs 'quit')
                        let _ = shell.stdin.write_all(b"q").and_then(|_| shell.stdin.flush());
                        let drain_stop = Instant::now();
                        while drain_stop.elapsed() < Duration::from_millis(250) {
                            match shell.line_rx.recv_timeout(Duration::from_millis(25)) {
                                Ok(line) => {
                                    let clean_l = apply_backspaces(&line);
                                    let tr = clean_l.trim();
                                    if is_telnet_prompt(tr) {
                                        shell.last_prompt = tr.to_string();
                                        break;
                                    }
                                }
                                Err(_) => break,
                            }
                        }
                        pager_stopped = true;
                        break;
                    } else if user_input == "AUTO_PAGE_ALL" {
                        auto_page = true;
                        let _ = shell.stdin.write_all(b" ").and_then(|_| shell.stdin.flush());
                    } else if user_input == "STOP_AUTO_PAGE" {
                        auto_page = false;
                    } else {
                        let to_write = user_input;
                        if pending_inline_prompt {
                            let ans_trim = to_write.trim_end_matches(&['\r', '\n'][..]).trim();
                            if !ans_trim.is_empty() {
                                pending_echo_answer = Some(ans_trim.to_string());
                            }
                        }
                        let _ = shell.stdin.write_all(to_write.as_bytes()).and_then(|_| shell.stdin.flush());
                    }
                }
                if pager_stopped {
                    break;
                }

                match shell.line_rx.recv_timeout(Duration::from_millis(40)) {
                    Ok(line) => {
                        last_activity = Instant::now();
                        let clean_line = apply_backspaces(&line);
                        let trimmed = clean_line.trim();

                        // Paging for switch
                        if trimmed == "---- More ----" || trimmed == "--More--" || (trimmed.starts_with("---- More") && trimmed.ends_with("----")) {
                            after_pager_erase = true;
                            if auto_page {
                                let _ = shell.stdin.write_all(b" ").and_then(|_| shell.stdin.flush());
                                continue;
                            } else {
                                on_chunk(trimmed);
                                continue;
                            }
                        }

                        // Filter out command echo
                        let is_echo = !trimmed_cmd.is_empty() && !has_seen_any_output && (
                            trimmed == trimmed_cmd
                            || trimmed.ends_with(trimmed_cmd)
                            || (trimmed.starts_with('<') && trimmed.ends_with(trimmed_cmd))
                            || (trimmed.starts_with('[') && trimmed.ends_with(trimmed_cmd))
                        );
                        if is_echo {
                            has_seen_command_echo = true;
                            continue;
                        }

                        // Check if command is finished by matching prompt
                        if is_telnet_prompt(trimmed) {
                            let prompt_changed = !shell.last_prompt.is_empty() && trimmed != shell.last_prompt;
                            // If prompt changed (e.g. [SW-Gi1/0/6] -> [SW] or [SW] -> <SW> on quit/exit/sys), accept immediately!
                            if !prompt_changed {
                                // If command is not empty and we haven't seen command echo yet,
                                // this prompt is residual from before this command was executed — ignore it!
                                if !trimmed_cmd.is_empty() && !has_seen_command_echo {
                                    continue;
                                }
                                // If no command output has been seen yet, an identical prompt within 600ms is the prompt from before/during command submission!
                                if !has_seen_any_output && trimmed == shell.last_prompt && start_time.elapsed() < Duration::from_millis(600) {
                                    continue;
                                }
                            }
                            shell.last_prompt = trimmed.to_string();
                            break;
                        }

                        has_seen_any_output = true;
                        let line_final = clean_telnet_pager_markers(&clean_line);
                        let line_final_trim = line_final.trim();
                        if after_pager_erase {
                            if line_final_trim.is_empty() {
                                continue;
                            }
                            after_pager_erase = false;
                        }

                        // If the previous line was an inline interactive prompt (`login:`, `Username:`, `[Y/N]:`)
                        // and the switch just echoed back the user's answer (e.g. `admin` or `y`),
                        // merge it onto the same prompt line (`login: admin`) instead of starting a new line!
                        if pending_inline_prompt && !line_final_trim.is_empty() {
                            pending_inline_prompt = false;
                            if let Some(expected) = pending_echo_answer.take() {
                                let matches_echo = line_final_trim == expected
                                    || line_final_trim.ends_with(&format!(": {}", expected))
                                    || line_final_trim.ends_with(&format!(":{}", expected));
                                if matches_echo {
                                    if full_output.ends_with('\n') {
                                        full_output.pop();
                                    }
                                    if !full_output.ends_with(' ') {
                                        full_output.push(' ');
                                    }
                                    full_output.push_str(&expected);
                                    full_output.push('\n');
                                    continue;
                                }
                            }
                        } else if !line_final_trim.is_empty() {
                            pending_echo_answer = None;
                        }

                        if is_interactive_prompt_text(line_final_trim) {
                            pending_inline_prompt = true;
                        }
                        full_output.push_str(&line_final);
                        full_output.push('\n');
                        on_chunk(&line_final);
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        if last_activity.elapsed() > Duration::from_millis(500) && !full_output.is_empty() {
                            let trimmed_out = full_output.trim_end();
                            if let Some(last_l) = trimmed_out.lines().last() {
                                if is_telnet_prompt(last_l.trim()) {
                                    shell.last_prompt = last_l.trim().to_string();
                                    break;
                                }
                            }
                        }
                        if last_activity.elapsed() > max_idle {
                            break;
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                        shell.alive = false;
                        disconnected_eof = true;
                        break;
                    }
                }
            }

            if disconnected_eof {
                let last_hn = if shell.last_prompt != "<cr>" && !shell.last_prompt.is_empty() {
                    Some(shell.last_prompt.clone())
                } else {
                    None
                };
                kill_pid_tree(shell.child_pid);
                if let Some(p) = shell.askpass_file.take() {
                    if p.is_dir() {
                        let _ = std::fs::remove_dir_all(&p);
                    } else {
                        let _ = std::fs::remove_file(&p);
                    }
                }
                drop(shell);
                {
                    let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(map) = guard.as_mut() {
                        map.remove(session_id);
                    }
                }
                mark_ssh_switch_session(session_id, false);

                // If user executed quit/exit/logout at top-level view and switch gracefully closed SSH,
                // report clean session exit so frontend closes tab without showing a disconnect error banner.
                if is_switch_exit_command(trimmed_cmd) {
                    return Ok(CommandOutputResult {
                        stdout: clean_switch_final_output(&full_output, trimmed_cmd),
                        stderr: "__AITERMINAL_SESSION_EXITED__".to_string(),
                        exit_code: 0,
                        duration_ms: start_time.elapsed().as_millis() as u64,
                        cwd: None,
                        hostname: last_hn,
                    });
                }
                return Err("SSH switch session disconnected".to_string());
            }

            let safe_hn = if shell.last_prompt != "<cr>" && !shell.last_prompt.is_empty() {
                Some(shell.last_prompt.clone())
            } else {
                None
            };
            return Ok(CommandOutputResult {
                stdout: clean_switch_final_output(&full_output, trimmed_cmd),
                stderr: String::new(),
                exit_code: 0,
                duration_ms: start_time.elapsed().as_millis() as u64,
                cwd: None,
                hostname: safe_hn,
            });
        }

        let is_user_cmd = execution_id.starts_with("output-");
        let target_cwd_opt: Option<&str> = match cwd.map(str::trim).filter(|s| !s.is_empty()) {
            Some(dir) => Some(dir),
            None if is_user_cmd => Some("~"),
            None => None,
        };
        let cd_stmt = match target_cwd_opt {
            Some(target_dir) if shell.last_cwd.as_deref() != Some(target_dir) => {
                if target_dir == "~" {
                    "cd ~ 2>/dev/null;\n".to_string()
                } else {
                    let escaped = target_dir.replace('\'', "'\\''");
                    format!("cd '{}' 2>/dev/null;\n", escaped)
                }
            }
            _ => String::new(),
        };
        // Sync visual column width only when changed since the previous command on this shell
        let cols_stmt = if shell.last_cols != term_cols {
            match term_cols {
                Some(c) if c >= 20 => format!("export COLUMNS={} 2>/dev/null;\n", c),
                _ => "unset COLUMNS 2>/dev/null;\n".to_string(),
            }
        } else {
            String::new()
        };
        let cd_prefix = format!("{}{}", cols_stmt, cd_stmt);

        // Normalize Windows CRLF / stray CR to Unix LF so pasted multiline scripts & heredocs
        // never create ^M filenames or break heredoc terminators on remote Linux shells.
        let normalized_command = command.replace("\r\n", "\n").replace('\r', "\n");
        let command = normalized_command.as_str();
        let mut force_inline_pty_retry = false;

        let safe_exec_tag = execution_id.replace('-', "_");
        let trimmed_cmd = command.trim();
        let history_record_stmt = if is_user_cmd {
            let escaped_hist = trimmed_cmd.replace('\'', "'\\''");
            if !escaped_hist.is_empty() && !escaped_hist.contains('\n') {
                format!(
                    "history -s '{}' 2>/dev/null; printf '%s\\n' '{}' >> \"${{HISTFILE:-$HOME/.bash_history}}\" 2>/dev/null;\n",
                    escaped_hist, escaped_hist
                )
            } else {
                String::new()
            }
        } else {
            String::new()
        };

        for pty_pass in 0..2 {
        let pass_tag = if pty_pass == 0 {
            safe_exec_tag.clone()
        } else {
            format!("{}_pty", safe_exec_tag)
        };
        let meta_prefix = format!("__AITERMINAL_META_{}__", pass_tag);
        let subdone_prefix = format!("__AITERMINAL_SUBDONE_{}__", pass_tag);

        let use_inline_fifo = is_user_cmd
            && trimmed_cmd != "jobs"
            && trimmed_cmd != "jobs -l"
            && extract_trailing_background_command(trimmed_cmd).is_none()
            && (force_inline_pty_retry || needs_inline_stdin_fifo(trimmed_cmd));

        let payload = if !is_user_cmd && execution_id.starts_with("probe_") {
            // Fast-path for lightweight internal probes (Tab completion, metrics, history):
            // Execute directly without background subshell or read-timeout polling loop (~2ms latency).
            format!(
                "{{\n{}{}\n__aiterm_ec=$?\nprintf \"{}\\t%d\\t%s\\t%s\\t%s\\n\" \"$__aiterm_ec\" \"$PWD\" \"$HOME\" \"${{HOSTNAME%%.*}}\"\n}}\n",
                cd_prefix, command, meta_prefix
            )
        } else if is_user_cmd && (trimmed_cmd == "jobs" || trimmed_cmd == "jobs -l") {
            let list_arg = if trimmed_cmd == "jobs -l" { " -l" } else { "" };
            format!(
                "{{\n{}__aiterm_list_jobs{} 2>/dev/null\nprintf \"{}\\t0\\t%s\\t%s\\t%s\\n\" \"$PWD\" \"$HOME\" \"${{HOSTNAME%%.*}}\"\n{}}}\n",
                cd_prefix, list_arg, meta_prefix, history_record_stmt
            )
        } else if is_user_cmd
            && !force_inline_pty_retry
            && !use_inline_fifo
            && (is_fast_direct_ssh_command(trimmed_cmd) || is_parent_shell_state_command(trimmed_cmd))
        {
            // Ultra-low-latency direct execution path for non-blocking commands (`ls`, `cd`, `pwd`, `ip addr`, `df -h`, etc.):
            // Runs directly in the persistent shell with stdin redirected from `/dev/null` (so builtins like `cd`/`export`
            // update shell state directly without forking a subshell), and flushes output + META in a single TCP burst
            // (eliminating both `read -t` polling sleep and Windows 200ms TCP Delayed-ACK + Nagle stall!).
            format!(
                "{{\n{}__aiterm_reap_jobs 2>/dev/null\n{{\n{}\n}} </dev/null\n__aiterm_ec=$?\nprintf \"{}\\t%d\\t%s\\t%s\\t%s\\n\" \"$__aiterm_ec\" \"$PWD\" \"$HOME\" \"${{HOSTNAME%%.*}}\"\n{}}}\n",
                cd_prefix,
                command,
                meta_prefix,
                if pty_pass == 0 { history_record_stmt.as_str() } else { "" }
            )
        } else if let Some(bg_inner) = if is_user_cmd {
            extract_trailing_background_command(trimmed_cmd)
        } else {
            None
        } {
            let safe_label = bg_inner.replace('|', "/").replace('\'', "'\\''");
            format!(
                "{{\n{}__aiterm_reap_jobs 2>/dev/null\n__aiterm_bg_seq=$(( ${{__aiterm_bg_seq:-0}} + 1 ))\n__aiterm_jid=$__aiterm_bg_seq\n__aiterm_rcf=\"/tmp/.aiterm_bg_${{$}}_${{__aiterm_jid}}.rc\"\n__aiterm_errf=\"/tmp/.aiterm_bg_${{$}}_${{__aiterm_jid}}.err\"\nrm -f \"$__aiterm_rcf\" \"$__aiterm_errf\" 2>/dev/null\n(\n  export PYTHONUNBUFFERED=1 2>/dev/null\n  {{\n{}\n  }}\n  __aiterm_bg_rc=$?\n  printf \"%d\" \"$__aiterm_bg_rc\" > \"$__aiterm_rcf\"\n) </dev/null >/dev/null 2>\"$__aiterm_errf\" &\n__aiterm_jpid=$!\nprintf \"[%d] %d\\n\" \"$__aiterm_jid\" \"$__aiterm_jpid\"\nsleep 0.2 2>/dev/null\nif [ -f \"$__aiterm_rcf\" ]; then\n  __aiterm_jrc=\"$(cat \"$__aiterm_rcf\" 2>/dev/null)\"\n  [ -z \"$__aiterm_jrc\" ] && __aiterm_jrc=0\n  if [ \"$__aiterm_jrc\" = \"0\" ]; then\n    printf \"[%d]+  Done                    %s\\n\" \"$__aiterm_jid\" '{}'\n  else\n    printf \"[%d]+  Exit %-18s %s\\n\" \"$__aiterm_jid\" \"$__aiterm_jrc\" '{}'\n    if [ -s \"$__aiterm_errf\" ]; then head -n 5 \"$__aiterm_errf\" 2>/dev/null; fi\n  fi\n  rm -f \"$__aiterm_rcf\" \"$__aiterm_errf\" 2>/dev/null\n  [ -z \"$__aiterm_bg_jobs\" ] && __aiterm_bg_seq=0\nelse\n  __aiterm_entry=\"${{__aiterm_jid}}|${{__aiterm_jpid}}|${{__aiterm_rcf}}|${{__aiterm_errf}}|\"\n  __aiterm_entry=\"${{__aiterm_entry}}\"'{}'\n  if [ -z \"$__aiterm_bg_jobs\" ]; then __aiterm_bg_jobs=\"$__aiterm_entry\"; else __aiterm_bg_jobs=\"${{__aiterm_bg_jobs}}\n${{__aiterm_entry}}\"; fi\nfi\nprintf \"{}\\t0\\t%s\\t%s\\t%s\\n\" \"$PWD\" \"$HOME\" \"${{HOSTNAME%%.*}}\"\n{}}}\n",
                cd_prefix, bg_inner, safe_label, safe_label, safe_label, meta_prefix, history_record_stmt
            )
        } else {
            let reap_stmt = if is_user_cmd {
                "__aiterm_reap_jobs 2>/dev/null\n"
            } else {
                ""
            };
            let has_shell_read = has_interactive_shell_read(trimmed_cmd);
            let read_requires_pty = has_shell_read && shell_read_needs_tty(trimmed_cmd);
            let read_sync_vars = if has_shell_read && !trimmed_cmd.contains('\n') {
                extract_read_var_names(trimmed_cmd)
            } else {
                Vec::new()
            };
            let read_vars_file = format!("/tmp/.aiterm_rv_${{$}}_{}.sh", pass_tag);
            let parent_read_vars_import = if !read_sync_vars.is_empty() {
                format!(
                    "if [ -f \"{0}\" ]; then . \"{0}\" 2>/dev/null; rm -f \"{0}\" 2>/dev/null; fi\n",
                    read_vars_file
                )
            } else {
                String::new()
            };
            let use_inline_pty = is_user_cmd
                && (force_inline_pty_retry
                    || is_inline_progress_command(trimmed_cmd)
                    || needs_inline_tty_prompt(trimmed_cmd)
                    || is_interactive_file_op(trimmed_cmd)
                    || read_requires_pty);
            let exec_body = if use_inline_pty || has_shell_read {
                if trimmed_cmd.contains('\n') || has_shell_read {
                    // Use a Base64-decoded temp bash script so multi-line scripts, nested quotes,
                    // CJK literals, `read`, background jobs (`&`), and `wait` execute cleanly.
                    // Only wrap inside `script -qefc` when a real TTY is actually required (e.g. `read -p` / `read -s`
                    // or interactive progress/TTY tools); bare `read` / `read var` runs directly on FIFO fd 3 via `bash`.
                    // For single-line `read ... VAR`, persist read variables back into the parent SSH shell via a 0600 file.
                    use base64::Engine as _;
                    let script_src = if !read_sync_vars.is_empty() {
                        let var_list = read_sync_vars.join(" ");
                        format!(
                            "{}\n__ait_rrc=$?\nif [ $__ait_rrc -eq 0 ]; then (umask 077; declare -p {} > \"$__AITERM_RV_FILE\" 2>/dev/null); fi\nexit $__ait_rrc\n",
                            command, var_list
                        )
                    } else {
                        command.to_string()
                    };
                    let b64 = base64::engine::general_purpose::STANDARD.encode(script_src.as_bytes());
                    let rv_env = if !read_sync_vars.is_empty() {
                        format!("export __AITERM_RV_FILE=\"{}\"\n  rm -f \"$__AITERM_RV_FILE\" 2>/dev/null\n  ", read_vars_file)
                    } else {
                        String::new()
                    };
                    if use_inline_pty {
                        format!(
                            "{}__aiterm_sf=\"/tmp/.aiterm_sc_${{$}}_{}.sh\"\n  printf '%s' '{}' | base64 -d > \"$__aiterm_sf\"\n  if command -v script >/dev/null 2>&1 && script --version 2>&1 | grep -qi util-linux; then\n    script -qefc 'stty -echo cols '\"${{COLUMNS:-100}}\"' 2>/dev/null; bash \"'\"$__aiterm_sf\"'\"' /dev/null\n  else\n    bash \"$__aiterm_sf\"\n  fi\n  __aiterm_sc_ec=$?\n  rm -f \"$__aiterm_sf\" 2>/dev/null\n  (exit $__aiterm_sc_ec)",
                            rv_env, pass_tag, b64
                        )
                    } else {
                        format!(
                            "{}__aiterm_sf=\"/tmp/.aiterm_sc_${{$}}_{}.sh\"\n  printf '%s' '{}' | base64 -d > \"$__aiterm_sf\"\n  bash \"$__aiterm_sf\"\n  __aiterm_sc_ec=$?\n  rm -f \"$__aiterm_sf\" 2>/dev/null\n  (exit $__aiterm_sc_ec)",
                            rv_env, pass_tag, b64
                        )
                    }
                } else {
                    let escaped_script_cmd = trimmed_cmd.replace('\'', "'\\''");
                    format!(
                        "if command -v script >/dev/null 2>&1 && script --version 2>&1 | grep -qi util-linux; then\n    script -qefc 'stty -echo cols '\"${{COLUMNS:-100}}\"' 2>/dev/null; {}' /dev/null\n  else\n    {{\n{}\n    }}\n  fi",
                        escaped_script_cmd, command
                    )
                }
            } else {
                format!("{{\n{}\n}}", command)
            };
            let (fifo_open, subshell_stdin, fifo_stdin_case, fifo_sigint_ctrl_c, fifo_cleanup) = if use_inline_fifo {
                (
                    format!(
                        "__aiterm_fifo=\"/tmp/.aiterm_in_${{$}}_{}\"\nrm -f \"$__aiterm_fifo\" 2>/dev/null\nmkfifo \"$__aiterm_fifo\" 2>/dev/null\nexec 3<>\"$__aiterm_fifo\"\n",
                        pass_tag
                    ),
                    "<&3 3>&-",
                    "      *__AITERM_STDIN__:*)\n        printf '%s\\n' \"${__aiterm_ctrl#*__AITERM_STDIN__:}\" >&3 2>/dev/null\n        ;;\n",
                    "        printf '\\003' >&3 2>/dev/null\n",
                    "exec 3>&- 2>/dev/null\nrm -f \"$__aiterm_fifo\" 2>/dev/null\n",
                )
            } else {
                (String::new(), "</dev/null", "", "", "")
            };
            // Key architectural design:
            // 1. Wrap in compound block { ... } so bash -s parses the entire script into AST before execution,
            //    preventing read inside while loop from consuming remaining script commands.
            // 2. Isolate subshell stdin (either /dev/null or dedicated FIFO fd 3 for interactive [y/N] / password commands)
            //    so child commands cannot steal __AITERM_SIGINT__ from the parent control loop.
            // 3. Enable set -m + `trap ':' CHLD` so `SIGCHLD` interrupts `read -t` immediately when the subshell exits,
            //    and emit SUBDONE only if `$PWD` actually changed inside the subshell to avoid 2-packet Nagle stalls!
            format!(
                "{{\n{}{}{}__aiterm_orig_pwd=\"$PWD\"\nexport PYTHONUNBUFFERED=1 2>/dev/null\ntrap ':' CHLD 2>/dev/null\nset -m 2>/dev/null\n(\n  trap - CHLD 2>/dev/null\n  trap ':' INT QUIT 2>/dev/null\n  export PYTHONUNBUFFERED=1 2>/dev/null\n  {}\n  __aiterm_sub_ec=$?\n  if [ \"$PWD\" != \"$__aiterm_orig_pwd\" ]; then printf \"{}\\t%d\\t%s\\n\" \"$__aiterm_sub_ec\" \"$PWD\"; fi\n  exit $__aiterm_sub_ec\n) {} &\n__aiterm_subpid=$!\nset +m 2>/dev/null\n__aiterm_cancelled=0\n__aiterm_w=0\nwhile kill -0 $__aiterm_subpid 2>/dev/null; do\n  __aiterm_t=0.025; if [ $__aiterm_w -lt 4 ]; then __aiterm_t=0.005; __aiterm_w=$((__aiterm_w + 1)); fi\n  if IFS= LC_NUMERIC=C read -r -t $__aiterm_t __aiterm_ctrl 2>/dev/null; then\n    case \"$__aiterm_ctrl\" in\n{}      *__AITERM_SIGINT__*)\n        __aiterm_cancelled=1\n        printf \"^C\"\n{}        pkill -INT -P $__aiterm_subpid 2>/dev/null; kill -INT -$__aiterm_subpid $__aiterm_subpid 2>/dev/null\n        ;;\n      *__AITERM_SIGKILL__*)\n        __aiterm_cancelled=1\n        exec 3>&- 2>/dev/null; pkill -KILL -P $__aiterm_subpid 2>/dev/null; kill -KILL -$__aiterm_subpid $__aiterm_subpid 2>/dev/null\n        break\n        ;;\n    esac\n  fi\ndone\ntrap - CHLD 2>/dev/null\nwait $__aiterm_subpid 2>/dev/null\n__aiterm_ec=$?\n{}{}if [ \"$__aiterm_cancelled\" = \"1\" ]; then __aiterm_ec=130; fi\nprintf \"{}\\t%d\\t%s\\t%s\\t%s\\n\" \"$__aiterm_ec\" \"$PWD\" \"$HOME\" \"${{HOSTNAME%%.*}}\"\n{}}}\n",
                cd_prefix,
                reap_stmt,
                fifo_open,
                exec_body,
                subdone_prefix,
                subshell_stdin,
                fifo_stdin_case,
                fifo_sigint_ctrl_c,
                fifo_cleanup,
                parent_read_vars_import,
                meta_prefix,
                if pty_pass == 0 { history_record_stmt.as_str() } else { "" }
            )
        };
        let used_inline_pty_this_pass = is_user_cmd
            && (force_inline_pty_retry
                || is_inline_progress_command(trimmed_cmd)
                || needs_inline_tty_prompt(trimmed_cmd)
                || is_interactive_file_op(trimmed_cmd)
                || has_interactive_shell_read(trimmed_cmd));
        let pass_start = Instant::now();

        // Register interactive stdin channel for inline [y/N] confirmation / password forwarding
        struct LinuxSshInputCleanup<'a>(&'a str, bool);
        impl<'a> Drop for LinuxSshInputCleanup<'a> {
            fn drop(&mut self) {
                if self.1 {
                    let mut senders_guard = SSH_SWITCH_INPUT_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(map) = senders_guard.as_mut() {
                        map.remove(self.0);
                    }
                }
            }
        }
        let linux_input_rx = if use_inline_fifo {
            let (tx, rx) = std::sync::mpsc::channel::<String>();
            let mut senders_guard = SSH_SWITCH_INPUT_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
            senders_guard
                .get_or_insert_with(HashMap::new)
                .insert(session_id.to_string(), tx);
            Some(rx)
        } else {
            None
        };
        let _linux_input_cleanup = LinuxSshInputCleanup(session_id, use_inline_fifo);

        if shell.stdin.write_all(payload.as_bytes()).and_then(|_| shell.stdin.flush()).is_err() {
            shell.alive = false;
            kill_pid_tree(shell.child_pid);
            drop(shell);
            let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(map) = guard.as_mut() {
                map.remove(session_id);
            }
            if attempt == 0 {
                continue 'attempt;
            }
            return Err("SSH session timed out or disconnected, please click Reconnect".to_string());
        }

        let mut clean_lines: Vec<String> = Vec::new();
        let mut last_clean_was_cr = false;
        let mut detected_cwd: Option<String> = None;
        let mut subshell_pwd: Option<String> = None;
        let mut detected_hostname: Option<String> = None;
        let mut exit_code: i32 = 0;
        let mut disconnected_unexpectedly = false;
        let mut cancel_sent = false;
        let mut sigkill_sent = false;
        let mut cancel_time: Option<Instant> = None;
        let subdone_marker = format!("{}\t", subdone_prefix);
        let meta_marker = format!("{}\t", meta_prefix);

        loop {
            // Forward inline user confirmation / password responses (e.g. `y` for `dnf install`) into the remote FIFO
            if let Some(ref rx) = linux_input_rx {
                while let Ok(user_in) = rx.try_recv() {
                    let clean_in = user_in.trim_end_matches(&['\r', '\n'][..]);
                    let msg = format!("__AITERM_STDIN__:{}\n", clean_in);
                    let _ = shell.stdin.write_all(msg.as_bytes()).and_then(|_| shell.stdin.flush());
                }
            }

            // On Ctrl+C: send clean __AITERM_SIGINT__\n (never prepend \x18/\x08 control bytes under -T raw pipes!)
            if is_cancelled() && !cancel_sent {
                cancel_sent = true;
                cancel_time = Some(Instant::now());
                let _ = shell.stdin.write_all(b"__AITERM_SIGINT__\n").and_then(|_| shell.stdin.flush());
            }

            if let Some(t) = cancel_time {
                // Stage 2 (1.5s): escalate to SIGKILL inside the remote subshell while keeping the SSH channel alive
                if !sigkill_sent && t.elapsed() > Duration::from_millis(1500) {
                    sigkill_sent = true;
                    let _ = shell.stdin.write_all(b"__AITERM_SIGKILL__\n").and_then(|_| shell.stdin.flush());
                }

                // Stage 3 (3.5s): last-resort channel reset only if the remote transport itself is completely unresponsive
                if t.elapsed() > Duration::from_millis(3500) {
                    mark_ssh_reconnecting(session_id, true);
                    shell.alive = false;
                    kill_pid_tree(shell.child_pid);
                    if let Some(p) = shell.askpass_file.take() {
                        if p.is_dir() {
                            let _ = std::fs::remove_dir_all(&p);
                        } else {
                            let _ = std::fs::remove_file(&p);
                        }
                    }
                    drop(shell);
                    {
                        let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(map) = guard.as_mut() {
                            map.remove(session_id);
                        }
                    }
                    let sess_bg = sess.clone();
                    let sid_bg = session_id.to_string();
                    std::thread::spawn(move || {
                        prewarm_persistent_ssh_shell(&sess_bg);
                        mark_ssh_reconnecting(&sid_bg, false);
                    });

                    return Ok(CommandOutputResult {
                        stdout: clean_lines.join("\n"),
                        stderr: "^C".to_string(),
                        exit_code: 130,
                        duration_ms: start.elapsed().as_millis() as u64,
                        cwd: detected_cwd,
                        hostname: detected_hostname,
                    });
                }
            }

            match shell.line_rx.recv_timeout(Duration::from_millis(15)) {
                Ok(line) => {
                    if let Some((before, rest)) = line.split_once(&subdone_marker) {
                        if !before.is_empty() {
                            clean_lines.push(before.to_string());
                            on_chunk(before);
                        }
                        let parts: Vec<&str> = rest.split('\t').collect();
                        if let Some(pwd) = parts.get(1) {
                            let pwd_trim = pwd.trim();
                            if !pwd_trim.is_empty() {
                                subshell_pwd = Some(pwd_trim.to_string());
                            }
                        }
                        continue;
                    }
                    if let Some((before, rest)) = line.split_once(&meta_marker) {
                        if !before.is_empty() {
                            clean_lines.push(before.to_string());
                            on_chunk(before);
                        }
                        let parts: Vec<&str> = rest.split('\t').collect();
                        if let Some(ec_str) = parts.first() {
                            exit_code = ec_str.trim().parse::<i32>().unwrap_or(0);
                        }
                        let home_trim = parts.get(2).map(|s| s.trim()).unwrap_or("");
                        let final_pwd = subshell_pwd
                            .as_deref()
                            .or_else(|| parts.get(1).map(|s| s.trim()))
                            .unwrap_or("");
                        if !final_pwd.is_empty() {
                            if !home_trim.is_empty() && final_pwd == home_trim {
                                detected_cwd = Some("~".to_string());
                            } else {
                                detected_cwd = Some(final_pwd.to_string());
                            }
                        }
                        if let Some(hn) = parts.get(3) {
                            let hn_trim = hn.trim();
                            if !hn_trim.is_empty() {
                                detected_hostname = Some(hn_trim.to_string());
                            }
                        }
                        break;
                    } else if let Some(err_msg) = line.strip_prefix("__AITERMINAL_SSH_ERR__\t") {
                        clean_lines.push(err_msg.to_string());
                        on_chunk(err_msg);
                    } else if let Some(prompt_body) = line.strip_prefix('\x1e') {
                        // Live unterminated interactive prompt flushed from stdout reader
                        last_clean_was_cr = false;
                        clean_lines.push(prompt_body.to_string());
                        on_chunk(&line);
                    } else {
                        if line == "\n" {
                            last_clean_was_cr = false;
                            on_chunk("\n");
                            continue;
                        }
                        let is_cr = line.starts_with('\r');
                        let body = if is_cr { &line[1..] } else { line.as_str() };
                        let trimmed = body.trim();
                        // Defense-in-depth: if remote shell had PTY echo enabled, filter out leaked bash compound AST script
                        if is_leaked_bash_wrapper_line(trimmed) {
                            continue;
                        }
                        if clean_lines.is_empty() && trimmed.is_empty() {
                            continue;
                        }
                        if last_clean_was_cr {
                            if let Some(last) = clean_lines.last_mut() {
                                *last = body.to_string();
                            } else {
                                clean_lines.push(body.to_string());
                            }
                        } else {
                            clean_lines.push(body.to_string());
                        }
                        last_clean_was_cr = is_cr;
                        on_chunk(&line);
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    // Await streaming output until completion or user interrupt (Ctrl+C)
                    continue;
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    disconnected_unexpectedly = true;
                    break;
                }
            }
        }

        if disconnected_unexpectedly {
            shell.alive = false;
            kill_pid_tree(shell.child_pid);
            if let Some(p) = shell.askpass_file.take() {
                if p.is_dir() {
                    let _ = std::fs::remove_dir_all(&p);
                } else {
                    let _ = std::fs::remove_file(&p);
                }
            }
            drop(shell);
            {
                let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(map) = guard.as_mut() {
                    map.remove(session_id);
                }
            }
            // Transparently retry once on dead connection before initial output
            if attempt == 0 && clean_lines.is_empty() && command.trim() != "exit" {
                continue 'attempt;
            }
            if command.trim() != "exit" {
                return Err("SSH session timed out or disconnected, please click Reconnect".to_string());
            }
            if clean_lines.last().map(|s| s.is_empty()).unwrap_or(false) {
                clean_lines.pop();
            }
            return Ok(CommandOutputResult {
                stdout: clean_lines.join("\n"),
                stderr: if cancel_sent { "^C".to_string() } else { String::new() },
                exit_code: if cancel_sent { 130 } else { exit_code },
                duration_ms: start.elapsed().as_millis() as u64,
                cwd: detected_cwd,
                hostname: detected_hostname,
            });
        }

        // Trim trailing newline from prompt delimiter
        if clean_lines.last().map(|s| s.is_empty()).unwrap_or(false) {
            clean_lines.pop();
        }

        // Dynamic self-learning & seamless in-place inline-PTY retry for unlisted `/dev/tty`-only binaries:
        // If a single user command ran without `script -qefc`, exited immediately with an unanswered
        // password prompt or missing-TTY error, learn it and transparently retry in-place with inline PTY!
        if pty_pass == 0
            && is_user_cmd
            && !used_inline_pty_this_pass
            && !cancel_sent
            && !disconnected_unexpectedly
            && should_auto_retry_inline_pty(trimmed_cmd, &clean_lines, exit_code, pass_start.elapsed())
        {
            remember_dynamic_inline_pty(trimmed_cmd);
            force_inline_pty_retry = true;
            drop(_linux_input_cleanup);
            on_chunk("\x1f__AITERM_RESET__");
            continue;
        }

        shell.last_cols = term_cols;
        if let Some(ref cwd_now) = detected_cwd {
            // Note: if a subshell changed `$PWD` (`subshell_pwd`), the parent persistent shell is still
            // at the prior directory until the next `cd`, so only mark `last_cwd` synchronized when
            // `$PWD` of the persistent shell itself matches `cwd_now`!
            if subshell_pwd.is_none() {
                shell.last_cwd = Some(cwd_now.clone());
            } else {
                shell.last_cwd = None;
            }
        } else {
            shell.last_cwd = None;
        }

        return Ok(CommandOutputResult {
            stdout: clean_lines.join("\n"),
            stderr: if cancel_sent { "^C".to_string() } else { String::new() },
            exit_code: if cancel_sent { 130 } else { exit_code },
            duration_ms: start.elapsed().as_millis() as u64,
            cwd: detected_cwd,
            hostname: detected_hostname,
        });
        } // end for pty_pass in 0..2
    }

    Err("Failed to establish persistent SSH command channel".to_string())
}

/// Executes a silent utility command (e.g., `dir`, `more`, `mkdir`, `rename`, `delete`)
/// over an established SSH switch CLI session with automatic paging enabled.
pub fn run_ssh_switch_utility_command(
    sess: &RemoteSessionConfig,
    command: &str,
    timeout_secs: u64,
    auto_confirm: bool,
) -> Result<String, String> {
    let session_id = &sess.id;
    let host = sess.host.as_deref().unwrap_or("127.0.0.1");
    let port = sess.port.unwrap_or(22);

    let shell_arc = {
        let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        if let Some(existing) = map.get(session_id) {
            Arc::clone(existing)
        } else {
            drop(guard);
            let new_shell = spawn_persistent_ssh_shell(
                host,
                port,
                sess.user.as_deref(),
                sess.password.as_deref(),
                sess.key_path.as_deref(),
                sess.jump_host.as_deref(),
                None,
                sess.ssh_algorithms.as_deref(),
                sess.x11_forwarding.unwrap_or(false),
                sess.x11_display.as_deref(),
                true,
            )?;
            let is_sw = new_shell.is_switch;
            let arc = Arc::new(Mutex::new(new_shell));
            let mut guard2 = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            guard2.get_or_insert_with(HashMap::new).insert(session_id.clone(), Arc::clone(&arc));
            mark_ssh_switch_session(session_id, is_sw);
            arc
        }
    };

    let mut shell = shell_arc.lock().unwrap_or_else(|e| e.into_inner());
    if !shell.alive {
        return Err("SSH switch session is not connected".to_string());
    }
    if !shell.is_switch {
        return Err("SSH session is not a network switch".to_string());
    }

    // Drain any residual data
    while shell.line_rx.try_recv().is_ok() {}

    // On Cisco IOS config views (`Switch(config)#`), prefix `do ` for exec-level file commands
    let trimmed_cmd = command.trim();
    let effective_cmd = if shell.last_prompt.contains("(config") && !trimmed_cmd.to_ascii_lowercase().starts_with("do ") {
        format!("do {}", trimmed_cmd)
    } else {
        trimmed_cmd.to_string()
    };

    let payload = format!("{}\r", effective_cmd);
    shell
        .stdin
        .write_all(payload.as_bytes())
        .and_then(|_| shell.stdin.flush())
        .map_err(|e| format!("Failed to send switch utility command: {}", e))?;

    let start_time = Instant::now();
    let mut last_activity = Instant::now();
    let max_wait = Duration::from_secs(timeout_secs.max(5));
    let mut full_output = String::new();
    let mut has_seen_echo = false;
    let mut has_seen_output = false;
    let mut confirmed = false;

    loop {
        if start_time.elapsed() > max_wait || last_activity.elapsed() > Duration::from_secs(8) {
            break;
        }
        match shell.line_rx.recv_timeout(Duration::from_millis(40)) {
            Ok(line) => {
                last_activity = Instant::now();
                let clean_line = apply_backspaces(&line);
                let trimmed = clean_line.trim();

                if trimmed == "---- More ----"
                    || trimmed == "--More--"
                    || (trimmed.starts_with("---- More") && trimmed.ends_with("----"))
                {
                    let _ = shell.stdin.write_all(b" ").and_then(|_| shell.stdin.flush());
                    continue;
                }

                if auto_confirm && !confirmed && is_interactive_prompt_text(trimmed) {
                    confirmed = true;
                    let _ = shell.stdin.write_all(b"Y\r").and_then(|_| shell.stdin.flush());
                    continue;
                }

                let is_echo = !effective_cmd.is_empty()
                    && !has_seen_output
                    && (trimmed == effective_cmd
                        || trimmed.ends_with(&effective_cmd)
                        || (trimmed.starts_with('<') && trimmed.ends_with(&effective_cmd))
                        || (trimmed.starts_with('[') && trimmed.ends_with(&effective_cmd)));
                if is_echo {
                    has_seen_echo = true;
                    continue;
                }

                if is_telnet_prompt(trimmed) {
                    let prompt_changed = !shell.last_prompt.is_empty() && trimmed != shell.last_prompt;
                    if !prompt_changed && !has_seen_echo && !has_seen_output && start_time.elapsed() < Duration::from_millis(600) {
                        continue;
                    }
                    shell.last_prompt = trimmed.to_string();
                    break;
                }

                has_seen_output = true;
                let line_final = clean_telnet_pager_markers(&clean_line);
                full_output.push_str(&line_final);
                full_output.push('\n');
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if last_activity.elapsed() > Duration::from_millis(800) && has_seen_output {
                    if let Some(last_l) = full_output.trim_end().lines().last() {
                        if is_telnet_prompt(last_l.trim()) {
                            shell.last_prompt = last_l.trim().to_string();
                            break;
                        }
                    }
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                shell.alive = false;
                return Err("SSH switch session disconnected".to_string());
            }
        }
    }

    Ok(clean_switch_final_output(&full_output, &effective_cmd))
}

/// Executes lightweight probe over persistent SSH channel
pub fn run_ssh_quick_probe(
    sess: &RemoteSessionConfig,
    probe_cmd: &str,
    cwd: Option<&str>,
) -> Result<String, String> {
    if is_ssh_session_switch(&sess.id) {
        return Err("Session is a network switch; quick Linux probes are prohibited".to_string());
    }
    let probe_id = format!(
        "probe_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    let res = run_ssh_command_streaming(sess, &probe_id, probe_cmd, cwd, None, |_| {}, || false)?;
    Ok(res.stdout)
}

/// Retrieves native command history for session
pub fn get_session_command_history(sess: Option<&RemoteSessionConfig>) -> Vec<String> {
    if let Some(s) = sess {
        if s.session_type == "ssh" {
            // Network switch CLI appliances do not have bash/zsh history files; skip probe to avoid hanging switch shell
            let is_switch = {
                let guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
                guard.as_ref()
                    .and_then(|map| map.get(&s.id))
                    .map(|arc| arc.lock().unwrap_or_else(|e| e.into_inner()).is_switch)
                    .unwrap_or(false)
            };
            if is_switch {
                return Vec::new();
            }
            let hist_cmd = "cat \"${HISTFILE:-$HOME/.bash_history}\" ~/.zsh_history 2>/dev/null | sed 's/^: [0-9]*:[0-9]*;//' | grep -v '^#[0-9]\\{9,\\}$' | tail -n 500";
            if let Ok(out) = run_ssh_quick_probe(s, hist_cmd, None) {
                let mut list: Vec<String> = Vec::new();
                for line in out.lines() {
                    let t = line.trim();
                    if t.is_empty()
                        || t.contains("__AITERMINAL_")
                        || t.starts_with("shopt -s expand_aliases")
                        || t.starts_with("export HISTFILE=")
                    {
                        continue;
                    }
                    if list.last().map(|last| last != t).unwrap_or(true) {
                        list.push(t.to_string());
                    }
                }
                return list;
            }
            return Vec::new();
        }
    }

    get_local_system_history()
}

/// Reads host native terminal history from file
pub fn get_local_system_history() -> Vec<String> {
    let mut raw_lines: Vec<String> = Vec::new();

    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            let ps_hist = std::path::PathBuf::from(appdata)
                .join("Microsoft")
                .join("Windows")
                .join("PowerShell")
                .join("PSReadLine")
                .join("ConsoleHost_history.txt");
            if let Ok(content) = std::fs::read_to_string(ps_hist) {
                for l in content.lines() {
                    raw_lines.push(l.to_string());
                }
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(home) = std::env::var("HOME") {
            let home_path = std::path::PathBuf::from(home);
            for file_name in &[".bash_history", ".zsh_history"] {
                let p = home_path.join(file_name);
                if let Ok(content) = std::fs::read_to_string(p) {
                    for l in content.lines() {
                        let cleaned = if let Some(idx) = l.find(';') {
                            if l.starts_with(": ") {
                                &l[idx + 1..]
                            } else {
                                l
                            }
                        } else {
                            l
                        };
                        raw_lines.push(cleaned.to_string());
                    }
                }
            }
        }
    }

    let start_idx = raw_lines.len().saturating_sub(500);
    let mut result: Vec<String> = Vec::new();
    for line in &raw_lines[start_idx..] {
        let t = line.trim();
        if t.is_empty() || t.contains("__AITERMINAL_") {
            continue;
        }
        if result.last().map(|last| last != t).unwrap_or(true) {
            result.push(t.to_string());
        }
    }
    result
}

/// Appends local command to native history file for bidirectional sync
pub fn append_local_system_history(command: &str) {
    let trimmed = command.trim();
    if trimmed.is_empty() || trimmed.contains('\n') || trimmed.contains("__AITERMINAL_") {
        return;
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            let ps_dir = std::path::PathBuf::from(appdata)
                .join("Microsoft")
                .join("Windows")
                .join("PowerShell")
                .join("PSReadLine");
            let _ = std::fs::create_dir_all(&ps_dir);
            let ps_hist = ps_dir.join("ConsoleHost_history.txt");
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(ps_hist) {
                let _ = writeln!(f, "{}", trimmed);
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(home) = std::env::var("HOME") {
            let hist_path = std::path::PathBuf::from(home).join(".bash_history");
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(hist_path) {
                let _ = writeln!(f, "{}", trimmed);
            }
        }
    }
}

/// Local persistent PowerShell / Bash channel pool
struct PersistentLocalShell {
    child_pid: u32,
    stdin: std::process::ChildStdin,
    line_rx: std::sync::mpsc::Receiver<String>,
    alive: bool,
}

/// Decodes raw output bytes from local shell/processes.
/// Tries UTF-8 first. If invalid UTF-8 bytes are found (e.g. Windows console tools like
/// ipconfig.exe, ping.exe outputting GBK / CP936 on Simplified Chinese Windows),
/// falls back to GBK decoding to prevent mojibake diamonds (\u{FFFD}).
pub fn decode_local_output(buf: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(buf) {
        s.to_string()
    } else {
        let (cow, _, had_errors) = encoding_rs::GBK.decode(buf);
        if !had_errors {
            cow.to_string()
        } else {
            String::from_utf8_lossy(buf).to_string()
        }
    }
}

static PERSISTENT_LOCAL_SHELL_POOL: Mutex<Vec<Arc<Mutex<PersistentLocalShell>>>> = Mutex::new(Vec::new());

fn spawn_persistent_local_shell(initial_cwd: Option<&str>) -> Result<PersistentLocalShell, String> {
    let mut cmd = if cfg!(target_os = "windows") {
        let mut c = std::process::Command::new("powershell.exe");
        c.args(&[
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "-",
        ]);
        c
    } else {
        let mut c = std::process::Command::new("bash");
        c.args(&["--norc", "--noprofile", "-s"]);
        c
    };

    if let Some(dir) = initial_cwd {
        if !dir.trim().is_empty() && dir.trim() != "~" {
            let _ = cmd.current_dir(dir);
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("CLICOLOR", "1");
    cmd.env("CLICOLOR_FORCE", "1");
    cmd.env("FORCE_COLOR", "1");
    cmd.env("CARGO_TERM_COLOR", "always");
    cmd.env("PY_COLORS", "1");
    cmd.stdin(std::process::Stdio::piped());
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| format!("Failed to start local persistent terminal process: {}", e))?;
    let child_pid = child.id();
    let mut stdin = child.stdin.take().ok_or("Failed to open local terminal stdin")?;
    let stdout = child.stdout.take().ok_or("Failed to open local terminal stdout")?;
    let stderr = child.stderr.take().ok_or("Failed to open local terminal stderr")?;

    let (line_tx, line_rx) = std::sync::mpsc::channel::<String>();
    let tx_err = line_tx.clone();

    std::thread::spawn(move || {
        use std::io::BufRead;
        let mut reader = std::io::BufReader::new(stdout);
        let mut buf = Vec::new();
        while let Ok(n) = reader.read_until(b'\n', &mut buf) {
            if n == 0 {
                break;
            }
            while buf.ends_with(b"\n") || buf.ends_with(b"\r") {
                buf.pop();
            }
            let l = decode_local_output(&buf);
            buf.clear();
            if line_tx.send(l).is_err() {
                break;
            }
        }
        if !buf.is_empty() {
            let _ = line_tx.send(decode_local_output(&buf));
        }
    });

    std::thread::spawn(move || {
        use std::io::BufRead;
        let mut reader = std::io::BufReader::new(stderr);
        let mut buf = Vec::new();
        while let Ok(n) = reader.read_until(b'\n', &mut buf) {
            if n == 0 {
                break;
            }
            while buf.ends_with(b"\n") || buf.ends_with(b"\r") {
                buf.pop();
            }
            let l = decode_local_output(&buf);
            buf.clear();
            if !l.trim().is_empty() && tx_err.send(l).is_err() {
                break;
            }
        }
        if !buf.is_empty() {
            let l = decode_local_output(&buf);
            if !l.trim().is_empty() {
                let _ = tx_err.send(l);
            }
        }
    });

    let init_script = if cfg!(target_os = "windows") {
        "chcp 65001 >$null\n$__ait_utf8 = [System.Text.UTF8Encoding]::new($false)\n[Console]::InputEncoding = $__ait_utf8\n[Console]::OutputEncoding = $__ait_utf8\n$OutputEncoding = $__ait_utf8\nif (Get-Variable -Name PSStyle -ErrorAction SilentlyContinue) { $PSStyle.OutputRendering = 'Ansi' }\nfunction prompt { \"\" }\nfunction ll { Get-ChildItem -Force @args }\nfunction la { Get-ChildItem -Force @args }\n[Console]::Out.WriteLine(\"__AITERMINAL_LOCAL_READY__\")\n[Console]::Out.Flush()\n"
    } else {
        "shopt -s expand_aliases 2>/dev/null\n[ -z \"$LS_COLORS\" ] && command -v dircolors >/dev/null 2>&1 && eval \"$(dircolors -b 2>/dev/null)\"\nunalias ll la 2>/dev/null\nll() { ls -l --color=always \"$@\"; }\nla() { ls -A --color=always \"$@\"; }\necho \"__AITERMINAL_LOCAL_READY__\"\n"
    };

    if let Err(e) = stdin.write_all(init_script.as_bytes()).and_then(|_| stdin.flush()) {
        kill_pid_tree(child_pid);
        return Err(format!("Failed to write local terminal init command: {}", e));
    }

    let wait_start = Instant::now();
    let mut ready = false;
    while wait_start.elapsed() < Duration::from_millis(4000) {
        match line_rx.recv_timeout(Duration::from_millis(50)) {
            Ok(line) => {
                if line.trim().contains("__AITERMINAL_LOCAL_READY__") {
                    ready = true;
                    break;
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    if !ready {
        kill_pid_tree(child_pid);
        return Err("Local persistent terminal initialization timed out".to_string());
    }

    Ok(PersistentLocalShell {
        child_pid,
        stdin,
        line_rx,
        alive: true,
    })
}

/// Pre-warms local persistent PowerShell / Bash process in background
pub fn prewarm_persistent_local_shell(initial_cwd: Option<&str>) {
    {
        let mut guard = PERSISTENT_LOCAL_SHELL_POOL.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|s| s.try_lock().map(|g| g.alive).unwrap_or(true));
        let idle_count = guard
            .iter()
            .filter(|s| s.try_lock().map(|g| g.alive).unwrap_or(false))
            .count();
        if idle_count >= 1 {
            return;
        }
    }

    if let Ok(shell) = spawn_persistent_local_shell(initial_cwd) {
        let mut guard = PERSISTENT_LOCAL_SHELL_POOL.lock().unwrap_or_else(|e| e.into_inner());
        guard.push(Arc::new(Mutex::new(shell)));
    }
}

/// Streams command execution through local persistent channel pool
pub fn run_local_command_streaming<F, C>(
    execution_id: &str,
    command: &str,
    cwd: Option<&str>,
    mut on_chunk: F,
    is_cancelled: C,
) -> Result<CommandOutputResult, String>
where
    F: FnMut(&str),
    C: Fn() -> bool,
{
    let start = Instant::now();

    if execution_id.starts_with("output-") {
        append_local_system_history(command);
    }

    for attempt in 0..2 {
        let shell_arc = {
            let mut guard = PERSISTENT_LOCAL_SHELL_POOL.lock().unwrap_or_else(|e| e.into_inner());
            guard.retain(|s| s.try_lock().map(|g| g.alive).unwrap_or(true));
            let idle = guard
                .iter()
                .find(|s| s.try_lock().map(|g| g.alive).unwrap_or(false))
                .cloned();
            if let Some(existing) = idle {
                existing
            } else {
                drop(guard);
                let new_shell = spawn_persistent_local_shell(cwd)?;
                let arc = Arc::new(Mutex::new(new_shell));
                let mut guard2 = PERSISTENT_LOCAL_SHELL_POOL.lock().unwrap_or_else(|e| e.into_inner());
                guard2.push(Arc::clone(&arc));
                arc
            }
        };

        let mut shell = shell_arc.lock().unwrap_or_else(|e| e.into_inner());
        if !shell.alive {
            drop(shell);
            let mut guard = PERSISTENT_LOCAL_SHELL_POOL.lock().unwrap_or_else(|e| e.into_inner());
            guard.retain(|s| !Arc::ptr_eq(s, &shell_arc));
            continue;
        }

        while shell.line_rx.try_recv().is_ok() {}

        let safe_exec_tag = execution_id.replace('-', "_");
        let meta_prefix = format!("__AITERMINAL_META_{}__", safe_exec_tag);

        let payload = if cfg!(target_os = "windows") {
            let cd_stmt = match cwd {
                Some(dir) if !dir.trim().is_empty() && dir.trim() != "~" => {
                    let escaped = dir.trim().replace('\'', "''");
                    format!("Set-Location -LiteralPath '{}' -ErrorAction SilentlyContinue\n", escaped)
                }
                _ => String::new(),
            };
            // Windows PowerShell 5.1 opens its `-Command -` stdin StreamReader with the system OEM
            // codepage (e.g. CP936/GBK) at process startup, ignoring later `[Console]::InputEncoding`
            // updates. Tunnel any non-ASCII script or CWD through pure-ASCII Base64 + UTF-8 decode so
            // CJK/Unicode literals (e.g. Format-Table Chinese headers) never suffer UTF-8-as-GBK mojibake.
            let exec_body = if cd_stmt.is_ascii() && command.is_ascii() {
                format!("{}$global:LASTEXITCODE = 0\n{}", cd_stmt, command)
            } else {
                use base64::Engine as _;
                let combined = format!("{}$global:LASTEXITCODE = 0\n{}", cd_stmt, command);
                let b64 = base64::engine::general_purpose::STANDARD.encode(combined.as_bytes());
                format!(
                    "Invoke-Expression ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('{}')))",
                    b64
                )
            };
            format!(
                "{}\n$__ec = if ($? -eq $false -and ($LASTEXITCODE -eq $null -or $LASTEXITCODE -eq 0)) {{ 1 }} elseif ($LASTEXITCODE -ne $null) {{ $LASTEXITCODE }} else {{ 0 }}\n[Console]::Out.WriteLine(\"`n{}`t$__ec`t\" + (Get-Location).Path + \"`t\" + $HOME + \"`t\" + $env:COMPUTERNAME)\n[Console]::Out.Flush()\n",
                exec_body, meta_prefix
            )
        } else {
            let cd_stmt = match cwd {
                Some(dir) if !dir.trim().is_empty() && dir.trim() != "~" => {
                    let escaped = dir.trim().replace('\'', "'\\''");
                    format!("cd '{}' 2>/dev/null;\n", escaped)
                }
                _ => String::new(),
            };
            format!(
                "{}{{ {}\n}} </dev/null\n__aiterm_ec=$?\nprintf \"\\n{}\\t%d\\t%s\\t%s\\t%s\\n\" \"$__aiterm_ec\" \"$(pwd 2>/dev/null)\" \"$HOME\" \"$(hostname -s 2>/dev/null || hostname 2>/dev/null)\"\n",
                cd_stmt, command, meta_prefix
            )
        };

        if shell.stdin.write_all(payload.as_bytes()).and_then(|_| shell.stdin.flush()).is_err() {
            shell.alive = false;
            kill_pid_tree(shell.child_pid);
            drop(shell);
            let mut guard = PERSISTENT_LOCAL_SHELL_POOL.lock().unwrap_or_else(|e| e.into_inner());
            guard.retain(|s| !Arc::ptr_eq(s, &shell_arc));
            if attempt == 0 {
                continue;
            }
            return Err("Local persistent terminal channel disconnected, please retry".to_string());
        }

        let mut clean_lines: Vec<String> = Vec::new();
        let mut detected_cwd: Option<String> = None;
        let mut detected_hostname: Option<String> = None;
        let mut exit_code: i32 = 0;
        let mut disconnected_unexpectedly = false;

        loop {
            if is_cancelled() {
                shell.alive = false;
                kill_pid_tree(shell.child_pid);
                drop(shell);
                {
                    let mut guard = PERSISTENT_LOCAL_SHELL_POOL.lock().unwrap_or_else(|e| e.into_inner());
                    guard.retain(|s| !Arc::ptr_eq(s, &shell_arc));
                }
                let cwd_bg = cwd.map(|s| s.to_string());
                std::thread::spawn(move || {
                    prewarm_persistent_local_shell(cwd_bg.as_deref());
                });

                return Ok(CommandOutputResult {
                    stdout: clean_lines.join("\n"),
                    stderr: "^C".to_string(),
                    exit_code: 130,
                    duration_ms: start.elapsed().as_millis() as u64,
                    cwd: detected_cwd,
                    hostname: detected_hostname,
                });
            }

            match shell.line_rx.recv_timeout(Duration::from_millis(35)) {
                Ok(line) => {
                    if let Some(rest) = line.strip_prefix(&format!("{}\t", meta_prefix)) {
                        let parts: Vec<&str> = rest.split('\t').collect();
                        if let Some(ec_str) = parts.first() {
                            exit_code = ec_str.trim().parse::<i32>().unwrap_or(0);
                        }
                        if let Some(pwd) = parts.get(1) {
                            let pwd_trim = pwd.trim();
                            if !pwd_trim.is_empty() {
                                detected_cwd = Some(pwd_trim.to_string());
                            }
                        }
                        if let Some(hn) = parts.get(3) {
                            let hn_trim = hn.trim();
                            if !hn_trim.is_empty() {
                                detected_hostname = Some(hn_trim.to_string());
                            }
                        }
                        break;
                    } else {
                        clean_lines.push(line.clone());
                        on_chunk(&line);
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    continue;
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    disconnected_unexpectedly = true;
                    break;
                }
            }
        }

        if disconnected_unexpectedly {
            shell.alive = false;
            kill_pid_tree(shell.child_pid);
            drop(shell);
            {
                let mut guard = PERSISTENT_LOCAL_SHELL_POOL.lock().unwrap_or_else(|e| e.into_inner());
                guard.retain(|s| !Arc::ptr_eq(s, &shell_arc));
            }
            if attempt == 0 && clean_lines.is_empty() && command.trim() != "exit" {
                continue;
            }
        }

        if clean_lines.last().map(|s| s.is_empty()).unwrap_or(false) {
            clean_lines.pop();
        }

        return Ok(CommandOutputResult {
            stdout: clean_lines.join("\n"),
            stderr: String::new(),
            exit_code,
            duration_ms: start.elapsed().as_millis() as u64,
            cwd: detected_cwd,
            hostname: detected_hostname,
        });
    }

    Err("Failed to establish local terminal channel".to_string())
}

/// Executes remote SSH command with working directory and hostname tracking
pub fn run_ssh_command_with_cwd(
    host: &str,
    port: u16,
    user: Option<&str>,
    password: Option<&str>,
    key_path: Option<&str>,
    jump_host: Option<&str>,
    command: &str,
    cwd: Option<&str>,
    timeout_ms: u64,
) -> Result<CommandOutputResult, String> {
    let cd_prefix = match cwd {
        Some(dir) if !dir.trim().is_empty() && dir.trim() != "~" => {
            let escaped = dir.trim().replace('\'', "'\\''");
            format!("cd '{}' 2>/dev/null;\n", escaped)
        }
        _ => String::new(),
    };

    let wrapped_cmd = format!(
        "{}{}\n__aiterm_ec=$?\nprintf \"\\n__AITERMINAL_META__\\t%s\\t%s\\t%s\\n\" \"$(pwd 2>/dev/null)\" \"$HOME\" \"$(hostname -s 2>/dev/null || hostname 2>/dev/null || uname -n 2>/dev/null)\"\nexit $__aiterm_ec",
        cd_prefix, command
    );

    let mut res = run_ssh_command(host, port, user, password, key_path, jump_host, &wrapped_cmd, timeout_ms)?;

    let mut clean_lines: Vec<&str> = Vec::new();
    let mut detected_cwd: Option<String> = None;
    let mut detected_hostname: Option<String> = None;

    for line in res.stdout.lines() {
        if let Some(rest) = line.strip_prefix("__AITERMINAL_META__\t") {
            let parts: Vec<&str> = rest.split('\t').collect();
            if let Some(pwd) = parts.first() {
                let pwd_trim = pwd.trim();
                let home_trim = parts.get(1).map(|s| s.trim()).unwrap_or("");
                if !pwd_trim.is_empty() {
                    if !home_trim.is_empty() && pwd_trim == home_trim {
                        detected_cwd = Some("~".to_string());
                    } else {
                        detected_cwd = Some(pwd_trim.to_string());
                    }
                }
            }
            if let Some(hn) = parts.get(2) {
                let hn_trim = hn.trim();
                if !hn_trim.is_empty() {
                    detected_hostname = Some(hn_trim.to_string());
                }
            }
        } else {
            clean_lines.push(line);
        }
    }

    res.stdout = clean_lines.join("\n");
    res.cwd = detected_cwd;
    res.hostname = detected_hostname;
    Ok(res)
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DiskMountInfo {
    pub filesystem: String,
    pub mount_point: String,
    pub used_gb: f32,
    pub total_gb: f32,
    pub percent: f32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SystemMetrics {
    pub os_name: String,
    pub os_kernel: Option<String>,
    pub hostname: Option<String>,
    pub cpu_usage: f32,
    pub cpu_cores: usize,
    pub memory_used_mb: u64,
    pub memory_total_mb: u64,
    pub memory_percent: f32,
    pub disk_used_gb: f32,
    pub disk_total_gb: f32,
    pub disk_percent: f32,
    pub disks: Vec<DiskMountInfo>,
    pub uptime: String,
    pub ip: String,
    pub net_upload_speed: String,
    pub net_download_speed: String,
    pub welcome_banner: Option<String>,
}

#[derive(Clone)]
struct HostTrackedStats {
    last_rx_bytes: u64,
    last_tx_bytes: u64,
    last_cpu_idle: u64,
    last_cpu_total: u64,
    last_mem_used_mb: u64,
    last_cpu_usage: f32,
    last_net_up: String,
    last_net_down: String,
    last_time: Instant,
}

static STATS_TRACKER: Mutex<Option<HashMap<String, HostTrackedStats>>> = Mutex::new(None);

pub fn format_network_speed(bytes_per_sec: f32) -> String {
    if bytes_per_sec >= 1024.0 * 1024.0 {
        format!("{:.1} MB/s", bytes_per_sec / (1024.0 * 1024.0))
    } else if bytes_per_sec >= 1024.0 {
        format!("{:.1} KB/s", bytes_per_sec / 1024.0)
    } else {
        format!("{:.0} B/s", bytes_per_sec)
    }
}

#[derive(Clone)]
pub struct SessionMonitorHandle {
    pub metrics: Arc<Mutex<Option<SystemMetrics>>>,
    pub is_connected: Arc<Mutex<bool>>,
    pub last_error: Arc<Mutex<Option<String>>>,
    pub child_pid: u32,
    pub askpass_file: Option<std::path::PathBuf>,
}

static ACTIVE_MONITORS: Mutex<Option<HashMap<String, SessionMonitorHandle>>> = Mutex::new(None);

fn parse_metrics_block(
    block_lines: &[String],
    host: &str,
    os_name: &str,
    os_kernel: Option<&str>,
    hostname: Option<&str>,
    cpu_cores: usize,
    last_rx: &mut Option<u64>,
    last_tx: &mut Option<u64>,
    last_cpu_idle: &mut Option<u64>,
    last_cpu_total: &mut Option<u64>,
    last_time: &mut Instant,
) -> SystemMetrics {
    let mut uptime = "Running".to_string();
    let mut cur_rx: Option<u64> = None;
    let mut cur_tx: Option<u64> = None;
    let mut parsed_cpu_idle: Option<u64> = None;
    let mut parsed_cpu_total: Option<u64> = None;
    let mut memory_used_mb = 0u64;
    let mut memory_total_mb = 1u64;
    let mut disk_used_gb = 0.0f32;
    let mut disk_total_gb = 1.0f32;
    let mut disks: Vec<DiskMountInfo> = Vec::new();
    let mut dynamic_hostname: Option<String> = hostname.map(|s| s.to_string());
    let mut dynamic_ip: Option<String> = None;

    for line in block_lines {
        let trim = line.trim();
        if trim.is_empty() {
            continue;
        }

        if let Some(hn) = trim.strip_prefix("HOSTNAME=") {
            let hn_clean = hn.trim();
            if !hn_clean.is_empty() {
                dynamic_hostname = Some(hn_clean.to_string());
            }
            continue;
        }

        if let Some(raw_ip) = trim.strip_prefix("IP=") {
            let ip_clean = raw_ip.trim();
            if !ip_clean.is_empty() && ip_clean != "127.0.0.1" && ip_clean != "localhost" {
                dynamic_ip = Some(ip_clean.to_string());
            }
            continue;
        }

        if let Some(disk_raw) = trim.strip_prefix("DISK=") {
            let parts: Vec<&str> = disk_raw.split('|').collect();
            if parts.len() >= 4 {
                let fs = parts[0].trim().to_string();
                let mount = parts[1].trim().to_string();
                let total_m: f32 = parts[2].trim().parse().unwrap_or(0.0);
                let used_m: f32 = parts[3].trim().parse().unwrap_or(0.0);
                if total_m > 0.0 {
                    let t_gb = (total_m / 1024.0 * 10.0).round() / 10.0;
                    let u_gb = (used_m / 1024.0 * 10.0).round() / 10.0;
                    let pct = ((used_m / total_m) * 100.0 * 10.0).round() / 10.0;
                    if mount == "/" || disk_total_gb <= 1.0 {
                        disk_total_gb = t_gb.max(0.1);
                        disk_used_gb = u_gb;
                    }
                    disks.push(DiskMountInfo {
                        filesystem: fs,
                        mount_point: mount,
                        used_gb: u_gb,
                        total_gb: t_gb,
                        percent: pct,
                    });
                }
            }
            continue;
        }

        // 1. uptime: "/proc/uptime" has two numbers, e.g. "123456.78 234567.89"
        if uptime == "Running" && trim.contains('.') && !trim.contains('/') && !trim.starts_with("cpu") && !trim.contains(':') {
            if let Some(first) = trim.split_whitespace().next() {
                if let Ok(secs) = first.parse::<f64>() {
                    let total_secs = secs as u64;
                    let days = total_secs / 86400;
                    let hours = (total_secs % 86400) / 3600;
                    let mins = (total_secs % 3600) / 60;
                    uptime = if days > 0 {
                        format!("{}d {}h", days, hours)
                    } else if hours > 0 {
                        format!("{}h {}m", hours, mins)
                    } else {
                        format!("{}m", mins)
                    };
                    continue;
                }
            }
        }

        // 2. net rx tx: "rx_bytes tx_bytes"
        if cur_rx.is_none() && trim.chars().all(|c| c.is_ascii_digit() || c.is_whitespace()) && trim.contains(' ') {
            let parts: Vec<&str> = trim.split_whitespace().collect();
            if parts.len() >= 2 {
                if let (Ok(rx), Ok(tx)) = (parts[0].parse::<u64>(), parts[1].parse::<u64>()) {
                    cur_rx = Some(rx);
                    cur_tx = Some(tx);
                    continue;
                }
            }
        }

        // 3. cpu stat: "cpu 123 456 ..."
        if trim.starts_with("cpu ") {
            let parts: Vec<&str> = trim.split_whitespace().collect();
            if parts.len() >= 5 {
                let user: u64 = parts[1].parse().unwrap_or(0);
                let nice: u64 = parts[2].parse().unwrap_or(0);
                let system: u64 = parts[3].parse().unwrap_or(0);
                let idle: u64 = parts[4].parse().unwrap_or(0);
                let iowait: u64 = parts.get(5).and_then(|s| s.parse().ok()).unwrap_or(0);
                let irq: u64 = parts.get(6).and_then(|s| s.parse().ok()).unwrap_or(0);
                let softirq: u64 = parts.get(7).and_then(|s| s.parse().ok()).unwrap_or(0);
                let steal: u64 = parts.get(8).and_then(|s| s.parse().ok()).unwrap_or(0);

                let idle_all = idle + iowait;
                let total = user + nice + system + idle + iowait + irq + softirq + steal;
                parsed_cpu_idle = Some(idle_all);
                parsed_cpu_total = Some(total);
            }
            continue;
        }

        // 4. meminfo: "MemTotal: 4096000 kB"
        if trim.starts_with("MemTotal:") {
            if let Some(val_str) = trim.split_whitespace().nth(1) {
                if let Ok(kb) = val_str.parse::<u64>() {
                    memory_total_mb = kb / 1024;
                }
            }
            continue;
        } else if trim.starts_with("MemAvailable:") {
            if let Some(val_str) = trim.split_whitespace().nth(1) {
                if let Ok(kb) = val_str.parse::<u64>() {
                    let avail_mb = kb / 1024;
                    memory_used_mb = memory_total_mb.saturating_sub(avail_mb);
                }
            }
            continue;
        }

        // 5. Compatible with single-line df -m /
        if disks.is_empty() && (trim.ends_with(" /") || (trim.contains('/') && !trim.starts_with("Filesystem"))) {
            let parts: Vec<&str> = trim.split_whitespace().collect();
            if parts.len() >= 4 {
                let total_m: f32 = parts[1].parse().unwrap_or(1024.0);
                let used_m: f32 = parts[2].parse().unwrap_or(0.0);
                disk_total_gb = (total_m / 1024.0 * 10.0).round() / 10.0;
                disk_used_gb = (used_m / 1024.0 * 10.0).round() / 10.0;
                let pct = if disk_total_gb > 0.0 {
                    ((disk_used_gb / disk_total_gb) * 100.0 * 10.0).round() / 10.0
                } else {
                    0.0
                };
                disks.push(DiskMountInfo {
                    filesystem: parts[0].to_string(),
                    mount_point: parts.last().unwrap_or(&"/").to_string(),
                    used_gb: disk_used_gb,
                    total_gb: disk_total_gb,
                    percent: pct,
                });
            }
            continue;
        }
    }

    let memory_percent = if memory_total_mb > 0 {
        ((memory_used_mb as f32 / memory_total_mb as f32) * 100.0 * 10.0).round() / 10.0
    } else {
        0.0
    };

    let disk_percent = if disk_total_gb > 0.0 {
        ((disk_used_gb / disk_total_gb) * 100.0 * 10.0).round() / 10.0
    } else {
        0.0
    };

    let elapsed_secs = last_time.elapsed().as_secs_f32().max(0.1);
    *last_time = Instant::now();

    let mut net_upload_speed = "0.0 KB/s".to_string();
    let mut net_download_speed = "0.0 KB/s".to_string();

    if let (Some(rx), Some(tx)) = (cur_rx, cur_tx) {
        if let (Some(prx), Some(ptx)) = (*last_rx, *last_tx) {
            let rx_diff = if rx >= prx { rx - prx } else { 0 };
            let tx_diff = if tx >= ptx { tx - ptx } else { 0 };
            net_download_speed = format_network_speed(rx_diff as f32 / elapsed_secs);
            net_upload_speed = format_network_speed(tx_diff as f32 / elapsed_secs);
        }
        *last_rx = Some(rx);
        *last_tx = Some(tx);
    }

    let mut cpu_usage = 10.0f32;
    if let (Some(idle), Some(total)) = (parsed_cpu_idle, parsed_cpu_total) {
        if let (Some(pidle), Some(ptotal)) = (*last_cpu_idle, *last_cpu_total) {
            if total > ptotal && idle >= pidle {
                let total_diff = total - ptotal;
                let idle_diff = idle - pidle;
                if total_diff > 0 {
                    let active = total_diff.saturating_sub(idle_diff);
                    cpu_usage = ((active as f32 / total_diff as f32) * 100.0 * 10.0).round() / 10.0;
                }
            }
        }
        *last_cpu_idle = Some(idle);
        *last_cpu_total = Some(total);
    }

    SystemMetrics {
        os_name: os_name.to_string(),
        os_kernel: os_kernel.map(|s| s.to_string()),
        hostname: dynamic_hostname,
        cpu_usage,
        cpu_cores,
        memory_used_mb,
        memory_total_mb,
        memory_percent,
        disk_used_gb,
        disk_total_gb,
        disk_percent,
        disks,
        uptime,
        ip: dynamic_ip.unwrap_or_else(|| {
            if host != "127.0.0.1" && host != "localhost" {
                host.to_string()
            } else {
                "127.0.0.1".to_string()
            }
        }),
        net_upload_speed,
        net_download_speed,
        welcome_banner: None,
    }
}

/// Gets or creates persistent SSH monitoring heartbeat stream
pub fn get_or_create_session_metrics(sess: &RemoteSessionConfig) -> Result<SystemMetrics, String> {
    let session_id = &sess.id;
    let host = sess.host.as_deref().unwrap_or("127.0.0.1");
    let port = sess.port.unwrap_or(22);
    let user = sess.user.as_deref();
    let password = sess.password.as_deref();
    let key_path = sess.key_path.as_deref();

    // 0. Check if this is an SSH network switch shell - never run Linux monitoring scripts on switch CLI
    {
        let guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(map) = guard.as_ref() {
            if let Some(shell_arc) = map.get(session_id) {
                let shell = shell_arc.lock().unwrap_or_else(|e| e.into_inner());
                if shell.is_switch {
                    return Ok(SystemMetrics {
                        os_name: "Network Switch CLI".to_string(),
                        os_kernel: None,
                        hostname: shell.hostname.clone(),
                        cpu_usage: 0.0,
                        cpu_cores: 1,
                        memory_used_mb: 0,
                        memory_total_mb: 0,
                        memory_percent: 0.0,
                        disk_used_gb: 0.0,
                        disk_total_gb: 0.0,
                        disk_percent: 0.0,
                        disks: Vec::new(),
                        uptime: "Connected".to_string(),
                        ip: host.to_string(),
                        net_upload_speed: "0.0 KB/s".to_string(),
                        net_download_speed: "0.0 KB/s".to_string(),
                        welcome_banner: shell.welcome_banner.clone(),
                    });
                }
            }
        }
    }

    // 1. Check if background monitoring stream already exists
    {
        let mut guard = ACTIVE_MONITORS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);

        if let Some(handle) = map.get(session_id) {
            let is_conn = *handle.is_connected.lock().unwrap();
            if is_conn {
                if let Some(m) = handle.metrics.lock().unwrap().clone() {
                    return Ok(m);
                } else {
                    return Err("Connecting to remote host...".to_string());
                }
            } else {
                if let Some(err) = handle.last_error.lock().unwrap().clone() {
                    return Err(err);
                } else {
                    return Err("Remote host disconnected".to_string());
                }
            }
        }
    }

    // 2. Launch persistent background SSH monitoring process if needed
    // Smart traffic probing: excludes loopback (lo), container bridges (docker0, br-*),
    // veth pairs, VM interfaces (virbr*, vnet*), K8s overlays, and VPN tunnels so that
    // only real physical/business NIC network traffic is counted.
    let continuous_script = "bash -c 'echo \"===OS_START===\"; echo \"HOSTNAME=$(hostname -s 2>/dev/null || hostname 2>/dev/null || uname -n 2>/dev/null)\"; uname -srm; cat /etc/os-release 2>/dev/null; grep -c processor /proc/cpuinfo 2>/dev/null; echo \"===OS_END===\"; while true; do echo \"===BLOCK_START===\"; echo \"HOSTNAME=$(hostname -s 2>/dev/null || hostname 2>/dev/null || uname -n 2>/dev/null)\"; echo \"IP=$(ip route get 1.1.1.1 2>/dev/null | awk \"{for(i=1;i<=NF;i++)if(\\$i==\\\"src\\\"){print \\$(i+1);exit}}\" || hostname -I 2>/dev/null | awk \"{print \\$1}\")\"; cat /proc/uptime 2>/dev/null; awk -F: \"NR>2 {ifname=\\$1; gsub(/^[ \\t]+|[ \\t]+$/, \\\"\\\", ifname); split(\\$2, f, \\\" \\\"); if (ifname==\\\"lo\\\") next; all_rx+=f[1]; all_tx+=f[9]; if (ifname !~ /^(lo|docker[0-9]*|veth[0-9a-zA-Z]*|br-[0-9a-f]+|virbr[0-9]*|vnet[0-9]*|tun[0-9]*|tap[0-9]*|cni[0-9]*|flannel[0-9.]*|cali[0-9a-zA-Z]*|dummy[0-9]*|kube[0-9a-zA-Z-]*|wg[0-9]*|sit[0-9]*)/) {rx+=f[1]; tx+=f[9]; matched++}} END {if (matched > 0) print (rx?rx:0), (tx?tx:0); else print (all_rx?all_rx:0), (all_tx?all_tx:0)}\" /proc/net/dev 2>/dev/null; grep \"^cpu \" /proc/stat 2>/dev/null; cat /proc/meminfo 2>/dev/null | grep -E \"^(MemTotal|MemAvailable|MemFree|Buffers|Cached):\" 2>/dev/null; df -Pm 2>/dev/null | awk \"NR>1 && \\$1 !~ /^(tmpfs|devtmpfs|squashfs|overlay|efivarfs|none|udev|cgroup)/ && \\$6 !~ /^\\/(dev|proc|sys|run)/ {print \\\"DISK=\\\" \\$1 \\\"|\\\" \\$6 \\\"|\\\" \\$2 \\\"|\\\" \\$3}\"; echo \"===BLOCK_END===\"; sleep 1.5; done'";

    let (mut child, temp_askpass) = spawn_ssh_child(host, port, user, password, key_path, sess.jump_host.as_deref(), continuous_script, sess.ssh_algorithms.as_deref())?;
    let child_pid = child.id();
    let stdout = child.stdout.take().ok_or("Failed to capture SSH output stream")?;
    let stderr = child.stderr.take();

    let metrics_holder = Arc::new(Mutex::new(None));
    let connected_holder = Arc::new(Mutex::new(true));
    let error_holder = Arc::new(Mutex::new(None));

    let handle = SessionMonitorHandle {
        metrics: Arc::clone(&metrics_holder),
        is_connected: Arc::clone(&connected_holder),
        last_error: Arc::clone(&error_holder),
        child_pid,
        askpass_file: temp_askpass,
    };

    {
        let mut guard = ACTIVE_MONITORS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        map.insert(session_id.to_string(), handle);
    }

    // Pre-warm persistent SSH command channel in background for instant response
    let sess_for_shell = sess.clone();
    std::thread::spawn(move || {
        prewarm_persistent_ssh_shell(&sess_for_shell);
    });

    // Start background reader thread for monitoring stream
    let host_owned = host.to_string();
    let thread_metrics = Arc::clone(&metrics_holder);
    let thread_connected = Arc::clone(&connected_holder);
    let thread_error = Arc::clone(&error_holder);

    std::thread::spawn(move || {
        let reader = std::io::BufReader::new(stdout);
        let mut os_name = "Linux".to_string();
        let mut os_kernel: Option<String> = None;
        let mut hostname: Option<String> = None;
        let mut cpu_cores = 1usize;
        let mut last_rx: Option<u64> = None;
        let mut last_tx: Option<u64> = None;
        let mut last_cpu_idle: Option<u64> = None;
        let mut last_cpu_total: Option<u64> = None;
        let mut last_time = Instant::now();

        let mut in_os = false;
        let mut in_block = false;
        let mut block_lines: Vec<String> = Vec::new();

        for line_res in reader.lines() {
            let line = match line_res {
                Ok(l) => l,
                Err(_) => break,
            };
            let trim = line.trim();

            if trim == "===OS_START===" {
                in_os = true;
                continue;
            }
            if trim == "===OS_END===" {
                in_os = false;
                continue;
            }
            if in_os {
                if let Some(hn) = trim.strip_prefix("HOSTNAME=") {
                    if !hn.trim().is_empty() {
                        hostname = Some(hn.trim().to_string());
                    }
                } else if trim.starts_with("Linux ") {
                    os_kernel = Some(trim.to_string());
                } else if trim.starts_with("PRETTY_NAME=") {
                    let cleaned = trim.trim_start_matches("PRETTY_NAME=").trim_matches('"');
                    if !cleaned.is_empty() {
                        os_name = cleaned.to_string();
                    }
                } else if let Ok(c) = trim.parse::<usize>() {
                    if c > 0 {
                        cpu_cores = c;
                    }
                }
                continue;
            }

            if trim == "===BLOCK_START===" {
                in_block = true;
                block_lines.clear();
                continue;
            }
            if trim == "===BLOCK_END===" {
                in_block = false;
                let parsed = parse_metrics_block(
                    &block_lines,
                    &host_owned,
                    &os_name,
                    os_kernel.as_deref(),
                    hostname.as_deref(),
                    cpu_cores,
                    &mut last_rx,
                    &mut last_tx,
                    &mut last_cpu_idle,
                    &mut last_cpu_total,
                    &mut last_time,
                );
                if parsed.hostname.is_some() {
                    hostname = parsed.hostname.clone();
                }
                *thread_metrics.lock().unwrap() = Some(parsed);
                *thread_connected.lock().unwrap() = true;
                continue;
            }

            if in_block {
                block_lines.push(trim.to_string());
            }
        }

        // End of stream indicates process exit or disconnect
        let mut err_msg = "Remote SSH heartbeat disconnected".to_string();
        if let Some(mut err_pipe) = stderr {
            let mut err_str = String::new();
            let _ = err_pipe.read_to_string(&mut err_str);
            let cleaned = err_str
                .lines()
                .filter(|l| !l.contains("Warning: Permanently added"))
                .collect::<Vec<&str>>()
                .join(" ");
            if !cleaned.trim().is_empty() {
                err_msg = format!("SSH exited: {}", cleaned.trim());
            }
        }
        *thread_connected.lock().unwrap() = false;
        *thread_error.lock().unwrap() = Some(err_msg);
    });

    // Wait up to 1.5s for initial metrics packet
    let wait_start = Instant::now();
    while wait_start.elapsed() < Duration::from_millis(1500) {
        if let Some(m) = metrics_holder.lock().unwrap().clone() {
            return Ok(m);
        }
        if !*connected_holder.lock().unwrap() {
            if let Some(err) = error_holder.lock().unwrap().clone() {
                return Err(err);
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    if let Some(m) = metrics_holder.lock().unwrap().clone() {
        return Ok(m);
    }
    if !*connected_holder.lock().unwrap() {
        if let Some(err) = error_holder.lock().unwrap().clone() {
            return Err(err);
        }
    }
    Err("Connecting to remote host...".to_string())
}

/// Stops background monitoring and command channels for session
pub fn stop_session_monitor(session_id: &str) {
    let mut guard = ACTIVE_MONITORS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(map) = guard.as_mut() {
        if let Some(handle) = map.remove(session_id) {
            kill_pid_tree(handle.child_pid);
            if let Some(p) = handle.askpass_file {
                if p.is_dir() {
                    let _ = std::fs::remove_dir_all(p);
                } else {
                    let _ = std::fs::remove_file(p);
                }
            }
        }
    }
    drop(guard);

    let mut shell_guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(map) = shell_guard.as_mut() {
        if let Some(shell_arc) = map.remove(session_id) {
            if let Ok(mut shell) = shell_arc.lock() {
                shell.alive = false;
                kill_pid_tree(shell.child_pid);
                if let Some(p) = shell.askpass_file.take() {
                    if p.is_dir() {
                        let _ = std::fs::remove_dir_all(p);
                    } else {
                        let _ = std::fs::remove_file(p);
                    }
                }
            }
        }
    }
}

pub fn get_local_system_metrics() -> SystemMetrics {
    #[cfg(target_os = "windows")]
    {
        #[repr(C)]
        #[allow(non_snake_case)]
        struct MEMORYSTATUSEX {
            dwLength: u32,
            dwMemoryLoad: u32,
            ullTotalPhys: u64,
            ullAvailPhys: u64,
            ullTotalPageFile: u64,
            ullAvailPageFile: u64,
            ullTotalVirtual: u64,
            ullAvailVirtual: u64,
            ullAvailExtendedVirtual: u64,
        }
        #[repr(C)]
        #[allow(non_snake_case)]
        #[derive(Copy, Clone, Default)]
        struct FILETIME {
            dwLowDateTime: u32,
            dwHighDateTime: u32,
        }
        unsafe extern "system" {
            fn GlobalMemoryStatusEx(lpBuffer: *mut MEMORYSTATUSEX) -> i32;
            fn GetSystemTimes(
                lpIdleTime: *mut FILETIME,
                lpKernelTime: *mut FILETIME,
                lpUserTime: *mut FILETIME,
            ) -> i32;
            fn GetLogicalDrives() -> u32;
            fn GetDiskFreeSpaceExW(
                lpDirectoryName: *const u16,
                lpFreeBytesAvailableToCaller: *mut u64,
                lpTotalNumberOfBytes: *mut u64,
                lpTotalNumberOfFreeBytes: *mut u64,
            ) -> i32;
        }

        // Enumerate local disk drives on Windows
        let mut disks: Vec<DiskMountInfo> = Vec::new();
        let mut total_disk_gb = 0.0f32;
        let mut used_disk_gb = 0.0f32;
        unsafe {
            let mask = GetLogicalDrives();
            for i in 0..26u32 {
                if (mask & (1 << i)) != 0 {
                    let drive_letter = (b'A' + i as u8) as char;
                    let root_path: Vec<u16> = format!("{}:\\\0", drive_letter).encode_utf16().collect();
                    let mut avail: u64 = 0;
                    let mut total: u64 = 0;
                    let mut free: u64 = 0;
                    if GetDiskFreeSpaceExW(root_path.as_ptr(), &mut avail, &mut total, &mut free) != 0 && total > 0 {
                        let t_gb = ((total as f64 / (1024.0 * 1024.0 * 1024.0)) * 10.0).round() as f32 / 10.0;
                        let u_bytes = total.saturating_sub(free);
                        let u_gb = ((u_bytes as f64 / (1024.0 * 1024.0 * 1024.0)) * 10.0).round() as f32 / 10.0;
                        let pct = ((u_bytes as f64 / total as f64) * 1000.0).round() as f32 / 10.0;
                        total_disk_gb += t_gb;
                        used_disk_gb += u_gb;
                        disks.push(DiskMountInfo {
                            filesystem: format!("Local Disk ({}:)", drive_letter),
                            mount_point: format!("{}:\\", drive_letter),
                            used_gb: u_gb,
                            total_gb: t_gb,
                            percent: pct,
                        });
                    }
                }
            }
        }
        let summary_total_gb = if total_disk_gb > 0.0 {
            (total_disk_gb * 10.0).round() / 10.0
        } else {
            512.0
        };
        let summary_used_gb = if total_disk_gb > 0.0 {
            (used_disk_gb * 10.0).round() / 10.0
        } else {
            128.0
        };
        let summary_disk_pct = if summary_total_gb > 0.0 {
            ((summary_used_gb / summary_total_gb) * 100.0 * 10.0).round() / 10.0
        } else {
            25.0
        };
        let local_hostname = std::env::var("COMPUTERNAME").ok();

        let mut mem = MEMORYSTATUSEX {
            dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
            dwMemoryLoad: 0,
            ullTotalPhys: 0,
            ullAvailPhys: 0,
            ullTotalPageFile: 0,
            ullAvailPageFile: 0,
            ullTotalVirtual: 0,
            ullAvailVirtual: 0,
            ullAvailExtendedVirtual: 0,
        };

        let (raw_used_mb, memory_total_mb) = unsafe {
            if GlobalMemoryStatusEx(&mut mem) != 0 {
                let total_mb = mem.ullTotalPhys / (1024 * 1024);
                let avail_mb = mem.ullAvailPhys / (1024 * 1024);
                let used_mb = total_mb.saturating_sub(avail_mb);
                (used_mb, total_mb)
            } else {
                (8192, 32768)
            }
        };

        let (cur_cpu_idle, cur_cpu_total) = unsafe {
            let mut idle = FILETIME::default();
            let mut kernel = FILETIME::default();
            let mut user = FILETIME::default();
            if GetSystemTimes(&mut idle, &mut kernel, &mut user) != 0 {
                let to_u64 = |ft: FILETIME| ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64);
                let i = to_u64(idle);
                let k = to_u64(kernel);
                let u = to_u64(user);
                (i, k.saturating_add(u))
            } else {
                (0, 0)
            }
        };

        let local_key = "local_windows".to_string();
        let prev_opt = {
            let mut tracker_guard = STATS_TRACKER.lock().unwrap_or_else(|e| e.into_inner());
            let map = tracker_guard.get_or_insert_with(HashMap::new);
            map.get(&local_key).cloned()
        };

        let local_ip = get_local_primary_ip();

        // Use smoothed metrics if last sample was <1.2s ago
        if let Some(ref prev) = prev_opt {
            if prev.last_time.elapsed() < Duration::from_millis(1200) && prev.last_mem_used_mb > 0 {
                let pct = if memory_total_mb > 0 {
                    ((prev.last_mem_used_mb as f32 / memory_total_mb as f32) * 100.0).round()
                } else {
                    0.0
                };
                return SystemMetrics {
                    os_name: "Windows 11 (PowerShell UTF-8)".to_string(),
                    os_kernel: Some("Windows NT 10.0 (Build 22631 x86_64)".to_string()),
                    hostname: local_hostname,
                    cpu_usage: prev.last_cpu_usage,
                    cpu_cores: num_cpus(),
                    memory_used_mb: prev.last_mem_used_mb,
                    memory_total_mb,
                    memory_percent: pct,
                    disk_used_gb: summary_used_gb,
                    disk_total_gb: summary_total_gb,
                    disk_percent: summary_disk_pct,
                    disks,
                    uptime: "Running".to_string(),
                    ip: local_ip.clone(),
                    net_upload_speed: prev.last_net_up.clone(),
                    net_download_speed: prev.last_net_down.clone(),
                    welcome_banner: None,
                };
            }
        }

        // Apply exponential moving average (EMA) and deadband filtering
        let memory_used_mb = if let Some(ref prev) = prev_opt {
            if prev.last_mem_used_mb > 0 {
                let diff = (raw_used_mb as i64 - prev.last_mem_used_mb as i64).abs();
                if diff < 96 {
                    prev.last_mem_used_mb
                } else {
                    ((prev.last_mem_used_mb as f64 * 0.75) + (raw_used_mb as f64 * 0.25)).round() as u64
                }
            } else {
                raw_used_mb
            }
        } else {
            raw_used_mb
        };

        let memory_percent = if memory_total_mb > 0 {
            ((memory_used_mb as f32 / memory_total_mb as f32) * 100.0).round()
        } else {
            0.0
        };

        // Calculate real CPU utilization with EMA smoothing
        let cpu_usage = if let Some(ref prev) = prev_opt {
            let total_diff = cur_cpu_total.saturating_sub(prev.last_cpu_total);
            let idle_diff = cur_cpu_idle.saturating_sub(prev.last_cpu_idle);
            if total_diff > 0 && cur_cpu_total > 0 {
                let busy = total_diff.saturating_sub(idle_diff);
                let raw_cpu = ((busy as f32 / total_diff as f32) * 100.0).clamp(0.5, 100.0);
                let smoothed = prev.last_cpu_usage * 0.6 + raw_cpu * 0.4;
                (smoothed * 10.0).round() / 10.0
            } else {
                prev.last_cpu_usage
            }
        } else {
            8.5
        };

        let (rx_bytes, tx_bytes) = get_windows_net_bytes();
        let mut net_upload_speed = "0.0 KB/s".to_string();
        let mut net_download_speed = "0.0 KB/s".to_string();
        let mut next_rx = prev_opt.as_ref().map(|p| p.last_rx_bytes).unwrap_or(0);
        let mut next_tx = prev_opt.as_ref().map(|p| p.last_tx_bytes).unwrap_or(0);

        if let (Some(cur_rx), Some(cur_tx)) = (rx_bytes, tx_bytes) {
            if let Some(ref prev) = prev_opt {
                let elapsed_secs = prev.last_time.elapsed().as_secs_f32().max(0.5);
                let rx_diff = if cur_rx >= prev.last_rx_bytes { cur_rx - prev.last_rx_bytes } else { 0 };
                let tx_diff = if cur_tx >= prev.last_tx_bytes { cur_tx - prev.last_tx_bytes } else { 0 };

                net_download_speed = format_network_speed(rx_diff as f32 / elapsed_secs);
                net_upload_speed = format_network_speed(tx_diff as f32 / elapsed_secs);
            }
            next_rx = cur_rx;
            next_tx = cur_tx;
        }

        {
            let mut tracker_guard = STATS_TRACKER.lock().unwrap_or_else(|e| e.into_inner());
            let map = tracker_guard.get_or_insert_with(HashMap::new);
            map.insert(local_key, HostTrackedStats {
                last_rx_bytes: next_rx,
                last_tx_bytes: next_tx,
                last_cpu_idle: cur_cpu_idle,
                last_cpu_total: cur_cpu_total,
                last_mem_used_mb: memory_used_mb,
                last_cpu_usage: cpu_usage,
                last_net_up: net_upload_speed.clone(),
                last_net_down: net_download_speed.clone(),
                last_time: Instant::now(),
            });
        }

        SystemMetrics {
            os_name: "Windows 11 (PowerShell UTF-8)".to_string(),
            os_kernel: Some("Windows NT 10.0 (Build 22631 x86_64)".to_string()),
            hostname: local_hostname,
            cpu_usage,
            cpu_cores: num_cpus(),
            memory_used_mb,
            memory_total_mb,
            memory_percent,
            disk_used_gb: summary_used_gb,
            disk_total_gb: summary_total_gb,
            disk_percent: summary_disk_pct,
            disks,
            uptime: "Running".to_string(),
            ip: local_ip,
            net_upload_speed,
            net_download_speed,
            welcome_banner: None,
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        SystemMetrics {
            os_name: "macOS / Linux Local Terminal".to_string(),
            os_kernel: Some("Darwin / Unix Kernel".to_string()),
            hostname: std::env::var("HOSTNAME").ok(),
            cpu_usage: 10.0,
            cpu_cores: num_cpus(),
            memory_used_mb: 4096,
            memory_total_mb: 16384,
            memory_percent: 25.0,
            disk_used_gb: 64.0,
            disk_total_gb: 256.0,
            disk_percent: 25.0,
            disks: Vec::new(),
            uptime: "Running".to_string(),
            ip: get_local_primary_ip(),
            net_upload_speed: "0.0 KB/s".to_string(),
            net_download_speed: "0.0 KB/s".to_string(),
            welcome_banner: None,
        }
    }
}

/// Resolves the primary outbound business LAN/WAN IP address (skipping loopback 127.0.0.1)
pub fn get_local_primary_ip() -> String {
    // 1. Connectionless UDP route query: queries OS kernel routing table for preferred outbound adapter IP
    if let Ok(socket) = std::net::UdpSocket::bind("0.0.0.0:0") {
        if socket.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = socket.local_addr() {
                let ip = addr.ip();
                if !ip.is_loopback() && !ip.is_unspecified() {
                    return ip.to_string();
                }
            }
        }
    }
    // 2. Fallback: query host addresses
    if let Ok(hostname) = std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")) {
        use std::net::ToSocketAddrs;
        if let Ok(mut addrs) = (hostname.as_str(), 0).to_socket_addrs() {
            if let Some(addr) = addrs.find(|a| !a.ip().is_loopback() && !a.ip().is_unspecified()) {
                return addr.ip().to_string();
            }
        }
    }
    "127.0.0.1".to_string()
}

#[cfg(target_os = "windows")]
#[repr(C)]
#[allow(non_snake_case)]
struct MIB_IF_ROW2 {
    InterfaceLuid: u64,
    InterfaceIndex: u32,
    InterfaceGuid: [u8; 16],
    Alias: [u16; 257],
    Description: [u16; 257],
    PhysicalAddressLength: u32,
    PhysicalAddress: [u8; 32],
    PermanentPhysicalAddress: [u8; 32],
    Mtu: u32,
    Type: u32,
    TunnelType: u32,
    MediaType: u32,
    PhysicalMediaType: u32,
    AccessType: u32,
    DirectionType: u32,
    InterfaceAndOperStatusFlags: u8,
    _pad1: [u8; 3],
    OperStatus: u32,
    AdminStatus: u32,
    MediaConnectState: u32,
    NetworkGuid: [u8; 16],
    ConnectionType: u32,
    _pad2: [u8; 4],
    TransmitLinkSpeed: u64,
    ReceiveLinkSpeed: u64,
    InOctets: u64,
    InUcastPkts: u64,
    InNUcastPkts: u64,
    InDiscards: u64,
    InErrors: u64,
    InUnknownProtos: u64,
    InUcastOctets: u64,
    InMulticastOctets: u64,
    InBroadcastOctets: u64,
    OutOctets: u64,
    OutUcastPkts: u64,
    OutNUcastPkts: u64,
    OutDiscards: u64,
    OutErrors: u64,
    OutUcastOctets: u64,
    OutMulticastOctets: u64,
    OutBroadcastOctets: u64,
    OutQLen: u64,
}

#[cfg(target_os = "windows")]
#[repr(C)]
#[allow(non_snake_case)]
struct MIB_IF_TABLE2 {
    NumEntries: u32,
    _pad: u32,
    Table: [MIB_IF_ROW2; 1],
}

#[cfg(target_os = "windows")]
#[link(name = "iphlpapi")]
unsafe extern "system" {
    fn GetIfTable2(Table: *mut *mut MIB_IF_TABLE2) -> u32;
    fn FreeMibTable(Memory: *mut std::ffi::c_void);
}

#[cfg(target_os = "windows")]
fn get_windows_net_bytes() -> (Option<u64>, Option<u64>) {
    // 1. Try Windows Win32 API GetIfTable2 to strictly filter out loopback (127.0.0.1) and non-business virtual NICs
    unsafe {
        let mut table_ptr: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
        if GetIfTable2(&mut table_ptr) == 0 && !table_ptr.is_null() {
            let num_entries = (*table_ptr).NumEntries as usize;
            let rows = std::slice::from_raw_parts((*table_ptr).Table.as_ptr(), num_entries);

            let mut hardware_rx: u64 = 0;
            let mut hardware_tx: u64 = 0;
            let mut has_hardware = false;

            let mut non_loopback_rx: u64 = 0;
            let mut non_loopback_tx: u64 = 0;
            let mut has_non_loopback = false;

            for row in rows {
                // Filter out software loopback adapter (Type 24)
                if row.Type == 24 {
                    continue;
                }

                // Check description for known virtual / VPN / container adapters
                let desc_len = row.Description.iter().position(|&c| c == 0).unwrap_or(row.Description.len());
                let desc = String::from_utf16_lossy(&row.Description[..desc_len]).to_lowercase();

                let is_virtual = desc.contains("loopback")
                    || desc.contains("virtual")
                    || desc.contains("vpn")
                    || desc.contains("wsl")
                    || desc.contains("hyper-v")
                    || desc.contains("vmware")
                    || desc.contains("virtualbox")
                    || desc.contains("tap")
                    || desc.contains("tunnel")
                    || desc.contains("wireguard")
                    || desc.contains("tailscale")
                    || desc.contains("sangfor")
                    || desc.contains("bridge")
                    || desc.contains("bluetooth");

                // Connected status: OperStatus 1 (Up) and MediaConnectState 1 (Connected)
                let is_connected = row.OperStatus == 1 && row.MediaConnectState == 1;

                if is_connected && !is_virtual {
                    // Check HardwareInterface bit (Bit 0 of InterfaceAndOperStatusFlags)
                    let is_hardware = (row.InterfaceAndOperStatusFlags & 1) != 0;
                    if is_hardware {
                        hardware_rx += row.InOctets;
                        hardware_tx += row.OutOctets;
                        has_hardware = true;
                    }
                }

                if is_connected && row.Type != 24 {
                    non_loopback_rx += row.InOctets;
                    non_loopback_tx += row.OutOctets;
                    has_non_loopback = true;
                }
            }

            FreeMibTable(table_ptr as *mut std::ffi::c_void);

            if has_hardware {
                return (Some(hardware_rx), Some(hardware_tx));
            } else if has_non_loopback {
                return (Some(non_loopback_rx), Some(non_loopback_tx));
            }
        }
    }

    // 2. Fallback: Language-agnostic parser for `netstat -e`
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let mut cmd = std::process::Command::new("netstat");
    cmd.arg("-e");
    cmd.creation_flags(CREATE_NO_WINDOW);

    if let Ok(output) = cmd.output() {
        let stdout = decode_local_output(&output.stdout);
        for line in stdout.lines() {
            let trim = line.trim();
            let parts: Vec<&str> = trim.split_whitespace().collect();
            if parts.len() >= 3 {
                // Find line with 2 numeric values (e.g. English "Bytes 123 456" or Chinese "字节 123 456")
                if let (Ok(rx), Ok(tx)) = (parts[1].parse::<u64>(), parts[2].parse::<u64>()) {
                    return (Some(rx), Some(tx));
                }
            }
        }
    }

    (None, None)
}

fn num_cpus() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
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

/// Probes remote network appliance (switch/router) via Telnet or SSH Switch for native completions (<10ms latency)
pub fn probe_telnet_completion(session_id: &str, current_input: &str) -> Option<Vec<String>> {
    let clean_input = current_input.trim_end_matches(['?', '？']);
    let probe_payload = format!("{}?", clean_input);

    let raw_text = {
        let telnet_arc = {
            let mut guard = PERSISTENT_TELNET_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            let map = guard.get_or_insert_with(HashMap::new);
            map.get(session_id).cloned()
        };

        if let Some(sess_arc) = telnet_arc {
            let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            if !sess.is_logged_in {
                return None;
            }

            // 1. Drain any residual bytes in TCP socket buffer before querying
            let _ = sess.stream.set_nonblocking(true);
            let mut drain_buf = [0u8; 4096];
            while let Ok(n) = sess.stream.read(&mut drain_buf) {
                if n == 0 { break; }
            }
            let _ = sess.stream.set_nonblocking(false);

            // 2. Send input followed by '?' WITHOUT \r\n to query switch CLI
            let _ = sess.stream.write_all(probe_payload.as_bytes()).and_then(|_| sess.stream.flush());

            // 3. Fast read loop with candidate and prompt detection
            let _ = sess.stream.set_read_timeout(Some(Duration::from_millis(50)));
            let mut resp_bytes = Vec::new();
            let mut buf = [0u8; 4096];
            let start = Instant::now();
            let mut last_activity = Instant::now();
            let mut received_candidates = false;

            while start.elapsed() < Duration::from_millis(1500) {
                match sess.stream.read(&mut buf) {
                    Ok(n) if n > 0 => {
                        last_activity = Instant::now();
                        let clean = process_telnet_iac(&mut sess.stream, &buf[..n]);
                        resp_bytes.extend_from_slice(&clean);
                        let text = apply_backspaces(&String::from_utf8_lossy(&resp_bytes));
                        if text.contains("---- More") || text.contains("--More--") {
                            break;
                        }
                        if text.contains("(No commands or parameters available)")
                            || text.contains("% Unrecognized command")
                            || text.contains("% Incomplete command")
                        {
                            break;
                        }
                        for line in text.lines() {
                            let t = line.trim();
                            if (line.starts_with("  ") || line.starts_with('\t')) && !t.starts_with('<') && !t.starts_with('[') {
                                received_candidates = true;
                                break;
                            }
                        }
                        let last_line = text.lines().last().unwrap_or("").trim();
                        let is_genuine_prompt = last_line != "<cr>" && is_telnet_prompt(last_line);
                        if is_genuine_prompt && received_candidates {
                            break;
                        }
                    }
                    Ok(_) => break,
                    Err(ref e) if e.kind() == std::io::ErrorKind::TimedOut || e.kind() == std::io::ErrorKind::WouldBlock => {
                        if received_candidates && last_activity.elapsed() >= Duration::from_millis(60) {
                            break;
                        }
                        if !received_candidates && last_activity.elapsed() >= Duration::from_millis(350) {
                            break;
                        }
                        if start.elapsed() >= Duration::from_millis(1200) {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }

            // 4. Abort query line on switch using Backspace/Ctrl+U and drain until clean prompt returns
            drain_and_reset_switch_prompt(&mut sess.stream);
            String::from_utf8_lossy(&resp_bytes).to_string()
        } else {
            let ssh_guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            let ssh_arc = ssh_guard.as_ref()?.get(session_id).cloned()?;
            let mut shell = ssh_arc.lock().unwrap_or_else(|e| e.into_inner());
            if !shell.alive || !shell.is_switch {
                return None;
            }

            while shell.line_rx.try_recv().is_ok() {}

            let _ = shell.stdin.write_all(probe_payload.as_bytes()).and_then(|_| shell.stdin.flush());

            let mut resp_lines = Vec::new();
            let start = Instant::now();
            let mut last_activity = Instant::now();
            let mut received_candidates = false;

            while start.elapsed() < Duration::from_millis(1500) {
                match shell.line_rx.recv_timeout(Duration::from_millis(40)) {
                    Ok(line) => {
                        last_activity = Instant::now();
                        let clean = apply_backspaces(&line);
                        let t = clean.trim().to_string();
                        if t.contains("---- More") || t.contains("--More--") {
                            break;
                        }
                        if t.contains("(No commands or parameters available)")
                            || t.contains("% Unrecognized command")
                            || t.contains("% Incomplete command")
                        {
                            break;
                        }
                        if (clean.starts_with("  ") || clean.starts_with('\t')) && !t.starts_with('<') && !t.starts_with('[') {
                            received_candidates = true;
                        }
                        let is_genuine_prompt = t != "<cr>" && is_telnet_prompt(&t);
                        resp_lines.push(clean);
                        if is_genuine_prompt && received_candidates && t != "<cr>" {
                            shell.last_prompt = t;
                            break;
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        if received_candidates && last_activity.elapsed() >= Duration::from_millis(60) {
                            break;
                        }
                        if !received_candidates && last_activity.elapsed() >= Duration::from_millis(350) {
                            break;
                        }
                        if start.elapsed() >= Duration::from_millis(1200) {
                            break;
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }

            let raw_joined = resp_lines.join("\n");
            if raw_joined.contains("---- More") || raw_joined.contains("--More--") {
                let _ = shell.stdin.write_all(b"q").and_then(|_| shell.stdin.flush());
                std::thread::sleep(Duration::from_millis(30));
            }
            let backspaces = vec![0x08u8; 80];
            let _ = shell.stdin.write_all(&backspaces).and_then(|_| shell.stdin.flush());
            let drain_start = Instant::now();
            while drain_start.elapsed() < Duration::from_millis(250) {
                if shell.line_rx.recv_timeout(Duration::from_millis(30)).is_err() {
                    break;
                }
            }
            while shell.line_rx.try_recv().is_ok() {}

            raw_joined
        }
    };

    // 5. Parse candidate words from switch response
    let cleaned = apply_backspaces(&raw_text).replace("\r\r\n", "\n").replace("\r\n", "\n");
    let mut candidates = Vec::new();

    // Partial token currently being typed
    let last_token = if clean_input.ends_with(' ') {
        ""
    } else {
        clean_input.split_whitespace().last().unwrap_or("")
    };
    let token_lower = last_token.to_lowercase();

    for line in cleaned.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || is_telnet_prompt(trimmed)
            || trimmed.starts_with('%')
            || trimmed.contains("---- More")
            || trimmed.contains("--More--")
            || trimmed.starts_with('^')
        {
            continue;
        }
        if trimmed == probe_payload || trimmed == clean_input {
            continue;
        }
        // Only inspect indented CLI help entries or entries with column spacing
        if !line.starts_with(' ') && !line.starts_with('\t') && !trimmed.contains("  ") {
            continue;
        }
        if let Some(first_word) = trimmed.split_whitespace().next() {
            if first_word == "<cr>" {
                continue;
            }
            let cand_clean = first_word.trim_matches(|c: char| !c.is_alphanumeric() && c != '-' && c != '_' && c != '/');
            if !cand_clean.is_empty() {
                if token_lower.is_empty() || cand_clean.to_lowercase().starts_with(&token_lower) {
                    if !candidates.contains(&cand_clean.to_string()) {
                        candidates.push(cand_clean.to_string());
                    }
                }
            }
        }
    }

    if !candidates.is_empty() {
        Some(candidates)
    } else {
        None
    }
}

/// Probes remote network switch/router for CLI command help (triggered on '?' key or command)
pub fn probe_switch_help(session_id: &str, current_input: &str) -> Result<String, String> {
    // Transmit exactly the user's input with '?' directly to the switch without any arbitrary guessing or rewriting
    let raw_trimmed = current_input.trim_end_matches('？');
    let cmd_to_send = if raw_trimmed.ends_with('?') {
        raw_trimmed.to_string()
    } else {
        format!("{}?", raw_trimmed)
    };
    let base_input = cmd_to_send.trim_end_matches('?');

    let raw_text = {
        let telnet_arc = {
            let mut guard = PERSISTENT_TELNET_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            let map = guard.get_or_insert_with(HashMap::new);
            map.get(session_id).cloned()
        };

        if let Some(sess_arc) = telnet_arc {
            let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            if !sess.is_logged_in {
                return Err("Telnet session is not logged in".to_string());
            }

            // 1. Liveliness probe: check if switch closed connection before querying
            let _ = sess.stream.set_nonblocking(true);
            let mut check_buf = [0u8; 1];
            let is_closed = match sess.stream.peek(&mut check_buf) {
                Ok(0) => true,
                Err(ref e) if e.kind() == std::io::ErrorKind::ConnectionReset
                    || e.kind() == std::io::ErrorKind::ConnectionAborted
                    || e.kind() == std::io::ErrorKind::BrokenPipe
                    || e.kind() == std::io::ErrorKind::NotConnected => true,
                _ => false,
            };
            if is_closed {
                drop(sess);
                close_telnet_session(session_id);
                return Err("Telnet connection closed by remote switch (session timed out or disconnected)".to_string());
            }

            let mut drain_buf = [0u8; 4096];
            while let Ok(n) = sess.stream.read(&mut drain_buf) {
                if n == 0 {
                    drop(sess);
                    close_telnet_session(session_id);
                    return Err("Telnet connection closed by remote switch (session timed out or disconnected)".to_string());
                }
            }
            let _ = sess.stream.set_nonblocking(false);

            // 2. Prepare probe command: send `<input>?` WITHOUT \r\n to query switch CLI help
            if let Err(e) = sess.stream.write_all(cmd_to_send.as_bytes()).and_then(|_| sess.stream.flush()) {
                drop(sess);
                close_telnet_session(session_id);
                return Err(format!("Telnet session write failed: {}", e));
            }

            // 3. Read switch response (50ms chunk read timeout, max 3000ms with pagination support)
            let _ = sess.stream.set_read_timeout(Some(Duration::from_millis(50)));
            let mut resp_bytes = Vec::new();
            let mut buf = [0u8; 4096];
            let start = Instant::now();
            let mut last_activity = Instant::now();
            let mut pages = 0;
            let mut received_help_content = false;

            while start.elapsed() < Duration::from_millis(3000) && pages < 25 {
                match sess.stream.read(&mut buf) {
                    Ok(0) => {
                        drop(sess);
                        close_telnet_session(session_id);
                        return Err("Telnet connection closed by remote switch (session timed out or disconnected)".to_string());
                    }
                    Ok(n) if n > 0 => {
                        last_activity = Instant::now();
                        let clean = process_telnet_iac(&mut sess.stream, &buf[..n]);
                        resp_bytes.extend_from_slice(&clean);

                        let chunk_str = String::from_utf8_lossy(&clean);
                        if chunk_str.contains("---- More") || chunk_str.contains("--More--") {
                            pages += 1;
                            received_help_content = true;
                            let _ = sess.stream.write_all(b" ");
                            let _ = sess.stream.flush();
                        } else {
                            let text = apply_backspaces(&String::from_utf8_lossy(&resp_bytes));
                            for line in text.lines() {
                                let t = line.trim();
                                if line.starts_with(' ')
                                    || line.starts_with('\t')
                                    || t.contains("  ")
                                    || t.starts_with('%')
                                    || t.starts_with('(')
                                    || t.starts_with('^')
                                    || t == "<cr>"
                                {
                                    received_help_content = true;
                                    break;
                                }
                            }

                            if let Some(last_line) = text.lines().last() {
                                let trimmed_last = last_line.trim();
                                let is_prompt = trimmed_last != "<cr>" && is_telnet_prompt(trimmed_last);
                                if is_prompt && received_help_content {
                                    break;
                                }
                            }
                        }
                    }
                    Ok(_) => break,
                    Err(ref e) if e.kind() == std::io::ErrorKind::TimedOut || e.kind() == std::io::ErrorKind::WouldBlock => {
                        if received_help_content && last_activity.elapsed() >= Duration::from_millis(150) {
                            break;
                        }
                        if start.elapsed() >= Duration::from_millis(2500) {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }

            // Exit pager if still active
            let raw_text = String::from_utf8_lossy(&resp_bytes).to_string();
            if raw_text.contains("---- More") || raw_text.contains("--More--") {
                let _ = sess.stream.write_all(b"q");
                let _ = sess.stream.flush();
                std::thread::sleep(Duration::from_millis(25));
            }

            // 4. Safely erase query line on switch using \x15 (Ctrl+U) + \x03 + \r, and drain until clean prompt returns
            drain_and_reset_switch_prompt(&mut sess.stream);
            raw_text
        } else {
            let ssh_guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            let ssh_arc = ssh_guard.as_ref()
                .and_then(|map| map.get(session_id))
                .cloned()
                .ok_or_else(|| "Switch session disconnected".to_string())?;

            let mut shell = ssh_arc.lock().unwrap_or_else(|e| e.into_inner());
            if !shell.alive {
                return Err("Switch session disconnected".to_string());
            }
            shell.is_switch = true;

            // Drain any pending lines from channel
            while shell.line_rx.try_recv().is_ok() {}

            // Send `<input>?` WITHOUT \r\n to trigger switch CLI help
            if let Err(e) = shell.stdin.write_all(cmd_to_send.as_bytes()).and_then(|_| shell.stdin.flush()) {
                return Err(format!("SSH switch write failed: {}", e));
            }

            let mut resp_lines = Vec::new();
            let start = Instant::now();
            let mut last_activity = Instant::now();
            let mut pages = 0;
            let mut received_help_content = false;

            while start.elapsed() < Duration::from_millis(3000) && pages < 25 {
                match shell.line_rx.recv_timeout(Duration::from_millis(50)) {
                    Ok(line) => {
                        last_activity = Instant::now();
                        let clean = apply_backspaces(&line);
                        let chunk_str = clean.trim().to_string();
                        if chunk_str.contains("---- More") || chunk_str.contains("--More--") {
                            pages += 1;
                            received_help_content = true;
                            let _ = shell.stdin.write_all(b" ").and_then(|_| shell.stdin.flush());
                        } else {
                            if clean.starts_with(' ')
                                || clean.starts_with('\t')
                                || chunk_str.contains("  ")
                                || chunk_str.starts_with('%')
                                || chunk_str.starts_with('(')
                                || chunk_str.starts_with('^')
                                || chunk_str == "<cr>"
                            {
                                received_help_content = true;
                            }

                            let is_prompt = chunk_str != "<cr>" && is_telnet_prompt(&chunk_str);

                            resp_lines.push(clean);

                            if is_prompt && received_help_content && chunk_str != "<cr>" {
                                shell.last_prompt = chunk_str;
                                break;
                            }
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        if received_help_content && last_activity.elapsed() >= Duration::from_millis(150) {
                            break;
                        }
                        if start.elapsed() >= Duration::from_millis(2500) {
                            break;
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }

            let raw_joined = resp_lines.join("\n");
            if raw_joined.contains("---- More") || raw_joined.contains("--More--") {
                let _ = shell.stdin.write_all(b"q").and_then(|_| shell.stdin.flush());
                std::thread::sleep(Duration::from_millis(30));
            }

            // Safely clear the probe line on switch using exact backspaces (\x08)
            let backspaces = vec![0x08u8; cmd_to_send.chars().count() + 2];
            let _ = shell.stdin.write_all(&backspaces).and_then(|_| shell.stdin.flush());
            std::thread::sleep(Duration::from_millis(50));
            while shell.line_rx.try_recv().is_ok() {}

            raw_joined
        }
    };

    let cleaned = apply_backspaces(&raw_text).replace("\r\r\n", "\n").replace("\r\n", "\n").replace("\r\0", "");

    let mut lines = Vec::new();
    let trimmed_cmd_to_send = cmd_to_send.trim();
    let trimmed_base = base_input.trim();

    for line in cleaned.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Filter out pagination indicators
        if trimmed.contains("---- More") || trimmed.contains("--More--") {
            continue;
        }
        // Filter out device prompts with or without command echoes (e.g. <BL3F-JG10-10.0.0.27>, <BL3F-JG10-10.0.0.27>displ, [BL3F-JG10-10.0.0.27])
        // Never allow device prompts to leak into help output, while preserving special CLI token <cr>
        let is_prompt_line = trimmed != "<cr>" && (
            (trimmed.starts_with('<') && trimmed.contains('>'))
            || (trimmed.starts_with('[') && trimmed.contains(']'))
            || is_telnet_prompt(trimmed)
        );
        if is_prompt_line {
            continue;
        }
        // Filter out echoed input command lines or fragments of the command (e.g. "dis cu ?", "dis?", "ispl?", "i?")
        let trimmed_lower = trimmed.to_lowercase();
        let cmd_lower = trimmed_cmd_to_send.to_lowercase();
        let base_lower = trimmed_base.to_lowercase();
        if trimmed_lower.ends_with('?')
            || trimmed_lower.ends_with('？')
            || trimmed_lower == cmd_lower
            || trimmed_lower == base_lower
            || trimmed_lower == format!("{}?", base_lower)
            || trimmed_lower == format!("{}? ", base_lower)
            || trimmed_lower == format!("{} ?", base_lower)
            || (cmd_lower.ends_with(&trimmed_lower) && trimmed_lower.len() >= 2)
            || (trimmed_lower.ends_with('?') && base_lower.ends_with(trimmed_lower.trim_end_matches('?')))
            || (trimmed_lower.starts_with(&base_lower) && (trimmed_lower.contains('?') || trimmed_lower.contains('？')))
        {
            continue;
        }

        // Include valid help entries, subcommands, <cr>, and syntax indicators (^ or %)
        lines.push(line.trim_end().to_string());
    }

    // Strip leading and trailing empty lines
    while let Some(first) = lines.first() {
        if first.trim().is_empty() {
            lines.remove(0);
        } else {
            break;
        }
    }
    while let Some(last) = lines.last() {
        if last.trim().is_empty() {
            lines.pop();
        } else {
            break;
        }
    }

    if lines.is_empty() {
        for line in cleaned.lines() {
            let t = line.trim();
            if t.starts_with('%') || t.starts_with('^') {
                return Ok(t.to_string());
            }
        }
        Ok(String::new())
    } else {
        Ok(lines.join("\n"))
    }
}

pub fn format_network_error(err: &std::io::Error, lang: Option<&str>) -> String {
    let is_zh = lang.map(|l| l.starts_with("zh")).unwrap_or(false);
    let os_code = err.raw_os_error();

    match os_code {
        Some(10061) | Some(111) => {
            if is_zh {
                "连接被拒绝 (Connection refused)".to_string()
            } else {
                "Connection refused".to_string()
            }
        }
        Some(10060) | Some(110) => {
            if is_zh {
                "连接超时 (Connection timed out)".to_string()
            } else {
                "Connection timed out".to_string()
            }
        }
        Some(10051) | Some(101) => {
            if is_zh {
                "网络不可达 (Network is unreachable)".to_string()
            } else {
                "Network is unreachable".to_string()
            }
        }
        Some(10065) | Some(113) => {
            if is_zh {
                "无主机路由 (No route to host)".to_string()
            } else {
                "No route to host".to_string()
            }
        }
        Some(10054) | Some(104) => {
            if is_zh {
                "连接被重置 (Connection reset by peer)".to_string()
            } else {
                "Connection reset by peer".to_string()
            }
        }
        Some(10013) | Some(13) => {
            if is_zh {
                "权限被拒绝 (Permission denied)".to_string()
            } else {
                "Permission denied".to_string()
            }
        }
        _ => match err.kind() {
            std::io::ErrorKind::TimedOut => {
                if is_zh {
                    "连接超时 (Connection timed out)".to_string()
                } else {
                    "Connection timed out".to_string()
                }
            }
            std::io::ErrorKind::ConnectionRefused => {
                if is_zh {
                    "连接被拒绝 (Connection refused)".to_string()
                } else {
                    "Connection refused".to_string()
                }
            }
            std::io::ErrorKind::ConnectionReset => {
                if is_zh {
                    "连接被重置 (Connection reset by peer)".to_string()
                } else {
                    "Connection reset by peer".to_string()
                }
            }
            std::io::ErrorKind::PermissionDenied => {
                if is_zh {
                    "权限被拒绝 (Permission denied)".to_string()
                } else {
                    "Permission denied".to_string()
                }
            }
            _ => {
                if is_zh {
                    if let Some(code) = os_code {
                        format!("网络连接失败 (os error {})", code)
                    } else {
                        "网络连接失败".to_string()
                    }
                } else {
                    if let Some(code) = os_code {
                        format!("Connection failed (os error {})", code)
                    } else {
                        "Connection failed".to_string()
                    }
                }
            }
        },
    }
}

pub fn check_host_port_reachable(
    host: &str,
    port: u16,
    timeout_ms: Option<u64>,
    jump_host: Option<&str>,
    language: Option<&str>,
) -> Result<bool, String> {
    let is_zh = language.map(|l| l.starts_with("zh")).unwrap_or(false);
    let target_host = if let Some(jh) = jump_host.filter(|s| !s.trim().is_empty()) {
        let jh_clean = jh.trim();
        if let Some((h, p)) = jh_clean.split_once(':') {
            (h.to_string(), p.parse::<u16>().unwrap_or(22))
        } else {
            (jh_clean.to_string(), 22)
        }
    } else {
        (host.to_string(), port)
    };

    let addr_str = format!("{}:{}", target_host.0, target_host.1);
    let socket_addrs: Vec<SocketAddr> = addr_str
        .to_socket_addrs()
        .map_err(|e| {
            if is_zh {
                format!("主机 '{}' 地址解析失败: {}", target_host.0, e)
            } else {
                format!("Failed to resolve host address '{}': {}", target_host.0, e)
            }
        })?
        .collect();

    if socket_addrs.is_empty() {
        let msg = if is_zh {
            format!("主机 '{}' 未解析到有效 IP 地址", target_host.0)
        } else {
            format!("Host '{}' has no resolved IP address", target_host.0)
        };
        return Err(msg);
    }

    let timeout = Duration::from_millis(timeout_ms.unwrap_or(2500).clamp(500, 8000));
    let mut last_err = String::new();
    for addr in socket_addrs {
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(_) => return Ok(true),
            Err(e) => {
                last_err = format_network_error(&e, language);
            }
        }
    }
    Err(format!("connect to host {} port {}: {}", target_host.0, target_host.1, last_err))
}

#[cfg(test)]

mod tests {
    use super::*;

    #[test]
    fn test_get_local_primary_ip() {
        let ip = get_local_primary_ip();
        assert!(!ip.is_empty(), "Local IP should not be empty");
        let parts: Vec<&str> = ip.split('.').collect();
        assert_eq!(parts.len(), 4, "Local IP should be valid IPv4");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_get_windows_net_bytes() {
        let (rx, tx) = get_windows_net_bytes();
        if let (Some(r), Some(t)) = (rx, tx) {
            assert!(r > 0 || t > 0, "Network RX/TX should be positive");
        }
    }

    #[test]
    fn test_decode_local_output_gbk_and_utf8() {
        // UTF-8 string: "以太网"
        let utf8_bytes = "以太网".as_bytes();
        assert_eq!(decode_local_output(utf8_bytes), "以太网");

        // GBK bytes for "以太网"
        let (gbk_bytes, _, _) = encoding_rs::GBK.encode("以太网");
        assert_eq!(decode_local_output(&gbk_bytes), "以太网");

        // ASCII string
        let ascii_bytes = b"Ethernet adapter";
        assert_eq!(decode_local_output(ascii_bytes), "Ethernet adapter");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_local_powershell_unicode_no_mojibake() {
        let res = run_local_command_streaming(
            "test-utf8-hdr",
            "Write-Output '总内存(GB) 可用(GB) 已用(GB) 使用率(%)'",
            None,
            |_| {},
            || false,
        )
        .expect("local PowerShell command should succeed");
        assert_eq!(res.exit_code, 0);
        assert!(
            res.stdout.contains("总内存(GB) 可用(GB) 已用(GB) 使用率(%)"),
            "Unexpected PowerShell output (possible mojibake): {}",
            res.stdout
        );
    }

    #[test]
    fn test_has_interactive_shell_read() {
        assert!(has_interactive_shell_read("read -rsp 'API Key: ' KEY; echo"));
        let multi = r#"read -rsp 'API Key: ' KEY; echo
BODY=$(python3 -c 'import json;print(json.dumps({"inputs":["显卡负载测试 "*200]*8}))')
( for i in $(seq 100); do curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8081/embed -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d "$BODY"; done | sort | uniq -c ) &
while kill -0 $! 2>/dev/null; do
  grep . /sys/class/drm/card1/device/gpu_busy_percent
  sleep 0.2
done
wait; unset KEY"#;
        assert!(has_interactive_shell_read(multi));
        assert!(needs_inline_stdin_fifo(multi));
        assert!(!has_interactive_shell_read("echo hi | read x"));
        assert!(!has_interactive_shell_read("read x <<< 'hello'"));
        assert!(!has_interactive_shell_read("while IFS= read -r line; do echo $line; done < /etc/hosts"));
        assert!(!has_interactive_shell_read("readlink -f /bin/sh"));

        assert_eq!(
            extract_read_var_names("read -rsp 'API Key: ' KEY; echo"),
            vec!["KEY".to_string()]
        );
        assert_eq!(
            extract_read_var_names("read -p \"Host & Port: \" HOST PORT"),
            vec!["HOST".to_string(), "PORT".to_string()]
        );
        assert!(is_parent_shell_state_command("C=bge-m3-fp16-4096-trial"));
        assert!(is_parent_shell_state_command(
            r#"BODY=$(python3 -c 'import json;print(json.dumps({"inputs":["显卡负载测试 "*200]*8}))')"#
        ));
        assert!(is_parent_shell_state_command("export FOO=bar"));
        assert!(is_parent_shell_state_command("unset KEY"));
        assert!(!is_parent_shell_state_command("FOO=bar docker ps"));
    }

    #[test]
    fn test_apply_backspaces_ansi_and_erasure() {
        // Plain string
        assert_eq!(apply_backspaces("display current-configuration"), "display current-configuration");

        // Backspaces
        assert_eq!(apply_backspaces("displ\x08\x08ay"), "disay");

        // ANSI CSI sequences (color, cursor, line clear)
        assert_eq!(apply_backspaces("\x1b[32mhello\x1b[0m"), "hello");
        assert_eq!(apply_backspaces("\x1b[K  display  Display current system information"), "  display  Display current system information");
        assert_eq!(apply_backspaces("\x1b[?25h\x1b[24;1H<BL3F-JG10-10.0.0.27>"), "<BL3F-JG10-10.0.0.27>");

        // Comware help with ANSI line-clear prefix
        let raw = "\x1b[K  current-configuration   Current configuration\r\n\x1b[K  cwmp                    CWMP information";
        let cleaned = apply_backspaces(raw);
        assert!(cleaned.lines().any(|l| l.starts_with("  current-configuration")));

        // Comware line erase with CSI D + CSI J (cursor back 1 + erase to end of line) and BEL chars
        let comware_erase = "dis cu \x1b[1D\x1b[J\x1b[1D\x1b[J\x1b[1D\x1b[J\x1b[1D\x1b[J\x1b[1D\x1b[J\x1b[1D\x1b[J\x1b[1D\x1b[J\x07\x07\x07display current-configuration";
        assert_eq!(apply_backspaces(comware_erase), "display current-configuration");
    }

    #[test]
    fn test_is_telnet_prompt_distinction() {
        // Genuine network switch prompts
        assert!(is_telnet_prompt("<BL3F-JG10-10.0.0.27>"));
        assert!(is_telnet_prompt("[BL3F-JG10-10.0.0.27]"));
        assert!(is_telnet_prompt("[BL3F-JG10-10.0.0.27-Vlan-interface300]"));
        assert!(is_telnet_prompt("Router#"));
        assert!(is_telnet_prompt("Switch(config)#"));
        assert!(is_telnet_prompt("Switch>"));
        assert!(is_telnet_prompt("admin@host:~$"));

        // Configuration comments and delimiters must NEVER be detected as prompts
        assert!(!is_telnet_prompt("#"));
        assert!(!is_telnet_prompt("#\r\n#"));
        assert!(!is_telnet_prompt("##"));
        assert!(!is_telnet_prompt("# description VM"));
        assert!(!is_telnet_prompt("vlan 5"));

        // Pagination and help indicators must NEVER be detected as prompts
        assert!(!is_telnet_prompt("---- More ----"));
        assert!(!is_telnet_prompt("--More--"));
        assert!(!is_telnet_prompt("<cr>"));
        assert!(!is_telnet_prompt("% Unrecognized command"));
    }

    #[test]
    fn test_pager_carriage_return_overwrite_and_cleaning() {
        // H3C Comware 7 pager erase sequence: ---- More ----\r                \r name RD5G\r\n
        let s = "---- More ----\r                \r name RD5G\r\n";
        let cleaned = apply_backspaces(s);
        assert_eq!(cleaned, " name RD5G\r\n");

        // Hash delimiter after pager erasure
        let s_hash = "---- More ----\r                \r#\r\n";
        assert_eq!(apply_backspaces(s_hash), "#\r\n");

        // Vlan line after pager erasure
        let s_vlan = "---- More ----\r                \rvlan 236\r\n";
        assert_eq!(apply_backspaces(s_vlan), "vlan 236\r\n");

        // Defensive marker cleaner for concatenated lines
        assert_eq!(clean_telnet_pager_markers("---- More ----                name RD5G"), " name RD5G");
        assert_eq!(clean_telnet_pager_markers("---- More ----               #"), "#");
        assert_eq!(clean_telnet_pager_markers("---- More ----               vlan 236"), "vlan 236");
        assert_eq!(clean_telnet_pager_markers("---- More ----                port access vlan 20"), " port access vlan 20");
        assert_eq!(clean_telnet_pager_markers("---- More ----"), "---- More ----");
        assert_eq!(clean_telnet_pager_markers("interface GigabitEthernet1/0/2"), "interface GigabitEthernet1/0/2");

        // Standalone lines with Comware 15/16 erasure spaces (when ---- More ---- was cleared earlier)
        assert_eq!(clean_telnet_pager_markers("               #"), "#");
        assert_eq!(clean_telnet_pager_markers("                name RD5G"), " name RD5G");
        assert_eq!(clean_telnet_pager_markers("               vlan 236"), "vlan 236");
        assert_eq!(clean_telnet_pager_markers("                vlan 6 to 7"), "vlan 6 to 7");
        assert_eq!(clean_telnet_pager_markers("                interface GigabitEthernet1/0/10"), "interface GigabitEthernet1/0/10");
        assert_eq!(clean_telnet_pager_markers("                port access vlan 20"), " port access vlan 20");
    }

    #[test]
    fn test_clean_switch_final_output() {
        // Output interrupted during pager or Ctrl+C: must strip ---- More ----, ^C, echoed command, and trailing switch prompt
        let raw = "<BL3F-JG10-10.0.0.27>dir\r\nDirectory of flash:/\r\n   0 -rw- 1024 config.cfg\r\n---- More ----\r\n^C\r\n<BL3F-JG10-10.0.0.27>";
        let cleaned = clean_switch_final_output(raw, "dir");
        assert_eq!(cleaned, "Directory of flash:/\n   0 -rw- 1024 config.cfg");

        // Cisco style --More-- and ^C
        let raw_cisco = "Switch#show running-config\r\nBuilding configuration...\r\nhostname Switch\r\n--More--\r\n^C\r\nSwitch#";
        let cleaned_cisco = clean_switch_final_output(raw_cisco, "show running-config");
        assert_eq!(cleaned_cisco, "Building configuration...\nhostname Switch");

        // Switch help/output containing <cr> must be stripped
        let raw_cr = "<BL3F-JG10-10.0.0.27>dis cu\r\n#\r\n stp global enable\r\n#\r\n interface NULL0\r\n\r\n<cr>\r\n<BL3F-JG10-10.0.0.27>";
        let cleaned_cr = clean_switch_final_output(raw_cr, "dis cu");
        assert!(!cleaned_cr.contains("<cr>"));

        // H3C unrecognized command: preserves authentic device error caret output without tampering
        let raw_h3c_err = "<BL3F-JG10-10.0.0.27>dsi int br\r\n                     ^\r\n % Unrecognized command found at '^' position.\r\n<BL3F-JG10-10.0.0.27>";
        let cleaned_h3c_err = clean_switch_final_output(raw_h3c_err, "dsi int br");
        assert_eq!(
            cleaned_h3c_err,
            "                     ^\n % Unrecognized command found at '^' position."
        );

        // Ruijie unrecognized command caret alignment: unbracketed prompt JXXF_Jifang_sw9> naturally includes space in hardware calculation
        // Caret line spaces must NOT be shifted
        let raw_ruijie_err = "JXXF_Jifang_sw9> show running-config\r\n               ^\r\n% Invalid input detected at '^' marker.\r\nJXXF_Jifang_sw9>";
        let cleaned_ruijie_err = clean_switch_final_output(raw_ruijie_err, "show running-config");
        assert_eq!(
            cleaned_ruijie_err,
            "               ^\n% Invalid input detected at '^' marker."
        );
    }

    #[test]
    fn test_is_telnet_prompt_handles_hash_inside_angle_or_square_sysname() {
        // Unclosed `<SZNS_10D#` must NEVER match mid-prompt while streaming `<SZNS_10D#1-10.0.0.1>`
        assert!(!is_telnet_prompt("<SZNS_10D#"));
        assert!(!is_telnet_prompt("[SZNS_10D#"));
        assert!(!is_telnet_prompt("[SZNS_10D#1-Vlan10"));
        assert!(is_telnet_prompt("<SZNS_10D#1-10.0.0.1>"));
        assert!(is_telnet_prompt("<CORE-10.0.0.2>"));
        assert!(is_telnet_prompt("<SW1>"));
        assert!(is_telnet_prompt("Switch2>"));
        assert!(is_telnet_prompt("[SZNS_10D#1-10.0.0.1]"));
        assert!(is_telnet_prompt("[SZNS_10D#1-Vlan-interface10]"));
        assert!(is_telnet_prompt("Switch#"));
        assert!(is_telnet_prompt("Switch(config-if)#"));
        assert!(is_telnet_prompt("[root@ks ~]#"));
        // Real shell redirects must still be rejected
        assert!(!is_telnet_prompt("echo hi 2>/dev/null"));
        assert!(!is_telnet_prompt("cmd 1>&2"));
    }
}
