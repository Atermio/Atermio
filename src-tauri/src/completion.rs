use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

static REMOTE_TAB_CACHE: Mutex<Option<HashMap<String, (Vec<String>, Instant)>>> = Mutex::new(None);
static REMOTE_HOST_COMMANDS: Mutex<Option<HashMap<String, (Vec<String>, Instant)>>> = Mutex::new(None);
#[cfg(target_os = "windows")]
static LOCAL_WINDOWS_COMMANDS: Mutex<Option<(Vec<String>, Instant)>> = Mutex::new(None);

/// Warms system command cache for remote SSH session in background
pub fn prewarm_remote_host_commands(sess: &crate::remote::RemoteSessionConfig) {
    if sess.session_type != "ssh" {
        return;
    }
    // Network switch CLI appliances do not support Linux bash compgen
    if crate::remote::is_ssh_session_switch(&sess.id) {
        return;
    }
    if let Some(prompt) = crate::remote::get_telnet_session_prompt(&sess.id) {
        if prompt.starts_with('<') || prompt.starts_with('[') {
            return;
        }
    }
    let host = match sess.host.as_deref() {
        Some(h) if !h.is_empty() => h,
        _ => return,
    };
    let port = sess.port.unwrap_or(22);
    let user = sess.user.as_deref().unwrap_or("root");
    let host_cache_key = format!("{}:{}:{}", host, port, user);

    if let Ok(guard) = REMOTE_HOST_COMMANDS.lock() {
        if let Some(ref map) = *guard {
            if let Some((_, instant)) = map.get(&host_cache_key) {
                if instant.elapsed() < Duration::from_secs(600) {
                    return;
                }
            }
        }
    }

    let probe = "compgen -c 2>/dev/null || (echo $PATH | tr ':' '\\n' | xargs -I@ ls -1 @ 2>/dev/null)";
    if let Ok(stdout) = crate::remote::run_ssh_quick_probe(sess, probe, None) {
        let mut cmds: Vec<String> = stdout
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty() && !l.contains("__ATERMIO_"))
            .collect();
        for builtin in LINUX_COMMON_COMMANDS {
            cmds.push((*builtin).to_string());
        }
        cmds.sort();
        cmds.dedup();
        if !cmds.is_empty() {
            if let Ok(mut guard) = REMOTE_HOST_COMMANDS.lock() {
                let map = guard.get_or_insert_with(HashMap::new);
                map.insert(host_cache_key, (cmds, Instant::now()));
            }
        }
    }
}

/// Scans available Windows commands and PowerShell cmdlets/aliases in memory
#[cfg(target_os = "windows")]
fn get_local_windows_commands() -> Vec<String> {
    if let Ok(guard) = LOCAL_WINDOWS_COMMANDS.lock() {
        if let Some((ref cmds, instant)) = *guard {
            if instant.elapsed() < Duration::from_secs(600) {
                return cmds.clone();
            }
        }
    }

    let mut cmds: Vec<String> = vec![
        "cd", "dir", "ls", "ll", "la", "cat", "type", "echo", "clear", "cls", "pwd", "cp", "copy",
        "mv", "move", "rm", "del", "mkdir", "md", "rmdir", "rd", "ps", "kill", "curl", "wget",
        "ping", "ipconfig", "netstat", "tracert", "nslookup", "arp", "route", "ssh", "scp", "sftp",
        "tar", "git", "docker", "kubectl", "node", "npm", "npx", "pnpm", "yarn", "python", "pip",
        "cargo", "rustc", "go", "java", "javac", "mvn", "code", "notepad", "explorer", "tasklist",
        "taskkill", "systeminfo", "whoami", "hostname", "where", "findstr", "sc", "net", "winget",
        "choco", "scoop", "wsl", "powershell", "pwsh", "cmd", "nu", "fish", "podman", "nerdctl",
        "uv", "bun", "deno", "rg", "fd", "jq", "yq", "history", "exit",
        "Get-ChildItem", "Set-Location", "Get-Location", "Get-Content", "Set-Content", "Add-Content",
        "Select-String", "Get-Process", "Stop-Process", "Get-Service", "Start-Service", "Stop-Service",
        "Restart-Service", "Invoke-WebRequest", "Invoke-RestMethod", "Test-Connection", "Test-NetConnection",
        "Get-NetTCPConnection", "Get-NetIPAddress", "Get-NetAdapter", "Get-Command", "Get-Help",
        "Get-History", "Clear-History", "Where-Object", "ForEach-Object", "Select-Object", "Sort-Object",
        "Measure-Object", "Group-Object", "Out-File", "Out-String", "ConvertTo-Json", "ConvertFrom-Json",
        "New-Item", "Remove-Item", "Copy-Item", "Move-Item", "Rename-Item", "Clear-Host",
    ]
    .into_iter()
    .map(|s| s.trim().to_string())
    .collect();

    if let Ok(path_var) = std::env::var("PATH") {
        for dir_str in path_var.split(';') {
            let trimmed = dir_str.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(entries) = std::fs::read_dir(trimmed) {
                for entry in entries.flatten() {
                    if let Ok(name) = entry.file_name().into_string() {
                        let lower = name.to_ascii_lowercase();
                        for ext in &[".exe", ".cmd", ".bat", ".ps1", ".msc"] {
                            if lower.ends_with(ext) && name.len() > ext.len() {
                                let stem_len = name.len() - ext.len();
                                if name.is_char_boundary(stem_len) {
                                    cmds.push(name[..stem_len].to_string());
                                }
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    cmds.sort();
    cmds.dedup();

    if let Ok(mut guard) = LOCAL_WINDOWS_COMMANDS.lock() {
        *guard = Some((cmds.clone(), Instant::now()));
    }
    cmds
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TabCompletionResult {
    pub token: String,
    pub replace_start: usize,
    pub replace_end: usize,
    pub candidates: Vec<String>,
}

/// Converts a JavaScript UTF-16 code-unit offset (e.g. `HTMLInputElement.selectionStart`)
/// into a guaranteed valid UTF-8 byte index in `s`.
pub fn utf16_offset_to_utf8_byte_index(s: &str, utf16_offset: usize) -> usize {
    let mut utf16_acc = 0usize;
    for (byte_idx, ch) in s.char_indices() {
        if utf16_acc >= utf16_offset {
            return byte_idx;
        }
        utf16_acc += ch.len_utf16();
    }
    s.len()
}

/// Converts a Rust UTF-8 byte index in `s` into a JavaScript UTF-16 code-unit offset
/// suitable for `String.prototype.slice` and `HTMLInputElement.setSelectionRange`.
pub fn utf8_byte_index_to_utf16_offset(s: &str, byte_idx: usize) -> usize {
    let clamped = byte_idx.min(s.len());
    let mut utf16_acc = 0usize;
    for (idx, ch) in s.char_indices() {
        if idx >= clamped {
            break;
        }
        utf16_acc += ch.len_utf16();
    }
    utf16_acc
}

/// Base64 encoding helper for safe argument passing across processes
#[cfg(target_os = "windows")]
fn to_base64(bytes: &[u8]) -> String {
    const CHARSET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    let mut i = 0;
    while i < bytes.len() {
        let b0 = bytes[i];
        let b1 = if i + 1 < bytes.len() { bytes[i + 1] } else { 0 };
        let b2 = if i + 2 < bytes.len() { bytes[i + 2] } else { 0 };

        out.push(CHARSET[(b0 >> 2) as usize] as char);
        out.push(CHARSET[(((b0 & 3) << 4) | (b1 >> 4)) as usize] as char);
        if i + 1 < bytes.len() {
            out.push(CHARSET[(((b1 & 0xf) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if i + 2 < bytes.len() {
            out.push(CHARSET[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        i += 3;
    }
    out
}

/// Gets user home directory
fn get_user_home_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        if let Ok(userprofile) = std::env::var("USERPROFILE") {
            return Some(PathBuf::from(userprofile));
        }
        if let (Ok(drive), Ok(path)) = (std::env::var("HOMEDRIVE"), std::env::var("HOMEPATH")) {
            return Some(PathBuf::from(format!("{}{}", drive, path)));
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(home) = std::env::var("HOME") {
            return Some(PathBuf::from(home));
        }
    }
    None
}

/// Parses recorded SSH hosts and IPs from known_hosts and config
pub fn get_ssh_hosts() -> Vec<String> {
    let mut hosts = Vec::new();

    if let Some(home) = get_user_home_dir() {
        let ssh_dir = home.join(".ssh");

        // 1. Parse known_hosts
        let known_hosts_file = ssh_dir.join("known_hosts");
        if let Ok(content) = std::fs::read_to_string(known_hosts_file) {
            for line in content.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('@') {
                    continue;
                }
                if let Some(first_field) = trimmed.split_whitespace().next() {
                    for h in first_field.split(',') {
                        let mut clean_h = h.trim();
                        // Strip port and brackets like [host]:port
                        if clean_h.starts_with('[') {
                            if let Some(end_idx) = clean_h.find(']') {
                                clean_h = &clean_h[1..end_idx];
                            }
                        }
                        if !clean_h.is_empty()
                            && !clean_h.starts_with('|') // Ignore hashed entries
                            && !hosts.contains(&clean_h.to_string())
                        {
                            hosts.push(clean_h.to_string());
                        }
                    }
                }
            }
        }

        // 2. Parse ~/.ssh/config
        let config_file = ssh_dir.join("config");
        if let Ok(content) = std::fs::read_to_string(config_file) {
            for line in content.lines() {
                let trimmed = line.trim();
                if trimmed.to_lowercase().starts_with("host ") {
                    for host_part in trimmed[5..].split_whitespace() {
                        let clean = host_part.trim();
                        if !clean.is_empty()
                            && clean != "*"
                            && !clean.contains('*')
                            && !clean.contains('?')
                            && !hosts.contains(&clean.to_string())
                        {
                            hosts.push(clean.to_string());
                        }
                    }
                }
            }
        }
    }

    hosts
}

/// Path completion: resolves files and directories in current working directory (with `~/` expansion)
fn get_path_completions(cwd: &Path, raw_token: &str) -> Vec<String> {
    let mut results = Vec::new();
    let token_clean = raw_token.trim_matches('\'').trim_matches('"');

    if token_clean == "~" {
        return vec!["~/".to_string()];
    }

    let (display_dir_prefix, expanded_token) = if token_clean.starts_with("~/") || token_clean.starts_with("~\\") {
        if let Some(home) = get_user_home_dir() {
            let sep = if token_clean.starts_with("~\\") { '\\' } else { '/' };
            let rest = &token_clean[2..];
            let home_str = home.to_string_lossy();
            let expanded = format!("{}{}{}", home_str.trim_end_matches(&['/', '\\'][..]), sep, rest);
            let display_prefix = if let Some(last_slash) = token_clean.rfind(|c| c == '/' || c == '\\') {
                Some(token_clean[..=last_slash].to_string())
            } else {
                Some(format!("~{}", sep))
            };
            (display_prefix, expanded)
        } else {
            (None, token_clean.to_string())
        }
    } else {
        (None, token_clean.to_string())
    };

    let (search_dir, prefix, is_relative_or_abs) = if expanded_token.contains('/') || expanded_token.contains('\\') {
        let path = PathBuf::from(&expanded_token);
        if expanded_token.ends_with('/') || expanded_token.ends_with('\\') {
            let resolved_dir = if path.is_absolute() {
                path
            } else {
                cwd.join(path)
            };
            (resolved_dir, String::new(), true)
        } else {
            let parent = path.parent().unwrap_or(Path::new(""));
            let file_prefix = path.file_name().and_then(|f| f.to_str()).unwrap_or("").to_string();
            let resolved_dir = if parent.as_os_str().is_empty() {
                cwd.to_path_buf()
            } else if parent.is_absolute() {
                parent.to_path_buf()
            } else {
                cwd.join(parent)
            };
            (resolved_dir, file_prefix, true)
        }
    } else {
        (cwd.to_path_buf(), expanded_token.clone(), false)
    };

    if let Ok(entries) = std::fs::read_dir(&search_dir) {
        let prefix_lower = prefix.to_lowercase();
        let use_backslash = token_clean.contains('\\');
        let show_hidden = prefix.starts_with('.');
        let mut hidden_fallback = Vec::new();

        for entry in entries.flatten() {
            if let Ok(file_name) = entry.file_name().into_string() {
                if file_name.to_lowercase().starts_with(&prefix_lower) {
                    let is_hidden = file_name.starts_with('.');
                    let is_dir = entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false);
                    let mut candidate = file_name;
                    if is_dir {
                        candidate.push(if use_backslash { '\\' } else { '/' });
                    }

                    let formatted = if let Some(ref tilde_prefix) = display_dir_prefix {
                        format!("{}{}", tilde_prefix, candidate)
                    } else if is_relative_or_abs {
                        if token_clean.ends_with('/') || token_clean.ends_with('\\') {
                            format!("{}{}", token_clean, candidate)
                        } else {
                            let parent_str = if let Some(last_slash) = token_clean.rfind(|c| c == '/' || c == '\\') {
                                &token_clean[..=last_slash]
                            } else {
                                ""
                            };
                            format!("{}{}", parent_str, candidate)
                        }
                    } else {
                        candidate
                    };

                    if show_hidden || !is_hidden {
                        results.push(formatted);
                    } else {
                        hidden_fallback.push(formatted);
                    }
                }
            }
        }

        if results.is_empty() && !hidden_fallback.is_empty() {
            results = hidden_fallback;
        }
    }

    results.sort();
    results
}

#[cfg(target_os = "windows")]
#[derive(Deserialize)]
struct PsCompletionOutput {
    #[serde(rename = "ReplacementIndex")]
    replacement_index: Option<i32>,
    #[serde(rename = "ReplacementLength")]
    replacement_length: Option<usize>,
    #[serde(rename = "Matches")]
    matches: Option<Vec<String>>,
}

/// Windows: uses native PowerShell CommandCompletion engine
/// Dynamically computes native cmdlets, parameters, files, and env variables.
/// `cursor_utf16` is in .NET / JS UTF-16 code units; returned `replace_start`/`replace_end`
/// are normalized to UTF-8 byte indices for consistency with `complete_input_utf8`.
#[cfg(target_os = "windows")]
fn get_powershell_native_completions(input: &str, cursor_utf16: usize, cwd: &Path) -> Option<TabCompletionResult> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    let b64 = to_base64(input.as_bytes());
    let script = format!(
        "$b=[System.Convert]::FromBase64String('{}');$inp=[System.Text.Encoding]::UTF8.GetString($b);$c=[System.Management.Automation.CommandCompletion]::CompleteInput($inp, {}, [hashtable]@{{}});[PSCustomObject]@{{ ReplacementIndex=$c.ReplacementIndex; ReplacementLength=$c.ReplacementLength; Matches=@($c.CompletionMatches | ForEach-Object {{ $_.CompletionText }}) }} | ConvertTo-Json -Compress",
        b64, cursor_utf16
    );

    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let mut cmd = Command::new("powershell.exe");
    cmd.args(&["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &script]);
    cmd.current_dir(cwd);
    cmd.creation_flags(CREATE_NO_WINDOW);

    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }

    let stdout_str = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if stdout_str.is_empty() {
        return None;
    }

    let parsed: PsCompletionOutput = serde_json::from_str(&stdout_str).ok()?;
    let matches = parsed.matches.unwrap_or_default();
    if matches.is_empty() {
        return None;
    }

    let rep_idx = parsed.replacement_index.unwrap_or(0);
    let rep_len = parsed.replacement_length.unwrap_or(0);
    let start_utf16 = if rep_idx >= 0 { rep_idx as usize } else { 0 };
    let end_utf16 = start_utf16.saturating_add(rep_len);
    let start = utf16_offset_to_utf8_byte_index(input, start_utf16);
    let end = utf16_offset_to_utf8_byte_index(input, end_utf16).max(start);
    let token = if start <= end && end <= input.len() {
        input[start..end].to_string()
    } else {
        String::new()
    };

    Some(TabCompletionResult {
        token,
        replace_start: start,
        replace_end: end,
        candidates: matches,
    })
}

/// Linux/Unix: invokes native bash compgen engine
#[cfg(not(target_os = "windows"))]
fn get_unix_native_completions(token: &str, cwd: &Path) -> Option<Vec<String>> {
    use std::process::Command;

    let output = Command::new("bash")
        .args(&["-c", &format!("compgen -c '{}'", token)])
        .current_dir(cwd)
        .output()
        .ok()?;

    if !output.status.success() {
        return None;
    }

    let stdout_str = String::from_utf8_lossy(&output.stdout);
    let mut candidates: Vec<String> = stdout_str
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    candidates.sort();
    candidates.dedup();

    if candidates.is_empty() {
        None
    } else {
        Some(candidates)
    }
}

/// Computes common prefix for tab completion
pub fn get_common_prefix(strs: &[String]) -> String {
    if strs.is_empty() {
        return String::new();
    }
    let first = &strs[0];
    let mut len = first.len();

    for s in &strs[1..] {
        len = first
            .chars()
            .zip(s.chars())
            .take(len)
            .take_while(|(a, b)| a == b)
            .count();
        if len == 0 {
            break;
        }
    }

    first.chars().take(len).collect()
}

#[allow(dead_code)]
const LINUX_COMMON_COMMANDS: &[&str] = &[
    "apt", "apt-get", "apt-cache", "dpkg", "yum", "dnf", "rpm", "pacman", "zypper", "apk",
    "ls", "cat", "more", "less", "head", "tail", "grep", "egrep", "fgrep", "awk", "sed",
    "find", "locate", "which", "whereis", "file", "stat", "touch", "mkdir", "rmdir", "cp",
    "mv", "rm", "ln", "chmod", "chown", "chgrp", "tar", "gzip", "gunzip", "bzip2", "bunzip2",
    "zip", "unzip", "xz", "unxz", "df", "du", "free", "top", "htop", "iotop", "ps", "pstree",
    "kill", "killall", "pkill", "pgrep", "nice", "renice", "nohup", "screen", "tmux",
    "systemctl", "journalctl", "service", "init", "hostnamectl", "timedatectl", "localectl",
    "loginctl", "sysctl", "dmesg", "uname", "uptime", "whoami", "id", "groups", "w", "who",
    "last", "lastlog", "useradd", "userdel", "usermod", "groupadd", "groupdel", "passwd",
    "su", "sudo", "visudo", "chsh", "chfn", "crontab", "at", "batch",
    "ip", "ifconfig", "netstat", "ss", "route", "ping", "ping6", "traceroute", "tracepath",
    "mtr", "nslookup", "dig", "host", "arp", "ethtool", "tcpdump", "iptables", "ip6tables",
    "nft", "ufw", "firewall-cmd", "ssh", "scp", "sftp", "rsync", "rz", "sz", "rc", "zc", "lrz", "lsz", "wget", "curl", "nc", "ncat",
    "netcat", "socat", "telnet", "ftp", "lsof", "fuser",
    "mount", "umount", "fdisk", "gdisk", "parted", "lsblk", "blkid", "mkfs", "fsck", "tune2fs",
    "dd", "sync", "swapon", "swapoff", "mdadm", "pvcreate", "vgcreate", "lvcreate", "lvs", "vgs", "pvs",
    "echo", "printf", "clear", "reset", "history", "alias", "unalias", "export", "env", "printenv",
    "source", "eval", "exec", "exit", "logout", "read", "type", "hash", "help",
    "cut", "paste", "join", "sort", "uniq", "wc", "tr", "col", "column", "expand", "unexpand",
    "diff", "cmp", "comm", "patch", "tee", "xargs", "yes", "seq", "basename", "dirname",
    "envsubst", "expr", "test", "true", "false",
    "git", "svn", "docker", "docker-compose", "podman", "kubectl", "helm", "crictl", "containerd",
    "nginx", "apache2", "httpd", "caddy", "mysql", "mysqldump", "psql", "pg_dump", "redis-cli",
    "mongod", "mongosh", "sqlite3", "python", "python3", "pip", "pip3", "node", "npm", "npx",
    "pnpm", "yarn", "bun", "deno", "cargo", "rustc", "rustup", "go", "java", "javac", "mvn",
    "gradle", "php", "composer", "ruby", "gem", "perl", "lua", "make", "cmake", "gcc", "g++",
    "clang", "clang++", "gdb", "valgrind", "strace", "ltrace", "vim", "vi", "nano", "emacs",
    "reboot", "shutdown", "poweroff", "halt", "ll", "la"
];

/// Dynamically extracts short and long flags from --help text
fn extract_options_from_help_text(text: &str) -> Vec<String> {
    let mut opts = Vec::new();
    for token in text.split(|c: char| {
        c.is_whitespace()
            || c == ','
            || c == '['
            || c == ']'
            || c == '('
            || c == ')'
            || c == '|'
            || c == ';'
            || c == ':'
            || c == '<'
            || c == '>'
            || c == '"'
            || c == '\''
    }) {
        let trimmed = token.trim_end_matches('.');
        if trimmed.is_empty() || trimmed == "-" || trimmed == "--" {
            continue;
        }
        let opt_part = trimmed.split('=').next().unwrap_or(trimmed);
        if opt_part.starts_with("--") && opt_part.len() > 2 {
            let name = &opt_part[2..];
            if name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                && name.chars().next().map(|c| c.is_ascii_alphanumeric()).unwrap_or(false)
            {
                opts.push(opt_part.to_string());
            }
        } else if opt_part.starts_with('-') && !opt_part.starts_with("--") && opt_part.len() >= 2 && opt_part.len() <= 4 {
            let name = &opt_part[1..];
            if name.chars().all(|c| c.is_ascii_alphanumeric() || c == '?') {
                opts.push(opt_part.to_string());
            }
        }
    }
    opts.sort();
    opts.dedup();
    opts
}

/// Built-in flags cache for common commands
fn get_builtin_command_options(cmd: &str) -> Vec<&'static str> {
    match cmd {
        "netstat" => vec![
            "-a", "-t", "-u", "-n", "-l", "-p", "-r", "-i", "-s", "-c", "-e", "-o", "-g", "-M", "-v", "-W", "-T", "-Z", "-F", "-C", "-N", "-h", "-V", "-4", "-6",
            "-tulnp", "-antp", "-anp", "-tlpn", "-rn",
            "--all", "--listening", "--numeric", "--numeric-hosts", "--numeric-ports", "--numeric-users",
            "--symbolic", "--route", "--groups", "--interfaces", "--masquerade", "--statistics",
            "--verbose", "--wide", "--notrim", "--continuous", "--extend", "--timers", "--program",
            "--processes", "--tcp", "--udp", "--udplite", "--sctp", "--raw", "--unix", "--inet",
            "--inet6", "--fib", "--cache", "--context", "--help", "--version",
        ],
        "ss" => vec![
            "-a", "-l", "-t", "-u", "-w", "-x", "-n", "-r", "-p", "-e", "-m", "-o", "-i", "-s", "-4", "-6", "-0", "-Z", "-z", "-H", "-h", "-V",
            "-tulnp", "-antp", "-anp",
            "--all", "--listening", "--tcp", "--udp", "--raw", "--unix", "--numeric", "--resolve",
            "--processes", "--extended", "--memory", "--options", "--info", "--summary", "--ipv4",
            "--ipv6", "--packet", "--context", "--no-header", "--help", "--version",
        ],
        "ls" | "ll" | "la" => vec![
            "-a", "-A", "-l", "-h", "-r", "-t", "-S", "-R", "-d", "-i", "-1", "-C", "-m", "-p", "-F", "-Z",
            "-la", "-lh", "-ltr", "-alh",
            "--all", "--almost-all", "--long", "--human-readable", "--reverse", "--recursive",
            "--directory", "--inode", "--classify", "--color", "--full-time", "--sort", "--time-style",
            "--help", "--version",
        ],
        "systemctl" => vec![
            "-a", "-t", "-l", "-f", "-n", "-q", "-H", "--all", "--type", "--state", "--full",
            "--follow", "--lines", "--quiet", "--now", "--system", "--user", "--no-pager",
            "--no-legend", "--failed", "--help", "--version",
        ],
        "journalctl" => vec![
            "-u", "-f", "-n", "-r", "-k", "-b", "-p", "-o", "-x", "-e", "--unit", "--follow",
            "--lines", "--reverse", "--dmesg", "--boot", "--priority", "--output", "--catalog",
            "--pager-end", "--since", "--until", "--disk-usage", "--vacuum-size", "--vacuum-time",
            "--no-pager", "--help", "--version",
        ],
        "grep" | "egrep" | "fgrep" => vec![
            "-i", "-v", "-r", "-R", "-n", "-l", "-L", "-c", "-E", "-F", "-P", "-w", "-x", "-o", "-q", "-s", "-A", "-B", "-C", "-e", "-f",
            "--ignore-case", "--invert-match", "--recursive", "--line-number", "--files-with-matches",
            "--count", "--extended-regexp", "--fixed-strings", "--perl-regexp", "--word-regexp",
            "--only-matching", "--quiet", "--after-context", "--before-context", "--context",
            "--exclude", "--include", "--exclude-dir", "--color", "--help", "--version",
        ],
        "find" => vec![
            "-name", "-iname", "-type", "-size", "-mtime", "-mmin", "-atime", "-ctime", "-user",
            "-group", "-perm", "-maxdepth", "-mindepth", "-empty", "-exec", "-delete", "-print",
            "-print0", "-prune", "--help", "--version",
        ],
        "ps" => vec![
            "-e", "-f", "-F", "-l", "-u", "-p", "-C", "-o", "-H", "-T", "aux", "-ef",
            "--forest", "--sort", "--pid", "--ppid", "--user", "--group", "--tty", "--format",
            "--no-headers", "--headers", "--help", "--version",
        ],
        "df" => vec![
            "-h", "-H", "-T", "-i", "-a", "-l", "-k", "-m", "-t", "-x",
            "--human-readable", "--si", "--print-type", "--inodes", "--all", "--local",
            "--type", "--exclude-type", "--total", "--help", "--version",
        ],
        "free" => vec![
            "-b", "-k", "-m", "-g", "-h", "-t", "-s", "-c", "-w",
            "--bytes", "--kibi", "--mebi", "--gibi", "--human", "--total", "--seconds", "--count",
            "--wide", "--help", "--version",
        ],
        "du" => vec![
            "-h", "-s", "-a", "-c", "-d", "-k", "-m", "-x",
            "--human-readable", "--summarize", "--all", "--total", "--max-depth",
            "--one-file-system", "--exclude", "--apparent-size", "--help", "--version",
        ],
        "tar" => vec![
            "-c", "-x", "-t", "-v", "-f", "-z", "-j", "-J", "-C", "-p", "-h",
            "-czvf", "-xzvf", "-tf", "-cjvf", "-xjvf",
            "--create", "--extract", "--list", "--verbose", "--file", "--gzip", "--bzip2", "--xz",
            "--directory", "--preserve-permissions", "--exclude", "--strip-components", "--help", "--version",
        ],
        "curl" => vec![
            "-i", "-I", "-L", "-s", "-S", "-v", "-k", "-X", "-H", "-d", "-F", "-o", "-O", "-u", "-x", "-A", "-m",
            "--include", "--head", "--location", "--silent", "--show-error", "--verbose", "--insecure",
            "--request", "--header", "--data", "--data-raw", "--data-binary", "--form", "--output",
            "--remote-name", "--user", "--proxy", "--user-agent", "--max-time", "--connect-timeout",
            "--compressed", "--fail", "--help", "--version",
        ],
        "wget" => vec![
            "-q", "-v", "-O", "-P", "-c", "-b", "-r", "-m", "-N", "-S", "-t", "-T",
            "--quiet", "--verbose", "--output-document", "--directory-prefix", "--continue",
            "--background", "--recursive", "--mirror", "--timestamping", "--server-response",
            "--tries", "--timeout", "--no-check-certificate", "--header", "--user-agent",
            "--help", "--version",
        ],
        "ip" => vec![
            "-4", "-6", "-s", "-d", "-l", "-c", "-o", "-r", "-br", "-j", "-p", "-n", "-V", "-h",
            "--stats", "--details", "--color", "--oneline", "--resolve", "--brief", "--json",
            "--pretty", "--netns", "--Version", "--help",
        ],
        "docker" => vec![
            "-v", "-H", "-D", "-l", "--version", "--host", "--debug", "--log-level", "--tls",
            "--tlsverify", "--config", "--context", "--help",
        ],
        "git" => vec![
            "-v", "-C", "-c", "-p", "-P", "--version", "--help", "--C", "--git-dir",
            "--work-tree", "--namespace", "--bare", "--no-pager",
        ],
        "ssh" => vec![
            "-p", "-i", "-l", "-v", "-vv", "-vvv", "-N", "-f", "-L", "-R", "-D", "-J", "-o", "-X", "-Y", "-t", "-T", "-q", "-C", "-4", "-6", "-V",
        ],
        "scp" => vec![
            "-P", "-i", "-r", "-p", "-q", "-v", "-C", "-l", "-J", "-o", "-4", "-6",
        ],
        "ping" => vec![
            "-c", "-i", "-s", "-t", "-W", "-w", "-q", "-v", "-n", "-4", "-6", "-I", "-f", "-a",
            "--help", "--version",
        ],
        "lsof" => vec![
            "-i", "-p", "-u", "-c", "-n", "-P", "-t", "-a", "-R", "-L", "+D", "+d", "-h", "-v",
        ],
        "top" | "htop" => vec![
            "-d", "-p", "-u", "-U", "-n", "-b", "-H", "-c", "-i", "-s", "-v", "-h",
            "--delay", "--pid", "--user", "--no-color", "--tree", "--sort-key", "--help", "--version",
        ],
        "rm" => vec![
            "-r", "-f", "-rf", "-i", "-v", "-d", "--recursive", "--force", "--interactive",
            "--verbose", "--dir", "--no-preserve-root", "--help", "--version",
        ],
        "cp" => vec![
            "-r", "-R", "-f", "-i", "-v", "-p", "-a", "-u", "-l", "-s", "--recursive", "--force",
            "--interactive", "--verbose", "--preserve", "--archive", "--update", "--help", "--version",
        ],
        "mv" => vec![
            "-f", "-i", "-v", "-n", "-u", "--force", "--interactive", "--verbose",
            "--no-clobber", "--update", "--help", "--version",
        ],
        "mkdir" => vec![
            "-p", "-v", "-m", "--parents", "--verbose", "--mode", "--help", "--version",
        ],
        "chmod" => vec![
            "-R", "-v", "-c", "-f", "--recursive", "--verbose", "--changes", "--silent", "--help", "--version",
        ],
        "chown" => vec![
            "-R", "-v", "-c", "-f", "-h", "--recursive", "--verbose", "--changes", "--silent",
            "--no-dereference", "--help", "--version",
        ],
        "tail" | "head" => vec![
            "-n", "-f", "-F", "-c", "-q", "-v", "-s", "--lines", "--follow", "--bytes",
            "--quiet", "--verbose", "--sleep-interval", "--help", "--version",
        ],
        "cat" => vec![
            "-n", "-b", "-s", "-E", "-T", "-v", "-A", "--number", "--number-nonblank",
            "--squeeze-blank", "--show-ends", "--show-tabs", "--show-all", "--help", "--version",
        ],
        _ => vec![
            "-a", "-h", "-l", "-n", "-v", "-f", "-r", "-q",
            "--help", "--version", "--verbose", "--quiet", "--all", "--force",
        ],
    }
}

fn has_builtin_command_options(cmd: &str) -> bool {
    matches!(
        cmd,
        "netstat"
            | "ss"
            | "ls"
            | "ll"
            | "la"
            | "systemctl"
            | "journalctl"
            | "grep"
            | "egrep"
            | "fgrep"
            | "find"
            | "ps"
            | "df"
            | "free"
            | "du"
            | "tar"
            | "curl"
            | "wget"
            | "ip"
            | "docker"
            | "git"
            | "ssh"
            | "scp"
            | "ping"
            | "lsof"
            | "top"
            | "htop"
            | "rm"
            | "cp"
            | "mv"
            | "mkdir"
            | "chmod"
            | "chown"
            | "tail"
            | "head"
            | "cat"
    )
}

/// Dynamically extracts subcommand identifiers from `--help` output (e.g. indented command tables or `ip` OBJECT := { ... } lists)
fn extract_subcommands_from_help_text(text: &str) -> Vec<String> {
    let mut subs = Vec::new();

    // 1. Parse brace-delimited object lists such as iproute2 `OBJECT := { address | addrlabel | link | route | ... }`
    if let Some(obj_idx) = text.find("OBJECT :=") {
        if let Some(open_b) = text[obj_idx..].find('{') {
            let after_open = &text[obj_idx + open_b + 1..];
            if let Some(close_b) = after_open.find('}') {
                for part in after_open[..close_b].split('|') {
                    let tok = part.trim();
                    if tok.len() >= 2
                        && tok.len() <= 28
                        && tok.chars().next().map(|c| c.is_ascii_lowercase()).unwrap_or(false)
                        && tok.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                    {
                        subs.push(tok.to_string());
                    }
                }
            }
        }
    }

    // 2. Parse indented subcommand rows (`  install   Install packages` or `  up, start   Start services`)
    let mut in_commands_section = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower.ends_with(':')
            && (lower.contains("command")
                || lower.contains("subcommand")
                || lower.contains("operation")
                || lower.contains("action")
                || lower.contains("object"))
        {
            in_commands_section = true;
            continue;
        }
        if !line.starts_with(' ') && !line.starts_with('\t') && lower.ends_with(':') {
            in_commands_section = false;
            continue;
        }
        let leading_ws = line.len() - line.trim_start().len();
        if (in_commands_section || (2..=6).contains(&leading_ws))
            && !trimmed.starts_with('-')
            && (trimmed.contains("  ") || trimmed.contains('\t'))
        {
            let first_col = trimmed
                .split("  ")
                .next()
                .unwrap_or(trimmed)
                .split('\t')
                .next()
                .unwrap_or(trimmed)
                .trim();
            for alias in first_col.split(',') {
                let word = alias.split_whitespace().next().unwrap_or("").trim();
                if word.len() >= 2
                    && word.len() <= 28
                    && word.chars().next().map(|c| c.is_ascii_lowercase()).unwrap_or(false)
                    && word.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                    && !matches!(
                        word,
                        "usage" | "or" | "and" | "the" | "for" | "with" | "from" | "default" | "example" | "note"
                    )
                {
                    subs.push(word.to_string());
                }
            }
        }
    }

    subs.sort();
    subs.dedup();
    subs
}

/// Queries a remote SSH probe and caches the line-separated token list in `REMOTE_TAB_CACHE`.
/// Inserts a completion cache entry into `REMOTE_TAB_CACHE` while keeping memory strictly bounded.
fn insert_remote_tab_cache(key: String, items: Vec<String>) {
    if let Ok(mut guard) = REMOTE_TAB_CACHE.lock() {
        let map = guard.get_or_insert_with(HashMap::new);
        if map.len() >= 256 {
            map.retain(|_, (_, ts)| ts.elapsed() < Duration::from_secs(600));
            if map.len() >= 512 {
                map.clear();
            }
        }
        map.insert(key, (items, Instant::now()));
    }
}

/// Extracts a safe Kubernetes `-n <ns>` / `--namespace=<ns>` argument from prior CLI tokens.
fn extract_kubectl_namespace<'a>(prior_words: &[&'a str]) -> Option<&'a str> {
    let mut i = 0;
    while i < prior_words.len() {
        let w = prior_words[i];
        let candidate = if matches!(w, "-n" | "--namespace") {
            i += 1;
            prior_words.get(i).copied()
        } else if let Some(val) = w.strip_prefix("--namespace=") {
            Some(val)
        } else {
            None
        };
        if let Some(ns) = candidate {
            if !ns.is_empty()
                && ns
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            {
                return Some(ns);
            }
        }
        i += 1;
    }
    None
}

fn query_remote_cached_tokens(
    sess: &crate::remote::RemoteSessionConfig,
    cache_suffix: &str,
    probe_cmd: &str,
    ttl_secs: u64,
) -> Vec<String> {
    let Some(ref host) = sess.host else {
        return Vec::new();
    };
    let port = sess.port.unwrap_or(22);
    let user = sess.user.as_deref().unwrap_or("root");
    let cache_key = format!("{}:{}:{}:dyn:{}", host, port, user, cache_suffix);
    if let Ok(guard) = REMOTE_TAB_CACHE.lock() {
        if let Some(ref map) = *guard {
            if let Some((items, instant)) = map.get(&cache_key) {
                if instant.elapsed() < Duration::from_secs(ttl_secs) {
                    return items.clone();
                }
            }
        }
    }
    if let Ok(stdout) = crate::remote::run_ssh_quick_probe(sess, probe_cmd, None) {
        let mut items: Vec<String> = stdout
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty() && !l.contains("__ATERMIO_"))
            .collect();
        items.sort();
        items.dedup();
        if !items.is_empty() {
            insert_remote_tab_cache(cache_key, items.clone());
        }
        items
    } else {
        Vec::new()
    }
}

/// Parses prior tokens (between `base_cmd` and the active token) into positional subcommands and trailing flag.
fn parse_prior_cli_context<'a>(base_cmd: &str, prior_words: &[&'a str]) -> (Vec<&'a str>, Option<&'a str>) {
    let mut pos_args: Vec<&'a str> = Vec::new();
    let mut skip_next = false;
    for &w in prior_words {
        if skip_next {
            skip_next = false;
            continue;
        }
        if w.starts_with('-') {
            if !w.contains('=')
                && matches!(
                    (base_cmd, w),
                    ("ip", "-n" | "-netns" | "-V" | "-rc" | "-l" | "-c")
                        | ("systemctl", "-t" | "--type" | "--state" | "-H" | "-M")
                        | ("journalctl", "-u" | "--unit" | "-n" | "--lines" | "-p" | "-o" | "-S" | "-U")
                        | ("git", "-C" | "-c" | "--git-dir" | "--work-tree")
                        | ("docker" | "podman" | "nerdctl", "-H" | "--host" | "--context" | "--config" | "-l")
                        | ("kubectl" | "helm", "-n" | "--namespace" | "--context" | "--kubeconfig" | "-o")
                )
            {
                skip_next = true;
            }
            continue;
        }
        pos_args.push(w);
    }
    let last_flag = prior_words.last().copied().filter(|w| w.starts_with('-'));
    (pos_args, last_flag)
}

/// Context-aware CLI subcommand, systemd unit, and network interface completion.
/// Returns `Some((candidates, authoritative))` where `authoritative = true` prevents falling back
/// to listing unrelated files/dotfiles in `$PWD` when completing subcommand positions (e.g. `ip `, `ip ad`).
fn get_cli_subcommand_completions(
    base_cmd: &str,
    prior_words: &[&str],
    clean_token: &str,
    sess_opt: Option<&crate::remote::RemoteSessionConfig>,
) -> Option<(Vec<String>, bool)> {
    // Explicit filesystem path tokens always defer to path completion
    if clean_token.contains('/')
        || clean_token.contains('\\')
        || clean_token.starts_with('~')
        || clean_token == "."
        || clean_token == ".."
    {
        return None;
    }

    let (pos_args, last_flag) = parse_prior_cli_context(base_cmd, prior_words);
    let tok_lower = clean_token.to_ascii_lowercase();
    let filter_static = |list: &[&str]| -> Vec<String> {
        let mut out: Vec<String> = list
            .iter()
            .filter(|cand| cand.to_ascii_lowercase().starts_with(&tok_lower))
            .map(|s| (*s).to_string())
            .collect();
        out.sort();
        out.dedup();
        out
    };
    let filter_owned = |list: Vec<String>| -> Vec<String> {
        let mut out: Vec<String> = list
            .into_iter()
            .filter(|cand| cand.to_ascii_lowercase().starts_with(&tok_lower))
            .collect();
        out.sort();
        out.dedup();
        if out.len() > 80 {
            out.truncate(80);
        }
        out
    };

    // Flag-value completion (e.g. `journalctl -u <unit>`, `kubectl -n <namespace>`)
    if base_cmd == "journalctl" && matches!(last_flag, Some("-u" | "--unit")) {
        if let Some(sess) = sess_opt.filter(|s| s.session_type == "ssh") {
            let units = query_remote_cached_tokens(
                sess,
                "systemd_units",
                "systemctl list-unit-files --type=service --no-legend --no-pager 2>/dev/null | awk '{print $1}'; systemctl list-units --type=service --all --no-legend --no-pager 2>/dev/null | awk '{print $1}'",
                15,
            );
            return Some((filter_owned(units), true));
        }
    }
    if matches!(base_cmd, "kubectl" | "helm") && matches!(last_flag, Some("-n" | "--namespace")) {
        if let Some(sess) = sess_opt.filter(|s| s.session_type == "ssh") {
            let namespaces = query_remote_cached_tokens(
                sess,
                "k8s_namespaces",
                "kubectl get namespaces -o jsonpath='{.items[*].metadata.name}' 2>/dev/null | tr ' ' '\\n'",
                20,
            );
            if !namespaces.is_empty() {
                return Some((filter_owned(namespaces), true));
            }
        }
    }

    match base_cmd {
        "ip" => {
            if prior_words.last().copied() == Some("dev") {
                if let Some(sess) = sess_opt.filter(|s| s.session_type == "ssh") {
                    let nics = query_remote_cached_tokens(sess, "net_devs", "ls -1 /sys/class/net 2>/dev/null", 10);
                    return Some((filter_owned(nics), true));
                }
            }
            if pos_args.is_empty() {
                return Some((
                    filter_static(&[
                        "addr", "address", "addrlabel", "link", "route", "rule", "neigh", "neighbor",
                        "netns", "tunnel", "tuntap", "maddress", "mroute", "monitor", "vrf", "xfrm",
                        "mptcp", "nexthop", "tcpmetrics", "token", "l2tp",
                    ]),
                    true,
                ));
            }
            let sub0 = pos_args[0].to_ascii_lowercase();
            if pos_args.len() == 1 {
                if "address".starts_with(sub0.as_str()) || sub0 == "addr" {
                    return Some((
                        filter_static(&["show", "add", "del", "flush", "change", "replace", "dev", "up", "down"]),
                        true,
                    ));
                }
                if "link".starts_with(sub0.as_str()) {
                    return Some((
                        filter_static(&[
                            "show", "set", "add", "delete", "dev", "up", "down", "mtu", "promisc", "master", "nomaster",
                        ]),
                        true,
                    ));
                }
                if "route".starts_with(sub0.as_str()) && sub0 != "r" {
                    return Some((
                        filter_static(&[
                            "show", "list", "get", "add", "del", "change", "replace", "flush", "default", "via", "dev", "table",
                        ]),
                        true,
                    ));
                }
                if sub0 == "r" {
                    return Some((
                        filter_static(&["show", "list", "get", "add", "del", "replace", "flush", "default", "via", "dev"]),
                        true,
                    ));
                }
                if "neighbor".starts_with(sub0.as_str()) || "neighbour".starts_with(sub0.as_str()) {
                    return Some((filter_static(&["show", "add", "del", "replace", "flush", "dev"]), true));
                }
                if "rule".starts_with(sub0.as_str()) {
                    return Some((
                        filter_static(&["show", "list", "add", "del", "flush", "from", "to", "table", "lookup"]),
                        true,
                    ));
                }
                if sub0 == "netns" {
                    return Some((
                        filter_static(&["list", "add", "delete", "exec", "identify", "pids", "monitor"]),
                        true,
                    ));
                }
            } else if pos_args.len() == 2 && "link".starts_with(sub0.as_str()) && pos_args[1] == "set" {
                if let Some(sess) = sess_opt.filter(|s| s.session_type == "ssh") {
                    let nics = query_remote_cached_tokens(sess, "net_devs", "ls -1 /sys/class/net 2>/dev/null", 10);
                    return Some((filter_owned(nics), true));
                }
            }
            None
        }
        "systemctl" => {
            if pos_args.is_empty() {
                return Some((
                    filter_static(&[
                        "status", "start", "stop", "restart", "reload", "enable", "disable",
                        "daemon-reload", "is-active", "is-enabled", "list-units", "list-unit-files",
                        "list-timers", "list-sockets", "cat", "edit", "mask", "unmask", "show",
                        "reset-failed", "isolate", "get-default", "set-default", "reboot", "poweroff",
                    ]),
                    true,
                ));
            }
            if pos_args.len() >= 1
                && matches!(
                    pos_args[0],
                    "status"
                        | "start"
                        | "stop"
                        | "restart"
                        | "reload"
                        | "enable"
                        | "disable"
                        | "cat"
                        | "edit"
                        | "mask"
                        | "unmask"
                        | "is-active"
                        | "is-enabled"
                        | "show"
                )
            {
                if let Some(sess) = sess_opt.filter(|s| s.session_type == "ssh") {
                    let units = query_remote_cached_tokens(
                        sess,
                        "systemd_units",
                        "systemctl list-unit-files --no-legend --no-pager 2>/dev/null | awk '{print $1}'; systemctl list-units --all --no-legend --no-pager 2>/dev/null | awk '{print $1}'",
                        15,
                    );
                    return Some((filter_owned(units), true));
                }
            }
            None
        }
        "service" => {
            if pos_args.is_empty() {
                if let Some(sess) = sess_opt.filter(|s| s.session_type == "ssh") {
                    let svcs = query_remote_cached_tokens(
                        sess,
                        "sysv_services",
                        "ls -1 /etc/init.d 2>/dev/null; systemctl list-unit-files --type=service --no-legend --no-pager 2>/dev/null | awk '{sub(/\\.service$/,\"\",$1); print $1}'",
                        20,
                    );
                    return Some((filter_owned(svcs), true));
                }
            } else if pos_args.len() == 1 {
                return Some((filter_static(&["status", "start", "stop", "restart", "reload"]), true));
            }
            None
        }
        "nmcli" => {
            if pos_args.is_empty() {
                return Some((
                    filter_static(&["general", "networking", "radio", "connection", "device", "agent", "monitor"]),
                    true,
                ));
            }
            if pos_args.len() == 1 {
                if "connection".starts_with(&pos_args[0].to_ascii_lowercase()) {
                    return Some((
                        filter_static(&["show", "up", "down", "modify", "add", "delete", "reload"]),
                        true,
                    ));
                }
                if "device".starts_with(&pos_args[0].to_ascii_lowercase()) {
                    return Some((
                        filter_static(&["status", "show", "connect", "reapply", "modify", "disconnect", "wifi"]),
                        true,
                    ));
                }
            }
            None
        }
        "firewall-cmd" => Some((
            filter_static(&[
                "--state",
                "--reload",
                "--permanent",
                "--list-all",
                "--list-ports",
                "--list-services",
                "--add-port=",
                "--remove-port=",
                "--add-service=",
                "--remove-service=",
                "--get-active-zones",
                "--zone=",
            ]),
            true,
        )),
        "ufw" => {
            if pos_args.is_empty() {
                return Some((
                    filter_static(&[
                        "status", "enable", "disable", "allow", "deny", "reject", "delete", "reload", "reset",
                    ]),
                    true,
                ));
            }
            None
        }
        "timedatectl" => {
            if pos_args.is_empty() {
                return Some((
                    filter_static(&["status", "set-time", "set-timezone", "list-timezones", "set-ntp"]),
                    true,
                ));
            }
            None
        }
        "hostnamectl" => {
            if pos_args.is_empty() {
                return Some((filter_static(&["status", "set-hostname"]), true));
            }
            None
        }
        "dnf" | "yum" | "apt" | "apt-get" => {
            if pos_args.is_empty() {
                return Some((
                    filter_static(&[
                        "install", "remove", "erase", "update", "upgrade", "search", "info", "list",
                        "provides", "clean", "makecache", "repolist", "autoremove", "history", "groupinstall",
                    ]),
                    true,
                ));
            }
            None
        }
        "docker" | "podman" | "nerdctl" => {
            if pos_args.is_empty() {
                return Some((
                    filter_static(&[
                        "ps", "image", "images", "run", "exec", "logs", "stop", "start", "restart",
                        "rm", "rmi", "pull", "push", "build", "compose", "inspect", "network",
                        "volume", "system", "stats", "top", "cp", "login", "logout", "tag", "info",
                        "version", "history",
                    ]),
                    true,
                ));
            }
            if pos_args.len() == 1 {
                match pos_args[0] {
                    "image" => {
                        return Some((
                            filter_static(&[
                                "ls", "inspect", "rm", "prune", "pull", "push", "tag", "history", "build",
                            ]),
                            true,
                        ));
                    }
                    "compose" => {
                        return Some((
                            filter_static(&[
                                "up", "down", "ps", "logs", "restart", "pull", "build", "exec", "stop", "start", "config",
                            ]),
                            true,
                        ));
                    }
                    "network" => {
                        return Some((
                            filter_static(&["ls", "inspect", "create", "rm", "prune", "connect", "disconnect"]),
                            true,
                        ));
                    }
                    "volume" => {
                        return Some((
                            filter_static(&["ls", "inspect", "create", "rm", "prune"]),
                            true,
                        ));
                    }
                    "system" => {
                        return Some((filter_static(&["df", "info", "prune", "events"]), true));
                    }
                    "logs" | "exec" | "stop" | "start" | "restart" | "rm" | "inspect" | "top"
                    | "stats" | "pause" | "unpause" | "kill" => {
                        if let Some(sess) = sess_opt.filter(|s| s.session_type == "ssh") {
                            let cache_key = format!("{}_containers", base_cmd);
                            let probe = format!("{} ps -a --format '{{{{.Names}}}}' 2>/dev/null", base_cmd);
                            let names = query_remote_cached_tokens(sess, &cache_key, &probe, 8);
                            if !names.is_empty() {
                                return Some((filter_owned(names), true));
                            }
                        }
                    }
                    "rmi" | "tag" | "push" | "history" => {
                        if let Some(sess) = sess_opt.filter(|s| s.session_type == "ssh") {
                            let cache_key = format!("{}_images", base_cmd);
                            let probe = format!(
                                "{} images --format '{{{{.Repository}}}}:{{{{.Tag}}}}' 2>/dev/null | grep -v '<none>'",
                                base_cmd
                            );
                            let imgs = query_remote_cached_tokens(sess, &cache_key, &probe, 15);
                            if !imgs.is_empty() {
                                return Some((filter_owned(imgs), true));
                            }
                        }
                    }
                    _ => {}
                }
            }
            if pos_args.len() == 2 {
                if let Some(sess) = sess_opt.filter(|s| s.session_type == "ssh") {
                    match (pos_args[0], pos_args[1]) {
                        ("network", "inspect" | "rm" | "connect" | "disconnect") => {
                            let cache_key = format!("{}_networks", base_cmd);
                            let probe = format!("{} network ls --format '{{{{.Name}}}}' 2>/dev/null", base_cmd);
                            let nets = query_remote_cached_tokens(sess, &cache_key, &probe, 15);
                            if !nets.is_empty() {
                                return Some((filter_owned(nets), true));
                            }
                        }
                        ("volume", "inspect" | "rm") => {
                            let cache_key = format!("{}_volumes", base_cmd);
                            let probe = format!("{} volume ls --format '{{{{.Name}}}}' 2>/dev/null", base_cmd);
                            let vols = query_remote_cached_tokens(sess, &cache_key, &probe, 15);
                            if !vols.is_empty() {
                                return Some((filter_owned(vols), true));
                            }
                        }
                        ("image", "inspect" | "rm" | "history" | "tag" | "push") => {
                            let cache_key = format!("{}_images", base_cmd);
                            let probe = format!(
                                "{} images --format '{{{{.Repository}}}}:{{{{.Tag}}}}' 2>/dev/null | grep -v '<none>'",
                                base_cmd
                            );
                            let imgs = query_remote_cached_tokens(sess, &cache_key, &probe, 15);
                            if !imgs.is_empty() {
                                return Some((filter_owned(imgs), true));
                            }
                        }
                        _ => {}
                    }
                }
            }
            None
        }
        "kubectl" => {
            if pos_args.is_empty() {
                return Some((
                    filter_static(&[
                        "get", "describe", "logs", "exec", "apply", "delete", "create", "edit", "scale",
                        "rollout", "port-forward", "top", "config", "cluster-info", "explain", "cordon",
                        "drain", "uncordon", "label", "annotate",
                    ]),
                    true,
                ));
            }
            if pos_args.len() == 1
                && matches!(pos_args[0], "get" | "describe" | "delete" | "edit" | "top" | "explain")
            {
                return Some((
                    filter_static(&[
                        "pods", "deployments", "services", "nodes", "namespaces", "ingresses",
                        "configmaps", "secrets", "statefulsets", "daemonsets", "jobs", "cronjobs",
                        "pv", "pvc", "events", "all",
                    ]),
                    true,
                ));
            }
            if (pos_args.len() == 1 && matches!(pos_args[0], "logs" | "exec" | "port-forward"))
                || (pos_args.len() == 2
                    && matches!(pos_args[0], "describe" | "delete" | "edit")
                    && matches!(pos_args[1], "pod" | "pods" | "po"))
            {
                if let Some(sess) = sess_opt.filter(|s| s.session_type == "ssh") {
                    let ns_opt = extract_kubectl_namespace(prior_words);
                    let cache_key = match ns_opt {
                        Some(ns) => format!("k8s_pods_{}", ns),
                        None => "k8s_pods_default".to_string(),
                    };
                    let probe = match ns_opt {
                        Some(ns) => format!(
                            "kubectl get pods -n {} -o jsonpath='{{.items[*].metadata.name}}' 2>/dev/null | tr ' ' '\\n'",
                            ns
                        ),
                        None => "kubectl get pods -o jsonpath='{.items[*].metadata.name}' 2>/dev/null | tr ' ' '\\n'".to_string(),
                    };
                    let pods = query_remote_cached_tokens(sess, &cache_key, &probe, 8);
                    if !pods.is_empty() {
                        return Some((filter_owned(pods), true));
                    }
                }
            }
            None
        }
        "helm" => {
            if pos_args.is_empty() {
                return Some((
                    filter_static(&[
                        "list", "install", "upgrade", "uninstall", "rollback", "status", "history",
                        "repo", "search", "show", "template", "get", "dependency", "lint", "version",
                    ]),
                    true,
                ));
            }
            if pos_args.len() == 1 && pos_args[0] == "repo" {
                return Some((filter_static(&["add", "list", "remove", "update", "index"]), true));
            }
            if pos_args.len() == 1
                && matches!(
                    pos_args[0],
                    "status" | "history" | "upgrade" | "uninstall" | "rollback" | "get"
                )
            {
                if let Some(sess) = sess_opt.filter(|s| s.session_type == "ssh") {
                    let ns_opt = extract_kubectl_namespace(prior_words);
                    let cache_key = match ns_opt {
                        Some(ns) => format!("helm_releases_{}", ns),
                        None => "helm_releases_default".to_string(),
                    };
                    let probe = match ns_opt {
                        Some(ns) => format!("helm list -q -n {} 2>/dev/null", ns),
                        None => "helm list -q 2>/dev/null".to_string(),
                    };
                    let rels = query_remote_cached_tokens(sess, &cache_key, &probe, 10);
                    if !rels.is_empty() {
                        return Some((filter_owned(rels), true));
                    }
                }
            }
            None
        }
        "uv" => {
            if pos_args.is_empty() {
                return Some((
                    filter_static(&[
                        "run", "sync", "add", "remove", "venv", "pip", "tool", "python", "lock",
                        "init", "build", "publish", "tree", "cache", "self",
                    ]),
                    true,
                ));
            }
            None
        }
        "tmux" => {
            if pos_args.is_empty() {
                return Some((
                    filter_static(&[
                        "new-session", "attach-session", "list-sessions", "kill-session", "ls", "a",
                        "detach-client", "split-window", "rename-session", "source-file",
                    ]),
                    true,
                ));
            }
            if pos_args.len() == 1
                && matches!(
                    pos_args[0],
                    "attach-session" | "a" | "attach" | "kill-session" | "rename-session"
                )
            {
                if let Some(sess) = sess_opt.filter(|s| s.session_type == "ssh") {
                    let tmux_sessions = query_remote_cached_tokens(
                        sess,
                        "tmux_sessions",
                        "tmux list-sessions -F '#{session_name}' 2>/dev/null",
                        8,
                    );
                    if !tmux_sessions.is_empty() {
                        return Some((filter_owned(tmux_sessions), true));
                    }
                }
            }
            None
        }
        "git" => {
            if pos_args.is_empty() {
                return Some((
                    filter_static(&[
                        "status", "add", "commit", "push", "pull", "fetch", "checkout", "switch", "branch",
                        "merge", "rebase", "log", "diff", "stash", "reset", "restore", "clone", "remote",
                        "tag", "cherry-pick", "show", "blame", "init", "worktree",
                    ]),
                    true,
                ));
            }
            if pos_args.len() == 1 {
                match pos_args[0] {
                    "stash" => {
                        return Some((
                            filter_static(&["list", "push", "pop", "apply", "drop", "show", "clear"]),
                            true,
                        ));
                    }
                    "remote" => {
                        return Some((
                            filter_static(&["add", "remove", "rename", "set-url", "show", "prune", "-v"]),
                            true,
                        ));
                    }
                    "worktree" => {
                        return Some((
                            filter_static(&["add", "list", "remove", "prune", "move"]),
                            true,
                        ));
                    }
                    _ => {}
                }
            }
            None
        }
        "cargo" => {
            if pos_args.is_empty() {
                return Some((
                    filter_static(&[
                        "build", "check", "test", "run", "clippy", "fmt", "clean", "doc", "update", "add", "remove", "bench", "tree",
                    ]),
                    true,
                ));
            }
            None
        }
        "npm" | "pnpm" | "yarn" => {
            if pos_args.is_empty() {
                return Some((
                    filter_static(&[
                        "install", "run", "dev", "build", "test", "start", "init", "add", "remove", "update", "audit", "list",
                    ]),
                    true,
                ));
            }
            None
        }
        "vncserver" => {
            if pos_args.is_empty() {
                return Some((
                    filter_static(&[":1", ":2", ":3", "-list", "-kill", "-geometry", "-localhost", "-depth"]),
                    false,
                ));
            }
            None
        }
        _ => None,
    }
}

pub fn complete_input(
    input_line: &str,
    cursor_pos: usize,
    cwd_opt: Option<String>,
    session_opt: Option<&crate::remote::RemoteSessionConfig>,
) -> TabCompletionResult {
    let cursor_utf8 = utf16_offset_to_utf8_byte_index(input_line, cursor_pos);
    let mut result = complete_input_utf8(input_line, cursor_utf8, cursor_pos, cwd_opt, session_opt);
    result.replace_start = utf8_byte_index_to_utf16_offset(input_line, result.replace_start);
    result.replace_end = utf8_byte_index_to_utf16_offset(input_line, result.replace_end);
    result
}

fn complete_input_utf8(
    input_line: &str,
    cursor: usize,
    #[allow(unused_variables)] cursor_utf16: usize,
    cwd_opt: Option<String>,
    session_opt: Option<&crate::remote::RemoteSessionConfig>,
) -> TabCompletionResult {
    let before_cursor = &input_line[..cursor];

    let remote_cwd_str = cwd_opt.clone().unwrap_or_default();
    let cwd = cwd_opt
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

    // Locate token boundary before cursor position
    let replace_start = before_cursor.rfind(' ').map(|idx| idx + 1).unwrap_or(0);
    let raw_token = &before_cursor[replace_start..];
    let token_lower = raw_token.to_lowercase();
    let words: Vec<&str> = before_cursor.split_whitespace().collect();

    // Extract root command name (skipping sudo) and intermediate tokens preceding `raw_token`
    let tokens_before_raw: Vec<&str> = before_cursor[..replace_start].split_whitespace().collect();
    let cmd_idx = if tokens_before_raw.first().copied() == Some("sudo") && tokens_before_raw.len() > 1 {
        1
    } else {
        0
    };
    let base_cmd_opt: Option<String> = if !words.is_empty() {
        let idx = if words[0] == "sudo" && words.len() > 1 { 1 } else { 0 };
        words.get(idx).map(|w| {
            w.rsplit(|c| c == '/' || c == '\\')
                .next()
                .unwrap_or(w)
                .trim_end_matches(".exe")
                .to_lowercase()
        })
    } else {
        None
    };
    let prior_sub_words: &[&str] = if tokens_before_raw.len() > cmd_idx + 1 {
        &tokens_before_raw[cmd_idx + 1..]
    } else {
        &[]
    };

    // Network switch sessions (Telnet / Serial) are handled purely by live hardware probe
    // in get_tab_completions. All offline command trees have been stripped.
    if let Some(sess) = session_opt {
        if sess.session_type == "telnet" || sess.session_type == "serial" {
            return TabCompletionResult {
                token: raw_token.to_string(),
                replace_start,
                replace_end: before_cursor.len(),
                candidates: Vec::new(),
            };
        }
    }

    // 1. Remote SSH session completion (commands, flags, and paths)
    if let Some(sess) = session_opt {
        if sess.session_type == "ssh" {
            let ends_with_space = before_cursor.ends_with(' ');
            let is_command = !ends_with_space
                && (words.len() <= 1)
                && !raw_token.contains('/')
                && !raw_token.contains('~')
                && !raw_token.starts_with('.');

            let clean_token = raw_token.replace('\'', "").replace('"', "");

            if is_command {
                // 1.1 Remote command completion (cache first, channel query fallback)
                if let Some(ref host) = sess.host {
                    let port = sess.port.unwrap_or(22);
                    let user = sess.user.as_deref().unwrap_or("root");
                    let host_cache_key = format!("{}:{}:{}", host, port, user);
                    let mut all_commands: Option<Vec<String>> = None;

                    if let Ok(guard) = REMOTE_HOST_COMMANDS.lock() {
                        if let Some(ref map) = *guard {
                            if let Some((cmds, instant)) = map.get(&host_cache_key) {
                                if instant.elapsed() < Duration::from_secs(600) {
                                    all_commands = Some(cmds.clone());
                                }
                            }
                        }
                    }

                    // Channel query fallback using compgen -c
                    if all_commands.is_none() {
                        let probe = "compgen -c 2>/dev/null || (echo $PATH | tr ':' '\\n' | xargs -I@ ls -1 @ 2>/dev/null)";
                        if let Ok(stdout) = crate::remote::run_ssh_quick_probe(sess, probe, None) {
                            let mut cmds: Vec<String> = stdout
                                .lines()
                                .map(|l| l.trim().to_string())
                                .filter(|l| !l.is_empty() && !l.contains("__ATERMIO_"))
                                .collect();
                            for builtin in LINUX_COMMON_COMMANDS {
                                cmds.push((*builtin).to_string());
                            }
                            cmds.sort();
                            cmds.dedup();
                            if !cmds.is_empty() {
                                if let Ok(mut guard) = REMOTE_HOST_COMMANDS.lock() {
                                    let map = guard.get_or_insert_with(HashMap::new);
                                    map.insert(host_cache_key, (cmds.clone(), Instant::now()));
                                }
                                all_commands = Some(cmds);
                            }
                        } else {
                            // Instant fallback to built-in Linux commands
                            let mut cmds: Vec<String> = LINUX_COMMON_COMMANDS
                                .iter()
                                .map(|s| (*s).to_string())
                                .collect();
                            cmds.sort();
                            cmds.dedup();
                            all_commands = Some(cmds);
                        }
                    }

                    if let Some(cmds) = all_commands {
                        let mut candidates: Vec<String> = cmds
                            .iter()
                            .filter(|cmd| cmd.to_lowercase().starts_with(&token_lower))
                            .cloned()
                            .collect();

                        candidates.sort();
                        candidates.dedup();

                        return TabCompletionResult {
                            token: raw_token.to_string(),
                            replace_start,
                            replace_end: cursor,
                            candidates,
                        };
                    }
                }

                return TabCompletionResult {
                    token: raw_token.to_string(),
                    replace_start,
                    replace_end: cursor,
                    candidates: Vec::new(),
                };
            } else if clean_token.starts_with('-') {
                // 1.2 Command flag completion (e.g. netstat -, ls -)
                if let Some(ref base_cmd) = base_cmd_opt {
                    let mut all_opts: Vec<String> = get_builtin_command_options(base_cmd)
                        .into_iter()
                        .map(|s| s.to_string())
                        .collect();

                    // Return built-in flags immediately; parse --help via channel for unknown commands
                    if !has_builtin_command_options(base_cmd) {
                        if let Some(ref host) = sess.host {
                            let opt_cache_key = format!("{}:opts:{}", host, base_cmd);
                            let mut cached_opts: Option<Vec<String>> = None;

                            if let Ok(guard) = REMOTE_TAB_CACHE.lock() {
                                if let Some(ref map) = *guard {
                                    if let Some((items, instant)) = map.get(&opt_cache_key) {
                                        if instant.elapsed() < Duration::from_secs(600) {
                                            cached_opts = Some(items.clone());
                                        }
                                    }
                                }
                            }

                            if let Some(cached) = cached_opts {
                                all_opts = cached;
                            } else if base_cmd
                                .chars()
                                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                            {
                                let help_probe = format!(
                                    "LC_ALL=C {} --help 2>&1; LC_ALL=C {} -h 2>&1",
                                    base_cmd, base_cmd
                                );
                                if let Ok(stdout) = crate::remote::run_ssh_quick_probe(sess, &help_probe, None) {
                                    let parsed_opts = extract_options_from_help_text(&stdout);
                                    all_opts.extend(parsed_opts);
                                    all_opts.sort();
                                    all_opts.dedup();
                                    insert_remote_tab_cache(opt_cache_key, all_opts.clone());
                                }
                            }
                        }
                    }

                    let has_long_opts = all_opts.iter().any(|opt| opt.starts_with("--"));
                    let mut candidates: Vec<String> = all_opts
                        .into_iter()
                        .filter(|opt| {
                            if clean_token == "--" || (clean_token == "-" && has_long_opts) {
                                opt.starts_with("--")
                            } else if clean_token == "-" {
                                opt.starts_with('-')
                            } else {
                                opt.to_lowercase().starts_with(&clean_token.to_lowercase())
                            }
                        })
                        .collect();

                    candidates.sort();
                    candidates.dedup();

                    return TabCompletionResult {
                        token: raw_token.to_string(),
                        replace_start,
                        replace_end: cursor,
                        candidates,
                    };
                }
            } else {
                // 1.25 Context-aware CLI subcommand / systemd unit / NIC completion (e.g. `ip ad` -> `ip addr`, `systemctl status ...`)
                if let Some(ref base_cmd) = base_cmd_opt {
                    if !tokens_before_raw.is_empty() {
                        if let Some((sub_cands, authoritative)) =
                            get_cli_subcommand_completions(base_cmd, prior_sub_words, &clean_token, Some(sess))
                        {
                            if !sub_cands.is_empty() || authoritative {
                                return TabCompletionResult {
                                    token: raw_token.to_string(),
                                    replace_start,
                                    replace_end: cursor,
                                    candidates: sub_cands,
                                };
                            }
                        }
                    }
                }

                // 1.3 Remote path completion via channel (supports ~/, ~user/, dotfiles, spaces, and relative/absolute paths)
                if let Some(ref host) = sess.host {
                    if clean_token == "~" {
                        return TabCompletionResult {
                            token: raw_token.to_string(),
                            replace_start,
                            replace_end: cursor,
                            candidates: vec!["~/".to_string()],
                        };
                    }

                    let cache_key = format!("{}:path:{}:{}", host, remote_cwd_str, clean_token);
                    let mut cached_result: Option<Vec<String>> = None;

                    if let Ok(guard) = REMOTE_TAB_CACHE.lock() {
                        if let Some(ref map) = *guard {
                            if let Some((items, instant)) = map.get(&cache_key) {
                                if instant.elapsed() < Duration::from_secs(3) {
                                    cached_result = Some(items.clone());
                                }
                            }
                        }
                    }

                    if let Some(cached) = cached_result {
                        return TabCompletionResult {
                            token: raw_token.to_string(),
                            replace_start,
                            replace_end: cursor,
                            candidates: cached,
                        };
                    }

                    // Split into (display_dir_prefix, file_prefix) and check per-directory raw-entry cache first
                    // so narrowing prefixes (`/var/log/a` -> `/var/log/au`) hit memory in 0ms.
                    let (display_dir_prefix, file_prefix) = if let Some(slash_idx) = clean_token.rfind('/') {
                        (&clean_token[..=slash_idx], &clean_token[slash_idx + 1..])
                    } else {
                        ("", clean_token.as_str())
                    };

                    let port = sess.port.unwrap_or(22);
                    let user_key = sess.user.as_deref().unwrap_or("root");
                    let dir_cache_key = format!(
                        "{}:{}:{}:dir:{}:{}",
                        host, port, user_key, remote_cwd_str, display_dir_prefix
                    );

                    let mut raw_entries_opt: Option<Vec<String>> = None;
                    if let Ok(guard) = REMOTE_TAB_CACHE.lock() {
                        if let Some(ref map) = *guard {
                            if let Some((items, instant)) = map.get(&dir_cache_key) {
                                if instant.elapsed() < Duration::from_secs(5) {
                                    raw_entries_opt = Some(items.clone());
                                }
                            }
                        }
                    }

                    // Fast path: persistent pooled binary SFTP v3 channel (~15ms single-RTT, works on bash/zsh/fish/nushell/internal-sftp)
                    if raw_entries_opt.is_none()
                        && !crate::sftp_client::is_subsystem_marked_unavailable(&sess.id)
                        && (!display_dir_prefix.starts_with('~') || display_dir_prefix.starts_with("~/"))
                    {
                        let sftp_entries = crate::sftp_client::with_pooled_channel(sess, |wire| {
                            let Some(target_dir) = resolve_remote_completion_dir(
                                &wire.home_dir,
                                &remote_cwd_str,
                                display_dir_prefix,
                            ) else {
                                return Err(crate::sftp_client::SftpError::Transport(
                                    "Requires shell tilde expansion".into(),
                                ));
                            };
                            let listing = wire.list_dir(&target_dir)?;
                            let entries: Vec<String> = listing
                                .items
                                .into_iter()
                                .map(|item| {
                                    if item.is_dir {
                                        format!("{}/", item.name)
                                    } else {
                                        item.name
                                    }
                                })
                                .collect();
                            Ok(entries)
                        });
                        match sftp_entries {
                            Ok(entries) => {
                                raw_entries_opt = Some(entries);
                            }
                            Err(e) if e.should_fallback_to_shell() => {
                                crate::sftp_client::mark_subsystem_unavailable(&sess.id);
                            }
                            Err(_) => {}
                        }
                    }

                    // Fallback: POSIX shell `ls -1 -a -p` (handles `~otheruser/` and SFTP-disabled BusyBox/Dropbear hosts)
                    if raw_entries_opt.is_none() {
                        let resolved_shell_dir = if display_dir_prefix.is_empty() {
                            ".".to_string()
                        } else if display_dir_prefix == "~/" {
                            "\"$HOME\"/".to_string()
                        } else if let Some(sub_path) = display_dir_prefix.strip_prefix("~/") {
                            format!("\"$HOME\"/'{}'", sub_path.replace('\'', "'\\''"))
                        } else if let Some(after_tilde) = display_dir_prefix.strip_prefix('~') {
                            if let Some(first_slash) = after_tilde.find('/') {
                                let uname = &after_tilde[..first_slash];
                                let rest_sub = &after_tilde[first_slash + 1..];
                                if !uname.is_empty()
                                    && uname
                                        .chars()
                                        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
                                {
                                    if rest_sub.is_empty() {
                                        format!("~{}/", uname)
                                    } else {
                                        format!("~{}/'{}'", uname, rest_sub.replace('\'', "'\\''"))
                                    }
                                } else {
                                    format!("'{}'", display_dir_prefix.replace('\'', "'\\''"))
                                }
                            } else {
                                format!("'{}'", display_dir_prefix.replace('\'', "'\\''"))
                            }
                        } else {
                            format!("'{}'", display_dir_prefix.replace('\'', "'\\''"))
                        };

                        // Pipe through `cat` and invoke `command ls` to bypass user aliases, ANSI colors,
                        // and GNU `ls` TTY shell-quoting / `?` masking on UTF-8 CJK filenames.
                        let probe_cmd = format!("command ls -1 -a -p {} 2>/dev/null | cat", resolved_shell_dir);
                        if let Ok(stdout) =
                            crate::remote::run_ssh_quick_probe(sess, &probe_cmd, Some(&remote_cwd_str))
                        {
                            let parsed: Vec<String> = stdout
                                .lines()
                                .map(|l| l.trim().to_string())
                                .filter(|l| {
                                    !l.is_empty()
                                        && l != "."
                                        && l != "./"
                                        && l != ".."
                                        && l != "../"
                                        && !l.contains("__ATERMIO_")
                                })
                                .collect();
                            raw_entries_opt = Some(parsed);
                        }
                    }

                    if let Some(raw_entries) = raw_entries_opt {
                        if !raw_entries.is_empty() {
                            insert_remote_tab_cache(dir_cache_key, raw_entries.clone());
                        }

                        let mut matched: Vec<String> = if file_prefix.is_empty() {
                            // Standard POSIX Bash behavior: hide `.dotfiles` on empty prefix unless directory has only dotfiles
                            let non_hidden: Vec<String> = raw_entries
                                .iter()
                                .filter(|e| !e.starts_with('.'))
                                .cloned()
                                .collect();
                            if !non_hidden.is_empty() {
                                non_hidden
                            } else {
                                raw_entries
                            }
                        } else {
                            let exact: Vec<String> = raw_entries
                                .iter()
                                .filter(|e| e.starts_with(file_prefix))
                                .cloned()
                                .collect();
                            if !exact.is_empty() {
                                exact
                            } else {
                                let fp_lower = file_prefix.to_lowercase();
                                raw_entries
                                    .into_iter()
                                    .filter(|e| e.to_lowercase().starts_with(&fp_lower))
                                    .collect()
                            }
                        };

                        let mut candidates: Vec<String> = matched
                            .drain(..)
                            .map(|entry| format!("{}{}", display_dir_prefix, entry))
                            .collect();

                        candidates.sort();
                        candidates.dedup();
                        if candidates.len() > 80 {
                            candidates.truncate(80);
                        }

                        if !candidates.is_empty() {
                            insert_remote_tab_cache(cache_key, candidates.clone());

                            return TabCompletionResult {
                                token: raw_token.to_string(),
                                replace_start,
                                replace_end: cursor,
                                candidates,
                            };
                        }

                        // 1.4 Universal fallback for unlisted CLI tools: if completing the 1st argument with an ASCII non-path prefix
                        // and no file matched in $PWD, dynamically parse subcommands from `<base_cmd> --help` (cached 600s)!
                        if prior_sub_words.is_empty()
                            && !clean_token.is_empty()
                            && clean_token.is_ascii()
                            && !clean_token.contains('/')
                            && !clean_token.starts_with('.')
                        {
                            if let Some(ref base_cmd) = base_cmd_opt {
                                if base_cmd
                                    .chars()
                                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                                {
                                    let sub_cache_key = format!("{}:helpsubs:{}", host, base_cmd);
                                    let mut help_subs: Option<Vec<String>> = None;
                                    if let Ok(guard) = REMOTE_TAB_CACHE.lock() {
                                        if let Some(ref map) = *guard {
                                            if let Some((items, instant)) = map.get(&sub_cache_key) {
                                                if instant.elapsed() < Duration::from_secs(600) {
                                                    help_subs = Some(items.clone());
                                                }
                                            }
                                        }
                                    }
                                    if help_subs.is_none() {
                                        let help_probe = format!(
                                            "LC_ALL=C {} --help 2>&1; LC_ALL=C {} -h 2>&1",
                                            base_cmd, base_cmd
                                        );
                                        if let Ok(help_out) = crate::remote::run_ssh_quick_probe(sess, &help_probe, None) {
                                            let parsed = extract_subcommands_from_help_text(&help_out);
                                            insert_remote_tab_cache(sub_cache_key, parsed.clone());
                                            help_subs = Some(parsed);
                                        }
                                    }
                                    if let Some(subs) = help_subs {
                                        let tok_low = clean_token.to_ascii_lowercase();
                                        let filtered: Vec<String> = subs
                                            .into_iter()
                                            .filter(|s| s.to_ascii_lowercase().starts_with(&tok_low))
                                            .collect();
                                        if !filtered.is_empty() {
                                            return TabCompletionResult {
                                                token: raw_token.to_string(),
                                                replace_start,
                                                replace_end: cursor,
                                                candidates: filtered,
                                            };
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Hostname completion for local ssh/scp from known_hosts and config
    if words.first().map(|w| *w == "ssh" || *w == "scp" || *w == "sftp").unwrap_or(false) && !raw_token.starts_with('-') {
        let ssh_hosts = get_ssh_hosts();
        let mut candidates = Vec::new();

        if raw_token.contains('@') {
            let mut parts = raw_token.splitn(2, '@');
            let user_part = parts.next().unwrap_or("root");
            let host_part = parts.next().unwrap_or("").to_lowercase();

            for host in &ssh_hosts {
                if host.to_lowercase().starts_with(&host_part) {
                    candidates.push(format!("{}@{}", user_part, host));
                }
            }
        } else {
            for host in &ssh_hosts {
                if host.to_lowercase().starts_with(&token_lower) {
                    candidates.push(host.clone());
                }
            }
            if candidates.is_empty() && !ssh_hosts.is_empty() {
                for host in &ssh_hosts {
                    if host.to_lowercase().starts_with(&token_lower) {
                        candidates.push(format!("root@{}", host));
                    }
                }
            }
        }

        if !candidates.is_empty() {
            candidates.sort();
            candidates.dedup();
            return TabCompletionResult {
                token: raw_token.to_string(),
                replace_start,
                replace_end: cursor,
                candidates,
            };
        }
    }

    // 2.5 Local command flag options
    if raw_token.starts_with('-') && words.len() >= 2 {
        if let Some(ref base_cmd) = base_cmd_opt {
            if !base_cmd.contains('-') {
                let builtin_opts = get_builtin_command_options(base_cmd);
                let has_long_opts = builtin_opts.iter().any(|opt| opt.starts_with("--"));
                let mut candidates: Vec<String> = builtin_opts
                    .into_iter()
                    .filter(|opt| {
                        if raw_token == "--" || (raw_token == "-" && has_long_opts) {
                            opt.starts_with("--")
                        } else if raw_token == "-" {
                            opt.starts_with('-')
                        } else {
                            opt.to_lowercase().starts_with(&token_lower)
                        }
                    })
                    .map(|s| s.to_string())
                    .collect();

                candidates.sort();
                candidates.dedup();

                if !candidates.is_empty() {
                    return TabCompletionResult {
                        token: raw_token.to_string(),
                        replace_start,
                        replace_end: cursor,
                        candidates,
                    };
                }
            }
        }
    }

    // 2.6 Local CLI subcommand completion (`git`, `docker`, `kubectl`, `cargo`, `npm`, `ip`, etc.)
    if !raw_token.starts_with('-') && !tokens_before_raw.is_empty() {
        if let Some(ref base_cmd) = base_cmd_opt {
            let clean_local_tok = raw_token.trim_matches('\'').trim_matches('"');
            if let Some((sub_cands, _)) =
                get_cli_subcommand_completions(base_cmd, prior_sub_words, clean_local_tok, None)
            {
                if !sub_cands.is_empty() {
                    return TabCompletionResult {
                        token: raw_token.to_string(),
                        replace_start,
                        replace_end: cursor,
                        candidates: sub_cands,
                    };
                }
            }
        }
    }

    // 3. Local Windows environment: in-memory + PATH scan
    #[cfg(target_os = "windows")]
    {
        let ends_with_space = before_cursor.ends_with(' ');
        let is_local_cmd = !ends_with_space
            && (words.len() <= 1)
            && !raw_token.contains('/')
            && !raw_token.contains('\\')
            && !raw_token.starts_with('.');

        if is_local_cmd {
            let mut candidates: Vec<String> = get_local_windows_commands()
                .into_iter()
                .filter(|c| c.to_lowercase().starts_with(&token_lower))
                .collect();
            let path_matches = get_path_completions(&cwd, raw_token);
            candidates.extend(path_matches);
            candidates.sort();
            candidates.dedup();
            return TabCompletionResult {
                token: raw_token.to_string(),
                replace_start,
                replace_end: cursor,
                candidates,
            };
        } else if !raw_token.starts_with('-') {
            let path_matches = get_path_completions(&cwd, raw_token);
            return TabCompletionResult {
                token: raw_token.to_string(),
                replace_start,
                replace_end: cursor,
                candidates: path_matches,
            };
        } else if let Some(res) = get_powershell_native_completions(input_line, cursor_utf16, &cwd) {
            if !res.candidates.is_empty() {
                return res;
            }
        }
    }

    // 4. Local Linux/Unix environment: compgen engine
    #[cfg(not(target_os = "windows"))]
    {
        if let Some(candidates) = get_unix_native_completions(raw_token, &cwd) {
            return TabCompletionResult {
                token: raw_token.to_string(),
                replace_start,
                replace_end: cursor,
                candidates,
            };
        }
    }

    // 5. Fallback: file system path completion
    let path_matches = get_path_completions(&cwd, raw_token);
    TabCompletionResult {
        token: raw_token.to_string(),
        replace_start,
        replace_end: cursor,
        candidates: path_matches,
    }
}

/// Resolves the target remote directory path for SFTP v3 Tab completion.
/// Returns `None` for `~otheruser/` paths that require remote shell `/etc/passwd` lookup.
fn resolve_remote_completion_dir(
    home_dir: &str,
    remote_cwd: &str,
    display_dir_prefix: &str,
) -> Option<String> {
    let home = if home_dir.is_empty() {
        "/"
    } else {
        let trimmed = home_dir.trim_end_matches('/');
        if trimmed.is_empty() { "/" } else { trimmed }
    };
    let cwd_resolved = if remote_cwd.is_empty() || remote_cwd == "~" {
        home.to_string()
    } else if let Some(rest) = remote_cwd.strip_prefix("~/") {
        crate::sftp_client::join_sftp_path(home, rest)
    } else if remote_cwd.starts_with('/') {
        remote_cwd.to_string()
    } else {
        crate::sftp_client::join_sftp_path(home, remote_cwd)
    };

    if display_dir_prefix.is_empty() {
        return Some(cwd_resolved);
    }
    if display_dir_prefix == "~/" {
        return Some(home.to_string());
    }
    if let Some(sub) = display_dir_prefix.strip_prefix("~/") {
        return Some(crate::sftp_client::join_sftp_path(
            home,
            sub.trim_end_matches('/'),
        ));
    }
    if display_dir_prefix.starts_with('~') {
        return None;
    }
    if display_dir_prefix.starts_with('/') {
        let trimmed = display_dir_prefix.trim_end_matches('/');
        return Some(if trimmed.is_empty() {
            "/".to_string()
        } else {
            trimmed.to_string()
        });
    }
    Some(crate::sftp_client::join_sftp_path(
        &cwd_resolved,
        display_dir_prefix.trim_end_matches('/'),
    ))
}

#[cfg(test)]
mod tests {
    use super::resolve_remote_completion_dir;

    #[test]
    fn test_resolve_remote_completion_dir_handles_tilde_relative_and_absolute() {
        assert_eq!(
            resolve_remote_completion_dir("/root", "/var/log", ""),
            Some("/var/log".to_string())
        );
        assert_eq!(
            resolve_remote_completion_dir("/root", "~", ""),
            Some("/root".to_string())
        );
        assert_eq!(
            resolve_remote_completion_dir("/root", "/etc", "nginx/"),
            Some("/etc/nginx".to_string())
        );
        assert_eq!(
            resolve_remote_completion_dir("/root", "/etc", "/usr/local/"),
            Some("/usr/local".to_string())
        );
        assert_eq!(
            resolve_remote_completion_dir("/root", "/etc", "/"),
            Some("/".to_string())
        );
        assert_eq!(
            resolve_remote_completion_dir("/home/ops", "/tmp", "~/scripts/"),
            Some("/home/ops/scripts".to_string())
        );
        // `~otheruser/` must return None so caller falls back cleanly to POSIX shell
        assert_eq!(
            resolve_remote_completion_dir("/root", "/tmp", "~oracle/"),
            None
        );
    }

    #[test]
    fn test_parse_live_switch_help_candidates() {
        use crate::device::manager::parse_switch_help_candidates;

        // 1. Ruijie unprivileged view ('>'): 'show run?' produces '% Unrecognized command.' -> 0 candidates!
        let ruijie_user_help = "% Unrecognized command.";
        let cands = parse_switch_help_candidates(ruijie_user_help, "run");
        assert!(cands.is_empty(), "Unrecognized command in user mode must yield 0 candidates");

        // 2. Ruijie privileged view ('#'): 'show run?' produces 'running-config' -> 1 candidate!
        let ruijie_priv_help = "running-config";
        let cands_priv = parse_switch_help_candidates(ruijie_priv_help, "run");
        assert_eq!(cands_priv, vec!["running-config".to_string()]);

        // 3. Ruijie 'show r?' produces 'reboot-reason  reload'
        let ruijie_show_r = "reboot-reason  reload";
        let cands_r = parse_switch_help_candidates(ruijie_show_r, "r");
        assert_eq!(cands_r, vec!["reboot-reason".to_string(), "reload".to_string()]);

        // 4. H3C 'di?' produces multi-line help with descriptions
        let h3c_di = "  diagnostic-logfile  Diagnostic log file configuration\r\n  dir                 Display files and directories on the storage media\r\n  display             Display current system information";
        let cands_h3c = parse_switch_help_candidates(h3c_di, "di");
        assert_eq!(cands_h3c, vec!["diagnostic-logfile".to_string(), "dir".to_string(), "display".to_string()]);
    }

    #[test]
    fn test_modern_cli_subcommands_and_kubectl_namespace_extraction() {
        use super::{extract_kubectl_namespace, get_cli_subcommand_completions};

        assert_eq!(extract_kubectl_namespace(&["logs", "-n", "prod-api"]), Some("prod-api"));
        assert_eq!(extract_kubectl_namespace(&["get", "--namespace=kube-system"]), Some("kube-system"));
        // Reject hostile injection payloads in namespace extraction
        assert_eq!(extract_kubectl_namespace(&["logs", "-n", "prod;rm -rf /"]), None);

        let (nerd_subs, auth) =
            get_cli_subcommand_completions("nerdctl", &["network"], "in", None).unwrap();
        assert!(auth);
        assert_eq!(nerd_subs, vec!["inspect".to_string()]);

        let (helm_subs, auth_h) =
            get_cli_subcommand_completions("helm", &["repo"], "up", None).unwrap();
        assert!(auth_h);
        assert_eq!(helm_subs, vec!["update".to_string()]);

        let (uv_subs, _) = get_cli_subcommand_completions("uv", &[], "sy", None).unwrap();
        assert_eq!(uv_subs, vec!["sync".to_string()]);

        let (tmux_subs, _) = get_cli_subcommand_completions("tmux", &[], "at", None).unwrap();
        assert_eq!(tmux_subs, vec!["attach-session".to_string()]);

        let (img_subs, _) = get_cli_subcommand_completions("docker", &["image"], "in", None).unwrap();
        assert_eq!(img_subs, vec!["inspect".to_string()]);

        let (git_stash, _) = get_cli_subcommand_completions("git", &["stash"], "p", None).unwrap();
        assert_eq!(git_stash, vec!["pop".to_string(), "push".to_string()]);

        let (git_wt, _) = get_cli_subcommand_completions("git", &["worktree"], "pr", None).unwrap();
        assert_eq!(git_wt, vec!["prune".to_string()]);
    }

    #[test]
    fn test_utf16_utf8_cursor_conversion_and_cjk_tab_completion() {
        use super::{
            complete_input, get_common_prefix, utf16_offset_to_utf8_byte_index,
            utf8_byte_index_to_utf16_offset,
        };

        // "sz 思" is 4 UTF-16 code units, 6 UTF-8 bytes ('思' spans bytes 3..6)
        assert_eq!(utf16_offset_to_utf8_byte_index("sz 思", 3), 3);
        assert_eq!(utf16_offset_to_utf8_byte_index("sz 思", 4), 6);
        assert_eq!(utf16_offset_to_utf8_byte_index("sz 思", 99), 6);
        assert_eq!(utf8_byte_index_to_utf16_offset("sz 思", 3), 3);
        assert_eq!(utf8_byte_index_to_utf16_offset("sz 思", 6), 4);

        // Surrogate pair emoji: "echo 🔥a" -> "echo " (5) + '🔥' (2 UTF-16 / 4 UTF-8) + 'a' (1)
        assert_eq!(utf16_offset_to_utf8_byte_index("echo 🔥a", 7), 9);
        assert_eq!(utf8_byte_index_to_utf16_offset("echo 🔥a", 9), 7);

        // Common prefix with CJK filenames sharing leading UTF-8 bytes must stay char-safe
        assert_eq!(
            get_common_prefix(&[
                "思科服务器维修报告.pdf".to_string(),
                "思科交换机日志.txt".to_string(),
            ]),
            "思科"
        );
        assert_eq!(
            get_common_prefix(&["思科.pdf".to_string(), "思念.pdf".to_string()]),
            "思"
        );

        // Real filesystem CJK filename completion with JS UTF-16 cursor positions
        let tmp_dir = std::env::temp_dir().join(format!(
            "atermio_cjk_tab_test_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        std::fs::write(tmp_dir.join("思科服务器维修报告.pdf"), b"pdf").unwrap();
        std::fs::write(tmp_dir.join("思科交换机日志.txt"), b"log").unwrap();
        std::fs::write(tmp_dir.join("test.txt"), b"txt").unwrap();
        let cwd = Some(tmp_dir.to_string_lossy().to_string());

        // 1. Single CJK char prefix at end of line: "sz 思" (JS cursorPos = 4)
        let res1 = complete_input("sz 思", 4, cwd.clone(), None);
        assert_eq!(res1.token, "思");
        assert_eq!(res1.replace_start, 3);
        assert_eq!(res1.replace_end, 4);
        assert_eq!(
            res1.candidates,
            vec![
                "思科交换机日志.txt".to_string(),
                "思科服务器维修报告.pdf".to_string(),
            ]
        );

        // 2. Unique CJK match: "sz 思科服" (JS cursorPos = 6)
        let res2 = complete_input("sz 思科服", 6, cwd.clone(), None);
        assert_eq!(res2.token, "思科服");
        assert_eq!(res2.replace_start, 3);
        assert_eq!(res2.replace_end, 6);
        assert_eq!(res2.candidates, vec!["思科服务器维修报告.pdf".to_string()]);

        // 3. Prior CJK argument before current token: "cp 报告.pdf 思" (JS cursorPos = 11)
        // UTF-8 byte offsets would be 14..17, which must be returned as JS UTF-16 10..11
        let res3 = complete_input("cp 报告.pdf 思", 11, cwd.clone(), None);
        assert_eq!(res3.token, "思");
        assert_eq!(res3.replace_start, 10);
        assert_eq!(res3.replace_end, 11);
        assert_eq!(res3.candidates.len(), 2);

        // 4. Cursor in middle of line after CJK token: "sz 思 test.txt" (JS cursorPos = 4)
        let res4 = complete_input("sz 思 test.txt", 4, cwd, None);
        assert_eq!(res4.token, "思");
        assert_eq!(res4.replace_start, 3);
        assert_eq!(res4.replace_end, 4);
        assert_eq!(res4.candidates.len(), 2);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
