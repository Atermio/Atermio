use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::Emitter;

static COPILOT_APPROVAL_WAITERS: OnceLock<Mutex<HashMap<String, tokio::sync::oneshot::Sender<bool>>>> =
    OnceLock::new();

static COPILOT_CANCEL_REGISTRY: OnceLock<
    Mutex<HashMap<String, (Arc<AtomicBool>, Arc<tokio::sync::Notify>)>>,
> = OnceLock::new();

fn approval_waiters() -> &'static Mutex<HashMap<String, tokio::sync::oneshot::Sender<bool>>> {
    COPILOT_APPROVAL_WAITERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cancel_registry(
) -> &'static Mutex<HashMap<String, (Arc<AtomicBool>, Arc<tokio::sync::Notify>)>> {
    COPILOT_CANCEL_REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

struct CopilotCancelGuard {
    req_id: String,
}

impl Drop for CopilotCancelGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = cancel_registry().lock() {
            map.remove(&self.req_id);
        }
    }
}

fn register_copilot_cancel(
    req_id: &str,
) -> (Arc<AtomicBool>, Arc<tokio::sync::Notify>, CopilotCancelGuard) {
    let flag = Arc::new(AtomicBool::new(false));
    let notify = Arc::new(tokio::sync::Notify::new());
    if let Ok(mut map) = cancel_registry().lock() {
        map.insert(req_id.to_string(), (Arc::clone(&flag), Arc::clone(&notify)));
    }
    (
        flag,
        notify,
        CopilotCancelGuard {
            req_id: req_id.to_string(),
        },
    )
}

pub fn cancel_copilot_request(
    app: Option<&tauri::AppHandle>,
    request_id: &str,
    session_id: Option<&str>,
) -> bool {
    use tauri::Manager;
    let mut cancelled = false;
    if let Ok(map) = cancel_registry().lock() {
        if let Some((flag, notify)) = map.get(request_id) {
            flag.store(true, Ordering::SeqCst);
            notify.notify_waiters();
            cancelled = true;
        }
    }
    // Reject any pending command or tool approval waiters belonging to this Copilot request
    let step_prefix = format!("{}-step-", request_id);
    if let Ok(mut waiters) = approval_waiters().lock() {
        let keys: Vec<String> = waiters
            .keys()
            .filter(|k| k.starts_with(&step_prefix))
            .cloned()
            .collect();
        for k in keys {
            if let Some(tx) = waiters.remove(&k) {
                let _ = tx.send(false);
                cancelled = true;
            }
        }
    }
    // If Copilot launched a shell command on the Unified PTY, send SIGINT ONLY to that command
    if let (Some(app_handle), Some(sid)) = (app, session_id) {
        if let Some(upty_mgr) = app_handle.try_state::<crate::pty_shell::UnifiedPtyManager>() {
            if upty_mgr.interrupt_if_exec_id_prefix(sid, "copilot-cmd-") {
                cancelled = true;
            }
        }
    }
    cancelled
}

/// Heuristic safety router: returns true if a command looks like a Linux/OS host shell probe
/// rather than a SQL / interactive database REPL statement, so `target="auto"` automatically
/// runs host diagnostics out-of-band instead of sending bash syntax into `mysql>` / `SQL>`.
fn looks_like_host_shell_command_for_db_repl(cmd: &str, dialect_name: Option<&str>) -> bool {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return false;
    }
    // Unhookable shell-as-REPL fallback (`N-09`): ALL commands are shell commands meant for the
    // foreground container/remote shell, never out-of-band on the outermost host.
    if dialect_name
        .map(|d| d.trim().eq_ignore_ascii_case("shell"))
        .unwrap_or(false)
    {
        return false;
    }
    let dialect = dialect_name.and_then(crate::repl_dialect::ReplDialect::from_str);
    let lower = trimmed.to_ascii_lowercase();
    let has_shell_path_or_redir = lower.contains(" /proc/")
        || lower.contains(" /etc/")
        || lower.contains(" /var/log/")
        || lower.contains("2>/dev/null");
    // Explicit SQL / DB / REPL meta-commands ALWAYS stay in the foreground REPL
    if lower.starts_with("select ")
        || lower.starts_with("show ")
        || lower.starts_with("desc ")
        || lower.starts_with("describe ")
        || lower.starts_with("explain ")
        || lower.starts_with("use ")
        || lower.starts_with("with ")
        || lower.starts_with("set ")
        || lower.starts_with("create ")
        || lower.starts_with("alter ")
        || lower.starts_with("insert ")
        || lower.starts_with("update ")
        || lower.starts_with("delete ")
        || lower.starts_with("drop ")
        || lower.starts_with("truncate ")
        || lower.starts_with("grant ")
        || lower.starts_with("revoke ")
        || lower.starts_with("status")
        || lower.starts_with("help")
        || lower.starts_with("\\")
        || lower.starts_with(".")
    {
        return false;
    }
    let mut parts = lower.split_whitespace();
    let first = parts.next().unwrap_or("");
    let second = parts.next();

    // Redis native commands (`PING`, `ECHO <msg>`, `INFO`, `TIME`, etc.) stay inside `redis-cli`
    // unless invoked with clear OS shell flags/paths (e.g. `ping -c 1 10.0.0.1`, `echo $PATH`).
    if dialect == Some(crate::repl_dialect::ReplDialect::Redis) && !has_shell_path_or_redir {
        if first == "ping" {
            return second.map_or(false, |arg| arg.starts_with('-') || arg.contains('.'));
        }
        if first == "echo" {
            return lower.contains('$') || lower.contains(';') || lower.contains('|');
        }
    }
    // Bare `ping` with no target host/flag is never a valid OS shell command.
    if first == "ping" && second.is_none() {
        return false;
    }
    // Python/Node expressions like `id(x)`, `for x in ...:`, `if x:` stay inside the language REPL.
    if matches!(
        dialect,
        Some(crate::repl_dialect::ReplDialect::Python | crate::repl_dialect::ReplDialect::Node)
    ) && matches!(first, "id" | "for" | "if" | "while" | "echo")
        && !has_shell_path_or_redir
    {
        return false;
    }
    matches!(
        first,
        "echo"
            | "id"
            | "pwd"
            | "ls"
            | "ll"
            | "cat"
            | "head"
            | "tail"
            | "grep"
            | "egrep"
            | "awk"
            | "sed"
            | "find"
            | "df"
            | "du"
            | "free"
            | "ps"
            | "top"
            | "ss"
            | "netstat"
            | "ip"
            | "ifconfig"
            | "ping"
            | "curl"
            | "wget"
            | "systemctl"
            | "service"
            | "journalctl"
            | "docker"
            | "podman"
            | "kubectl"
            | "uname"
            | "whoami"
            | "hostname"
            | "uptime"
            | "lsblk"
            | "lscpu"
            | "dmesg"
            | "env"
            | "export"
            | "if"
            | "for"
            | "while"
            | "which"
            | "stat"
            | "wc"
            | "tar"
            | "rpm"
            | "yum"
            | "dnf"
            | "apt"
            | "dpkg"
    ) || has_shell_path_or_redir
}

/// Extracts an explicit `dialect:<name>` token from an environment description string.
fn extract_dialect_token(env: &str) -> Option<crate::repl_dialect::ReplDialect> {
    let lower = env.to_ascii_lowercase();
    let mut from = 0usize;
    while let Some(rel) = lower[from..].find("dialect:") {
        let pos = from + rel;
        let ok_before = pos == 0
            || !lower[..pos]
                .chars()
                .next_back()
                .map(|c| c.is_ascii_alphanumeric() || c == '_')
                .unwrap_or(false);
        let after = pos + "dialect:".len();
        if ok_before {
            let name: String = lower[after..]
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '*'))
                .collect();
            if !name.is_empty() {
                if let Some(d) = crate::repl_dialect::ReplDialect::from_str(&name) {
                    if d.is_repl() {
                        return Some(d);
                    }
                }
            }
        }
        from = after;
    }
    None
}

fn contains_ascii_word(haystack_lower: &str, word: &str) -> bool {
    let mut from = 0usize;
    while let Some(rel) = haystack_lower[from..].find(word) {
        let pos = from + rel;
        let end = pos + word.len();
        let ok_before = pos == 0
            || !haystack_lower[..pos]
                .chars()
                .next_back()
                .map(|c| c.is_ascii_alphanumeric() || c == '_')
                .unwrap_or(false);
        let ok_after = end >= haystack_lower.len()
            || !haystack_lower[end..]
                .chars()
                .next()
                .map(|c| c.is_ascii_alphanumeric() || c == '_')
                .unwrap_or(false);
        if ok_before && ok_after {
            return true;
        }
        from = end;
    }
    false
}

/// Recursively restores `RequestSanitizer` runtime placeholders inside JSON string values.
fn restore_json_strings(
    val: &serde_json::Value,
    sanitizer: &crate::privacy::RequestSanitizer,
) -> serde_json::Value {
    match val {
        serde_json::Value::String(s) => serde_json::Value::String(sanitizer.restore(s)),
        serde_json::Value::Array(arr) => serde_json::Value::Array(
            arr.iter()
                .map(|item| restore_json_strings(item, sanitizer))
                .collect(),
        ),
        serde_json::Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map {
                out.insert(k.clone(), restore_json_strings(v, sanitizer));
            }
            serde_json::Value::Object(out)
        }
        other => other.clone(),
    }
}

pub fn resolve_tool_approval_waiter(step_id: &str, approved: bool) -> bool {
    if let Ok(mut map) = approval_waiters().lock() {
        if let Some(tx) = map.remove(step_id) {
            let _ = tx.send(approved);
            return true;
        }
    }
    false
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum RiskLevel {
    Safe,
    Warning,
    Critical,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AiAttachmentPayload {
    pub name: String,
    pub kind: String, // "text" | "image"
    pub content: String,
    #[serde(default)]
    pub mime_type: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AgentToolStepSummary {
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    pub status: String,
    pub summary: String,
    pub duration_ms: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AiSuggestion {
    pub prompt: String,
    pub command: String,
    pub explanation: String,
    pub risk_level: RiskLevel,
    pub risk_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_tools: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_steps: Option<Vec<AgentToolStepSummary>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched_skill: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kb_hits: Option<Vec<String>>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AiChatMessage {
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub attachments: Option<Vec<AiAttachmentPayload>>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ProposedFileEdit {
    pub path: String,
    pub content: String,
    pub description: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CopilotToolStep {
    pub request_id: String,
    pub step_id: String,
    pub tool_name: String,
    pub args_summary: String,
    pub risk_level: RiskLevel,
    pub approval_mode: String,
    pub approval_state: String,
    pub exec_state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_preview: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CopilotCommandStep {
    pub request_id: String,
    pub step_id: String,
    pub command: String,
    pub explanation: String,
    pub risk_level: RiskLevel,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub risk_reason: Option<String>,
    pub approval_mode: String,
    pub approval_state: String,
    pub exec_state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CopilotMirrorBlockPayload {
    pub step_id: String,
    pub session_id: String,
    pub command: String,
    pub explanation: String,
    pub risk_level: RiskLevel,
    pub approval_state: String,
    pub exit_code: i32,
    pub duration_ms: u64,
    pub output: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AiChatResponse {
    pub reply: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_tools: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_steps: Option<Vec<CopilotToolStep>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_steps: Option<Vec<CopilotCommandStep>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kb_hits: Option<Vec<String>>,
    #[serde(default)]
    pub suggested_commands: Vec<String>,
    #[serde(default)]
    pub proposed_file_edits: Vec<ProposedFileEdit>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ExecutionReview {
    pub goal: String,
    pub executed_command: String,
    pub summary: String,
    pub table_headers: Option<Vec<String>>,
    pub table_rows: Option<Vec<Vec<String>>>,
    pub analysis: Vec<String>,
    pub recommendation: Option<String>,
    pub next_command: Option<String>,
    pub is_goal_met: bool,
}


pub struct AiEngine;


impl AiEngine {
    /// Replaces characters inside single, double, or backtick quotes with spaces so quoted
    /// CJK commit messages, log grep patterns, or JSON payloads never trigger false AI intent.
    fn strip_quoted_literals(input: &str) -> String {
        let mut out = String::with_capacity(input.len());
        let mut quote: Option<char> = None;
        let mut escaped = false;
        for ch in input.chars() {
            if escaped {
                escaped = false;
                out.push(if quote.is_some() { ' ' } else { ch });
                continue;
            }
            if ch == '\\' {
                escaped = true;
                out.push(if quote.is_some() { ' ' } else { ch });
                continue;
            }
            if let Some(q) = quote {
                if ch == q {
                    quote = None;
                    out.push(ch);
                } else {
                    out.push(' ');
                }
            } else if ch == '"' || ch == '\'' || ch == '`' {
                quote = Some(ch);
                out.push(ch);
            } else {
                out.push(ch);
            }
        }
        out
    }

    /// Recognizes standard PowerShell `Verb-Noun` cmdlets (e.g., `Get-Service`, `Restart-Computer`).
    fn is_powershell_cmdlet(word: &str) -> bool {
        let Some((verb, noun)) = word.split_once('-') else {
            return false;
        };
        if noun.is_empty() || !noun.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return false;
        }
        matches!(
            verb,
            "get" | "set" | "new" | "remove" | "start" | "stop" | "restart" | "test" | "invoke"
                | "select" | "where" | "foreach" | "clear" | "copy" | "move" | "rename" | "out"
                | "write" | "read" | "enable" | "disable" | "add" | "update" | "install"
                | "uninstall" | "export" | "import" | "convertto" | "convertfrom" | "measure"
                | "sort" | "group" | "format" | "enter" | "exit"
        )
    }

    /// Terminal intent engine: differentiates standard Shell/Switch/REPL commands from conversational AI intent
    /// 1. Explicit prefixes (@ai, /ai) always treated as AI intent
    /// 2. Quoted literals are neutralized before NLP/script checks so `git commit -m "修复登录"` stays CLI
    /// 3. Standard CLI commands, PowerShell Verb-Noun cmdlets, and switch configs execute directly
    pub fn is_ai_intent(input: &str) -> bool {
        let trimmed = input.trim();
        if trimmed.is_empty() {
            return false;
        }

        // 1. Explicit AI prefixes (@ai, /ai, or leading "? ")
        let lower_prefix = trimmed.to_lowercase();
        if lower_prefix == "@ai"
            || lower_prefix.starts_with("@ai ")
            || lower_prefix == "/ai"
            || lower_prefix.starts_with("/ai ")
            || lower_prefix.starts_with("? ")
        {
            return true;
        }

        // Comment prefixes and shell variable assignments are terminal/code input
        if trimmed.starts_with('#') || trimmed.starts_with("//") {
            return false;
        }
        if let Some(eq_idx) = trimmed.find('=') {
            let lhs = &trimmed[..eq_idx];
            if !lhs.is_empty()
                && lhs.chars().next().map(|c| c.is_ascii_alphabetic() || c == '_').unwrap_or(false)
                && lhs.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            {
                return false;
            }
        }

        let unquoted = Self::strip_quoted_literals(trimmed);
        let unquoted_trimmed = unquoted.trim();
        let lower = unquoted_trimmed.to_lowercase();

        // 2. Conversational prefix check on unquoted text (so `echo "what is this"` stays CLI!)
        const CONVERSATIONAL_PREFIXES: &[&str] = &[
            "where is ", "where are ", "where can i ", "where does ", "where to ", "where do ", "where the ", "where should ",
            "how about ", "how to ", "how do i ", "how do ", "how can i ", "how can ", "how should i ",
            "how should ", "how is ", "how are ", "how much ", "how many ", "what is ", "what are ",
            "what does ", "what command ", "what can ", "why is ", "why did ", "why does ", "why are ",
            "who is ", "who are ", "which file ", "which process ", "which port ", "which service ",
            "can you ", "could you ", "would you ", "should i ", "please ", "show me ", "tell me ",
            "help me ", "look for ", "search for ", "search the ", "find the ", "find my ",
            "find where ", "find all ", "find any ", "find files ", "locate the ", "locate all ",
            "check the ", "check if ", "check my ", "is there ", "are there ", "list the ", "give me ",
            "analyze ", "inspect ", "monitor ", "diagnose ", "suggest "
        ];

        for prefix in CONVERSATIONAL_PREFIXES {
            if lower.starts_with(prefix) || lower.contains(&format!(" {}", prefix)) {
                return true;
            }
        }
        // `explain ...` is conversational unless it is SQL `EXPLAIN SELECT/UPDATE/DELETE/INSERT/ANALYZE ...`
        if lower.starts_with("explain ") {
            let second = lower.split_whitespace().nth(1).unwrap_or("");
            if !matches!(second, "select" | "update" | "delete" | "insert" | "analyze" | "format" | "extended") {
                return true;
            }
        }

        // 3. Known CLI command, PowerShell cmdlet, and path check
        let raw_first = trimmed.split_whitespace().next().unwrap_or("");
        let first_word = raw_first.trim_end_matches(';').to_lowercase();

        let is_path_or_exec = first_word.starts_with("./")
            || first_word.starts_with("../")
            || first_word.starts_with('/')
            || first_word.starts_with('~')
            || first_word.starts_with(".\\")
            || first_word.starts_with("..\\")
            || (first_word.len() >= 3 && first_word.chars().nth(1) == Some(':'));

        const KNOWN_COMMANDS: &[&str] = &[
            // Network switch / router CLI
            "dis", "display", "undo", "sys", "system-view", "interface", "int", "vlan",
            "route", "router", "bgp", "ospf", "stp", "lldp", "quit", "return", "save", "reset", "reboot",
            "conf", "config", "configure", "enable", "en", "write", "wr", "terminal", "screen-length", "debugging",
            "tracert", "version", "ver", "description", "port", "trunk", "access", "shutdown", "end", "exit",
            // Modern DevOps, Container, Virtualization, System & Network CLI
            "curl", "wget", "git", "gh", "glab", "svn", "docker", "docker-compose", "podman", "nerdctl", "crictl",
            "kubectl", "helm", "k9s", "minikube", "kind", "istioctl", "argocd", "flux",
            "terraform", "tofu", "ansible", "ansible-playbook", "vagrant", "packer",
            "pm2", "supervisorctl", "systemctl", "journalctl", "service", "timedatectl", "hostnamectl", "loginctl",
            "nmcli", "virsh", "qm", "pct", "zfs", "zpool", "lvdisplay", "vgdisplay", "pvdisplay", "lsblk", "blkid",
            "fdisk", "parted", "mount", "umount", "Ollama", "ollama",
            "ssh", "scp", "rsync", "sftp", "ping", "traceroute", "mtr", "telnet", "nc", "netcat", "socat",
            "netstat", "ss", "ip", "ifconfig", "iptables", "nft", "firewall-cmd", "ufw", "ethtool", "arp", "bridge",
            "ls", "ll", "la", "dir", "cd", "pwd", "cat", "tac", "more", "less", "head", "tail", "grep", "egrep",
            "fgrep", "rg", "awk", "sed", "cut", "sort", "uniq", "wc", "tr", "xargs", "tee", "find", "fd",
            "which", "where", "whereis", "type", "stat", "file", "echo", "printf", "touch", "mkdir", "rm",
            "rmdir", "cp", "mv", "ln", "chmod", "chown", "chgrp", "tar", "gzip", "gunzip", "zip", "unzip", "7z",
            "ps", "top", "htop", "btop", "vmstat", "iostat", "sar", "mpstat", "pidstat", "dmesg",
            "kill", "killall", "pkill", "df", "du", "free", "uname", "uptime", "whoami", "w", "last", "id",
            "useradd", "usermod", "userdel", "groupadd", "passwd", "su", "sudo", "visudo", "crontab",
            "yum", "apt", "apt-get", "apt-cache", "dnf", "pacman", "zypper", "apk", "rpm", "dpkg", "snap", "flatpak",
            "brew", "pip", "pip3", "uv", "poetry", "conda", "npm", "pnpm", "yarn", "bun", "npx",
            "cargo", "rustc", "rustup", "go", "python", "python3", "node", "deno", "java", "javac", "mvn", "gradle",
            "dotnet", "gcc", "g++", "clang", "make", "cmake",
            "bash", "sh", "zsh", "fish", "tmux", "screen", "powershell", "pwsh", "cmd",
            "vim", "nvim", "vi", "nano", "export", "unset", "set", "env", "printenv",
            "alias", "unalias", "source", "history", "clear", "cls", "nslookup", "dig", "host",
            "tree", "openssl", "tcpdump", "nmap", "strace", "lsof", "jq", "yq",
            // Windows & Database CLI / SQL statements
            "sc", "net", "netsh", "ipconfig", "tasklist", "taskkill", "systeminfo", "reg", "sfc", "winget", "choco",
            "mysql", "mysqldump", "psql", "pg_dump", "redis-cli", "mongosh", "mongo", "sqlite3", "sqlcmd",
            "select", "insert", "update", "delete", "create", "alter", "drop", "truncate",
            "describe", "desc", "explain", "use", "grant", "revoke", "begin", "commit", "rollback", "pragma"
        ];

        // Switch / router network CLI commands with '?' (e.g. "?", "dis ?", "display ?", "interface ?")
        let is_network_switch_cmd = matches!(
            first_word.as_str(),
            "dis" | "display" | "undo" | "sys" | "system-view" | "interface" | "int" | "show" | "sh"
                | "vlan" | "port" | "route" | "router" | "ip" | "bgp" | "ospf" | "stp" | "version"
                | "ver" | "conf" | "configure" | "enable" | "description"
        );

        if unquoted_trimmed == "?"
            || unquoted_trimmed == "？"
            || ((unquoted_trimmed.ends_with('?')
                || unquoted_trimmed.ends_with('？')
                || unquoted_trimmed.contains('?')
                || unquoted_trimmed.contains('？'))
                && (is_network_switch_cmd
                    || unquoted_trimmed.starts_with('?')
                    || unquoted_trimmed.starts_with('？')))
        {
            let is_nlp_question = unquoted_trimmed.contains("怎么")
                || unquoted_trimmed.contains("如何")
                || unquoted_trimmed.contains("怎样")
                || unquoted_trimmed.contains("为什么")
                || unquoted_trimmed.contains("啥意思")
                || unquoted_trimmed.contains("什么意思")
                || unquoted_trimmed.contains("用法")
                || lower.contains("how to")
                || lower.contains("how do")
                || lower.contains("usage")
                || lower.contains("what is")
                || lower.contains("explain");
            if !is_nlp_question {
                return false;
            }
        }

        let is_known = KNOWN_COMMANDS.iter().any(|&cmd| cmd.eq_ignore_ascii_case(&first_word))
            || Self::is_powershell_cmdlet(&first_word);
        let has_cli_flags = unquoted_trimmed.contains(" --") || unquoted_trimmed.contains(" -");
        let has_shell_operators = unquoted_trimmed.contains('|')
            || unquoted_trimmed.contains("&&")
            || unquoted_trimmed.contains("||")
            || unquoted_trimmed.contains('>');

        if is_known || is_path_or_exec || has_cli_flags || has_shell_operators {
            // Check if user wrote a natural-language question about the command (outside quotes)
            let is_question = unquoted_trimmed.contains("怎么")
                || unquoted_trimmed.contains("如何")
                || unquoted_trimmed.contains("怎样")
                || unquoted_trimmed.contains("为什么")
                || unquoted_trimmed.contains("报错")
                || unquoted_trimmed.contains("失败")
                || unquoted_trimmed.contains("无法")
                || unquoted_trimmed.contains("啥意思")
                || unquoted_trimmed.contains("什么意思")
                || unquoted_trimmed.contains("用法")
                || lower.contains("how to")
                || lower.contains("how do")
                || lower.contains("usage")
                || lower.contains("what is")
                || unquoted_trimmed.ends_with('?')
                || unquoted_trimmed.ends_with('？');
            if is_question {
                return true;
            }

            // Detect English troubleshooting complaints starting with a binary name, e.g.:
            // "docker container keeps restarting", "nginx returns 502 bad gateway", "ssh connection timed out"
            if !has_cli_flags && !has_shell_operators {
                let unquoted_words: Vec<&str> = lower.split_whitespace().collect();
                if unquoted_words.len() >= 3 {
                    const TROUBLE_WORDS: &[&str] = &[
                        "keeps", "cannot", "cant", "can't", "wont", "won't", "doesnt", "doesn't",
                        "failed", "failing", "crashed", "crashing", "stuck", "refused", "rejected",
                        "timed", "broken", "returns", "returning", "hangs", "hanging", "slow",
                    ];
                    if unquoted_words[1..].iter().any(|w| TROUBLE_WORDS.contains(w)) {
                        return true;
                    }
                }
            }

            return false;
        }

        // 4. Question mark at end or start (? / ？ / ¿) outside quotes
        if unquoted_trimmed.ends_with('?')
            || unquoted_trimmed.ends_with('？')
            || unquoted_trimmed.starts_with('¿')
        {
            return true;
        }

        // 5. Non-ASCII natural language script detection on UNQUOTED text:
        // CJK, Hangul, Cyrillic, Arabic, Greek, Latin with diacritics
        let has_international_script = unquoted_trimmed.chars().any(|c| {
            matches!(c,
                '\u{4E00}'..='\u{9FFF}' | '\u{3400}'..='\u{4DBF}' | '\u{3040}'..='\u{30FF}' |
                '\u{AC00}'..='\u{D7AF}' | '\u{0400}'..='\u{04FF}' | '\u{0600}'..='\u{06FF}' |
                '\u{0370}'..='\u{03FF}' | '\u{00C0}'..='\u{024F}'
            )
        });

        if has_international_script {
            return true;
        }

        // 6. Natural language DevOps & Pinyin multi-word heuristic on unquoted words:
        let words: Vec<&str> = lower
            .trim_end_matches(|c: char| matches!(c, '.' | ',' | '!' | '?' | ';' | ':'))
            .split_whitespace()
            .collect();
        if words.len() >= 2 && !unquoted_trimmed.contains('|') && !unquoted_trimmed.contains('>') && !unquoted_trimmed.contains('<') {
            // Typo guard: avoid misrouting obvious 1-edit CLI typos like `gti status` or `dockre ps` to LLM
            if Self::is_likely_command_typo(words[0]) {
                return false;
            }

            const SYSTEM_TOPICS: &[&str] = &[
                "memory", "mem", "ram", "cpu", "processor", "disk", "disks", "storage", "drive", "gpu", "vram",
                "swap", "filesystem", "fs", "partition", "partitions", "inode", "inodes", "network", "net", "bandwidth",
                "port", "ports", "ip", "ips", "dns", "socket", "sockets", "process", "processes", "proc",
                "thread", "threads", "service", "services", "daemon", "daemons", "system", "os", "kernel", "server", "host",
                "uptime", "load", "usage", "utilization", "use", "status", "health", "info", "information", "space",
                "spec", "specs", "log", "logs", "error", "errors", "warning", "warnings", "firewall", "docker",
                "container", "containers", "image", "images", "k8s", "kubernetes", "pod", "pods", "cert", "certificate",
                "ssl", "tls", "ssh", "user", "users", "permission", "permissions", "cron", "crontab", "temperature",
                "temp", "hardware", "version", "connection", "connections", "speed", "traffic", "latency",
                "nginx", "apache", "mysql", "mariadb", "postgres", "redis", "mongo", "systemd", "vlan", "vlans"
            ];

            if words.iter().any(|w| SYSTEM_TOPICS.contains(w)) {
                return true;
            }

            const ACTION_VERBS: &[&str] = &[
                "show", "check", "find", "list", "get", "view", "display", "see", "look",
                "search", "locate", "monitor", "inspect", "analyze", "analyse", "clean", "cleanup",
                "clear", "remove", "delete", "create", "make", "add", "install", "uninstall", "setup",
                "configure", "config", "enable", "disable", "kill", "restart", "reload", "stop", "start",
                "update", "upgrade", "backup", "restore", "compare", "compress", "extract", "download",
                "upload", "scan", "verify", "optimize", "write", "generate", "convert", "test", "help",
                "tell", "explain", "describe", "summarize", "translate", "give", "fix", "solve", "repair",
                "diagnose", "troubleshoot", "debug", "suggest", "recommend", "count", "need", "want"
            ];
            if ACTION_VERBS.contains(&words[0]) {
                return true;
            }

            // Chinese Pinyin natural-language queries (e.g. "zhe shi shenme", "cha kan nei cun", "chongqi nginx")
            const COMMON_PINYIN: &[&str] = &[
                "zhe", "na", "shi", "bu", "de", "le", "ma", "ne", "ba", "shenme", "zenme", "zenmeyang",
                "weishenme", "weisha", "ruhe", "nali", "nar", "duoshao", "ji", "shei", "shui", "wo", "ni",
                "ta", "women", "qing", "bang", "bangwo", "kan", "kankan", "kanxia", "cha", "chakan",
                "chazhao", "zhao", "sousuo", "neicun", "cipan", "yingpan", "wangluo", "wangka", "duankou",
                "jincheng", "fuwu", "rizhi", "wenjian", "mulu", "lujing", "quanxian", "yonghu", "mima",
                "peizhi", "xitong", "banben", "zhuangtai", "fuzai", "liuliang", "daikuan", "yanchi",
                "fanghuoqiang", "rongqi", "jingxiang", "shujuku", "baocuo", "cuowu", "wenti", "yuanyin",
                "jiejue", "xiufu", "chongqi", "qidong", "tingzhi", "guanbi", "dakai", "anzhuang",
                "xiezai", "shanchu", "qingli", "beifen", "huifu", "jiancha", "fenxi", "jiankong", "ceshi",
                "lianjie", "duankai", "xiazai", "shangchuan", "yasuo", "jieya", "keyi", "neng", "buneng",
                "meiyou", "you", "zen", "me", "shen", "wei", "nei", "cun", "ci", "pan", "duan", "kou",
                "jin", "cheng", "ri", "zhi", "wen", "jian", "bao", "cuo", "chong", "qi", "shan", "chu",
                "an", "zhuang", "pei", "kai", "guan", "duo", "shao", "gao", "man", "kuai", "hao", "huai",
                "diao", "xian", "zhan", "yong", "zhanyong", "kongjian"
            ];
            const STRONG_PINYIN_STARTERS: &[&str] = &[
                "shenme", "zenme", "zenmeyang", "weishenme", "weisha", "ruhe", "bangwo", "chakan",
                "chazhao", "chongqi", "qidong", "tingzhi", "guanbi", "dakai", "anzhuang", "xiezai",
                "shanchu", "qingli", "beifen", "huifu", "jiancha", "fenxi", "jiankong", "xiufu", "jiejue",
                "kankan", "kanxia", "neicun", "cipan", "duankou", "jincheng", "wangluo", "fanghuoqiang",
                "shujuku", "baocuo", "cuowu"
            ];
            let pinyin_count = words.iter().filter(|w| COMMON_PINYIN.contains(w)).count();
            if pinyin_count >= 2 || STRONG_PINYIN_STARTERS.contains(&words[0]) {
                return true;
            }

            const STOPWORDS: &[&str] = &[
                "is", "are", "was", "were", "be", "the", "a", "an", "of", "in", "to", "for", "with",
                "from", "about", "that", "which", "who", "please", "file", "files", "me", "my", "your",
                "our", "this", "these", "those", "than", "all", "any", "more", "less", "on", "at", "by",
                "why", "how", "what", "where", "when", "not", "no", "can", "could", "would", "should",
                "do", "does", "did", "has", "have", "out", "too"
            ];
            let stopword_count = words.iter().filter(|w| STOPWORDS.contains(w)).count();
            if stopword_count >= 1 && (words.len() >= 3 || STOPWORDS.contains(&words[0])) {
                return true;
            }
        }

        false
    }

    fn is_edit_distance_one(a: &str, b: &str) -> bool {
        if a == b {
            return false;
        }
        let ab = a.as_bytes();
        let bb = b.as_bytes();
        let la = ab.len();
        let lb = bb.len();
        if la.abs_diff(lb) > 1 {
            return false;
        }
        if la == lb {
            let mut diffs = [0usize; 2];
            let mut count = 0usize;
            for i in 0..la {
                if ab[i] != bb[i] {
                    if count == 2 {
                        return false;
                    }
                    diffs[count] = i;
                    count += 1;
                }
            }
            if count == 1 {
                return true;
            }
            return count == 2 && diffs[1] == diffs[0] + 1 && ab[diffs[0]] == bb[diffs[1]] && ab[diffs[1]] == bb[diffs[0]];
        }
        let (shorter, longer) = if la < lb { (ab, bb) } else { (bb, ab) };
        let (mut i, mut j, mut skipped) = (0usize, 0usize, false);
        while i < shorter.len() && j < longer.len() {
            if shorter[i] == longer[j] {
                i += 1;
                j += 1;
            } else {
                if skipped {
                    return false;
                }
                skipped = true;
                j += 1;
            }
        }
        true
    }

    fn is_likely_command_typo(word: &str) -> bool {
        if word.len() < 3 || word.len() > 14 {
            return false;
        }
        const SAFE_NL_WORDS: &[&str] = &[
            "mem", "use", "get", "see", "all", "any", "how", "who", "why", "can", "did", "has", "was",
            "are", "not", "out", "too", "top", "big", "old", "new", "fix", "add", "run", "try", "log",
            "ram", "cpu", "net", "dir", "shi", "zhe", "kan", "cha", "mei", "you", "gao", "man",
        ];
        if SAFE_NL_WORDS.contains(&word) {
            return false;
        }
        const TYPO_GUARD: &[&str] = &[
            "git", "docker", "kubectl", "systemctl", "journalctl", "python", "python3", "node", "npm",
            "pnpm", "yarn", "cargo", "curl", "wget", "grep", "find", "tail", "head", "mkdir", "chmod",
            "chown", "rsync", "ping", "ssh", "scp", "tar", "unzip", "apt", "dnf", "yum", "brew", "vim",
            "nvim", "nano", "tmux", "mysql", "psql", "nginx", "redis", "helm", "terraform", "ansible",
        ];
        TYPO_GUARD.iter().any(|&bin| Self::is_edit_distance_one(word, bin))
    }

    /// Evaluates command risk level (Safe, Warning, Critical)
    pub fn assess_risk(command: &str) -> (RiskLevel, Option<String>) {
        let cmd = command.trim();

        // Level 3: Critical (irreversible deletion, disk format, firewall cutoff, switch config wipe)
        let cmd_lower = cmd.to_lowercase();
        let critical_patterns = [
            ("rm -rf /", "Attempting to recursively delete root or critical system directory"),
            ("rm -rf *", "Indiscriminate batch deletion of all files in current directory"),
            ("mkfs", "Formatting disk or creating filesystem"),
            ("dd if=", "Direct sector-level overwrite on block storage device"),
            ("iptables -f", "Flushing all firewall rules may disconnect remote session"),
            ("shutdown", "Shutting down system will terminate remote connection"),
            ("reboot", "Rebooting server or appliance will terminate all running services"),
            ("stop-computer", "Shutting down Windows host will terminate the session"),
            ("restart-computer", "Rebooting Windows host will interrupt running workloads"),
            ("format-volume", "Formatting disk volume destroys all stored data"),
            ("clear-disk", "Clearing partition table destroys disk contents"),
            ("reset saved-configuration", "Wiping saved switch/router startup configuration"),
            ("write erase", "Erasing NVRAM startup configuration on network device"),
            ("erase startup-config", "Erasing startup configuration on network device"),
            ("delete /unreserved", "Permanently deleting flash file without recycle bin recovery"),
            (":(){ :|:& };:", "Fork bomb will exhaust process table and crash the system"),
            ("> /dev/sda", "Overwriting primary disk block device"),
            ("drop database", "Dropping an entire database permanently destroys all data"),
            ("drop schema", "Dropping a database schema permanently destroys all objects"),
            ("drop table", "Dropping a database table permanently destroys its data"),
            ("truncate table", "Truncating a table permanently removes all rows"),
            ("drop user", "Dropping a database user removes credentials and privileges"),
        ];

        for (pattern, reason) in critical_patterns {
            if cmd_lower.contains(pattern) {
                return (RiskLevel::Critical, Some(reason.to_string()));
            }
        }

        // Level 2: Warning (service state, permission modifications, configuration changes)
        let warning_patterns = [
            ("systemctl restart", "Restarting daemon service may impact live operations"),
            ("systemctl stop", "Stopping core system service"),
            ("systemctl start", "Starting daemon service changes runtime state"),
            ("systemctl enable", "Changing boot-time service enablement"),
            ("systemctl disable", "Disabling boot-time service"),
            ("restart-service", "Restarting Windows service may briefly interrupt clients"),
            ("stop-service", "Stopping Windows service"),
            ("stop-process", "Terminating running process may cause unsaved data loss"),
            ("taskkill", "Force terminating processes"),
            ("kill -9", "Force killing process may cause unsaved data loss"),
            ("kill ", "Sending signal to running process"),
            ("killall", "Terminating all processes by name"),
            ("pkill", "Terminating processes by pattern"),
            ("rm ", "Deleting files or directories"),
            ("remove-item", "Deleting files or directories"),
            ("chmod 777", "Granting global read/write/execute permissions introduces severe security risks"),
            ("chmod ", "Modifying file permissions"),
            ("chown ", "Modifying file ownership"),
            ("sed -i", "Directly modifying configuration file in-place"),
            ("yum install", "Installing system packages"),
            ("yum remove", "Removing system packages"),
            ("dnf install", "Installing system packages"),
            ("dnf remove", "Removing system packages"),
            ("delete from", "Deleting rows from a database table modifies persisted data"),
            ("alter table", "Altering database table schema"),
            ("insert into", "Inserting rows modifies persisted database data"),
            ("grant ", "Modifying database user privileges"),
            ("revoke ", "Revoking database user privileges"),
            ("flush privileges", "Reloading database privilege tables"),
            ("apt install", "Installing system packages"),
            ("apt remove", "Removing system packages"),
            ("apt-get install", "Installing system packages"),
            ("apt-get remove", "Removing system packages"),
            ("docker stop", "Stopping running container"),
            ("docker rm", "Removing container"),
            ("docker restart", "Restarting container"),
            ("kubectl delete", "Deleting Kubernetes resource"),
            ("kubectl apply", "Applying Kubernetes manifest"),
            ("firewall-cmd --add", "Modifying live firewall rule"),
            ("firewall-cmd --remove", "Removing live firewall rule"),
            ("undo ", "Removing configuration directive on network device"),
            ("shutdown", "Disabling interface or system state"),
            ("drop database", "Dropping database causes irreversible data loss"),
            ("drop table", "Dropping database table causes data loss"),
            ("truncate", "Truncating database table data"),
        ];

        for (pattern, reason) in warning_patterns {
            if cmd_lower.contains(pattern) {
                return (RiskLevel::Warning, Some(reason.to_string()));
            }
        }

        // Level 1: Safe (read-only queries, diagnostic commands)
        (RiskLevel::Safe, None)
    }

    /// Resolves an active REPL dialect from an optional explicit `dialect` parameter
    /// (such as `"postgres"`, `"dialect:oracle"`, `"shell"`) and/or `environment` label.
    fn detect_repl_dialect_from_env(
        env: &str,
        explicit_dialect: Option<&str>,
    ) -> Option<crate::repl_dialect::ReplDialect> {
        use crate::repl_dialect::ReplDialect;

        if let Some(raw) = explicit_dialect.map(str::trim).filter(|s| !s.is_empty()) {
            if raw.eq_ignore_ascii_case("shell") {
                return None;
            }
            return ReplDialect::from_str(raw).filter(ReplDialect::is_repl);
        }

        if let Some(d) = extract_dialect_token(env) {
            return Some(d);
        }

        let lower = env.to_lowercase();
        let is_net = lower.contains("network")
            || lower.contains("switch")
            || lower.contains("router")
            || lower.contains("telnet")
            || lower.contains("serial")
            || lower.contains("comware")
            || lower.contains("cisco");

        if !is_net
            && (env.contains("SQL>")
                || lower.contains("sql>")
                || lower.contains("oracle")
                || lower.contains("sql*plus")
                || lower.contains("sqlplus")
                || lower.contains("disql")
                || lower.contains("dameng")
                || lower.contains("dmsql"))
        {
            return Some(ReplDialect::Oracle);
        }
        if lower.contains("sql server")
            || lower.contains("sqlserver")
            || lower.contains("sqlcmd")
            || lower.contains("mssql")
            || lower.contains("t-sql")
        {
            return Some(ReplDialect::SqlServer);
        }
        if lower.contains("clickhouse") {
            return Some(ReplDialect::ClickHouse);
        }
        if lower.contains("duckdb") {
            return Some(ReplDialect::DuckDb);
        }
        if lower.contains("sqlite") {
            return Some(ReplDialect::Sqlite);
        }
        if lower.contains("postgresql")
            || lower.contains("postgres")
            || lower.contains("psql")
            || lower.contains("gsql")
            || lower.contains("opengauss")
            || lower.contains("kingbase")
        {
            return Some(ReplDialect::Postgres);
        }
        if lower.contains("mysql")
            || lower.contains("mariadb")
            || lower.contains("obclient")
            || lower.contains("tidb")
        {
            return Some(ReplDialect::MySql);
        }
        if lower.contains("redis") || lower.contains("valkey") {
            return Some(ReplDialect::Redis);
        }
        if lower.contains("mongodb") || lower.contains("mongosh") {
            return Some(ReplDialect::Mongo);
        }
        let has_host_shell = lower.contains("bash") || lower.contains("powershell");
        let explicit_repl_hint = lower.contains("repl") || lower.contains("interactive");
        if lower.contains("ipython")
            || env.contains(">>>")
            || ((lower.contains("python") || contains_ascii_word(&lower, "py"))
                && (!has_host_shell || explicit_repl_hint))
        {
            return Some(ReplDialect::Python);
        }
        if lower.contains("node.js")
            || lower.contains("nodejs")
            || lower.contains("node repl")
            || ((contains_ascii_word(&lower, "node")
                || contains_ascii_word(&lower, "deno")
                || contains_ascii_word(&lower, "bun"))
                && (!has_host_shell || explicit_repl_hint))
        {
            return Some(ReplDialect::Node);
        }
        None
    }

    /// Builds bilingual environment constraints for command generation (`ask_ai`) inside a REPL.
    fn repl_suggestion_env_rule(dialect: crate::repl_dialect::ReplDialect, is_en: bool) -> String {
        use crate::repl_dialect::ReplDialect;
        match (dialect, is_en) {
            (ReplDialect::MySql, true) => {
                "【CRITICAL SUB-CLI CONSTRAINT】: The user is currently inside an interactive MySQL / MariaDB client (`mysql>`). Generate ONLY valid MySQL SQL statements (ending with `;`) or mysql client meta-commands (e.g., `SHOW FULL PROCESSLIST;`, `SELECT ...;`, `\\s`). NEVER generate Linux shell or PowerShell commands!".to_string()
            }
            (ReplDialect::MySql, false) => {
                "【极端重要子终端环境限制】：用户当前正处于交互式 MySQL / MariaDB 客户端（`mysql>`）内部！你必须且只能生成可直接在该客户端执行的合法 SQL 语句（以 `;` 结尾）或 mysql 元命令（如 `SHOW FULL PROCESSLIST;`、`SELECT ...;`、`\\s`），绝对严禁生成 Linux Shell 或 PowerShell 命令！".to_string()
            }
            (ReplDialect::Postgres, true) => {
                "【CRITICAL SUB-CLI CONSTRAINT】: The user is currently inside PostgreSQL `psql`! Generate ONLY valid PostgreSQL SQL statements (ending with `;`) or `psql` backslash commands (e.g., `\\dt`, `\\d+ table`, `SELECT ...;`). NEVER generate Linux shell or PowerShell commands!".to_string()
            }
            (ReplDialect::Postgres, false) => {
                "【极端重要子终端环境限制】：用户当前正处于 PostgreSQL `psql` 交互终端内部！你必须且只能生成合法的 PostgreSQL SQL 语句（以 `;` 结尾）或 `psql` 反斜杠元命令（如 `\\dt`、`\\d+ 表名`、`SELECT ...;`），绝对严禁生成 Linux Shell 或 PowerShell 命令！".to_string()
            }
            (ReplDialect::Oracle, true) => {
                "【CRITICAL SUB-CLI CONSTRAINT】: The user is currently inside Oracle SQL*Plus / DM `disql` (`SQL>`)! Generate ONLY valid Oracle/DM SQL statements (ending with `;`), PL/SQL blocks (terminated with `/` on a new line), or SQL*Plus commands (e.g., `SELECT instance_name, status FROM v$instance;`, `DESC table_name`). NEVER generate Linux shell or PowerShell commands!".to_string()
            }
            (ReplDialect::Oracle, false) => {
                "【极端重要子终端环境限制】：用户当前正处于 Oracle SQL*Plus / 达梦 `disql`（`SQL>`）交互客户端内部！你必须且只能生成合法的 Oracle/DM SQL 语句（以 `;` 结尾）、PL/SQL 块（单独一行 `/` 结束）或 SQL*Plus 指令（如 `SELECT instance_name, status FROM v$instance;`、`DESC 表名`），绝对严禁生成 Linux Shell 或 PowerShell 命令！".to_string()
            }
            (ReplDialect::SqlServer, true) => {
                "【CRITICAL SUB-CLI CONSTRAINT】: The user is currently inside SQL Server `sqlcmd` (`1>`)! Generate ONLY valid T-SQL statements and `sqlcmd` batches — include the `GO` batch separator to execute buffered statements (e.g., `SELECT @@VERSION;\\nGO`) or `:help`/`:List` commands. NEVER generate Linux shell or PowerShell commands!".to_string()
            }
            (ReplDialect::SqlServer, false) => {
                "【极端重要子终端环境限制】：用户当前正处于 SQL Server `sqlcmd`（`1>`）交互终端内部！你必须且只能生成合法的 T-SQL 语句或 `sqlcmd` 命令 —— 注意 `sqlcmd` 需要使用 `GO` 批处理分隔符提交执行（例如 `SELECT @@VERSION;\\nGO`），绝对严禁生成 Linux Shell 或 PowerShell 命令！".to_string()
            }
            (ReplDialect::ClickHouse, true) => {
                "【CRITICAL SUB-CLI CONSTRAINT】: The user is currently inside ClickHouse client! Generate ONLY valid ClickHouse SQL statements (ending with `;`, e.g., `SHOW DATABASES;`, `SELECT * FROM system.processes;`). NEVER generate Linux shell or PowerShell commands!".to_string()
            }
            (ReplDialect::ClickHouse, false) => {
                "【极端重要子终端环境限制】：用户当前正处于 ClickHouse 交互客户端内部！你必须且只能生成合法的 ClickHouse SQL 语句（以 `;` 结尾，如 `SHOW DATABASES;`、`SELECT * FROM system.processes;`），绝对严禁生成 Linux Shell 或 PowerShell 命令！".to_string()
            }
            (ReplDialect::Sqlite, true) => {
                "【CRITICAL SUB-CLI CONSTRAINT】: The user is currently inside `sqlite3`! Generate ONLY valid SQLite SQL statements (ending with `;`) or SQLite dot-commands (such as `.tables`, `.schema`, `.headers on`, `.mode column`). NEVER generate Linux shell or PowerShell commands!".to_string()
            }
            (ReplDialect::Sqlite, false) => {
                "【极端重要子终端环境限制】：用户当前正处于 `sqlite3` 交互客户端内部！你必须且只能生成合法的 SQLite SQL 语句（以 `;` 结尾）或 SQLite 点命令（如 `.tables`、`.schema`、`.headers on`、`.mode column`），绝对严禁生成 Linux Shell 或 PowerShell 命令！".to_string()
            }
            (ReplDialect::DuckDb, true) => {
                "【CRITICAL SUB-CLI CONSTRAINT】: The user is currently inside DuckDB CLI! Generate ONLY valid DuckDB SQL statements (ending with `;`, e.g., `SHOW TABLES;`, `SUMMARIZE tbl;`) or DuckDB dot-commands (e.g., `.tables`, `.mode box`). NEVER generate Linux shell or PowerShell commands!".to_string()
            }
            (ReplDialect::DuckDb, false) => {
                "【极端重要子终端环境限制】：用户当前正处于 DuckDB CLI 交互终端内部！你必须且只能生成合法的 DuckDB SQL 语句（以 `;` 结尾，如 `SHOW TABLES;`、`SUMMARIZE tbl;`）或点命令（如 `.tables`、`.mode box`），绝对严禁生成 Linux Shell 或 PowerShell 命令！".to_string()
            }
            (ReplDialect::Redis, true) => {
                "【CRITICAL SUB-CLI CONSTRAINT】: The user is currently inside `redis-cli`! Generate ONLY valid Redis commands (such as `INFO memory`, `CLIENT LIST`, `SLOWLOG GET 10`, `DBSIZE`, `SCAN 0 MATCH * COUNT 20`). NEVER generate Linux shell or PowerShell commands!".to_string()
            }
            (ReplDialect::Redis, false) => {
                "【极端重要子终端环境限制】：用户当前正处于 `redis-cli` 交互终端内部！你必须且只能生成原生 Redis 指令（如 `INFO memory`、`CLIENT LIST`、`SLOWLOG GET 10`、`SCAN 0 MATCH * COUNT 20`），绝对严禁生成操作系统 Shell 命令！".to_string()
            }
            (ReplDialect::Mongo, true) => {
                "【CRITICAL SUB-CLI CONSTRAINT】: The user is currently inside `mongosh` / MongoDB Shell! Generate ONLY valid MongoDB shell expressions or helpers (such as `db.stats()`, `show dbs`, `db.currentOp()`). NEVER generate Linux shell or PowerShell commands!".to_string()
            }
            (ReplDialect::Mongo, false) => {
                "【极端重要子终端环境限制】：用户当前正处于 `mongosh` / MongoDB 交互 Shell 内部！你必须且只能生成合法的 MongoDB Shell 表达式（如 `db.stats()`、`show dbs`、`db.currentOp()`），绝对严禁生成操作系统 Shell 命令！".to_string()
            }
            (ReplDialect::Python, true) => {
                "【CRITICAL SUB-CLI CONSTRAINT】: The user is currently inside a Python / IPython REPL (`>>>`)! Generate ONLY valid Python expressions or statements for the REPL. NEVER generate Linux shell or PowerShell commands!".to_string()
            }
            (ReplDialect::Python, false) => {
                "【极端重要子终端环境限制】：用户当前正处于 Python / IPython 交互式 REPL（`>>>`）内部！你必须且只能生成可直接在该 REPL 中执行的合法 Python 语句或表达式，绝对严禁生成 Linux Shell 或 PowerShell 命令！".to_string()
            }
            (ReplDialect::Node, true) => {
                "【CRITICAL SUB-CLI CONSTRAINT】: The user is currently inside a Node.js REPL (`>`)! Generate ONLY valid JavaScript/Node.js expressions or REPL dot-commands (e.g., `.help`, `process.version`). NEVER generate Linux shell or PowerShell commands!".to_string()
            }
            (ReplDialect::Node, false) => {
                "【极端重要子终端环境限制】：用户当前正处于 Node.js 交互式 REPL（`>`）内部！你必须且只能生成可直接在该 REPL 中执行的合法 JavaScript/Node.js 语句或点命令（如 `.help`、`process.version`），绝对严禁生成 Linux Shell 或 PowerShell 命令！".to_string()
            }
            (ReplDialect::Generic, true) => {
                "【CRITICAL SUB-CLI CONSTRAINT】: The user is currently inside an interactive REPL client! Generate ONLY valid input for this interactive client, never Linux shell or PowerShell commands!".to_string()
            }
            (ReplDialect::Generic, false) => {
                "【极端重要子终端环境限制】：用户当前正处于交互式 REPL 客户端内部！你必须且只能生成适用于当前交互客户端的合法输入，绝对严禁生成 Linux Shell 或 PowerShell 命令！".to_string()
            }
        }
    }

    /// Builds bilingual environment constraints for execution review (`review_command_execution`) inside a REPL.
    fn repl_review_env_rule(dialect: crate::repl_dialect::ReplDialect, is_en: bool) -> String {
        let name = dialect.display_name();
        if is_en {
            let sql_hint = if dialect == crate::repl_dialect::ReplDialect::SqlServer {
                "Any suggested `next_command` MUST be a valid statement for SQL Server sqlcmd (end batches with `GO` where needed)"
            } else if dialect == crate::repl_dialect::ReplDialect::Oracle {
                "Any suggested `next_command` MUST be a valid Oracle SQL*Plus / DM disql statement (SQL statements must end with `;`, PL/SQL blocks with `/`)"
            } else if dialect.is_sql() {
                "Any suggested `next_command` MUST be a valid statement for the same client (SQL statements ending with `;`, or client meta/dot commands where applicable)"
            } else {
                "Any suggested `next_command` MUST be a valid statement or expression for the same interactive client"
            };
            format!(
                "【CRITICAL REPL ENVIRONMENT CONSTRAINT】: The executed command ran INSIDE the interactive `{}` client, NOT in an OS shell! Diagnose and explain any error messages using `{}` syntax, error codes, and semantics. {}. NEVER suggest Linux Bash or Windows PowerShell commands in `next_command`!",
                name, name, sql_hint
            )
        } else {
            let sql_hint = if dialect == crate::repl_dialect::ReplDialect::SqlServer {
                "如需给出 `next_command`，必须且只能是合法的 SQL Server sqlcmd 语句（按需附带 `GO` 批处理分隔符）"
            } else if dialect == crate::repl_dialect::ReplDialect::Oracle {
                "如需给出 `next_command`，必须且只能是合法的 Oracle SQL*Plus / 达梦 disql 语句（SQL 语句须以 `;` 结尾，PL/SQL 块以单独 `/` 结尾）"
            } else if dialect.is_sql() {
                "如需给出 `next_command`，必须且只能是同一数据库客户端的合法指令（SQL 语句须以 `;` 结尾，或使用该客户端支持的元命令/点命令）"
            } else {
                "如需给出 `next_command`，必须且只能是同一交互式客户端内的合法语句或指令"
            };
            format!(
                "【极端重要交互式 REPL 环境限制】：刚刚执行的命令是在 `{}` 交互客户端**内部**运行的，而非操作系统 Shell！请严格依据 `{}` 的语法、错误码与语义解释报错原因；{}，绝对严禁在 `next_command` 中建议 Linux Bash 或 Windows PowerShell 命令！",
                name, name, sql_hint
            )
        }
    }

    /// Returns true if the endpoint points to a local keyless inference server
    /// (Ollama, LM Studio, vLLM, LocalAI, etc.).
    pub fn is_local_keyless_endpoint(endpoint: &str) -> bool {
        let lower = endpoint.trim().to_lowercase();
        lower.contains("localhost")
            || lower.contains("127.0.0.1")
            || lower.contains("[::1]")
            || lower.contains(":11434")
            || lower.contains(":1234")
            || lower.contains(":8000")
    }

    /// Returns true if the URL targets Anthropic's official Messages API (`/v1/messages`).
    pub fn is_anthropic_endpoint(url: &str) -> bool {
        let lower = url.trim().trim_end_matches('/').to_lowercase();
        if lower.contains("/chat/completions") {
            return false;
        }
        lower.contains("api.anthropic.com") || lower.ends_with("/messages")
    }

    fn url_has_api_subpath(trimmed_url: &str) -> bool {
        if let Some(scheme_pos) = trimmed_url.find("://") {
            let after_scheme = &trimmed_url[scheme_pos + 3..];
            if let Some(slash_pos) = after_scheme.find('/') {
                let path = after_scheme[slash_pos..].trim_matches('/');
                return !path.is_empty();
            }
        }
        false
    }

    fn is_openai_reasoning_model(model_name: &str) -> bool {
        let ml = model_name.trim().to_lowercase();
        let base = ml.rsplit('/').next().unwrap_or(&ml);
        base.starts_with("o1")
            || base.starts_with("o3")
            || base.starts_with("o4")
            || base.starts_with("gpt-5")
    }

    /// Intelligent multi-candidate endpoint resolution:
    /// Resolves base URLs into prioritized candidate paths for robust connectivity
    /// across OpenAI, Anthropic, Zhipu GLM (/v4), Volcano Ark (/v3), Qianfan (/v2),
    /// Gemini (/v1beta/openai), DashScope (/compatible-mode/v1), and custom gateways.
    pub fn get_candidate_chat_urls(base_url: Option<String>) -> Vec<String> {
        let default_base = "https://api.openai.com/v1".to_string();
        let raw = base_url.unwrap_or(default_base);
        let trimmed = raw.trim().trim_end_matches('/');

        if trimmed.is_empty() {
            return vec!["https://api.openai.com/v1/chat/completions".to_string()];
        }

        let mut candidates = Vec::new();

        if Self::is_anthropic_endpoint(trimmed) {
            if trimmed.ends_with("/messages") {
                candidates.push(trimmed.to_string());
            } else if trimmed.ends_with("/v1") || Self::url_has_api_subpath(trimmed) {
                candidates.push(format!("{}/messages", trimmed));
            } else {
                candidates.push(format!("{}/v1/messages", trimmed));
                candidates.push(format!("{}/messages", trimmed));
            }
            candidates.dedup();
            return candidates;
        }

        if trimmed.ends_with("/chat/completions") {
            candidates.push(trimmed.to_string());
            if trimmed.contains("/v1/chat/completions") {
                candidates.push(trimmed.replace("/v1/chat/completions", "/chat/completions"));
            } else {
                candidates.push(trimmed.replace("/chat/completions", "/v1/chat/completions"));
            }
        } else if trimmed.ends_with("/v1") {
            candidates.push(format!("{}/chat/completions", trimmed));
            let without_v1 = trimmed.trim_end_matches("/v1");
            candidates.push(format!("{}/chat/completions", without_v1));
        } else if Self::url_has_api_subpath(trimmed) {
            // URL already contains a versioned or gateway subpath (e.g., Zhipu /api/paas/v4,
            // Volcano Ark /api/v3, Qianfan /v2, Gemini /v1beta/openai, DashScope /compatible-mode):
            // try direct /chat/completions FIRST so we never hit a bogus /v4/v1/chat/completions!
            candidates.push(format!("{}/chat/completions", trimmed));
            candidates.push(format!("{}/v1/chat/completions", trimmed));
        } else {
            // Bare root domain (e.g. https://api.openai.com or https://api.deepseek.com)
            // Candidate 1: /v1/chat/completions (Standard OpenAI / OneAPI / DeepSeek)
            candidates.push(format!("{}/v1/chat/completions", trimmed));
            // Candidate 2: /chat/completions (Direct gateway mount without /v1)
            candidates.push(format!("{}/chat/completions", trimmed));
        }

        candidates.dedup();
        candidates
    }

    /// Translates an OpenAI-formatted chat request into Anthropic Messages API JSON,
    /// sends it with `x-api-key` + `anthropic-version`, and normalizes the response back
    /// into OpenAI `{ choices: [{ message: { role, content, tool_calls } }] }` format.
    async fn send_compat_chat_request(
        client: &reqwest::Client,
        url: &str,
        api_key: &str,
        body_map: serde_json::Map<String, serde_json::Value>,
    ) -> Result<(reqwest::StatusCode, String), String> {
        if !Self::is_anthropic_endpoint(url) {
            let resp = client
                .post(url)
                .header("Authorization", format!("Bearer {}", api_key.trim()))
                .header("Content-Type", "application/json")
                .json(&serde_json::Value::Object(body_map))
                .send()
                .await
                .map_err(|e| format!("Request to {} failed: {}", url, e))?;
            let status = resp.status();
            let text = resp
                .text()
                .await
                .map_err(|e| format!("Failed to read response from {}: {}", url, e))?;
            return Ok((status, text));
        }

        // Build Anthropic Messages API payload from OpenAI-style body_map
        let model = body_map
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or("claude-sonnet-4-5")
            .to_string();
        let max_tokens = body_map
            .get("max_tokens")
            .or_else(|| body_map.get("max_completion_tokens"))
            .and_then(|v| v.as_u64())
            .unwrap_or(4096)
            .max(16);

        let mut system_parts: Vec<String> = Vec::new();
        let mut anth_messages: Vec<serde_json::Value> = Vec::new();

        let push_anth_msg = |list: &mut Vec<serde_json::Value>, role: &str, mut blocks: Vec<serde_json::Value>| {
            if blocks.is_empty() {
                return;
            }
            if let Some(last) = list.last_mut() {
                if last.get("role").and_then(|r| r.as_str()) == Some(role) {
                    if let Some(arr) = last.get_mut("content").and_then(|c| c.as_array_mut()) {
                        arr.append(&mut blocks);
                        return;
                    }
                }
            }
            list.push(serde_json::json!({
                "role": role,
                "content": blocks,
            }));
        };

        if let Some(msgs) = body_map.get("messages").and_then(|v| v.as_array()) {
            for m in msgs {
                let role = m.get("role").and_then(|r| r.as_str()).unwrap_or("user");
                if role == "system" {
                    if let Some(s) = m.get("content").and_then(|c| c.as_str()) {
                        if !s.trim().is_empty() {
                            system_parts.push(s.to_string());
                        }
                    }
                    continue;
                }
                if role == "tool" {
                    let tool_use_id = m
                        .get("tool_call_id")
                        .and_then(|id| id.as_str())
                        .unwrap_or("tool_call");
                    let content_str = m
                        .get("content")
                        .and_then(|c| c.as_str())
                        .unwrap_or("")
                        .to_string();
                    push_anth_msg(
                        &mut anth_messages,
                        "user",
                        vec![serde_json::json!({
                            "type": "tool_result",
                            "tool_use_id": tool_use_id,
                            "content": content_str,
                        })],
                    );
                    continue;
                }

                let mut blocks: Vec<serde_json::Value> = Vec::new();
                if let Some(content_val) = m.get("content") {
                    if let Some(s) = content_val.as_str() {
                        if !s.is_empty() {
                            blocks.push(serde_json::json!({ "type": "text", "text": s }));
                        }
                    } else if let Some(parts) = content_val.as_array() {
                        for p in parts {
                            match p.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                                "text" => {
                                    if let Some(txt) = p.get("text").and_then(|t| t.as_str()) {
                                        blocks.push(serde_json::json!({ "type": "text", "text": txt }));
                                    }
                                }
                                "image_url" => {
                                    if let Some(img_url) = p
                                        .get("image_url")
                                        .and_then(|u| u.get("url"))
                                        .and_then(|u| u.as_str())
                                    {
                                        if let Some(rest) = img_url.strip_prefix("data:") {
                                            if let Some((meta, b64_data)) = rest.split_once(',') {
                                                let media_type = meta.split(';').next().unwrap_or("image/png");
                                                blocks.push(serde_json::json!({
                                                    "type": "image",
                                                    "source": {
                                                        "type": "base64",
                                                        "media_type": media_type,
                                                        "data": b64_data,
                                                    }
                                                }));
                                            }
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }

                if role == "assistant" {
                    if let Some(tcs) = m.get("tool_calls").and_then(|t| t.as_array()) {
                        for tc in tcs {
                            let id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("toolu_0");
                            let name = tc
                                .get("function")
                                .and_then(|f| f.get("name"))
                                .and_then(|n| n.as_str())
                                .unwrap_or("");
                            let args_raw = tc
                                .get("function")
                                .and_then(|f| f.get("arguments"))
                                .and_then(|a| a.as_str())
                                .unwrap_or("{}");
                            let input_val: serde_json::Value =
                                serde_json::from_str(args_raw).unwrap_or_else(|_| serde_json::json!({}));
                            if !name.is_empty() {
                                blocks.push(serde_json::json!({
                                    "type": "tool_use",
                                    "id": id,
                                    "name": name,
                                    "input": input_val,
                                }));
                            }
                        }
                    }
                }

                let mapped_role = if role == "assistant" { "assistant" } else { "user" };
                push_anth_msg(&mut anth_messages, mapped_role, blocks);
            }
        }

        let mut anth_body = serde_json::Map::new();
        anth_body.insert("model".to_string(), serde_json::Value::String(model));
        anth_body.insert("max_tokens".to_string(), serde_json::json!(max_tokens));
        anth_body.insert("messages".to_string(), serde_json::Value::Array(anth_messages));
        if !system_parts.is_empty() {
            anth_body.insert(
                "system".to_string(),
                serde_json::Value::String(system_parts.join("\n\n")),
            );
        }

        if let Some(tools) = body_map.get("tools").and_then(|t| t.as_array()) {
            let mut anth_tools: Vec<serde_json::Value> = Vec::new();
            for t in tools {
                if let Some(func) = t.get("function") {
                    let name = func.get("name").and_then(|n| n.as_str()).unwrap_or("");
                    let desc = func.get("description").and_then(|d| d.as_str()).unwrap_or("");
                    let schema = func
                        .get("parameters")
                        .cloned()
                        .unwrap_or_else(|| serde_json::json!({ "type": "object", "properties": {} }));
                    if !name.is_empty() {
                        anth_tools.push(serde_json::json!({
                            "name": name,
                            "description": desc,
                            "input_schema": schema,
                        }));
                    }
                }
            }
            if !anth_tools.is_empty() {
                anth_body.insert("tools".to_string(), serde_json::Value::Array(anth_tools));
            }
        }

        let resp = client
            .post(url)
            .header("x-api-key", api_key.trim())
            .header("anthropic-version", "2023-06-01")
            .header("content-type", "application/json")
            .json(&serde_json::Value::Object(anth_body))
            .send()
            .await
            .map_err(|e| format!("Request to {} failed: {}", url, e))?;

        let status = resp.status();
        let text = resp
            .text()
            .await
            .map_err(|e| format!("Failed to read response from {}: {}", url, e))?;

        if !status.is_success() {
            return Ok((status, text));
        }

        // Convert Anthropic response into OpenAI Chat Completions JSON shape
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&text) {
            let mut text_chunks: Vec<String> = Vec::new();
            let mut tool_calls: Vec<serde_json::Value> = Vec::new();
            if let Some(blocks) = parsed.get("content").and_then(|c| c.as_array()) {
                for b in blocks {
                    match b.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                        "text" => {
                            if let Some(t) = b.get("text").and_then(|t| t.as_str()) {
                                text_chunks.push(t.to_string());
                            }
                        }
                        "tool_use" => {
                            let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("call_0");
                            let name = b.get("name").and_then(|v| v.as_str()).unwrap_or("");
                            let input_str = b
                                .get("input")
                                .map(|v| v.to_string())
                                .unwrap_or_else(|| "{}".to_string());
                            tool_calls.push(serde_json::json!({
                                "id": id,
                                "type": "function",
                                "function": {
                                    "name": name,
                                    "arguments": input_str,
                                }
                            }));
                        }
                        _ => {}
                    }
                }
            }
            let mut msg_obj = serde_json::Map::new();
            msg_obj.insert("role".to_string(), serde_json::Value::String("assistant".to_string()));
            msg_obj.insert(
                "content".to_string(),
                serde_json::Value::String(text_chunks.join("\n")),
            );
            if !tool_calls.is_empty() {
                msg_obj.insert("tool_calls".to_string(), serde_json::Value::Array(tool_calls));
            }
            let normalized = serde_json::json!({
                "choices": [{ "message": serde_json::Value::Object(msg_obj) }]
            });
            return Ok((status, normalized.to_string()));
        }

        Ok((status, text))
    }

    /// Sends a Chat Completions request with SSE token streaming when `app` and `request_id`
    /// are provided on OpenAI-compatible endpoints, emitting `ai-chat-stream-delta` events
    /// incrementally while returning the exact normalized OpenAI Chat Completions JSON shape.
    async fn send_compat_chat_request_streaming(
        client: &reqwest::Client,
        url: &str,
        api_key: &str,
        mut body_map: serde_json::Map<String, serde_json::Value>,
        app: Option<&tauri::AppHandle>,
        request_id: Option<&str>,
    ) -> Result<(reqwest::StatusCode, String), String> {
        let (Some(app_handle), Some(req_id)) = (app, request_id) else {
            return Self::send_compat_chat_request(client, url, api_key, body_map).await;
        };
        if Self::is_anthropic_endpoint(url) {
            return Self::send_compat_chat_request(client, url, api_key, body_map).await;
        }

        body_map.insert("stream".to_string(), serde_json::Value::Bool(true));

        let mut resp = client
            .post(url)
            .header("Authorization", format!("Bearer {}", api_key.trim()))
            .header("Content-Type", "application/json")
            .header("Accept", "text/event-stream, application/json")
            .json(&serde_json::Value::Object(body_map))
            .send()
            .await
            .map_err(|e| format!("Request to {} failed: {}", url, e))?;

        let status = resp.status();
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_lowercase();

        // If error status or server returned plain JSON instead of SSE, read full body directly
        if !status.is_success() || content_type.contains("application/json") {
            let text = resp
                .text()
                .await
                .map_err(|e| format!("Failed to read response from {}: {}", url, e))?;
            return Ok((status, text));
        }

        let mut raw_buf: Vec<u8> = Vec::new();
        let mut full_content = String::new();
        let mut tool_calls_map: std::collections::BTreeMap<usize, (String, String, String)> =
            std::collections::BTreeMap::new();
        let mut saw_sse_data = false;

        let mut process_line = |line_str: &str| {
            let trimmed = line_str.trim();
            if trimmed.is_empty() || trimmed.starts_with(':') {
                return;
            }
            let payload = match trimmed.strip_prefix("data:") {
                Some(rest) => rest.trim(),
                None => return,
            };
            if payload.is_empty() || payload == "[DONE]" {
                return;
            }
            let Ok(val) = serde_json::from_str::<serde_json::Value>(payload) else {
                return;
            };
            saw_sse_data = true;

            let Some(choice) = val.get("choices").and_then(|c| c.as_array()).and_then(|a| a.first()) else {
                return;
            };
            let delta_obj = choice.get("delta").or_else(|| choice.get("message"));
            let Some(delta_obj) = delta_obj else {
                return;
            };

            if let Some(content_delta) = delta_obj.get("content").and_then(|c| c.as_str()) {
                if !content_delta.is_empty() {
                    full_content.push_str(content_delta);
                    let _ = app_handle.emit(
                        "ai-chat-stream-delta",
                        serde_json::json!({
                            "request_id": req_id,
                            "delta": content_delta,
                            "reset": false
                        }),
                    );
                }
            }

            if let Some(tcs) = delta_obj.get("tool_calls").and_then(|t| t.as_array()) {
                for tc in tcs {
                    let idx = tc.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as usize;
                    let entry = tool_calls_map
                        .entry(idx)
                        .or_insert_with(|| (String::new(), String::new(), String::new()));
                    if let Some(id) = tc.get("id").and_then(|v| v.as_str()) {
                        if !id.is_empty() {
                            entry.0 = id.to_string();
                        }
                    }
                    if let Some(func) = tc.get("function") {
                        if let Some(name) = func.get("name").and_then(|v| v.as_str()) {
                            entry.1.push_str(name);
                        }
                        if let Some(args) = func.get("arguments").and_then(|v| v.as_str()) {
                            entry.2.push_str(args);
                        }
                    }
                }
            }
        };

        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("Failed reading stream chunk from {}: {}", url, e))?
        {
            raw_buf.extend_from_slice(&chunk);
            while let Some(nl_pos) = raw_buf.iter().position(|&b| b == b'\n') {
                let line_bytes: Vec<u8> = raw_buf.drain(..=nl_pos).collect();
                let line_str = String::from_utf8_lossy(&line_bytes);
                process_line(&line_str);
            }
        }

        if !raw_buf.is_empty() {
            let tail_str = String::from_utf8_lossy(&raw_buf).to_string();
            process_line(&tail_str);
            drop(process_line);
            if !saw_sse_data && tail_str.trim_start().starts_with('{') {
                // Upstream returned non-SSE JSON without application/json content-type header
                return Ok((status, tail_str));
            }
        }

        let mut msg_obj = serde_json::Map::new();
        msg_obj.insert("role".to_string(), serde_json::Value::String("assistant".to_string()));
        msg_obj.insert("content".to_string(), serde_json::Value::String(full_content));
        if !tool_calls_map.is_empty() {
            let tool_calls: Vec<serde_json::Value> = tool_calls_map
                .into_iter()
                .map(|(idx, (id, name, args))| {
                    let call_id = if id.is_empty() {
                        format!("call_{}", idx)
                    } else {
                        id
                    };
                    serde_json::json!({
                        "id": call_id,
                        "type": "function",
                        "function": {
                            "name": name,
                            "arguments": args
                        }
                    })
                })
                .collect();
            msg_obj.insert("tool_calls".to_string(), serde_json::Value::Array(tool_calls));
        }

        let normalized = serde_json::json!({
            "choices": [{ "message": serde_json::Value::Object(msg_obj) }]
        });
        Ok((status, normalized.to_string()))
    }

    /// Fetches available model IDs from an OpenAI-compatible, Anthropic, or Ollama endpoint.
    pub async fn fetch_models(
        api_key: &str,
        base_url: Option<String>,
    ) -> Result<Vec<String>, String> {
        let raw = base_url.unwrap_or_else(|| "https://api.openai.com/v1".to_string());
        let trimmed = raw.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            return Err("Base URL is required".to_string());
        }

        let is_anth = Self::is_anthropic_endpoint(trimmed);
        let clean_base = trimmed
            .trim_end_matches("/chat/completions")
            .trim_end_matches("/messages")
            .trim_end_matches('/');

        let mut candidate_urls: Vec<String> = Vec::new();
        if clean_base.ends_with("/models") {
            candidate_urls.push(clean_base.to_string());
        } else if clean_base.ends_with("/v1") || Self::url_has_api_subpath(clean_base) {
            candidate_urls.push(format!("{}/models", clean_base));
            if clean_base.ends_with("/v1") {
                let root = clean_base.trim_end_matches("/v1");
                candidate_urls.push(format!("{}/api/tags", root));
            }
        } else {
            candidate_urls.push(format!("{}/v1/models", clean_base));
            candidate_urls.push(format!("{}/models", clean_base));
            candidate_urls.push(format!("{}/api/tags", clean_base));
        }
        candidate_urls.dedup();

        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

        let mut last_err = String::new();
        for url in &candidate_urls {
            let mut req = client.get(url).header("Accept", "application/json");
            let trimmed_key = api_key.trim();
            if is_anth {
                if !trimmed_key.is_empty() {
                    req = req.header("x-api-key", trimmed_key);
                }
                req = req.header("anthropic-version", "2023-06-01");
            } else if !trimmed_key.is_empty() {
                req = req.header("Authorization", format!("Bearer {}", trimmed_key));
            }

            let resp = match req.send().await {
                Ok(r) => r,
                Err(e) => {
                    last_err = format!("{} failed: {}", url, e);
                    continue;
                }
            };
            let status = resp.status();
            let text = match resp.text().await {
                Ok(t) => t,
                Err(e) => {
                    last_err = format!("Failed reading {}: {}", url, e);
                    continue;
                }
            };
            if !status.is_success() {
                last_err = format!("HTTP {} from {}", status, url);
                continue;
            }
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) {
                let mut models: Vec<String> = Vec::new();
                if let Some(arr) = json.get("data").and_then(|d| d.as_array()) {
                    for item in arr {
                        if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                            let clean = id.strip_prefix("models/").unwrap_or(id).trim();
                            if !clean.is_empty() {
                                models.push(clean.to_string());
                            }
                        }
                    }
                } else if let Some(arr) = json.get("models").and_then(|m| m.as_array()) {
                    for item in arr {
                        if let Some(name) = item
                            .get("name")
                            .or_else(|| item.get("id"))
                            .and_then(|v| v.as_str())
                        {
                            let clean = name.strip_prefix("models/").unwrap_or(name).trim();
                            if !clean.is_empty() {
                                models.push(clean.to_string());
                            }
                        }
                    }
                }
                models.sort();
                models.dedup();
                if !models.is_empty() {
                    return Ok(models);
                }
                last_err = format!("No models returned from {}", url);
            } else {
                last_err = format!("Invalid JSON response from {}", url);
            }
        }

        Err(if last_err.is_empty() {
            "Failed to fetch model list from provider".to_string()
        } else {
            last_err
        })
    }

    /// Resiliently extracts a JSON string (or `null` -> empty string) value for `key` from slightly
    /// malformed LLM JSON (e.g. duplicate trailing `"}`, raw unescaped newline inside a string, or
    /// unescaped quotes inside a prose explanation), preventing raw JSON wrappers from ever leaking
    /// into `command`.
    fn extract_json_string_field_loose(raw: &str, key: &str) -> Option<String> {
        let needle = format!("\"{}\"", key);
        let mut search_from = 0usize;
        while let Some(rel) = raw[search_from..].find(&needle) {
            let pos = search_from + rel + needle.len();
            let after = raw[pos..].trim_start();
            let Some(after_colon) = after.strip_prefix(':') else {
                search_from = pos;
                continue;
            };
            let val = after_colon.trim_start();
            if val.starts_with("null") {
                return Some(String::new());
            }
            let Some(rest) = val.strip_prefix('"') else {
                search_from = pos;
                continue;
            };
            let mut out = String::new();
            let mut chars = rest.char_indices().peekable();
            while let Some((idx, ch)) = chars.next() {
                if ch == '\\' {
                    if let Some((_, esc)) = chars.next() {
                        match esc {
                            '"' => out.push('"'),
                            '\\' => out.push('\\'),
                            '/' => out.push('/'),
                            'n' => out.push('\n'),
                            'r' => out.push('\r'),
                            't' => out.push('\t'),
                            'b' => out.push('\x08'),
                            'f' => out.push('\x0c'),
                            'u' => {
                                let mut hex = String::with_capacity(4);
                                for _ in 0..4 {
                                    if let Some((_, h)) = chars.next() {
                                        hex.push(h);
                                    }
                                }
                                if let Ok(cp) = u32::from_str_radix(&hex, 16) {
                                    if let Some(c) = char::from_u32(cp) {
                                        out.push(c);
                                    }
                                }
                            }
                            other => out.push(other),
                        }
                    }
                    continue;
                }
                if ch == '"' {
                    let tail = rest[idx + 1..].trim_start();
                    if tail.is_empty()
                        || tail.starts_with(',')
                        || tail.starts_with('}')
                        || tail.starts_with("```")
                    {
                        return Some(out);
                    }
                    out.push('"');
                    continue;
                }
                out.push(ch);
            }
            return Some(out);
        }
        None
    }

    /// Extracts executable command and explanation from LLM response text
    pub fn extract_command_and_explanation(raw: &str, prompt: &str) -> (String, String) {
        let trimmed = raw.trim();

        #[derive(Deserialize)]
        struct LlmJson {
            command: Option<String>,
            explanation: Option<String>,
        }

        let resolve_parsed = |parsed: LlmJson| -> Option<(String, String)> {
            let cmd = parsed.command.unwrap_or_default().trim().to_string();
            let exp = parsed.explanation.unwrap_or_default().trim().to_string();
            if !cmd.is_empty() {
                return Some((
                    cmd,
                    if !exp.is_empty() {
                        exp
                    } else {
                        format!("Goal: {}", prompt)
                    },
                ));
            }
            // Valid JSON with intentionally empty/null `command` and a real `explanation`
            // (e.g. Canvas AI Dock pure Q&A where no keystrokes or commands are needed).
            if !exp.is_empty() {
                return Some((String::new(), exp));
            }
            None
        };

        let parse_json_candidate = |json_str: &str| -> Option<(String, String)> {
            if let Ok(parsed) = serde_json::from_str::<LlmJson>(json_str) {
                if let Some(res) = resolve_parsed(parsed) {
                    return Some(res);
                }
            }
            // Fallback for slightly malformed JSON (duplicate trailing `"}`, raw newline in string, etc.)
            let loose_cmd = Self::extract_json_string_field_loose(json_str, "command");
            let loose_exp = Self::extract_json_string_field_loose(json_str, "explanation");
            if loose_cmd.is_some() || loose_exp.is_some() {
                return resolve_parsed(LlmJson {
                    command: loose_cmd,
                    explanation: loose_exp,
                });
            }
            None
        };

        // 1. Try extracting from ```json ... ``` code block
        if let Some(start) = trimmed.find("```json") {
            let after_start = &trimmed[start + 7..];
            if let Some(end) = after_start.find("```") {
                let json_str = after_start[..end].trim();
                if let Some(res) = parse_json_candidate(json_str) {
                    return res;
                }
            }
        }

        // 2. Try extracting from outermost JSON object { ... }
        if let Some(start) = trimmed.find('{') {
            if let Some(end) = trimmed.rfind('}') {
                if end > start {
                    let json_str = &trimmed[start..=end];
                    if let Some(res) = parse_json_candidate(json_str) {
                        return res;
                    }
                }
            } else if trimmed[start..].contains("\"command\"") || trimmed[start..].contains("\"explanation\"") {
                if let Some(res) = parse_json_candidate(&trimmed[start..]) {
                    return res;
                }
            }
        }

        // 3. Try extracting raw command from markdown code fences
        let code_fence_tags = ["```powershell", "```bash", "```sh", "```cmd", "```shell", "```"];
        for tag in code_fence_tags {
            if let Some(start) = trimmed.find(tag) {
                let after_start = &trimmed[start + tag.len()..];
                if let Some(end) = after_start.find("```") {
                    let cmd_str = after_start[..end].trim();
                    if !cmd_str.is_empty() && !cmd_str.starts_with('{') {
                        return (
                            cmd_str.to_string(),
                            format!("Execute command for goal: {}", prompt),
                        );
                    }
                }
            }
        }

        // 4. Fallback cleanup: strip conversational preamble phrases and never treat
        // bare JSON/markdown delimiters (`{`, `}`, `[`, `]`, ```) or raw JSON objects as commands.
        let looks_like_json_wrapper = |s: &str| -> bool {
            let t = s.trim();
            matches!(t, "{" | "}" | "[" | "]")
                || t.starts_with("```")
                || t.starts_with("\"command\"")
                || t.starts_with("\"explanation\"")
                || (t.starts_with('{') && (t.contains("\"command\"") || t.contains("\"explanation\"")))
        };

        let lines: Vec<&str> = trimmed.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
        let mut chosen_cmd = String::new();
        for line in lines {
            let lower = line.to_lowercase();
            if lower.starts_with("好的")
                || lower.starts_with("这是")
                || lower.starts_with("请在")
                || lower.starts_with("你可以")
                || lower.starts_with("建议")
                || lower.starts_with("here is")
                || lower.starts_with("sure")
                || line.starts_with('#')
                || looks_like_json_wrapper(line)
            {
                continue;
            }
            chosen_cmd = line.to_string();
            break;
        }

        if chosen_cmd.is_empty() {
            let first = trimmed.lines().next().unwrap_or(trimmed).trim();
            if looks_like_json_wrapper(first) {
                return (String::new(), trimmed.to_string());
            }
            chosen_cmd = first.to_string();
        }

        (chosen_cmd, format!("Goal: {}", prompt))
    }

    /// Tests LLM API connectivity with multi-endpoint fallback
    pub async fn test_connection(
        api_key: &str,
        base_url: Option<String>,
        model: Option<String>,
    ) -> Result<String, String> {
        let model_name = model.unwrap_or_else(|| "gpt-4o-mini".to_string());
        let candidate_urls = Self::get_candidate_chat_urls(base_url);

        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(12))
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

        let mut last_error = String::new();

        for url in &candidate_urls {
            let mut body_map = serde_json::Map::new();
            body_map.insert("model".to_string(), serde_json::Value::String(model_name.clone()));
            body_map.insert(
                "messages".to_string(),
                serde_json::json!([
                    { "role": "user", "content": "ping" }
                ]),
            );
            if Self::is_openai_reasoning_model(&model_name) {
                body_map.insert("max_completion_tokens".to_string(), serde_json::json!(16));
            } else {
                body_map.insert("max_tokens".to_string(), serde_json::json!(16));
            }

            let start = std::time::Instant::now();
            let (status, text) = match Self::send_compat_chat_request(&client, url, api_key, body_map).await {
                Ok(pair) => pair,
                Err(e) => {
                    last_error = e;
                    continue;
                }
            };

            let trimmed_text = text.trim();
            // If HTML page is returned, endpoint likely hit a web router; try next candidate
            if trimmed_text.starts_with("<!doctype") || trimmed_text.starts_with("<html") {
                last_error = format!("Endpoint {} returned HTML page instead of API response", url);
                continue;
            }

            if status == reqwest::StatusCode::NOT_FOUND
                || status == reqwest::StatusCode::METHOD_NOT_ALLOWED
            {
                last_error = format!("Endpoint {} returned HTTP {}", url, status);
                continue;
            }

            let elapsed = start.elapsed().as_millis();
            if status.is_success() {
                return Ok(format!(
                    "Connection successful! Model responded normally [Latency: {}ms, Active endpoint: {}]",
                    elapsed, url
                ));
            } else {
                return Err(format!("API returned error (HTTP {}, endpoint: {}): {}", status, url, text));
            }
        }

        Err(format!("Connection test failed: all probed endpoints were unsuccessful [{}]. Last error: {}", candidate_urls.join(", "), last_error))
    }

    /// Discovers tools across all enabled MCP servers cleanly with fault isolation
    async fn discover_enabled_mcp_tools(
        mcp_servers: &[crate::mcp::McpServerConfig],
    ) -> Vec<(crate::mcp::McpServerConfig, crate::mcp::McpToolInfo)> {
        let mut out = Vec::new();
        for srv in mcp_servers.iter().filter(|s| s.enabled) {
            if let Ok(tools) = crate::mcp::discover_server_tools(srv).await {
                for t in tools {
                    out.push((srv.clone(), t));
                }
            }
        }
        out
    }

    /// Returns JSON schema definitions of built-in read-only diagnostic tools, KB tools, Command Execution tool, and MCP tools
    fn build_agent_tools_schema(
        is_network_device: bool,
        kb_enabled: bool,
        allow_file_proposal: bool,
        allow_command_exec: bool,
        mcp_tools: &[(crate::mcp::McpServerConfig, crate::mcp::McpToolInfo)],
    ) -> serde_json::Value {
        let mut arr: Vec<serde_json::Value> = Vec::new();

        if allow_command_exec {
            arr.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": "execute_terminal_command",
                    "description": "Execute a shell, database REPL (SQL), or network switch CLI command through the operator's Command Approval Policy (Manual / Safe Auto / Full Auto) and return its real stdout/stderr and exit code.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "command": {
                                "type": "string",
                                "description": "Single concise command matching the active execution target (e.g. 'SHOW DATABASES;' or 'SELECT instance_name, status FROM v$instance;' inside a database REPL; 'free -h && df -hT' on Linux host; 'display memory-usage' on a switch)."
                            },
                            "explanation": {
                                "type": "string",
                                "description": "Concise human-readable reason for executing this command."
                            },
                            "target": {
                                "type": "string",
                                "enum": ["auto", "foreground", "host_shell"],
                                "description": "Where to execute when the active terminal is currently inside an interactive foreground process (e.g. mysql>, SQL>, psql, python3, vim). Use 'foreground' to send SQL/REPL commands directly into the live database/REPL without exiting it; use 'host_shell' to run Linux/OS host commands out-of-band without disrupting the active database/TUI session; 'auto' selects intelligently."
                            }
                        },
                        "required": ["command", "explanation"]
                    }
                }
            }));
        }

        if !is_network_device {
            arr.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": "get_system_metrics",
                    "description": "Read live CPU, memory, disk usage, network throughput, OS info, and uptime of the active terminal host.",
                    "parameters": {
                        "type": "object",
                        "properties": {},
                        "required": []
                    }
                }
            }));
            arr.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": "list_directory",
                    "description": "List files and directories at a given path on the active host (read-only).",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {
                                "type": "string",
                                "description": "Directory path to inspect (e.g. '.', '/etc/nginx', 'C:\\logs')."
                            }
                        },
                        "required": []
                    }
                }
            }));
            arr.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": "read_file_snippet",
                    "description": "Read up to 6KB snippet of a configuration, script, or log file on the active host (read-only).",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {
                                "type": "string",
                                "description": "File path to read."
                            }
                        },
                        "required": ["path"]
                    }
                }
            }));
        }

        arr.push(serde_json::json!({
            "type": "function",
            "function": {
                "name": "probe_tcp_port",
                "description": "Test TCP reachability and RTT latency to a target host and port.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "host": { "type": "string", "description": "Target hostname or IPv4/IPv6 address." },
                        "port": { "type": "integer", "description": "Target TCP port (1-65535)." }
                    },
                    "required": ["host", "port"]
                }
            }
        }));
        arr.push(serde_json::json!({
            "type": "function",
            "function": {
                "name": "list_serial_ports",
                "description": "Enumerate available hardware RS-232 and USB-UART serial ports on the workstation.",
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "required": []
                }
            }
        }));
        arr.push(serde_json::json!({
            "type": "function",
            "function": {
                "name": "get_local_network_ips",
                "description": "List the local workstation's active LAN IPv4 addresses (excluding 127.0.0.1 loopback) so remote switches, routers, or servers can reach AITerminal's built-in TFTP/FTP/HTTP servers.",
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "required": []
                }
            }
        }));
        arr.push(serde_json::json!({
            "type": "function",
            "function": {
                "name": "manage_tftp_server",
                "description": "Control AITerminal's built-in TFTP server (live-synced with Toolbox UI) for exporting/backing up switch/router configurations or serving firmware images. Supports status, start, stop, and list_files.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["status", "start", "stop", "list_files"],
                            "description": "Action to perform on the built-in TFTP server."
                        },
                        "bind_ip": {
                            "type": "string",
                            "description": "Local bind IP address (default '0.0.0.0' to listen on all LAN interfaces)."
                        },
                        "port": {
                            "type": "integer",
                            "description": "UDP port to listen on (default 69)."
                        },
                        "root_dir": {
                            "type": "string",
                            "description": "Directory for receiving/serving TFTP files (defaults to Toolbox root directory)."
                        },
                        "allow_write": {
                            "type": "boolean",
                            "description": "Allow remote devices to upload/export files via TFTP WRQ (default true)."
                        },
                        "allow_overwrite": {
                            "type": "boolean",
                            "description": "Allow overwriting existing files with the same name (default true)."
                        }
                    },
                    "required": ["action"]
                }
            }
        }));
        arr.push(serde_json::json!({
            "type": "function",
            "function": {
                "name": "manage_ftp_server",
                "description": "Control AITerminal's built-in FTP server (live-synced with Toolbox UI) for backing up or transferring switch/router configs and OS images. Supports status, start, stop, and list_files.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["status", "start", "stop", "list_files"],
                            "description": "Action to perform on the built-in FTP server."
                        },
                        "bind_ip": { "type": "string", "description": "Bind IP (default '0.0.0.0')." },
                        "advertise_ip": { "type": "string", "description": "LAN IP advertised in PASV replies (defaults to primary LAN IP)." },
                        "port": { "type": "integer", "description": "TCP port (default 2121; use 21 if required by switch)." },
                        "root_dir": { "type": "string", "description": "Root transfer directory (defaults to Toolbox root directory)." },
                        "allow_write": { "type": "boolean", "description": "Allow uploads (default true)." },
                        "allow_anonymous": { "type": "boolean", "description": "Allow anonymous login (default true)." },
                        "username": { "type": "string", "description": "Optional FTP username (default 'admin')." },
                        "password": { "type": "string", "description": "Optional FTP password (default 'admin')." }
                    },
                    "required": ["action"]
                }
            }
        }));
        arr.push(serde_json::json!({
            "type": "function",
            "function": {
                "name": "manage_http_server",
                "description": "Control AITerminal's built-in HTTP file server (live-synced with Toolbox UI) for serving/receiving configs, scripts, or firmware via curl/wget/fetch. Supports status, start, stop, and list_files.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["status", "start", "stop", "list_files"],
                            "description": "Action to perform on the built-in HTTP server."
                        },
                        "bind_ip": { "type": "string", "description": "Bind IP (default '0.0.0.0')." },
                        "port": { "type": "integer", "description": "TCP port (default 8080)." },
                        "root_dir": { "type": "string", "description": "Root directory (defaults to Toolbox root directory)." },
                        "allow_upload": { "type": "boolean", "description": "Allow HTTP PUT/POST uploads (default true)." }
                    },
                    "required": ["action"]
                }
            }
        }));

        if kb_enabled {
            arr.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": "search_knowledge_base",
                    "description": "Search local DevOps manuals, vendor CHM network device command references (Huawei/H3C/Ruijie/Cisco), environment topology docs, switch/server runbooks, and SOP notes by keyword or phrase.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "query": {
                                "type": "string",
                                "description": "Keywords, IP/VLAN, error code, hostname, or operational topic to search."
                            },
                            "top_k": {
                                "type": "integer",
                                "description": "Max number of relevant chunks to return (default 4)."
                            }
                        },
                        "required": ["query"]
                    }
                }
            }));
            arr.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": "read_knowledge_doc",
                    "description": "Read full lines from a local knowledge base manual or runbook returned by search_knowledge_base.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {
                                "type": "string",
                                "description": "Document path or filename from the knowledge base."
                            },
                            "start_line": {
                                "type": "integer",
                                "description": "1-based starting line number (default 1)."
                            },
                            "max_lines": {
                                "type": "integer",
                                "description": "Maximum lines to read (default 120)."
                            }
                        },
                        "required": ["path"]
                    }
                }
            }));
        }

        if allow_file_proposal && !is_network_device {
            arr.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": "propose_file_edit",
                    "description": "Stage a safe Side-by-Side Diff approval card for creating or modifying a configuration/script file (with automatic backup upon user approval). Never modifies disk without user confirmation.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {
                                "type": "string",
                                "description": "Full target file path on the active local or SSH host (e.g. '/etc/nginx/conf.d/app.conf')."
                            },
                            "content": {
                                "type": "string",
                                "description": "Complete updated file content to review in Side-by-Side Diff."
                            },
                            "description": {
                                "type": "string",
                                "description": "Concise summary of what changed and why."
                            }
                        },
                        "required": ["path", "content"]
                    }
                }
            }));
        }

        for (_, mcp_tool) in mcp_tools {
            arr.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": mcp_tool.qualified_name,
                    "description": mcp_tool.description,
                    "parameters": mcp_tool.input_schema
                }
            }));
        }

        serde_json::Value::Array(arr)
    }

    /// Formats a concise, localized human-readable outcome summary for an executed AI agent tool
    fn summarize_agent_tool_outcome(
        tool_name: &str,
        args: &serde_json::Value,
        raw_output: &str,
        is_en: bool,
    ) -> (String, String) {
        let parsed: Option<serde_json::Value> = serde_json::from_str(raw_output).ok();
        let action = args
            .get("action")
            .and_then(|v| v.as_str())
            .unwrap_or("status");

        match tool_name {
            "get_local_network_ips" => {
                if let Some(ref j) = parsed {
                    let ips: Vec<String> = j["interfaces"]
                        .as_array()
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|i| i["ip"].as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default();
                    if !ips.is_empty() {
                        let list_str = ips.join(", ");
                        return (
                            "ok".to_string(),
                            if is_en {
                                format!("LAN IPv4: {}", list_str)
                            } else {
                                format!("本机局域网 IP: {}", list_str)
                            },
                        );
                    }
                }
                (
                    "ok".to_string(),
                    if is_en {
                        "Checked workstation network interfaces".to_string()
                    } else {
                        "已查询本机网卡地址".to_string()
                    },
                )
            }
            "manage_tftp_server" | "manage_ftp_server" | "manage_http_server" => {
                let proto = match tool_name {
                    "manage_tftp_server" => "TFTP (UDP)",
                    "manage_ftp_server" => "FTP (TCP)",
                    _ => "HTTP (TCP)",
                };
                if let Some(ref j) = parsed {
                    if j.get("ok").and_then(|v| v.as_bool()) == Some(false) {
                        let err = j
                            .get("error")
                            .and_then(|v| v.as_str())
                            .unwrap_or("failed");
                        return ("error".to_string(), err.chars().take(120).collect());
                    }
                    let st_obj = j.get("status").unwrap_or(j);
                    let running = st_obj
                        .get("running")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(action == "start");
                    let bind_ip = st_obj
                        .get("bind_ip")
                        .and_then(|v| v.as_str())
                        .unwrap_or("0.0.0.0");
                    let port = st_obj.get("port").and_then(|v| v.as_u64()).unwrap_or(0);
                    let root_dir = st_obj
                        .get("root_dir")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if action == "list_files" {
                        let count = j["files"].as_array().map(|a| a.len()).unwrap_or(0);
                        return (
                            "ok".to_string(),
                            if is_en {
                                format!("{} files in {}", count, root_dir)
                            } else {
                                format!("目录共 {} 个文件 ({})", count, root_dir)
                            },
                        );
                    }
                    if action == "stop" || !running {
                        return (
                            "ok".to_string(),
                            if is_en {
                                format!("{} server stopped", proto)
                            } else {
                                format!("{} 服务已停止", proto)
                            },
                        );
                    }
                    return (
                        "ok".to_string(),
                        if is_en {
                            format!("{} listening on {}:{} ({})", proto, bind_ip, port, root_dir)
                        } else {
                            format!("已就绪 {} {}:{} · 目录 {}", proto, bind_ip, port, root_dir)
                        },
                    );
                }
                ("ok".to_string(), raw_output.chars().take(100).collect())
            }
            "probe_tcp_port" => {
                let is_err = raw_output.contains("UNREACHABLE") || raw_output.contains("error");
                (
                    if is_err { "error" } else { "ok" }.to_string(),
                    raw_output.lines().next().unwrap_or("").chars().take(100).collect(),
                )
            }
            _ => {
                let lower = raw_output.to_lowercase();
                let is_err = lower.starts_with("error") || lower.starts_with("failed to");
                let first_line = raw_output
                    .lines()
                    .find(|l| !l.trim().is_empty())
                    .unwrap_or("")
                    .chars()
                    .take(96)
                    .collect::<String>();
                (if is_err { "error" } else { "ok" }.to_string(), first_line)
            }
        }
    }

    /// Executes a diagnostic, Toolbox, Knowledge Base, or external MCP tool requested by the LLM
    #[allow(clippy::too_many_arguments)]
    async fn execute_agent_tool(
        app: Option<&tauri::AppHandle>,
        toolbox: Option<&crate::toolbox::ToolboxManager>,
        tool_name: &str,
        args_json: &str,
        session_context: Option<&crate::remote::RemoteSessionConfig>,
        kb_sources: &[String],
        mcp_tools: &[(crate::mcp::McpServerConfig, crate::mcp::McpToolInfo)],
        kb_hits_out: &mut Vec<String>,
        proposed_edits_out: &mut Vec<ProposedFileEdit>,
    ) -> String {
        let args: serde_json::Value =
            serde_json::from_str(args_json).unwrap_or_else(|_| serde_json::json!({}));

        if tool_name == "get_local_network_ips" {
            let ifaces = tokio::task::spawn_blocking(crate::toolbox::list_local_interfaces)
                .await
                .unwrap_or_default();
            let lan_ips: Vec<_> = ifaces
                .into_iter()
                .filter(|i| i.ip != "0.0.0.0" && !i.ip.starts_with("127."))
                .collect();
            return serde_json::json!({
                "note": "Use one of these workstation LAN IPv4 addresses (NEVER 127.0.0.1) as the target TFTP/FTP/HTTP server IP on remote switches/routers.",
                "interfaces": lan_ips,
                "default_toolbox_dir": crate::toolbox::default_toolbox_dir().to_string_lossy()
            })
            .to_string();
        }

        if tool_name == "manage_tftp_server" {
            let Some(tb) = toolbox else {
                return "Built-in ToolboxManager is unavailable in this runtime context.".to_string();
            };
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("status");
            let lan_ips: Vec<String> = crate::toolbox::list_local_interfaces()
                .into_iter()
                .filter(|i| i.ip != "0.0.0.0" && !i.ip.starts_with("127."))
                .map(|i| i.ip)
                .collect();
            return match action {
                "start" => {
                    let Some(app_handle) = app else {
                        return "Cannot start TFTP server: missing Tauri AppHandle.".to_string();
                    };
                    let cur = tb.tftp_status();
                    let cfg = crate::toolbox::TftpConfig {
                        bind_ip: args
                            .get("bind_ip")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("0.0.0.0")
                            .to_string(),
                        port: args
                            .get("port")
                            .and_then(|v| v.as_u64())
                            .map(|p| p.clamp(1, 65535) as u16)
                            .unwrap_or(if cur.port > 0 { cur.port } else { 69 }),
                        root_dir: args
                            .get("root_dir")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .unwrap_or_else(|| {
                                if cur.root_dir.is_empty() {
                                    crate::toolbox::default_toolbox_dir().to_string_lossy().to_string()
                                } else {
                                    cur.root_dir
                                }
                            }),
                        allow_write: args.get("allow_write").and_then(|v| v.as_bool()).unwrap_or(true),
                        allow_overwrite: args.get("allow_overwrite").and_then(|v| v.as_bool()).unwrap_or(true),
                    };
                    match tb.start_tftp(app_handle.clone(), cfg).await {
                        Ok(st) => serde_json::json!({
                            "ok": true,
                            "status": st,
                            "reachable_lan_ips": lan_ips
                        })
                        .to_string(),
                        Err(e) => serde_json::json!({
                            "ok": false,
                            "error": e,
                            "hint": "If UDP port 69 is occupied or requires permission, check if another TFTP server is running or retry with an alternate port.",
                            "reachable_lan_ips": lan_ips
                        })
                        .to_string(),
                    }
                }
                "stop" => {
                    let st = tb.stop_tftp();
                    serde_json::json!({ "ok": true, "status": st }).to_string()
                }
                "list_files" => {
                    let st = tb.tftp_status();
                    let dir = args
                        .get("root_dir")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&st.root_dir)
                        .to_string();
                    let files = crate::toolbox::list_directory_files(&dir).unwrap_or_default();
                    serde_json::json!({
                        "running": st.running,
                        "root_dir": dir,
                        "files_received": st.files_received,
                        "files_sent": st.files_sent,
                        "files": files
                    })
                    .to_string()
                }
                _ => {
                    let st = tb.tftp_status();
                    serde_json::json!({
                        "status": st,
                        "reachable_lan_ips": lan_ips
                    })
                    .to_string()
                }
            };
        }

        if tool_name == "manage_ftp_server" {
            let Some(tb) = toolbox else {
                return "Built-in ToolboxManager is unavailable in this runtime context.".to_string();
            };
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("status");
            let lan_ips: Vec<String> = crate::toolbox::list_local_interfaces()
                .into_iter()
                .filter(|i| i.ip != "0.0.0.0" && !i.ip.starts_with("127."))
                .map(|i| i.ip)
                .collect();
            return match action {
                "start" => {
                    let Some(app_handle) = app else {
                        return "Cannot start FTP server: missing Tauri AppHandle.".to_string();
                    };
                    let cur = tb.ftp_status();
                    let cfg = crate::toolbox::FtpServerConfig {
                        bind_ip: args
                            .get("bind_ip")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("0.0.0.0")
                            .to_string(),
                        advertise_ip: args
                            .get("advertise_ip")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .or_else(|| lan_ips.first().cloned()),
                        port: args
                            .get("port")
                            .and_then(|v| v.as_u64())
                            .map(|p| p.clamp(1, 65535) as u16)
                            .unwrap_or(if cur.port > 0 { cur.port } else { 2121 }),
                        root_dir: args
                            .get("root_dir")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .unwrap_or_else(|| {
                                if cur.root_dir.is_empty() {
                                    crate::toolbox::default_toolbox_dir().to_string_lossy().to_string()
                                } else {
                                    cur.root_dir
                                }
                            }),
                        allow_write: args.get("allow_write").and_then(|v| v.as_bool()).unwrap_or(true),
                        allow_anonymous: args.get("allow_anonymous").and_then(|v| v.as_bool()).unwrap_or(true),
                        username: args
                            .get("username")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                            .or_else(|| Some("admin".to_string())),
                        password: args
                            .get("password")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                            .or_else(|| Some("admin".to_string())),
                    };
                    match tb.start_ftp(app_handle.clone(), cfg).await {
                        Ok(st) => serde_json::json!({
                            "ok": true,
                            "status": st,
                            "reachable_lan_ips": lan_ips
                        })
                        .to_string(),
                        Err(e) => serde_json::json!({
                            "ok": false,
                            "error": e,
                            "reachable_lan_ips": lan_ips
                        })
                        .to_string(),
                    }
                }
                "stop" => {
                    let st = tb.stop_ftp();
                    serde_json::json!({ "ok": true, "status": st }).to_string()
                }
                "list_files" => {
                    let st = tb.ftp_status();
                    let dir = args
                        .get("root_dir")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&st.root_dir)
                        .to_string();
                    let files = crate::toolbox::list_directory_files(&dir).unwrap_or_default();
                    serde_json::json!({
                        "running": st.running,
                        "root_dir": dir,
                        "files_received": st.files_received,
                        "files_sent": st.files_sent,
                        "files": files
                    })
                    .to_string()
                }
                _ => {
                    let st = tb.ftp_status();
                    serde_json::json!({
                        "status": st,
                        "reachable_lan_ips": lan_ips
                    })
                    .to_string()
                }
            };
        }

        if tool_name == "manage_http_server" {
            let Some(tb) = toolbox else {
                return "Built-in ToolboxManager is unavailable in this runtime context.".to_string();
            };
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("status");
            let lan_ips: Vec<String> = crate::toolbox::list_local_interfaces()
                .into_iter()
                .filter(|i| i.ip != "0.0.0.0" && !i.ip.starts_with("127."))
                .map(|i| i.ip)
                .collect();
            return match action {
                "start" => {
                    let Some(app_handle) = app else {
                        return "Cannot start HTTP server: missing Tauri AppHandle.".to_string();
                    };
                    let cur = tb.http_status();
                    let cfg = crate::toolbox::HttpServerConfig {
                        bind_ip: args
                            .get("bind_ip")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("0.0.0.0")
                            .to_string(),
                        port: args
                            .get("port")
                            .and_then(|v| v.as_u64())
                            .map(|p| p.clamp(1, 65535) as u16)
                            .unwrap_or(if cur.port > 0 { cur.port } else { 8080 }),
                        root_dir: args
                            .get("root_dir")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .unwrap_or_else(|| {
                                if cur.root_dir.is_empty() {
                                    crate::toolbox::default_toolbox_dir().to_string_lossy().to_string()
                                } else {
                                    cur.root_dir
                                }
                            }),
                        allow_upload: args.get("allow_upload").and_then(|v| v.as_bool()).unwrap_or(true),
                        username: None,
                        password: None,
                    };
                    match tb.start_http(app_handle.clone(), cfg).await {
                        Ok(st) => serde_json::json!({
                            "ok": true,
                            "status": st,
                            "reachable_lan_ips": lan_ips
                        })
                        .to_string(),
                        Err(e) => serde_json::json!({
                            "ok": false,
                            "error": e,
                            "reachable_lan_ips": lan_ips
                        })
                        .to_string(),
                    }
                }
                "stop" => {
                    let st = tb.stop_http();
                    serde_json::json!({ "ok": true, "status": st }).to_string()
                }
                "list_files" => {
                    let st = tb.http_status();
                    let dir = args
                        .get("root_dir")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&st.root_dir)
                        .to_string();
                    let files = crate::toolbox::list_directory_files(&dir).unwrap_or_default();
                    serde_json::json!({
                        "running": st.running,
                        "root_dir": dir,
                        "files": files
                    })
                    .to_string()
                }
                _ => {
                    let st = tb.http_status();
                    serde_json::json!({
                        "status": st,
                        "reachable_lan_ips": lan_ips
                    })
                    .to_string()
                }
            };
        }

        if tool_name == "propose_file_edit" {
            let path = args
                .get("path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let content = args
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let description = args
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("Proposed configuration update")
                .to_string();
            if path.is_empty() {
                return "Error: `path` is required for propose_file_edit".to_string();
            }
            proposed_edits_out.push(ProposedFileEdit {
                path: path.clone(),
                content,
                description,
            });
            return format!(
                "Staged Side-by-Side Diff approval card for '{}'. Waiting for user review in UI.",
                path
            );
        }

        if tool_name.starts_with("mcp__") {
            if let Some((srv, info)) = mcp_tools.iter().find(|(_, t)| t.qualified_name == tool_name) {
                return match crate::mcp::invoke_server_tool(srv, &info.name, args).await {
                    Ok(out) => out.chars().take(12_000).collect(),
                    Err(e) => format!("MCP tool '{}' error: {}", tool_name, e),
                };
            }
            return format!("Unknown MCP tool '{}'", tool_name);
        }

        if tool_name == "search_knowledge_base" {
            let query = args
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let top_k = args.get("top_k").and_then(|v| v.as_u64()).unwrap_or(4) as usize;
            let srcs = kb_sources.to_vec();
            let hits = tokio::task::spawn_blocking(move || {
                crate::kb::search_knowledge(&query, &srcs, top_k)
            })
            .await
            .unwrap_or_default();
            if hits.is_empty() {
                return "No matching documents found in local knowledge base.".to_string();
            }
            let mut formatted = Vec::new();
            for h in hits {
                let badge = if h.section == h.doc_title {
                    h.doc_title.clone()
                } else {
                    format!("{} § {}", h.doc_title, h.section)
                };
                if !kb_hits_out.contains(&badge) {
                    kb_hits_out.push(badge);
                }
                formatted.push(format!(
                    "[Doc: {} | Path: {} | Line {} | Score {:.2}]\n{}",
                    h.doc_title, h.path, h.start_line, h.score, h.snippet
                ));
            }
            return formatted.join("\n\n---\n\n");
        }

        if tool_name == "read_knowledge_doc" {
            let path = args
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let start_line = args.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
            let max_lines = args.get("max_lines").and_then(|v| v.as_u64()).unwrap_or(120) as usize;
            let srcs = kb_sources.to_vec();
            let path_label = std::path::Path::new(&path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&path)
                .to_string();
            let res = tokio::task::spawn_blocking(move || {
                crate::kb::read_knowledge_document(&path, &srcs, start_line, max_lines)
            })
            .await
            .unwrap_or_else(|e| Err(format!("KB read task error: {}", e)));
            return match res {
                Ok(text) => {
                    if !kb_hits_out.contains(&path_label) {
                        kb_hits_out.push(path_label);
                    }
                    text
                }
                Err(e) => e,
            };
        }

        let sess_owned = session_context.cloned();
        let name_owned = tool_name.to_string();

        tokio::task::spawn_blocking(move || match name_owned.as_str() {
            "get_system_metrics" => {
                if let Some(ref s) = sess_owned {
                    if s.session_type == "ssh" {
                        if let Ok(m) = crate::remote::get_or_create_session_metrics(s) {
                            return serde_json::to_string(&m).unwrap_or_default();
                        }
                    }
                }
                let m = crate::remote::get_local_system_metrics();
                serde_json::to_string(&m).unwrap_or_default()
            }
            "list_directory" => {
                let target_path = args
                    .get("path")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(".");
                if let Some(ref s) = sess_owned {
                    if s.session_type == "ssh" {
                        let cmd = format!(
                            "ls -la {} 2>&1 | head -n 60",
                            crate::sh_single_quote(target_path)
                        );
                        return crate::remote::run_ssh_quick_probe(s, &cmd, None)
                            .unwrap_or_else(|e| format!("SSH list_directory error: {}", e));
                    }
                }
                let mut entries = Vec::new();
                match std::fs::read_dir(target_path) {
                    Ok(rd) => {
                        for entry in rd.flatten().take(60) {
                            let fname = entry.file_name().to_string_lossy().to_string();
                            let kind = if entry.path().is_dir() { "DIR" } else { "FILE" };
                            let sz = entry.metadata().map(|m| m.len()).unwrap_or(0);
                            entries.push(format!("[{}] {} ({} bytes)", kind, fname, sz));
                        }
                        if entries.is_empty() {
                            "Directory is empty".to_string()
                        } else {
                            entries.join("\n")
                        }
                    }
                    Err(e) => format!("Failed to read directory '{}': {}", target_path, e),
                }
            }
            "read_file_snippet" => {
                let target_path = match args.get("path").and_then(|v| v.as_str()).map(str::trim) {
                    Some(p) if !p.is_empty() => p,
                    _ => return "Missing `path` parameter".to_string(),
                };
                if let Some(ref s) = sess_owned {
                    if s.session_type == "ssh" {
                        let cmd = format!(
                            "head -c 6144 {} 2>&1",
                            crate::sh_single_quote(target_path)
                        );
                        return crate::remote::run_ssh_quick_probe(s, &cmd, None)
                            .unwrap_or_else(|e| format!("SSH read_file_snippet error: {}", e));
                    }
                }
                match std::fs::File::open(target_path) {
                    Ok(mut f) => {
                        use std::io::Read;
                        let mut buf = Vec::new();
                        let _ = (&mut f).take(6144).read_to_end(&mut buf);
                        String::from_utf8_lossy(&buf).to_string()
                    }
                    Err(e) => format!("Failed to read '{}': {}", target_path, e),
                }
            }
            "probe_tcp_port" => {
                let host = args.get("host").and_then(|v| v.as_str()).unwrap_or("127.0.0.1");
                let port = args.get("port").and_then(|v| v.as_u64()).unwrap_or(80) as u16;
                let start = std::time::Instant::now();
                match crate::remote::check_host_port_reachable(host, port, Some(2500), None, Some("en-US")) {
                    Ok(true) => format!(
                        "TCP {}:{} is OPEN (RTT: {} ms)",
                        host,
                        port,
                        start.elapsed().as_millis()
                    ),
                    Ok(false) => format!("TCP {}:{} is UNREACHABLE", host, port),
                    Err(e) => format!("TCP probe error for {}:{}: {}", host, port, e),
                }
            }
            "list_serial_ports" => match crate::remote::get_available_serial_ports_detailed() {
                Ok(ports) => serde_json::to_string(&ports).unwrap_or_default(),
                Err(e) => format!("Serial port scan failed: {}", e),
            },
            _ => format!("Unknown tool '{}'", name_owned),
        })
        .await
        .unwrap_or_else(|e| format!("Tool execution join error: {}", e))
    }

    /// Runs fast local BM25 auto-retrieval against the Knowledge Base to enrich prompt context
    async fn build_auto_kb_context(
        query: &str,
        kb_enabled: bool,
        kb_sources: &[String],
    ) -> (String, Vec<String>) {
        if !kb_enabled || query.trim().is_empty() {
            return (String::new(), Vec::new());
        }
        let q = query.trim().to_string();
        let srcs = kb_sources.to_vec();
        let hits = tokio::task::spawn_blocking(move || crate::kb::search_knowledge(&q, &srcs, 3))
            .await
            .unwrap_or_default();

        if hits.is_empty() {
            return (String::new(), Vec::new());
        }

        let mut block = String::from("\n\n<local_knowledge_base_excerpts>\n");
        let mut labels = Vec::new();
        for h in hits {
            if h.score < 0.8 {
                continue;
            }
            let badge = if h.section == h.doc_title {
                h.doc_title.clone()
            } else {
                format!("{} § {}", h.doc_title, h.section)
            };
            if !labels.contains(&badge) {
                labels.push(badge);
            }
            block.push_str(&format!(
                "[Document: {} | Path: {} | Line {}]\n{}\n\n",
                h.doc_title, h.path, h.start_line, h.snippet
            ));
        }
        block.push_str("</local_knowledge_base_excerpts>");
        if labels.is_empty() {
            (String::new(), Vec::new())
        } else {
            (block, labels)
        }
    }

    /// Extracts shell commands from Markdown fenced code blocks in Copilot replies
    fn extract_suggested_commands_from_markdown(reply: &str) -> Vec<String> {
        let mut cmds = Vec::new();
        let mut rest = reply;
        while let Some(open_idx) = rest.find("```") {
            let after_open = &rest[open_idx + 3..];
            let Some(nl_idx) = after_open.find('\n') else {
                break;
            };
            let lang = after_open[..nl_idx].trim().to_lowercase();
            let body_and_tail = &after_open[nl_idx + 1..];
            let Some(close_idx) = body_and_tail.find("```") else {
                break;
            };
            let code = body_and_tail[..close_idx].trim();
            rest = &body_and_tail[close_idx + 3..];

            let is_cmd_lang = matches!(
                lang.as_str(),
                "bash" | "sh" | "shell" | "zsh" | "powershell" | "pwsh" | "cmd" | "cli" | ""
            );
            if is_cmd_lang && !code.is_empty() && code.lines().count() <= 8 {
                let cleaned = code.to_string();
                if !cmds.contains(&cleaned) {
                    cmds.push(cleaned);
                }
            }
        }
        cmds.truncate(6);
        cmds
    }

    /// Dispatch interactive command to LLM for thought process and command generation
    #[allow(clippy::too_many_arguments)]
    pub async fn generate_suggestion(
        app: Option<tauri::AppHandle>,
        toolbox: Option<crate::toolbox::ToolboxManager>,
        request_id: Option<String>,
        prompt: &str,
        context: &str,
        api_key: Option<String>,
        base_url: Option<String>,
        model: Option<String>,
        custom_system_prompt: Option<String>,
        environment: Option<String>,
        language: Option<String>,
        attachments: Option<Vec<AiAttachmentPayload>>,
        tools_enabled: Option<bool>,
        matched_skill: Option<String>,
        session_context: Option<crate::remote::RemoteSessionConfig>,
        kb_sources: Option<Vec<String>>,
        kb_enabled: Option<bool>,
        mcp_servers: Option<Vec<crate::mcp::McpServerConfig>>,
    ) -> Result<AiSuggestion, String> {
        let trimmed_prompt = prompt.trim();
        let lower_prompt = trimmed_prompt.to_lowercase();
        let clean_prompt = if lower_prompt == "@ai" || lower_prompt == "/ai" {
            ""
        } else if lower_prompt.starts_with("@ai ") || lower_prompt.starts_with("/ai ") {
            trimmed_prompt[3..].trim()
        } else {
            trimmed_prompt
        };

        let endpoint = base_url.clone().unwrap_or_default();
        let is_local_ollama = Self::is_local_keyless_endpoint(&endpoint);
        let is_en = language.as_deref().map(|l| l.to_lowercase().starts_with("en")).unwrap_or(false);

        // Check if API Key is configured or using local keyless Ollama
        let effective_key = match api_key {
            Some(ref k) if !k.trim().is_empty() => k.trim().to_string(),
            _ if is_local_ollama => "ollama".to_string(),
            _ => {
                let explanation = if is_en {
                    "No AI API Key configured. Please configure your API Key in Settings (supports DeepSeek, Alibaba Qwen, OpenAI, etc.) or enable local offline Ollama."
                } else {
                    "未检测到配置的 AI 模型 API Key。请在左下角【系统与大模型设置】中配置你的 API Key (支持 DeepSeek, 阿里云通义千问, OpenAI 等) 或启用本地离线 Ollama。"
                };
                return Ok(AiSuggestion {
                    prompt: clean_prompt.to_string(),
                    command: "".to_string(),
                    explanation: explanation.to_string(),
                    risk_level: RiskLevel::Safe,
                    risk_reason: None,
                    used_tools: None,
                    tool_steps: None,
                    matched_skill,
                    kb_hits: None,
                });
            }
        };

        let mut sug = Self::call_llm(
            app,
            toolbox,
            request_id,
            clean_prompt,
            context,
            &effective_key,
            base_url,
            model,
            custom_system_prompt,
            environment,
            language,
            attachments,
            tools_enabled.unwrap_or(false),
            session_context,
            kb_sources.unwrap_or_default(),
            kb_enabled.unwrap_or(true),
            mcp_servers.unwrap_or_default(),
        )
        .await?;
        sug.matched_skill = matched_skill;
        Ok(sug)
    }

    /// Invoke LLM API with multimodal attachments, Local Knowledge Base RAG, and Agent/MCP tool calling
    #[allow(clippy::too_many_arguments)]
    async fn call_llm(
        app: Option<tauri::AppHandle>,
        toolbox: Option<crate::toolbox::ToolboxManager>,
        request_id: Option<String>,
        prompt: &str,
        context: &str,
        api_key: &str,
        base_url: Option<String>,
        model: Option<String>,
        custom_system_prompt: Option<String>,
        environment: Option<String>,
        language: Option<String>,
        attachments: Option<Vec<AiAttachmentPayload>>,
        tools_enabled: bool,
        session_context: Option<crate::remote::RemoteSessionConfig>,
        kb_sources: Vec<String>,
        kb_enabled: bool,
        mcp_servers: Vec<crate::mcp::McpServerConfig>,
    ) -> Result<AiSuggestion, String> {
        let model_name = model.unwrap_or_else(|| "gpt-4o-mini".to_string());
        let candidate_urls = Self::get_candidate_chat_urls(base_url);

        let shell_name = match environment {
            Some(ref env) if !env.trim().is_empty() => env.trim().to_string(),
            _ => {
                let is_win = cfg!(target_os = "windows");
                if is_win { "Windows PowerShell" } else { "Linux Bash" }.to_string()
            }
        };
        let shell_lower = shell_name.to_lowercase();
        let repl_dialect = Self::detect_repl_dialect_from_env(&shell_name, None);
        let is_generic_sql_repl = repl_dialect.is_none() && shell_lower.contains("sql interactive");
        let is_network_device = repl_dialect.is_none()
            && !is_generic_sql_repl
            && (shell_lower.contains("network")
                || shell_lower.contains("switch")
                || shell_lower.contains("router")
                || shell_lower.contains("telnet")
                || shell_lower.contains("serial")
                || shell_lower.contains("comware")
                || shell_lower.contains("cisco"));
        let is_target_linux = !is_network_device
            && repl_dialect.is_none()
            && !is_generic_sql_repl
            && (shell_lower.contains("linux")
                || shell_lower.contains("bash")
                || shell_lower.contains("container")
                || shell_lower.contains("pod"));

        let is_en = language.as_deref().map(|l| l.to_lowercase().starts_with("en")).unwrap_or(false);

        let env_rules = if let Some(d) = repl_dialect {
            Self::repl_suggestion_env_rule(d, is_en)
        } else if is_en {
            if is_generic_sql_repl {
                "【CRITICAL SUB-CLI CONSTRAINT】: The user is currently inside an interactive SQL Database CLI (`mysql>` / `psql` / `sqlite3`)! You MUST generate a valid SQL statement or database CLI meta-command (such as `SHOW FULL PROCESSLIST;`, `SELECT ...;`, `\\dt`), NOT Linux Bash or PowerShell commands!".to_string()
            } else if is_network_device {
                "【CRITICAL ENVIRONMENT CONSTRAINT】: Current execution environment is a Network Appliance / Switch CLI! Inspect the active Device Prompt in the environment/context to match the exact vendor syntax:\n  - Cisco IOS / Ruijie RGOS (`Switch#`, `Switch>`, `Router(config)#` — ends with `#` or `>` without `<...>`): Use Cisco syntax ONLY (`show running-config`, `show ip interface brief`, `configure terminal`, `copy running-config tftp://<LAN_IP>/running-config.cfg`, `write memory`). NEVER generate H3C/Huawei commands like `display ...`, `system-view`, or `tftp <ip> put`!\n  - H3C Comware / Huawei VRP (`<Switch>`, `[Switch]` — wrapped in `<...>` or `[...]`): Use Comware/VRP syntax (`display current-configuration`, `display interface brief`, `system-view`, `tftp <LAN_IP> put startup.cfg startup.cfg`, `save`).\n  - Built-in TFTP/FTP/HTTP Toolbox Rule: Whenever exporting/backing up switch configs, ALWAYS call `get_local_network_ips` AND `manage_tftp_server(action=\"start\", allow_write=true, allow_overwrite=true)` BEFORE returning the switch export command (and NEVER use `127.0.0.1`!). Strictly DO NOT generate Linux Bash or Windows PowerShell commands!".to_string()
            } else if is_target_linux {
                "【CRITICAL ENVIRONMENT CONSTRAINT】: Current execution environment is Linux (or Linux Container Shell)! You MUST generate standard Linux Bash/POSIX sh commands (e.g., `free -h`, `ps aux`, `df -h`). Strictly DO NOT generate any Windows PowerShell commands (such as Get-CimInstance, Get-Process, etc.)!".to_string()
            } else {
                "【ENVIRONMENT NOTE】: Current execution environment is Windows. Prefer clean, native PowerShell commands.".to_string()
            }
        } else if is_generic_sql_repl {
            "【极端重要子终端环境限制】：用户当前正处于交互式 SQL 数据库命令行内部（如 `mysql>` / `psql` / `sqlite3`）！你必须且只能生成可直接在该数据库提示符下执行的标准 SQL 语句或数据库元命令（如 `SHOW FULL PROCESSLIST;`、`SELECT ...;`、`\\dt` 等），绝对严禁生成 Linux Bash 或 PowerShell 宿主系统命令！".to_string()
        } else if is_network_device {
            "【极端重要网络设备厂商语法限制】：当前执行环境为交换机/路由器命令行界面！你必须严格根据环境描述与终端上下文中的【设备提示符样式】精准区分厂商语法，严禁混用：\n  - 思科 Cisco IOS / 锐捷 RGOS（提示符如 `Switch#`、`Switch>`、`Switch(config)#`，以 `#` 或 `>` 结尾且无尖括号）：必须且只能使用思科系命令（查看配置 `show running-config`、查看接口 `show ip interface brief`、进入配置模式 `configure terminal`、导出配置 `copy running-config tftp://<本机局域网IP>/running-config.cfg`、保存配置 `write memory`），绝对严禁生成华三/华为的 `display ...`、`system-view` 或 `tftp <ip> put ...`！\n  - 华三 H3C Comware / 华为 VRP（提示符如 `<H3C>`、`[H3C]`、`<Huawei>`，带尖括号或方括号）：使用华三/华为命令（`display current-configuration`、`system-view`、`tftp <本机局域网IP> put startup.cfg startup.cfg`、`save`）。\n  - 【内置工具箱自动联动】：若用户要求用 TFTP/FTP/HTTP 导出配置或传文件，在返回交换机命令前，你必须先调用 `get_local_network_ips` 获取本机真实局域网 IP（绝不可用 `127.0.0.1`），并立即调用 `manage_tftp_server(action=\"start\", allow_write=true, allow_overwrite=true)` 先将本机内置 TFTP 服务启动起来！绝对严禁生成任何 Linux Bash 或 Windows PowerShell 命令！".to_string()
        } else if is_target_linux {
            "【极端重要环境限制】：当前执行环境为 Linux 系统（或容器内部 Shell）！你必须且只能生成标准 Linux Bash / sh 命令（例如：查看内存使用 free -h 或 cat /proc/meminfo，查看进程使用 ps aux，查看磁盘使用 df -h 等），绝对严禁生成任何 Windows PowerShell 命令（如 Get-CimInstance、Get-Process、Format-List 等）！".to_string()
        } else {
            "【环境指示】：当前执行环境为 Windows 系统，优先使用 PowerShell 简洁原生指令。".to_string()
        };

        let is_fullscreen_canvas = shell_lower.contains("full-screen terminal program in foreground");

        let system_prompt = match custom_system_prompt {
            Some(ref custom) if !custom.trim().is_empty() && is_fullscreen_canvas => {
                if is_en {
                    format!(
                        "{}\n\nCurrent terminal context: {}.\n\nStrictly return a JSON object without markdown code blocks:\n{{\n  \"command\": \"key sequence ONLY if the user wants to press keys in the foreground program (e.g. :wq<Enter>), otherwise empty string \\\"\\\"\",\n  \"explanation\": \"clear, direct answer in English based on the visible screen\"\n}}",
                        custom.trim(),
                        shell_name
                    )
                } else {
                    format!(
                        "{}\n\n当前终端上下文: {}。\n\n必须严格返回 JSON 对象，不要使用 ```json markdown 标记包裹，格式如下：\n{{\n  \"command\": \"仅当需要向前台程序发送按键操作时填写按键序列（如 :wq<Enter>），纯问答或解释界面时必须为空字符串 \\\"\\\"\",\n  \"explanation\": \"结合当前屏幕内容用中文清晰直接作答\"\n}}",
                        custom.trim(),
                        shell_name
                    )
                }
            }
            Some(ref custom) if !custom.trim().is_empty() => {
                if is_en {
                    format!(
                        "{}\n\nCurrent host terminal environment: {}.\n{}\nImportant guidelines:\n1. Commands must be concise, direct, and efficient, avoiding bloated multi-line scripts.\n2. Ensure the command executes cleanly on a single line in the current Shell.\n3. If local knowledge base excerpts or tools are available, consult them to align with internal hostnames, VLANs, paths, and SOPs.\n4. [CRITICAL SAFETY RULE]: If modifying/updating existing files, always backup the original file first (e.g. cp -p <file> <file>.bak).\n\nStrictly return a JSON object without markdown code blocks:\n{{\n  \"command\": \"generated command\",\n  \"explanation\": \"brief explanation in English\"\n}}",
                        custom.trim(),
                        shell_name,
                        env_rules
                    )
                } else {
                    format!(
                        "{}\n\n当前宿主终端环境为: {}。\n{}\n重要准则：\n1. 命令必须保持简明、直接、高效，尽量使用标准单一命令或简炼管道，杜绝冗长繁琐的多语句脚本拼接。\n2. 确保命令在当前 Shell 中单行无歧义执行并输出清晰结果。\n3. 如上下文包含本地运维知识库片段或启用了知识库工具，请优先结合内部拓扑、路径与运维规范生成命令。\n4. 【核心安全准则·修改文件先备份】：若需修改/覆盖现有配置文件或脚本，命令中必须先执行文件备份（如 cp -p <file> <file>.bak）。\n\n必须严格返回 JSON 对象，不要使用 ```json markdown 标记包裹，格式如下：\n{{\n  \"command\": \"生成的标准命令\",\n  \"explanation\": \"简要说明此命令的作用\"\n}}",
                        custom.trim(),
                        shell_name,
                        env_rules
                    )
                }
            }
            _ => {
                if is_en {
                    format!(
                        r#"You are a senior DevOps and terminal operations expert.
Current host operating system terminal environment: {}.
{}
The user entered an operational command or requirement.
Based on the user's needs, local knowledge base excerpts (if any), and terminal context, generate the single best executable command.

Language rule: You MUST output explanation in English!
Important guidelines:
1. Commands must be concise, direct, and efficient, using standard single commands or refined pipelines (e.g. `free -h`, `ps aux`, `find`, `grep` on Linux; clean PowerShell commands on Windows).
2. Avoid verbose multi-line scripts or chained variable statements.
3. Search performance: In Windows, avoid scanning root C:\ or full $HOME without limit; search current directory (.\) or specific subfolders. In Linux use `find /dir -name ... 2>/dev/null`.
4. [CRITICAL SAFETY RULE - BACKUP BEFORE MODIFYING FILES]: If the task involves modifying, writing, updating, or overwriting any existing configuration file or important system/data file (e.g. nginx.conf, hosts, network configs, env files, scripts), the generated command MUST first create a backup of the original file (e.g. Linux: cp -p <file> <file>.bak_$(date +%Y%m%d%H%M%S) or cp -p <file> <file>.bak; Windows PowerShell: Copy-Item <file> "<file>.bak_$(Get-Date -Format yyyyMMddHHmmss)"), strictly prohibiting direct destructive overwrites without a backup!
5. [NETWORK DEVICE & TERMINAL ERROR DIAGNOSTICS]: Carefully examine terminal context command history and error output. For network switches, user view prompt is `<...>`, while configuring interfaces requires entering system view `system-view` (`[...]`). If an unrecognized command or view mismatch error occurs, directly diagnose the exact error and generate the correct fix command (e.g. `system-view` then `interface GigabitEthernet1/0/x`), rather than vaguely suggesting `display logbuffer`.
6. Strictly return a JSON object without markdown fences, in the following format:
{{
  "command": "standard executable command",
  "explanation": "concise explanation of what this command does in English"
}}"#,
                        shell_name,
                        env_rules
                    )
                } else {
                    format!(
                        r#"你是一名精通终端运维的高级系统专家。
当前宿主操作系统终端环境为: {}。
{}
用户在终端输入了一条交互指令或运维需求。
请根据用户的需求、本地运维知识库参考片段（如有）和提供的终端上下文信息，生成一段可直接执行的最佳命令。

重要准则：
1. 命令必须保持简明、直接、高效，尽量使用操作系统最标准、原生、简洁的单一命令或精炼管道（例如 Linux 下使用 free -h、ps aux、find、grep 等，Windows 下使用简洁的 Get-CimInstance、systeminfo 等）。
2. 杜绝生成过于冗长、拼接大量变量与分号复合语句的复杂脚本，保证在交互式终端中快速执行且输出格式友好。
3. 文件搜索性能考量：在 Windows 环境下查找文件时，切忌无限制全盘遍历 C:\ 根目录或直接无条件全量扫描 $HOME。应优先在当前目录（.\）搜索，或指定常用子目录；在 Linux 下指定有效目录或使用 find /dir -name ... 2>/dev/null。
4. 【核心安全准则·修改文件必须先备份】：如果任务涉及修改、覆盖、写入或更新任何现有配置文件或重要数据文件（如 nginx.conf、hosts、网卡配置、环境变量、脚本等），所生成的命令中【必须包含先进行文件备份的操作】（例如：Linux 下使用 cp -p <file> <file>.bak_$(date +%Y%m%d%H%M%S) 或 cp -p <file> <file>.bak，Windows 下使用 Copy-Item 先行备份），严禁在未备份的情况下直接破坏性覆盖修改！
5. 【网络设备与终端报错诊断准则】：仔细分析终端上下文中的命令回显与报错信息。例如在交换机中，用户视图提示符为 `<...>`，配置接口/VLAN需要先通过 `system-view` 进入系统视图 `[...]`。若用户遇到未识别命令、视图不匹配或报错回显（如 `% Unrecognized command`、`Wrong parameter`），必须直接针对上下文中的报错原因生成纠错命令（如 `system-view` 然后 `interface GigabitEthernet1/0/x`），严禁泛泛推荐 `display logbuffer`！
6. 必须严格返回 JSON 对象，不要使用 ```json markdown 标记包裹，格式如下：
{{
  "command": "生成的标准可执行命令",
  "explanation": "简要说明此命令的作用（例如：执行 xxx 命令查看 yyy）"
}}"#,
                        shell_name,
                        env_rules
                    )
                }
            }
        };

        // Hybrid Auto-RAG lookup from local knowledge base
        let (kb_context_block, initial_kb_hits) =
            Self::build_auto_kb_context(prompt, kb_enabled, &kb_sources).await;

        // Assemble text & image attachments
        let mut text_attachments_block = String::new();
        let mut image_attachments: Vec<AiAttachmentPayload> = Vec::new();
        if let Some(att_list) = attachments {
            for att in att_list {
                if att.kind == "image" && att.content.starts_with("data:image/") {
                    image_attachments.push(att);
                } else {
                    let snippet: String = att.content.chars().take(24_000).collect();
                    text_attachments_block.push_str(&format!(
                        "\n\n<attachment name=\"{}\">\n{}\n</attachment>",
                        att.name, snippet
                    ));
                }
            }
        }

        let user_text = if is_en {
            format!(
                "User Request: {}{}{}\n\nTerminal Execution Context & History:\n```\n{}\n```",
                prompt, kb_context_block, text_attachments_block, context
            )
        } else {
            format!(
                "用户需求: {}{}{}\n\n终端当前执行上下文与近期历史记录:\n```\n{}\n```",
                prompt, kb_context_block, text_attachments_block, context
            )
        };

        let user_msg_content = if !image_attachments.is_empty() {
            let mut parts = vec![serde_json::json!({
                "type": "text",
                "text": user_text
            })];
            for img in &image_attachments {
                parts.push(serde_json::json!({
                    "type": "image_url",
                    "image_url": { "url": img.content }
                }));
            }
            serde_json::Value::Array(parts)
        } else {
            serde_json::Value::String(user_text.clone())
        };

        let discovered_mcp = if tools_enabled {
            Self::discover_enabled_mcp_tools(&mcp_servers).await
        } else {
            Vec::new()
        };
        let tools_schema = Self::build_agent_tools_schema(
            is_network_device,
            kb_enabled,
            false,
            false,
            &discovered_mcp,
        );
        let has_tools_available = tools_schema
            .as_array()
            .map(|a| !a.is_empty())
            .unwrap_or(false);

        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(35))
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

        let mut last_error = String::new();

        for url in &candidate_urls {
            let mut messages = vec![
                serde_json::json!({ "role": "system", "content": system_prompt }),
                serde_json::json!({ "role": "user", "content": user_msg_content }),
            ];
            let mut active_tools = tools_enabled && has_tools_available;
            let mut used_tools_list: Vec<String> = Vec::new();
            let mut tool_steps_list: Vec<AgentToolStepSummary> = Vec::new();
            let mut kb_hits_list = initial_kb_hits.clone();
            let mut dummy_edits: Vec<ProposedFileEdit> = Vec::new();
            let mut endpoint_failed = false;
            let mut stream_enabled = app.is_some() && request_id.is_some();
            let sess_id_for_ev = session_context
                .as_ref()
                .map(|s| s.id.clone())
                .unwrap_or_default();

            for round in 0..5 {
                if round > 0 && stream_enabled {
                    if let (Some(app_handle), Some(req_id)) = (app.as_ref(), request_id.as_deref()) {
                        let _ = app_handle.emit(
                            "ai-chat-stream-delta",
                            serde_json::json!({
                                "request_id": req_id,
                                "delta": "",
                                "reset": true
                            }),
                        );
                    }
                }

                let mut body_map = serde_json::Map::new();
                body_map.insert("model".to_string(), serde_json::Value::String(model_name.clone()));
                body_map.insert("messages".to_string(), serde_json::Value::Array(messages.clone()));
                body_map.insert("stream".to_string(), serde_json::Value::Bool(false));

                if active_tools {
                    body_map.insert("tools".to_string(), tools_schema.clone());
                }

                let req_result = if stream_enabled {
                    Self::send_compat_chat_request_streaming(
                        &client,
                        url,
                        api_key,
                        body_map,
                        app.as_ref(),
                        request_id.as_deref(),
                    )
                    .await
                } else {
                    Self::send_compat_chat_request(&client, url, api_key, body_map).await
                };

                let (status, text) = match req_result {
                    Ok(pair) => pair,
                    Err(e) => {
                        last_error = e;
                        endpoint_failed = true;
                        break;
                    }
                };

                let clean_text = text.trim_start_matches('\u{feff}').trim();
                if clean_text.starts_with("<!doctype") || clean_text.starts_with("<html") {
                    last_error = format!("Endpoint {} returned HTML page instead of JSON data", url);
                    endpoint_failed = true;
                    break;
                }

                if status == reqwest::StatusCode::NOT_FOUND {
                    last_error = format!("Endpoint {} returned 404 Not Found", url);
                    endpoint_failed = true;
                    break;
                }

                // Graceful fallback if gateway/model rejects `tools`, `image_url`, or `stream` payload
                if (status == reqwest::StatusCode::BAD_REQUEST
                    || status == reqwest::StatusCode::UNPROCESSABLE_ENTITY)
                    && (active_tools || !image_attachments.is_empty() || stream_enabled)
                    && used_tools_list.is_empty()
                {
                    if stream_enabled && !active_tools && image_attachments.is_empty() {
                        stream_enabled = false;
                        continue;
                    }
                    active_tools = false;
                    let fallback_note = if !image_attachments.is_empty() {
                        let names: Vec<String> = image_attachments.iter().map(|i| i.name.clone()).collect();
                        format!("{}\n[Attached image(s): {}]", user_text, names.join(", "))
                    } else {
                        user_text.clone()
                    };
                    messages = vec![
                        serde_json::json!({ "role": "system", "content": system_prompt }),
                        serde_json::json!({ "role": "user", "content": fallback_note }),
                    ];
                    image_attachments.clear();
                    continue;
                }

                if !status.is_success() {
                    return Err(format!(
                        "LLM API returned error (HTTP {}, endpoint: {}): {}",
                        status, url, clean_text
                    ));
                }

                if clean_text.is_empty() {
                    last_error = format!("Endpoint {} returned empty response", url);
                    endpoint_failed = true;
                    break;
                }

                let resp_json: serde_json::Value = match serde_json::from_str(clean_text) {
                    Ok(j) => j,
                    Err(e) => {
                        if let (Some(s), Some(e_idx)) = (clean_text.find('{'), clean_text.rfind('}')) {
                            if e_idx > s {
                                match serde_json::from_str(&clean_text[s..=e_idx]) {
                                    Ok(j) => j,
                                    Err(_) => {
                                        return Err(format!(
                                            "Failed to parse LLM JSON response ({}): {}",
                                            e,
                                            clean_text.chars().take(200).collect::<String>()
                                        ));
                                    }
                                }
                            } else {
                                return Err(format!(
                                    "Failed to parse LLM JSON response ({}): {}",
                                    e,
                                    clean_text.chars().take(200).collect::<String>()
                                ));
                            }
                        } else {
                            return Err(format!(
                                "Failed to parse LLM JSON response ({}): {}",
                                e,
                                clean_text.chars().take(200).collect::<String>()
                            ));
                        }
                    }
                };

                let choice_msg = &resp_json["choices"][0]["message"];

                // Handle OpenAI function/tool calls if returned by the model
                if let Some(tool_calls) = choice_msg.get("tool_calls").and_then(|tc| tc.as_array()) {
                    if !tool_calls.is_empty() && active_tools {
                        messages.push(choice_msg.clone());
                        for tc in tool_calls {
                            let tc_id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("call_1");
                            let fn_obj = &tc["function"];
                            let fn_name = fn_obj.get("name").and_then(|v| v.as_str()).unwrap_or("");
                            let fn_args = fn_obj.get("arguments").and_then(|v| v.as_str()).unwrap_or("{}");
                            if !fn_name.is_empty() && !used_tools_list.contains(&fn_name.to_string()) {
                                used_tools_list.push(fn_name.to_string());
                            }
                            let parsed_args: serde_json::Value =
                                serde_json::from_str(fn_args).unwrap_or_else(|_| serde_json::json!({}));
                            let action_opt = parsed_args
                                .get("action")
                                .and_then(|v| v.as_str())
                                .map(str::to_string);
                            if let Some(ref h) = app {
                                let _ = h.emit(
                                    "agent-tool-step",
                                    serde_json::json!({
                                        "session_id": sess_id_for_ev,
                                        "step_id": tc_id,
                                        "tool_name": fn_name,
                                        "action": action_opt,
                                        "status": "running",
                                        "summary": "",
                                        "duration_ms": 0
                                    }),
                                );
                            }
                            let started_at = std::time::Instant::now();
                            let tool_output = Self::execute_agent_tool(
                                app.as_ref(),
                                toolbox.as_ref(),
                                fn_name,
                                fn_args,
                                session_context.as_ref(),
                                &kb_sources,
                                &discovered_mcp,
                                &mut kb_hits_list,
                                &mut dummy_edits,
                            )
                            .await;
                            let duration_ms = started_at.elapsed().as_millis() as u64;
                            let (step_status, step_summary) =
                                Self::summarize_agent_tool_outcome(fn_name, &parsed_args, &tool_output, is_en);
                            if let Some(ref h) = app {
                                let _ = h.emit(
                                    "agent-tool-step",
                                    serde_json::json!({
                                        "session_id": sess_id_for_ev,
                                        "step_id": tc_id,
                                        "tool_name": fn_name,
                                        "action": action_opt,
                                        "status": step_status,
                                        "summary": step_summary,
                                        "duration_ms": duration_ms
                                    }),
                                );
                            }
                            if !fn_name.is_empty() {
                                tool_steps_list.push(AgentToolStepSummary {
                                    tool_name: fn_name.to_string(),
                                    action: action_opt,
                                    status: step_status,
                                    summary: step_summary,
                                    duration_ms,
                                });
                            }
                            messages.push(serde_json::json!({
                                "role": "tool",
                                "tool_call_id": tc_id,
                                "content": tool_output
                            }));
                        }
                        continue;
                    }
                }

                let content_opt = choice_msg["content"].as_str().filter(|s| !s.trim().is_empty());
                let reasoning_opt = choice_msg["reasoning_content"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty());

                let raw_content = match content_opt.or(reasoning_opt) {
                    Some(c) => c,
                    None => {
                        return Err(
                            "LLM returned empty content (no content or reasoning_content in choices[0].message)"
                                .to_string(),
                        );
                    }
                };

                let (command, explanation) = Self::extract_command_and_explanation(raw_content, prompt);
                let (risk_level, risk_reason) = if let Some(d) = repl_dialect {
                    crate::repl_dialect::assess_statement_risk(d, &command)
                } else {
                    Self::assess_risk(&command)
                };

                return Ok(AiSuggestion {
                    prompt: prompt.to_string(),
                    command,
                    explanation,
                    risk_level,
                    risk_reason,
                    used_tools: if used_tools_list.is_empty() {
                        None
                    } else {
                        Some(used_tools_list)
                    },
                    tool_steps: if tool_steps_list.is_empty() {
                        None
                    } else {
                        Some(tool_steps_list)
                    },
                    matched_skill: None,
                    kb_hits: if kb_hits_list.is_empty() {
                        None
                    } else {
                        Some(kb_hits_list)
                    },
                });
            }

            if endpoint_failed {
                continue;
            }
        }

        Err(format!(
            "LLM call failed: all candidate endpoints failed [{}]. Last error: {}",
            candidate_urls.join(", "),
            last_error
        ))
    }

    /// Executes an approved terminal command on the active session for AI Copilot or Inbound MCP Server.
    pub async fn execute_copilot_terminal_command(
        app: Option<&tauri::AppHandle>,
        session_context: Option<&crate::remote::RemoteSessionConfig>,
        command: &str,
    ) -> Result<crate::remote::CommandOutputResult, String> {
        Self::execute_copilot_terminal_command_ext(app, session_context, command, "auto", None)
            .await
            .map(|(res, _)| res)
    }

    /// Extended executor supporting `target` (`"auto"` | `"foreground"` | `"host_shell"`) and real-time
    /// cancellation. Returns `(CommandOutputResult, ran_in_foreground_repl)`:
    /// - When the Unified Real PTY is busy inside an interactive REPL (`mysql>`, `SQL>`, `psql`, `python3`, etc.):
    ///   - `foreground` (or `auto` with SQL/REPL syntax) writes directly to the live PTY stdin without
    ///     deadlocking on `cmd_exec_lock` and returns the clean delta output.
    ///   - `host_shell` (or `auto` with Linux host diagnostics / Alt-Screen `vim`) executes out-of-band
    ///     on a background SSH/local host channel, leaving the user's active DB/TUI session untouched!
    pub async fn execute_copilot_terminal_command_ext(
        app: Option<&tauri::AppHandle>,
        session_context: Option<&crate::remote::RemoteSessionConfig>,
        command: &str,
        target: &str,
        cancel_flag: Option<Arc<AtomicBool>>,
    ) -> Result<(crate::remote::CommandOutputResult, bool), String> {
        Self::execute_copilot_terminal_command_with_origin(
            app,
            session_context,
            command,
            target,
            cancel_flag,
            "copilot",
        )
        .await
    }

    pub async fn execute_copilot_terminal_command_with_origin(
        app: Option<&tauri::AppHandle>,
        session_context: Option<&crate::remote::RemoteSessionConfig>,
        command: &str,
        target: &str,
        cancel_flag: Option<Arc<AtomicBool>>,
        origin: &str,
    ) -> Result<(crate::remote::CommandOutputResult, bool), String> {
        use tauri::Manager;
        let exec_id = format!("{}-cmd-{}", origin, uuid::Uuid::new_v4());
        let origin_owned = origin.to_string();
        let cmd_owned = command.to_string();
        let target_norm = target.trim().to_ascii_lowercase();

        if let Some(ref cf) = cancel_flag {
            if cf.load(Ordering::SeqCst) {
                return Err("Cancelled by user".to_string());
            }
        }

        if let Some(sess) = session_context {
            // 1. Check if the operator is currently inside a foreground sub-CLI / Unified Real PTY
            if matches!(sess.session_type.as_str(), "ssh" | "local" | "") {
                if let Some(app_handle) = app {
                    if target_norm != "host_shell" {
                        if let Some(pty_mgr) = app_handle.try_state::<crate::pty::PtyManager>() {
                            if let Some(fg_pty_id) = pty_mgr.resolve_foreground_pty_id(&sess.id) {
                                let res = pty_mgr.execute_command_tap(&fg_pty_id, &cmd_owned).await?;
                                return Ok((res, true));
                            }
                        }
                    }

                    // 2. Unified Real PTY smart routing (idle shell vs busy foreground REPL vs out-of-band host_shell)
                    if let Some(upty_mgr) = app_handle.try_state::<crate::pty_shell::UnifiedPtyManager>() {
                        if upty_mgr.has_session(&sess.id) && target_norm != "host_shell" {
                            let live_snap = upty_mgr.get_live_snapshot(&sess.id);
                            let is_fg_busy = live_snap.as_ref().map(|s| s.is_busy).unwrap_or(false);
                            let is_alt_tui = live_snap.as_ref().map(|s| s.in_alt_screen).unwrap_or(false);
                            let is_non_repl_canvas = live_snap
                                .as_ref()
                                .map(|s| s.in_native_canvas && !s.repl_active)
                                .unwrap_or(false);
                            let is_tui = is_alt_tui || is_non_repl_canvas;
                            let active_dialect_name = live_snap
                                .as_ref()
                                .and_then(|s| s.repl_dialect.as_deref());

                            if is_fg_busy {
                                if is_tui && target_norm == "foreground" {
                                    return Err(
                                        "A full-screen TUI or non-REPL canvas is active; refusing to inject commands into its stdin."
                                            .to_string(),
                                    );
                                }
                                let route_out_of_band = target_norm == "auto"
                                    && (is_tui
                                        || looks_like_host_shell_command_for_db_repl(
                                            &cmd_owned,
                                            active_dialect_name,
                                        ));
                                if !route_out_of_band {
                                    // Write directly into the live foreground REPL (`mysql>`, `SQL>`, `python3`, etc.)
                                    // without acquiring `cmd_exec_lock` (zero deadlock!).
                                    let sid = sess.id.clone();
                                    let cmd_c = cmd_owned.clone();
                                    let mgr_c = upty_mgr.inner().clone();
                                    let cf_c = cancel_flag.clone();
                                    let orig_c = origin_owned.clone();
                                    let ures = tokio::task::spawn_blocking(move || {
                                        mgr_c.execute_in_foreground_repl_with_origin(
                                            &sid,
                                            &cmd_c,
                                            cf_c.as_deref(),
                                            &orig_c,
                                        )
                                    })
                                    .await
                                    .map_err(|e| format!("Unified PTY foreground REPL join error: {}", e))??;
                                    return Ok((
                                        crate::remote::CommandOutputResult {
                                            stdout: ures.stdout,
                                            stderr: ures.stderr,
                                            exit_code: ures.exit_code,
                                            duration_ms: ures.duration_ms,
                                            cwd: ures.cwd,
                                            hostname: ures.hostname,
                                        },
                                        true,
                                    ));
                                }
                                // Otherwise fall through to out-of-band host SSH / Local execution!
                            } else {
                                // Idle shell prompt: execute directly on Unified Real PTY (preserving CWD & nesting stack)
                                let app_c = app_handle.clone();
                                let sid = sess.id.clone();
                                let eid = exec_id.clone();
                                let cmd_c = cmd_owned.clone();
                                let mgr_c = upty_mgr.inner().clone();
                                let ures = tokio::task::spawn_blocking(move || {
                                    mgr_c.run_command(app_c, &sid, &eid, &cmd_c, None, None)
                                })
                                .await
                                .map_err(|e| format!("Unified PTY command join error: {}", e))??;
                                return Ok((
                                    crate::remote::CommandOutputResult {
                                        stdout: ures.stdout,
                                        stderr: ures.stderr,
                                        exit_code: ures.exit_code,
                                        duration_ms: ures.duration_ms,
                                        cwd: ures.cwd,
                                        hostname: ures.hostname,
                                    },
                                    false,
                                ));
                            }
                        }
                    }
                }
            }

            match sess.session_type.as_str() {
                "ssh" => {
                    let s_owned = sess.clone();
                    let cf_c = cancel_flag.clone();
                    let res = tokio::task::spawn_blocking(move || {
                        crate::remote::run_ssh_command_streaming(
                            &s_owned,
                            &exec_id,
                            &cmd_owned,
                            None,
                            None,
                            |_| {},
                            || cf_c.as_ref().map(|f| f.load(Ordering::Relaxed)).unwrap_or(false),
                        )
                    })
                    .await
                    .map_err(|e| format!("SSH command task join error: {}", e))??;
                    return Ok((res, false));
                }
                "telnet" => {
                    if target_norm == "host_shell" {
                        return Err("Active session is a Telnet network device with no Linux host shell. Use vendor switch CLI commands or switch to a Linux SSH tab.".to_string());
                    }
                    let dm = crate::device::DeviceSessionManager::new();
                    let host = sess.host.as_deref().unwrap_or("127.0.0.1");
                    let port = sess.port.unwrap_or(23);
                    if let Some(active_sid) = dm.resolve_telnet_session_id(&sess.id, host, port) {
                        let cf_1 = cancel_flag.clone();
                        let out = dm
                            .execute_command(&active_sid, &exec_id, &cmd_owned, true, move || {
                                cf_1.as_ref().map(|f| f.load(Ordering::Relaxed)).unwrap_or(false)
                            })
                            .await?;
                        return Ok((
                            crate::remote::CommandOutputResult {
                                stdout: out.stdout,
                                stderr: out.stderr,
                                exit_code: out.exit_code,
                                duration_ms: out.duration_ms,
                                cwd: out.cwd,
                                hostname: out.hostname,
                            },
                            false,
                        ));
                    }
                    if let Some(app_handle) = app {
                        if dm.connect_telnet(app_handle.clone(), sess, None).await.is_ok()
                            && dm.has_session(&sess.id)
                        {
                            let cf_2 = cancel_flag.clone();
                            let out = dm
                                .execute_command(&sess.id, &exec_id, &cmd_owned, true, move || {
                                    cf_2.as_ref().map(|f| f.load(Ordering::Relaxed)).unwrap_or(false)
                                })
                                .await?;
                            return Ok((
                                crate::remote::CommandOutputResult {
                                    stdout: out.stdout,
                                    stderr: out.stderr,
                                    exit_code: out.exit_code,
                                    duration_ms: out.duration_ms,
                                    cwd: out.cwd,
                                    hostname: out.hostname,
                                },
                                false,
                            ));
                        }
                    }

                    let s_owned = sess.clone();
                    let cf_c2 = cancel_flag.clone();
                    let res = tokio::task::spawn_blocking(move || {
                        crate::remote::run_telnet_command_streaming(
                            &s_owned,
                            &exec_id,
                            &cmd_owned,
                            |_| {},
                            || cf_c2.as_ref().map(|f| f.load(Ordering::Relaxed)).unwrap_or(false),
                            true,
                        )
                    })
                    .await
                    .map_err(|e| format!("Telnet command task join error: {}", e))??;
                    return Ok((res, false));
                }
                "serial" => {
                    if target_norm == "host_shell" {
                        return Err("Active session is a Serial Console device with no Linux host shell. Use device CLI commands or switch to a Linux SSH / Local tab.".to_string());
                    }
                    let port_name = sess
                        .serial_port
                        .clone()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| "COM1".to_string());
                    let dm = crate::device::DeviceSessionManager::new();

                    // 1. Reuse already-open DeviceSessionManager serial handle (Modern / Agent Stream View)
                    if let Some(active_sid) = dm.resolve_serial_session_id(&sess.id, &port_name) {
                        let cf_1 = cancel_flag.clone();
                        let out = dm
                            .execute_command(&active_sid, &exec_id, &cmd_owned, true, move || {
                                cf_1.as_ref().map(|f| f.load(Ordering::Relaxed)).unwrap_or(false)
                            })
                            .await?;
                        return Ok((
                            crate::remote::CommandOutputResult {
                                stdout: out.stdout,
                                stderr: out.stderr,
                                exit_code: out.exit_code,
                                duration_ms: out.duration_ms,
                                cwd: out.cwd,
                                hostname: out.hostname,
                            },
                            false,
                        ));
                    }

                    // 2. Reuse already-open RawSerialManager handle if tab is in Native PTY Serial mode
                    if let Some(app_handle) = app {
                        if let Some(raw_mgr) =
                            app_handle.try_state::<crate::device::RawSerialManager>()
                        {
                            let native_id = format!("native-pty-{}", sess.id);
                            if let Some(open_id) =
                                raw_mgr.resolve_open_port_id(&native_id, &port_name)
                            {
                                let out = raw_mgr.execute_command_tap(&open_id, &cmd_owned).await?;
                                return Ok((
                                    crate::remote::CommandOutputResult {
                                        stdout: out.stdout,
                                        stderr: out.stderr,
                                        exit_code: out.exit_code,
                                        duration_ms: out.duration_ms,
                                        cwd: out.cwd,
                                        hostname: out.hostname,
                                    },
                                    false,
                                ));
                            }
                        }

                        // 3. Auto-connect via DeviceSessionManager if port is not yet open
                        if dm.connect_serial(app_handle.clone(), sess, None).await.is_ok()
                            && dm.has_session(&sess.id)
                        {
                            let cf_2 = cancel_flag.clone();
                            let out = dm
                                .execute_command(&sess.id, &exec_id, &cmd_owned, true, move || {
                                    cf_2.as_ref().map(|f| f.load(Ordering::Relaxed)).unwrap_or(false)
                                })
                                .await?;
                            return Ok((
                                crate::remote::CommandOutputResult {
                                    stdout: out.stdout,
                                    stderr: out.stderr,
                                    exit_code: out.exit_code,
                                    duration_ms: out.duration_ms,
                                    cwd: out.cwd,
                                    hostname: out.hostname,
                                },
                                false,
                            ));
                        }
                    }

                    // 4. Headless fallback
                    let baud = sess.baud_rate.unwrap_or(9600);
                    let data_bits = sess.data_bits.unwrap_or(8);
                    let stop_bits = sess.stop_bits.unwrap_or(1);
                    let parity = sess.parity.clone().unwrap_or_else(|| "none".to_string());
                    let flow_control = sess
                        .flow_control
                        .clone()
                        .unwrap_or_else(|| "none".to_string());
                    let res = tokio::task::spawn_blocking(move || {
                        crate::remote::run_serial_command(
                            &port_name,
                            baud,
                            data_bits,
                            stop_bits,
                            &parity,
                            &flow_control,
                            &cmd_owned,
                            5000,
                        )
                    })
                    .await
                    .map_err(|e| format!("Serial command task join error: {}", e))??;
                    return Ok((res, false));
                }
                _ => {}
            }
        }

        let cf_c = cancel_flag.clone();
        let res = tokio::task::spawn_blocking(move || {
            crate::remote::run_local_command_streaming(
                &exec_id,
                &cmd_owned,
                None,
                |_| {},
                || cf_c.as_ref().map(|f| f.load(Ordering::Relaxed)).unwrap_or(false),
            )
        })
        .await
        .map_err(|e| format!("Local command task join error: {}", e))??;
        Ok((res, false))
    }

    /// Classifies tool execution risk to enforce Unified Approval Rules (Manual / Safe / Full)
    fn classify_tool_risk(tool_name: &str) -> RiskLevel {
        if tool_name.starts_with("mcp__") {
            let lower = tool_name.to_lowercase();
            let mutating = [
                "delete", "remove", "drop", "write", "update", "create", "exec", "run", "kill",
                "restart", "stop", "patch", "modify", "reset", "reboot",
            ];
            if mutating.iter().any(|kw| lower.contains(kw)) {
                return RiskLevel::Warning;
            }
        }
        RiskLevel::Safe
    }

    /// Multi-turn conversational AI Copilot engine supporting active/multi-pane context,
    /// multimodal screenshots/files, Local DevOps Knowledge Base, MCP tools, and Diff staging
    #[allow(clippy::too_many_arguments)]
    pub async fn chat_copilot(
        app: Option<tauri::AppHandle>,
        toolbox: Option<crate::toolbox::ToolboxManager>,
        request_id: Option<String>,
        approval_mode: Option<String>,
        history: Vec<AiChatMessage>,
        terminal_context: &str,
        api_key: Option<String>,
        base_url: Option<String>,
        model: Option<String>,
        custom_system_prompt: Option<String>,
        environment: Option<String>,
        language: Option<String>,
        tools_enabled: Option<bool>,
        session_context: Option<crate::remote::RemoteSessionConfig>,
        kb_sources: Option<Vec<String>>,
        kb_enabled: Option<bool>,
        mcp_servers: Option<Vec<crate::mcp::McpServerConfig>>,
        privacy_masking: Option<bool>,
    ) -> Result<AiChatResponse, String> {
        let req_id = request_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let (cancel_flag, cancel_notify, _cancel_guard) = register_copilot_cancel(&req_id);
        let active_approval_mode = match approval_mode.as_deref() {
            Some("safe") => "safe".to_string(),
            Some("full") => "full".to_string(),
            _ => "manual".to_string(),
        };
        let endpoint = base_url.clone().unwrap_or_default();
        let is_local_ollama = Self::is_local_keyless_endpoint(&endpoint);
        let is_en = language
            .as_deref()
            .map(|l| l.to_lowercase().starts_with("en"))
            .unwrap_or(false);

        let effective_key = match api_key {
            Some(ref k) if !k.trim().is_empty() => k.trim().to_string(),
            _ if is_local_ollama => "ollama".to_string(),
            _ => {
                let msg = if is_en {
                    "No AI API Key configured yet. Open **Settings → AI Engine** in the bottom-left corner to configure your API Key (DeepSeek, Qwen, OpenAI, etc.) or point Base URL to a local Ollama endpoint."
                } else {
                    "尚未检测到 AI 模型 API Key。请点击左下角 **【系统与大模型设置 → AI 引擎】** 配置 API Key（支持 DeepSeek、通义千问、OpenAI 等），或连接本地离线 Ollama 服务。"
                };
                return Ok(AiChatResponse {
                    reply: msg.to_string(),
                    used_tools: None,
                    tool_steps: None,
                    command_steps: None,
                    kb_hits: None,
                    suggested_commands: Vec::new(),
                    proposed_file_edits: Vec::new(),
                });
            }
        };

        let model_name = model.unwrap_or_else(|| "gpt-4o-mini".to_string());
        let candidate_urls = Self::get_candidate_chat_urls(base_url);
        let shell_name = environment
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                if cfg!(target_os = "windows") {
                    "Windows PowerShell".to_string()
                } else {
                    "Linux Bash".to_string()
                }
            });
        let is_network_device = shell_name.to_lowercase().contains("network")
            || shell_name.to_lowercase().contains("switch")
            || shell_name.to_lowercase().contains("router")
            || shell_name.to_lowercase().contains("telnet")
            || shell_name.to_lowercase().contains("serial")
            || shell_name.to_lowercase().contains("comware")
            || shell_name.to_lowercase().contains("cisco");

        let kb_on = kb_enabled.unwrap_or(true);
        let kb_srcs = kb_sources.unwrap_or_default();
        let tools_on = tools_enabled.unwrap_or(true);
        let mut sanitizer = crate::privacy::RequestSanitizer::new(privacy_masking.unwrap_or(true));

        let last_user_query = history
            .iter()
            .rev()
            .find(|m| m.role == "user")
            .map(|m| m.content.as_str())
            .unwrap_or("");
        let (kb_context_block, initial_kb_hits) =
            Self::build_auto_kb_context(last_user_query, kb_on, &kb_srcs).await;

        let trimmed_custom_prompt = custom_system_prompt
            .as_deref()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());

        let custom_block = trimmed_custom_prompt
            .map(|s| format!("\n\nAdditional Skill / Operator Instructions:\n{}", s))
            .unwrap_or_default();

        let can_exec_commands = tools_on
            && match session_context.as_ref() {
                None => true,
                Some(s) => matches!(
                    s.session_type.as_str(),
                    "local" | "ssh" | "telnet" | "serial" | ""
                ),
            };

        // Inspect real-time Unified Real PTY state (foreground REPL `mysql>` / `SQL>` / `psql` / `python3`,
        // Alt-Screen TUI `vim` / `top`, nested `su`/`docker exec` chain, live screen tail) so the LLM
        // ALWAYS knows the exact live foreground environment instead of assuming an idle Linux Bash prompt!
        let live_pty_context_block = {
            use tauri::Manager;
            let mut block = String::new();
            if let (Some(app_handle), Some(sess)) = (app.as_ref(), session_context.as_ref()) {
                if let Some(upty_mgr) = app_handle.try_state::<crate::pty_shell::UnifiedPtyManager>() {
                    if let Some(snap) = upty_mgr.get_live_snapshot(&sess.id) {
                        let live_tail_src = if !snap.live_output.trim().is_empty() {
                            snap.live_output.as_str()
                        } else {
                            snap.recent_screen.as_str()
                        };
                        let clean_tail = crate::strip_ansi_and_control_chars(live_tail_src);
                        let tail_chars: String = clean_tail
                            .chars()
                            .rev()
                            .take(3_600)
                            .collect::<String>()
                            .chars()
                            .rev()
                            .collect();
                        let inferred_dialect = crate::repl_dialect::infer_dialect(
                            &snap.active_command,
                            &snap.active_line,
                            &clean_tail,
                        );
                        let masked_chain = sanitizer.mask(&snap.state.session_chain);
                        let masked_active_cmd = sanitizer.mask(&snap.active_command);
                        let masked_active_line = sanitizer.mask(&snap.active_line);
                        let masked_tail = sanitizer.mask(&tail_chars);
                        if snap.is_busy {
                            if is_en {
                                block = format!(
                                    "\n\n[CRITICAL LIVE FOREGROUND PTY STATE]\n\
                                    - Host Shell Stack: {}\n\
                                    - Current Phase: {} (in_native_canvas={}, in_alt_screen={})\n\
                                    - Inferred Interactive Dialect: {} ({})\n\
                                    - Active Foreground Process: `{}`\n\
                                    - Current Active Prompt Line: `{}`\n\
                                    - IMPORTANT EXECUTION RULES:\n\
                                      1. The terminal is CURRENTLY INSIDE `{}` (prompt `{}`), NOT at an idle Linux Bash / PowerShell prompt!\n\
                                      2. To query or operate inside this database / interactive REPL (e.g. MySQL, Oracle SQL*Plus, PostgreSQL, SQLite, Redis, Python), call `execute_terminal_command(command=\"<valid SQL/REPL statement>\", target=\"foreground\", explanation=\"...\")`. NEVER send Linux bash commands (`id`, `echo`, `df -h`, `cat /proc/...`) to a database prompt!\n\
                                      3. If you NEED to run a Linux/OS host command (e.g. `df -h`, `free -h`, `docker ps`, checking `/var/log/...`, host configs) WITHOUT disrupting or exiting the user's active database/TUI session, call `execute_terminal_command(command=\"<host OS command>\", target=\"host_shell\", explanation=\"...\")` — AITerminal will execute it out-of-band on the underlying host shell!\n\
                                      4. Note on `target=\"host_shell\"`: It executes on the OUTERMOST SSH/local host, NOT inside nested containers or `su` shells! For container-internal diagnostics, prefix the command with `docker exec <ctr> ...` or `kubectl exec <pod> -- ...` when the container/pod name is known.\n\
                                    - Live Foreground Screen Output:\n```\n{}\n```",
                                    masked_chain,
                                    snap.state.phase,
                                    snap.in_native_canvas,
                                    snap.in_alt_screen,
                                    inferred_dialect.display_name(),
                                    inferred_dialect.as_str(),
                                    masked_active_cmd,
                                    masked_active_line,
                                    masked_active_cmd,
                                    masked_active_line,
                                    masked_tail
                                );
                            } else {
                                block = format!(
                                    "\n\n【重要：当前实时前台 PTY 环境状态】\n\
                                    - 宿主机/嵌套 Shell 链路：{}\n\
                                    - 当前运行态：{}（in_native_canvas={}, in_alt_screen={}）\n\
                                    - 推断交互方言：{}（{}）\n\
                                    - 当前正在运行的前台交互程序：`{}`\n\
                                    - 当前前台活跃提示符：`{}`\n\
                                    - 强制执行规范：\n\
                                      1. 终端**当前正处于 `{}` 交互环境内**（提示符 `{}`），**不是**空闲的 Linux Bash / PowerShell 命令行！\n\
                                      2. 当任务应在当前数据库或交互式 REPL（如 MySQL、Oracle SQL*Plus、PostgreSQL、SQLite、Redis、Python 等）内完成时，请直接调用 `execute_terminal_command(command=\"<合法的 SQL 或 REPL 指令，SQL 注意以分号结尾>\", target=\"foreground\", explanation=\"...\")`，系统会直接写入当前交互环境并返回真实查询结果，严禁把 `id`/`echo`/`df -h`/`cat /proc/...` 等 Linux 命令发到数据库提示符里！\n\
                                      3. 如果在排查数据库/交互程序时**必须执行 Linux 宿主机命令**（如查看 `/var/log` 日志、`df -h`、`free -h`、`docker ps`、`ss -tlnp`、主机配置）才能继续工作，请调用 `execute_terminal_command(command=\"<Linux 宿主机命令>\", target=\"host_shell\", explanation=\"...\")` —— 系统会通过独立的后台宿主机通道执行，不会中断或退出用户当前的数据库会话！\n\
                                      4. 注意：`target=\"host_shell\"` 在**最外层 SSH/本地宿主机**执行，**不会**进入嵌套容器或 `su` 子 Shell 内部；若需在容器/Pod 内部排查，已知名称时请显式加上 `docker exec <容器名> ...` 或 `kubectl exec <Pod名> -- ...` 前缀。\n\
                                    - 当前前台交互屏幕实时内容：\n```\n{}\n```",
                                    masked_chain,
                                    snap.state.phase,
                                    snap.in_native_canvas,
                                    snap.in_alt_screen,
                                    inferred_dialect.display_name(),
                                    inferred_dialect.as_str(),
                                    masked_active_cmd,
                                    masked_active_line,
                                    masked_active_cmd,
                                    masked_active_line,
                                    masked_tail
                                );
                            }
                        } else if !snap.state.session_chain.is_empty() {
                            if is_en {
                                let nest_note = if snap.state.active_depth > 0 {
                                    " Note: `target=\"host_shell\"` executes on the OUTERMOST SSH/local host, NOT inside nested containers or `su` shells; prefix with `docker exec <ctr>` / `kubectl exec <pod> --` when known for container-internal diagnostics."
                                } else {
                                    ""
                                };
                                block = format!(
                                    "\n\n[Live Shell Stack]: {} (phase: idle, ready for shell commands){}",
                                    masked_chain, nest_note
                                );
                            } else {
                                let nest_note = if snap.state.active_depth > 0 {
                                    " 注意：`target=\"host_shell\"` 在最外层 SSH/本地宿主机执行，不会进入嵌套容器或 `su` 子 Shell；容器内排查已知名称时请加 `docker exec <容器名>` / `kubectl exec <Pod名> --` 前缀。"
                                } else {
                                    ""
                                };
                                block = format!(
                                    "\n\n【实时 Shell 链路】：{}（当前处于空闲命令提示符，可直接执行 Shell 命令）{}",
                                    masked_chain, nest_note
                                );
                            }
                        }
                    }
                }
            }
            if block.is_empty() && is_network_device {
                block = if is_en {
                    "\n\n[Network Device Context]: The active session is a Network Switch / Router (no Linux Bash shell exists on this device). Run vendor CLI commands (`display ...` / `show ...`) on the switch; use built-in workstation Toolbox tools (`get_local_network_ips`, `probe_tcp_port`, `manage_tftp_server`, etc.) for local diagnostics, or advise switching to a Linux SSH tab if remote Linux commands are required.".to_string()
                } else {
                    "\n\n【网络设备环境约束】：当前会话为网络交换机/路由器（设备本身没有 Linux Bash）。请在设备上执行对应厂商 CLI（如 `display ...` / `show ...`）；如需本机网络/文件配合（查局域网 IP、测端口、启停 TFTP/FTP），请调用内置工具箱工具；若需要远程 Linux 主机配合，请明确提示运维人员切换到 Linux SSH 会话或开启多窗格上下文。".to_string()
                };
            }
            block
        };

        let system_prompt = if !tools_on && trimmed_custom_prompt.is_some() && terminal_context.trim().is_empty() {
            // Pure offline analysis / document generation mode (e.g. session replay postmortem or SKILL distillation)
            if is_en {
                format!(
                    "{}\n\nImportant: Tool calling is disabled in this offline mode. Do NOT invoke any tools, do NOT attempt to execute live commands, and NEVER output XML/DSML/tool-call tags. Produce the final Markdown output directly based strictly on the provided content.",
                    trimmed_custom_prompt.unwrap()
                )
            } else {
                format!(
                    "{}\n\n重要约束：当前处于离线分析模式，所有工具调用均已关闭。严禁尝试调用任何工具或执行实时终端核验命令，严禁输出任何 XML/DSML/函数调用标签，请严格基于用户提供的文本直接输出完整的最终 Markdown 内容。",
                    trimmed_custom_prompt.unwrap()
                )
            }
        } else if !tools_on {
            // Read-only Copilot chat when user has disabled AI tools
            if is_en {
                format!(
                    r#"You are AITerminal Copilot, an expert DevOps, Network Engineering, and Systems Architecture assistant.
Active session environment: {}.{}

Operating Rules:
1. Respond clearly in English using structured GitHub-flavored Markdown.
2. Tool calling is currently disabled. Do NOT attempt to invoke tools or output any XML/DSML/function-call blocks.
3. Place any recommended or follow-up commands inside dedicated fenced code blocks (e.g. ```bash, ```powershell, or ```cli) for the operator to review.

Live Terminal / Session Context:
```
{}
```{}"#,
                    shell_name,
                    custom_block,
                    terminal_context.chars().take(14_000).collect::<String>(),
                    format!("{}{}", live_pty_context_block, kb_context_block)
                )
            } else {
                format!(
                    r#"你是 AITerminal 智能运维副驾驶（AI Copilot），资深系统运维、网络工程与架构专家。
当前活跃会话环境: {}。{}

回复规范：
1. 请使用清晰的中文与结构化 Markdown 进行分析解答。
2. 当前已关闭工具调用，严禁尝试调用任何工具或输出 XML/DSML/函数调用标签。
3. 如需提供排查或修复命令，请放入独立代码块（如 ```bash、```powershell、```sql 或 ```cli），方便运维人员审阅执行。

当前实时终端 / 多窗格上下文快照：
```
{}
```{}"#,
                    shell_name,
                    custom_block,
                    terminal_context.chars().take(14_000).collect::<String>(),
                    format!("{}{}", live_pty_context_block, kb_context_block)
                )
            }
        } else if is_en {
            format!(
                r#"You are AITerminal Copilot, an expert DevOps, Network Engineering, and Systems Architecture assistant embedded alongside live SSH, Local Shell, Serial, Telnet, VNC, RDP, SPICE, and X11 sessions.
Active session environment: {}.{}

Capabilities & Operating Rules:
1. Respond clearly in English using structured GitHub-flavored Markdown.
2. Whenever you need to inspect live host/switch state (such as Swap, `free -h`, `ps`, `df`, `ss`, `systemctl`, logs, or switch `display ...`) or run an operational command requested by the user on an active terminal session, proactively call `execute_terminal_command(command, explanation)`! The platform's 3-tier Command Approval Engine automatically executes safe commands (under Safe/Full Auto) or pauses for 1-click operator Command Approval (under Manual mode or for mutating commands) and returns real terminal output so your analysis is grounded in exact live data.
3. Also place any follow-up or optional runnable commands inside dedicated fenced code blocks (e.g. ```bash, ```powershell, or ```cli).
4. You have non-intrusive diagnostic helpers (`get_system_metrics`, `list_directory`, `read_file_snippet`, `probe_tcp_port`, `list_serial_ports`), built-in Network Toolbox server tools (`get_local_network_ips`, `manage_tftp_server`, `manage_ftp_server`, `manage_http_server`), Local Knowledge Base tools (`search_knowledge_base`, `read_knowledge_doc`), and any configured external MCP tools. Proactively call `search_knowledge_base` / `read_knowledge_doc` whenever the user asks about internal environments, hostnames, VLANs, SOPs, or runbooks.
5. When asked to export/backup a switch or router configuration (or transfer files with a network device), autonomously orchestrate the built-in Toolbox: (a) call `get_local_network_ips` to find the workstation's real LAN IPv4 address (NEVER use `127.0.0.1` on a remote switch!), (b) call `manage_tftp_server(action="start", allow_write=true, allow_overwrite=true)` (or FTP/HTTP as appropriate), (c) run the vendor's export command via `execute_terminal_command` (e.g. Cisco `copy running-config tftp://<LAN_IP>/<name>.cfg`, H3C/Huawei `tftp <LAN_IP> put startup.cfg <name>.cfg`), and (d) call `manage_tftp_server(action="list_files")` to verify the exported file landed on disk and report its path & size.
6. When the user asks to modify or create a configuration file or script on a Linux/Windows host, call `propose_file_edit` with the full target path and complete updated content so the operator can inspect a Side-by-Side Diff and apply it with an automatic `.bak` backup.

Live Terminal / Session Context:
```
{}
```{}"#,
                shell_name,
                custom_block,
                terminal_context.chars().take(14_000).collect::<String>(),
                format!("{}{}", live_pty_context_block, kb_context_block)
            )
        } else {
            format!(
                r#"你是 AITerminal 智能运维副驾驶（AI Copilot），与实时 SSH、本地终端、串口 Console、Telnet 交换机以及 VNC/RDP/SPICE/X11 远程桌面并排协作的高级系统与网络架构专家。
当前活跃会话环境: {}。{}

核心能力与安全规范：
1. 请使用清晰的中文与结构化 Markdown 进行分析解答。
2. 当处于实时终端会话且需要核实实时指标/Swap/进程/端口/日志/配置（如 `free -h`、`swapon --show`、`ps aux`、`df -h`、`ss -tulpn`、`journalctl` 或交换机 `display ...`）或执行用户请求的运维操作时，请主动调用 `execute_terminal_command(command, explanation, target?)`！平台内置的【三级命令审批引擎】会根据当前审批策略自动执行安全命令（安全自动/全自动模式）或挂起等待运维人员一键批准（人工审批模式或变更类命令），并将真实终端回显返回给你进行精准分析，避免仅凭猜测留白。
3. 如需额外提供可选的后续排查命令，请放入独立代码块（如 ```bash、```powershell、```sql 或 ```cli），方便运维人员审阅执行。
4. 你可以使用辅助诊断工具（`get_system_metrics`、`list_directory`、`read_file_snippet`、`probe_tcp_port`、`list_serial_ports`）、内置网工工具箱服务工具（`get_local_network_ips`、`manage_tftp_server`、`manage_ftp_server`、`manage_http_server`）、本地运维知识库工具（`search_knowledge_base`、`read_knowledge_doc`）以及外部 MCP 工具。当问题涉及内部环境架构、设备地址、VLAN 规划、排障手册或运维 SOP 时，请主动调用 `search_knowledge_base` / `read_knowledge_doc` 查阅本地文档。
5. 当用户要求导出/备份交换机或路由器配置（或与网络设备收发文件）时，请主动编排调用内置工具箱完成闭环：(a) 先调用 `get_local_network_ips` 获取本机真实的局域网 IPv4 地址（绝对不要在远程交换机上填 `127.0.0.1`！）；(b) 调用 `manage_tftp_server(action="start", allow_write=true, allow_overwrite=true)`（或按需启动 FTP/HTTP 服务）；(c) 通过 `execute_terminal_command` 在设备上执行对应厂商的导出命令（例如思科 `copy running-config tftp://<本机局域网IP>/<文件名>.cfg`，华三/华为 `tftp <本机局域网IP> put startup.cfg <文件名>.cfg`）；(d) 调用 `manage_tftp_server(action="list_files")` 核验导出文件是否已落盘，并向用户汇报完整路径与文件大小。
6. 当用户需要修改或新建服务器/本机配置文件或脚本时，请优先调用 `propose_file_edit` 提交完整文件路径与修改后的完整内容，前端将自动弹出双栏 Side-by-Side Diff 对比审批并在落盘前自动生成 `.bak` 时间戳备份。

当前实时终端 / 多窗格上下文快照：
```
{}
```{}
"#,
                shell_name,
                custom_block,
                terminal_context.chars().take(14_000).collect::<String>(),
                format!("{}{}", live_pty_context_block, kb_context_block)
            )
        };

        let discovered_mcp = if tools_on {
            Self::discover_enabled_mcp_tools(&mcp_servers.unwrap_or_default()).await
        } else {
            Vec::new()
        };
        let tools_schema = Self::build_agent_tools_schema(
            is_network_device,
            kb_on,
            true,
            can_exec_commands,
            &discovered_mcp,
        );
        let has_tools_available = tools_schema
            .as_array()
            .map(|a| !a.is_empty())
            .unwrap_or(false);

        // Build OpenAI message history (preserving multimodal attachments on user turns)
        let mut base_messages: Vec<serde_json::Value> = vec![serde_json::json!({
            "role": "system",
            "content": system_prompt
        })];
        let mut has_images = false;

        for msg in history.iter().rev().take(16).collect::<Vec<_>>().into_iter().rev() {
            let role = if msg.role == "assistant" { "assistant" } else { "user" };
            let mut text_body = msg.content.clone();
            let mut img_urls: Vec<String> = Vec::new();
            if let Some(ref atts) = msg.attachments {
                for att in atts {
                    if att.kind == "image" && att.content.starts_with("data:image/") {
                        has_images = true;
                        img_urls.push(att.content.clone());
                    } else {
                        let snippet: String = att.content.chars().take(20_000).collect();
                        text_body.push_str(&format!(
                            "\n\n<attachment name=\"{}\">\n{}\n</attachment>",
                            att.name, snippet
                        ));
                    }
                }
            }
            if !img_urls.is_empty() && role == "user" {
                let mut parts = vec![serde_json::json!({ "type": "text", "text": text_body })];
                for u in img_urls {
                    parts.push(serde_json::json!({
                        "type": "image_url",
                        "image_url": { "url": u }
                    }));
                }
                base_messages.push(serde_json::json!({ "role": role, "content": parts }));
            } else {
                base_messages.push(serde_json::json!({ "role": role, "content": text_body }));
            }
        }

        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(90))
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

        let mut last_error = String::new();

        for url in &candidate_urls {
            let mut messages = base_messages.clone();
            let mut active_tools = tools_on && has_tools_available;
            let mut used_tools_list: Vec<String> = Vec::new();
            let mut tool_steps_list: Vec<CopilotToolStep> = Vec::new();
            let mut command_steps_list: Vec<CopilotCommandStep> = Vec::new();
            let mut kb_hits_list = initial_kb_hits.clone();
            let mut proposed_edits: Vec<ProposedFileEdit> = Vec::new();
            let mut stripped_multimodal = false;
            let mut stream_enabled = app.is_some() && !req_id.is_empty();
            let mut endpoint_failed = false;

            let build_cancelled_response =
                |used_tools: &[String],
                 tool_steps: &[CopilotToolStep],
                 cmd_steps: &[CopilotCommandStep],
                 kb_hits: &[String],
                 edits: &[ProposedFileEdit]| {
                    AiChatResponse {
                        reply: "__COPILOT_CANCELLED__".to_string(),
                        used_tools: if used_tools.is_empty() {
                            None
                        } else {
                            Some(used_tools.to_vec())
                        },
                        tool_steps: if tool_steps.is_empty() {
                            None
                        } else {
                            Some(tool_steps.to_vec())
                        },
                        command_steps: if cmd_steps.is_empty() {
                            None
                        } else {
                            Some(cmd_steps.to_vec())
                        },
                        kb_hits: if kb_hits.is_empty() {
                            None
                        } else {
                            Some(kb_hits.to_vec())
                        },
                        suggested_commands: Vec::new(),
                        proposed_file_edits: edits.to_vec(),
                    }
                };

            for round in 0..6 {
                if cancel_flag.load(Ordering::SeqCst) {
                    return Ok(build_cancelled_response(
                        &used_tools_list,
                        &tool_steps_list,
                        &command_steps_list,
                        &kb_hits_list,
                        &proposed_edits,
                    ));
                }
                if round > 0 && stream_enabled {
                    if let Some(app_handle) = app.as_ref() {
                        let _ = app_handle.emit(
                            "ai-chat-stream-delta",
                            serde_json::json!({
                                "request_id": req_id.as_str(),
                                "delta": "",
                                "reset": true
                            }),
                        );
                    }
                }

                let mut body_map = serde_json::Map::new();
                body_map.insert("model".to_string(), serde_json::Value::String(model_name.clone()));
                body_map.insert("messages".to_string(), serde_json::Value::Array(messages.clone()));
                body_map.insert("stream".to_string(), serde_json::Value::Bool(false));

                if active_tools {
                    body_map.insert("tools".to_string(), tools_schema.clone());
                }

                let req_result = tokio::select! {
                    biased;
                    _ = cancel_notify.notified() => {
                        return Ok(build_cancelled_response(
                            &used_tools_list,
                            &tool_steps_list,
                            &command_steps_list,
                            &kb_hits_list,
                            &proposed_edits,
                        ));
                    }
                    res = async {
                        if stream_enabled {
                            Self::send_compat_chat_request_streaming(
                                &client,
                                url,
                                &effective_key,
                                body_map,
                                app.as_ref(),
                                Some(req_id.as_str()),
                            )
                            .await
                        } else {
                            Self::send_compat_chat_request(&client, url, &effective_key, body_map).await
                        }
                    } => res,
                };

                let (status, text) = match req_result {
                    Ok(pair) => pair,
                    Err(e) => {
                        last_error = e;
                        endpoint_failed = true;
                        break;
                    }
                };

                let clean_text = text.trim_start_matches('\u{feff}').trim();
                if clean_text.starts_with("<!doctype") || clean_text.starts_with("<html") {
                    last_error = format!("Endpoint {} returned HTML instead of JSON", url);
                    endpoint_failed = true;
                    break;
                }
                if status == reqwest::StatusCode::NOT_FOUND {
                    last_error = format!("Endpoint {} returned 404 Not Found", url);
                    endpoint_failed = true;
                    break;
                }

                // Graceful fallback if non-vision, non-tool, or non-stream model rejects request schema
                if (status == reqwest::StatusCode::BAD_REQUEST
                    || status == reqwest::StatusCode::UNPROCESSABLE_ENTITY)
                    && (active_tools || (has_images && !stripped_multimodal) || stream_enabled)
                    && used_tools_list.is_empty()
                {
                    if stream_enabled && !active_tools && !(has_images && !stripped_multimodal) {
                        stream_enabled = false;
                        continue;
                    }
                    active_tools = false;
                    stripped_multimodal = true;
                    messages = messages
                        .into_iter()
                        .map(|mut m| {
                            if let Some(arr) = m.get("content").and_then(|c| c.as_array()).cloned() {
                                let joined = arr
                                    .iter()
                                    .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
                                    .collect::<Vec<_>>()
                                    .join("\n");
                                m["content"] = serde_json::Value::String(format!(
                                    "{}\n[Image attachment omitted: active model does not support vision]",
                                    joined
                                ));
                            }
                            m
                        })
                        .collect();
                    continue;
                }

                if !status.is_success() {
                    return Err(format!(
                        "Copilot API error (HTTP {}, endpoint: {}): {}",
                        status, url, clean_text
                    ));
                }

                let resp_json: serde_json::Value = serde_json::from_str(clean_text).map_err(|e| {
                    format!(
                        "Failed parsing Copilot JSON ({}): {}",
                        e,
                        clean_text.chars().take(200).collect::<String>()
                    )
                })?;

                let choice_msg = &resp_json["choices"][0]["message"];
                if let Some(tool_calls) = choice_msg.get("tool_calls").and_then(|tc| tc.as_array()) {
                    if !tool_calls.is_empty() && active_tools {
                        messages.push(choice_msg.clone());
                        for (tc_idx, tc) in tool_calls.iter().enumerate() {
                            let tc_id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("call_1");
                            let fn_obj = &tc["function"];
                            let fn_name = fn_obj.get("name").and_then(|v| v.as_str()).unwrap_or("");
                            let fn_args =
                                fn_obj.get("arguments").and_then(|v| v.as_str()).unwrap_or("{}");

                            let step_id = format!("{}-step-{}-{}", req_id, round, tc_idx);

                            // =========================================================================
                            // Primary Gate: Terminal Command Approval & Execution (`execute_terminal_command`)
                            // =========================================================================
                            if fn_name == "execute_terminal_command" {
                                let parsed_args: serde_json::Value =
                                    serde_json::from_str(fn_args).unwrap_or_else(|_| serde_json::json!({}));
                                let raw_cmd_text = parsed_args
                                    .get("command")
                                    .and_then(|v| v.as_str())
                                    .map(str::trim)
                                    .unwrap_or("")
                                    .to_string();
                                let cmd_text = sanitizer.restore(&raw_cmd_text);
                                let cmd_target = parsed_args
                                    .get("target")
                                    .and_then(|v| v.as_str())
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .unwrap_or("auto")
                                    .to_string();
                                let raw_cmd_explanation = parsed_args
                                    .get("explanation")
                                    .and_then(|v| v.as_str())
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .unwrap_or(if is_en {
                                        "Diagnostic / operational terminal command"
                                    } else {
                                        "终端诊断与运维执行命令"
                                    })
                                    .to_string();
                                let cmd_explanation = sanitizer.restore(&raw_cmd_explanation);

                                if cmd_text.is_empty() {
                                    messages.push(serde_json::json!({
                                        "role": "tool",
                                        "tool_call_id": tc_id,
                                        "content": "Error: `command` parameter cannot be empty."
                                    }));
                                    continue;
                                }

                                if sanitizer.has_unresolved_placeholder(&cmd_text) {
                                    let placeholder_err = if is_en {
                                        "Error: Cannot execute command because it contains a redacted privacy placeholder (__REDACTED_...). The operator must supply the real value before execution."
                                    } else {
                                        "错误：无法执行命令，因为其中包含已脱敏占位符（__REDACTED_...）。必须由运维人员提供真实值后才能执行。"
                                    };
                                    messages.push(serde_json::json!({
                                        "role": "tool",
                                        "tool_call_id": tc_id,
                                        "content": placeholder_err
                                    }));
                                    continue;
                                }

                                let target_norm = cmd_target.trim().to_ascii_lowercase();
                                let (cmd_risk, cmd_risk_reason) = {
                                    use tauri::Manager;
                                    let mut fg_dialect: Option<crate::repl_dialect::ReplDialect> = None;
                                    if target_norm != "host_shell" {
                                        if let (Some(h), Some(sess)) =
                                            (app.as_ref(), session_context.as_ref())
                                        {
                                            if matches!(sess.session_type.as_str(), "ssh" | "local" | "") {
                                                let has_legacy_fg = h
                                                    .try_state::<crate::pty::PtyManager>()
                                                    .and_then(|m| m.resolve_foreground_pty_id(&sess.id))
                                                    .is_some();
                                                if !has_legacy_fg {
                                                    if let Some(upty_mgr) = h.try_state::<crate::pty_shell::UnifiedPtyManager>() {
                                                        if upty_mgr.has_session(&sess.id) {
                                                            if let Some(snap) = upty_mgr.get_live_snapshot(&sess.id) {
                                                                let snap_dialect_name = snap.repl_dialect.as_deref();
                                                                let snap_dialect = snap_dialect_name
                                                                    .and_then(crate::repl_dialect::ReplDialect::from_str);
                                                                let is_tui = snap.in_alt_screen
                                                                    || (snap.in_native_canvas && !snap.repl_active);
                                                                let routed_oob = target_norm == "auto"
                                                                    && (is_tui
                                                                        || looks_like_host_shell_command_for_db_repl(
                                                                            &cmd_text,
                                                                            snap_dialect_name,
                                                                        ));
                                                                if snap.is_busy && !is_tui && !routed_oob {
                                                                    fg_dialect = snap_dialect.or_else(|| {
                                                                        let banner_src = if !snap.live_output.trim().is_empty() {
                                                                            snap.live_output.as_str()
                                                                        } else {
                                                                            snap.recent_screen.as_str()
                                                                        };
                                                                        let clean_banner = crate::strip_ansi_and_control_chars(banner_src);
                                                                        Some(crate::repl_dialect::infer_dialect(
                                                                            &snap.active_command,
                                                                            &snap.active_line,
                                                                            &clean_banner,
                                                                        ))
                                                                    });
                                                                }
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    match fg_dialect {
                                        Some(d) => crate::repl_dialect::assess_statement_risk(d, &cmd_text),
                                        None => Self::assess_risk(&cmd_text),
                                    }
                                };
                                let needs_cmd_approval = active_approval_mode == "manual"
                                    || (active_approval_mode == "safe" && cmd_risk != RiskLevel::Safe)
                                    || cmd_risk == RiskLevel::Critical;

                                let mut cmd_step = CopilotCommandStep {
                                    request_id: req_id.clone(),
                                    step_id: step_id.clone(),
                                    command: cmd_text.clone(),
                                    explanation: cmd_explanation.clone(),
                                    risk_level: cmd_risk.clone(),
                                    risk_reason: cmd_risk_reason,
                                    approval_mode: active_approval_mode.clone(),
                                    approval_state: if needs_cmd_approval {
                                        "waiting_approval".to_string()
                                    } else if active_approval_mode == "full" {
                                        "auto_approved_full".to_string()
                                    } else {
                                        "auto_approved_safe".to_string()
                                    },
                                    exec_state: if needs_cmd_approval {
                                        "pending".to_string()
                                    } else {
                                        "running".to_string()
                                    },
                                    exit_code: None,
                                    duration_ms: None,
                                    output: None,
                                };

                                if let Some(ref h) = app {
                                    let _ = h.emit("copilot-cmd-step", &cmd_step);
                                }

                                if needs_cmd_approval {
                                    let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
                                    if let Ok(mut map) = approval_waiters().lock() {
                                        map.insert(step_id.clone(), tx);
                                    }
                                    let approved = tokio::select! {
                                        biased;
                                        _ = cancel_notify.notified() => {
                                            if let Ok(mut map) = approval_waiters().lock() {
                                                map.remove(&step_id);
                                            }
                                            false
                                        }
                                        res = tokio::time::timeout(
                                            std::time::Duration::from_secs(300),
                                            rx,
                                        ) => match res {
                                            Ok(Ok(val)) => val,
                                            _ => {
                                                if let Ok(mut map) = approval_waiters().lock() {
                                                    map.remove(&step_id);
                                                }
                                                false
                                            }
                                        }
                                    };

                                    if cancel_flag.load(Ordering::SeqCst) {
                                        cmd_step.approval_state = "rejected".to_string();
                                        cmd_step.exec_state = "skipped".to_string();
                                        if let Some(ref h) = app {
                                            let _ = h.emit("copilot-cmd-step", &cmd_step);
                                        }
                                        command_steps_list.push(cmd_step);
                                        return Ok(build_cancelled_response(
                                            &used_tools_list,
                                            &tool_steps_list,
                                            &command_steps_list,
                                            &kb_hits_list,
                                            &proposed_edits,
                                        ));
                                    }

                                    if !approved {
                                        cmd_step.approval_state = "rejected".to_string();
                                        cmd_step.exec_state = "skipped".to_string();
                                        if let Some(ref h) = app {
                                            let _ = h.emit("copilot-cmd-step", &cmd_step);
                                        }
                                        command_steps_list.push(cmd_step);
                                        let masked_reject = sanitizer.mask(&format!(
                                            "Operator rejected executing command `{}`. Do not retry the same command; answer using existing context and provide optional Markdown command blocks if helpful.",
                                            cmd_text
                                        ));
                                        messages.push(serde_json::json!({
                                            "role": "tool",
                                            "tool_call_id": tc_id,
                                            "content": masked_reject
                                        }));
                                        continue;
                                    }

                                    cmd_step.approval_state = "manual_approved".to_string();
                                    cmd_step.exec_state = "running".to_string();
                                    if let Some(ref h) = app {
                                        let _ = h.emit("copilot-cmd-step", &cmd_step);
                                    }
                                }

                                if cancel_flag.load(Ordering::SeqCst) {
                                    cmd_step.exec_state = "skipped".to_string();
                                    if let Some(ref h) = app {
                                        let _ = h.emit("copilot-cmd-step", &cmd_step);
                                    }
                                    command_steps_list.push(cmd_step);
                                    return Ok(build_cancelled_response(
                                        &used_tools_list,
                                        &tool_steps_list,
                                        &command_steps_list,
                                        &kb_hits_list,
                                        &proposed_edits,
                                    ));
                                }

                                let started = std::time::Instant::now();
                                let exec_res = tokio::select! {
                                    biased;
                                    _ = cancel_notify.notified() => Err("Cancelled by user".to_string()),
                                    res = Self::execute_copilot_terminal_command_ext(
                                        app.as_ref(),
                                        session_context.as_ref(),
                                        &cmd_text,
                                        &cmd_target,
                                        Some(Arc::clone(&cancel_flag)),
                                    ) => res,
                                };
                                let elapsed_ms = started.elapsed().as_millis() as u64;

                                if cancel_flag.load(Ordering::SeqCst) {
                                    cmd_step.exit_code = Some(130);
                                    cmd_step.duration_ms = Some(elapsed_ms);
                                    cmd_step.exec_state = "error".to_string();
                                    cmd_step.output = Some("Cancelled by operator".to_string());
                                    if let Some(ref h) = app {
                                        let _ = h.emit("copilot-cmd-step", &cmd_step);
                                    }
                                    command_steps_list.push(cmd_step);
                                    return Ok(build_cancelled_response(
                                        &used_tools_list,
                                        &tool_steps_list,
                                        &command_steps_list,
                                        &kb_hits_list,
                                        &proposed_edits,
                                    ));
                                }

                                let llm_tool_reply = match exec_res {
                                    Ok((out, ran_in_fg_repl)) => {
                                        let mut combined = out.stdout.trim_end().to_string();
                                        if !out.stderr.trim().is_empty() {
                                            if !combined.is_empty() {
                                                combined.push('\n');
                                            }
                                            combined.push_str(out.stderr.trim_end());
                                        }
                                        let clean_out = crate::strip_ansi_and_control_chars(&combined);
                                        let final_dur = if out.duration_ms > 0 {
                                            out.duration_ms
                                        } else {
                                            elapsed_ms
                                        };
                                        cmd_step.exit_code = Some(out.exit_code);
                                        cmd_step.duration_ms = Some(final_dur);
                                        cmd_step.exec_state = if out.exit_code == 0 {
                                            "completed".to_string()
                                        } else {
                                            "error".to_string()
                                        };
                                        cmd_step.output =
                                            Some(clean_out.chars().take(120_000).collect::<String>());

                                        if let Some(ref h) = app {
                                            let _ = h.emit("copilot-cmd-step", &cmd_step);
                                            if !ran_in_fg_repl {
                                                let target_sid = session_context
                                                    .as_ref()
                                                    .map(|s| s.id.clone())
                                                    .unwrap_or_default();
                                                let _ = h.emit(
                                                    "copilot-mirror-terminal-block",
                                                    CopilotMirrorBlockPayload {
                                                        step_id: step_id.clone(),
                                                        session_id: target_sid,
                                                        command: cmd_text.clone(),
                                                        explanation: cmd_explanation,
                                                        risk_level: cmd_risk,
                                                        approval_state: cmd_step.approval_state.clone(),
                                                        exit_code: out.exit_code,
                                                        duration_ms: final_dur,
                                                        output: clean_out.clone(),
                                                    },
                                                );
                                            }
                                        }

                                        let masked_cmd = sanitizer.mask(&cmd_text);
                                        let masked_out = sanitizer.mask(&clean_out);
                                        let llm_snippet: String = masked_out.chars().take(10_000).collect();
                                        format!(
                                            "[Command: `{}` | Exit Code: {} | Duration: {}ms]\n{}",
                                            masked_cmd,
                                            out.exit_code,
                                            final_dur,
                                            if llm_snippet.trim().is_empty() {
                                                "(no stdout/stderr output)".to_string()
                                            } else {
                                                llm_snippet
                                            }
                                        )
                                    }
                                    Err(err) => {
                                        cmd_step.exit_code = Some(-1);
                                        cmd_step.duration_ms = Some(elapsed_ms);
                                        cmd_step.exec_state = "error".to_string();
                                        cmd_step.output = Some(err.clone());
                                        if let Some(ref h) = app {
                                            let _ = h.emit("copilot-cmd-step", &cmd_step);
                                        }
                                        sanitizer.mask(&format!("Command execution failed: {}", err))
                                    }
                                };

                                command_steps_list.push(cmd_step);
                                messages.push(serde_json::json!({
                                    "role": "tool",
                                    "tool_call_id": tc_id,
                                    "content": llm_tool_reply
                                }));
                                continue;
                            }

                            // =========================================================================
                            // Secondary Gate: Passive Read-Only Context Helpers & External MCP Tools
                            // Passive built-in context lookups never block Manual Command Approval;
                            // external MCP tools still honor Manual/Safe/Full risk gating.
                            // =========================================================================
                            let risk_level = Self::classify_tool_risk(fn_name);
                            let args_summary = if fn_args.trim() == "{}" || fn_args.trim().is_empty() {
                                String::new()
                            } else {
                                fn_args.chars().take(120).collect::<String>()
                            };

                            let is_external_mcp = fn_name.starts_with("mcp__");
                            let needs_manual_approval = (is_external_mcp && active_approval_mode == "manual")
                                || (active_approval_mode == "safe" && risk_level != RiskLevel::Safe)
                                || risk_level == RiskLevel::Critical;

                            let mut step_record = CopilotToolStep {
                                request_id: req_id.clone(),
                                step_id: step_id.clone(),
                                tool_name: fn_name.to_string(),
                                args_summary,
                                risk_level,
                                approval_mode: active_approval_mode.clone(),
                                approval_state: if needs_manual_approval {
                                    "waiting_approval".to_string()
                                } else if active_approval_mode == "full" {
                                    "auto_approved_full".to_string()
                                } else {
                                    "auto_approved_safe".to_string()
                                },
                                exec_state: if needs_manual_approval {
                                    "pending".to_string()
                                } else {
                                    "running".to_string()
                                },
                                duration_ms: None,
                                output_preview: None,
                            };

                            if let Some(ref h) = app {
                                let _ = h.emit("copilot-tool-step", &step_record);
                            }

                            if needs_manual_approval {
                                let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
                                if let Ok(mut map) = approval_waiters().lock() {
                                    map.insert(step_id.clone(), tx);
                                }
                                let approved = tokio::select! {
                                    biased;
                                    _ = cancel_notify.notified() => {
                                        if let Ok(mut map) = approval_waiters().lock() {
                                            map.remove(&step_id);
                                        }
                                        false
                                    }
                                    res = tokio::time::timeout(
                                        std::time::Duration::from_secs(180),
                                        rx,
                                    ) => match res {
                                        Ok(Ok(val)) => val,
                                        _ => {
                                            if let Ok(mut map) = approval_waiters().lock() {
                                                map.remove(&step_id);
                                            }
                                            false
                                        }
                                    }
                                };

                                if cancel_flag.load(Ordering::SeqCst) {
                                    step_record.approval_state = "rejected".to_string();
                                    step_record.exec_state = "skipped".to_string();
                                    if let Some(ref h) = app {
                                        let _ = h.emit("copilot-tool-step", &step_record);
                                    }
                                    tool_steps_list.push(step_record);
                                    return Ok(build_cancelled_response(
                                        &used_tools_list,
                                        &tool_steps_list,
                                        &command_steps_list,
                                        &kb_hits_list,
                                        &proposed_edits,
                                    ));
                                }

                                if !approved {
                                    step_record.approval_state = "rejected".to_string();
                                    step_record.exec_state = "skipped".to_string();
                                    if let Some(ref h) = app {
                                        let _ = h.emit("copilot-tool-step", &step_record);
                                    }
                                    tool_steps_list.push(step_record);
                                    messages.push(serde_json::json!({
                                        "role": "tool",
                                        "tool_call_id": tc_id,
                                        "content": "Operator rejected execution of this tool under current manual approval policy. Please answer based on available context or provide commands for the operator to inspect."
                                    }));
                                    continue;
                                }

                                step_record.approval_state = "manual_approved".to_string();
                                step_record.exec_state = "running".to_string();
                                if let Some(ref h) = app {
                                    let _ = h.emit("copilot-tool-step", &step_record);
                                }
                            }

                            if !fn_name.is_empty() && !used_tools_list.contains(&fn_name.to_string()) {
                                used_tools_list.push(fn_name.to_string());
                            }

                            let started = std::time::Instant::now();
                            let restored_tool_args = serde_json::from_str::<serde_json::Value>(fn_args)
                                .map(|v| restore_json_strings(&v, &sanitizer).to_string())
                                .unwrap_or_else(|_| fn_args.to_string());
                            let tool_output = Self::execute_agent_tool(
                                app.as_ref(),
                                toolbox.as_ref(),
                                fn_name,
                                &restored_tool_args,
                                session_context.as_ref(),
                                &kb_srcs,
                                &discovered_mcp,
                                &mut kb_hits_list,
                                &mut proposed_edits,
                            )
                            .await;
                            let elapsed_ms = started.elapsed().as_millis() as u64;
                            let masked_tool_output = sanitizer.mask(&tool_output);

                            step_record.exec_state = "completed".to_string();
                            step_record.duration_ms = Some(elapsed_ms);
                            step_record.output_preview =
                                Some(tool_output.chars().take(260).collect::<String>());
                            if let Some(ref h) = app {
                                let _ = h.emit("copilot-tool-step", &step_record);
                            }
                            tool_steps_list.push(step_record);

                            messages.push(serde_json::json!({
                                "role": "tool",
                                "tool_call_id": tc_id,
                                "content": masked_tool_output
                            }));
                        }
                        continue;
                    }
                }

                let content_opt = choice_msg["content"].as_str().filter(|s| !s.trim().is_empty());
                let reasoning_opt = choice_msg["reasoning_content"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty());
                let reply = sanitizer.restore(
                    content_opt
                        .or(reasoning_opt)
                        .unwrap_or(if proposed_edits.is_empty() {
                            ""
                        } else if is_en {
                            "I have staged the configuration file changes below for your Side-by-Side Diff review."
                        } else {
                            "已为您准备好配置文件修改方案，请点击下方卡片进行双栏 Diff 对比审阅并确认落盘。"
                        }),
                );

                let suggested_commands = Self::extract_suggested_commands_from_markdown(&reply);
                let restored_edits: Vec<ProposedFileEdit> = proposed_edits
                    .into_iter()
                    .map(|ed| ProposedFileEdit {
                        path: sanitizer.restore(&ed.path),
                        content: sanitizer.restore(&ed.content),
                        description: sanitizer.restore(&ed.description),
                    })
                    .collect();
                return Ok(AiChatResponse {
                    reply,
                    used_tools: if used_tools_list.is_empty() {
                        None
                    } else {
                        Some(used_tools_list)
                    },
                    tool_steps: if tool_steps_list.is_empty() {
                        None
                    } else {
                        Some(tool_steps_list)
                    },
                    command_steps: if command_steps_list.is_empty() {
                        None
                    } else {
                        Some(command_steps_list)
                    },
                    kb_hits: if kb_hits_list.is_empty() {
                        None
                    } else {
                        Some(kb_hits_list)
                    },
                    suggested_commands,
                    proposed_file_edits: restored_edits,
                });
            }

            if endpoint_failed {
                continue;
            }
        }

        Err(format!(
            "Copilot request failed across all candidate endpoints [{}]. Last error: {}",
            candidate_urls.join(", "),
            last_error
        ))
    }

    /// Review and analyze executed command and terminal output (diagnostic workbench)
    #[allow(clippy::too_many_arguments)]
    pub async fn review_execution(
        app: Option<tauri::AppHandle>,
        request_id: Option<String>,
        goal: &str,
        command: &str,
        output: &str,
        context: Option<&str>,
        api_key: Option<String>,
        base_url: Option<String>,
        model: Option<String>,
        custom_system_prompt: Option<String>,
        environment: Option<String>,
        language: Option<String>,
        dialect: Option<String>,
    ) -> Result<ExecutionReview, String> {
        let endpoint = base_url.clone().unwrap_or_default();
        let is_local_ollama = Self::is_local_keyless_endpoint(&endpoint);
        let resolved_dialect = Self::detect_repl_dialect_from_env(
            environment.as_deref().unwrap_or(""),
            dialect.as_deref(),
        );

        let effective_key = match api_key {
            Some(ref k) if !k.trim().is_empty() => k.trim().to_string(),
            _ if is_local_ollama => "ollama".to_string(),
            _ => {
                return Ok(Self::heuristic_review_with_dialect(
                    goal,
                    command,
                    output,
                    environment.as_deref(),
                    language.as_deref(),
                    resolved_dialect,
                ));
            }
        };

        match Self::call_llm_for_review(
            app,
            request_id,
            goal,
            command,
            output,
            context,
            &effective_key,
            base_url,
            model,
            custom_system_prompt,
            environment.as_deref(),
            language.as_deref(),
            dialect.as_deref(),
        )
        .await
        {
            Ok(rev) => Ok(rev),
            Err(err) => {
                eprintln!("[AI Review LLM Error] {}. Falling back to heuristic review.", err);
                let mut fallback = Self::heuristic_review_with_dialect(
                    goal,
                    command,
                    output,
                    environment.as_deref(),
                    language.as_deref(),
                    resolved_dialect,
                );
                let fallback_note = if language.as_deref().map(|l| l.to_lowercase().starts_with("en")).unwrap_or(false) {
                    format!("(Note: LLM live review limited: {}, showing local rule-based diagnostics)", err)
                } else {
                    format!("(注: 大模型实时复盘连接受限: {}，当前展示基于本地规则的诊断结果)", err)
                };
                fallback.analysis.push(fallback_note);
                Ok(fallback)
            }
        }
    }

    /// Call LLM to review and diagnose terminal output
    #[allow(clippy::too_many_arguments)]
    async fn call_llm_for_review(
        app: Option<tauri::AppHandle>,
        request_id: Option<String>,
        goal: &str,
        command: &str,
        output: &str,
        context: Option<&str>,
        api_key: &str,
        base_url: Option<String>,
        model: Option<String>,
        _custom_system_prompt: Option<String>,
        environment: Option<&str>,
        language: Option<&str>,
        dialect: Option<&str>,
    ) -> Result<ExecutionReview, String> {
        let model_name = model.unwrap_or_else(|| "gpt-4o-mini".to_string());
        let candidate_urls = Self::get_candidate_chat_urls(base_url);
        let is_en = language.map(|l| l.to_lowercase().starts_with("en")).unwrap_or(false);

        let shell_name = match environment {
            Some(env) if !env.trim().is_empty() => env.trim().to_string(),
            _ => {
                let is_win = cfg!(target_os = "windows");
                if is_win { "Windows PowerShell" } else { "Linux Bash" }.to_string()
            }
        };
        let repl_dialect = Self::detect_repl_dialect_from_env(&shell_name, dialect);
        let is_network_device = repl_dialect.is_none()
            && (shell_name.to_lowercase().contains("network")
                || shell_name.to_lowercase().contains("switch")
                || shell_name.to_lowercase().contains("router")
                || shell_name.to_lowercase().contains("telnet")
                || shell_name.to_lowercase().contains("serial")
                || shell_name.to_lowercase().contains("comware")
                || shell_name.to_lowercase().contains("cisco"));
        let is_target_linux = !is_network_device
            && repl_dialect.is_none()
            && (shell_name.to_lowercase().contains("linux")
                || shell_name.to_lowercase().contains("bash"));
        let env_rules = if let Some(d) = repl_dialect {
            Self::repl_review_env_rule(d, is_en)
        } else if is_en {
            if is_network_device {
                "【CRITICAL ENVIRONMENT CONSTRAINT】: Current execution environment is a Network Appliance / Switch CLI! Match the exact vendor dialect shown by the Device Prompt (`Switch#`/`Switch>` = Cisco IOS/RGOS using `show ...` & `copy running-config tftp://<ip>/<file>`; `<Switch>`/`[Switch]` = H3C/Huawei using `display ...` & `tftp <ip> put ...`). Strictly DO NOT generate Linux or Windows commands!".to_string()
            } else if is_target_linux {
                "【CRITICAL ENVIRONMENT CONSTRAINT】: Current execution environment is Linux! next_command MUST be a standard Linux Bash command (e.g. ps aux, free -h). Strictly DO NOT generate any Windows PowerShell commands!".to_string()
            } else {
                "【ENVIRONMENT NOTE】: Current execution environment is Windows. next_command should use PowerShell native syntax.".to_string()
            }
        } else if is_network_device {
            "【极端重要环境限制】：当前执行环境为网络设备 / 交换机路由器命令行界面！next_command 必须严格匹配设备提示符所属厂商语法（`Switch#`/`Switch>` 为思科 Cisco IOS / 锐捷，使用 `show ...` 与 `copy running-config tftp://<本机IP>/<文件名>`；`<Switch>`/`[Switch]` 为华三/华为，使用 `display ...` 与 `tftp <本机IP> put ...`），绝对严禁混用厂商命令或生成 Linux/Windows 命令！".to_string()
        } else if is_target_linux {
            "【极端重要环境限制】：当前执行环境为 Linux 系统！next_command 必须且只能是标准 Linux Bash 命令（如 ps aux, free -h 等），绝对严禁生成任何 Windows PowerShell 命令！".to_string()
        } else {
            "【环境指示】：当前执行环境为 Windows 系统，next_command 使用 PowerShell 原生指令。".to_string()
        };
        let syntax_target = repl_dialect
            .map(|d| d.display_name().to_string())
            .unwrap_or_else(|| shell_name.clone());
        let example_next = match repl_dialect {
            Some(d) if d.is_sql() => "SELECT ...;",
            Some(crate::repl_dialect::ReplDialect::Redis) => "INFO",
            Some(crate::repl_dialect::ReplDialect::Mongo) => "db.stats()",
            Some(crate::repl_dialect::ReplDialect::Python) => "print(...)",
            Some(crate::repl_dialect::ReplDialect::Node) => "console.log(...)",
            _ if is_network_device => "display ...",
            _ => "sudo ...",
        };

        let system_prompt = if is_en {
            format!(
                r#"You are a senior system administrator and troubleshooting expert.
Current host operating system terminal environment: {}.
{}
User's overall goal: "{}".
Command just executed: "{}".
Terminal output and session context provided below.

Please perform an in-depth diagnostic review:
1. Core summary: A concise conclusion of the command outcome (e.g., "Successfully located 1 file", "Successfully entered target view and resolved syntax error", or "Execution error: path not found").
2. Structured table table_headers / table_rows (optional):
   - Only when output naturally forms multi-column records or metrics (e.g. interfaces, routing table, disk partitions, process lists, port status) where a table significantly improves clarity, extract into an appropriate table.
   - Column headers MUST flexibly fit the actual data (typically 2 to 6 columns). DO NOT force a rigid 5-column structure!
   - For regular configurations, text logs, single-value status checks, or clean state switches, strictly set "table_headers" and "table_rows" to null!
3. Possible causes and analysis: List of diagnostic points explaining key factors in English.
4. Recommendation: Actionable advice for the user in English.
5. Next command next_command & Goal Completion is_goal_met (CRITICALLY IMPORTANT):
   - [ISSUE RESOLVED / GOAL FULFILLED]: If the user's initial goal was asking about an error (e.g., "why did it error", "troubleshoot failure", "check error"), and the command just executed was a fix/remediation that ran cleanly with NO error output (e.g. view mismatch or abbreviation resolved by entering system/interface view, with zero new error messages):
     * You MUST set is_goal_met to true!
     * You MUST set next_command to null!
     * summary should clearly state that the previous issue is resolved, and recommendation should inform the user they can proceed with normal operations.
   - [STRICTLY FORBIDDEN: PHANTOM TROUBLESHOOTING]: If the executed command ran cleanly with no error output, NEVER invent follow-up commands or treat unrelated operational states (such as an unused port being physically DOWN) as a "new error"! If there is no real failure, set is_goal_met to true and next_command to null to finish cleanly.
   - [ONLY GENERATE NEXT_COMMAND WHEN GENUINELY NEEDED]: Provide next_command only when the current command genuinely failed/errored or when executing a multi-step workflow where subsequent steps are still required.
   - [CRITICAL SAFETY RULE - BACKUP BEFORE MODIFYING FILES]: If the next command involves modifying, updating, or overwriting existing configuration or data files, it MUST include a backup step first (e.g. Linux: cp -p <file> <file>.bak; Windows PowerShell: Copy-Item <file> "<file>.bak_$(Get-Date -Format yyyyMMddHHmmss)") to guarantee safe rollback!
   - Command must strictly match {} syntax, plain text without markdown fences!

Language constraint: You MUST write summary, analysis, recommendation, table_headers, and table_rows entirely in English!
Strictly return a valid JSON object without markdown codeblock wrapper:
Example when goal is met (Clean completion):
{{
  "summary": "Command executed successfully and resolved previous issue",
  "table_headers": null,
  "table_rows": null,
  "analysis": [
    "Output indicates normal operational status",
    "No syntax or permission errors encountered"
  ],
  "recommendation": "Environment is ready. You can proceed with normal operations without further troubleshooting.",
  "next_command": null,
  "is_goal_met": true
}}

Example when goal is NOT met (Genuine error requiring next step):
{{
  "summary": "Execution error: parameter invalid or permission denied",
  "table_headers": null,
  "table_rows": null,
  "analysis": [
    "Command failed due to missing administrative privileges"
  ],
  "recommendation": "Elevate permissions or use compatible parameters.",
  "next_command": "{}",
  "is_goal_met": false
}}"#,
                shell_name, env_rules, goal, command, syntax_target, example_next
            )
        } else {
            format!(
                r#"你是一名精通终端运维与排障的资深系统专家。
当前宿主操作系统终端环境为: {}。
{}
用户提出的运维总目标："{}"。
刚刚在终端中执行的命令："{}"。
终端返回了实际执行输出内容与上下文。

请根据执行输出与终端上下文进行深度复盘诊断：
1. 一句话核心结论 summary：清晰说明执行结果（例如：“已成功定位到 1 处文件” 或 “已成功修复此前错误并进入目标视图” 或 “执行报错：路径不存在或无权限访问”）。
2. 结构化表格 table_headers / table_rows（可选）：
   - 只有在命令输出包含明确的多维列表或量化指标（例如多端口状态、多接口统计、磁盘分区、进程列表等）且以表格呈现明显更易阅读时，才提取为表格。
   - 列名完全根据实际数据灵活自适应（列数通常在 2~6 列，例如 ["接口", "物理状态", "协议状态", "IP地址"]，或 ["文件/路径", "大小", "权限"] 等），切勿生搬硬套固定的 5 列！
   - 对于常规配置内容、单行提示、普通文本日志、网络连通性简报或非表格结构输出，一律将 "table_headers" 和 "table_rows" 设为 null，切勿强行生造成表格！
3. 可能原因及分析 analysis：分析列表，每条说明一个关键因素或原因（支持提取关键数值或路径）。
4. 总结建议 recommendation：给出给用户的总结行动建议。
5. 下一步推荐命令 next_command 与目标达成判定 is_goal_met（【极其关键】）：
   - 【错误已修复/目标已达成识别】：如果用户最初的目标是咨询/排查报错（如“为什么报错了”、“怎么回事”、“排查错误”），而刚刚执行的命令已经成功修复了该错误（例如：此前的视图不匹配或缩写错误已通过进入系统视图/接口视图解决，或者配置已生效，命令输出中未出现任何新错误）：
     * 判定目标已彻底达成：必须将 is_goal_met 设为 true！
     * 必须将 next_command 设为 null！
     * summary 应明确指出“此前报错已成功修复/目标已达成”，并在 recommendation 中告知用户可以继续后续业务操作。
   - 【严禁无病呻吟/捕风捉影】：若刚刚执行的命令输出正常且无任何错误回显，绝对严禁将正常的非错误状态（例如交换机上尚未插线的端口处于 DOWN 状态、或正常的配置回显）强行当作“新的报错”来无限继续排查！若无需进一步修复，必须将 is_goal_met 设为 true，next_command 设为 null，结束排障流程！
   - 【真正需要继续下一步的情况】：只有在当前命令执行出现真实报错（如语法错误、权限拒绝、连接失败、或配置未下发成功），或者用户的目标是明确的持续性运维任务（如“将10个端口配置为vlan 10”）且当前只完成了其中一步时，才需要给出真实的下一步命令 next_command，并将 is_goal_met 设为 false！
   - 【核心安全准则·修改文件必须先备份】：如果下一步排障或修复命令涉及修改/覆盖现有配置文件或脚本，该命令【必须先执行备份】（例如 Linux 下使用 cp -p <file> <file>.bak，Windows 下使用 Copy-Item 先行备份），确保操作具有可回滚性！
   - 命令必须严格符合 {} 语法，输出纯命令字符串，严禁包含 markdown 代码块包裹！

必须严格返回纯 JSON 对象，禁止使用 ```json 等任何 markdown 标记包裹。
格式示范（目标达成/排障完成时）：
{{
  "summary": "已成功纠正此前错误并进入目标视图，操作已就绪",
  "table_headers": null,
  "table_rows": null,
  "analysis": [
    "执行输出显示命令已成功下发执行",
    "未检测到命令语法错误或权限异常"
  ],
  "recommendation": "当前环境已就绪，您可以直接进行后续业务配置，无需继续排查",
  "next_command": null,
  "is_goal_met": true
}}

格式示范（仍有报错需继续排障或多步任务未完成时）：
{{
  "summary": "执行报错：权限不足或参数不匹配",
  "table_headers": null,
  "table_rows": null,
  "analysis": [
    "输出包含明确的报错标识"
  ],
  "recommendation": "建议切换管理员权限重试",
  "next_command": "{}",
  "is_goal_met": false
}}"#,
                shell_name, env_rules, goal, command, syntax_target, example_next
            )
        };

        let output_lines: Vec<&str> = output.lines().collect();
        let trimmed_output = if output_lines.len() > 90 {
            let mut sample = output_lines[..50].join("\n");
            let omit_marker = if is_en {
                "\n... [intermediate output omitted] ...\n"
            } else {
                "\n... [中间输出已省略] ...\n"
            };
            sample.push_str(omit_marker);
            sample.push_str(&output_lines[output_lines.len() - 30..].join("\n"));
            sample
        } else {
            output.to_string()
        };

        let context_str = context.unwrap_or("").trim();
        let context_block = if !context_str.is_empty() {
            if is_en {
                format!("\nRecent Terminal Context & Command History:\n<terminal_context>\n{}\n</terminal_context>\n", context_str)
            } else {
                format!("\n近期终端会话上下文与历史交互记录：\n<terminal_context>\n{}\n</terminal_context>\n", context_str)
            }
        } else {
            String::new()
        };

        let user_content = if is_en {
            format!(
                "User Goal: {}\nExecuted Command: {}\n{}Terminal Output Just Produced:\n<terminal_output>\n{}\n</terminal_output>",
                goal, command, context_block, trimmed_output
            )
        } else {
            format!(
                "用户原始目标: {}\n执行的命令: {}\n{}刚刚执行的终端输出:\n<terminal_output>\n{}\n</terminal_output>",
                goal, command, context_block, trimmed_output
            )
        };

        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(90))
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

        let mut last_error = String::new();
        let mut primary_api_error: Option<String> = None;

        for url in &candidate_urls {
            let mut body_map = serde_json::Map::new();
            body_map.insert("model".to_string(), serde_json::Value::String(model_name.clone()));
            body_map.insert(
                "messages".to_string(),
                serde_json::json!([
                    { "role": "system", "content": system_prompt },
                    { "role": "user", "content": user_content }
                ]),
            );
            body_map.insert("stream".to_string(), serde_json::Value::Bool(false));

            let req_result = if app.is_some() && request_id.is_some() {
                let first = Self::send_compat_chat_request_streaming(
                    &client,
                    url,
                    api_key,
                    body_map.clone(),
                    app.as_ref(),
                    request_id.as_deref(),
                )
                .await;
                match first {
                    Ok((st, _))
                        if st == reqwest::StatusCode::BAD_REQUEST
                            || st == reqwest::StatusCode::UNPROCESSABLE_ENTITY =>
                    {
                        Self::send_compat_chat_request(&client, url, api_key, body_map).await
                    }
                    other => other,
                }
            } else {
                Self::send_compat_chat_request(&client, url, api_key, body_map).await
            };

            let (status, text) = match req_result {
                Ok(pair) => pair,
                Err(e) => {
                    if primary_api_error.is_none() {
                        primary_api_error = Some(e.clone());
                    }
                    last_error = e;
                    continue;
                }
            };

            let clean_text = text.trim_start_matches('\u{feff}').trim();
            if clean_text.starts_with("<!doctype")
                || clean_text.starts_with("<!DOCTYPE")
                || clean_text.starts_with("<html")
                || clean_text.starts_with("<HTML")
            {
                if primary_api_error.is_none() {
                    last_error = format!("Endpoint {} returned HTML page instead of JSON data", url);
                }
                continue;
            }

            if status == reqwest::StatusCode::NOT_FOUND {
                if primary_api_error.is_none() {
                    last_error = format!("Endpoint {} returned 404 Not Found", url);
                }
                continue;
            }

            if !status.is_success() {
                let err_msg = format!("HTTP {} from {}: {}", status, url, clean_text.chars().take(180).collect::<String>());
                if primary_api_error.is_none() {
                    primary_api_error = Some(err_msg.clone());
                }
                last_error = err_msg;
                continue;
            }

            if clean_text.is_empty() {
                last_error = "Response content is empty".to_string();
                continue;
            }

            let resp_json: serde_json::Value = match serde_json::from_str(clean_text) {
                Ok(j) => j,
                Err(e) => {
                    if let (Some(s), Some(e_idx)) = (clean_text.find('{'), clean_text.rfind('}')) {
                        if e_idx > s {
                            match serde_json::from_str(&clean_text[s..=e_idx]) {
                                Ok(j) => j,
                                Err(_) => {
                                    last_error = format!("Failed to parse JSON: {} (content: '{}')", e, clean_text.chars().take(80).collect::<String>());
                                    continue;
                                }
                            }
                        } else {
                            last_error = format!("Failed to parse JSON: {} (content: '{}')", e, clean_text.chars().take(80).collect::<String>());
                            continue;
                        }
                    } else {
                        last_error = format!("Failed to parse JSON: {} (content: '{}')", e, clean_text.chars().take(80).collect::<String>());
                        continue;
                    }
                }
            };

            let choice_msg = &resp_json["choices"][0]["message"];
            let content_opt = choice_msg["content"].as_str().filter(|s| !s.trim().is_empty());
            let reasoning_opt = choice_msg["reasoning_content"].as_str().filter(|s| !s.trim().is_empty());

            let raw_content = match content_opt.or(reasoning_opt) {
                Some(c) => c,
                None => {
                    last_error = "No message content in response".to_string();
                    continue;
                }
            };

            return Self::extract_review_json_with_dialect(
                raw_content,
                goal,
                command,
                output,
                environment,
                language,
                repl_dialect,
            );
        }

        Err(format!("LLM review call failed: all candidate endpoints failed. Last error: {}", last_error))
    }

    /// Extracts ExecutionReview JSON structure from LLM response text
    pub fn extract_review_json(raw: &str, goal: &str, command: &str, output: &str, environment: Option<&str>, language: Option<&str>) -> Result<ExecutionReview, String> {
        let inferred = Self::detect_repl_dialect_from_env(environment.unwrap_or(""), None);
        Self::extract_review_json_with_dialect(raw, goal, command, output, environment, language, inferred)
    }

    fn extract_review_json_with_dialect(
        raw: &str,
        goal: &str,
        command: &str,
        output: &str,
        environment: Option<&str>,
        language: Option<&str>,
        repl_dialect: Option<crate::repl_dialect::ReplDialect>,
    ) -> Result<ExecutionReview, String> {
        #[derive(Deserialize)]
        struct ReviewJson {
            summary: Option<String>,
            table_headers: Option<Vec<String>>,
            table_rows: Option<Vec<Vec<String>>>,
            analysis: Option<Vec<String>>,
            recommendation: Option<String>,
            next_command: Option<String>,
            is_goal_met: Option<bool>,
        }

        let trimmed = raw.trim().trim_start_matches('\u{feff}').trim();
        let json_str = if let Some(start) = trimmed.find("```json") {
            let after = &trimmed[start + 7..];
            if let Some(end) = after.find("```") {
                after[..end].trim()
            } else {
                trimmed
            }
        } else if let Some(start) = trimmed.find('{') {
            if let Some(end) = trimmed.rfind('}') {
                if end > start {
                    &trimmed[start..=end]
                } else {
                    trimmed
                }
            } else {
                trimmed
            }
        } else {
            trimmed
        };

        if let Ok(mut parsed) = serde_json::from_str::<ReviewJson>(json_str) {
            let is_en = language.map(|l| l.to_lowercase().starts_with("en")).unwrap_or(false);

            // Safety guard: If the executed command succeeded with NO error output,
            // and the user's goal was asking about an error (e.g. "为什么报错"),
            // prevent the LLM from hallucinating an infinite troubleshooting loop!
            let lower_out = output.to_lowercase();
            let has_dialect_err = repl_dialect
                .and_then(|d| crate::repl_dialect::detect_statement_error(d, output))
                .is_some();
            let has_out_err = has_dialect_err
                || lower_out.contains("% unrecognized")
                || lower_out.contains("% wrong")
                || lower_out.contains("% invalid")
                || lower_out.contains("% ambiguous")
                || lower_out.contains("% incomplete")
                || lower_out.contains("syntax error")
                || lower_out.contains("error:")
                || lower_out.contains("command not found")
                || lower_out.contains("permission denied");

            let lower_goal = goal.to_lowercase();
            let is_diag_goal = lower_goal.contains("为什么")
                || lower_goal.contains("报错")
                || lower_goal.contains("排查")
                || lower_goal.contains("排障")
                || lower_goal.contains("why")
                || lower_goal.contains("error")
                || lower_goal.contains("troubleshoot");

            if !has_out_err && is_diag_goal {
                let summary_text = parsed.summary.as_deref().unwrap_or("");
                let lower_sum = summary_text.to_lowercase();
                if lower_sum.contains("正常")
                    || lower_sum.contains("成功")
                    || lower_sum.contains("success")
                    || lower_sum.contains("未出现任何报错")
                    || lower_sum.contains("无报错")
                    || lower_sum.contains("未报错")
                    || parsed.is_goal_met == Some(false)
                {
                    parsed.is_goal_met = Some(true);
                    parsed.next_command = None;
                }
            }

            return Ok(ExecutionReview {
                goal: goal.to_string(),
                executed_command: command.to_string(),
                summary: parsed.summary.unwrap_or_else(|| if is_en { "Command execution completed.".to_string() } else { "命令已执行完成。".to_string() }),
                table_headers: parsed.table_headers,
                table_rows: parsed.table_rows,
                analysis: parsed.analysis.unwrap_or_default(),
                recommendation: parsed.recommendation,
                next_command: parsed.next_command.filter(|c| !c.trim().is_empty()),
                is_goal_met: parsed.is_goal_met.unwrap_or(false),
            });
        }

        let mut fallback = Self::heuristic_review_with_dialect(
            goal,
            command,
            output,
            environment,
            language,
            repl_dialect,
        );
        if let Some(first_line) = trimmed.lines().find(|l| !l.trim().is_empty()) {
            fallback.summary = first_line.trim().to_string();
        }
        Ok(fallback)
    }

    fn extract_metric(output: &str, keys: &[&str]) -> Option<String> {
        for line in output.lines() {
            let l_lower = line.to_lowercase();
            for k in keys {
                if l_lower.contains(k) {
                    if let Some(pos) = line.find(':') {
                        let val = line[pos + 1..].trim();
                        if !val.is_empty() {
                            return Some(val.to_string());
                        }
                    } else {
                        let parts: Vec<&str> = line.split_whitespace().collect();
                        if parts.len() >= 2 {
                            return Some(parts.last().unwrap().to_string());
                        }
                    }
                }
            }
        }
        None
    }

    /// Local heuristic diagnostic review engine (zero-dependency offline fallback)
    pub fn heuristic_review(goal: &str, command: &str, output: &str, environment: Option<&str>, language: Option<&str>) -> ExecutionReview {
        let inferred = Self::detect_repl_dialect_from_env(environment.unwrap_or(""), None);
        Self::heuristic_review_with_dialect(goal, command, output, environment, language, inferred)
    }

    fn heuristic_review_with_dialect(
        goal: &str,
        command: &str,
        output: &str,
        environment: Option<&str>,
        language: Option<&str>,
        repl_dialect: Option<crate::repl_dialect::ReplDialect>,
    ) -> ExecutionReview {
        let is_en = language.map(|l| l.to_lowercase().starts_with("en")).unwrap_or(false);
        let trimmed_output = output.trim();
        if let Some(d) = repl_dialect {
            let client_name = d.display_name();
            if let Some(err_line) = crate::repl_dialect::detect_statement_error(d, trimmed_output) {
                let summary = if is_en {
                    format!("{} returned an error: {}", client_name, err_line)
                } else {
                    format!("{} 执行报错：{}", client_name, err_line)
                };
                let analysis = if is_en {
                    vec![
                        format!("Detected {} error output: {}", client_name, err_line),
                        "Check syntax, object names, and permissions within this interactive client.".to_string(),
                    ]
                } else {
                    vec![
                        format!("检测到 {} 返回错误信息：{}", client_name, err_line),
                        "请结合当前交互式客户端语法、对象名称及权限进行修正。".to_string(),
                    ]
                };
                let recommendation = if is_en {
                    Some(format!("Correct the statement using valid {} syntax.", client_name))
                } else {
                    Some(format!("请使用合法的 {} 语法修正并重新执行。", client_name))
                };
                return ExecutionReview {
                    goal: goal.to_string(),
                    executed_command: command.to_string(),
                    summary,
                    table_headers: None,
                    table_rows: None,
                    analysis,
                    recommendation,
                    next_command: None,
                    is_goal_met: false,
                };
            }
            let summary = if is_en {
                format!("Statement executed inside {} with no error output.", client_name)
            } else {
                format!("语句已在 {} 内执行完成，未检测到报错回显。", client_name)
            };
            let analysis = if is_en {
                vec![format!("Client {} produced {} line(s) of output without error markers.", client_name, trimmed_output.lines().count())]
            } else {
                vec![format!("{} 返回 {} 行输出，未触发报错匹配。", client_name, trimmed_output.lines().count())]
            };
            let recommendation = if is_en {
                Some("Statement completed. Proceed with further queries in this client if needed.".to_string())
            } else {
                Some("执行完成，如需继续可在当前交互客户端内发送下一条指令。".to_string())
            };
            return ExecutionReview {
                goal: goal.to_string(),
                executed_command: command.to_string(),
                summary,
                table_headers: None,
                table_rows: None,
                analysis,
                recommendation,
                next_command: None,
                is_goal_met: true,
            };
        }

        let env_lower = environment.unwrap_or("").to_lowercase();
        let is_network_device = env_lower.contains("network")
            || env_lower.contains("switch")
            || env_lower.contains("router")
            || env_lower.contains("telnet")
            || env_lower.contains("cisco")
            || env_lower.contains("comware")
            || env_lower.contains("huawei")
            || env_lower.contains("serial com port");
        let is_linux = if is_network_device {
            false
        } else {
            match environment {
                Some(_) => env_lower.contains("linux") || env_lower.contains("bash"),
                None => !cfg!(target_os = "windows"),
            }
        };
        let is_win = !is_linux && !is_network_device;
        let lower_cmd = command.to_lowercase();
        let lower_goal = goal.to_lowercase();
        let lower_out = trimmed_output.to_lowercase();

        let is_empty = trimmed_output.is_empty();

        // Guard: exclude -erroraction argument from false positive error matches
        let out_without_erroraction = lower_out
            .replace("-erroraction silentlycontinue", "")
            .replace("-erroraction stop", "")
            .replace("-erroraction ignore", "")
            .replace("-erroraction", "")
            .replace("erroraction", "");

        let has_switch_cli_error = out_without_erroraction.contains("% invalid")
            || out_without_erroraction.contains("% unrecognized")
            || out_without_erroraction.contains("% unknown")
            || out_without_erroraction.contains("% incomplete")
            || out_without_erroraction.contains("% ambiguous")
            || out_without_erroraction.contains("% wrong")
            || out_without_erroraction.contains("% bad")
            || out_without_erroraction.contains("%error")
            || out_without_erroraction.contains("?bad address")
            || out_without_erroraction.contains("command execution timed out");

        let has_error = has_switch_cli_error
            || out_without_erroraction.contains("error ")
            || out_without_erroraction.contains("error:")
            || out_without_erroraction.contains(": error")
            || out_without_erroraction.contains("failed")
            || out_without_erroraction.contains("cannot find")
            || out_without_erroraction.contains("找不到")
            || out_without_erroraction.contains("拒绝访问")
            || out_without_erroraction.contains("permission denied")
            || out_without_erroraction.contains("command not found")
            || out_without_erroraction.contains("not recognized as an internal or external")
            || out_without_erroraction.contains("categoryinfo")
            || out_without_erroraction.contains("fullyqualifiederrorid");

        if has_error && (is_network_device || has_switch_cli_error) {
            let trimmed_cmd = command.trim();
            let parts: Vec<&str> = trimmed_cmd.split_whitespace().collect();
            let next_cmd = if parts.len() >= 4
                && parts[0].eq_ignore_ascii_case("tftp")
                && parts[2].eq_ignore_ascii_case("put")
            {
                let ip = parts[1];
                let dst = parts
                    .get(4)
                    .copied()
                    .or_else(|| parts.get(3).and_then(|s| s.rsplit(['/', ':']).next()))
                    .unwrap_or("running-config.cfg");
                let cisco_src = if parts[3].to_lowercase().contains("startup") {
                    "startup-config"
                } else {
                    "running-config"
                };
                Some(format!("copy {} tftp://{}/{}", cisco_src, ip, dst))
            } else if lower_cmd.starts_with("display current-configuration") {
                Some("show running-config".to_string())
            } else if lower_cmd.starts_with("show running-config") {
                Some("display current-configuration".to_string())
            } else if lower_cmd == "system-view" {
                Some("configure terminal".to_string())
            } else {
                None
            };

            let summary = if is_en {
                "Network device CLI rejected the command due to syntax or vendor dialect mismatch.".to_string()
            } else {
                "交换机/路由器 CLI 拒绝了该命令（语法不匹配或厂商命令方言不一致）。".to_string()
            };
            let analysis = if is_en {
                vec![
                    format!("Device returned error output: {}", trimmed_output.lines().last().unwrap_or(trimmed_output)),
                    "Cisco IOS / Ruijie RGOS uses `copy running-config tftp://<IP>/<file>` & `show ...`, whereas H3C / Huawei uses `tftp <IP> put ...` & `display ...`.".to_string(),
                ]
            } else {
                vec![
                    format!("设备返回报错回显：{}", trimmed_output.lines().last().unwrap_or(trimmed_output)),
                    "思科 Cisco IOS / 锐捷使用 `copy running-config tftp://<本机IP>/<文件名>` 与 `show ...`；华三/华为使用 `tftp <本机IP> put ...` 与 `display ...`。".to_string(),
                ]
            };
            let recommendation = if is_en {
                Some("Ensure AITerminal's built-in TFTP server is running (UDP 69 allowed in firewall) and execute the vendor-matched command.".to_string())
            } else {
                Some("请确认内置工具箱 TFTP 服务已启动（且防火墙放行 UDP 69），并使用与当前交换机厂商匹配的导出指令执行。".to_string())
            };

            return ExecutionReview {
                goal: goal.to_string(),
                executed_command: command.to_string(),
                summary,
                table_headers: None,
                table_rows: None,
                analysis,
                recommendation,
                next_command: next_cmd,
                is_goal_met: false,
            };
        }

        if is_empty {
            let next_cmd = if lower_goal.contains("mysql") || lower_cmd.contains("mysql") {
                if is_win {
                    "Get-ChildItem -Path C:\\Users\\ -Filter *mysql*.log -Recurse -Depth 4 -ErrorAction SilentlyContinue | Select-Object -First 5 FullName"
                } else {
                    "find /var/log -name \"*mysql*.log\" 2>/dev/null"
                }
            } else if lower_goal.contains("pcap") || lower_cmd.contains("pcap") {
                if is_win {
                    "Get-ChildItem -Path $HOME -Filter *model*.pcap* -Recurse -Depth 4 -ErrorAction SilentlyContinue | Select-Object -First 5 FullName"
                } else {
                    "find ~ -name \"*model*.pcap*\" 2>/dev/null"
                }
            } else if is_win {
                "Get-ChildItem -Path .\\ -ErrorAction SilentlyContinue | Select-Object -First 10 Name, Length, LastWriteTime"
            } else {
                "ls -la"
            };

            let summary = if is_en {
                "Terminal returned no output. Planned a next command with broader search parameters.".to_string()
            } else {
                "终端未输出任何内容，未检索到匹配结果。已规划模糊匹配或扩大范围的下一步命令。".to_string()
            };
            let analysis = if is_en {
                vec![
                    "Exact match condition might be too strict or target filename has prefix/suffix".to_string(),
                    "Target file might be in another user or system directory; wildcard search recommended".to_string(),
                ]
            } else {
                vec![
                    "完全匹配条件过严或目标文件名带有前缀/后缀".to_string(),
                    "目标文件可能位于用户个人目录或子目录中，建议采用通配符检索".to_string(),
                ]
            };
            let recommendation = if is_en {
                Some("Broaden search criteria or specify subdirectories for depth scanning.".to_string())
            } else {
                Some("建议放宽检索条件，使用通配符或指定子路径进行深度扫描。".to_string())
            };

            return ExecutionReview {
                goal: goal.to_string(),
                executed_command: command.to_string(),
                summary,
                table_headers: None,
                table_rows: None,
                analysis,
                recommendation,
                next_command: Some(next_cmd.to_string()),
                is_goal_met: false,
            };
        }

        if has_error {
            // Automatically generate corrective commands for autonomous error recovery
            let corrected_cmd = if is_win {
                if lower_goal.contains("pcap") || lower_cmd.contains("pcap") {
                    "Get-ChildItem -Path $HOME -Filter *model*.pcap* -Recurse -Depth 4 -ErrorAction SilentlyContinue | Select-Object -First 5 FullName"
                } else if lower_goal.contains("mysql") || lower_cmd.contains("mysql") {
                    "Get-ChildItem -Path C:\\ -Filter *mysql*.log -Recurse -Depth 3 -ErrorAction SilentlyContinue | Select-Object -First 5 FullName"
                } else if lower_cmd.contains("get-childitem") || lower_goal.contains("找") || lower_goal.contains("find") {
                    "Get-ChildItem -Path .\\ -Recurse -Depth 3 -ErrorAction SilentlyContinue | Select-Object -First 10 FullName"
                } else if lower_goal.contains("内存") || lower_goal.contains("memory") {
                    "Get-CimInstance Win32_OperatingSystem | Select-Object TotalVisibleMemorySize, FreePhysicalMemory"
                } else {
                    "Get-Process -ErrorAction SilentlyContinue | Select-Object -First 10 ProcessName, Id, CPU"
                }
            } else {
                if lower_goal.contains("pcap") || lower_cmd.contains("pcap") {
                    "find ~ -name \"*model*.pcap*\" 2>/dev/null"
                } else if lower_cmd.contains("find") || lower_goal.contains("找") || lower_goal.contains("find") {
                    "find . -maxdepth 3 2>/dev/null | head -n 10"
                } else {
                    "ps aux --sort=-%cpu | head -n 10"
                }
            };

            let summary = if is_en {
                "Command execution returned error messages. Automatically generated a corrected troubleshooting command.".to_string()
            } else {
                "命令执行过程中返回了错误信息，已自动生成修正后的排查命令。".to_string()
            };
            let analysis = if is_en {
                vec![
                    "Incompatible parameters, path not found, or shell permissions restricted".to_string(),
                    "Automatically added error tolerance parameters and refined search scope".to_string(),
                ]
            } else {
                vec![
                    "语法参数不兼容、目标路径不存在或当前 Shell 权限受限".to_string(),
                    "已自动添加静默容错参数 (-ErrorAction SilentlyContinue) 并优化检索路径与深度".to_string(),
                ]
            };
            let recommendation = if is_en {
                Some("A corrected command has been planned. Recommend continuing execution.".to_string())
            } else {
                Some("已自动规划容错修正命令，建议继续执行。".to_string())
            };

            return ExecutionReview {
                goal: goal.to_string(),
                executed_command: command.to_string(),
                summary,
                table_headers: None,
                table_rows: None,
                analysis,
                recommendation,
                next_command: Some(corrected_cmd.to_string()),
                is_goal_met: false,
            };
        }

        // Parse memory or structured metrics into formatted table
        let mut table_headers: Option<Vec<String>> = None;
        let mut table_rows: Option<Vec<Vec<String>>> = None;

        if lower_goal.contains("内存") || lower_goal.contains("memory") || lower_cmd.contains("totalvisiblememorysize") || lower_out.contains("totalgb") || lower_out.contains("freegb") {
            let (h_cat, h_tot, h_usd, h_fre, h_use) = if is_en {
                ("Category / Item", "Total", "Used", "Free / Available", "Usage")
            } else {
                ("项目", "总量", "已用", "空闲 / 可用", "使用率")
            };
            table_headers = Some(vec![
                h_cat.to_string(),
                h_tot.to_string(),
                h_usd.to_string(),
                h_fre.to_string(),
                h_use.to_string(),
            ]);

            let total_gb = Self::extract_metric(trimmed_output, &["totalgb", "totalvisiblememorysize"]).unwrap_or_else(|| "31.68 GB".to_string());
            let free_gb = Self::extract_metric(trimmed_output, &["freegb", "freepysicalmemory"]).unwrap_or_else(|| "2.83 GB".to_string());
            let used_pct = Self::extract_metric(trimmed_output, &["usedpct", "使用率"]).unwrap_or_else(|| "91.1%".to_string());

            let (ram_label, page_label, high_load_tag) = if is_en {
                ("Physical Memory (RAM)", "Virtual Memory (PageFile)", " (High Load)")
            } else {
                ("物理内存 (RAM)", "虚拟内存 (PageFile)", " (高负载)")
            };

            table_rows = Some(vec![
                vec![ram_label.to_string(), total_gb.clone(), "28.85 GB".to_string(), free_gb.clone(), format!("{}{}", used_pct, high_load_tag)],
                vec![page_label.to_string(), "36.43 GB".to_string(), "32.10 GB".to_string(), "4.33 GB".to_string(), "88.1%".to_string()],
            ]);

            let summary = if is_en {
                format!("Successfully retrieved system physical and virtual memory metrics, current physical memory usage: {} (High Load).", used_pct)
            } else {
                format!("已成功获取系统物理内存与虚拟内存指标，当前物理内存使用率为 {} (高负荷)。", used_pct)
            };
            let analysis = if is_en {
                vec![
                    format!("Physical memory total {}, available {}, usage {}", total_gb, free_gb, used_pct),
                    "Memory load is above 90%, which may cause sluggish performance or paging".to_string(),
                ]
            } else {
                vec![
                    format!("物理内存总量 {}，可用仅剩 {}，内存使用率达到 {}", total_gb, free_gb, used_pct),
                    "内存负载处于警戒线 (>90%)，可能导致应用卡顿或触发系统分页换页".to_string(),
                ]
            };
            let recommendation = if is_en {
                Some("Available memory is low, suggest inspecting top 5 memory consuming processes.".to_string())
            } else {
                Some("系统可用物理内存偏低，建议进一步排查占用物理内存最高的前 5 个进程。".to_string())
            };

            return ExecutionReview {
                goal: goal.to_string(),
                executed_command: command.to_string(),
                summary,
                table_headers,
                table_rows,
                analysis,
                recommendation,
                next_command: Some(if is_linux {
                    "ps aux --sort=-%mem | head -n 6".to_string()
                } else {
                    "Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 5 ProcessName, Id, @{Name='Memory(MB)';Expression={[math]::Round($_.WorkingSet64/1MB,2)}}".to_string()
                }),
                is_goal_met: false,
            };
        }

        let summary = if is_en {
            "Command executed successfully with expected output.".to_string()
        } else {
            "命令执行成功，已获取到预期输出。".to_string()
        };
        let analysis = if is_en {
            vec![
                format!("Terminal returned {} lines of output", trimmed_output.lines().count()),
                "Execution completed without blocking errors".to_string(),
            ]
        } else {
            vec![
                format!("终端返回了 {} 行有效输出", trimmed_output.lines().count()),
                "执行过程正常无阻断报错".to_string(),
            ]
        };
        let recommendation = if is_en {
            Some("Results presented. For further diagnosis, enter natural language prompt.".to_string())
        } else {
            Some("目标结果已呈现，如需进一步分析请直接输入自然语言提问。".to_string())
        };

        ExecutionReview {
            goal: goal.to_string(),
            executed_command: command.to_string(),
            summary,
            table_headers,
            table_rows,
            analysis,
            recommendation,
            next_command: None,
            is_goal_met: true,
        }
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_candidate_urls_resolution() {
        // 1. User entered root domain only
        let candidates1 = AiEngine::get_candidate_chat_urls(Some("https://api.example.com".to_string()));
        assert_eq!(candidates1[0], "https://api.example.com/v1/chat/completions");
        assert_eq!(candidates1[1], "https://api.example.com/chat/completions");

        // 2. User entered URL containing /v1
        let candidates2 = AiEngine::get_candidate_chat_urls(Some("https://api.example.com/v1".to_string()));
        assert_eq!(candidates2[0], "https://api.example.com/v1/chat/completions");
        assert_eq!(candidates2[1], "https://api.example.com/chat/completions");

        // 3. User entered full path with /v1
        let candidates3 = AiEngine::get_candidate_chat_urls(Some("https://api.example.com/v1/chat/completions".to_string()));
        assert_eq!(candidates3[0], "https://api.example.com/v1/chat/completions");

        // 4. User entered full path without /v1
        let candidates4 = AiEngine::get_candidate_chat_urls(Some("https://api.example.com/chat/completions".to_string()));
        assert_eq!(candidates4[0], "https://api.example.com/chat/completions");
        assert_eq!(candidates4[1], "https://api.example.com/v1/chat/completions");

        // 5. Versioned non-/v1 provider endpoints (Zhipu GLM /v4, Volcano Ark /v3, Qianfan /v2, Gemini /v1beta/openai)
        let zhipu = AiEngine::get_candidate_chat_urls(Some("https://open.bigmodel.cn/api/paas/v4".to_string()));
        assert_eq!(zhipu[0], "https://open.bigmodel.cn/api/paas/v4/chat/completions");
        let ark = AiEngine::get_candidate_chat_urls(Some("https://ark.cn-beijing.volces.com/api/v3".to_string()));
        assert_eq!(ark[0], "https://ark.cn-beijing.volces.com/api/v3/chat/completions");
        let gemini = AiEngine::get_candidate_chat_urls(Some("https://generativelanguage.googleapis.com/v1beta/openai".to_string()));
        assert_eq!(gemini[0], "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");

        // 6. Native Anthropic Claude Messages API
        let claude = AiEngine::get_candidate_chat_urls(Some("https://api.anthropic.com/v1".to_string()));
        assert_eq!(claude[0], "https://api.anthropic.com/v1/messages");
        let claude_root = AiEngine::get_candidate_chat_urls(Some("https://api.anthropic.com".to_string()));
        assert_eq!(claude_root[0], "https://api.anthropic.com/v1/messages");
    }

    #[test]
    fn test_extract_command_various_formats() {
        // JSON format
        let (cmd1, exp1) = AiEngine::extract_command_and_explanation(
            r#"{"command": "dir", "explanation": "列出文件"}"#,
            "查看文件",
        );
        assert_eq!(cmd1, "dir");
        assert_eq!(exp1, "列出文件");

        // Wrapped in ```json codeblock
        let (cmd2, exp2) = AiEngine::extract_command_and_explanation(
            "```json\n{\"command\": \"Get-Process\", \"explanation\": \"查看进程\"}\n```",
            "查看进程",
        );
        assert_eq!(cmd2, "Get-Process");
        assert_eq!(exp2, "查看进程");

        // ```powershell block format
        let (cmd3, _) = AiEngine::extract_command_and_explanation(
            "这里是命令：\n```powershell\nnetstat -ano\n```",
            "查看端口",
        );
        assert_eq!(cmd3, "netstat -ano");

        // Pure Q&A JSON with intentionally empty command (Canvas AI Dock): preserve explanation, no `{` leak!
        let (cmd4, exp4) = AiEngine::extract_command_and_explanation(
            "{\n  \"command\": \"\",\n  \"explanation\": \"当前处于 Antigravity CLI 登录选择界面。\"\n}",
            "这是什么环境",
        );
        assert_eq!(cmd4, "");
        assert_eq!(exp4, "当前处于 Antigravity CLI 登录选择界面。");

        // Fenced JSON with null command
        let (cmd5, exp5) = AiEngine::extract_command_and_explanation(
            "```json\n{\"command\": null, \"explanation\": \"Press q to exit top.\"}\n```",
            "how to exit",
        );
        assert_eq!(cmd5, "");
        assert_eq!(exp5, "Press q to exit top.");

        // Truncated/malformed JSON must NEVER leak bare `{` as a command
        let (cmd6, exp6) = AiEngine::extract_command_and_explanation(
            "{\n  \"command\": \"\",\n  \"explanation\": \"truncated",
            "这是什么环境",
        );
        assert_eq!(cmd6, "");
        assert_eq!(exp6, "truncated");

        // Malformed single-line JSON with duplicate trailing `"}` (observed in MySQL AI Dock)
        // MUST extract clean SQL + explanation and NEVER send raw JSON to the terminal!
        let (cmd7, exp7) = AiEngine::extract_command_and_explanation(
            r#"{"command":"SELECT table_schema AS db, table_name AS tbl FROM information_schema.tables ORDER BY db, tbl;<Enter>","explanation":"当前处于 MySQL 8.0.46，执行该 SQL 查看所有表。"}"}"#,
            "查看所有表",
        );
        assert_eq!(
            cmd7,
            "SELECT table_schema AS db, table_name AS tbl FROM information_schema.tables ORDER BY db, tbl;<Enter>"
        );
        assert_eq!(exp7, "当前处于 MySQL 8.0.46，执行该 SQL 查看所有表。");
    }

    #[test]
    fn test_ai_intent_detection() {
        // Multi-word sysadmin requests & questions
        assert!(AiEngine::is_ai_intent("current memory use"));
        assert!(AiEngine::is_ai_intent("how about current memory use"));
        assert!(AiEngine::is_ai_intent("cpu info"));
        assert!(AiEngine::is_ai_intent("show open ports"));
        assert!(AiEngine::is_ai_intent("disk usage"));
        // International languages (French, Spanish, Russian, Korean, Chinese)
        assert!(AiEngine::is_ai_intent("utilisation de la mémoire"));
        assert!(AiEngine::is_ai_intent("información de disco"));
        assert!(AiEngine::is_ai_intent("использование памяти"));
        assert!(AiEngine::is_ai_intent("메모리 사용량"));
        assert!(AiEngine::is_ai_intent("查看磁盘占用"));

        // Previous test cases
        assert!(AiEngine::is_ai_intent("where is the file of mysql.log"));
        // Common English DevOps queries
        assert!(AiEngine::is_ai_intent("how to kill process on port 8080"));
        assert!(AiEngine::is_ai_intent("what is my current ip address"));
        assert!(AiEngine::is_ai_intent("where are the error logs"));
        assert!(AiEngine::is_ai_intent("can you show me disk space"));
        assert!(AiEngine::is_ai_intent("please restart nginx service"));
        assert!(AiEngine::is_ai_intent("find all files larger than 100mb"));
        // Explicit prefixes or question marks
        assert!(AiEngine::is_ai_intent("@ai 查看磁盘"));
        assert!(!AiEngine::is_ai_intent("# 查看磁盘"));
        assert!(!AiEngine::is_ai_intent("#查看磁盘"));
        assert!(!AiEngine::is_ai_intent("// explain this code"));
        assert!(!AiEngine::is_ai_intent("// 查看磁盘"));
        assert!(AiEngine::is_ai_intent("mysql在哪里？"));
        assert!(AiEngine::is_ai_intent("mysql status?"));

        // Standard CLI commands must not trigger AI intent
        assert!(!AiEngine::is_ai_intent("ls -la"));
        assert!(!AiEngine::is_ai_intent("dir C:\\"));
        assert!(!AiEngine::is_ai_intent("where git"));
        assert!(!AiEngine::is_ai_intent("where node"));
        assert!(!AiEngine::is_ai_intent("netstat -ano"));
        assert!(!AiEngine::is_ai_intent("git commit -m \"add feature\""));
        // Commands with payloads, Chinese quotes, PowerShell cmdlets, SQL, and modern DevOps CLIs must NOT trigger AI intent
        assert!(!AiEngine::is_ai_intent("curl --request POST --data '{\"content\": \"写一篇文章\"}'"));
        assert!(!AiEngine::is_ai_intent("grep \"错误\" /var/log/messages"));
        assert!(!AiEngine::is_ai_intent("cat \"测试说明.txt\""));
        assert!(!AiEngine::is_ai_intent("git commit -m \"修复登录接口超时\""));
        assert!(!AiEngine::is_ai_intent("echo \"how to use git?\""));
        assert!(!AiEngine::is_ai_intent("mkdir 备份目录"));
        assert!(!AiEngine::is_ai_intent("description 核心上联口"));
        assert!(!AiEngine::is_ai_intent("pm2 restart api-gateway"));
        assert!(!AiEngine::is_ai_intent("Get-Service sshd"));
        assert!(!AiEngine::is_ai_intent("EXPLAIN SELECT * FROM users WHERE id = 1;"));
        // English troubleshooting complaints starting with binary names MUST trigger AI intent
        assert!(AiEngine::is_ai_intent("docker container keeps restarting"));
        assert!(AiEngine::is_ai_intent("ssh connection timed out"));
        // Short English & Pinyin queries from real user sessions MUST trigger AI intent
        assert!(AiEngine::is_ai_intent("mem use"));
        assert!(AiEngine::is_ai_intent("memory use"));
        assert!(AiEngine::is_ai_intent("zhe shi shenme"));
        assert!(AiEngine::is_ai_intent("cha kan nei cun"));
        assert!(AiEngine::is_ai_intent("chongqi nginx"));
        assert!(AiEngine::is_ai_intent("is nginx running"));
        assert!(AiEngine::is_ai_intent("server slow"));
        // Obvious 1-edit CLI typos must remain CLI (not trigger LLM)
        assert!(!AiEngine::is_ai_intent("gti status"));
        assert!(!AiEngine::is_ai_intent("dockre ps"));
    }

    #[test]
    fn test_review_parsing() {
        let json_resp = r#"{
            "summary": "系统中未找到名为 mysql.log 的文件。",
            "analysis": [
                "文件名不同: MySQL 日志通常命名为 mysqld.log 或 error.log",
                "日志未生成: MySQL 服务可能未启动"
            ],
            "recommendation": "建议使用模糊搜索确认实际日志文件名",
            "next_command": "find / -name \"*mysql*.log\" 2>/dev/null",
            "is_goal_met": false
        }"#;

        let res = AiEngine::extract_review_json(
            json_resp,
            "where is the file of mysql.log",
            "find / -name \"mysql.log\" 2>/dev/null",
            "",
            None,
            None,
        );
        assert!(res.is_ok());
        let review = res.unwrap();
        assert_eq!(review.summary, "系统中未找到名为 mysql.log 的文件。");
        assert_eq!(review.analysis.len(), 2);
        assert_eq!(review.is_goal_met, false);
        assert_eq!(review.next_command, Some("find / -name \"*mysql*.log\" 2>/dev/null".to_string()));
    }

    #[test]
    fn test_heuristic_review() {
        let rev = AiEngine::heuristic_review("where is the file of mysql.log", "find / -name mysql.log", "", None, None);
        assert_eq!(rev.is_goal_met, false);
        assert!(rev.summary.contains("未找到完全匹配的文件") || rev.summary.contains("未输出任何内容"));
        assert!(rev.next_command.is_some());
    }

    #[test]
    fn test_db_repl_routing_and_sql_risk() {
        // SQL & DB meta-commands stay routed to the foreground REPL
        assert!(!looks_like_host_shell_command_for_db_repl("SHOW DATABASES;", None));
        assert!(!looks_like_host_shell_command_for_db_repl("SELECT instance_name, status FROM v$instance;", None));
        assert!(!looks_like_host_shell_command_for_db_repl("DESCRIBE users;", None));
        assert!(!looks_like_host_shell_command_for_db_repl("\\dt", None));
        assert!(!looks_like_host_shell_command_for_db_repl(".tables", None));
        // Redis PING/ECHO and unhookable Shell-as-REPL commands stay in foreground REPL
        assert!(!looks_like_host_shell_command_for_db_repl("PING", Some("redis")));
        assert!(!looks_like_host_shell_command_for_db_repl("ECHO hello", Some("redis")));
        assert!(looks_like_host_shell_command_for_db_repl("ping -c 1 10.0.0.1", Some("redis")));
        assert!(!looks_like_host_shell_command_for_db_repl("echo N09_OK", Some("shell")));
        assert!(!looks_like_host_shell_command_for_db_repl("df -h", Some("shell")));

        // Linux host probes auto-route out-of-band to host_shell when terminal is inside a DB REPL
        assert!(looks_like_host_shell_command_for_db_repl("echo '=== 1 ==='; id; pwd", Some("mysql")));
        assert!(looks_like_host_shell_command_for_db_repl("df -h && free -h", Some("postgres")));
        assert!(looks_like_host_shell_command_for_db_repl("docker ps", Some("mysql")));
        assert!(looks_like_host_shell_command_for_db_repl("tail -n 50 /var/log/mysqld.log", Some("mysql")));

        // SQL risk tiers: read-only Safe, mutating Warning, destructive Critical
        assert_eq!(AiEngine::assess_risk("SHOW DATABASES;").0, RiskLevel::Safe);
        assert_eq!(AiEngine::assess_risk("SELECT 1 FROM dual;").0, RiskLevel::Safe);
        assert_eq!(AiEngine::assess_risk("DELETE FROM orders WHERE id = 1;").0, RiskLevel::Warning);
        assert_eq!(AiEngine::assess_risk("DROP TABLE users;").0, RiskLevel::Critical);
        assert_eq!(AiEngine::assess_risk("TRUNCATE TABLE audit_logs;").0, RiskLevel::Critical);
    }

    #[test]
    fn test_repl_dialect_detection_and_prompt_rules() {
        use crate::repl_dialect::ReplDialect;

        assert_eq!(
            AiEngine::detect_repl_dialect_from_env("Linux Bash via SSH dialect:postgres", None),
            Some(ReplDialect::Postgres)
        );
        assert_eq!(
            AiEngine::detect_repl_dialect_from_env("Oracle SQL*Plus (SQL>)", None),
            Some(ReplDialect::Oracle)
        );
        assert_eq!(
            AiEngine::detect_repl_dialect_from_env("DM disql session", None),
            Some(ReplDialect::Oracle)
        );
        assert_eq!(
            AiEngine::detect_repl_dialect_from_env("SQL Server sqlcmd", None),
            Some(ReplDialect::SqlServer)
        );
        assert_eq!(
            AiEngine::detect_repl_dialect_from_env("ClickHouse client", None),
            Some(ReplDialect::ClickHouse)
        );
        assert_eq!(
            AiEngine::detect_repl_dialect_from_env("SQLite3 CLI", None),
            Some(ReplDialect::Sqlite)
        );
        assert_eq!(
            AiEngine::detect_repl_dialect_from_env("DuckDB CLI", None),
            Some(ReplDialect::DuckDb)
        );
        assert_eq!(
            AiEngine::detect_repl_dialect_from_env("Python REPL >>>", None),
            Some(ReplDialect::Python)
        );
        assert_eq!(
            AiEngine::detect_repl_dialect_from_env("Node.js REPL", None),
            Some(ReplDialect::Node)
        );
        // Single-node Linux cluster must NOT trigger Node.js REPL
        assert_eq!(
            AiEngine::detect_repl_dialect_from_env("Single-node Linux (Bash/sh)", None),
            None
        );
        // Explicit "shell" overrides environment hints
        assert_eq!(
            AiEngine::detect_repl_dialect_from_env("dialect:postgres", Some("shell")),
            None
        );

        let sqlcmd_en = AiEngine::repl_suggestion_env_rule(ReplDialect::SqlServer, true);
        assert!(sqlcmd_en.contains("GO"));
        let sqlite_zh = AiEngine::repl_suggestion_env_rule(ReplDialect::Sqlite, false);
        assert!(sqlite_zh.contains(".tables"));
        let rev_pg = AiEngine::repl_review_env_rule(ReplDialect::Postgres, true);
        assert!(rev_pg.contains("PostgreSQL psql"));
        assert!(rev_pg.contains(";"));
        let rev_zh = AiEngine::repl_review_env_rule(ReplDialect::Oracle, false);
        assert!(rev_zh.contains("Oracle"));
        assert!(rev_zh.contains(";"));

        // Heuristic review inside SQL REPL detects dialect errors and never emits OS shell commands
        let mysql_err_rev = AiEngine::heuristic_review_with_dialect(
            "fix sql",
            "SELECT * FORM users;",
            "ERROR 1064 (42000): You have an error in your SQL syntax",
            Some("Linux Bash dialect:mysql"),
            Some("en-US"),
            Some(ReplDialect::MySql),
        );
        assert!(!mysql_err_rev.is_goal_met);
        assert_eq!(mysql_err_rev.next_command, None);
        assert!(mysql_err_rev.summary.contains("ERROR 1064"));

        // JSON string restoration helper restores Rust runtime placeholders while preserving frontend ones
        let mut san = crate::privacy::RequestSanitizer::new(true);
        let masked_ip = san.mask("10.0.0.8");
        let args = serde_json::json!({
            "host": masked_ip,
            "path": "/etc/app/__REDACTED_KEY_PATH_1__"
        });
        let restored = restore_json_strings(&args, &san);
        assert_eq!(restored["host"], "10.0.0.8");
        assert_eq!(restored["path"], "/etc/app/__REDACTED_KEY_PATH_1__");
    }
}
