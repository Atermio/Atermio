//! Pure dialect-aware REPL statement splitters for SQL (`Oracle`/`SQL*Plus`, `PostgreSQL`,
//! `MySQL`/`MariaDB`, `SQL Server`, `SQLite`, `ClickHouse`, `DuckDB`), Python (`>>>`),
//! and line-oriented REPLs (`redis-cli`, `mongosh`, `gdb`, switch CLI).

/// Returns true if a trimmed SQL line is a standalone client meta-command that executes on Enter
/// as its own statement without waiting for a trailing `;` (e.g. SQL*Plus `SET LINESIZE 200`,
/// `SHOW USER`, `DESC emp`, `psql` `\dt`, `sqlite3` `.tables`, `exit`/`quit`).
pub(super) fn is_standalone_sql_meta_line(trimmed: &str) -> bool {
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with('\\') || trimmed.starts_with('.') {
        return true;
    }
    let upper = trimmed.to_ascii_uppercase();
    if upper.ends_with(',') || upper.ends_with('(') || upper.ends_with(" AND") || upper.ends_with(" OR") {
        return false;
    }
    let first_word = upper.split_whitespace().next().unwrap_or("");
    matches!(
        first_word,
        "SET"
            | "COL"
            | "COLUMN"
            | "SPOOL"
            | "PROMPT"
            | "TIMING"
            | "HOST"
            | "DEFINE"
            | "UNDEFINE"
            | "WHENEVER"
            | "BREAK"
            | "COMPUTE"
            | "TTITLE"
            | "BTITLE"
            | "CLEAR"
            | "DESC"
            | "DESCRIBE"
            | "SHOW"
            | "USE"
            | "STATUS"
            | "HELP"
            | "EXIT"
            | "QUIT"
            | "CONN"
            | "CONNECT"
            | "DISC"
            | "DISCONNECT"
            | "STARTUP"
            | "SHUTDOWN"
            | "ARCHIVE"
            | "RECOVER"
    )
}

/// Returns true when the opening line of a SQL statement starts an Oracle PL/SQL block that
/// contains internal `;` terminators and ends with a standalone `/` line.
pub(super) fn starts_plsql_block(trimmed: &str) -> bool {
    let upper = trimmed.to_ascii_uppercase();
    let words: Vec<&str> = upper.split_whitespace().collect();
    if words.is_empty() {
        return false;
    }
    if matches!(words[0], "BEGIN" | "DECLARE") {
        return true;
    }
    if words[0] == "CREATE" {
        let mut idx = 1;
        if words.get(idx) == Some(&"OR") && words.get(idx + 1) == Some(&"REPLACE") {
            idx += 2;
        }
        if words.get(idx) == Some(&"EDITIONABLE") || words.get(idx) == Some(&"NONEDITIONABLE") {
            idx += 1;
        }
        if let Some(obj) = words.get(idx) {
            return matches!(
                *obj,
                "PROCEDURE" | "FUNCTION" | "TRIGGER" | "PACKAGE" | "TYPE"
            );
        }
    }
    false
}

/// Splits a multi-line SQL payload into logical statements so each statement can be submitted
/// sequentially after the REPL prompt returns.
#[allow(dead_code)]
pub(super) fn split_sql_repl_statements(input: &str) -> Vec<String> {
    split_sql_repl_statements_ex(input, "")
}

/// Returns the byte length of a PostgreSQL dollar-quote opener/closer (`$$` or `$tag$`) starting at
/// `i`, or `None` when the `$` at `i` is not a dollar-quote delimiter (e.g. Oracle `v$session`).
fn dollar_quote_tag_len(bytes: &[u8], i: usize) -> Option<usize> {
    if bytes.get(i) != Some(&b'$') {
        return None;
    }
    if i > 0 {
        let prev = bytes[i - 1];
        if prev.is_ascii_alphanumeric() || prev == b'_' || prev == b'$' {
            return None;
        }
    }
    let mut j = i + 1;
    while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
        if j == i + 1 && bytes[j].is_ascii_digit() {
            return None;
        }
        j += 1;
    }
    if j < bytes.len() && bytes[j] == b'$' {
        Some(j - i + 1)
    } else {
        None
    }
}

/// Dialect-aware SQL statement splitter. `dialect`: `"oracle"` enables PL/SQL `/` terminators,
/// `"postgres"` disables them (PostgreSQL `CREATE FUNCTION ... $$ ... $$;` ends with `;`),
/// `"sqlserver"` splits on standalone `GO` batch separators only, `""` = auto.
pub(super) fn split_sql_repl_statements_ex(input: &str, dialect: &str) -> Vec<String> {
    let normalized = input.replace("\r\n", "\n").replace('\r', "\n");
    if dialect == "sqlserver" {
        // sqlcmd executes nothing until `GO`: keep each batch (including its `GO` line) as one unit
        let mut out: Vec<String> = Vec::new();
        let mut buf: Vec<&str> = Vec::new();
        for line in normalized.lines() {
            if buf.is_empty() && line.trim().is_empty() {
                continue;
            }
            buf.push(line);
            if line.trim().eq_ignore_ascii_case("go") {
                out.push(buf.join("\n").trim().to_string());
                buf.clear();
            }
        }
        if !buf.is_empty() {
            let tail = buf.join("\n").trim().to_string();
            if !tail.is_empty() {
                out.push(tail);
            }
        }
        return out;
    }
    let allow_plsql_slash = dialect != "postgres";
    let allow_dollar_quotes = dialect != "oracle" && dialect != "mysql";
    let mut out: Vec<String> = Vec::new();
    let mut buf: Vec<String> = Vec::new();
    let mut in_single_quote = false;
    let mut in_double_quote = false;
    let mut in_block_comment = false;
    let mut in_plsql_block = false;
    let mut delimiter = ";".to_string();
    // Active PostgreSQL dollar-quote tag (`$$` or `$fn$`) spanning lines
    let mut dollar_tag: Option<String> = None;

    let flush_buf = |buf: &mut Vec<String>, out: &mut Vec<String>| {
        let joined = buf.join("\n").trim().to_string();
        if !joined.is_empty() {
            out.push(joined);
        }
        buf.clear();
    };

    for raw_line in normalized.lines() {
        let trimmed = raw_line.trim();
        let outside_state =
            !in_single_quote && !in_double_quote && !in_block_comment && dollar_tag.is_none();

        if buf.is_empty() && outside_state {
            if trimmed.is_empty() {
                continue;
            }
            // Drop standalone `-- ...` comment lines between statements so SQL*Plus never echoes extra `SQL>`
            if trimmed.starts_with("--") {
                continue;
            }
            // Support MySQL `DELIMITER //` ... `DELIMITER ;`
            let upper = trimmed.to_ascii_uppercase();
            if upper.starts_with("DELIMITER ") {
                let new_delim = trimmed[10..].trim();
                if !new_delim.is_empty() {
                    out.push(trimmed.to_string());
                    delimiter = new_delim.to_string();
                    continue;
                }
            }
            if allow_plsql_slash && starts_plsql_block(trimmed) {
                in_plsql_block = true;
            } else if is_standalone_sql_meta_line(trimmed) && !trimmed.contains(&delimiter) {
                out.push(trimmed.to_string());
                continue;
            }
        } else if !buf.is_empty() && outside_state && !in_plsql_block && trimmed.is_empty() {
            // Drop blank lines inside plain SQL statements so SQL*Plus never cancels the buffer
            continue;
        }

        if in_plsql_block && outside_state && trimmed == "/" {
            buf.push("/".to_string());
            flush_buf(&mut buf, &mut out);
            in_plsql_block = false;
            continue;
        }

        // Scan line character-by-character so delimiters inside quotes or comments never split statements
        let bytes = raw_line.as_bytes();
        let delim_bytes = delimiter.as_bytes();
        let mut seg_start = 0usize;
        let mut i = 0usize;
        while i < bytes.len() {
            if let Some(ref tag) = dollar_tag {
                let tb = tag.as_bytes();
                if i + tb.len() <= bytes.len() && &bytes[i..i + tb.len()] == tb {
                    i += tb.len();
                    dollar_tag = None;
                } else {
                    i += 1;
                }
                continue;
            }
            if in_block_comment {
                if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    in_block_comment = false;
                    i += 2;
                } else {
                    i += 1;
                }
                continue;
            }
            if in_single_quote {
                if bytes[i] == b'\'' {
                    if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                        i += 2;
                        continue;
                    }
                    in_single_quote = false;
                }
                i += 1;
                continue;
            }
            if in_double_quote {
                if bytes[i] == b'"' {
                    in_double_quote = false;
                }
                i += 1;
                continue;
            }
            if i + 1 < bytes.len() && bytes[i] == b'-' && bytes[i + 1] == b'-' {
                break;
            }
            if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                in_block_comment = true;
                i += 2;
                continue;
            }
            if bytes[i] == b'\'' {
                in_single_quote = true;
                i += 1;
                continue;
            }
            if bytes[i] == b'"' {
                in_double_quote = true;
                i += 1;
                continue;
            }
            if allow_dollar_quotes && bytes[i] == b'$' {
                if let Some(tag_len) = dollar_quote_tag_len(bytes, i) {
                    dollar_tag = Some(raw_line[i..i + tag_len].to_string());
                    i += tag_len;
                    continue;
                }
            }
            if !in_plsql_block
                && !delim_bytes.is_empty()
                && i + delim_bytes.len() <= bytes.len()
                && &bytes[i..i + delim_bytes.len()] == delim_bytes
                && raw_line.is_char_boundary(seg_start)
                && raw_line.is_char_boundary(i + delim_bytes.len())
            {
                let piece = raw_line[seg_start..i + delim_bytes.len()].trim_end();
                if !piece.trim().is_empty() {
                    buf.push(piece.trim_start().to_string());
                }
                flush_buf(&mut buf, &mut out);
                i += delim_bytes.len();
                seg_start = i;
                continue;
            }
            i += 1;
        }

        if raw_line.is_char_boundary(seg_start) {
            let tail = raw_line[seg_start..].trim_end();
            if !tail.trim().is_empty() {
                if buf.is_empty() {
                    buf.push(tail.trim_start().to_string());
                } else {
                    buf.push(tail.to_string());
                }
            }
        }
    }

    flush_buf(&mut buf, &mut out);
    if out.is_empty() {
        let fallback = normalized.trim();
        if !fallback.is_empty() {
            out.push(fallback.to_string());
        }
    }
    out
}

/// Splits a Python REPL (`>>>`) payload into top-level executable units while keeping indented blocks
/// (`def`/`class`/`for`/`if`/`while`/`with`/`try` + `elif`/`else`/`except`/`finally`) intact with a
/// trailing blank line so CPython commits each compound block before the next statement.
pub(super) fn split_python_repl_statements(input: &str) -> Vec<String> {
    let normalized = input.replace("\r\n", "\n").replace('\r', "\n");
    let mut out: Vec<String> = Vec::new();
    let mut block: Vec<String> = Vec::new();
    let mut block_indented = false;

    let flush = |block: &mut Vec<String>, block_indented: &mut bool, out: &mut Vec<String>| {
        if !block.is_empty() {
            let mut joined = block.join("\n");
            if *block_indented {
                // Extra newline commits indented blocks at `...` prompt in CPython REPL
                joined.push('\n');
            }
            out.push(joined);
            block.clear();
            *block_indented = false;
        }
    };

    for raw_line in normalized.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            flush(&mut block, &mut block_indented, &mut out);
            continue;
        }
        let is_indented = raw_line.starts_with(' ') || raw_line.starts_with('\t');
        let is_clause_cont = matches!(
            trimmed.split([' ', ':']).next().unwrap_or(""),
            "elif" | "else" | "except" | "finally"
        );
        if is_indented || (is_clause_cont && !block.is_empty()) {
            block.push(raw_line.trim_end().to_string());
            if is_indented {
                block_indented = true;
            }
        } else {
            flush(&mut block, &mut block_indented, &mut out);
            block.push(raw_line.trim_end().to_string());
        }
    }
    flush(&mut block, &mut block_indented, &mut out);
    out
}

/// Splits a multi-line interactive REPL command into sequential logical units based on the active
/// prompt (`SQL>`, `mysql>`, `postgres=#`, `>>>`, `sqlite>`, `redis>`, switch prompts, etc.).
pub(super) fn split_repl_statements(input: &str, prompt_hint: &str) -> Vec<String> {
    split_repl_statements_for(input, prompt_hint, "")
}

/// Infers the SQL splitting dialect from the live prompt when no explicit dialect is known.
pub(super) fn sql_split_dialect_from_prompt(prompt_hint: &str) -> &'static str {
    let p = prompt_hint.trim();
    let low = p.to_ascii_lowercase();
    if p.ends_with("SQL>") || low.starts_with("rman>") {
        "oracle"
    } else if low.ends_with("=#") || low.ends_with("=>") || low.contains("postgres") {
        "postgres"
    } else if low.contains("mysql") || low.contains("mariadb") || low.contains("obclient") {
        "mysql"
    } else if p.strip_suffix('>').map_or(false, |n| !n.is_empty() && n.trim().chars().all(|c| c.is_ascii_digit())) {
        "sqlserver"
    } else {
        ""
    }
}

/// Dialect-aware variant of [`split_repl_statements`]; `dialect` comes from the Smart REPL session
/// (`mysql`, `postgres`, `oracle`, `sqlserver`, `sqlite`, `python`, ...) and overrides prompt sniffing.
pub(super) fn split_repl_statements_for(input: &str, prompt_hint: &str, dialect: &str) -> Vec<String> {
    let normalized = input.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if dialect == "python" {
        return split_python_repl_statements(&normalized);
    }
    let explicit_sql = matches!(
        dialect,
        "mysql" | "postgres" | "oracle" | "sqlserver" | "sqlite" | "clickhouse" | "duckdb"
    );
    if explicit_sql {
        return split_sql_repl_statements_ex(&normalized, dialect);
    }
    if matches!(dialect, "redis" | "mongo" | "node") {
        let lines: Vec<String> = normalized
            .lines()
            .map(|l| l.trim_end().to_string())
            .filter(|l| !l.trim().is_empty())
            .collect();
        return if lines.is_empty() { vec![trimmed.to_string()] } else { lines };
    }
    let p_low = prompt_hint.trim().to_ascii_lowercase();
    let is_python = p_low.ends_with(">>>") || p_low.ends_with("...") || p_low.starts_with("in [");
    if is_python {
        return split_python_repl_statements(&normalized);
    }
    let is_sql_prompt = p_low.contains("sql>")
        || p_low.contains("mysql>")
        || p_low.contains("mariadb")
        || p_low.contains("postgres")
        || p_low.ends_with("=#")
        || p_low.ends_with("=>")
        || p_low.contains("sqlite>")
        || p_low.contains("clickhouse")
        || p_low.contains("duckdb")
        || p_low.contains("db2")
        || p_low.contains("trino>")
        || p_low.contains("presto>")
        || p_low.contains("hive>");
    let looks_like_sql = trimmed.contains(';')
        && normalized.lines().any(|l| {
            let w = l.trim().split_whitespace().next().unwrap_or("").to_ascii_uppercase();
            matches!(
                w.as_str(),
                "SELECT"
                    | "SHOW"
                    | "DESC"
                    | "DESCRIBE"
                    | "SET"
                    | "COL"
                    | "COLUMN"
                    | "WITH"
                    | "INSERT"
                    | "UPDATE"
                    | "DELETE"
                    | "CREATE"
                    | "ALTER"
                    | "DROP"
                    | "BEGIN"
                    | "DECLARE"
                    | "EXPLAIN"
                    | "USE"
                    | "GRANT"
                    | "REVOKE"
            )
        });
    if is_sql_prompt || looks_like_sql {
        return split_sql_repl_statements_ex(&normalized, sql_split_dialect_from_prompt(prompt_hint));
    }

    // Generic line-oriented REPL (`redis-cli`, `gdb`, `telnet`, switch CLI): execute non-empty lines sequentially
    let lines: Vec<String> = normalized
        .lines()
        .map(|l| l.trim_end().to_string())
        .filter(|l| !l.trim().is_empty())
        .collect();
    if lines.is_empty() {
        vec![trimmed.to_string()]
    } else {
        lines
    }
}

#[cfg(test)]
mod repl_split_proptests {
    use super::*;
    use proptest::prelude::*;

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(96))]
        #[test]
        fn repl_statement_splitters_are_panic_free_across_all_dialects_and_utf8(
            raw in ".*",
            prompt in prop_oneof![
                Just("SQL>"),
                Just("mysql>"),
                Just("postgres=#"),
                Just(">>>"),
                Just("1>"),
                Just("redis:6379>"),
            ],
            dialect in prop_oneof![
                Just(""),
                Just("oracle"),
                Just("postgres"),
                Just("mysql"),
                Just("sqlserver"),
                Just("python"),
                Just("redis"),
            ]
        ) {
            let _ = split_repl_statements_for(&raw, prompt, dialect);
            let _ = split_sql_repl_statements_ex(&raw, dialect);
            let _ = split_python_repl_statements(&raw);
        }
    }
}
