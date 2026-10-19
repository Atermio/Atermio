use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TabCompletionResult {
    pub token: String,
    pub replace_start: usize,
    pub replace_end: usize,
    pub candidates: Vec<String>,
}

/// 标准库轻量 Base64 编码，用于在进程间安全传递包含引号和特殊字符的输入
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

/// 获取用户主目录 (~/ or C:\Users\Username)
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

/// 从 ~/.ssh/known_hosts 和 ~/.ssh/config 中解析提取真实已记录的 SSH 主机与 IP
pub fn get_ssh_hosts() -> Vec<String> {
    let mut hosts = Vec::new();

    if let Some(home) = get_user_home_dir() {
        let ssh_dir = home.join(".ssh");

        // 1. 解析 known_hosts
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
                        // 去除形如 [192.168.1.100]:22 的括号和端口
                        if clean_h.starts_with('[') {
                            if let Some(end_idx) = clean_h.find(']') {
                                clean_h = &clean_h[1..end_idx];
                            }
                        }
                        if !clean_h.is_empty()
                            && !clean_h.starts_with('|') // 忽略哈希条目
                            && !hosts.contains(&clean_h.to_string())
                        {
                            hosts.push(clean_h.to_string());
                        }
                    }
                }
            }
        }

        // 2. 解析 ~/.ssh/config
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

/// 路径补全：基于当前工作目录解析文件与文件夹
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

/// Windows 环境：直接调用底层真实 PowerShell 的 CommandCompletion 原生补全引擎
/// 绝非静态规则，而是由系统 PowerShell 动态计算真实的 Cmdlet、参数、本地文件与环境变量！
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

/// Linux/Unix 环境：调用底层 bash compgen 原生补全引擎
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

/// 计算公共前缀 (Linux/Bash 风格补全关键依赖)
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

/// 统一原生 Tab 补全调度器
pub fn complete_input(input_line: &str, cursor_pos: usize, cwd_opt: Option<String>) -> TabCompletionResult {
    let cursor = cursor_pos.min(input_line.len());
    let before_cursor = &input_line[..cursor];

    let cwd = cwd_opt
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

    // 找到光标前的当前 Token 起始位置（以空格为界）
    let replace_start = before_cursor.rfind(' ').map(|idx| idx + 1).unwrap_or(0);
    let raw_token = &before_cursor[replace_start..];
    let token_lower = raw_token.to_lowercase();
    let words: Vec<&str> = before_cursor.split_whitespace().collect();

    // 1. 针对 SSH / SCP 运维环境的真实配置感知 (来自真实的 known_hosts 和 config 文件)
    if words.first().map(|w| *w == "ssh" || *w == "scp" || *w == "sftp").unwrap_or(false) {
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

    // 2. Windows 环境：优先调用底层真实 PowerShell 的原生 CommandCompletion 引擎
    #[cfg(target_os = "windows")]
    {
        if let Some(res) = get_powershell_native_completions(input_line, cursor, &cwd) {
            if !res.candidates.is_empty() {
                return res;
            }
        }
    }

    // 3. Linux/Unix 环境：调用 compgen 原生补全引擎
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

    // 4. 回退保障：真实文件系统路径补全
    let path_matches = get_path_completions(&cwd, raw_token);
    TabCompletionResult {
        token: raw_token.to_string(),
        replace_start,
        replace_end: cursor,
        candidates: path_matches,
    }
}
