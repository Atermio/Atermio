mod http_client;
mod intent_risk;
mod review;
mod tools;
use intent_risk::{
    looks_like_host_shell_command_for_db_repl, HostShellDialect,
};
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

fn global_command_allowlist_store() -> &'static Mutex<Vec<String>> {
    static ALLOWLIST: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
    ALLOWLIST.get_or_init(|| Mutex::new(Vec::new()))
}

fn normalize_allowlist_cmd(cmd: &str) -> String {
    cmd.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn wildcard_glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_idx: Option<usize> = None;
    let mut match_idx: usize = 0;
    while ti < t.len() {
        if pi < p.len() && p[pi] == t[ti] {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

#[tauri::command]
pub fn sync_global_command_allowlist(rules: Vec<String>) {
    AiEngine::set_global_command_allowlist(rules);
}

impl AiEngine {
    pub fn set_global_command_allowlist(rules: Vec<String>) {
        let cleaned: Vec<String> = rules
            .into_iter()
            .map(|r| r.trim().to_string())
            .filter(|r| !r.is_empty() && r != "*")
            .collect();
        if let Ok(mut guard) = global_command_allowlist_store().lock() {
            *guard = cleaned;
        }
    }

    pub fn get_global_command_allowlist() -> Vec<String> {
        global_command_allowlist_store()
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    /// Checks whether a command matches any rule in an allowlist (exact normalized match or `*` glob).
    /// Bare `*` rules are always ignored for safety.
    pub fn matches_command_allowlist(command: &str, rules: &[String]) -> bool {
        let norm_cmd = normalize_allowlist_cmd(command);
        if norm_cmd.is_empty() {
            return false;
        }
        for raw_rule in rules {
            let norm_rule = normalize_allowlist_cmd(raw_rule);
            if norm_rule.is_empty() || norm_rule == "*" {
                continue;
            }
            if norm_rule.contains('*') {
                if wildcard_glob_match(&norm_rule, &norm_cmd) {
                    return true;
                }
            } else if norm_rule == norm_cmd {
                return true;
            }
        }
        false
    }

    pub fn matches_global_command_allowlist(command: &str) -> bool {
        let rules = Self::get_global_command_allowlist();
        Self::matches_command_allowlist(command, &rules)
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
                    "No AI API Key configured. Open Settings → System Settings → Model Provider in the top menu bar (or click the model indicator in the bottom-right status bar) to configure your API Key (DeepSeek, Alibaba Qwen, OpenAI, etc.) or enable local offline Ollama."
                } else {
                    "未检测到配置的 AI 模型 API Key。请点击顶部菜单栏【设置 → 系统设置 → 大模型接入】（或右下角状态栏模型入口）配置你的 API Key（支持 DeepSeek、阿里云通义千问、OpenAI 等）或启用本地离线 Ollama。"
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
        let host_shell_dialect = Self::detect_host_shell_dialect(&shell_name);

        let is_en = language.as_deref().map(|l| l.to_lowercase().starts_with("en")).unwrap_or(false);

        let env_rules = if let Some(d) = repl_dialect {
            Self::repl_suggestion_env_rule(d, is_en)
        } else if is_generic_sql_repl {
            if is_en {
                "【CRITICAL SUB-CLI CONSTRAINT】: The user is currently inside an interactive SQL Database CLI (`mysql>` / `psql` / `sqlite3`)! You MUST generate a valid SQL statement or database CLI meta-command (such as `SHOW FULL PROCESSLIST;`, `SELECT ...;`, `\\dt`), NOT Linux Bash or PowerShell commands!".to_string()
            } else {
                "【极端重要子终端环境限制】：用户当前正处于交互式 SQL 数据库命令行内部（如 `mysql>` / `psql` / `sqlite3`）！你必须且只能生成可直接在该数据库提示符下执行的标准 SQL 语句或数据库元命令（如 `SHOW FULL PROCESSLIST;`、`SELECT ...;`、`\\dt` 等），绝对严禁生成 Linux Bash 或 PowerShell 宿主系统命令！".to_string()
            }
        } else if is_network_device {
            if is_en {
                "【CRITICAL ENVIRONMENT CONSTRAINT】: Current execution environment is a Network Appliance / Switch CLI! Inspect the active Device Prompt in the environment/context to match the exact vendor syntax:\n  - Cisco IOS / Ruijie RGOS (`Switch#`, `Switch>`, `Router(config)#` — ends with `#` or `>` without `<...>`): Use Cisco syntax ONLY (`show running-config`, `show ip interface brief`, `configure terminal`, `copy running-config tftp://<LAN_IP>/running-config.cfg`, `write memory`). NEVER generate H3C/Huawei commands like `display ...`, `system-view`, or `tftp <ip> put`!\n  - H3C Comware / Huawei VRP (`<Switch>`, `[Switch]` — wrapped in `<...>` or `[...]`): Use Comware/VRP syntax (`display current-configuration`, `display interface brief`, `system-view`, `tftp <LAN_IP> put startup.cfg startup.cfg`, `save`).\n  - Built-in TFTP/FTP/HTTP Toolbox Rule: Whenever exporting/backing up switch configs, ALWAYS call `get_local_network_ips` AND `manage_tftp_server(action=\"start\", allow_write=true, allow_overwrite=true)` BEFORE returning the switch export command (and NEVER use `127.0.0.1`!). Strictly DO NOT generate Linux Bash or Windows PowerShell commands!".to_string()
            } else {
                "【极端重要网络设备厂商语法限制】：当前执行环境为交换机/路由器命令行界面！你必须严格根据环境描述与终端上下文中的【设备提示符样式】精准区分厂商语法，严禁混用：\n  - 思科 Cisco IOS / 锐捷 RGOS（提示符如 `Switch#`、`Switch>`、`Switch(config)#`，以 `#` 或 `>` 结尾且无尖括号）：必须且只能使用思科系命令（查看配置 `show running-config`、查看接口 `show ip interface brief`、进入配置模式 `configure terminal`、导出配置 `copy running-config tftp://<本机局域网IP>/running-config.cfg`、保存配置 `write memory`），绝对严禁生成华三/华为的 `display ...`、`system-view` 或 `tftp <ip> put ...`！\n  - 华三 H3C Comware / 华为 VRP（提示符如 `<H3C>`、`[H3C]`、`<Huawei>`，带尖括号或方括号）：使用华三/华为命令（`display current-configuration`、`system-view`、`tftp <本机局域网IP> put startup.cfg startup.cfg`、`save`）。\n  - 【内置工具箱自动联动】：若用户要求用 TFTP/FTP/HTTP 导出配置或传文件，在返回交换机命令前，你必须先调用 `get_local_network_ips` 获取本机真实局域网 IP（绝不可用 `127.0.0.1`），并立即调用 `manage_tftp_server(action=\"start\", allow_write=true, allow_overwrite=true)` 先将本机内置 TFTP 服务启动起来！绝对严禁生成任何 Linux Bash 或 Windows PowerShell 命令！".to_string()
            }
        } else {
            Self::host_shell_suggestion_env_rule(host_shell_dialect, is_en)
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
            let mut non_stream_empty_retried = false;
            let sess_id_for_ev = session_context
                .as_ref()
                .map(|s| s.id.clone())
                .unwrap_or_default();

            for round in 0..6 {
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

                if let Some(upstream_err) = http_client::extract_upstream_error_message(&resp_json) {
                    return Err(format!("Upstream LLM API error: {}", upstream_err));
                }

                let choice_msg = &resp_json["choices"][0]["message"];

                // Handle OpenAI function/tool calls if returned by the model
                if let Some(tool_calls) = choice_msg.get("tool_calls").and_then(|tc| tc.as_array()) {
                    if !tool_calls.is_empty() && active_tools && round < 5 {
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

                let raw_content_owned = match Self::extract_choice_message_text(choice_msg) {
                    Some(c) => c,
                    None => {
                        // Automatic single non-streaming fallback when SSE stream yields empty content
                        // (e.g., proxy buffered/corrupted SSE or reasoning-only stream mismatch)
                        if stream_enabled && !non_stream_empty_retried {
                            stream_enabled = false;
                            non_stream_empty_retried = true;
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
                            continue;
                        }
                        // If model spent the final round emitting tool_calls without text, force one final text-only round
                        if active_tools
                            && choice_msg
                                .get("tool_calls")
                                .and_then(|tc| tc.as_array())
                                .is_some_and(|a| !a.is_empty())
                        {
                            active_tools = false;
                            continue;
                        }
                        return Err(Self::describe_empty_choice(&resp_json));
                    }
                };
                let raw_content = raw_content_owned.as_str();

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
                    let mut s_owned = sess.clone();
                    if s_owned.key_path.as_deref().map(str::trim).unwrap_or("").is_empty() {
                        if let Some(mk_id) = s_owned
                            .managed_key_id
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                        {
                            if let Some(app_handle) = app {
                                if let Some(vm) = app_handle.try_state::<crate::vault::VaultManager>() {
                                    if let Ok((key_path, key_pass)) = vm.materialize_managed_key_path(&mk_id) {
                                        s_owned.key_path = Some(key_path.to_string_lossy().to_string());
                                        if s_owned.password.as_deref().map(str::trim).unwrap_or("").is_empty() {
                                            if let Some(kp) = key_pass {
                                                s_owned.password = Some(kp);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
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
                            true,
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

    /// Extracts non-empty assistant text from `choices[0].message`, supporting string `content`,
    /// structured content part arrays (`[{"type":"text","text":"..."}]`), `reasoning_content`,
    /// `reasoning`, `thinking`, and `refusal`.
    fn extract_choice_message_text(choice_msg: &serde_json::Value) -> Option<String> {
        let extract_val = |v: &serde_json::Value| -> Option<String> {
            if let Some(s) = v.as_str() {
                if !s.trim().is_empty() {
                    return Some(s.to_string());
                }
            } else if let Some(arr) = v.as_array() {
                let mut joined = String::new();
                for part in arr {
                    if let Some(t) = part
                        .get("text")
                        .or_else(|| part.get("thinking"))
                        .or_else(|| part.get("content"))
                        .and_then(|x| x.as_str())
                    {
                        joined.push_str(t);
                    } else if let Some(s) = part.as_str() {
                        joined.push_str(s);
                    }
                }
                if !joined.trim().is_empty() {
                    return Some(joined);
                }
            }
            None
        };

        for key in ["content", "reasoning_content", "reasoning", "thinking", "refusal"] {
            if let Some(val) = choice_msg.get(key) {
                if let Some(text) = extract_val(val) {
                    return Some(text);
                }
            }
        }
        None
    }

    fn describe_empty_choice(resp_json: &serde_json::Value) -> String {
        if let Some(upstream_err) = http_client::extract_upstream_error_message(resp_json) {
            return format!("Upstream API error: {}", upstream_err);
        }
        let choices = resp_json.get("choices").and_then(|c| c.as_array());
        if choices.map(|a| a.is_empty()).unwrap_or(true) {
            return "LLM returned empty choices array (no message in response)".to_string();
        }
        let choice0 = &resp_json["choices"][0];
        let finish_reason = choice0
            .get("finish_reason")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown");
        let tc_count = choice0
            .get("message")
            .and_then(|m| m.get("tool_calls"))
            .and_then(|t| t.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        if tc_count > 0 {
            format!(
                "LLM returned empty content (finish_reason={}, tool_calls={})",
                finish_reason, tc_count
            )
        } else {
            format!(
                "LLM returned empty content (no content or reasoning_content in choices[0].message, finish_reason={})",
                finish_reason
            )
        }
    }

    /// Truncate terminal context to `max_chars` preserving the MOST RECENT (tail) characters.
    fn truncate_context_tail(text: &str, max_chars: usize) -> String {
        let limit = max_chars.clamp(2_000, 120_000);
        let char_count = text.chars().count();
        if char_count <= limit {
            return text.to_string();
        }
        let prefix = "...[earlier terminal context omitted]...\n";
        let prefix_chars = prefix.chars().count();
        let keep = limit.saturating_sub(prefix_chars).max(200);
        let skip = char_count.saturating_sub(keep);
        let start_byte = text
            .char_indices()
            .nth(skip)
            .map(|(idx, _)| idx)
            .unwrap_or(0);
        format!("{}{}", prefix, &text[start_byte..])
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
        context_max_chars: Option<usize>,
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
                    "No AI API Key configured yet. Open **Settings → System Settings → Model Provider** in the top menu bar (or click the model indicator in the bottom-right status bar) to configure your API Key (DeepSeek, Qwen, OpenAI, etc.) or point Base URL to a local Ollama endpoint."
                } else {
                    "尚未检测到 AI 模型 API Key。请点击顶部菜单栏 **【设置 → 系统设置 → 大模型接入】**（或右下角状态栏模型入口）配置 API Key（支持 DeepSeek、通义千问、OpenAI 等），或连接本地离线 Ollama 服务。"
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
                                      3. If you NEED to run a Linux/OS host command (e.g. `df -h`, `free -h`, `docker ps`, checking `/var/log/...`, host configs) WITHOUT disrupting or exiting the user's active database/TUI session, call `execute_terminal_command(command=\"<host OS command>\", target=\"host_shell\", explanation=\"...\")` — Atermio will execute it out-of-band on the underlying host shell!\n\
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

        let effective_context_max_chars = context_max_chars.unwrap_or(14_000).clamp(2_000, 120_000);
        let bounded_terminal_context =
            Self::truncate_context_tail(terminal_context, effective_context_max_chars);

        let system_prompt = if !tools_on && terminal_context.trim().is_empty() && trimmed_custom_prompt.is_some() {
            let custom_prompt = trimmed_custom_prompt.unwrap_or_default();
            // Pure offline analysis / document generation mode (e.g. session replay postmortem or SKILL distillation)
            if is_en {
                format!(
                    "{}\n\nImportant: Tool calling is disabled in this offline mode. Do NOT invoke any tools, do NOT attempt to execute live commands, and NEVER output XML/DSML/tool-call tags. Produce the final Markdown output directly based strictly on the provided content.",
                    custom_prompt
                )
            } else {
                format!(
                    "{}\n\n重要约束：当前处于离线分析模式，所有工具调用均已关闭。严禁尝试调用任何工具或执行实时终端核验命令，严禁输出任何 XML/DSML/函数调用标签，请严格基于用户提供的文本直接输出完整的最终 Markdown 内容。",
                    custom_prompt
                )
            }
        } else if !tools_on {
            // Read-only Copilot chat when user has disabled AI tools
            if is_en {
                format!(
                    r#"You are Atermio Copilot, an expert DevOps, Network Engineering, and Systems Architecture assistant.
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
                    bounded_terminal_context,
                    format!("{}{}", live_pty_context_block, kb_context_block)
                )
            } else {
                format!(
                    r#"你是 Atermio 智能运维副驾驶（AI Copilot），资深系统运维、网络工程与架构专家。
当前活跃会话环境: {}。{}

回复规范：
1. 请使用清晰的中文与结构化 Markdown 进行分析解答。
2. 当前已关闭工具调用，严禁尝试调用任何工具或输出 XML/DSML/函数调用标签。
3. 如需提供排查或修复命令，请放入独立代码块（如 ```bash、```powershell、```sql 或 ```cli），方便运维人员审阅执行。

当前实时终端 / 多窗格上下文快照：
```
{}
```{}
"#,
                    shell_name,
                    custom_block,
                    bounded_terminal_context,
                    format!("{}{}", live_pty_context_block, kb_context_block)
                )
            }
        } else if is_en {
            format!(
                r#"You are Atermio Copilot, an expert DevOps, Network Engineering, and Systems Architecture assistant embedded alongside live SSH, Local Shell, Serial, Telnet, VNC, RDP, SPICE, and X11 sessions.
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
```{}
"#,
                shell_name,
                custom_block,
                bounded_terminal_context,
                format!("{}{}", live_pty_context_block, kb_context_block)
            )
        } else {
            format!(
                r#"你是 Atermio 智能运维副驾驶（AI Copilot），与实时 SSH、本地终端、串口 Console、Telnet 交换机以及 VNC/RDP/SPICE/X11 远程桌面并排协作的高级系统与网络架构专家。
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
                bounded_terminal_context,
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
                                let allowlisted = Self::matches_global_command_allowlist(&cmd_text);
                                let needs_cmd_approval = !allowlisted
                                    && (active_approval_mode == "manual"
                                        || (active_approval_mode == "safe" && cmd_risk != RiskLevel::Safe)
                                        || cmd_risk == RiskLevel::Critical);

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
                                    } else if allowlisted {
                                        "auto_approved_allowlist".to_string()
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

                if let Some(upstream_err) = http_client::extract_upstream_error_message(&resp_json) {
                    return Err(format!("Upstream LLM API error: {}", upstream_err));
                }

                let extracted_opt = Self::extract_choice_message_text(choice_msg);
                if extracted_opt.is_none() && proposed_edits.is_empty() && stream_enabled {
                    // Retry once in non-streaming mode when SSE returns an empty assistant message
                    stream_enabled = false;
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
                    continue;
                }
                let fallback_reply = if proposed_edits.is_empty() {
                    String::new()
                } else if is_en {
                    "I have staged the configuration file changes below for your Side-by-Side Diff review.".to_string()
                } else {
                    "已为您准备好配置文件修改方案，请点击下方卡片进行双栏 Diff 对比审阅并确认落盘。".to_string()
                };
                let reply_raw = extracted_opt.unwrap_or(fallback_reply);
                if reply_raw.trim().is_empty() && proposed_edits.is_empty() {
                    return Err(Self::describe_empty_choice(&resp_json));
                }
                let reply = sanitizer.restore(&reply_raw);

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
        max_output_lines: Option<usize>,
        exit_code: Option<i32>,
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
                    exit_code,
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
            max_output_lines,
            exit_code,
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
                    exit_code,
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
        max_output_lines: Option<usize>,
        exit_code: Option<i32>,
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
        let host_shell_dialect = Self::detect_host_shell_dialect(&shell_name);
        let env_rules = if let Some(d) = repl_dialect {
            Self::repl_review_env_rule(d, is_en)
        } else if is_network_device {
            if is_en {
                "【CRITICAL ENVIRONMENT CONSTRAINT】: Current execution environment is a Network Appliance / Switch CLI! Match the exact vendor dialect shown by the Device Prompt (`Switch#`/`Switch>` = Cisco IOS/RGOS using `show ...` & `copy running-config tftp://<ip>/<file>`; `<Switch>`/`[Switch]` = H3C/Huawei using `display ...` & `tftp <ip> put ...`). Strictly DO NOT generate Linux or Windows commands!".to_string()
            } else {
                "【极端重要环境限制】：当前执行环境为网络设备 / 交换机路由器命令行界面！next_command 必须严格匹配设备提示符所属厂商语法（`Switch#`/`Switch>` 为思科 Cisco IOS / 锐捷，使用 `show ...` 与 `copy running-config tftp://<本机IP>/<文件名>`；`<Switch>`/`[Switch]` 为华三/华为，使用 `display ...` 与 `tftp <本机IP> put ...`），绝对严禁混用厂商命令或生成 Linux/Windows 命令！".to_string()
            }
        } else {
            Self::host_shell_review_env_rule(host_shell_dialect, is_en)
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
            _ => match host_shell_dialect {
                HostShellDialect::Nushell => "ps | sort-by cpu -r | first 10",
                HostShellDialect::Fish => "ps aux",
                HostShellDialect::WindowsPowerShell => "Get-Process",
                HostShellDialect::PosixUnix => "sudo ...",
            },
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

        let effective_max_lines = max_output_lines.unwrap_or(90).clamp(40, 500);
        let output_lines: Vec<&str> = output.lines().collect();
        let trimmed_output = if output_lines.len() > effective_max_lines {
            let head_keep = (effective_max_lines * 55 / 100).max(20);
            let tail_keep = effective_max_lines.saturating_sub(head_keep).max(15);
            let mut sample = output_lines[..head_keep].join("\n");
            let omit_marker = if is_en {
                "\n... [intermediate output omitted] ...\n"
            } else {
                "\n... [中间输出已省略] ...\n"
            };
            sample.push_str(omit_marker);
            sample.push_str(&output_lines[output_lines.len() - tail_keep..].join("\n"));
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

        let exit_code_line = match exit_code {
            Some(0) => {
                if is_en {
                    "\nCommand Exit Code: 0 (Success)\n".to_string()
                } else {
                    "\n命令退出码: 0（正常退出）\n".to_string()
                }
            }
            Some(code) => {
                if is_en {
                    format!(
                        "\nCommand Exit Code: {} (FAILED — non-zero exit! If the command used `&&`, subcommands after the failing segment did NOT execute; do NOT claim execution succeeded without errors.)\n",
                        code
                    )
                } else {
                    format!(
                        "\n命令退出码: {}（执行失败/非零退出！若命令包含 `&&` 串联，出错步骤之后的子命令并未执行；严禁误判为执行正常或目标已达成！）\n",
                        code
                    )
                }
            }
            None => String::new(),
        };

        let user_content = if is_en {
            format!(
                "User Goal: {}\nExecuted Command: {}{}{}Terminal Output Just Produced:\n<terminal_output>\n{}\n</terminal_output>",
                goal, command, exit_code_line, context_block, trimmed_output
            )
        } else {
            format!(
                "用户原始目标: {}\n执行的命令: {}{}{}刚刚执行的终端输出:\n<terminal_output>\n{}\n</terminal_output>",
                goal, command, exit_code_line, context_block, trimmed_output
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

            let used_stream = app.is_some() && request_id.is_some();
            let req_result = if used_stream {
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
                        Self::send_compat_chat_request(&client, url, api_key, body_map.clone()).await
                    }
                    other => other,
                }
            } else {
                Self::send_compat_chat_request(&client, url, api_key, body_map.clone()).await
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

            let mut choice_msg = resp_json["choices"][0]["message"].clone();
            let mut extracted = Self::extract_choice_message_text(&choice_msg);

            // If streaming returned empty content, automatically retry once in non-streaming mode
            if extracted.is_none() && used_stream {
                if let Ok((fb_status, fb_text)) =
                    Self::send_compat_chat_request(&client, url, api_key, body_map).await
                {
                    if fb_status.is_success() {
                        if let Ok(fb_json) = serde_json::from_str::<serde_json::Value>(
                            fb_text.trim_start_matches('\u{feff}').trim(),
                        ) {
                            choice_msg = fb_json["choices"][0]["message"].clone();
                            extracted = Self::extract_choice_message_text(&choice_msg);
                        }
                    }
                }
            }

            let raw_content_owned = match extracted {
                Some(c) => c,
                None => {
                    last_error = Self::describe_empty_choice(&resp_json);
                    continue;
                }
            };
            let raw_content = raw_content_owned.as_str();

            return Self::extract_review_json_with_dialect(
                raw_content,
                goal,
                command,
                output,
                environment,
                language,
                repl_dialect,
                exit_code,
            );
        }

        Err(format!("LLM review call failed: all candidate endpoints failed. Last error: {}", last_error))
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
        // Post-first-word prose, DevOps topics, unquoted CJK after non-file CLI, and network-jargon traps -> AI
        assert!(AiEngine::is_ai_intent("git commit the changes"));
        assert!(AiEngine::is_ai_intent("tail the error logs"));
        assert!(AiEngine::is_ai_intent("kubectl statefulsets"));
        assert!(AiEngine::is_ai_intent("git hooks"));
        assert!(AiEngine::is_ai_intent("python comprehensions"));
        assert!(AiEngine::is_ai_intent("nginx reload"));
        assert!(AiEngine::is_ai_intent("kubectl 查看崩溃的 pod 日志"));
        assert!(AiEngine::is_ai_intent("clear arp cache on both switches"));
        assert!(AiEngine::is_ai_intent("ip phones cannot register"));
        assert!(AiEngine::is_ai_intent("what's the difference between -p and -P in ssh"));
        assert!(AiEngine::is_ai_intent("fn main() { println!(\"hi\"); }"));
        // Windows `/?` help, industrial SCPI/AT/G-code, and CJK file paths -> CLI
        assert!(!AiEngine::is_ai_intent("ipconfig /?"));
        assert!(!AiEngine::is_ai_intent("del /?"));
        assert!(!AiEngine::is_ai_intent("*IDN?"));
        assert!(!AiEngine::is_ai_intent(":MEAS:VOLT:DC?"));
        assert!(!AiEngine::is_ai_intent("AT+COPS?"));
        assert!(!AiEngine::is_ai_intent("G01 X10 Y20 F500"));
        assert!(!AiEngine::is_ai_intent("cp 配置文件.yml /tmp/bak/"));
        assert!(!AiEngine::is_ai_intent("bazel info"));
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

        // Numeric cells in table_rows & string analysis must coerce cleanly instead of failing deserialization
        let numeric_table_json = r#"{
            "summary": "已检查磁盘空间",
            "table_headers": ["Filesystem", "Use%"],
            "table_rows": [["/dev/mapper/rl-root", 13]],
            "analysis": "根分区占用率较低",
            "recommendation": "暂无需立即扩容",
            "next_command": null,
            "is_goal_met": true
        }"#;
        let rev_num = AiEngine::extract_review_json(
            numeric_table_json,
            "check disk",
            "df -hT /opt",
            "/dev/mapper/rl-root xfs 70G 8.7G 62G 13% /",
            None,
            Some("zh-CN"),
        )
        .unwrap();
        assert_eq!(rev_num.summary, "已检查磁盘空间");
        assert_eq!(rev_num.table_rows.unwrap()[0][1], "13");
        assert_eq!(rev_num.analysis, vec!["根分区占用率较低"]);

        // Truncated JSON must recover summary and NEVER leak bare `{`
        let truncated_json = "{\n  \"summary\": \"findmnt 未检测到独立挂载点，导致后续 vgs/lvs 未执行\",\n  \"analysis\": [\"/opt 不是独立挂载点\"";
        let rev_trunc = AiEngine::extract_review_json_with_dialect(
            truncated_json,
            "check opt lvm",
            "df -hT /opt && findmnt /opt && vgs",
            "Filesystem Type Size\n/dev/mapper/rl-root xfs 70G",
            Some("Linux Bash"),
            Some("zh-CN"),
            None,
            Some(1),
        )
        .unwrap();
        assert_ne!(rev_trunc.summary, "{");
        assert!(rev_trunc.summary.contains("findmnt"));
        assert!(!rev_trunc.is_goal_met);

        // Bare unparseable `{` + exit_code 1 must NEVER claim success or leak `{`
        let rev_broken = AiEngine::extract_review_json_with_dialect(
            "{\n",
            "check opt lvm",
            "df -hT /opt && findmnt /opt && vgs",
            "Filesystem Type Size\n/dev/mapper/rl-root xfs 70G",
            Some("Linux Bash"),
            Some("zh-CN"),
            None,
            Some(1),
        )
        .unwrap();
        assert_ne!(rev_broken.summary, "{");
        assert!(!rev_broken.is_goal_met);
        assert!(rev_broken.summary.contains("1"));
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
            None,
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

    #[test]
    fn test_http_retry_policy_and_backoff() {
        use reqwest::StatusCode;
        assert!(AiEngine::is_retryable_http_status(StatusCode::TOO_MANY_REQUESTS));
        assert!(AiEngine::is_retryable_http_status(StatusCode::BAD_GATEWAY));
        assert!(AiEngine::is_retryable_http_status(StatusCode::SERVICE_UNAVAILABLE));
        assert!(AiEngine::is_retryable_http_status(StatusCode::GATEWAY_TIMEOUT));
        assert!(AiEngine::is_retryable_http_status(StatusCode::REQUEST_TIMEOUT));
        assert!(!AiEngine::is_retryable_http_status(StatusCode::UNAUTHORIZED));
        assert!(!AiEngine::is_retryable_http_status(StatusCode::BAD_REQUEST));
        assert!(!AiEngine::is_retryable_http_status(StatusCode::NOT_FOUND));
        assert!(!AiEngine::is_retryable_http_status(StatusCode::OK));

        // Exponential backoff defaults & Retry-After clamping (200ms .. 4000ms)
        assert_eq!(AiEngine::compute_retry_delay_ms(None, 0), 600);
        assert_eq!(AiEngine::compute_retry_delay_ms(None, 1), 1400);
        assert_eq!(AiEngine::compute_retry_delay_ms(Some("2"), 0), 2000);
        assert_eq!(AiEngine::compute_retry_delay_ms(Some("120"), 0), 4000);
        assert_eq!(AiEngine::compute_retry_delay_ms(Some("0"), 0), 200);
        assert_eq!(AiEngine::compute_retry_delay_ms(Some("invalid-date"), 1), 1400);
    }

    #[test]
    fn test_host_shell_dialect_detection_and_bilingual_rules() {
        // Non-POSIX shells detected accurately across SSH and local hosts
        assert_eq!(
            AiEngine::detect_host_shell_dialect(
                "Ubuntu 24.04 (fish, Remote SSH Host: 10.0.2.200:22, User: root)"
            ),
            HostShellDialect::Fish
        );
        assert_eq!(
            AiEngine::detect_host_shell_dialect("Linux / macOS (fish)"),
            HostShellDialect::Fish
        );
        assert_eq!(
            AiEngine::detect_host_shell_dialect("Windows 11 (nushell)"),
            HostShellDialect::Nushell
        );
        assert_eq!(
            AiEngine::detect_host_shell_dialect(
                "Debian 12 (nushell, Remote SSH Host: 10.0.2.200:22, User: ops)"
            ),
            HostShellDialect::Nushell
        );
        // Ubuntu/Debian/CentOS with zsh must resolve to PosixUnix, never Windows PowerShell
        assert_eq!(
            AiEngine::detect_host_shell_dialect(
                "Ubuntu 24.04 (zsh, Remote SSH Host: 10.0.2.200:22, User: root)"
            ),
            HostShellDialect::PosixUnix
        );
        // Hostname containing "fish" on a Bash host must NOT trigger Fish shell syntax
        assert_eq!(
            AiEngine::detect_host_shell_dialect(
                "Ubuntu 24.04 (Bash/sh, Remote SSH Host: fish-db:22, User: root)"
            ),
            HostShellDialect::PosixUnix
        );
        assert_eq!(
            AiEngine::detect_host_shell_dialect("Windows 11 (PowerShell UTF-8)"),
            HostShellDialect::WindowsPowerShell
        );

        // A fish/nushell host named "node-01" must NOT falsely trigger Node.js REPL
        assert_eq!(
            AiEngine::detect_repl_dialect_from_env(
                "Ubuntu 24.04 (fish, Remote SSH Host: node-01:22, User: root)",
                None
            ),
            None
        );
        assert_eq!(
            AiEngine::detect_repl_dialect_from_env(
                "Linux / macOS (nushell, Active Nested Target: root@py-node-01)",
                None
            ),
            None
        );

        // Bilingual suggestion and review rules for Fish and Nushell
        let fish_en = AiEngine::host_shell_suggestion_env_rule(HostShellDialect::Fish, true);
        assert!(fish_en.contains("set -gx"));
        assert!(fish_en.contains("Fish"));
        let fish_zh = AiEngine::host_shell_suggestion_env_rule(HostShellDialect::Fish, false);
        assert!(fish_zh.contains("set -gx"));
        assert!(fish_zh.contains("Fish"));

        let nu_en = AiEngine::host_shell_suggestion_env_rule(HostShellDialect::Nushell, true);
        assert!(nu_en.contains("Nushell"));
        assert!(nu_en.contains("$env."));
        let nu_zh = AiEngine::host_shell_review_env_rule(HostShellDialect::Nushell, false);
        assert!(nu_zh.contains("Nushell"));
        assert!(nu_zh.contains("$env."));

        // Offline heuristic review detects Fish and Nushell error output
        let fish_err = AiEngine::heuristic_review(
            "run tool",
            "foo_missing",
            "fish: Unknown command: foo_missing",
            Some("Ubuntu 24.04 (fish, Remote SSH Host: 10.0.2.200:22, User: root)"),
            Some("en-US"),
        );
        assert!(!fish_err.is_goal_met);

        let nu_err = AiEngine::heuristic_review(
            "run tool",
            "badcmd",
            "Error: nu::shell::external_command\n  x External command failed",
            Some("Linux / macOS (nushell)"),
            Some("en-US"),
        );
        assert!(!nu_err.is_goal_met);
    }
}
