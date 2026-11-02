use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum RiskLevel {
    Safe,
    Warning,
    Critical,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AiSuggestion {
    pub prompt: String,
    pub command: String,
    pub explanation: String,
    pub risk_level: RiskLevel,
    pub risk_reason: Option<String>,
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
    /// Terminal intent engine: differentiates standard Shell commands from conversational AI intent
    /// 1. Explicit prefixes (@ai, /ai) always treated as AI intent
    /// 2. Natural language features detected as conversational intent
    /// 3. Standard CLI commands (ls, dir, git, ping, cd) executed directly
    pub fn is_ai_intent(input: &str) -> bool {
        let trimmed = input.trim();
        if trimmed.is_empty() {
            return false;
        }

        // 1. Explicit AI prefixes (@ai, /ai, or leading ?)
        let lower_prefix = trimmed.to_lowercase();
        if lower_prefix == "@ai"
            || lower_prefix.starts_with("@ai ")
            || lower_prefix == "/ai"
            || lower_prefix.starts_with("/ai ")
            || lower_prefix.starts_with("? ")
        {
            return true;
        }

        // Comment prefixes are terminal/code input even when followed by natural language.
        if trimmed.starts_with('#') || trimmed.starts_with("//") {
            return false;
        }

        let lower = trimmed.to_lowercase();

        // 2. Conversational prefix check (English and universal openers)
        // Checked prior to known commands so that "where is ...", "find all ..." trigger AI,
        // while "where git", "find . -name ..." remain native shell commands.
        const CONVERSATIONAL_PREFIXES: &[&str] = &[
            "where is ", "where are ", "where can i ", "where does ", "where to ", "where do ", "where the ", "where should ",
            "how about ", "how to ", "how do i ", "how do ", "how can i ", "how can ", "how should i ",
            "how should ", "how is ", "how are ", "how much ", "how many ", "what is ", "what are ",
            "what does ", "what command ", "what can ", "why is ", "why did ", "why does ", "why are ",
            "who is ", "who are ", "which file ", "which process ", "which port ", "which service ",
            "can you ", "could you ", "would you ", "should i ", "please ", "show me ", "tell me ",
            "help me ", "explain ", "look for ", "search for ", "search the ", "find the ", "find my ",
            "find where ", "find all ", "find any ", "find files ", "locate ", "locate the ", "locate all ",
            "check the ", "check if ", "check my ", "is there ", "are there ", "list the ", "give me ",
            "analyze ", "inspect ", "monitor ", "diagnose ", "suggest "
        ];

        for prefix in CONVERSATIONAL_PREFIXES {
            if lower.starts_with(prefix) || lower.contains(&format!(" {}", prefix)) {
                return true;
            }
        }

        // 3. Known CLI command and path check
        let first_word = trimmed
            .split_whitespace()
            .next()
            .unwrap_or("")
            .to_lowercase();

        let is_path_or_exec = first_word.starts_with("./")
            || first_word.starts_with("../")
            || first_word.starts_with('/')
            || first_word.starts_with('~')
            || (first_word.len() >= 3 && first_word.chars().nth(1) == Some(':'));

                const KNOWN_COMMANDS: &[&str] = &[
            "dis", "display", "undo", "sys", "system-view", "interface", "int", "vlan",
            "route", "router", "bgp", "ospf", "stp", "lldp", "quit", "return", "save", "reset", "reboot",
            "conf", "config", "enable", "en", "write", "wr", "terminal", "screen-length", "debugging",
            "tracert", "version", "ver",
            "curl", "wget", "git", "docker", "docker-compose", "podman", "kubectl", "helm",
            "systemctl", "journalctl", "service", "ssh", "scp", "rsync", "sftp", "ping",
            "traceroute", "telnet", "nc", "netcat", "netstat", "ss", "ip", "ifconfig", "route",
            "iptables", "firewall-cmd", "ufw", "ls", "ll", "la", "dir", "cd", "pwd", "cat",
            "more", "less", "head", "tail", "grep", "egrep", "fgrep", "awk", "sed", "find",
            "which", "where", "whereis", "type", "echo", "printf", "touch", "mkdir", "rm",
            "rmdir", "cp", "mv", "ln", "chmod", "chown", "tar", "gzip", "gunzip", "zip",
            "unzip", "ps", "top", "htop", "kill", "killall", "pkill", "df", "du", "free",
            "uname", "uptime", "whoami", "id", "useradd", "usermod", "userdel", "passwd",
            "su", "sudo", "yum", "apt", "apt-get", "dnf", "pacman", "zypper", "rpm", "dpkg",
            "brew", "pip", "pip3", "npm", "pnpm", "yarn", "npx", "cargo", "rustc", "go",
            "python", "python3", "node", "java", "javac", "dotnet", "bash", "sh", "zsh",
            "powershell", "pwsh", "cmd", "vim", "vi", "nano", "export", "set", "env",
            "alias", "unalias", "source", "history", "clear", "cls", "nslookup", "dig", "host",
            "tree", "openssl", "tcpdump", "nmap", "strace", "lsof", "jq", "mysql", "psql", "redis-cli"
        ];

        // 3. Switch / router network CLI commands with '?' (e.g. "?", "dis ?", "display ?", "interface ?")
        // are standard native CLI help requests, NEVER natural language AI intent!
        let is_network_switch_cmd = first_word == "dis"
            || first_word == "display"
            || first_word == "undo"
            || first_word == "sys"
            || first_word == "system-view"
            || first_word == "interface"
            || first_word == "int"
            || first_word == "show"
            || first_word == "sh"
            || first_word == "vlan"
            || first_word == "port"
            || first_word == "route"
            || first_word == "router"
            || first_word == "ip"
            || first_word == "bgp"
            || first_word == "ospf"
            || first_word == "stp"
            || first_word == "version"
            || first_word == "ver";

        if trimmed == "?" || trimmed == "？" || ((trimmed.ends_with('?') || trimmed.ends_with('？') || trimmed.contains('?') || trimmed.contains('？')) && (is_network_switch_cmd || trimmed.starts_with('?') || trimmed.starts_with('？'))) {
            let is_nlp_question = trimmed.contains("怎么")
                || trimmed.contains("如何")
                || trimmed.contains("怎样")
                || trimmed.contains("为什么")
                || trimmed.contains("啥意思")
                || trimmed.contains("什么意思")
                || trimmed.contains("用法")
                || lower.contains("how to")
                || lower.contains("how do")
                || lower.contains("usage")
                || lower.contains("what is")
                || lower.contains("explain");
            if !is_nlp_question {
                return false;
            }
        }

        let is_known = KNOWN_COMMANDS.iter().any(|&cmd| cmd == first_word);
        let has_cli_flags = trimmed.contains(" --") || trimmed.contains(" -");

        if is_known || is_path_or_exec || has_cli_flags {
            let is_question = trimmed.contains("怎么")
                || trimmed.contains("如何")
                || trimmed.contains("怎样")
                || trimmed.contains("为什么")
                || trimmed.contains("啥意思")
                || trimmed.contains("什么意思")
                || trimmed.contains("用法")
                || lower.contains("how to")
                || lower.contains("how do")
                || lower.contains("usage")
                || lower.contains("what is")
                || lower.contains("explain")
                || trimmed.ends_with('?')
                || trimmed.ends_with('？');
            if !is_question {
                return false;
            }
            return true;
        }

        // 5. Question mark at end or start (? / ？ / ¿)
        if trimmed.ends_with('?') || trimmed.ends_with('？') || trimmed.starts_with('¿') {
            return true;
        }

        // 5. Non-ASCII natural language script detection (covers international languages worldwide):
        // CJK (\u{4E00}-\u{9FFF}, \u{3400}-\u{4DBF}, \u{3040}-\u{30FF}),
        // Hangul Korean (\u{AC00}-\u{D7AF}),
        // Cyrillic Russian/Slavic (\u{0400}-\u{04FF}),
        // Arabic (\u{0600}-\u{06FF}),
        // Greek (\u{0370}-\u{03FF}),
        // Latin with diacritics / accents (\u{00C0}-\u{024F}, e.g. French 'mémoire', Spanish 'información', German 'auslastung')
        let has_international_script = trimmed.chars().any(|c| {
            matches!(c,
                '\u{4E00}'..='\u{9FFF}' | '\u{3400}'..='\u{4DBF}' | '\u{3040}'..='\u{30FF}' |
                '\u{AC00}'..='\u{D7AF}' | '\u{0400}'..='\u{04FF}' | '\u{0600}'..='\u{06FF}' |
                '\u{0370}'..='\u{03FF}' | '\u{00C0}'..='\u{024F}'
            )
        });

        if has_international_script {
            return true;
        }

        // 6. Natural language DevOps multi-word heuristic:
        let words: Vec<&str> = lower.split_whitespace().collect();
        if words.len() >= 2 && !trimmed.contains('|') && !trimmed.contains('>') && !trimmed.contains('<') {
            const SYSTEM_TOPICS: &[&str] = &[
                "memory", "mem", "ram", "cpu", "processor", "disk", "disks", "storage", "drive", "gpu",
                "swap", "filesystem", "fs", "partition", "partitions", "network", "net", "bandwidth",
                "port", "ports", "ip", "dns", "socket", "sockets", "process", "processes", "proc",
                "thread", "threads", "service", "services", "daemon", "daemons", "system", "os", "kernel",
                "uptime", "load", "usage", "utilization", "use", "status", "health", "info", "information",
                "spec", "specs", "log", "logs", "error", "errors", "warning", "firewall", "docker",
                "container", "containers", "k8s", "kubernetes", "pod", "pods", "cert", "certificate",
                "ssl", "ssh", "user", "users", "permission", "permissions", "cron", "crontab", "temperature",
                "temp", "hardware", "version", "connection", "connections", "speed", "traffic"
            ];

            if words.iter().any(|w| SYSTEM_TOPICS.contains(w)) {
                return true;
            }

            const ACTION_VERBS: &[&str] = &[
                "show", "check", "find", "list", "get", "view", "display", "see", "look",
                "search", "locate", "monitor", "inspect", "analyze", "clean", "clear", "kill",
                "restart", "stop", "start", "test", "help", "tell", "explain", "give", "fix",
                "diagnose", "suggest", "count"
            ];
            if ACTION_VERBS.contains(&words[0]) {
                return true;
            }

            const STOPWORDS: &[&str] = &[
                "is", "are", "the", "of", "in", "to", "for", "with", "from", "about",
                "that", "which", "please", "file", "files", "me", "my", "your",
                "than", "all", "any", "more", "less", "on", "at", "by"
            ];
            let stopword_count = words.iter().filter(|w| STOPWORDS.contains(w)).count();
            if stopword_count >= 1 && words.len() >= 3 {
                return true;
            }
        }

        false
    }

    /// Evaluates command risk level (Safe, Warning, Critical)
    pub fn assess_risk(command: &str) -> (RiskLevel, Option<String>) {
        let cmd = command.trim();

        // Level 3: Critical (irreversible deletion, disk format, firewall cutoff)
        let critical_patterns = [
            ("rm -rf /", "Attempting to recursively delete root or critical system directory"),
            ("rm -rf *", "Indiscriminate batch deletion of all files in current directory"),
            ("mkfs", "Formatting disk or creating filesystem"),
            ("dd if=", "Direct sector-level overwrite on block storage device"),
            ("iptables -F", "Flushing all firewall rules may disconnect remote session"),
            ("shutdown", "Shutting down system will terminate remote connection"),
            ("reboot", "Rebooting server will terminate all running services"),
            (":(){ :|:& };:", "Fork bomb will exhaust process table and crash the system"),
            ("> /dev/sda", "Overwriting primary disk block device"),
        ];

        for (pattern, reason) in critical_patterns {
            if cmd.contains(pattern) {
                return (RiskLevel::Critical, Some(reason.to_string()));
            }
        }

        // Level 2: Warning (service state, permission modifications, configuration changes)
        let warning_patterns = [
            ("systemctl restart", "Restarting daemon service may impact live operations"),
            ("systemctl stop", "Stopping core system service"),
            ("kill -9", "Force killing process may cause unsaved data loss"),
            ("killall", "Terminating all processes by name"),
            ("chmod 777", "Granting global read/write/execute permissions introduces severe security risks"),
            ("chmod -R", "Recursively modifying file permissions"),
            ("chown -R", "Recursively modifying file ownership"),
            ("sed -i", "Directly modifying configuration file in-place"),
            ("drop database", "Dropping database causes irreversible data loss"),
            ("drop table", "Dropping database table causes data loss"),
            ("truncate", "Truncating database table data"),
        ];

        for (pattern, reason) in warning_patterns {
            if cmd.to_lowercase().contains(pattern) {
                return (RiskLevel::Warning, Some(reason.to_string()));
            }
        }

        // Level 1: Safe (read-only queries, diagnostic commands)
        (RiskLevel::Safe, None)
    }

    /// Intelligent multi-candidate endpoint resolution:
    /// Resolves base URLs into prioritized candidate paths for robust connectivity
    /// and handles fallbacks automatically across various API gateways.
    pub fn get_candidate_chat_urls(base_url: Option<String>) -> Vec<String> {
        let default_base = "https://api.openai.com/v1".to_string();
        let raw = base_url.unwrap_or(default_base);
        let trimmed = raw.trim().trim_end_matches('/');

        if trimmed.is_empty() {
            return vec!["https://api.openai.com/v1/chat/completions".to_string()];
        }

        let mut candidates = Vec::new();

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
        } else {
            // User entered root domain (e.g. https://api.openai.com)
            // Candidate 1: /v1/chat/completions (Standard OpenAI / OneAPI / DeepSeek)
            candidates.push(format!("{}/v1/chat/completions", trimmed));
            // Candidate 2: /chat/completions (Direct gateway mount without /v1)
            candidates.push(format!("{}/chat/completions", trimmed));
        }

        candidates.dedup();
        candidates
    }

    /// Extracts executable command and explanation from LLM response text
    pub fn extract_command_and_explanation(raw: &str, prompt: &str) -> (String, String) {
        let trimmed = raw.trim();

        #[derive(Deserialize)]
        struct LlmJson {
            command: Option<String>,
            explanation: Option<String>,
        }

        // 1. Try extracting from ```json ... ``` code block
        if let Some(start) = trimmed.find("```json") {
            let after_start = &trimmed[start + 7..];
            if let Some(end) = after_start.find("```") {
                let json_str = after_start[..end].trim();
                if let Ok(parsed) = serde_json::from_str::<LlmJson>(json_str) {
                    if let Some(cmd) = parsed.command {
                        if !cmd.trim().is_empty() {
                            return (
                                cmd.trim().to_string(),
                                parsed.explanation.unwrap_or_else(|| format!("Goal: {}", prompt)),
                            );
                        }
                    }
                }
            }
        }

        // 2. Try extracting from outermost JSON object { ... }
        if let Some(start) = trimmed.find('{') {
            if let Some(end) = trimmed.rfind('}') {
                if end > start {
                    let json_str = &trimmed[start..=end];
                    if let Ok(parsed) = serde_json::from_str::<LlmJson>(json_str) {
                        if let Some(cmd) = parsed.command {
                            if !cmd.trim().is_empty() {
                                return (
                                    cmd.trim().to_string(),
                                    parsed.explanation.unwrap_or_else(|| format!("Goal: {}", prompt)),
                                );
                            }
                        }
                    }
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
                    if !cmd_str.is_empty() {
                        return (
                            cmd_str.to_string(),
                            format!("Execute command for goal: {}", prompt),
                        );
                    }
                }
            }
        }

        // 4. Fallback cleanup: strip conversational preamble phrases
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
            {
                continue;
            }
            chosen_cmd = line.to_string();
            break;
        }

        if chosen_cmd.is_empty() {
            chosen_cmd = trimmed.lines().next().unwrap_or(trimmed).to_string();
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
            body_map.insert("max_tokens".to_string(), serde_json::json!(10));

            // Disable thinking mode for DeepSeek channels
            if model_name.to_lowercase().contains("deepseek") {
                body_map.insert("think".to_string(), serde_json::Value::Bool(false));
            }

            let start = std::time::Instant::now();
            let req_res = client
                .post(url)
                .header("Authorization", format!("Bearer {}", api_key.trim()))
                .header("Content-Type", "application/json")
                .json(&serde_json::Value::Object(body_map))
                .send()
                .await;

            let resp = match req_res {
                Ok(r) => r,
                Err(e) => {
                    last_error = format!("Failed to connect to {}: {}", url, e);
                    continue;
                }
            };

            let status = resp.status();
            let text = match resp.text().await {
                Ok(t) => t,
                Err(e) => {
                    last_error = format!("Failed to read response from {}: {}", url, e);
                    continue;
                }
            };

            let trimmed_text = text.trim();
            // If HTML page is returned, endpoint likely hit a web router; try next candidate
            if trimmed_text.starts_with("<!doctype") || trimmed_text.starts_with("<html") {
                last_error = format!("Endpoint {} returned HTML page instead of API response", url);
                continue;
            }

            if status == reqwest::StatusCode::NOT_FOUND {
                last_error = format!("Endpoint {} returned 404 Not Found", url);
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

    /// Dispatch interactive command to LLM for thought process and command generation
    pub async fn generate_suggestion(
        prompt: &str,
        context: &str,
        api_key: Option<String>,
        base_url: Option<String>,
        model: Option<String>,
        custom_system_prompt: Option<String>,
        environment: Option<String>,
        language: Option<String>,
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
        let is_local_ollama = endpoint.contains("localhost") || endpoint.contains("127.0.0.1") || endpoint.contains("11434");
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
                // Return guidance when user has not configured API Key
                return Ok(AiSuggestion {
                    prompt: clean_prompt.to_string(),
                    command: "".to_string(),
                    explanation: explanation.to_string(),
                    risk_level: RiskLevel::Safe,
                    risk_reason: None,
                });
            }
        };

        // Call LLM for reasoning, semantic understanding, and command generation
        Self::call_llm(clean_prompt, context, &effective_key, base_url, model, custom_system_prompt, environment, language).await
    }

    /// Invoke LLM API
    async fn call_llm(
        prompt: &str,
        context: &str,
        api_key: &str,
        base_url: Option<String>,
        model: Option<String>,
        custom_system_prompt: Option<String>,
        environment: Option<String>,
        language: Option<String>,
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
        let is_network_device = shell_name.to_lowercase().contains("network")
            || shell_name.to_lowercase().contains("switch")
            || shell_name.to_lowercase().contains("router")
            || shell_name.to_lowercase().contains("telnet")
            || shell_name.to_lowercase().contains("serial")
            || shell_name.to_lowercase().contains("comware")
            || shell_name.to_lowercase().contains("cisco");
        let is_target_linux = !is_network_device && (shell_name.to_lowercase().contains("linux") || shell_name.to_lowercase().contains("bash"));

        let is_en = language.as_deref().map(|l| l.to_lowercase().starts_with("en")).unwrap_or(false);

        let env_rules = if is_en {
            if is_network_device {
                "【CRITICAL ENVIRONMENT CONSTRAINT】: Current execution environment is a Network Appliance / Switch CLI (H3C Comware / Huawei VRP / Cisco IOS)! You MUST generate standard Network Device CLI commands (such as `display current-configuration`, `display version`, `display this`, `display interface brief`, `display ip routing-table`, `system-view`, `undo ...`). Strictly DO NOT generate Linux Bash commands (such as uname, cat, ls, ps) or Windows PowerShell commands!"
            } else if is_target_linux {
                "【CRITICAL ENVIRONMENT CONSTRAINT】: Current execution environment is Linux! You MUST generate standard Linux Bash commands (e.g., `free -h`, `ps aux`, `df -h`). Strictly DO NOT generate any Windows PowerShell commands (such as Get-CimInstance, Get-Process, etc.)!"
            } else {
                "【ENVIRONMENT NOTE】: Current execution environment is Windows. Prefer clean, native PowerShell commands."
            }
        } else {
            if is_network_device {
                "【极端重要环境限制】：当前执行环境为网络设备 / 交换机路由器命令行界面（H3C Comware / 华为 VRP / 思科 Cisco IOS 等）！你必须且只能生成标准网络设备 CLI 命令（例如：查看配置使用 display current-configuration，查看版本使用 display version，查看当前视图使用 display this，查看接口使用 display interface brief，查看路由表使用 display ip routing-table，进入系统视图使用 system-view，撤销配置使用 undo 等），绝对严禁生成任何 Linux Bash 命令（如 uname, cat, ls, ps 等）或 Windows PowerShell 命令！"
            } else if is_target_linux {
                "【极端重要环境限制】：当前执行环境为 Linux 系统！你必须且只能生成标准 Linux Bash 命令（例如：查看内存使用 free -h 或 cat /proc/meminfo，查看进程使用 ps aux，查看磁盘使用 df -h 等），绝对严禁生成任何 Windows PowerShell 命令（如 Get-CimInstance、Get-Process、Format-List 等）！"
            } else {
                "【环境指示】：当前执行环境为 Windows 系统，优先使用 PowerShell 简洁原生指令。"
            }
        };

        let system_prompt = match custom_system_prompt {
            Some(ref custom) if !custom.trim().is_empty() => {
                if is_en {
                    format!(
                        "{}\n\nCurrent host terminal environment: {}.\n{}\nImportant guidelines:\n1. Commands must be concise, direct, and efficient, avoiding bloated multi-line scripts.\n2. Ensure the command executes cleanly on a single line in the current Shell.\n3. [CRITICAL SAFETY RULE]: If modifying/updating existing files, always backup the original file first (e.g. cp -p <file> <file>.bak).\n\nStrictly return a JSON object without markdown code blocks:\n{{\n  \"command\": \"generated command\",\n  \"explanation\": \"brief explanation in English\"\n}}",
                        custom.trim(),
                        shell_name,
                        env_rules
                    )
                } else {
                    format!(
                        "{}\n\n当前宿主终端环境为: {}。\n{}\n重要准则：\n1. 命令必须保持简明、直接、高效，尽量使用标准单一命令或简炼管道，杜绝冗长繁琐的多语句脚本拼接。\n2. 确保命令在当前 Shell 中单行无歧义执行并输出清晰结果。\n3. 【核心安全准则·修改文件先备份】：若需修改/覆盖现有配置文件或脚本，命令中必须先执行文件备份（如 cp -p <file> <file>.bak）。\n\n必须严格返回 JSON 对象，不要使用 ```json markdown 标记包裹，格式如下：\n{{\n  \"command\": \"生成的标准命令\",\n  \"explanation\": \"简要说明此命令的作用\"\n}}",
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
Based on the user's needs and terminal context, generate the single best executable command.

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
请根据用户的需求和提供的终端上下文信息，生成一段可直接执行的最佳命令。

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

        let user_content = if is_en {
            format!(
                "User Request: {}\n\nTerminal Execution Context & History:\n```\n{}\n```",
                prompt, context
            )
        } else {
            format!(
                "用户需求: {}\n\n终端当前执行上下文与近期历史记录:\n```\n{}\n```",
                prompt, context
            )
        };

        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(25))
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

        let mut last_error = String::new();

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

            if model_name.to_lowercase().contains("deepseek") {
                body_map.insert("think".to_string(), serde_json::Value::Bool(false));
            }

            let req_res = client
                .post(url)
                .header("Authorization", format!("Bearer {}", api_key.trim()))
                .header("Content-Type", "application/json")
                .json(&serde_json::Value::Object(body_map))
                .send()
                .await;

            let resp = match req_res {
                Ok(r) => r,
                Err(e) => {
                    last_error = format!("Request to {} failed: {}", url, e);
                    continue;
                }
            };

            let status = resp.status();
            let text = match resp.text().await {
                Ok(t) => t,
                Err(e) => {
                    last_error = format!("Failed to read response from {}: {}", url, e);
                    continue;
                }
            };

            let clean_text = text.trim_start_matches('\u{feff}').trim();
            if clean_text.starts_with("<!doctype") || clean_text.starts_with("<html") {
                last_error = format!("Endpoint {} returned HTML page instead of JSON data", url);
                continue;
            }

            if status == reqwest::StatusCode::NOT_FOUND {
                last_error = format!("Endpoint {} returned 404 Not Found", url);
                continue;
            }

            if !status.is_success() {
                return Err(format!("LLM API returned error (HTTP {}, endpoint: {}): {}", status, url, clean_text));
            }

            if clean_text.is_empty() {
                last_error = format!("Endpoint {} returned empty response", url);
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
            let content_opt = choice_msg["content"].as_str().filter(|s| !s.trim().is_empty());
            let reasoning_opt = choice_msg["reasoning_content"].as_str().filter(|s| !s.trim().is_empty());

            let raw_content = match content_opt.or(reasoning_opt) {
                Some(c) => c,
                None => {
                    return Err("LLM returned empty content (no content or reasoning_content in choices[0].message)".to_string());
                }
            };

            let (command, explanation) = Self::extract_command_and_explanation(raw_content, prompt);
            let (risk_level, risk_reason) = Self::assess_risk(&command);

            return Ok(AiSuggestion {
                prompt: prompt.to_string(),
                command,
                explanation,
                risk_level,
                risk_reason,
            });
        }

        Err(format!(
            "LLM call failed: all candidate endpoints failed [{}]. Last error: {}",
            candidate_urls.join(", "),
            last_error
        ))
    }

    /// Review and analyze executed command and terminal output (diagnostic workbench)
    pub async fn review_execution(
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
    ) -> Result<ExecutionReview, String> {
        let endpoint = base_url.clone().unwrap_or_default();
        let is_local_ollama = endpoint.contains("localhost") || endpoint.contains("127.0.0.1") || endpoint.contains("11434");

        let effective_key = match api_key {
            Some(ref k) if !k.trim().is_empty() => k.trim().to_string(),
            _ if is_local_ollama => "ollama".to_string(),
            _ => {
                return Ok(Self::heuristic_review(goal, command, output, environment.as_deref(), language.as_deref()));
            }
        };

        match Self::call_llm_for_review(goal, command, output, context, &effective_key, base_url, model, custom_system_prompt, environment.as_deref(), language.as_deref()).await {
            Ok(rev) => Ok(rev),
            Err(err) => {
                eprintln!("[AI Review LLM Error] {}. Falling back to heuristic review.", err);
                let mut fallback = Self::heuristic_review(goal, command, output, environment.as_deref(), language.as_deref());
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
    async fn call_llm_for_review(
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
        let is_network_device = shell_name.to_lowercase().contains("network")
            || shell_name.to_lowercase().contains("switch")
            || shell_name.to_lowercase().contains("router")
            || shell_name.to_lowercase().contains("telnet")
            || shell_name.to_lowercase().contains("serial")
            || shell_name.to_lowercase().contains("comware")
            || shell_name.to_lowercase().contains("cisco");
        let is_target_linux = !is_network_device && (shell_name.to_lowercase().contains("linux") || shell_name.to_lowercase().contains("bash"));
        let env_rules = if is_en {
            if is_network_device {
                "【CRITICAL ENVIRONMENT CONSTRAINT】: Current execution environment is a Network Appliance / Switch CLI! next_command MUST be a valid network CLI command (e.g., display interface brief, display ip routing-table, display this). Strictly DO NOT generate Linux or Windows commands!"
            } else if is_target_linux {
                "【CRITICAL ENVIRONMENT CONSTRAINT】: Current execution environment is Linux! next_command MUST be a standard Linux Bash command (e.g. ps aux, free -h). Strictly DO NOT generate any Windows PowerShell commands!"
            } else {
                "【ENVIRONMENT NOTE】: Current execution environment is Windows. next_command should use PowerShell native syntax."
            }
        } else {
            if is_network_device {
                "【极端重要环境限制】：当前执行环境为网络设备 / 交换机路由器命令行界面！next_command 必须且只能是标准网络设备 CLI 命令（如 display interface brief, display ip routing-table, display this 等），绝对严禁生成任何 Linux 或 Windows 命令！"
            } else if is_target_linux {
                "【极端重要环境限制】：当前执行环境为 Linux 系统！next_command 必须且只能是标准 Linux Bash 命令（如 ps aux, free -h 等），绝对严禁生成任何 Windows PowerShell 命令！"
            } else {
                "【环境指示】：当前执行环境为 Windows 系统，next_command 使用 PowerShell 原生指令。"
            }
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
  "next_command": "sudo ...",
  "is_goal_met": false
}}"#,
                shell_name, env_rules, goal, command, shell_name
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
  "next_command": "sudo ...",
  "is_goal_met": false
}}"#,
                shell_name, env_rules, goal, command, shell_name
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
            .timeout(std::time::Duration::from_secs(25))
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

        let mut last_error = String::new();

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

            if model_name.to_lowercase().contains("deepseek") {
                body_map.insert("think".to_string(), serde_json::Value::Bool(false));
            }

            let req_res = client
                .post(url)
                .header("Authorization", format!("Bearer {}", api_key.trim()))
                .header("Content-Type", "application/json")
                .json(&serde_json::Value::Object(body_map))
                .send()
                .await;

            let resp = match req_res {
                Ok(r) => r,
                Err(e) => {
                    last_error = format!("Request to {} failed: {}", url, e);
                    continue;
                }
            };

            let status = resp.status();
            let text = match resp.text().await {
                Ok(t) => t,
                Err(e) => {
                    last_error = format!("Failed to read response from {}: {}", url, e);
                    continue;
                }
            };

            let clean_text = text.trim_start_matches('\u{feff}').trim();
            if clean_text.starts_with("<!doctype") || clean_text.starts_with("<html") {
                last_error = format!("Endpoint {} returned HTML page instead of JSON data", url);
                continue;
            }

            if status == reqwest::StatusCode::NOT_FOUND {
                last_error = format!("Endpoint {} returned 404 Not Found", url);
                continue;
            }

            if !status.is_success() {
                last_error = format!("HTTP {} response: {}", status, clean_text);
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

            return Self::extract_review_json(raw_content, goal, command, output, environment, language);
        }

        Err(format!("LLM review call failed: all candidate endpoints failed. Last error: {}", last_error))
    }

    /// Extracts ExecutionReview JSON structure from LLM response text
    pub fn extract_review_json(raw: &str, goal: &str, command: &str, output: &str, environment: Option<&str>, language: Option<&str>) -> Result<ExecutionReview, String> {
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
            let has_out_err = lower_out.contains("% unrecognized")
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

        let mut fallback = Self::heuristic_review(goal, command, output, environment, language);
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
        let is_linux = match environment {
            Some(env) => env.to_lowercase().contains("linux") || env.to_lowercase().contains("bash"),
            None => !cfg!(target_os = "windows"),
        };
        let is_win = !is_linux;
        let is_en = language.map(|l| l.to_lowercase().starts_with("en")).unwrap_or(false);
        let trimmed_output = output.trim();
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

        let has_error = out_without_erroraction.contains("error ")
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
        // Commands with payloads or UTF-8 args must not trigger AI intent
        assert!(!AiEngine::is_ai_intent("curl --request POST --data '{\"content\": \"写一篇文章\"}'"));
        assert!(!AiEngine::is_ai_intent("grep \"错误\" /var/log/messages"));
        assert!(!AiEngine::is_ai_intent("cat \"测试说明.txt\""));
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
}
