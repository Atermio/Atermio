use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct RemoteSessionConfig {
    pub id: String,
    pub name: String,
    pub session_type: String, // "local", "ssh", "telnet", "serial"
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

/// 动态枚举当前系统可用的真实物理/虚拟串口 (COM1, COM2, /dev/ttyUSB0 ...)
pub fn get_available_serial_ports() -> Result<Vec<String>, String> {
    match serialport::available_ports() {
        Ok(ports) => {
            let mut names: Vec<String> = ports.into_iter().map(|p| p.port_name).collect();
            names.sort();
            Ok(names)
        }
        Err(e) => Err(format!("无法枚举串口设备: {}", e)),
    }
}

/// 执行串口命令并收集回显数据
pub fn run_serial_command(
    port_name: &str,
    baud_rate: u32,
    data_bits: u8,
    stop_bits: u8,
    parity: &str,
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

    let mut port = serialport::new(port_name, baud_rate)
        .data_bits(d_bits)
        .stop_bits(s_bits)
        .parity(p_bits)
        .flow_control(serialport::FlowControl::None)
        .timeout(Duration::from_millis(500))
        .open()
        .map_err(|e| format!("无法打开串口 [{}] (波特率: {}): {}", port_name, baud_rate, e))?;

    // 发送带有网络/终端换行的命令
    let payload = format!("{}\r\n", command);
    port.write_all(payload.as_bytes())
        .map_err(|e| format!("串口写入失败: {}", e))?;
    let _ = port.flush();

    // 循环读取串口回显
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
                // 如果已经读到了数据并且距离上次数据到达超过 400ms，认为设备已输出完毕
                if !output_bytes.is_empty() && last_data_time.elapsed() > Duration::from_millis(400) {
                    break;
                }
            }
            Err(e) => {
                if !output_bytes.is_empty() {
                    break;
                }
                return Err(format!("串口读取错误: {}", e));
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

/// 执行 Telnet 命令（包含 Telnet IAC 协议基本协商与响应）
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
        .map_err(|e| format!("Telnet 主机地址解析失败 [{}] : {}", addr_str, e))?
        .collect();

    if socket_addrs.is_empty() {
        return Err(format!("无法解析 Telnet 主机: {}", host));
    }

    let mut stream = TcpStream::connect_timeout(&socket_addrs[0], Duration::from_millis(5000))
        .map_err(|e| format!("连接 Telnet 目标 [{}] 失败: {}", addr_str, e))?;

    stream
        .set_read_timeout(Some(Duration::from_millis(500)))
        .map_err(|e| format!("设置读取超时失败: {}", e))?;
    stream
        .set_write_timeout(Some(Duration::from_millis(3000)))
        .map_err(|e| format!("设置写入超时失败: {}", e))?;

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
                // 处理 Telnet IAC 命令 (0xFF)
                let mut clean_chunk = Vec::new();
                let mut i = 0;
                while i < chunk.len() {
                    if chunk[i] == 0xFF && i + 2 < chunk.len() {
                        let iac_cmd = chunk[i + 1];
                        let opt = chunk[i + 2];
                        // 自动回绝所有复杂协商 (DO/WILL -> WONT/DONT)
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

                // 自动处理登录提示 (Login / Username / Password)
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
                    // 已就绪，发送正式业务命令
                    std::thread::sleep(Duration::from_millis(100));
                    let _ = stream.write_all(format!("{}\r\n", command).as_bytes());
                    command_sent = true;
                } else if command_sent && read_start.elapsed() > Duration::from_millis(600) {
                    // 业务命令发送后且接收到响应，正常结束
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

/// 启动底层 SSH 进程（支持跨平台 askpass 动态凭据注入与 ProxyJump 跳板机）
pub fn spawn_ssh_child(
    host: &str,
    port: u16,
    user: Option<&str>,
    password: Option<&str>,
    key_path: Option<&str>,
    jump_host: Option<&str>,
    command: &str,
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
        "-T", // 禁用伪终端分配，防止远程 tty 申请挂起
        "-n", // 关键：绝对禁止从 stdin 读取，防止在无交互管道环境下挂起等待标准输入 EOF
    ]);

    // 跳板机支持 (ProxyJump，类似 Termius 经典企业级内网穿透)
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

    // 设置跨平台 askpass 动态脚本以实现无需 TTY 的全自动密码注入
    let mut temp_askpass_file: Option<std::path::PathBuf> = None;
    if let Some(pass) = password {
        if !pass.is_empty() {
            let temp_dir = std::env::temp_dir();
            let timestamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();

            #[cfg(target_os = "windows")]
            {
                let askpass_path = temp_dir.join(format!("aiterminal_askpass_{}_{}.bat", std::process::id(), timestamp));
                let script_content = "@echo off\r\necho %AITERMINAL_SSH_PWD%\r\n";
                if std::fs::write(&askpass_path, script_content).is_ok() {
                    cmd.env("SSH_ASKPASS", &askpass_path);
                    cmd.env("SSH_ASKPASS_REQUIRE", "force");
                    cmd.env("AITERMINAL_SSH_PWD", pass);
                    cmd.env("DISPLAY", "1");
                    temp_askpass_file = Some(askpass_path);
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                use std::os::unix::fs::PermissionsExt;
                let askpass_path = temp_dir.join(format!("aiterminal_askpass_{}_{}.sh", std::process::id(), timestamp));
                let script_content = "#!/bin/sh\necho \"$AITERMINAL_SSH_PWD\"\n";
                if std::fs::write(&askpass_path, script_content).is_ok() {
                    let _ = std::fs::set_permissions(&askpass_path, std::fs::Permissions::from_mode(0o755));
                    cmd.env("SSH_ASKPASS", &askpass_path);
                    cmd.env("SSH_ASKPASS_REQUIRE", "force");
                    cmd.env("AITERMINAL_SSH_PWD", pass);
                    cmd.env("DISPLAY", "1");
                    temp_askpass_file = Some(askpass_path);
                }
            }
        }
    }

    // 自动激活 Linux Shell 别名与函数支持 (如 ll、la 等经典运维命令) 与加载环境配置文件
    // 采用函数定义 + 换行符 (\n) 双重保障，彻底解决 Bash 单行解析期不展开 alias 导致 ll: command not found 的问题
    let wrapped_command = if command.starts_with("bash -c") || command.starts_with("sh -c") || command.starts_with("export TERM=") {
        command.to_string()
    } else {
        format!(
            "shopt -s expand_aliases 2>/dev/null; [ -f /etc/profile ] && . /etc/profile 2>/dev/null; [ -f /etc/bashrc ] && . /etc/bashrc 2>/dev/null; [ -f ~/.bash_profile ] && . ~/.bash_profile 2>/dev/null; [ -f ~/.bashrc ] && . ~/.bashrc 2>/dev/null; unalias ll la 2>/dev/null; ll() {{ ls -l --color=always \"$@\"; }}; la() {{ ls -A --color=always \"$@\"; }};\n{}",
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
        format!("启动 SSH 客户端失败 (目标: {}): {}", target, e)
    })?;

    Ok((child, temp_askpass_file))
}

/// 执行 SSH 远程命令 (通过系统 OpenSSH 客户端与动态 askpass 批处理，带无死锁异步超时等待)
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
    let (child, temp_askpass_file) = spawn_ssh_child(host, port, user, password, key_path, jump_host, command)?;
    let child_pid = child.id();

    let timeout = Duration::from_millis(timeout_ms.max(1500));
    let (tx, rx) = std::sync::mpsc::channel();

    // 采用独立工作线程消费 wait_with_output，防止缓冲区填满死锁，且能即刻捕获正常退出
    std::thread::spawn(move || {
        let res = child.wait_with_output();
        let _ = tx.send(res);
    });

    let output_res = match rx.recv_timeout(timeout) {
        Ok(res) => res.map_err(|e| format!("读取 SSH 输出失败: {}", e)),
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
            Err(format!("SSH 执行超时 (已等待超过 {} 秒，远程主机无响应)", timeout.as_secs()))
        }
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
            Err("SSH 进程异常终止".to_string())
        }
    };

    if let Some(ref p) = temp_askpass_file {
        let _ = std::fs::remove_file(p);
    }

    let output = output_res?;
    let duration_ms = start.elapsed().as_millis() as u64;

    let raw_stderr = String::from_utf8_lossy(&output.stderr).to_string();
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
        stdout: String::from_utf8_lossy(&output.stdout).to_string(),
        stderr: clean_stderr,
        exit_code: output.status.code().unwrap_or(0),
        duration_ms,
        cwd: None,
        hostname: None,
    })
}

/// 持久化 SSH 交互命令通道：单次握手鉴权、常驻后台 Shell，实现毫秒级 (<30ms) 命令响应与实时流式回显
struct PersistentSshShell {
    child_pid: u32,
    stdin: std::process::ChildStdin,
    line_rx: std::sync::mpsc::Receiver<String>,
    askpass_file: Option<std::path::PathBuf>,
    hostname: Option<String>,
    os_name: Option<String>,
    os_kernel: Option<String>,
    alive: bool,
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

/// 创建并握手一条持久化 SSH 交互式 Shell 管道
fn spawn_persistent_ssh_shell(
    host: &str,
    port: u16,
    user: Option<&str>,
    password: Option<&str>,
    key_path: Option<&str>,
    jump_host: Option<&str>,
    initial_cwd: Option<&str>,
) -> Result<PersistentSshShell, String> {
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
        "IPQoS=throughput",
        "-o",
        "NumberOfPasswordPrompts=1",
        "-o",
        "BatchMode=no",
        "-T",
    ]);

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

    let mut temp_askpass_file: Option<std::path::PathBuf> = None;
    if let Some(pass) = password {
        if !pass.is_empty() {
            let temp_dir = std::env::temp_dir();
            let timestamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();

            #[cfg(target_os = "windows")]
            {
                let askpass_path = temp_dir.join(format!("aiterminal_shell_askpass_{}_{}.bat", std::process::id(), timestamp));
                let script_content = "@echo off\r\necho %AITERMINAL_SSH_PWD%\r\n";
                if std::fs::write(&askpass_path, script_content).is_ok() {
                    cmd.env("SSH_ASKPASS", &askpass_path);
                    cmd.env("SSH_ASKPASS_REQUIRE", "force");
                    cmd.env("AITERMINAL_SSH_PWD", pass);
                    cmd.env("DISPLAY", "1");
                    temp_askpass_file = Some(askpass_path);
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                use std::os::unix::fs::PermissionsExt;
                let askpass_path = temp_dir.join(format!("aiterminal_shell_askpass_{}_{}.sh", std::process::id(), timestamp));
                let script_content = "#!/bin/sh\necho \"$AITERMINAL_SSH_PWD\"\n";
                if std::fs::write(&askpass_path, script_content).is_ok() {
                    let _ = std::fs::set_permissions(&askpass_path, std::fs::Permissions::from_mode(0o755));
                    cmd.env("SSH_ASKPASS", &askpass_path);
                    cmd.env("SSH_ASKPASS_REQUIRE", "force");
                    cmd.env("AITERMINAL_SSH_PWD", pass);
                    cmd.env("DISPLAY", "1");
                    temp_askpass_file = Some(askpass_path);
                }
            }
        }
    }

    // 仅在长连接建立时一次性加载系统环境变量与别名函数，后续每条命令毫秒级直接执行！
    let bootstrap_cmd = "export TERM=xterm-256color; (exec bash --norc --noprofile -s 2>&1 || exec sh -s 2>&1)";
    cmd.arg(&target);
    cmd.arg(bootstrap_cmd);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.stdin(std::process::Stdio::piped());
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| {
        if let Some(ref p) = temp_askpass_file {
            let _ = std::fs::remove_file(p);
        }
        format!("启动持久化 SSH 通道失败 (目标: {}): {}", target, e)
    })?;

    let child_pid = child.id();
    let mut stdin = child.stdin.take().ok_or("无法打开 SSH stdin 管道")?;
    let stdout = child.stdout.take().ok_or("无法打开 SSH stdout 管道")?;
    let mut stderr_opt = child.stderr.take();

    let (line_tx, line_rx) = std::sync::mpsc::channel::<String>();

    std::thread::spawn(move || {
        let reader = std::io::BufReader::new(stdout);
        for line_res in reader.lines() {
            match line_res {
                Ok(l) => {
                    if line_tx.send(l).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        // 如果 stdout 提前断开，读取 stderr 中的 SSH 错误原因并发送
        if let Some(mut err_pipe) = stderr_opt.take() {
            let mut err_str = String::new();
            let _ = err_pipe.read_to_string(&mut err_str);
            for err_line in err_str.lines() {
                let t = err_line.trim();
                if !t.is_empty()
                    && !t.starts_with("Warning: Permanently added")
                    && !t.contains("to the list of known hosts")
                {
                    let _ = line_tx.send(format!("__AITERMINAL_SSH_ERR__\t{}", t));
                }
            }
        }
    });

    // 发送一次性环境初始化与就绪握手探针
    let cd_init = match initial_cwd {
        Some(dir) if !dir.trim().is_empty() && dir.trim() != "~" => {
            let escaped = dir.trim().replace('\'', "'\\''");
            format!("cd '{}' 2>/dev/null;\n", escaped)
        }
        _ => String::new(),
    };
    let init_script = format!(
        "shopt -s expand_aliases 2>/dev/null\n[ -f /etc/profile ] && . /etc/profile >/dev/null 2>&1\n[ -f /etc/bashrc ] && . /etc/bashrc >/dev/null 2>&1\n[ -f ~/.bash_profile ] && . ~/.bash_profile >/dev/null 2>&1\n[ -f ~/.bashrc ] && . ~/.bashrc >/dev/null 2>&1\nexport HISTFILE=\"${{HISTFILE:-$HOME/.bash_history}}\"\nhistory -r 2>/dev/null\nunalias ll la 2>/dev/null\nll() {{ ls -l --color=always \"$@\"; }}\nla() {{ ls -A --color=always \"$@\"; }}\n{}printf \"__AITERMINAL_SHELL_READY__\\t%s\\t%s\\t%s\\n\" \"$(hostname -s 2>/dev/null || hostname 2>/dev/null || uname -n 2>/dev/null)\" \"$(. /etc/os-release 2>/dev/null && echo \"$PRETTY_NAME\" || uname -s 2>/dev/null)\" \"$(uname -srm 2>/dev/null)\"\n",
        cd_init
    );

    if let Err(e) = stdin.write_all(init_script.as_bytes()).and_then(|_| stdin.flush()) {
        kill_pid_tree(child_pid);
        if let Some(ref p) = temp_askpass_file {
            let _ = std::fs::remove_file(p);
        }
        return Err(format!("写入 SSH 初始化脚本失败: {}", e));
    }

    // 等待握手完成 (最多 7 秒)
    let wait_start = Instant::now();
    let mut ssh_errors: Vec<String> = Vec::new();
    let mut ready = false;
    let mut init_hostname: Option<String> = None;
    let mut init_os_name: Option<String> = None;
    let mut init_os_kernel: Option<String> = None;

    while wait_start.elapsed() < Duration::from_millis(7000) {
        match line_rx.recv_timeout(Duration::from_millis(100)) {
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
                    ssh_errors.push(err_msg.to_string());
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    if !ready {
        kill_pid_tree(child_pid);
        if let Some(ref p) = temp_askpass_file {
            let _ = std::fs::remove_file(p);
        }
        if !ssh_errors.is_empty() {
            return Err(format!("SSH 连接失败: {}", ssh_errors.join("; ")));
        }
        return Err("SSH 握手超时，请检查主机网络或凭据".to_string());
    }

    Ok(PersistentSshShell {
        child_pid,
        stdin,
        line_rx,
        askpass_file: temp_askpass_file,
        hostname: init_hostname,
        os_name: init_os_name,
        os_kernel: init_os_kernel,
        alive: true,
    })
}

/// 预热指定会话的持久化 SSH 命令通道（在后台异步调用，使用户首次敲命令即享毫秒级响应）
pub fn prewarm_persistent_ssh_shell(sess: &RemoteSessionConfig) {
    let session_id = sess.id.clone();
    {
        let guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(map) = guard.as_ref() {
            if let Some(shell_arc) = map.get(&session_id) {
                if let Ok(shell) = shell_arc.lock() {
                    if shell.alive {
                        return;
                    }
                }
            }
        }
    }

    let host = sess.host.as_deref().unwrap_or("127.0.0.1");
    let port = sess.port.unwrap_or(22);
    if let Ok(shell) = spawn_persistent_ssh_shell(
        host,
        port,
        sess.user.as_deref(),
        sess.password.as_deref(),
        sess.key_path.as_deref(),
        sess.jump_host.as_deref(),
        None,
    ) {
        {
            let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            let map = guard.get_or_insert_with(HashMap::new);
            map.insert(session_id, Arc::new(Mutex::new(shell)));
        }
        crate::completion::prewarm_remote_host_commands(sess);
    }
}

/// 手动强制重连指定 SSH 会话（清理旧的断开/超时句柄，重新握手建立持久化命令管道与监控长连接）
pub fn reconnect_ssh_session(sess: &RemoteSessionConfig, cwd: Option<&str>) -> Result<SystemMetrics, String> {
    stop_session_monitor(&sess.id);

    let host = sess.host.as_deref().unwrap_or("127.0.0.1");
    let port = sess.port.unwrap_or(22);
    let new_shell = spawn_persistent_ssh_shell(
        host,
        port,
        sess.user.as_deref(),
        sess.password.as_deref(),
        sess.key_path.as_deref(),
        sess.jump_host.as_deref(),
        cwd,
    )?;

    let detected_hn = new_shell.hostname.clone();
    let detected_os = new_shell.os_name.clone().unwrap_or_else(|| "Linux".to_string());
    let detected_kernel = new_shell.os_kernel.clone();

    {
        let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        map.insert(sess.id.clone(), Arc::new(Mutex::new(new_shell)));
    }

    // 异步启动状态栏监控长连接与全量命令补全缓存预热，无需阻塞终端就绪握手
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
        uptime: "已就绪".to_string(),
        ip: host.to_string(),
        net_upload_speed: "0.0 KB/s".to_string(),
        net_download_speed: "0.0 KB/s".to_string(),
    })
}

/// 通过持久化 SSH 交互通道执行命令：
/// - 毫秒级极速响应 (<30ms)
/// - 逐行实时流式推送 (支持持续 ping、tail -f、top、长耗时下载/部署/编译)
/// - 取消人为硬超时限制，完全由用户自主控制中断 (Ctrl+C 或点击停止按钮)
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

    for attempt in 0..2 {
        // 1. 获取或新建该会话的持久化 SSH Shell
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
                    cwd,
                )?;
                let arc = Arc::new(Mutex::new(new_shell));
                let mut guard2 = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
                guard2.get_or_insert_with(HashMap::new).insert(session_id.clone(), Arc::clone(&arc));
                arc
            }
        };

        let mut shell = shell_arc.lock().unwrap_or_else(|e| e.into_inner());
        if !shell.alive {
            drop(shell);
            let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(map) = guard.as_mut() {
                map.remove(session_id);
            }
            continue;
        }

        // 清空管道中可能残留的旧数据
        while shell.line_rx.try_recv().is_ok() {}

        let cd_prefix = match cwd {
            Some(dir) if !dir.trim().is_empty() && dir.trim() != "~" => {
                let escaped = dir.trim().replace('\'', "'\\''");
                format!("cd '{}' 2>/dev/null;\n", escaped)
            }
            _ => "cd ~ 2>/dev/null;\n".to_string(),
        };
        // 同步前端真实可视宽度：ls -C / ps / top -b / systemctl 等命令在非 TTY 下依据 COLUMNS 排版，与原生终端列宽一致
        let cd_prefix = match term_cols {
            Some(c) if c >= 20 => format!("export COLUMNS={} 2>/dev/null;\n{}", c, cd_prefix),
            _ => cd_prefix,
        };

        let safe_exec_tag = execution_id.replace('-', "_");
        let meta_prefix = format!("__AITERMINAL_META_{}__", safe_exec_tag);
        let subdone_prefix = format!("__AITERMINAL_SUBDONE_{}__", safe_exec_tag);
        let history_record_stmt = if execution_id.starts_with("output-") {
            let escaped_hist = command.trim().replace('\'', "'\\''");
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
        // 关键设计：
        // 1. 整体使用 { ... } 复合块包裹，使 bash -s 必须在执行前将整段脚本（含 wait 与 META 输出）一次性解析入内存 AST，
        //    彻底杜绝 while 循环内的 read 误吞后续脚本指令导致等待 2.5s 超时！
        // 2. 开启 set -m 使子 Shell 拥有独立进程组且绝不将 SIGINT 设为 SIG_IGN，使 ping 等程序能捕获 SIGINT 并输出统计信息
        // 3. 收到 __AITERM_SIGINT__ 时立即输出 printf "^C"（不带换行），配合 ping 收到 SIGINT 自带的首个换行符，
        //    使 ^C 精准出现在最后一条 icmp_seq 下方、--- ping statistics --- 正上方，且零多余空行！
        let payload = format!(
            "{{\n{}{}set -m 2>/dev/null\n(\n  trap ':' INT QUIT 2>/dev/null\n  {{\n    {}\n  }} </dev/null\n  __aiterm_sub_ec=$?\n  printf \"{}\\t%d\\t%s\\n\" \"$__aiterm_sub_ec\" \"$(pwd 2>/dev/null)\"\n  exit $__aiterm_sub_ec\n) &\n__aiterm_subpid=$!\nset +m 2>/dev/null\n__aiterm_cancelled=0\nwhile kill -0 $__aiterm_subpid 2>/dev/null; do\n  if LC_NUMERIC=C read -r -t 0.02 __aiterm_ctrl 2>/dev/null; then\n    if [ \"$__aiterm_ctrl\" = \"__AITERM_SIGINT__\" ]; then\n      __aiterm_cancelled=1\n      printf \"^C\"\n      kill -INT -$__aiterm_subpid 2>/dev/null || pkill -INT -P $__aiterm_subpid 2>/dev/null || kill -INT $__aiterm_subpid 2>/dev/null\n      break\n    fi\n  fi\ndone\nwait $__aiterm_subpid 2>/dev/null\n__aiterm_ec=$?\nif [ \"$__aiterm_cancelled\" = \"1\" ]; then __aiterm_ec=130; fi\nprintf \"{}\\t%d\\t%s\\t%s\\t%s\\n\" \"$__aiterm_ec\" \"$(pwd 2>/dev/null)\" \"$HOME\" \"$(hostname -s 2>/dev/null || hostname 2>/dev/null || uname -n 2>/dev/null)\"\n}}\n",
            cd_prefix, history_record_stmt, command, subdone_prefix, meta_prefix
        );

        if shell.stdin.write_all(payload.as_bytes()).and_then(|_| shell.stdin.flush()).is_err() {
            shell.alive = false;
            kill_pid_tree(shell.child_pid);
            drop(shell);
            let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(map) = guard.as_mut() {
                map.remove(session_id);
            }
            if attempt == 0 {
                continue;
            }
            return Err("SSH 会话连接已超时或断开，请点击手动重连".to_string());
        }

        let mut clean_lines: Vec<String> = Vec::new();
        let mut detected_cwd: Option<String> = None;
        let mut subshell_pwd: Option<String> = None;
        let mut detected_hostname: Option<String> = None;
        let mut exit_code: i32 = 0;
        let mut disconnected_unexpectedly = false;
        let mut cancel_sent = false;
        let mut cancel_time: Option<Instant> = None;
        let subdone_marker = format!("{}\t", subdone_prefix);
        let meta_marker = format!("{}\t", meta_prefix);

        loop {
            // 用户按下 Ctrl+C 时：向远程控制循环发送 __AITERM_SIGINT__，20ms 内触发 kill -INT 使 ping 立即输出完整统计信息后退出
            if is_cancelled() && !cancel_sent {
                cancel_sent = true;
                cancel_time = Some(Instant::now());
                let _ = shell.stdin.write_all(b"__AITERM_SIGINT__\n").and_then(|_| shell.stdin.flush());
            }

            if let Some(t) = cancel_time {
                if t.elapsed() > Duration::from_millis(1500) {
                    // 极端兜底：顽固进程忽略 SIGINT 时重置通道
                    shell.alive = false;
                    kill_pid_tree(shell.child_pid);
                    if let Some(p) = shell.askpass_file.take() {
                        let _ = std::fs::remove_file(p);
                    }
                    drop(shell);
                    {
                        let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(map) = guard.as_mut() {
                            map.remove(session_id);
                        }
                    }
                    let sess_bg = sess.clone();
                    std::thread::spawn(move || {
                        prewarm_persistent_ssh_shell(&sess_bg);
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
                    } else {
                        if clean_lines.is_empty() && line.trim().is_empty() {
                            continue;
                        }
                        clean_lines.push(line.clone());
                        on_chunk(&line);
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    // 不设人为硬性执行超时，持续等待流式输出或用户主动中断 (Ctrl+C)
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
                let _ = std::fs::remove_file(p);
            }
            drop(shell);
            {
                let mut guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(map) = guard.as_mut() {
                    map.remove(session_id);
                }
            }
            // 如果是首次尝试且尚未产生输出（如长连接静置过久被服务端关闭），自动透明尝试重连一次
            if attempt == 0 && clean_lines.is_empty() && command.trim() != "exit" {
                continue;
            }
            if command.trim() != "exit" {
                return Err("SSH 会话连接已超时或断开，请点击手动重连".to_string());
            }
        }

        // 如果尾部因 printf 换行多出一个空行，优雅剔除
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

    Err("无法建立持久化 SSH 命令通道".to_string())
}

/// 复用已连接的持久化 SSH 通道执行毫秒级轻量探测（如 Tab 补全、读取远程 ~/.bash_history），避免重新启动 ssh.exe 造成 1s 卡顿
pub fn run_ssh_quick_probe(
    sess: &RemoteSessionConfig,
    probe_cmd: &str,
    cwd: Option<&str>,
) -> Result<String, String> {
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

/// 获取指定会话（本地 PowerShell/Bash 或远程 SSH）的原生系统历史命令列表（用于 ↑/↓ 方向键回溯）
pub fn get_session_command_history(sess: Option<&RemoteSessionConfig>) -> Vec<String> {
    if let Some(s) = sess {
        if s.session_type == "ssh" {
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

/// 读取本机原生系统终端历史命令（Windows PowerShell PSReadLine ConsoleHost_history.txt / Unix ~/.bash_history & ~/.zsh_history）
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

/// 将本地执行的命令同步追加写入系统原生历史文件，使原生终端与 AITerminal 历史保持双向同步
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

/// 本地常驻 PowerShell / Bash 交互通道池：支持多分屏并发执行且消除每次冷启动 powershell.exe (~800ms) 的开销
struct PersistentLocalShell {
    child_pid: u32,
    stdin: std::process::ChildStdin,
    line_rx: std::sync::mpsc::Receiver<String>,
    alive: bool,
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

    cmd.stdin(std::process::Stdio::piped());
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| format!("启动本地常驻终端进程失败: {}", e))?;
    let child_pid = child.id();
    let mut stdin = child.stdin.take().ok_or("无法打开本地终端 stdin")?;
    let stdout = child.stdout.take().ok_or("无法打开本地终端 stdout")?;
    let stderr = child.stderr.take().ok_or("无法打开本地终端 stderr")?;

    let (line_tx, line_rx) = std::sync::mpsc::channel::<String>();
    let tx_err = line_tx.clone();

    std::thread::spawn(move || {
        let reader = std::io::BufReader::new(stdout);
        for line_res in reader.lines() {
            match line_res {
                Ok(l) => {
                    if line_tx.send(l).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    std::thread::spawn(move || {
        let reader = std::io::BufReader::new(stderr);
        for line_res in reader.lines() {
            match line_res {
                Ok(l) => {
                    if !l.trim().is_empty() {
                        let _ = tx_err.send(l);
                    }
                }
                Err(_) => break,
            }
        }
    });

    let init_script = if cfg!(target_os = "windows") {
        "[Console]::InputEncoding = [System.Text.Encoding]::UTF8\n[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n$OutputEncoding = [System.Text.Encoding]::UTF8\nfunction prompt { \"\" }\nfunction ll { Get-ChildItem -Force @args }\nfunction la { Get-ChildItem -Force @args }\n[Console]::Out.WriteLine(\"__AITERMINAL_LOCAL_READY__\")\n[Console]::Out.Flush()\n"
    } else {
        "shopt -s expand_aliases 2>/dev/null\nunalias ll la 2>/dev/null\nll() { ls -l --color=always \"$@\"; }\nla() { ls -A --color=always \"$@\"; }\necho \"__AITERMINAL_LOCAL_READY__\"\n"
    };

    if let Err(e) = stdin.write_all(init_script.as_bytes()).and_then(|_| stdin.flush()) {
        kill_pid_tree(child_pid);
        return Err(format!("写入本地终端初始化指令失败: {}", e));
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
        return Err("本地常驻终端初始化超时".to_string());
    }

    Ok(PersistentLocalShell {
        child_pid,
        stdin,
        line_rx,
        alive: true,
    })
}

/// 后台预热本地常驻 PowerShell / Bash 进程（应用启动时即刻调用）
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

/// 通过本地常驻 PowerShell / Bash 通道池流式执行命令（<25ms 极速响应，支持多分屏并发执行，支持 Ctrl+C 随时中断）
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
            format!(
                "{}$global:LASTEXITCODE = 0\n{}\n$__ec = if ($? -eq $false -and ($LASTEXITCODE -eq $null -or $LASTEXITCODE -eq 0)) {{ 1 }} elseif ($LASTEXITCODE -ne $null) {{ $LASTEXITCODE }} else {{ 0 }}\n[Console]::Out.WriteLine(\"`n{}`t$__ec`t\" + (Get-Location).Path + \"`t\" + $HOME + \"`t\" + $env:COMPUTERNAME)\n[Console]::Out.Flush()\n",
                cd_stmt, command, meta_prefix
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
            return Err("本地常驻终端通道已断开，请重试".to_string());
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

    Err("无法建立本地常驻终端通道".to_string())
}

/// 执行带工作目录与环境状态追踪 (pwd / hostname) 的远程 SSH 命令，使 cd 命令跨次持久化并实时同步提示符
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
    let mut uptime = "运行中".to_string();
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
        if uptime == "运行中" && trim.contains('.') && !trim.contains('/') && !trim.starts_with("cpu") && !trim.contains(':') {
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

        // 5. 兼容单行 df -m /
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
        ip: host.to_string(),
        net_upload_speed,
        net_download_speed,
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
    let continuous_script = "bash -c 'echo \"===OS_START===\"; echo \"HOSTNAME=$(hostname -s 2>/dev/null || hostname 2>/dev/null || uname -n 2>/dev/null)\"; uname -srm; cat /etc/os-release 2>/dev/null; grep -c processor /proc/cpuinfo 2>/dev/null; echo \"===OS_END===\"; while true; do echo \"===BLOCK_START===\"; echo \"HOSTNAME=$(hostname -s 2>/dev/null || hostname 2>/dev/null || uname -n 2>/dev/null)\"; cat /proc/uptime 2>/dev/null; grep -v \"lo:\" /proc/net/dev 2>/dev/null | awk \"{rx+=\\$2; tx+=\\$10} END {print rx, tx}\"; grep \"^cpu \" /proc/stat 2>/dev/null; cat /proc/meminfo 2>/dev/null | grep -E \"^(MemTotal|MemAvailable|MemFree|Buffers|Cached):\" 2>/dev/null; df -Pm 2>/dev/null | awk \"NR>1 && \\$1 !~ /^(tmpfs|devtmpfs|squashfs|overlay|efivarfs|none|udev|cgroup)/ && \\$6 !~ /^\\/(dev|proc|sys|run)/ {print \\\"DISK=\\\" \\$1 \\\"|\\\" \\$6 \\\"|\\\" \\$2 \\\"|\\\" \\$3}\"; echo \"===BLOCK_END===\"; sleep 1.5; done'";

    let (mut child, temp_askpass) = spawn_ssh_child(host, port, user, password, key_path, sess.jump_host.as_deref(), continuous_script)?;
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
                let _ = std::fs::remove_file(p);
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
                    let _ = std::fs::remove_file(p);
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
                    ip: "127.0.0.1".to_string(),
                    net_upload_speed: prev.last_net_up.clone(),
                    net_download_speed: prev.last_net_down.clone(),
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
            ip: "127.0.0.1".to_string(),
            net_upload_speed,
            net_download_speed,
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
            ip: "127.0.0.1".to_string(),
            net_upload_speed: "0.0 KB/s".to_string(),
            net_download_speed: "0.0 KB/s".to_string(),
        }
    }
}

#[cfg(target_os = "windows")]
fn get_windows_net_bytes() -> (Option<u64>, Option<u64>) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let mut cmd = std::process::Command::new("netstat");
    cmd.arg("-e");
    cmd.creation_flags(CREATE_NO_WINDOW);

    if let Ok(output) = cmd.output() {
        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            let trim = line.trim();
            if trim.starts_with("Bytes") {
                let parts: Vec<&str> = trim.split_whitespace().collect();
                if parts.len() >= 3 {
                    let rx = parts[1].parse::<u64>().ok();
                    let tx = parts[2].parse::<u64>().ok();
                    return (rx, tx);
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
