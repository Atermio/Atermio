use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TabCompletionResult {
    pub token: String,
    pub replace_start: usize,
    pub replace_end: usize,
    pub candidates: Vec<String>,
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

/// 从 ~/.ssh/known_hosts 和 ~/.ssh/config 中解析提取已知 SSH 主机与 IP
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
                // 每行第一列为主机名列表 (可能以逗号分隔，或用中括号指定端口 [host]:port)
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
                            && !clean_h.starts_with('|') // 忽略加盐哈希条目 |1|...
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

/// 常见终端命令及子命令词典 (支持 Linux, PowerShell, Git, Docker, Systemctl 等)
const COMMON_ROOT_COMMANDS: &[&str] = &[
    "ssh", "scp", "sftp", "curl", "wget", "git", "docker", "pnpm", "npm", "yarn", "cargo",
    "systemctl", "journalctl", "service", "netstat", "ss", "ping", "traceroute", "nslookup",
    "ipconfig", "ifconfig", "cat", "tail", "head", "grep", "find", "ls", "dir", "cd", "mkdir",
    "rm", "cp", "mv", "chmod", "chown", "ps", "top", "htop", "df", "du", "kill", "taskkill",
    "Get-Process", "Get-Service", "Get-ChildItem", "Get-Content", "Get-CimInstance",
    "Set-Location", "Restart-Service", "Stop-Service", "Start-Service", "Test-Path", "Remove-Item"
];

const GIT_SUBCOMMANDS: &[&str] = &[
    "status", "commit", "push", "pull", "checkout", "branch", "diff", "log", "merge", "fetch",
    "rebase", "stash", "clone", "add", "reset", "remote", "tag", "show"
];

const DOCKER_SUBCOMMANDS: &[&str] = &[
    "ps", "run", "build", "stop", "start", "restart", "exec", "logs", "images", "compose",
    "rm", "rmi", "pull", "push", "network", "volume", "inspect"
];

const SYSTEMCTL_SUBCOMMANDS: &[&str] = &[
    "status", "start", "stop", "restart", "enable", "disable", "reload", "is-active", "is-enabled"
];

const PNPM_SUBCOMMANDS: &[&str] = &[
    "install", "build", "dev", "run", "test", "add", "remove", "start", "lint", "tauri"
];

/// 路径补全：基于当前工作目录解析文件与文件夹
fn get_path_completions(cwd: &Path, raw_token: &str) -> Vec<String> {
    let mut results = Vec::new();
    let token_clean = raw_token.trim_matches('\'').trim_matches('"');

    // 解析出目标目录与文件名搜索前缀
    let (search_dir, prefix, is_relative_or_abs) = if token_clean.contains('/') || token_clean.contains('\\') {
        let path = PathBuf::from(token_clean);
        if token_clean.ends_with('/') || token_clean.ends_with('\\') {
            // 列出整个目录内部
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

                    // 重新组合前缀路径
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

/// 计算公共前缀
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

/// 主 Tab 补全调度器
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
    let mut candidates = Vec::new();

    // 1. 针对 SSH / SCP 环境的专门补全 (支持已知主机、IP、用户名@主机)
    if words.first().map(|w| *w == "ssh" || *w == "scp" || *w == "sftp").unwrap_or(false) {
        let ssh_hosts = get_ssh_hosts();

        if raw_token.contains('@') {
            // 如: root@192.168 -> 保持用户名前缀，补全主机部分
            let mut parts = raw_token.splitn(2, '@');
            let user_part = parts.next().unwrap_or("root");
            let host_part = parts.next().unwrap_or("").to_lowercase();

            for host in &ssh_hosts {
                if host.to_lowercase().starts_with(&host_part) {
                    candidates.push(format!("{}@{}", user_part, host));
                }
            }
        } else {
            // 直接匹配已知的主机名或 IP
            for host in &ssh_hosts {
                if host.to_lowercase().starts_with(&token_lower) {
                    candidates.push(host.clone());
                }
            }
            // 补充常见默认前缀，如 root@<host>
            if candidates.is_empty() && !ssh_hosts.is_empty() {
                for host in &ssh_hosts {
                    if host.to_lowercase().starts_with(&token_lower) {
                        candidates.push(format!("root@{}", host));
                    }
                }
            }
        }
    }

    // 2. 子命令匹配 (git, docker, systemctl, pnpm 等)
    if candidates.is_empty() && words.len() >= 1 {
        let first_cmd = words[0].to_lowercase();
        let is_second_word = words.len() == 2 && !before_cursor.ends_with(' ')
            || words.len() == 1 && before_cursor.ends_with(' ');

        if is_second_word {
            let sub_list = match first_cmd.as_str() {
                "git" => Some(GIT_SUBCOMMANDS),
                "docker" => Some(DOCKER_SUBCOMMANDS),
                "systemctl" => Some(SYSTEMCTL_SUBCOMMANDS),
                "pnpm" | "npm" => Some(PNPM_SUBCOMMANDS),
                _ => None,
            };

            if let Some(list) = sub_list {
                for sub in list {
                    if sub.starts_with(&token_lower) {
                        candidates.push(sub.to_string());
                    }
                }
            }
        }
    }

    // 3. 文件系统与路径补全 (支持包含斜杠路径，或输入文件名/文件夹)
    if candidates.is_empty() {
        let path_matches = get_path_completions(&cwd, raw_token);
        if !path_matches.is_empty() {
            candidates.extend(path_matches);
        }
    }

    // 4. 首命令自动补全 (如用户输入 gi -> git, sys -> systemctl, Get-Pr -> Get-Process)
    if candidates.is_empty() && words.len() <= 1 && !raw_token.is_empty() {
        for cmd in COMMON_ROOT_COMMANDS {
            if cmd.to_lowercase().starts_with(&token_lower) {
                candidates.push(cmd.to_string());
            }
        }
    }

    candidates.dedup();

    TabCompletionResult {
        token: raw_token.to_string(),
        replace_start,
        replace_end: cursor,
        candidates,
    }
}
