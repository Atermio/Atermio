//! Pure AI intent classification, shell/REPL dialect detection, bilingual prompt rules,
//! and command risk grading (zero network or Tauri I/O dependencies).

use super::{AiEngine, RiskLevel};

/// Active host shell syntax family for AI command generation and execution review.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum HostShellDialect {
    Fish,
    Nushell,
    PosixUnix,
    WindowsPowerShell,
}

/// Heuristic safety router: returns true if a command looks like a Linux/OS host shell probe
/// rather than a SQL / interactive database REPL statement, so `target="auto"` automatically
/// runs host diagnostics out-of-band instead of sending bash syntax into `mysql>` / `SQL>`.
pub(super) fn looks_like_host_shell_command_for_db_repl(cmd: &str, dialect_name: Option<&str>) -> bool {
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
pub(super) fn extract_dialect_token(env: &str) -> Option<crate::repl_dialect::ReplDialect> {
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

pub(super) fn contains_ascii_word(haystack_lower: &str, word: &str) -> bool {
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

impl AiEngine {
    /// Replaces characters inside *paired* single, double, or backtick quotes with spaces so quoted
    /// CJK commit messages, log grep patterns, or JSON payloads never trigger false AI intent,
    /// while leaving English contractions (`what's`, `can't`, `don't`) completely intact.
    fn strip_quoted_literals(input: &str) -> String {
        let chars: Vec<char> = input.chars().collect();
        let mut out = String::with_capacity(input.len());
        let mut i = 0usize;
        while i < chars.len() {
            let ch = chars[i];
            if ch == '"' || ch == '\'' || ch == '`' {
                // Never treat an English contraction apostrophe (`what's`, `don't`) as a string literal opener.
                let is_apostrophe = ch == '\''
                    && i > 0
                    && i + 1 < chars.len()
                    && chars[i - 1].is_ascii_alphabetic()
                    && chars[i + 1].is_ascii_alphabetic();
                if !is_apostrophe {
                    // Only strip when a matching unescaped closing quote exists ahead.
                    let mut j = i + 1;
                    let mut esc = false;
                    let mut close_idx = None;
                    while j < chars.len() {
                        if esc {
                            esc = false;
                        } else if chars[j] == '\\' {
                            esc = true;
                        } else if chars[j] == ch {
                            close_idx = Some(j);
                            break;
                        }
                        j += 1;
                    }
                    if let Some(end) = close_idx {
                        out.push(ch);
                        for _ in (i + 1)..end {
                            out.push(' ');
                        }
                        out.push(ch);
                        i = end + 1;
                        continue;
                    }
                }
            }
            out.push(ch);
            i += 1;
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

    fn is_non_latin_script_char(c: char) -> bool {
        matches!(
            c,
            '\u{4E00}'..='\u{9FFF}'
                | '\u{3400}'..='\u{4DBF}'
                | '\u{3040}'..='\u{30FF}'
                | '\u{AC00}'..='\u{D7AF}'
                | '\u{0400}'..='\u{04FF}'
                | '\u{0600}'..='\u{06FF}'
                | '\u{0900}'..='\u{1FFF}'
        )
    }

    fn is_international_script_char(c: char) -> bool {
        Self::is_non_latin_script_char(c)
            || matches!(c, '\u{0370}'..='\u{03FF}' | '\u{00C0}'..='\u{024F}')
    }

    fn strip_template_placeholders(s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let bytes = s.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            if i + 1 < bytes.len() && bytes[i] == b'{' && bytes[i + 1] == b'{' {
                if let Some(rel_end) = s[i + 2..].find("}}") {
                    i = i + 2 + rel_end + 2;
                    continue;
                }
            }
            if let Some(ch) = s[i..].chars().next() {
                out.push(ch);
                i += ch.len_utf8();
            } else {
                break;
            }
        }
        out
    }

    /// Recognizes industrial / serial instrument commands (SCPI / IEEE 488.2, Hayes AT, CNC G-code).
    fn is_instrument_command(trimmed: &str) -> bool {
        // IEEE 488.2 common commands: *IDN?, *RST, *CLS
        if let Some(rest) = trimmed.strip_prefix('*') {
            let core = rest.strip_suffix('?').unwrap_or(rest);
            if core.len() == 3 && core.chars().all(|c| c.is_ascii_uppercase()) {
                return true;
            }
        }
        // SCPI colon-delimited hierarchy: :MEAS:VOLT:DC?, SYST:ERR?, VOLT:LEV 5.0
        let (raw_head, args) = trimmed
            .split_once(char::is_whitespace)
            .unwrap_or((trimmed, ""));
        let head = raw_head.trim_end_matches([';', '?']);
        if head.contains(':') {
            let colon_led = head.starts_with(':');
            let parts: Vec<&str> = head.trim_start_matches(':').split(':').collect();
            if (colon_led || parts.len() >= 2)
                && parts.iter().all(|p| {
                    let clean = p.trim_end_matches(|c: char| c.is_ascii_digit());
                    clean.len() >= 2
                        && clean.chars().all(|c| c.is_ascii_alphabetic() || c == '_')
                        && (colon_led || clean.chars().take(2).all(|c| c.is_ascii_uppercase()))
                })
                && !args.chars().any(Self::is_international_script_char)
            {
                return true;
            }
        }
        // Hayes AT modem commands: AT, AT+CGMR, AT+COPS?, ATI, ATE0
        if let Some(rest) = trimmed.strip_prefix("AT") {
            if rest.is_empty() {
                return true;
            }
            if rest.starts_with(['+', '&', '^', '$', '%', '#']) {
                let name: String = rest[1..]
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                    .collect();
                let after = &rest[1 + name.len()..];
                if !name.is_empty() && (after.is_empty() || after.starts_with(['=', '?'])) {
                    return true;
                }
            } else if rest.len() <= 3
                && rest.starts_with(['E', 'I', 'Q', 'V', 'Z', 'H', 'D'])
                && rest[1..].chars().all(|c| c.is_ascii_digit())
            {
                return true;
            }
        }
        // CNC G-code: G00 X0 Y0 Z10, G01 X10 Y20 F500, M104 S200
        let code = trimmed.split(';').next().unwrap_or("").trim();
        let mut iter = code.split_whitespace().peekable();
        if iter
            .peek()
            .is_some_and(|w| w.starts_with('N') && w.len() > 1 && w[1..].chars().all(|c| c.is_ascii_digit()))
        {
            iter.next();
        }
        if let Some(first) = iter.next() {
            let mut chars = first.chars();
            if matches!(chars.next(), Some('G' | 'M' | 'T')) {
                let digits: String = chars.take_while(|c| c.is_ascii_digit()).collect();
                if !digits.is_empty() && digits.len() <= 4 {
                    let tail = &first[1 + digits.len()..];
                    let ok_param = |w: &str| {
                        w.starts_with(|c: char| c.is_ascii_uppercase())
                            && w[1..].chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | '+' | '-'))
                    };
                    let tail_ok = tail.is_empty()
                        || (tail.starts_with('.') && tail[1..].chars().all(|c| c.is_ascii_digit()));
                    if tail_ok && iter.all(ok_param) {
                        return true;
                    }
                }
            }
        }
        false
    }

    fn looks_like_code_or_stack_trace(trimmed: &str) -> bool {
        if trimmed.starts_with("fn ")
            || trimmed.starts_with("pub fn ")
            || trimmed.starts_with("let mut ")
            || trimmed.starts_with("async function ")
            || trimmed.starts_with("export default ")
            || trimmed.starts_with("const [")
            || (trimmed.starts_with("interface ") && trimmed.contains('{'))
            || trimmed.starts_with("Traceback (most recent call last):")
        {
            return true;
        }
        if let Some((head, rest)) = trimmed.split_once(": ") {
            if !rest.trim().is_empty()
                && !head.contains(' ')
                && (head.ends_with("Error") || head.ends_with("Exception"))
            {
                return true;
            }
        }
        false
    }

    fn is_strict_subcommand_invalid(first: &str, second: &str) -> bool {
        match first {
            "git" => !matches!(
                second,
                "add" | "am" | "apply" | "archive" | "bisect" | "blame" | "branch" | "bundle"
                    | "checkout" | "cherry-pick" | "clean" | "clone" | "commit" | "config"
                    | "describe" | "diff" | "fetch" | "format-patch" | "fsck" | "gc" | "grep"
                    | "help" | "init" | "log" | "ls-files" | "ls-remote" | "ls-tree" | "merge"
                    | "mv" | "notes" | "pull" | "push" | "range-diff" | "rebase" | "reflog"
                    | "remote" | "repack" | "replace" | "reset" | "restore" | "rev-list"
                    | "rev-parse" | "revert" | "rm" | "shortlog" | "show" | "sparse-checkout"
                    | "stash" | "status" | "submodule" | "switch" | "tag" | "version"
                    | "whatchanged" | "worktree"
            ),
            "kubectl" => !matches!(
                second,
                "annotate" | "api-resources" | "api-versions" | "apply" | "attach" | "auth"
                    | "autoscale" | "certificate" | "cluster-info" | "completion" | "config"
                    | "cordon" | "cp" | "create" | "debug" | "delete" | "describe" | "diff"
                    | "drain" | "edit" | "events" | "exec" | "explain" | "expose" | "get"
                    | "help" | "kustomize" | "label" | "logs" | "options" | "patch" | "plugin"
                    | "port-forward" | "proxy" | "replace" | "rollout" | "run" | "scale" | "set"
                    | "taint" | "top" | "uncordon" | "version" | "wait"
            ),
            "docker" => !matches!(
                second,
                "attach" | "build" | "buildx" | "builder" | "commit" | "compose" | "config"
                    | "container" | "context" | "cp" | "create" | "diff" | "events" | "exec"
                    | "export" | "help" | "history" | "image" | "images" | "import" | "info"
                    | "init" | "inspect" | "kill" | "load" | "login" | "logout" | "logs"
                    | "manifest" | "network" | "node" | "pause" | "plugin" | "port" | "ps"
                    | "pull" | "push" | "rename" | "restart" | "rm" | "rmi" | "run" | "save"
                    | "scout" | "search" | "secret" | "service" | "stack" | "start" | "stats"
                    | "stop" | "swarm" | "system" | "tag" | "top" | "trust" | "unpause"
                    | "update" | "version" | "volume" | "wait"
            ),
            "helm" => !matches!(
                second,
                "completion" | "create" | "dependency" | "env" | "get" | "help" | "history"
                    | "install" | "lint" | "list" | "ls" | "package" | "plugin" | "pull" | "push"
                    | "registry" | "repo" | "rollback" | "search" | "show" | "status"
                    | "template" | "test" | "uninstall" | "upgrade" | "verify" | "version"
            ),
            "terraform" => !matches!(
                second,
                "apply" | "console" | "destroy" | "fmt" | "force-unlock" | "get" | "graph"
                    | "import" | "init" | "login" | "logout" | "metadata" | "output" | "plan"
                    | "providers" | "refresh" | "show" | "state" | "taint" | "test" | "untaint"
                    | "validate" | "version" | "workspace"
            ),
            "cargo" => !matches!(
                second,
                "add" | "bench" | "build" | "check" | "clean" | "clippy" | "doc" | "fetch"
                    | "fix" | "fmt" | "generate-lockfile" | "help" | "info" | "init" | "install"
                    | "locate-project" | "login" | "logout" | "metadata" | "new" | "owner"
                    | "package" | "pkgid" | "publish" | "read-manifest" | "remove" | "report"
                    | "run" | "rustc" | "rustdoc" | "search" | "test" | "tree" | "uninstall"
                    | "update" | "vendor" | "verify-project" | "version" | "yank"
            ),
            "go" => !matches!(
                second,
                "bug" | "build" | "clean" | "doc" | "env" | "fix" | "fmt" | "generate" | "get"
                    | "help" | "install" | "list" | "mod" | "run" | "telemetry" | "test" | "tool"
                    | "version" | "vet" | "work"
            ),
            _ => false,
        }
    }

    fn is_title_case_word(raw: &str) -> bool {
        let mut cleaned = String::with_capacity(raw.len());
        let bytes = raw.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if i + 2 < bytes.len()
                && bytes[i] == b'['
                && bytes[i + 1].is_ascii_alphabetic()
                && bytes[i + 2] == b']'
            {
                cleaned.push(bytes[i + 1] as char);
                i += 3;
            } else if let Some(ch) = raw[i..].chars().next() {
                cleaned.push(ch);
                i += ch.len_utf8();
            } else {
                break;
            }
        }
        let mut chars = cleaned.chars();
        match chars.next() {
            Some(c) if c.is_ascii_uppercase() => {
                let rest: Vec<char> = chars.collect();
                rest.len() >= 2 && rest.iter().all(|ch| ch.is_ascii_lowercase())
            }
            _ => false,
        }
    }

    /// Terminal intent engine: differentiates standard Shell/Switch/REPL/Instrument commands
    /// from conversational AI intent (aligned with frontend `src/utils/aiIntent.ts`).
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
        if trimmed.starts_with('#') || trimmed.starts_with("//") || trimmed.starts_with("--") {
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

        // Windows native `/?` help and industrial instrument commands (SCPI / AT / G-code)
        if trimmed.ends_with(" /?")
            && trimmed[..trimmed.len() - 3]
                .split_whitespace()
                .all(|t| t.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')))
        {
            return false;
        }
        if Self::is_instrument_command(trimmed) {
            return false;
        }

        // Leading non-Latin script (Chinese, Japanese, Korean, Cyrillic, Arabic, Indic, Lao, etc.)
        if trimmed.chars().next().is_some_and(Self::is_non_latin_script_char) {
            return true;
        }

        let unquoted = Self::strip_quoted_literals(trimmed);
        let unquoted_trimmed = unquoted.trim();
        let unquoted_no_tpl = Self::strip_template_placeholders(unquoted_trimmed);
        let lower = unquoted_trimmed.to_lowercase();
        let has_quotes = trimmed.contains('"') || trimmed.contains('\'') || trimmed.contains('`');

        // 2. Conversational greetings, prefixes, and pasted code / stack traces
        let norm_greet = lower.trim_end_matches(['.', ',', '!', '?']).trim();
        if matches!(
            norm_greet,
            "hello" | "hi" | "hey" | "thanks" | "thank you" | "good morning" | "good afternoon"
                | "good evening" | "sorry" | "goodbye" | "please" | "who am i"
        ) {
            return true;
        }

        const CONVERSATIONAL_PREFIXES: &[&str] = &[
            "where is ", "where are ", "where can i ", "where does ", "where to ", "where do ", "where the ", "where should ", "where's ",
            "how about ", "how to ", "how do i ", "how do ", "how can i ", "how can ", "how should i ", "how's ",
            "how should ", "how is ", "how are ", "how much ", "how many ", "what is ", "what are ", "what's ",
            "what does ", "what command ", "what can ", "what vlan ", "what port ", "why is ", "why did ", "why does ", "why are ", "why's ",
            "who is ", "who are ", "who's ", "which file ", "which process ", "which port ", "which service ",
            "can you ", "could you ", "would you ", "should i ", "please ", "show me ", "tell me ",
            "help me ", "look for ", "search for ", "search the ", "find the ", "find my ",
            "find where ", "find all ", "find any ", "find files ", "find which ", "find one ", "find strings ", "find a ",
            "locate the ", "locate all ", "check the ", "check if ", "check my ", "is there ", "are there ",
            "list the ", "list all ", "give me ", "analyze ", "inspect ", "monitor ", "diagnose ", "suggest ",
            "it's ", "that's ", "i'm ", "i've ", "let's ",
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
        if Self::looks_like_code_or_stack_trace(trimmed) {
            return true;
        }

        // 3. Known CLI command, PowerShell cmdlet, and path check
        let raw_tokens: Vec<&str> = unquoted_trimmed.split_whitespace().collect();
        let raw_first = raw_tokens.first().copied().unwrap_or("");
        let first_word = raw_first.trim_end_matches(';').to_lowercase();
        let words: Vec<&str> = lower
            .trim_end_matches(|c: char| matches!(c, '.' | ',' | '!' | '?' | ';' | ':'))
            .split_whitespace()
            .collect();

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
            // Modern DevOps, Cloud, Bus, Container, Virtualization, System & Network CLI
            "curl", "wget", "git", "gh", "glab", "svn", "docker", "docker-compose", "podman", "nerdctl", "crictl",
            "kubectl", "helm", "k9s", "minikube", "kind", "kustomize", "istioctl", "argocd", "flux",
            "aws", "az", "gcloud", "gsutil", "terraform", "tofu", "ansible", "ansible-playbook", "vagrant", "packer",
            "candump", "cansend", "cangen", "canplayer", "cansniffer", "modpoll", "mbpoll", "mosquitto_pub", "mosquitto_sub",
            "pm2", "supervisorctl", "systemctl", "journalctl", "service", "timedatectl", "hostnamectl", "loginctl",
            "nmcli", "virsh", "qm", "pct", "zfs", "zpool", "lvdisplay", "vgdisplay", "pvdisplay", "lsblk", "blkid",
            "fdisk", "parted", "mount", "umount", "ollama", "nginx", "httpd", "apachectl",
            "ssh", "scp", "rsync", "rclone", "sftp", "rz", "sz", "rc", "zc", "lrz", "lsz", "sx", "rx", "sb", "rb", "ping", "traceroute", "mtr", "telnet", "nc", "netcat", "socat",
            "netstat", "ss", "ip", "ifconfig", "iptables", "nft", "firewall-cmd", "ufw", "ethtool", "arp", "bridge",
            "ls", "ll", "la", "dir", "cd", "pwd", "cat", "tac", "more", "less", "head", "tail", "grep", "egrep",
            "fgrep", "rg", "awk", "sed", "cut", "sort", "uniq", "wc", "tr", "xargs", "tee", "find", "fd",
            "which", "where", "whereis", "type", "stat", "file", "echo", "printf", "touch", "mkdir", "rm",
            "rmdir", "cp", "mv", "ln", "chmod", "chown", "chgrp", "tar", "gzip", "gunzip", "zip", "unzip", "7z",
            "diff", "cmp", "open", "bat", "eza", "fzf",
            "ps", "top", "htop", "btop", "vmstat", "iostat", "sar", "mpstat", "pidstat", "dmesg",
            "kill", "killall", "pkill", "df", "du", "free", "uname", "uptime", "whoami", "w", "last", "id",
            "useradd", "usermod", "userdel", "groupadd", "passwd", "su", "sudo", "visudo", "crontab",
            "yum", "apt", "apt-get", "apt-cache", "dnf", "pacman", "zypper", "apk", "rpm", "dpkg", "snap", "flatpak",
            "brew", "pkg", "nix", "pip", "pip3", "uv", "poetry", "conda", "npm", "pnpm", "yarn", "bun", "npx",
            "cargo", "rustc", "rustup", "go", "python", "python3", "node", "deno", "java", "javac", "mvn", "gradle",
            "dotnet", "gcc", "g++", "clang", "make", "cmake",
            "bash", "sh", "zsh", "fish", "nu", "tmux", "screen", "powershell", "pwsh", "cmd",
            "vim", "nvim", "vi", "nano", "emacs", "export", "unset", "set", "env", "printenv",
            "alias", "unalias", "source", "history", "clear", "cls", "nslookup", "dig", "host",
            "tree", "openssl", "tcpdump", "nmap", "strace", "lsof", "jq", "yq",
            "adb", "fastboot", "pm", "am", "wm", "dumpsys", "screencap",
            // Windows & Database CLI / SQL statements
            "sc", "net", "netsh", "ipconfig", "tasklist", "taskkill", "systeminfo", "reg", "sfc", "winget", "choco",
            "del", "copy", "move", "ren", "choice", "getmac",
            "mysql", "mysqldump", "psql", "pg_dump", "redis-cli", "mongosh", "mongo", "sqlite3", "sqlcmd",
            "select", "insert", "update", "delete", "create", "alter", "drop", "truncate",
            "describe", "desc", "explain", "use", "grant", "revoke", "begin", "commit", "rollback", "pragma"
        ];

        const FILE_ARG_COMMANDS: &[&str] = &[
            "ls", "ll", "la", "dir", "cd", "cat", "tac", "head", "tail", "less", "more", "mkdir",
            "rmdir", "touch", "cp", "mv", "rm", "ln", "chmod", "chown", "chgrp", "stat", "file",
            "tar", "gzip", "gunzip", "zip", "unzip", "7z", "scp", "rsync", "rclone",
            "rz", "sz", "rc", "zc", "lrz", "lsz", "sx", "rx", "sb", "rb", "grep",
            "egrep", "fgrep", "rg", "awk", "sed", "find", "fd", "diff", "cmp", "echo", "printf",
            "vim", "vi", "nvim", "nano", "open", "git", "python", "python3", "node", "bash", "sh",
            "del", "copy", "move", "ren", "description", "desc",
        ];

        const STRONG_PROSE_WORDS: &[&str] = &[
            "the", "me", "my", "your", "our", "their", "this", "that", "these", "those",
            "is", "are", "was", "were", "am", "been", "being",
            "cannot", "can't", "cant", "won't", "wont", "doesn't", "doesnt", "don't", "dont",
            "isn't", "isnt", "aren't", "arent", "wasn't", "weren't", "haven't", "hasn't",
            "please", "because", "both", "every", "between", "through", "without", "instead",
            "tonight", "today", "again", "unexpectedly", "unused", "unable", "should", "would", "could",
        ];

        const TROUBLE_WORDS: &[&str] = &[
            "keeps", "flapping", "dropping", "blocking", "failing", "failed", "fails", "crashed",
            "crashing", "stuck", "refused", "refuses", "rejected", "exhausted", "violation",
            "forming", "restarting", "timed", "register", "reach", "returns", "returning", "hangs",
            "hanging", "broken", "timeout", "expired", "invalid", "oomkilled", "limited", "error",
            "slow", "reports", "vulnerabilities",
        ];

        const CONCEPT_TOPIC_WORDS: &[&str] = &[
            "vs", "meaning", "conflicts", "keybindings", "shortcuts", "replication", "persistence",
            "eviction", "indexes", "joins", "hooks", "reflogs", "statefulsets", "daemonsets",
            "cronjobs", "affinity", "liveness", "probes", "timers", "vacuum", "commands",
            "dependencies", "healthcheck", "tutorial", "guide", "cheatsheet", "examples", "syntax",
            "basics", "internals", "lifecycle", "comparison", "difference", "differences",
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

        let is_powershell = Self::is_powershell_cmdlet(&first_word);
        let is_known = KNOWN_COMMANDS.iter().any(|&cmd| cmd.eq_ignore_ascii_case(&first_word))
            || is_powershell;
        let has_cli_flags = unquoted_trimmed.contains(" --") || unquoted_trimmed.contains(" -");
        let has_angle_url = unquoted_trimmed.contains("<http://") || unquoted_trimmed.contains("<https://");
        let has_shell_operators = unquoted_trimmed.contains('|')
            || unquoted_trimmed.contains("&&")
            || unquoted_trimmed.contains("||")
            || (!has_angle_url && unquoted_trimmed.contains('>'));

        if is_known || is_path_or_exec || has_cli_flags || has_shell_operators {
            if !has_shell_operators {
                let is_file_path_args = FILE_ARG_COMMANDS.contains(&first_word.as_str())
                    && raw_tokens.len() >= 2
                    && !unquoted_no_tpl.contains("怎么")
                    && !unquoted_no_tpl.contains("如何")
                    && !unquoted_no_tpl.contains("怎样")
                    && !unquoted_no_tpl.contains("为什么")
                    && !unquoted_no_tpl.contains("为啥")
                    && !unquoted_no_tpl.contains("啥意思")
                    && !unquoted_no_tpl.contains("什么意思")
                    && !unquoted_no_tpl.contains("请问")
                    && !unquoted_no_tpl.contains("帮我")
                    && !unquoted_no_tpl.contains("用法")
                    && !unquoted_no_tpl.contains('？')
                    && !unquoted_no_tpl.contains('：')
                    && !unquoted_no_tpl.contains('?')
                    && {
                        let non_flag_args: Vec<&str> = raw_tokens[1..]
                            .iter()
                            .copied()
                            .filter(|t| !t.starts_with('-'))
                            .collect();
                        !non_flag_args.is_empty()
                            && non_flag_args.iter().all(|tok| {
                                tok.contains('/')
                                    || tok.contains('\\')
                                    || tok
                                        .rsplit_once('.')
                                        .map(|(stem, ext)| {
                                            !stem.is_empty()
                                                && !ext.is_empty()
                                                && ext.len() <= 8
                                                && ext.chars().all(|c| c.is_ascii_alphanumeric())
                                        })
                                        .unwrap_or(false)
                            })
                    };

                // Unquoted CJK prose after a known CLI binary
                let has_unquoted_intl = unquoted_no_tpl.chars().any(Self::is_international_script_char);
                if has_unquoted_intl && !is_path_or_exec && !has_cli_flags && !is_file_path_args {
                    let has_cjk_cue = unquoted_no_tpl.contains("怎么")
                        || unquoted_no_tpl.contains("如何")
                        || unquoted_no_tpl.contains("怎样")
                        || unquoted_no_tpl.contains("为什么")
                        || unquoted_no_tpl.contains("为啥")
                        || unquoted_no_tpl.contains("啥意思")
                        || unquoted_no_tpl.contains("什么意思")
                        || unquoted_no_tpl.contains("请问")
                        || unquoted_no_tpl.contains("帮我")
                        || unquoted_no_tpl.contains("查看")
                        || unquoted_no_tpl.contains("查询")
                        || unquoted_no_tpl.contains("排查")
                        || unquoted_no_tpl.contains("定位")
                        || unquoted_no_tpl.contains("解决")
                        || unquoted_no_tpl.contains("统计")
                        || unquoted_no_tpl.contains("列出")
                        || unquoted_no_tpl.contains("报错")
                        || unquoted_no_tpl.contains("失败")
                        || unquoted_no_tpl.contains("无法")
                        || unquoted_no_tpl.contains("用法")
                        || unquoted_no_tpl.contains('？')
                        || unquoted_no_tpl.contains('：');
                    if has_cjk_cue || !FILE_ARG_COMMANDS.contains(&first_word.as_str()) {
                        return true;
                    }
                }

                // Check if user wrote a natural-language question about the command (outside quotes)
                let is_question = !is_file_path_args
                    && (lower.contains("how to")
                        || lower.contains("how do")
                        || lower.contains("usage")
                        || lower.contains("what is")
                        || unquoted_trimmed.ends_with('?')
                        || unquoted_trimmed.ends_with('？'));
                if is_question {
                    return true;
                }

                // Post-first-word English prose, trouble phrases, and conceptual topics
                if !has_cli_flags && !is_path_or_exec && !is_powershell && words.len() >= 2 {
                    let rest = &words[1..];
                    // Huawei VRP / H3C Comware `display this` / `dis this` / `dis th` is a core switch CLI command.
                    let is_display_this = matches!(first_word.as_str(), "dis" | "disp" | "display")
                        && matches!(words[1], "this" | "th")
                        && (words.len() == 2
                            || (words.len() == 3
                                && matches!(
                                    words[2],
                                    "include-default"
                                        | "interface"
                                        | "slot"
                                        | "all"
                                        | "verbose"
                                        | "brief"
                                        | "configuration"
                                        | "section"
                                )));
                    if !is_display_this && rest.iter().any(|w| STRONG_PROSE_WORDS.contains(w)) {
                        return true;
                    }
                    // Indefinite article `a`/`an` before >=3-char alpha word (keeps `cmp a b` CLI)
                    for pair in rest.windows(2) {
                        if matches!(pair[0], "a" | "an")
                            && pair[1].len() >= 3
                            && pair[1].chars().all(|c| c.is_ascii_lowercase())
                        {
                            return true;
                        }
                    }
                    if words.len() >= 3 && (rest.iter().any(|w| TROUBLE_WORDS.contains(w)) || rest.contains(&"and")) {
                        return true;
                    }
                    if Self::is_title_case_word(raw_first)
                        && !raw_tokens[1..]
                            .iter()
                            .any(|t| (t.contains('/') || t.contains('\\')) && !t.ends_with(':'))
                    {
                        return true;
                    }
                    if !has_quotes {
                        let has_path_url_or_ext = raw_tokens[1..].iter().any(|tok| {
                            tok.contains('/')
                                || tok.contains('\\')
                                || tok.contains("://")
                                || tok.contains('@')
                                || tok.contains(':')
                                || tok.contains('=')
                                || tok
                                    .rsplit_once('.')
                                    .is_some_and(|(_, ext)| !ext.is_empty() && ext.len() <= 8 && ext.chars().all(|c| c.is_ascii_alphanumeric()))
                        });
                        if !has_path_url_or_ext {
                            if Self::is_strict_subcommand_invalid(&first_word, words[1])
                                || rest.iter().any(|w| CONCEPT_TOPIC_WORDS.contains(w))
                                || first_word == "nginx"
                                || (matches!(first_word.as_str(), "python" | "python3" | "node" | "java" | "bash" | "zsh")
                                    && raw_tokens[1..].iter().all(|t| t.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '\'' | '-'))))
                                || (first_word == "curl" && !rest.contains(&"localhost"))
                                || (first_word == "ssh"
                                    && (matches!(
                                        words[1],
                                        "keys" | "key" | "tunnel" | "tunnels" | "tunneling" | "agent"
                                            | "forwarding" | "config" | "known" | "timeout" | "connection"
                                            | "login" | "port" | "ports" | "auth" | "authentication"
                                    ) || words.len() >= 4))
                            {
                                return true;
                            }
                        }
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

        // 5. Non-ASCII natural language script detection on UNQUOTED text (ignoring template placeholders)
        if unquoted_no_tpl.chars().any(Self::is_international_script_char) {
            return true;
        }

        // 6. Natural language DevOps & Pinyin multi-word heuristic on unquoted words:
        if words.len() >= 2 && !unquoted_trimmed.contains('|') && (!has_angle_url && !unquoted_trimmed.contains('>') && !unquoted_trimmed.contains('<') || has_angle_url) {
            // Typo guard: avoid misrouting obvious 1-edit CLI typos like `gti status` or `dockre ps` to LLM
            if Self::is_likely_command_typo(words[0]) {
                return false;
            }

            if Self::is_title_case_word(raw_first)
                && !raw_tokens[1..]
                    .iter()
                    .any(|t| (t.contains('/') || t.contains('\\')) && !t.contains("file(s)") && !t.starts_with("<http"))
            {
                return true;
            }

            if words.iter().any(|w| {
                TROUBLE_WORDS.contains(w)
                    || CONCEPT_TOPIC_WORDS.contains(w)
                    || STRONG_PROSE_WORDS.contains(w)
            }) {
                return true;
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
                "nginx", "apache", "mysql", "mariadb", "postgres", "redis", "mongo", "systemd", "vlan", "vlans",
                "switch", "switches", "bgp", "ospf", "stp", "acl", "nat", "arp", "mac", "trunk", "gateway",
            ];
            const METRIC_QUALIFIERS: &[&str] = &[
                "use", "usage", "used", "util", "utilization", "free", "avail", "available", "left", "remaining",
                "full", "almost", "high", "low", "slow", "fast", "down", "dead", "stuck", "hung", "busy", "idle",
                "open", "closed", "listening", "listen", "running", "active", "inactive", "failed", "failing", "broken",
                "crash", "crashed", "crashing", "error", "errors", "status", "state", "stat", "stats", "info", "detail",
                "details", "list", "count", "top", "max", "min", "peak", "rate", "speed", "size", "space", "limit", "leak",
                "report", "summary", "overview", "history", "recent", "latest", "last", "current", "total", "all",
                "large", "largest", "big", "biggest", "heavy", "heaviest", "old", "oldest", "zombie", "orphan",
                "address", "addr", "config", "conf", "configuration", "path", "location", "version", "ver", "check",
                "view", "show", "display", "monitor", "watch", "clean", "clear", "flush", "restart", "reload", "start", "stop",
            ];

            let topic_idx: Vec<usize> = words
                .iter()
                .enumerate()
                .filter_map(|(i, w)| SYSTEM_TOPICS.contains(w).then_some(i))
                .collect();
            let qual_idx: Vec<usize> = words
                .iter()
                .enumerate()
                .filter_map(|(i, w)| METRIC_QUALIFIERS.contains(w).then_some(i))
                .collect();
            let distinct_topic_qual = topic_idx
                .iter()
                .any(|ti| qual_idx.iter().any(|qi| qi != ti));
            if !topic_idx.is_empty()
                && (distinct_topic_qual
                    || words
                        .iter()
                        .all(|w| SYSTEM_TOPICS.contains(w) || w.chars().all(|c| c.is_ascii_digit())))
            {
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
                "diagnose", "troubleshoot", "debug", "suggest", "recommend", "count", "need", "want", "reset",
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
            if words.len() >= 4
                && words
                    .iter()
                    .all(|w| w.chars().all(|c| c.is_ascii_lowercase() || c == '\''))
            {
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
    pub(super) fn detect_repl_dialect_from_env(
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
        let has_host_shell = lower.contains("bash")
            || lower.contains("powershell")
            || lower.contains("zsh")
            || lower.contains("(fish")
            || lower.contains("fish shell")
            || lower.contains("nushell")
            || lower.contains("osc_native");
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
    pub(super) fn repl_suggestion_env_rule(dialect: crate::repl_dialect::ReplDialect, is_en: bool) -> String {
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

    /// Detects the active host shell syntax family from the environment string
    /// (distinguishing non-POSIX `fish` and `nushell` from POSIX Unix shells and Windows PowerShell).
    pub(super) fn detect_host_shell_dialect(env: &str) -> HostShellDialect {
        let trimmed = env.trim();
        let lower = trimmed.to_lowercase();

        // Explicit non-POSIX shells take precedence even on Windows (e.g. `Windows 11 (nushell)`).
        if lower.contains("nushell")
            || lower.contains("(nu,")
            || lower.contains("(nu)")
            || lower.contains("nu shell")
            || lower == "nu"
        {
            return HostShellDialect::Nushell;
        }
        if lower.contains("(fish,")
            || lower.contains("(fish)")
            || lower.contains("(fish ")
            || lower.contains(", fish)")
            || lower.contains("fish shell")
            || lower.contains("/fish")
            || lower == "fish"
        {
            return HostShellDialect::Fish;
        }

        let is_windows = lower.contains("windows")
            || lower.contains("powershell")
            || lower.contains("pwsh")
            || lower.contains("cmd.exe");
        let is_unix = lower.contains("linux")
            || lower.contains("unix")
            || lower.contains("macos")
            || lower.contains("darwin")
            || lower.contains("ubuntu")
            || lower.contains("debian")
            || lower.contains("centos")
            || lower.contains("rhel")
            || lower.contains("red hat")
            || lower.contains("rocky")
            || lower.contains("alma")
            || lower.contains("fedora")
            || lower.contains("alpine")
            || lower.contains("arch")
            || lower.contains("suse")
            || lower.contains("freebsd")
            || lower.contains("openbsd")
            || lower.contains("bash")
            || lower.contains("zsh")
            || lower.contains("/sh")
            || lower.contains("osc_native")
            || lower.contains("container")
            || lower.contains("pod")
            || lower.contains("remote ssh host");

        if is_unix && !is_windows {
            HostShellDialect::PosixUnix
        } else if is_windows {
            HostShellDialect::WindowsPowerShell
        } else if is_unix {
            HostShellDialect::PosixUnix
        } else if cfg!(target_os = "windows") {
            HostShellDialect::WindowsPowerShell
        } else {
            HostShellDialect::PosixUnix
        }
    }

    /// Builds bilingual command-generation (`ask_ai`) shell constraints for the detected host shell.
    pub(super) fn host_shell_suggestion_env_rule(dialect: HostShellDialect, is_en: bool) -> String {
        match (dialect, is_en) {
            (HostShellDialect::Fish, true) => {
                "【CRITICAL ENVIRONMENT CONSTRAINT】: Current execution environment is Fish shell (non-POSIX)! You MUST generate valid Fish shell syntax ONLY — use `set -gx VAR value` (NEVER Bash `export VAR=value`), use Fish `for x in ...; ...; end` / `if ...; ...; end` blocks (NEVER Bash `do/done`, `fi`, or `[[ ... ]]`), and use `and` / `or` cleanly. Strictly DO NOT generate Windows PowerShell commands!".to_string()
            }
            (HostShellDialect::Fish, false) => {
                "【极端重要环境限制】：当前执行环境为 Fish Shell（非 POSIX 语法）！你必须且只能生成合法的 Fish 语法命令 —— 设置环境变量必须使用 `set -gx VAR value`（严禁使用 Bash 的 `export VAR=value`），循环与条件块必须使用 Fish 的 `for x in ...; ...; end` / `if ...; ...; end`（严禁 Bash 的 `do/done`、`fi`、`[[ ... ]]`），逻辑连接优先使用 `and` / `or`；绝对严禁生成 Windows PowerShell 命令！".to_string()
            }
            (HostShellDialect::Nushell, true) => {
                "【CRITICAL ENVIRONMENT CONSTRAINT】: Current execution environment is Nushell (`nu`, structured-data non-POSIX shell)! You MUST generate valid Nushell syntax ONLY — prefer native structured pipelines (e.g. `ls | where size > 10kb`, `ps | sort-by cpu -r | first 10`, `sys mem`, `open file.json`), use `let x = ...` or `$env.VAR = ...` (NEVER Bash `export VAR=val`, `&&`, `||`, or `$(...)`), and prefix external binaries with `^` when needed to avoid builtin shadowing. Strictly DO NOT generate Bash-only or PowerShell-only syntax!".to_string()
            }
            (HostShellDialect::Nushell, false) => {
                "【极端重要环境限制】：当前执行环境为 Nushell（`nu`，结构化数据非 POSIX Shell）！你必须且只能生成合法的 Nushell 语法命令 —— 优先使用原生结构化管道与内置命令（如 `ls | where size > 10kb`、`ps | sort-by cpu -r | first 10`、`sys mem`、`open file.json`），变量/环境变量必须使用 `let x = ...` 或 `$env.VAR = ...`（严禁 Bash 的 `export VAR=val`、`&&`、`||` 或 `$(...)`），必要时用 `^` 调用外部程序；绝对严禁生成纯 Bash 或 Windows PowerShell 语法！".to_string()
            }
            (HostShellDialect::PosixUnix, true) => {
                "【CRITICAL ENVIRONMENT CONSTRAINT】: Current execution environment is Linux / Unix (or Container POSIX Shell)! You MUST generate standard Bash/Zsh/POSIX sh commands (e.g., `free -h`, `ps aux`, `df -h`). Strictly DO NOT generate any Windows PowerShell commands (such as Get-CimInstance, Get-Process, etc.)!".to_string()
            }
            (HostShellDialect::PosixUnix, false) => {
                "【极端重要环境限制】：当前执行环境为 Linux / Unix 系统（或容器内部 POSIX Shell）！你必须且只能生成标准 Linux Bash / Zsh / POSIX sh 命令（例如：查看内存使用 free -h 或 cat /proc/meminfo，查看进程使用 ps aux，查看磁盘使用 df -h 等），绝对严禁生成任何 Windows PowerShell 命令（如 Get-CimInstance、Get-Process、Format-List 等）！".to_string()
            }
            (HostShellDialect::WindowsPowerShell, true) => {
                "【ENVIRONMENT NOTE】: Current execution environment is Windows. Prefer clean, native PowerShell commands.".to_string()
            }
            (HostShellDialect::WindowsPowerShell, false) => {
                "【环境指示】：当前执行环境为 Windows 系统，优先使用 PowerShell 简洁原生指令。".to_string()
            }
        }
    }

    /// Builds bilingual diagnostic review (`review_command_execution`) shell constraints.
    pub(super) fn host_shell_review_env_rule(dialect: HostShellDialect, is_en: bool) -> String {
        match (dialect, is_en) {
            (HostShellDialect::Fish, true) => {
                "【CRITICAL ENVIRONMENT CONSTRAINT】: Current execution environment is Fish shell (non-POSIX)! Any `next_command` MUST use valid Fish syntax (e.g., `set -gx VAR value`, `for ...; ...; end`, never Bash `export VAR=value` or Windows PowerShell commands)!".to_string()
            }
            (HostShellDialect::Fish, false) => {
                "【极端重要环境限制】：当前执行环境为 Fish Shell（非 POSIX 语法）！next_command 必须且只能使用合法的 Fish 语法（如 `set -gx VAR value`、`for ...; ...; end`，严禁 Bash 的 `export VAR=value` 或任何 Windows PowerShell 命令）！".to_string()
            }
            (HostShellDialect::Nushell, true) => {
                "【CRITICAL ENVIRONMENT CONSTRAINT】: Current execution environment is Nushell (`nu`)! Any `next_command` MUST use valid Nushell syntax (e.g. `ps | sort-by cpu -r | first 10`, `$env.VAR = ...`, never Bash `export`/`&&` or Windows PowerShell commands)!".to_string()
            }
            (HostShellDialect::Nushell, false) => {
                "【极端重要环境限制】：当前执行环境为 Nushell（`nu`）！next_command 必须且只能使用合法的 Nushell 语法（如 `ps | sort-by cpu -r | first 10`、`$env.VAR = ...`，严禁 Bash 的 `export`/`&&` 或任何 Windows PowerShell 命令）！".to_string()
            }
            (HostShellDialect::PosixUnix, true) => {
                "【CRITICAL ENVIRONMENT CONSTRAINT】: Current execution environment is Linux / Unix! next_command MUST be a standard Linux Bash/POSIX command (e.g. ps aux, free -h). Strictly DO NOT generate any Windows PowerShell commands!".to_string()
            }
            (HostShellDialect::PosixUnix, false) => {
                "【极端重要环境限制】：当前执行环境为 Linux / Unix 系统！next_command 必须且只能是标准 Linux Bash / POSIX 命令（如 ps aux, free -h 等），绝对严禁生成任何 Windows PowerShell 命令！".to_string()
            }
            (HostShellDialect::WindowsPowerShell, true) => {
                "【ENVIRONMENT NOTE】: Current execution environment is Windows. next_command should use PowerShell native syntax.".to_string()
            }
            (HostShellDialect::WindowsPowerShell, false) => {
                "【环境指示】：当前执行环境为 Windows 系统，next_command 使用 PowerShell 原生指令。".to_string()
            }
        }
    }

    /// Builds bilingual environment constraints for execution review (`review_command_execution`) inside a REPL.
    pub(super) fn repl_review_env_rule(dialect: crate::repl_dialect::ReplDialect, is_en: bool) -> String {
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
}

#[cfg(test)]
mod ai_intent_unit_tests {
    use super::AiEngine;

    #[test]
    fn test_switch_display_this_is_cli() {
        for cmd in [
            "dis this",
            "display this",
            "dis th",
            "display this include-default",
            "dis this interface",
        ] {
            assert!(!AiEngine::is_ai_intent(cmd), "Expected CLI for: {}", cmd);
        }
        assert!(AiEngine::is_ai_intent("display this error message please"));
    }

    #[test]
    fn test_zmodem_sz_rz_with_cjk_filenames_stays_cli() {
        for cmd in [
            "sz 思科服务器维修报告.pdf",
            "sz -y 思科服务器维修报告.pdf",
            "sz 故障排查报告.pdf",
            "sz test.txt",
            "rz",
            "rz -be",
            "rc 报表.xlsx",
            "cat 报错日志.log",
        ] {
            assert!(!AiEngine::is_ai_intent(cmd), "Expected CLI for: {}", cmd);
        }
        assert!(AiEngine::is_ai_intent("sz 怎么下载文件"));
        assert!(AiEngine::is_ai_intent("rz 为什么卡住了"));
    }
}

#[cfg(test)]
mod ai_intent_risk_proptests {
    use super::*;
    use proptest::prelude::*;

    proptest! {
        #[test]
        fn intent_risk_and_dialect_detectors_are_panic_free_on_arbitrary_utf8(s in "\\PC{0,256}") {
            let _ = AiEngine::is_ai_intent(&s);
            let _ = AiEngine::assess_risk(&s);
            let _ = AiEngine::detect_host_shell_dialect(&s);
            let _ = AiEngine::detect_repl_dialect_from_env(&s, None);
            let _ = extract_dialect_token(&s);
            let _ = looks_like_host_shell_command_for_db_repl(&s, Some("mysql"));
        }
    }
}
