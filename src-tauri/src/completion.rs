use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

static REMOTE_TAB_CACHE: Mutex<Option<HashMap<String, (Vec<String>, Instant)>>> = Mutex::new(None);
static REMOTE_HOST_COMMANDS: Mutex<Option<HashMap<String, (Vec<String>, Instant)>>> = Mutex::new(None);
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
            .filter(|l| !l.is_empty() && !l.contains("__AITERMINAL_"))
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
        "choco", " scoop", "wsl", "powershell", "pwsh", "cmd", "history", "exit",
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
                        let lower = name.to_lowercase();
                        for ext in &[".exe", ".cmd", ".bat", ".ps1", ".msc"] {
                            if lower.ends_with(ext) && name.len() > ext.len() {
                                let stem = &name[..name.len() - ext.len()];
                                cmds.push(stem.to_string());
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

/// Base64 encoding helper for safe argument passing across processes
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

/// Path completion: resolves files and directories in current working directory
fn get_path_completions(cwd: &Path, raw_token: &str) -> Vec<String> {
    let mut results = Vec::new();
    let token_clean = raw_token.trim_matches('\'').trim_matches('"');

    let (search_dir, prefix, is_relative_or_abs) = if token_clean.contains('/') || token_clean.contains('\\') {
        let path = PathBuf::from(token_clean);
        if token_clean.ends_with('/') || token_clean.ends_with('\\') {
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
        (cwd.to_path_buf(), token_clean.to_string(), false)
    };

    if let Ok(entries) = std::fs::read_dir(&search_dir) {
        let prefix_lower = prefix.to_lowercase();
        let use_backslash = token_clean.contains('\\');

        for entry in entries.flatten() {
            if let Ok(file_name) = entry.file_name().into_string() {
                if file_name.to_lowercase().starts_with(&prefix_lower) {
                    let is_dir = entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false);
                    let mut candidate = file_name;
                    if is_dir {
                        candidate.push(if use_backslash { '\\' } else { '/' });
                    }

                    if is_relative_or_abs {
                        if token_clean.ends_with('/') || token_clean.ends_with('\\') {
                            results.push(format!("{}{}", token_clean, candidate));
                        } else {
                            let parent_str = if let Some(last_slash) = token_clean.rfind(|c| c == '/' || c == '\\') {
                                &token_clean[..=last_slash]
                            } else {
                                ""
                            };
                            results.push(format!("{}{}", parent_str, candidate));
                        }
                    } else {
                        results.push(candidate);
                    }
                }
            }
        }
    }

    results.sort();
    results
}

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
/// Dynamically computes native cmdlets, parameters, files, and env variables
#[cfg(target_os = "windows")]
fn get_powershell_native_completions(input: &str, cursor_pos: usize, cwd: &Path) -> Option<TabCompletionResult> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    let b64 = to_base64(input.as_bytes());
    let script = format!(
        "$b=[System.Convert]::FromBase64String('{}');$inp=[System.Text.Encoding]::UTF8.GetString($b);$c=[System.Management.Automation.CommandCompletion]::CompleteInput($inp, {}, [hashtable]@{{}});[PSCustomObject]@{{ ReplacementIndex=$c.ReplacementIndex; ReplacementLength=$c.ReplacementLength; Matches=@($c.CompletionMatches | ForEach-Object {{ $_.CompletionText }}) }} | ConvertTo-Json -Compress",
        b64, cursor_pos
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
    let start = if rep_idx >= 0 { rep_idx as usize } else { 0 };
    let end = (start + rep_len).min(input.len());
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
    "nft", "ufw", "firewall-cmd", "ssh", "scp", "sftp", "rsync", "wget", "curl", "nc", "ncat",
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

/// Unified native Tab completion dispatcher

pub fn get_network_device_completions(before_cursor: &str, prompt: Option<&str>) -> Option<TabCompletionResult> {
    let replace_start = before_cursor.rfind(' ').map(|idx| idx + 1).unwrap_or(0);
    let raw_token = &before_cursor[replace_start..];
    let token_lower = raw_token.to_lowercase();
    let words: Vec<&str> = before_cursor.split_whitespace().collect();

    let is_typing_new_word = before_cursor.ends_with(' ');
    // Index of the token currently being typed: 0-based
    let current_word_idx = if is_typing_new_word { words.len() } else { words.len().saturating_sub(1) };

    let is_user_view = prompt.map(|p| p.trim().starts_with('<')).unwrap_or(false);

    // 1. Top level command completion (word 0)
    if current_word_idx == 0 {
        let top_cmds: &[&str] = if is_user_view {
            // User view (<hostname>): only general monitoring and navigation commands are available
            &[
                "display", "system-view", "quit", "return", "save", "reset",
                "reboot", "ping", "tracert", "terminal", "screen-length", "clock",
                "debugging", "dir", "more", "delete", "copy", "install"
            ]
        } else {
            // System view ([hostname]) or unknown: all commands including interface configuration
            &[
                "display", "system-view", "interface", "undo", "quit", "return", "save", "reset",
                "reboot", "ping", "tracert", "terminal", "screen-length", "clock", "debugging",
                "vlan", "ip", "acl", "ospf", "bgp", "stp", "lldp", "dhcp", "show", "configure", "enable"
            ]
        };
        let candidates: Vec<String> = top_cmds
            .iter()
            .filter(|cmd| cmd.starts_with(&token_lower) && *cmd != &token_lower)
            .map(|s| s.to_string())
            .collect();
        if !candidates.is_empty() {
            return Some(TabCompletionResult {
                token: raw_token.to_string(),
                replace_start,
                replace_end: before_cursor.len(),
                candidates,
            });
        }
    }

    let first_cmd = words.first().map(|s| s.to_lowercase()).unwrap_or_default();

    // 2. Subcommands for display / dis
    if first_cmd == "display" || first_cmd == "dis" {
        if current_word_idx == 1 {
            const DIS_SUBCMDS: &[&str] = &[
                "current-configuration", "this", "version", "interface", "ip", "vlan", "mac-address",
                "arp", "device", "users", "history-command", "cpu-usage", "memory", "clock",
                "logbuffer", "trapbuffer", "stp", "lldp", "link-aggregation", "diagnostic-information",
                "transceiver", "power", "fan", "environment", "temperature", "acl", "bgp", "ospf", "vrrp"
            ];
            let candidates: Vec<String> = DIS_SUBCMDS
                .iter()
                .filter(|cmd| {
                    if token_lower.is_empty() {
                        true
                    } else if token_lower == "cur" || token_lower == "curr" {
                        **cmd == "current-configuration"
                    } else if token_lower == "ver" {
                        **cmd == "version"
                    } else if token_lower == "th" {
                        **cmd == "this"
                    } else if token_lower == "int" {
                        **cmd == "interface"
                    } else {
                        cmd.starts_with(&token_lower)
                    }
                })
                .map(|s| s.to_string())
                .collect();
            if !candidates.is_empty() {
                return Some(TabCompletionResult {
                    token: raw_token.to_string(),
                    replace_start,
                    replace_end: before_cursor.len(),
                    candidates,
                });
            }
        } else if current_word_idx == 2 {
            let second_cmd = words.get(1).map(|s| s.to_lowercase()).unwrap_or_default();
            if second_cmd == "ip" {
                const IP_SUBCMDS: &[&str] = &[
                    "routing-table", "interface", "route-static", "pool", "address", "vpn-instance"
                ];
                let candidates: Vec<String> = IP_SUBCMDS
                    .iter()
                    .filter(|cmd| {
                        if token_lower.is_empty() {
                            true
                        } else if token_lower == "route" || token_lower == "rou" || token_lower == "rt" {
                            **cmd == "routing-table"
                        } else if token_lower == "int" {
                            **cmd == "interface"
                        } else {
                            cmd.starts_with(&token_lower)
                        }
                    })
                    .map(|s| s.to_string())
                    .collect();
                if !candidates.is_empty() {
                    return Some(TabCompletionResult {
                        token: raw_token.to_string(),
                        replace_start,
                        replace_end: before_cursor.len(),
                        candidates,
                    });
                }
            } else if second_cmd == "interface" || second_cmd == "int" {
                const INT_SUBCMDS: &[&str] = &[
                    "brief", "description", "GigabitEthernet", "Ten-GigabitEthernet", "Vlan-interface", "LoopBack", "Bridge-Aggregation"
                ];
                let candidates: Vec<String> = INT_SUBCMDS
                    .iter()
                    .filter(|cmd| {
                        if token_lower.is_empty() {
                            true
                        } else if token_lower == "br" {
                            cmd.to_lowercase() == "brief"
                        } else if token_lower == "de" || token_lower == "desc" {
                            cmd.to_lowercase() == "description"
                        } else {
                            cmd.to_lowercase().starts_with(&token_lower)
                        }
                    })
                    .map(|s| s.to_string())
                    .collect();
                if !candidates.is_empty() {
                    return Some(TabCompletionResult {
                        token: raw_token.to_string(),
                        replace_start,
                        replace_end: before_cursor.len(),
                        candidates,
                    });
                }
            } else if second_cmd == "current-configuration" || second_cmd == "cur" || second_cmd == "curr" || second_cmd == "cu" {
                const CURR_SUBCMDS: &[&str] = &["interface", "configuration", "by-linenum"];
                let candidates: Vec<String> = CURR_SUBCMDS
                    .iter()
                    .filter(|cmd| token_lower.is_empty() || cmd.starts_with(&token_lower))
                    .map(|s| s.to_string())
                    .collect();
                if !candidates.is_empty() {
                    return Some(TabCompletionResult {
                        token: raw_token.to_string(),
                        replace_start,
                        replace_end: before_cursor.len(),
                        candidates,
                    });
                }
            }
        } else if current_word_idx == 3 {
            let second_cmd = words.get(1).map(|s| s.to_lowercase()).unwrap_or_default();
            let third_cmd = words.get(2).map(|s| s.to_lowercase()).unwrap_or_default();
            if second_cmd == "ip" && (third_cmd == "interface" || third_cmd == "int") {
                const IP_INT_SUBCMDS: &[&str] = &[
                    "brief", "description", "GigabitEthernet", "Ten-GigabitEthernet", "Vlan-interface", "LoopBack"
                ];
                let candidates: Vec<String> = IP_INT_SUBCMDS
                    .iter()
                    .filter(|cmd| {
                        if token_lower.is_empty() {
                            true
                        } else if token_lower == "br" {
                            cmd.to_lowercase() == "brief"
                        } else if token_lower == "de" || token_lower == "desc" {
                            cmd.to_lowercase() == "description"
                        } else {
                            cmd.to_lowercase().starts_with(&token_lower)
                        }
                    })
                    .map(|s| s.to_string())
                    .collect();
                if !candidates.is_empty() {
                    return Some(TabCompletionResult {
                        token: raw_token.to_string(),
                        replace_start,
                        replace_end: before_cursor.len(),
                        candidates,
                    });
                }
            } else if second_cmd == "ip" && (third_cmd == "routing-table" || third_cmd == "route" || third_cmd == "rou" || third_cmd == "rt") {
                const IP_RT_SUBCMDS: &[&str] = &["vpn-instance", "protocol", "statistics", "summary"];
                let candidates: Vec<String> = IP_RT_SUBCMDS
                    .iter()
                    .filter(|cmd| token_lower.is_empty() || cmd.starts_with(&token_lower))
                    .map(|s| s.to_string())
                    .collect();
                if !candidates.is_empty() {
                    return Some(TabCompletionResult {
                        token: raw_token.to_string(),
                        replace_start,
                        replace_end: before_cursor.len(),
                        candidates,
                    });
                }
            }
        }
    }

    // 3. Subcommands for interface / int
    if first_cmd == "interface" || first_cmd == "int" {
        const INT_TYPES: &[&str] = &[
            "GigabitEthernet", "Ten-GigabitEthernet", "Vlan-interface", "LoopBack", "Bridge-Aggregation", "NULL0"
        ];
        let candidates: Vec<String> = INT_TYPES
            .iter()
            .filter(|cmd| token_lower.is_empty() || cmd.to_lowercase().starts_with(&token_lower))
            .map(|s| s.to_string())
            .collect();
        if !candidates.is_empty() {
            return Some(TabCompletionResult {
                token: raw_token.to_string(),
                replace_start,
                replace_end: before_cursor.len(),
                candidates,
            });
        }
    }

    // 4. Subcommands for undo
    if first_cmd == "undo" {
        const UNDO_SUBCMDS: &[&str] = &[
            "shutdown", "ip", "vlan", "interface", "debugging", "acl", "ospf", "bgp", "info-center"
        ];
        let candidates: Vec<String> = UNDO_SUBCMDS
            .iter()
            .filter(|cmd| token_lower.is_empty() || cmd.starts_with(&token_lower))
            .map(|s| s.to_string())
            .collect();
        if !candidates.is_empty() {
            return Some(TabCompletionResult {
                token: raw_token.to_string(),
                replace_start,
                replace_end: before_cursor.len(),
                candidates,
            });
        }
    }

    // 5. Subcommands for Cisco show
    if first_cmd == "show" || first_cmd == "sh" {
        if current_word_idx == 1 {
            const SHOW_SUBCMDS: &[&str] = &[
                "running-config", "startup-config", "interfaces", "ip", "version", "vlan",
                "mac", "arp", "users", "history", "clock", "logging", "route"
            ];
            let candidates: Vec<String> = SHOW_SUBCMDS
                .iter()
                .filter(|cmd| {
                    if token_lower.is_empty() {
                        true
                    } else if token_lower == "run" {
                        **cmd == "running-config"
                    } else if token_lower == "start" {
                        **cmd == "startup-config"
                    } else {
                        cmd.starts_with(&token_lower)
                    }
                })
                .map(|s| s.to_string())
                .collect();
            if !candidates.is_empty() {
                return Some(TabCompletionResult {
                    token: raw_token.to_string(),
                    replace_start,
                    replace_end: before_cursor.len(),
                    candidates,
                });
            }
        } else if current_word_idx == 2 {
            let second_cmd = words.get(1).map(|s| s.to_lowercase()).unwrap_or_default();
            if second_cmd == "ip" {
                const SHOW_IP_SUBCMDS: &[&str] = &[
                    "interface", "route", "arp", "bgp", "ospf", "nat", "dhcp", "access-lists"
                ];
                let candidates: Vec<String> = SHOW_IP_SUBCMDS
                    .iter()
                    .filter(|cmd| {
                        if token_lower.is_empty() {
                            true
                        } else if token_lower == "int" {
                            **cmd == "interface"
                        } else {
                            cmd.starts_with(&token_lower)
                        }
                    })
                    .map(|s| s.to_string())
                    .collect();
                if !candidates.is_empty() {
                    return Some(TabCompletionResult {
                        token: raw_token.to_string(),
                        replace_start,
                        replace_end: before_cursor.len(),
                        candidates,
                    });
                }
            }
        } else if current_word_idx == 3 {
            let second_cmd = words.get(1).map(|s| s.to_lowercase()).unwrap_or_default();
            let third_cmd = words.get(2).map(|s| s.to_lowercase()).unwrap_or_default();
            if second_cmd == "ip" && (third_cmd == "interface" || third_cmd == "int") {
                const SHOW_IP_INT_SUBCMDS: &[&str] = &["brief", "description"];
                let candidates: Vec<String> = SHOW_IP_INT_SUBCMDS
                    .iter()
                    .filter(|cmd| {
                        if token_lower.is_empty() {
                            true
                        } else if token_lower == "br" {
                            cmd.to_lowercase() == "brief"
                        } else if token_lower == "desc" || token_lower == "de" {
                            cmd.to_lowercase() == "description"
                        } else {
                            cmd.starts_with(&token_lower)
                        }
                    })
                    .map(|s| s.to_string())
                    .collect();
                if !candidates.is_empty() {
                    return Some(TabCompletionResult {
                        token: raw_token.to_string(),
                        replace_start,
                        replace_end: before_cursor.len(),
                        candidates,
                    });
                }
            }
        }
    }

    None
}

pub fn complete_input(
    input_line: &str,
    cursor_pos: usize,
    cwd_opt: Option<String>,
    session_opt: Option<&crate::remote::RemoteSessionConfig>,
) -> TabCompletionResult {
    let cursor = cursor_pos.min(input_line.len());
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

    // Extract root command name (skipping sudo)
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

    // Network device CLI command completion (Telnet / Serial / Switch commands)
    let is_net_session = session_opt
        .map(|s| s.session_type == "telnet" || s.session_type == "serial")
        .unwrap_or(false);
    let first_cmd_cand = words.first().map(|s| s.to_lowercase()).unwrap_or_default();
    let is_net_cmd = first_cmd_cand == "dis"
        || first_cmd_cand == "display"
        || first_cmd_cand == "sys"
        || first_cmd_cand == "system-view"
        || first_cmd_cand == "undo"
        || first_cmd_cand == "un"
        || first_cmd_cand == "interface"
        || first_cmd_cand == "int"
        || first_cmd_cand == "vlan"
        || first_cmd_cand == "port"
        || first_cmd_cand == "quit"
        || first_cmd_cand == "q"
        || first_cmd_cand == "save"
        || first_cmd_cand == "sa"
        || first_cmd_cand == "return"
        || first_cmd_cand == "reboot"
        || first_cmd_cand == "reset"
        || first_cmd_cand == "show"
        || first_cmd_cand == "sh";

    // 0. Live probe directly against remote network switch CLI (<10ms ultra-low latency)
    // Directly queries the connected hardware for complete, vendor-specific, dynamic keywords/parameters
    if let Some(sess) = session_opt {
        let is_switch_session = sess.session_type == "telnet" || {
            if sess.session_type == "ssh" {
                crate::remote::get_telnet_session_prompt(&sess.id)
                    .map(|p| p.starts_with('<') || p.starts_with('['))
                    .unwrap_or(false)
            } else {
                false
            }
        };

        if is_switch_session {
            let prompt_opt = crate::remote::get_telnet_session_prompt(&sess.id);
            if let Some(live_cands) = crate::remote::probe_telnet_completion(&sess.id, before_cursor) {
                if !live_cands.is_empty() {
                    let matched: Vec<String> = live_cands
                        .into_iter()
                        .filter(|c| token_lower.is_empty() || c.to_lowercase().starts_with(&token_lower))
                        .collect();
                    if !matched.is_empty() {
                        return TabCompletionResult {
                            token: raw_token.to_string(),
                            replace_start,
                            replace_end: before_cursor.len(),
                            candidates: matched,
                        };
                    }
                }
            }
            // Fall back to offline network command tree with view awareness
            if let Some(net_res) = get_network_device_completions(before_cursor, prompt_opt.as_deref()) {
                return net_res;
            }
            return TabCompletionResult {
                token: raw_token.to_string(),
                replace_start,
                replace_end: before_cursor.len(),
                candidates: Vec::new(),
            };
        }
    }

    // 0.5 In-memory command tree fallback for network devices (when offline, disconnected, or pre-login)
    if is_net_session || is_net_cmd {
        if let Some(net_res) = get_network_device_completions(before_cursor, None) {
            return net_res;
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
                                .filter(|l| !l.is_empty() && !l.contains("__AITERMINAL_"))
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
                                    if let Ok(mut guard) = REMOTE_TAB_CACHE.lock() {
                                        let map = guard.get_or_insert_with(HashMap::new);
                                        map.insert(opt_cache_key, (all_opts.clone(), Instant::now()));
                                    }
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
                // 1.3 Remote path completion via channel
                if let Some(ref host) = sess.host {
                    let cache_key = format!("{}:path:{}:{}", host, remote_cwd_str, clean_token);
                    let mut cached_result: Option<Vec<String>> = None;

                    if let Ok(guard) = REMOTE_TAB_CACHE.lock() {
                        if let Some(ref map) = *guard {
                            if let Some((items, instant)) = map.get(&cache_key) {
                                if instant.elapsed() < Duration::from_secs(30) {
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

                    let probe_cmd = if clean_token.is_empty() {
                        "ls -1 -a -p 2>/dev/null | grep -v '^\\./$' | grep -v '^\\.\\./$' | head -n 80".to_string()
                    } else if clean_token.ends_with('/') {
                        format!(
                            "ls -1 -a -p '{0}' 2>/dev/null | grep -v '^\\./$' | grep -v '^\\.\\./$' | sed 's|^|{0}|' | head -n 80",
                            clean_token
                        )
                    } else {
                        format!(
                            "ls -1 -d -p '{0}'* 2>/dev/null || compgen -f -- '{0}' 2>/dev/null | head -n 80",
                            clean_token
                        )
                    };

                    if let Ok(stdout) = crate::remote::run_ssh_quick_probe(sess, &probe_cmd, Some(&remote_cwd_str)) {
                        let mut candidates: Vec<String> = stdout
                            .lines()
                            .map(|l| l.trim().to_string())
                            .filter(|l| !l.is_empty() && l != "." && l != ".." && !l.contains("__AITERMINAL_"))
                            .collect();

                        candidates.sort();
                        candidates.dedup();

                        if !candidates.is_empty() {
                            if let Ok(mut guard) = REMOTE_TAB_CACHE.lock() {
                                let map = guard.get_or_insert_with(HashMap::new);
                                map.insert(cache_key, (candidates.clone(), Instant::now()));
                            }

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
        } else if let Some(res) = get_powershell_native_completions(input_line, cursor, &cwd) {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_network_device_view_sensitive_completions() {
        // In User View (<hostname>), 'in' should ONLY complete to 'install', never 'interface'
        let user_view = Some("<BL3F-JG10-10.0.0.27>");
        let res_user = get_network_device_completions("in", user_view).expect("should produce completion");
        assert!(res_user.candidates.contains(&"install".to_string()));
        assert!(!res_user.candidates.contains(&"interface".to_string()));

        // In System View ([hostname]), 'in' should complete to 'interface'
        let sys_view = Some("[BL3F-JG10-10.0.0.27]");
        let res_sys = get_network_device_completions("in", sys_view).expect("should produce completion");
        assert!(res_sys.candidates.contains(&"interface".to_string()));

        // 'dis cu' should complete to 'current-configuration' in both views
        let res_dis_cu = get_network_device_completions("dis cu", user_view).expect("should produce completion");
        assert_eq!(res_dis_cu.candidates, vec!["current-configuration".to_string()]);
    }
}

