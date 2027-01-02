//! Local persistent PowerShell / Bash channel pool, local encoding decoding,
//! and native host shell history synchronization.

use super::{kill_pid_tree, CommandOutputResult};
use std::io::{Read, Seek, SeekFrom, Write};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

static LOCAL_HISTORY_WRITE_LOCK: Mutex<Option<(String, Instant)>> = Mutex::new(None);

/// Returns true when a shell history line is an internal Atermio shell-integration bootstrap
/// or protocol marker that must never be surfaced in command history recall or persisted back.
pub fn is_atermio_internal_history_line(line: &str) -> bool {
    let t = line.trim();
    if t.is_empty() {
        return true;
    }
    t.contains("__ATERMIO_")
        || t.contains("__AITM_")
        || t.contains("_ahb='")
        || t.contains("_ahb=\"$_ahb\"'")
        || t.contains("unset _ahb")
        || t.contains("$__ait_u8")
        || t.contains("$global:__ait_tok")
        || t.contains("function global:__ait_c")
        || t.contains("function global:__ait_b64")
        || t.contains("/tmp/.ait_r_")
        || t.contains("/tmp/.ait_z_")
        || t.contains(".ait_local_b_")
        || t.contains(".ait_local_z_")
        || t.contains(".ait_local_s_")
        || (t.contains("stty -echo 2>/dev/null") && t.len() < 40)
        || (t.contains("stty cols ") && t.contains("eval \"$(printf '%s' \"$_ahb\""))
        || t.starts_with("shopt -s expand_aliases")
        || t.starts_with("export HISTFILE=")
}

/// Reads host native terminal history from file.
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
        if is_atermio_internal_history_line(t) {
            continue;
        }
        if result.last().map(|last| last != t).unwrap_or(true) {
            result.push(t.to_string());
        }
    }
    result
}

fn append_history_line_to_path(path: &std::path::Path, trimmed: &str, use_crlf: bool) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(mut f) = std::fs::OpenOptions::new()
        .read(true)
        .create(true)
        .append(true)
        .open(path)
    else {
        return;
    };

    let eol = if use_crlf { "\r\n" } else { "\n" };
    let needs_leading_newline = match f.metadata() {
        Ok(meta) if meta.len() > 0 => {
            if f.seek(SeekFrom::End(-1)).is_ok() {
                let mut last = [0u8; 1];
                f.read_exact(&mut last).is_ok() && last[0] != b'\n'
            } else {
                false
            }
        }
        _ => false,
    };

    // Build a single contiguous buffer so the OS appends the full line + newline in one
    // write call instead of `writeln!`'s split `write(cmd)` + `write("\n")` syscalls.
    let mut payload = String::with_capacity(trimmed.len() + eol.len() * 2);
    if needs_leading_newline {
        payload.push_str(eol);
    }
    payload.push_str(trimmed);
    payload.push_str(eol);
    let _ = f.write_all(payload.as_bytes());
}

/// Appends local command to native history file for bidirectional sync.
pub fn append_local_system_history(command: &str) {
    let trimmed = command.trim();
    if trimmed.is_empty() || trimmed.contains('\n') || is_atermio_internal_history_line(trimmed) {
        return;
    }

    let mut last_write = LOCAL_HISTORY_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    if let Some((ref prev_cmd, prev_at)) = *last_write {
        if prev_cmd == trimmed && now.duration_since(prev_at) < Duration::from_millis(500) {
            return;
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            let ps_hist = std::path::PathBuf::from(appdata)
                .join("Microsoft")
                .join("Windows")
                .join("PowerShell")
                .join("PSReadLine")
                .join("ConsoleHost_history.txt");
            append_history_line_to_path(&ps_hist, trimmed, true);
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(home) = std::env::var("HOME") {
            let hist_path = std::path::PathBuf::from(home).join(".bash_history");
            append_history_line_to_path(&hist_path, trimmed, false);
        }
    }

    *last_write = Some((trimmed.to_string(), now));
}

/// Local persistent PowerShell / Bash channel pool entry.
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
        c.env("BASH_SILENCE_DEPRECATION_WARNING", "1");
        c
    };

    if let Some(dir) = initial_cwd.filter(|d| !d.trim().is_empty() && d.trim() != "~") {
        let _ = cmd.current_dir(dir);
    } else {
        #[cfg(not(target_os = "windows"))]
        if let Ok(home) = std::env::var("HOME") {
            if !home.trim().is_empty() && std::path::Path::new(&home).is_dir() {
                let _ = cmd.current_dir(home);
            }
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

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start local persistent terminal process: {}", e))?;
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
        "chcp 65001 >$null\n$__ait_utf8 = [System.Text.UTF8Encoding]::new($false)\n[Console]::InputEncoding = $__ait_utf8\n[Console]::OutputEncoding = $__ait_utf8\n$OutputEncoding = $__ait_utf8\nif (Get-Variable -Name PSStyle -ErrorAction SilentlyContinue) { $PSStyle.OutputRendering = 'Ansi' }\nfunction prompt { \"\" }\nfunction ll { Get-ChildItem -Force @args }\nfunction la { Get-ChildItem -Force @args }\n[Console]::Out.WriteLine(\"__ATERMIO_LOCAL_READY__\")\n[Console]::Out.Flush()\n"
    } else {
        "shopt -s expand_aliases 2>/dev/null\n[ -z \"$LS_COLORS\" ] && command -v dircolors >/dev/null 2>&1 && eval \"$(dircolors -b 2>/dev/null)\"\nunalias ll la 2>/dev/null\nif ls --color=always /dev/null >/dev/null 2>&1; then\n  ll() { ls -l --color=always \"$@\"; }\n  la() { ls -A --color=always \"$@\"; }\nelse\n  ll() { ls -lG \"$@\"; }\n  la() { ls -AG \"$@\"; }\nfi\necho \"__ATERMIO_LOCAL_READY__\"\n"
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
                if line.trim().contains("__ATERMIO_LOCAL_READY__") {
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

/// Pre-warms local persistent PowerShell / Bash process in background.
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

/// Streams command execution through local persistent channel pool.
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
        let meta_prefix = format!("__ATERMIO_META_{}__", safe_exec_tag);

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

#[cfg(test)]
mod tests {
    use super::{append_history_line_to_path, is_atermio_internal_history_line};

    #[test]
    fn filters_all_atermio_bootstrap_injections_from_history() {
        assert!(is_atermio_internal_history_line(
            r#"_ahb="$_ahb"'LTldPy4qfDQuWzQtOV0uKikgX2F4PTE7c2hvcHQgLXM='"#
        ));
        assert!(is_atermio_internal_history_line(
            r#"stty cols 157 rows 47 echo 2>/dev/null; printf '\033[2J\033[H'; eval "$(printf '%s' "$_ahb" | (base64 -d 2>/dev/null || base64 -D 2>/dev/null))"; unset _ahb"#
        ));
        assert!(is_atermio_internal_history_line(
            r#"chcp 65001 >$null; Remove-Module PSReadLine -ErrorAction SilentlyContinue; $__ait_u8 = [System.Text.UTF8Encoding]::new($false);"#
        ));
        assert!(is_atermio_internal_history_line("stty -echo 2>/dev/null"));
        assert!(!is_atermio_internal_history_line("docker compose ps"));
        assert!(!is_atermio_internal_history_line("SELECT * FROM app_prod.users;"));
    }

    #[test]
    fn appends_history_atomically_and_repairs_missing_trailing_newline() {
        let dir = std::env::temp_dir().join(format!(
            "atermio_hist_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let path = dir.join("ConsoleHost_history.txt");
        let _ = std::fs::create_dir_all(&dir);
        // Simulate an existing file without a trailing newline
        std::fs::write(&path, "whoami").expect("write seed");

        append_history_line_to_path(&path, "ipconfig", true);
        append_history_line_to_path(&path, "ipconfig /all", true);

        let content = std::fs::read_to_string(&path).expect("read back");
        assert_eq!(content, "whoami\r\nipconfig\r\nipconfig /all\r\n");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
