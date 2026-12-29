//! Pure nonce-framed protocol parser (`__AITM_*__`), OSC 133 splitter, and TUI/REPL/launcher classifiers.
//! Zero OS/Tauri I/O dependencies — independently unit- and property-testable.

use base64::Engine;
use super::{
    build_exec_bash_loader_cmd, build_exec_env_shell_loader_cmd, build_nested_posix_loader_cmd,
    build_nested_zsh_loader_cmd, build_nested_zsh_loader_cmd_opts,
    is_aitm_protocol_or_bootstrap_line, strip_ansi_simple, DeferredHook, ShellKind, VtTuiSignals,
};

// ---------------------------------------------------------------------------
// 3. Nonce-Framed Protocol Marker Parser & Switch Auto-Classifier
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtocolFrame {
    Ready {
        cwd: String,
        hostname: String,
        user: String,
        os_name: String,
        os_kernel: String,
        shell_kind: ShellKind,
        prompt: String,
    },
    CommandStart {
        seq: Option<u64>,
    },
    CommandEnd {
        exit_code: i32,
        cwd: String,
        hostname: String,
        user: String,
        seq: Option<u64>,
        prompt: String,
    },
}

pub(super) fn decode_b64_utf8(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    base64::engine::general_purpose::STANDARD
        .decode(trimmed.as_bytes())
        .ok()
        .and_then(|b| String::from_utf8(b).ok())
        .unwrap_or_default()
}

fn parse_protocol_payload(payload: &str) -> Option<ProtocolFrame> {
    if payload == "C" {
        return Some(ProtocolFrame::CommandStart { seq: None });
    }
    if let Some(seq_str) = payload.strip_prefix("C_") {
        if let Ok(seq) = seq_str.trim().parse::<u64>() {
            return Some(ProtocolFrame::CommandStart { seq: Some(seq) });
        }
    }

    if let Some(rest) = payload.strip_prefix("D_") {
        let parts: Vec<&str> = rest.split('|').collect();
        let exit_code = parts
            .first()
            .and_then(|s| s.trim().parse::<i32>().ok())
            .unwrap_or(0);
        let cwd = parts.get(1).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let hostname = parts.get(2).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let user = parts.get(3).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let seq = parts.get(4).and_then(|s| s.trim().parse::<u64>().ok());
        let raw_prompt = parts.get(5).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let prompt = normalize_shell_prompt(&raw_prompt, &user, &hostname, &cwd);
        return Some(ProtocolFrame::CommandEnd {
            exit_code,
            cwd,
            hostname,
            user,
            seq,
            prompt,
        });
    }

    if let Some(rest) = payload.strip_prefix("READY_") {
        let parts: Vec<&str> = rest.split('|').collect();
        let cwd = parts.first().map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let hostname = parts.get(1).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let user = parts.get(2).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let os_name = parts.get(3).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let os_kernel = parts.get(4).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let shell_kind = parts
            .get(5)
            .map(|s| ShellKind::from_tag(s))
            .unwrap_or(ShellKind::Bash);
        let raw_prompt = parts.get(6).map(|s| decode_b64_utf8(s)).unwrap_or_default();
        let prompt = normalize_shell_prompt(&raw_prompt, &user, &hostname, &cwd);
        return Some(ProtocolFrame::Ready {
            cwd,
            hostname,
            user,
            os_name,
            os_kernel,
            shell_kind,
            prompt,
        });
    }

    None
}

/// Parses a single logical plain-text line for our per-session nonce protocol markers.
/// Format:
/// - `__AITM_<nonce>_C__` or `__AITM_<nonce>_C_<seq>__`
/// - `__AITM_<nonce>_D_<ec>|<cwdB64>|<hostB64>|<userB64>[|<seq>]__`
/// - `__AITM_<nonce>_READY_<cwdB64>|<hostB64>|<userB64>|<osB64>|<kernelB64>|<shellKind>__`
pub fn parse_protocol_frame(plain_line: &str, nonce: &str) -> Option<ProtocolFrame> {
    let prefix = format!("__AITM_{}_", nonce);
    let start = plain_line.find(&prefix)?;
    let after_prefix = &plain_line[start + prefix.len()..];
    let end = after_prefix.find("__")?;
    parse_protocol_payload(&after_prefix[..end])
}

/// Scans `text` for every complete nonce-framed protocol marker (`__AITM_<nonce>_...__`),
/// returning `(byte_offset, ProtocolFrame)` pairs in stream order.
/// Safely locates trailing `CommandEnd` / `Ready` markers even when an earlier `CommandStart`,
/// stale marker, or malformed prefix precedes them in a rolling raw-stream tail buffer.
pub(super) fn parse_protocol_frames_with_offsets(
    text: &str,
    nonce: &str,
) -> Vec<(usize, ProtocolFrame)> {
    let prefix = format!("__AITM_{}_", nonce);
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while cursor < text.len() {
        let Some(rel_start) = text[cursor..].find(&prefix) else {
            break;
        };
        let abs_start = cursor + rel_start;
        let payload_start = abs_start + prefix.len();
        let Some(rel_end) = text[payload_start..].find("__") else {
            break;
        };
        let payload = &text[payload_start..payload_start + rel_end];
        if let Some(frame) = parse_protocol_payload(payload) {
            out.push((abs_start, frame));
            cursor = payload_start + rel_end + 2;
        } else {
            // Do not skip over `__` in case it begins the next valid `__AITM_<nonce>_...__` frame.
            cursor = payload_start + rel_end;
        }
    }
    out
}

/// Normalizes a raw shell prompt (`PS1`/`PROMPT`) captured from a POSIX shell (`ksh`, `bash`, `zsh`, `sh`)
/// into a clean single-line display prompt matching Native Terminal (e.g. `<toptst:/u1/toptst>`,
/// `[root@ks ~]#`, `ubuntu@web01:~$`, `(venv) [root@ks app]#`).
/// Strips readline `\x01`/`\x02` markers, CSI/OSC escape sequences (including window-title OSC 0),
/// expands fallback Bash < 4.4 `\u`/`\h`/`\w`/`\W`/`\$` and unexpanded `$PWD` tokens, and returns `""`
/// for bare/generic prompts (`$`, `#`, `bash-5.1$`) so the frontend uses its structured fallback.
pub(super) fn normalize_shell_prompt(raw: &str, user: &str, hostname: &str, cwd: &str) -> String {
    if raw.trim().is_empty() {
        return String::new();
    }
    let no_ctrl: String = raw
        .chars()
        .filter(|&c| c != '\x01' && c != '\x02' && c != '\r')
        .collect();
    let mut cleaned = strip_ansi_simple(&no_ctrl);

    // Fallback expansion for Bash < 4.4 (where `${_ap@P}` is unavailable) or inherited Bash PS1
    if cleaned.contains('\\') {
        let short_host = hostname.split('.').next().unwrap_or(hostname);
        let tilde_cwd = if cwd.is_empty() {
            "~".to_string()
        } else if (user == "root" && cwd == "/root")
            || (!user.is_empty() && cwd == format!("/home/{}", user))
        {
            "~".to_string()
        } else if user == "root" && cwd.starts_with("/root/") {
            format!("~{}", &cwd["/root".len()..])
        } else if !user.is_empty() && cwd.starts_with(&format!("/home/{}/", user)) {
            format!("~{}", &cwd[format!("/home/{}", user).len()..])
        } else {
            cwd.to_string()
        };
        let short_dir = if tilde_cwd == "~" || tilde_cwd == "/" {
            tilde_cwd.clone()
        } else {
            tilde_cwd
                .trim_end_matches('/')
                .rsplit('/')
                .next()
                .filter(|s| !s.is_empty())
                .unwrap_or("~")
                .to_string()
        };
        let mut expanded = String::with_capacity(cleaned.len());
        let chars: Vec<char> = cleaned.chars().collect();
        let mut i = 0usize;
        while i < chars.len() {
            if chars[i] == '\\' && i + 1 < chars.len() {
                match chars[i + 1] {
                    '[' | ']' | 'a' => {
                        i += 2;
                        continue;
                    }
                    'u' => {
                        expanded.push_str(user);
                        i += 2;
                        continue;
                    }
                    'h' => {
                        expanded.push_str(short_host);
                        i += 2;
                        continue;
                    }
                    'H' => {
                        expanded.push_str(hostname);
                        i += 2;
                        continue;
                    }
                    'w' => {
                        expanded.push_str(&tilde_cwd);
                        i += 2;
                        continue;
                    }
                    'W' => {
                        expanded.push_str(&short_dir);
                        i += 2;
                        continue;
                    }
                    '$' => {
                        expanded.push(if user == "root" { '#' } else { '$' });
                        i += 2;
                        continue;
                    }
                    'n' => {
                        expanded.push('\n');
                        i += 2;
                        continue;
                    }
                    '\\' => {
                        expanded.push('\\');
                        i += 2;
                        continue;
                    }
                    'e' => {
                        i += 2;
                        if i < chars.len() && chars[i] == '[' {
                            i += 1;
                            while i < chars.len() {
                                let code = chars[i] as u32;
                                i += 1;
                                if (0x40..=0x7E).contains(&code) {
                                    break;
                                }
                            }
                        } else if i < chars.len() && chars[i] == ']' {
                            i += 1;
                            while i < chars.len() {
                                if chars[i] == '\x07' {
                                    i += 1;
                                    break;
                                }
                                if chars[i] == '\\' && i + 1 < chars.len() && chars[i + 1] == 'a' {
                                    i += 2;
                                    break;
                                }
                                i += 1;
                            }
                        }
                        continue;
                    }
                    '0' if i + 3 < chars.len() && chars[i + 2] == '3' && chars[i + 3] == '3' => {
                        i += 4;
                        if i < chars.len() && chars[i] == '[' {
                            i += 1;
                            while i < chars.len() {
                                let code = chars[i] as u32;
                                i += 1;
                                if (0x40..=0x7E).contains(&code) {
                                    break;
                                }
                            }
                        } else if i < chars.len() && chars[i] == ']' {
                            i += 1;
                            while i < chars.len() {
                                if chars[i] == '\x07' {
                                    i += 1;
                                    break;
                                }
                                if chars[i] == '\\' && i + 1 < chars.len() && chars[i + 1] == 'a' {
                                    i += 2;
                                    break;
                                }
                                i += 1;
                            }
                        }
                        continue;
                    }
                    _ => {}
                }
            }
            expanded.push(chars[i]);
            i += 1;
        }
        cleaned = expanded;
    }

    if !cwd.is_empty() && (cleaned.contains("$PWD") || cleaned.contains("${PWD}")) {
        cleaned = cleaned.replace("${PWD}", cwd).replace("$PWD", cwd);
    }
    if !user.is_empty() && (cleaned.contains("$USER") || cleaned.contains("$LOGNAME")) {
        cleaned = cleaned.replace("$USER", user).replace("$LOGNAME", user);
    }

    // Collapse multi-line prompts cleanly (joining 2-line Starship/Oh-My-Zsh prompts whose last line is a bare sigil)
    let non_empty: Vec<&str> = cleaned
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let candidate = match non_empty.as_slice() {
        [] => return String::new(),
        [only] => (*only).to_string(),
        [.., prev, last]
            if matches!(*last, "$" | "#" | "%" | ">" | "❯" | "➜" | "λ") =>
        {
            format!("{} {}", prev, last)
        }
        [.., last] => (*last).to_string(),
    };

    let t = candidate.trim();
    if t.is_empty() || t.len() > 160 {
        return String::new();
    }
    // Reject bare/generic uncustomized prompts so minimal shells/containers keep `[user@host dir]$`
    if matches!(t, "$" | "#" | "%" | ">" | ">>" | "❯" | "➜") {
        return String::new();
    }
    let lower = t.to_ascii_lowercase();
    let bare_shell = lower.trim_start_matches('-');
    if let Some(stem) = bare_shell.strip_suffix(['$', '#', '%', '>']) {
        let is_generic_name = matches!(stem, "bash" | "sh" | "dash" | "ash" | "ksh" | "zsh")
            || stem
                .strip_prefix("bash-")
                .or_else(|| stem.strip_prefix("sh-"))
                .or_else(|| stem.strip_prefix("ksh-"))
                .map_or(false, |ver| {
                    !ver.is_empty() && ver.bytes().all(|b| b.is_ascii_digit() || b == b'.')
                });
        if is_generic_name {
            return String::new();
        }
    }

    t.to_string()
}

/// Checks whether a remote SSH banner/initial prompt belongs to a network switch/router appliance
/// (Huawei VRP, H3C Comware, Cisco IOS/NX-OS, Ruijie) rather than a POSIX Linux/macOS host.
pub fn looks_like_network_switch_banner(text: &str) -> bool {
    let lower = text.to_lowercase();
    if lower.contains("huawei")
        || lower.contains("versatile routing platform")
        || lower.contains("h3c")
        || lower.contains("comware")
        || lower.contains("ruijie")
        || lower.contains("cisco ios")
        || lower.contains("cisco nexus")
        || lower.contains("nx-os")
        || lower.contains("info: the max number of vty users")
        || lower.contains("new h3c technologies")
        || lower.contains("all rights reserved. without the owner's prior written consent")
    {
        return true;
    }

    // Check last non-empty trimmed line for classic switch prompts like `<H3C>`, `[Huawei]`, `Switch>`, `Router#`
    if let Some(last) = text.lines().rev().find(|l| !l.trim().is_empty()) {
        let t = last.trim();
        // Exclude POSIX prompts containing `@` or `:` (like `[root@host ~]#` or `user@host:~$`)
        if !t.contains('@') && !t.contains(':') && !t.contains('/') && t.len() <= 48 {
            if (t.starts_with('<') && t.ends_with('>')) || (t.starts_with('[') && t.ends_with(']')) {
                let inner = &t[1..t.len() - 1];
                if !inner.is_empty()
                    && inner
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
                {
                    return true;
                }
            }
        }
    }

    false
}

/// Detects custom Unix/ERP angle-bracket path prompts such as TIPTOP `<toptst:/u1/toptst>`,
/// `<topprd:/u1/topprd>`, or `<user:~/work>`, excluding network switch prompts like `<H3C>`.
pub(super) fn looks_like_angle_path_prompt(cur: &str) -> bool {
    if !(cur.starts_with('<') && cur.ends_with('>') && cur.len() >= 5 && cur.len() <= 96) {
        return false;
    }
    let inner = &cur[1..cur.len() - 1];
    !inner.is_empty()
        && !inner.chars().any(char::is_whitespace)
        && !inner.contains('?')
        && !inner.contains('<')
        && !inner.contains('>')
        && (inner.contains(":/") || inner.contains(":~"))
}

/// Detects an interactive `.profile` / bastion / ERP login menu or input prompt emitted right after
/// SSH authentication (e.g. TIPTOP ERP `Please Select (1)正式區:topprd ... *)Exit [1]:`, Oracle SID
/// selectors, JumpServer menus, or OTP/choice prompts) where blindly injecting the POSIX shell
/// bootstrap script would match `*)Exit` and immediately terminate the SSH connection.
pub fn looks_like_interactive_login_menu(text: &str) -> bool {
    let Some(last_raw) = text.lines().rev().find(|l| !l.trim().is_empty()) else {
        return false;
    };
    let last = last_raw.trim();
    if last.is_empty() {
        return false;
    }
    // Standard POSIX or custom `<env:/path>` shell prompts (e.g. `<toptst:/u1/toptst>`) are ready
    // for hook injection, never interactive login menus.
    if looks_like_strict_posix_prompt(last)
        || looks_like_angle_path_prompt(last)
        || matches!(last, "$" | "#" | "%")
    {
        return false;
    }
    let last_lower = last.to_ascii_lowercase();
    // Plain MOTD / Last-login lines before `.profile` finishes are not interactive prompts
    if last_lower.starts_with("last login:")
        || last_lower.starts_with("last failed login:")
        || last_lower.starts_with("activate the web console")
        || last_lower.starts_with("welcome to ")
    {
        return false;
    }

    // 1. Line ends with a classic prompt colon or question mark (`[1]:`, `请选择：`, `(yes/no)?`)
    let ends_prompt_punct =
        last.ends_with(':') || last.ends_with('：') || last.ends_with('?') || last.ends_with('？');
    if ends_prompt_punct && last.len() <= 220 && !last_lower.ends_with("http:") && !last_lower.ends_with("https:") {
        return true;
    }

    // 2. Numbered option list combined with menu/selection keywords (including bastion asset TUIs
    // such as DAS-Security `[GateShell]` showing `001:` / `002:` lists and `Sorting:` footers)
    let lower = text.to_ascii_lowercase();
    if lower.contains("[gateshell]") {
        return true;
    }
    let has_numbered_choices = (text.contains("(1)") && text.contains("(2)"))
        || (text.contains("[1]") && text.contains("[2]"))
        || (text.contains("1)") && text.contains("2)"))
        || (text.contains("1.") && text.contains("2."))
        || (text.contains("001:") && text.contains("002:"));
    let has_menu_keyword = lower.contains("select")
        || lower.contains("choose")
        || lower.contains("choice")
        || lower.contains("menu")
        || lower.contains("sorting:")
        || lower.contains("exit")
        || lower.contains("quit")
        || text.contains("选择")
        || text.contains("選擇")
        || text.contains("选单")
        || text.contains("選單")
        || text.contains("请输入")
        || text.contains("請輸入");
    has_numbered_choices && has_menu_keyword
}

/// Detects SSH authentication, configuration, crypto, or transport failure text emitted by
/// OpenSSH before reaching a remote shell so the UI shows the real underlying error.
pub(super) fn looks_like_ssh_auth_error(text: &str) -> Option<String> {
    for line in text.lines() {
        let t = line.trim();
        let lower = t.to_lowercase();
        if lower.contains("permission denied")
            || lower.contains("authentication failed")
            || lower.contains("too many authentication failures")
            || lower.contains("no more authentication methods")
            || lower.contains("connection refused")
            || lower.contains("connection timed out")
            || lower.contains("could not resolve hostname")
            || lower.contains("host key verification failed")
            || lower.contains("kex_exchange_identification")
            || lower.contains("ssh_exchange_identification")
            || lower.contains("bad configuration option")
            || lower.contains("bad ssh2")
            || lower.contains("no matching key exchange")
            || lower.contains("no matching host key")
            || lower.contains("no matching cipher")
            || lower.contains("no matching mac")
            || lower.contains("unable to negotiate")
            || lower.contains("connection reset")
            || lower.contains("connection closed by")
            || lower.contains("network is unreachable")
            || lower.contains("no route to host")
            || lower.contains("banner exchange")
            || lower.contains("corrupted mac")
        {
            return Some(t.to_string());
        }
    }
    None
}

/// Extracts the last meaningful diagnostic line(s) emitted by OpenSSH prior to premature exit
/// when `looks_like_ssh_auth_error` did not match a known pattern.
pub(super) fn extract_ssh_premature_close_detail(text: &str) -> Option<String> {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| {
            !l.is_empty()
                && !l.contains("__AITM_")
                && !l.starts_with("stty ")
                && !l.to_ascii_lowercase().contains("password:")
        })
        .collect();
    if lines.is_empty() {
        return None;
    }
    let tail = lines
        .iter()
        .rev()
        .take(2)
        .copied()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join(" | ");
    let clipped: String = tail.chars().take(240).collect();
    if clipped.is_empty() {
        None
    } else {
        Some(clipped)
    }
}

/// Detects whether a visible prompt line is likely requesting a password/secret (zero-latency UI hint).
pub fn line_looks_like_password_prompt(line: &str) -> bool {
    let t = line.trim();
    if t.is_empty() || t.len() > 140 || t.starts_with('%') {
        return false;
    }
    let lower = t.to_lowercase();
    let ends_prompt = t.ends_with(':') || t.ends_with('：');
    if !ends_prompt {
        return false;
    }
    lower.contains("password")
        || lower.contains("passphrase")
        || lower.contains("passcode")
        || lower.contains("api key")
        || lower.contains("apikey")
        || lower.contains("secret")
        || lower.contains("token")
        || lower.contains("pin")
        || lower.contains("verify")
        || t.contains("密码")
        || t.contains("口令")
        || t.contains("密钥")
}

/// Deterministic execution plan for a user command on the Unified Real PTY engine.
/// Zero command-name whitelists are used for TUIs or line-oriented REPLs:
/// - Fullscreen/2D TUIs (`vim`, `top`, `claude`, `codex`, `watch`, etc.) promote dynamically via ANSI/VT CSI signals.
/// - Line-oriented REPLs (`sqlplus`, `mysql`, `psql`, `python`, `gdb`, custom CLIs, etc.) promote dynamically
///   via runtime idle-cursor stdin-wait / structural REPL prompt detection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LauncherPlan {
    /// Normal command executed verbatim in block-stream `Running` mode
    Normal,
    /// Known nested POSIX shell launcher (`su`, `sudo -i/-s/su`, `ssh host`, `docker/podman/kubectl exec -it`,
    /// bare `bash/zsh`) rewritten at launch time so the inner shell boots with our in-memory Hook deterministically.
    HookedNested {
        rewritten: String,
        inner_nonce: String,
        allow_raw_fallback: bool,
    },
    /// In-place POSIX shell replacement (`exec zsh -l`, `exec bash -l`, `exec $SHELL -l`, or a chained
    /// command ending with `... && exec zsh -l`) rewritten to keep Atermio's Hook active and refresh
    /// the current shell stack frame in-place without incrementing `nesting_depth`.
    HookedReplace {
        rewritten: String,
        inner_nonce: String,
    },
}

/// Runtime classification of an idle cursor line (`cursor_col > 0` with no trailing `\n` after PTY silence).
/// Completely protocol/structure-driven with zero application-name whitelists.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdleCursorKind {
    /// Cursor is at column 0 or sitting on a transient progress bar, spinner, or status message
    Streaming,
    /// Single-turn inline prompt (`Password:`, `[y/N]`, `Enter name:`, etc.) — stay inline, pause spinner
    InlineInputPrompt,
    /// Multi-turn interactive line REPL or RFC 854 telnet session — promote to same-PTY NativeCanvas
    ReplPrompt,
}

/// Classifies an idle cursor line after PTY silence (zero command-name whitelists).
/// Distinguishes genuine multi-turn REPL prompts (`SQL> `, `mysql> `, `>>> `, `postgres=# `, `(gdb) `,
/// `127.0.0.1:6379> `, custom `mycli> `) from single-turn inline prompts (`Password:`, `[y/N]`, `Name:`)
/// and transient progress bars / status lines (`42.3%`, `12 MB/s`, `Compiling...`).
pub fn classify_idle_cursor_line(cursor_line: &str, recent_output: &str) -> IdleCursorKind {
    // 1. Standard RFC 854 TELNET connection handshake banner (protocol-level signal)
    let recent_plain = strip_ansi_simple(recent_output);
    if recent_plain.contains("Escape character is '^]'") {
        return IdleCursorKind::ReplPrompt;
    }

    let trimmed = cursor_line.trim();
    if trimmed.is_empty() {
        return IdleCursorKind::Streaming;
    }

    // 2. Transient progress bars, transfer rates, spinners, package-manager logs, and in-flight status lines
    let lower = trimmed.to_ascii_lowercase();
    let looks_like_bracketed_status = trimmed.starts_with('[')
        && trimmed.ends_with(']')
        && (lower.starts_with("[working")
            || lower.starts_with("[waiting")
            || lower.starts_with("[connecting")
            || lower.starts_with("[downloading")
            || lower.starts_with("[fetching")
            || lower.starts_with("[querying")
            || lower.starts_with("[resolving")
            || lower.starts_with("[logging in")
            || lower.starts_with("[loading")
            || lower.starts_with("[scanning")
            || lower.starts_with("[building"));
    let looks_like_pkg_or_log_line = lower.contains("http://")
        || lower.contains("https://")
        || trimmed.starts_with("E: ")
        || trimmed.starts_with("W: ")
        || trimmed.starts_with("N: ")
        || trimmed.starts_with("Err:")
        || trimmed.starts_with("Ign:")
        || trimmed.starts_with("Get:")
        || trimmed.starts_with("Hit:")
        || lower.starts_with("the following ")
        || lower.starts_with("suggested packages:")
        || lower.starts_with("recommended packages:")
        || lower.starts_with("reading ")
        || lower.starts_with("building ")
        || lower.starts_with("unpacking ")
        || lower.starts_with("preparing to ")
        || lower.starts_with("setting up ")
        || lower.starts_with("processing triggers ")
        || lower.starts_with("errors were encountered")
        || lower.starts_with("waiting for cache lock");
    if looks_like_bracketed_status
        || looks_like_pkg_or_log_line
        || trimmed.contains('%')
        || trimmed.contains("/s")
        || trimmed.contains("ETA")
        || trimmed.contains("[===")
        || trimmed.contains("###")
        || trimmed.ends_with("...")
        || trimmed.ends_with('…')
        || trimmed.chars().any(|c| {
            matches!(
                c,
                '⠋' | '⠙' | '⠹' | '⠸' | '⠼' | '⠴' | '⠦' | '⠧' | '⠇' | '⠏' | '█' | '▓' | '▒' | '░'
            )
        })
    {
        return IdleCursorKind::Streaming;
    }

    // 3. Single-turn password / confirmation prompts stay inline (no fullscreen jump)
    if line_looks_like_password_prompt(trimmed)
        || (trimmed.ends_with('?') && trimmed.len() <= 100)
        || trimmed.contains("[y/N]")
        || trimmed.contains("[Y/n]")
        || trimmed.contains("[y/n]")
        || trimmed.contains("[N/y]")
        || trimmed.contains("[y/d/N]")
        || trimmed.contains("(yes/no)")
        || trimmed.contains("(y/n)")
    {
        return IdleCursorKind::InlineInputPrompt;
    }

    // 4. Universal structural REPL prompt detection (zero command-name hardcoding)
    if trimmed.len() <= 48
        && trimmed.split_whitespace().count() <= 3
        && !trimmed.starts_with("http://")
        && !trimmed.starts_with("https://")
    {
        // Exclude HTML/XML tags like `</div>`, `<html lang="en">`, `<tag/>`
        let looks_like_markup_tag = trimmed.starts_with('<')
            && trimmed.ends_with('>')
            && (trimmed.contains('/') || trimmed.contains('=') || trimmed.contains(' '));
        if !looks_like_markup_tag {
            if trimmed.ends_with('>') {
                return IdleCursorKind::ReplPrompt;
            }
            if trimmed.ends_with("=#") || trimmed.ends_with("-#") {
                return IdleCursorKind::ReplPrompt;
            }
            if trimmed.starts_with('(')
                && trimmed.ends_with(')')
                && trimmed.len() >= 4
                && trimmed.len() <= 24
                && !trimmed.contains(' ')
            {
                return IdleCursorKind::ReplPrompt;
            }
            if trimmed.starts_with("In [") && trimmed.ends_with("]:") {
                return IdleCursorKind::ReplPrompt;
            }
            // `virsh # `-style single-word prompts ending with ` #` (never shell `user@host:~# `)
            if let Some(head) = trimmed.strip_suffix(" #") {
                if !head.is_empty()
                    && !head.contains(' ')
                    && head.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                {
                    return IdleCursorKind::ReplPrompt;
                }
            }
            // Bracketed device / tool prompts: `[bluetooth]# `, `[Huawei]`, `[~HUAWEI-GigabitEthernet0/0/1]`,
            // `[zk: localhost:2181(CONNECTED) 0]` (excluding shell `[root@host ~]# `)
            if trimmed.starts_with('[')
                && !trimmed.contains('@')
                && trimmed.chars().nth(1).map_or(false, |c| !c.is_whitespace())
            {
                let body_end = trimmed.trim_end_matches(['#', '>', '$']).trim_end();
                if body_end.ends_with(']') && trimmed.len() <= 48 {
                    return IdleCursorKind::ReplPrompt;
                }
            }
            // ClickHouse `host :) ` and DuckDB `D ` prompts
            if trimmed.ends_with(":)") || trimmed == "D" {
                return IdleCursorKind::ReplPrompt;
            }
        }
    }

    // 5. Generic inline input prompts ending with `:` or `：` (`Enter name: `, `Command (m for help): `, `请选择：`):
    // mark as waiting for inline input so the UI stops the misleading "Streaming output" spinner.
    // Exclude bare log/section headings (`Error:`, `Warning:`, `Note:`, `Summary:`, `Info:`).
    let is_bare_log_heading = matches!(
        lower.as_str(),
        "error:" | "warning:" | "note:" | "info:" | "debug:" | "fatal:" | "hint:" | "summary:"
    );
    if !is_bare_log_heading
        && trimmed.len() <= 64
        && (trimmed.ends_with(':') || trimmed.ends_with('：'))
    {
        return IdleCursorKind::InlineInputPrompt;
    }

    IdleCursorKind::Streaming
}

/// Returns true when `cursor_line` is a REPL continuation prompt for an unfinished statement
/// (`    -> `, `postgres-# `, `... `, `   ...: `, `   ...> `, SQL*Plus `  2  `, sqlcmd `2> `),
/// relative to the REPL's primary prompt fingerprint.
pub fn is_repl_continuation_prompt(cursor_line: &str, primary_prompt: &str) -> bool {
    let cur = cursor_line.trim_end();
    let trimmed = cur.trim();
    if trimmed.is_empty() {
        return false;
    }
    let primary = primary_prompt.trim();
    if !primary.is_empty() && trimmed == primary {
        return false;
    }
    // MySQL / MariaDB / SQLite / Python / Node / mongosh / IPython / ClickHouse continuation shapes
    if matches!(
        trimmed,
        "->" | "'>" | "\">" | "`>" | "/*>" | "..." | "...>" | "...:" | ":-]" | ">>"
    ) {
        return true;
    }
    if trimmed.ends_with("...:") && trimmed.starts_with("...") {
        return true;
    }
    // PostgreSQL family: primary `db=#` / `db=>` -> continuation `db-#`, `db'#`, `db(#`, `db*#`, `db"#`, `db$#`
    if let Some(stem) = primary.strip_suffix("=#").or_else(|| primary.strip_suffix("=>")) {
        let term = if primary.ends_with('#') { '#' } else { '>' };
        for marker in ['-', '\'', '(', '*', '"', '$'] {
            if trimmed == format!("{}{}{}", stem, marker, term) {
                return true;
            }
        }
    }
    // SQL*Plus / RMAN / DM line-number continuation (`  2  `)
    if trimmed.chars().all(|c| c.is_ascii_digit()) && cur.starts_with(' ') {
        return true;
    }
    // SQL Server sqlcmd `2>` while primary is `1>`
    if let (Some(cur_n), Some(pri_n)) = (
        trimmed.strip_suffix('>').and_then(|s| s.trim().parse::<u32>().ok()),
        primary.strip_suffix('>').and_then(|s| s.trim().parse::<u32>().ok()),
    ) {
        return cur_n > pri_n;
    }
    // irb `irb(main):002:0*` nesting-level continuation
    if trimmed.starts_with("irb(") && trimmed.ends_with('*') {
        return true;
    }
    // Generic: indented continuation while the primary prompt is not indented
    if !primary.is_empty()
        && cur.starts_with(' ')
        && !primary_prompt.starts_with(' ')
        && trimmed.len() <= 16
        && (trimmed.ends_with('>') || trimmed.ends_with(':') || trimmed.ends_with("..."))
    {
        return true;
    }
    false
}

/// Strict POSIX shell prompt detector used for runtime Hook injection & unhooked-shell recovery
/// (`user@host:~$ `, `[user@host dir]# `, `aestro@AestrodeiMac ~ % `, `bash-5.1$ `, `/ # `, `~ $ `).
/// Deliberately excludes REPL (`>`, `=#`), network-device (`<X>`, `[X]`, `Router#`), and
/// percentage progress lines (`Downloading pkg@1.2 50%`, `user@host: file 100%`).
pub fn looks_like_strict_posix_prompt(cursor_line: &str) -> bool {
    let cur = cursor_line.trim_end();
    if cur.is_empty() || cur.len() > 160 {
        return false;
    }
    let last = cur.chars().last().unwrap_or(' ');
    if last != '$' && last != '#' && last != '%' {
        return false;
    }
    // Reject percentage progress indicators like `50%`, `99.5%`, `(42%)`, `user@host 100%`
    // while still allowing `zsh-5.9%` and `user@host ~ %`.
    if last == '%' {
        let last_tok = cur.split_whitespace().last().unwrap_or("");
        let pct_stem = last_tok
            .trim_start_matches(['(', '['])
            .trim_end_matches(['%', ')', ']']);
        if !pct_stem.is_empty()
            && pct_stem.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        {
            return false;
        }
    }
    let body = cur[..cur.len() - 1].trim_end();
    if body.is_empty() || body.ends_with('=') || body.ends_with('-') {
        return false;
    }
    // bash-5.1 / sh-4.4 / zsh-5.8
    if let Some((name, ver)) = body.split_once('-') {
        if matches!(name, "bash" | "sh" | "zsh" | "ksh" | "dash")
            && !ver.is_empty()
            && ver.chars().all(|c| c.is_ascii_digit() || c == '.')
        {
            return true;
        }
    }
    // user@host[:path] or [user@host dir] or (venv) user@host ~ %
    if body.contains('@') {
        if body.starts_with('<') || body.contains("://") || body.contains("...") {
            return false;
        }
        let words: Vec<&str> = body.split_whitespace().collect();
        if words.is_empty() || words.len() > 6 {
            return false;
        }
        // `user@host` must appear in the first 2 tokens (allowing an optional `(venv)` / `[time]` prefix)
        let has_valid_user_host = words.iter().take(2).any(|w| {
            let Some((u_raw, h_raw)) = w.split_once('@') else {
                return false;
            };
            let u = u_raw.trim_start_matches(['[', '(', '{']);
            !u.is_empty()
                && !h_raw.is_empty()
                && u.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        });
        return has_valid_user_host;
    }
    // BusyBox / container prompts: `/ #`, `~ $`, `/app #`, `/var/www/html #`
    let body_trim = body.trim();
    (body_trim.starts_with('/') || body_trim.starts_with('~'))
        && !body_trim.contains(' ')
        && cur.ends_with(&format!(" {}", last))
}

/// Returns true when an idle strict POSIX prompt matches the currently active shell frame's own
/// identity (`user@host` or previous captured prompt), strongly indicating that the current shell
/// lost Atermio's hooks in-place (e.g. via `exec zsh -l` inside a script, `source ~/.zshrc`
/// clobbering `precmd_functions`, or `PROMPT_COMMAND=` reset).
pub fn prompt_matches_current_shell(
    cursor_line: &str,
    user: &str,
    hostname: &str,
    prev_prompt: &str,
) -> bool {
    let cur = cursor_line.trim();
    if cur.is_empty() {
        return false;
    }
    let prev = prev_prompt.trim();
    if !prev.is_empty() && cur == prev {
        return true;
    }
    let u = user.trim();
    let h = hostname.trim();
    if !u.is_empty() && !h.is_empty() {
        let short_h = h.split('.').next().unwrap_or(h);
        let needle = format!("{}@{}", u, short_h).to_ascii_lowercase();
        if cur.to_ascii_lowercase().contains(&needle) {
            return true;
        }
    }
    false
}

/// Returns true when `raw_command` explicitly references shell replacement or shell rc/hook
/// reloading (`exec ...`, `source ~/.zshrc`, `. ~/.bashrc`, `PROMPT_COMMAND`, `precmd_functions`),
/// making an idle strict POSIX prompt a high-confidence in-place hook-loss signal.
pub fn command_may_reload_or_replace_shell(raw_command: &str) -> bool {
    let lower = raw_command.to_ascii_lowercase();
    let has_word = |haystack: &str, word: &str| -> bool {
        let bytes = haystack.as_bytes();
        let wlen = word.len();
        let mut off = 0usize;
        while let Some(rel) = haystack[off..].find(word) {
            let start = off + rel;
            let end = start + wlen;
            let left_ok = start == 0
                || !bytes[start - 1].is_ascii_alphanumeric() && bytes[start - 1] != b'_';
            let right_ok = end == bytes.len()
                || !bytes[end].is_ascii_alphanumeric() && bytes[end] != b'_';
            if left_ok && right_ok {
                return true;
            }
            off = start + 1;
        }
        false
    };
    let has_shell_exec_builtin = {
        let mut prev_tok = "";
        let mut found = false;
        for raw_tok in lower.split_whitespace() {
            let tok = raw_tok.trim_start_matches(['(', '{', ';', '&', '|']);
            if tok == "exec" {
                let preceded_by_container_or_flag = matches!(
                    prev_tok,
                    "docker" | "podman" | "kubectl" | "nerdctl" | "compose" | "lxc" | "incus" | "oc" | "crictl" | "find"
                ) || prev_tok.starts_with('-');
                let preceded_by_boundary = prev_tok.is_empty()
                    || prev_tok.ends_with(';')
                    || prev_tok.ends_with("&&")
                    || prev_tok.ends_with("||")
                    || matches!(prev_tok, "then" | "do" | "else" | "elif")
                    || (prev_tok.contains('=') && !prev_tok.starts_with('-'));
                if preceded_by_boundary && !preceded_by_container_or_flag {
                    found = true;
                    break;
                }
            }
            prev_tok = raw_tok;
        }
        found
    };
    if has_shell_exec_builtin
        || lower.contains("prompt_command")
        || lower.contains("precmd_functions")
        || lower.contains("preexec_functions")
    {
        return true;
    }
    let touches_rc = lower.contains(".zshrc")
        || lower.contains(".zprofile")
        || lower.contains(".bashrc")
        || lower.contains(".bash_profile")
        || lower.contains(".profile")
        || lower.contains("oh-my-zsh")
        || lower.contains("p10k");
    touches_rc && (has_word(&lower, "source") || lower.contains(" . ") || lower.starts_with(". "))
}

/// Detects genuine post-login-menu shell prompts (standard POSIX prompts plus Unix/ERP custom
/// `<env:/path>` prompts such as TIPTOP `<toptst:/u1/toptst>` or `<topprd:/u1/topprd>`), while
/// strictly rejecting interactive login menus (`Please Select ... [1]:`), password/OTP prompts,
/// and network switch prompts (`<H3C>`, `<Huawei>`, `[Switch]`).
pub fn looks_like_post_menu_shell_prompt(cursor_line: &str) -> bool {
    let cur = cursor_line.trim();
    if cur.is_empty() || cur.len() > 160 {
        return false;
    }
    if line_looks_like_password_prompt(cur) || looks_like_interactive_login_menu(cur) {
        return false;
    }
    looks_like_strict_posix_prompt(cursor_line) || looks_like_angle_path_prompt(cur)
}

/// Returns true when cleaned text arriving on an idle Block Stream PTY contains genuine
/// background/detached process output (e.g. TIPTOP `menu` / `fglrun` GUI timeout errors,
/// `[1]+ Done ...` background job notices, `wall` broadcasts), rejecting empty chunks, bare `^C`,
/// shell prompt redraws, and internal `__AITM_` protocol lines.
pub fn is_meaningful_idle_async_output(clean_output: &str) -> bool {
    for raw_line in clean_output.lines() {
        let plain = strip_ansi_simple(raw_line);
        let t = plain.trim();
        if t.is_empty() {
            continue;
        }
        if matches!(t, "^C" | "^D" | "$" | "#" | "%" | ">") {
            continue;
        }
        if is_aitm_protocol_or_bootstrap_line(t) {
            continue;
        }
        if looks_like_strict_posix_prompt(t) || looks_like_post_menu_shell_prompt(t) {
            continue;
        }
        // PowerShell bare idle prompt (`PS C:\Users\...>`)
        if t.starts_with("PS ") && t.ends_with('>') && t.len() <= 160 && t.contains('\\') {
            continue;
        }
        return true;
    }
    false
}

/// Looser end-of-statement prompt shape accepted only while a REPL statement is running
/// (e.g. Cisco `Router#` after `enable`, `virsh #`): short line ending with a prompt sigil.
pub fn looks_like_loose_repl_prompt(cursor_line: &str) -> bool {
    let trimmed = cursor_line.trim();
    if trimmed.is_empty() || trimmed.len() > 64 || trimmed.split_whitespace().count() > 4 {
        return false;
    }
    let last = trimmed.chars().last().unwrap_or(' ');
    matches!(last, '>' | '#' | '$' | '%' | ']' | ')')
}

/// Primary-buffer pager prompt awaiting a single keystroke (`--More--`, `---- More ----`, `(END)`, `:`).
pub fn looks_like_primary_pager_prompt(cursor_line: &str) -> bool {
    let t = cursor_line.trim();
    if t.is_empty() {
        return false;
    }
    let lower = t.to_ascii_lowercase();
    t == ":"
        || lower == "(end)"
        || lower.contains("--more--")
        || lower.contains("-- more --")
        || lower.contains("---- more ----")
        || (lower.starts_with("--more") && lower.ends_with(')'))
}

/// Derives a stable program key for per-program REPL view preferences from the launching command
/// (`sudo -u postgres psql` -> `psql`, `docker exec -it db mysql -uroot -p` -> `mysql`).
pub fn repl_program_key(raw_command: &str) -> String {
    let tokens: Vec<&str> = raw_command.split_whitespace().collect();
    let base = |t: &str| -> String {
        let b = t.rsplit(['/', '\\']).next().unwrap_or(t).to_ascii_lowercase();
        b.trim_end_matches(".exe").to_string()
    };
    let mut idx = 0usize;
    while idx < tokens.len() {
        let t = tokens[idx];
        let b = base(t);
        if t.contains('=') && !t.starts_with('-') {
            idx += 1;
            continue;
        }
        match b.as_str() {
            "sudo" | "env" | "nice" | "nohup" | "time" | "exec" | "command" => {
                idx += 1;
                while idx < tokens.len() && tokens[idx].starts_with('-') {
                    let flag = tokens[idx];
                    idx += 1;
                    if matches!(flag, "-u" | "-g" | "-n" | "-C") && idx < tokens.len() {
                        idx += 1;
                    }
                }
                continue;
            }
            "docker" | "podman" | "nerdctl" | "kubectl" | "oc" | "crictl" => {
                // Skip to the program after the container/pod target (or after `--`)
                if let Some(dd) = tokens.iter().position(|x| *x == "--") {
                    if dd + 1 < tokens.len() {
                        return base(tokens[dd + 1]);
                    }
                    return b;
                }
                let needed = if matches!(tokens.get(idx + 1).copied(), Some("compose")) { 3 } else { 2 };
                let mut j = idx + 1;
                let mut positional = 0usize;
                while j < tokens.len() {
                    let tj = tokens[j];
                    if tj.starts_with('-') {
                        if matches!(
                            tj,
                            "-u" | "--user" | "-w" | "--workdir" | "-e" | "--env" | "-c" | "--container" | "-n" | "--namespace"
                        ) && j + 1 < tokens.len()
                        {
                            j += 1;
                        }
                        j += 1;
                        continue;
                    }
                    positional += 1;
                    if positional > needed {
                        return base(tj);
                    }
                    j += 1;
                }
                return b;
            }
            _ => return b,
        }
    }
    String::new()
}

pub(super) fn is_clear_screen_command(raw_command: &str) -> bool {
    let trimmed = raw_command.trim();
    let first = trimmed
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(first.as_str(), "clear" | "cls" | "reset" | "clear-host")
        || trimmed.eq_ignore_ascii_case("[console]::clear()")
}

/// Recognizes well-known full-screen primary-buffer monitors (`top`, `watch`, `iotop`, `nmon`, etc.)
/// so they are classified as `promoted_fullscreen_tui` immediately on startup (e.g. when `procps-ng top`
/// emits `\x1b[?1h\x1b=\x1b[?25l` 200ms before its first `\x1b[H\x1b[2J` frame).
pub(super) fn is_known_fullscreen_primary_tui_cmd(raw_command: &str) -> bool {
    for tok in raw_command.split_whitespace() {
        let stripped = tok.trim_matches(|c| c == '\'' || c == '"');
        if stripped.is_empty() {
            continue;
        }
        // Skip leading env assignments (`TERM=xterm top`)
        if stripped.contains('=') && !stripped.starts_with('-') && !stripped.starts_with('/') {
            continue;
        }
        let base = stripped
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(stripped)
            .to_ascii_lowercase();
        // Skip transparent command wrappers (`sudo`, `env`, `nohup`, `nice`, `ionice`, `chrt`)
        if matches!(
            base.as_str(),
            "sudo" | "doas" | "env" | "command" | "nohup" | "nice" | "ionice" | "chrt" | "setsid"
        ) {
            continue;
        }
        if base.starts_with('-') {
            continue;
        }
        return matches!(
            base.as_str(),
            "top"
                | "htop"
                | "btop"
                | "atop"
                | "iotop"
                | "iftop"
                | "nethogs"
                | "nmon"
                | "watch"
                | "glances"
                | "ctop"
                | "nvtop"
                | "nload"
                | "bmon"
                | "slurm"
                | "mtr"
                | "vtop"
                | "gtop"
                | "bandwhich"
        );
    }
    false
}

/// Strong primary-buffer TUI protocol signals that are never emitted by shell command echo or
/// line-oriented REPL editors (`libedit` `smkx` `?1h` and GNU Readline `?2004h`).
/// Used to recover cleanly even if Windows ConPTY coalesces a fast TUI's opening clear-screen frame
/// over the preceding `C` marker while still in `PendingStart`.
pub(super) fn has_unambiguous_primary_tui_signal(signals: &VtTuiSignals, raw_command: &str) -> bool {
    if is_clear_screen_command(raw_command) {
        return false;
    }
    signals.mouse_tracking
        || signals.focus_reporting
        || signals.sync_output
        || signals.kitty_keyboard
        || signals.hidden_cursor_clear_screen
        || signals.hidden_cursor_home_draw
}

/// Protocol-standard Primary-Buffer Interactive TUI detector.
/// Distinguishes 2D interactive primary-buffer TUIs (`top`, `claude`, `codex`, `gemini`, `opencode`,
/// `fzf --height`, `inquirer`/`clack`, `bubbletea`, `ratatui`) from normal linear commands,
/// progress bars, and line-oriented REPL editors (`mysql`, `psql`, `python3`, `sqlite3`, `gdb` that
/// only toggle `libedit` `?1h` or readline `?2004h`) strictly via standard VT100/xterm/DEC mode signals.
pub(super) fn should_promote_primary_tui(
    signals: &VtTuiSignals,
    raw_command: &str,
    output_start_abs_row: usize,
) -> bool {
    if is_clear_screen_command(raw_command) {
        return false;
    }
    if signals.mouse_tracking
        || signals.focus_reporting
        || signals.sync_output
        || signals.kitty_keyboard
        || signals.hidden_cursor_clear_screen
    {
        return true;
    }
    if signals.hidden_cursor_home_draw
        && signals
            .min_repositioned_abs_row
            .map_or(true, |min_row| min_row < output_start_abs_row)
    {
        return true;
    }
    // 2D viewport takeover on primary buffer: cursor jumped strictly above the command's own
    // output start row by >= 2 rows (e.g. Windows ConPTY Ink/Claude/TUI redraws).
    if let Some(min_row) = signals.min_repositioned_abs_row {
        if min_row + 2 <= output_start_abs_row {
            return true;
        }
    }
    false
}

/// Splits `chunk` at the end of the active shell's `C` command-start protocol marker line
/// (`__AITM_<nonce>_C...__\r?\n`), returning `(pre_c_including_marker, post_c_command_output)`.
/// Feeding the two halves separately keeps pre-command shell echo (`CSI <row>;<col>H`) and
/// Bash 5.1+ readline `?2004h` from contaminating the running command's `VtTuiSignals`.
pub(super) fn split_at_c_marker<'a>(chunk: &'a str, active_nonce: &str) -> Option<(&'a str, &'a str)> {
    if active_nonce.is_empty() {
        return None;
    }
    let prefix = format!("__AITM_{}_C", active_nonce);
    let idx = chunk.find(&prefix)?;
    let rest = &chunk[idx + prefix.len()..];
    let end_rel = rest.find("__")?;
    let mut split_pos = idx + prefix.len() + end_rel + 2;
    if chunk[split_pos..].starts_with("\r\n") {
        split_pos += 2;
    } else if chunk[split_pos..].starts_with('\n') {
        split_pos += 1;
    }
    Some((&chunk[..split_pos], &chunk[split_pos..]))
}

/// Returns only the slice of `chunk` strictly following the `C` marker line (when present in the
/// same read chunk as the TUI's opening bytes), avoiding leaking pre-start echoed command text.
pub(super) fn slice_after_c_marker<'a>(chunk: &'a str, active_nonce: &str) -> &'a str {
    split_at_c_marker(chunk, active_nonce)
        .map(|(_, post)| post)
        .unwrap_or(chunk)
}

/// Splits `chunk` immediately after a native `OSC 133;C` sequence (`ESC ] 133 ; C [;...] (BEL | ST)`),
/// keeping pre-command readline/fish echo escape sequences separate from the running command's `VtTuiSignals`.
pub(super) fn split_at_osc133_c(chunk: &str) -> Option<(&str, &str)> {
    let prefix = "\x1b]133;C";
    let idx = chunk.find(prefix)?;
    let rest = &chunk[idx + prefix.len()..];
    // Next character after `133;C` must be `;`, BEL (`\x07`), ST (`\x1b\\`), or 8-bit ST (`\u{9c}`)
    let mut bytes_idx = 0usize;
    let first_ok = rest.starts_with(';')
        || rest.starts_with('\x07')
        || rest.starts_with("\x1b\\")
        || rest.starts_with('\u{9c}');
    if !first_ok {
        return None;
    }
    let chars: Vec<(usize, char)> = rest.char_indices().collect();
    let mut k = 0usize;
    while k < chars.len() {
        let (off, ch) = chars[k];
        if ch == '\x07' || ch == '\u{9c}' {
            bytes_idx = off + ch.len_utf8();
            let split_pos = idx + prefix.len() + bytes_idx;
            return Some((&chunk[..split_pos], &chunk[split_pos..]));
        }
        if ch == '\x1b' && k + 1 < chars.len() && chars[k + 1].1 == '\\' {
            bytes_idx = chars[k + 1].0 + 1;
            let split_pos = idx + prefix.len() + bytes_idx;
            return Some((&chunk[..split_pos], &chunk[split_pos..]));
        }
        if off > 256 {
            break;
        }
        k += 1;
    }
    let _ = bytes_idx;
    None
}

/// Detects an explicit non-POSIX shell welcome banner (e.g. `fish`, `nushell`) when native
/// `OSC 133` prompt integration is already active, allowing immediate Smart Block promotion
/// without sending an incompatible POSIX `eval/base64` bootstrap line.
pub fn detect_explicit_osc133_shell_banner(text: &str) -> Option<ShellKind> {
    let lower = text.to_ascii_lowercase();
    if lower.contains("welcome to fish")
        || lower.contains("instructions on how to use fish")
    {
        return Some(ShellKind::Fish);
    }
    if lower.contains("welcome to nushell")
        || lower.contains("nushell.sh")
        || lower.contains("startup time:") && lower.contains("nushell")
    {
        return Some(ShellKind::Nushell);
    }
    None
}

/// Detects non-POSIX syntax/command rejection errors emitted after probing a shell with our POSIX
/// bootstrap line (e.g. `fish` with `fish_greeting ""` or `nushell` with `show_banner: false`).
pub fn looks_like_non_posix_bootstrap_error(text: &str) -> Option<ShellKind> {
    let lower = text.to_ascii_lowercase();
    if lower.contains("fish: unknown command")
        || lower.contains("fish: unsupported use of")
        || lower.contains("fish: expected a command")
        || lower.contains("unsupported use of '||'")
        || lower.contains("unsupported use of '&&'")
    {
        return Some(ShellKind::Fish);
    }
    if lower.contains("nu::parser::")
        || lower.contains("nu::shell::")
        || lower.contains("error: nu::")
    {
        return Some(ShellKind::Nushell);
    }
    None
}

/// Detects non-POSIX remote shells (`csh`/`tcsh`, Windows OpenSSH `cmd.exe`, remote Windows
/// PowerShell, minimal POSIX shells lacking `base64`, restricted shells `rbash`/`rksh`, or
/// `fish`/`nushell` without OSC 133) that cannot run our POSIX Smart Block hook and should
/// degrade cleanly into a live same-PTY transparent terminal (`NativeCanvas`) instead of waiting
/// for the handshake timeout or being misclassified as a network switch.
pub fn detect_non_posix_raw_shell(text: &str, injected: bool) -> Option<&'static str> {
    if text.trim().is_empty() || looks_like_network_switch_banner(text) {
        return None;
    }
    let lower = text.to_ascii_lowercase();
    let last_non_empty = text
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .map(str::trim)
        .unwrap_or("");

    // 1. Windows OpenSSH default `cmd.exe` shell (detectable pre- and post-injection)
    let is_windows_cmd_prompt = {
        let bytes = last_non_empty.as_bytes();
        bytes.len() >= 4
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'\\'
            && last_non_empty.ends_with('>')
            && !last_non_empty.starts_with("PS ")
    };
    if lower.contains("microsoft windows [version ")
        || is_windows_cmd_prompt
        || (injected
            && (lower.contains("'stty' is not recognized")
                || lower.contains("is not recognized as an internal or external command")
                || text.contains("不是内部或外部命令")))
    {
        return Some("Windows Command Prompt");
    }

    // 2. Remote Windows PowerShell over OpenSSH (detectable pre- and post-injection)
    let is_remote_ps_prompt = last_non_empty.starts_with("PS ")
        && last_non_empty.ends_with('>')
        && last_non_empty.contains('\\')
        && last_non_empty.len() <= 160;
    if lower.contains("windows powershell")
        || lower.contains("powershell 7.")
        || is_remote_ps_prompt
    {
        return Some("Windows PowerShell");
    }

    if !injected {
        return None;
    }

    // 3. `csh` / `tcsh` syntax errors triggered by POSIX `eval "$(...)"` bootstrap
    if lower.contains("bad : modifier")
        || lower.contains("illegal variable name")
        || lower.contains("variable name must contain alphanumeric")
        || lower.contains("unmatched \".")
        || lower.contains("missing }.")
        || lower.contains("tcsh:")
        || lower.contains("csh:")
    {
        return Some("C Shell (csh/tcsh)");
    }

    // 4. Restricted shells (`rbash`, `rksh`, `rsh`)
    if lower.contains("restricted: cannot")
        || lower.contains("-rbash:")
        || lower.contains("rbash:")
        || lower.contains("restricted shell")
    {
        return Some("Restricted Shell");
    }

    // 5. Minimal POSIX container/appliance without `base64` (bootstrap `eval ""` finishes as no-op)
    if lower.contains("base64: command not found")
        || lower.contains("base64: not found")
        || lower.contains("base64: inaccessible or not found")
        || text.contains("base64: 找不到命令")
        || text.contains("base64: 未找到命令")
    {
        return Some("POSIX Shell (No base64)");
    }

    // 6. `fish` / `nushell` that do not emit native OSC 133
    if let Some(kind) = looks_like_non_posix_bootstrap_error(text)
        .or_else(|| detect_explicit_osc133_shell_banner(text))
    {
        return Some(match kind {
            ShellKind::Fish => "Fish Shell",
            ShellKind::Nushell => "Nushell",
            _ => "Non-POSIX Shell",
        });
    }

    None
}

/// Decides on SSH handshake timeout whether an alive remote PTY should be handed off to the
/// dedicated Network Switch engine (`true`) or preserved as a live transparent `NativeCanvas`
/// terminal (`false`). Prevents non-POSIX Linux/BSD/Windows shells from being misclassified as
/// network switches when POSIX hook injection fails or times out.
pub fn should_fallback_to_switch_on_handshake_timeout(pre_ready_plain: &str) -> bool {
    if looks_like_network_switch_banner(pre_ready_plain) {
        return true;
    }
    if let Some(last) = pre_ready_plain.lines().rev().find(|l| !l.trim().is_empty()) {
        let t = last.trim();
        if !t.is_empty()
            && t.len() <= 48
            && !t.contains('@')
            && !t.contains('/')
            && !t.contains('\\')
            && !t.contains(' ')
            && (t.ends_with('>') || t.ends_with('#'))
        {
            let stem = &t[..t.len() - 1];
            if stem.len() >= 2
                && stem.chars().all(|c| {
                    c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '(' | ')')
                })
            {
                return true;
            }
        }
    }
    false
}

/// Returns `Some(ShellKind)` when a user command launches an interactive shell known to emit
/// native `OSC 133` sequences (`fish`, `nu`/`nushell`, `elvish`, `xonsh`, optionally wrapped in
/// `sudo` or container `exec -it`), or bare fallback `ssh`, so a nested `OSC 133` Smart Block
/// frame can be pushed cleanly upon `133;A` -> `133;B`.
pub fn is_osc133_shell_launcher(raw_cmd: &str) -> Option<ShellKind> {
    let raw = raw_cmd.trim();
    if raw.is_empty()
        || raw.contains('\n')
        || raw.contains('|')
        || raw.contains("&&")
        || raw.contains("||")
        || raw.contains(';')
        || raw.contains('>')
        || raw.contains('<')
    {
        return None;
    }
    let mut tokens = split_shell_words_preserving_quotes(raw);
    while tokens
        .first()
        .map_or(false, |t| t.contains('=') && !t.starts_with('-'))
    {
        tokens.remove(0);
    }
    if tokens.first().copied() == Some("sudo") {
        tokens.remove(0);
        while tokens.first().map_or(false, |t| t.starts_with('-')) {
            let flag = tokens.remove(0);
            if matches!(flag, "-u" | "-g" | "-p" | "-C" | "-T" | "-h") && !tokens.is_empty() {
                tokens.remove(0);
            }
        }
    }
    if tokens.is_empty() {
        return None;
    }
    let first = tokens[0]
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(tokens[0])
        .to_ascii_lowercase();
    let rest = &tokens[1..];

    let match_shell_name = |name: &str| -> Option<ShellKind> {
        match name {
            "fish" | "fish.exe" => Some(ShellKind::Fish),
            "nu" | "nu.exe" | "nushell" | "nushell.exe" => Some(ShellKind::Nushell),
            "elvish" | "xonsh" => Some(ShellKind::OscNative),
            _ => None,
        }
    };

    if let Some(kind) = match_shell_name(&first) {
        let has_cmd_or_script = rest.iter().any(|t| {
            matches!(*t, "-c" | "--command" | "-e" | "--execute") || !t.starts_with('-')
        });
        if !has_cmd_or_script {
            return Some(kind);
        }
        return None;
    }

    // Container / Kubernetes `exec -it ... fish|nu`
    if matches!(
        first.as_str(),
        "docker" | "podman" | "kubectl" | "nerdctl" | "crictl" | "oc" | "lxc" | "incus"
    ) {
        for tok in rest.iter().rev() {
            let base = tok.rsplit('/').next().unwrap_or(tok).to_ascii_lowercase();
            if let Some(kind) = match_shell_name(&base) {
                return Some(kind);
            }
            if !tok.starts_with('-') {
                break;
            }
        }
    }

    // Raw interactive `ssh host` fallback (only used when `pending_nest_nonce.is_none()`)
    if first == "ssh" && parse_interactive_ssh_args(rest).is_some() {
        return Some(ShellKind::OscNative);
    }

    None
}

/// Checks whether a rewritten `ssh` or `sudo` command failed because the remote appliance or
/// strict `sudoers` policy rejected the launch-time exec payload, warranting clean raw fallback.
/// Covers English, Chinese, and Japanese locales so non-English servers fall back reliably.
pub(super) fn looks_like_launcher_exec_rejection(output: &str) -> bool {
    let lower = output.to_ascii_lowercase();
    lower.contains("exec request failed")
        || lower.contains("shell request failed")
        || lower.contains("subsystem request failed")
        || lower.contains("unrecognized command")
        || lower.contains("invalid input")
        || lower.contains("not allowed to execute")
        || lower.contains("sorry, user")
        || lower.contains("command not allowed")
        || lower.contains("exec is not supported")
        || lower.contains("unknown command")
        || lower.contains("failed to run command")
        || lower.contains("executable file not found")
        || lower.contains("invalid option")
        || lower.contains("unrecognized option")
        || lower.contains("illegal option")
        || lower.contains("fish:")
        || lower.contains("unsupported use of")
        || lower.contains("nu::parser")
        || output.contains("不允许执行")
        || output.contains("无权执行")
        || output.contains("权限不够")
        || output.contains("找不到命令")
        || output.contains("未找到命令")
        || output.contains("无效选项")
        || output.contains("未知选项")
        || output.contains("不正なオプション")
        || output.contains("実行できません")
}

/// Splits a shell command line into whitespace-delimited tokens while keeping single-quoted,
/// double-quoted, and backslash-escaped spans intact (preserving original quotes so re-joining
/// rewritten launcher arguments like `ssh -i "/my keys/id" host` stays valid shell syntax).
pub(super) fn split_shell_words_preserving_quotes(raw: &str) -> Vec<&str> {
    let bytes = raw.as_bytes();
    let len = bytes.len();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < len {
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= len {
            break;
        }
        let start = i;
        let mut in_single = false;
        let mut in_double = false;
        while i < len {
            let b = bytes[i];
            if in_single {
                if b == b'\'' {
                    in_single = false;
                }
                i += 1;
            } else if in_double {
                if b == b'\\' && i + 1 < len {
                    i += 2;
                } else {
                    if b == b'"' {
                        in_double = false;
                    }
                    i += 1;
                }
            } else if b == b'\\' && i + 1 < len {
                i += 2;
            } else if b == b'\'' {
                in_single = true;
                i += 1;
            } else if b == b'"' {
                in_double = true;
                i += 1;
            } else if b.is_ascii_whitespace() {
                break;
            } else {
                i += 1;
            }
        }
        if i > start {
            out.push(&raw[start..i]);
        }
    }
    out
}

/// Parses OpenSSH CLI options to determine whether `ssh [opts] <dest>` is an interactive login
/// (i.e. NO remote command after `<dest>`, and no non-shell flags `-N`/`-f`/`-V`/`-G`/`-O`/`-T`).
/// Returns `(has_tty_flag, destination)` when it is a pure interactive SSH login.
pub(super) fn parse_interactive_ssh_args(rest: &[&str]) -> Option<(bool, String)> {
    if rest.is_empty() {
        return None;
    }
    let mut i = 0usize;
    let mut has_tty_flag = false;
    let mut dest: Option<String> = None;

    while i < rest.len() {
        let tok = rest[i];
        if tok == "--" {
            i += 1;
            if i < rest.len() {
                dest = Some(rest[i].to_string());
                i += 1;
            }
            break;
        }
        if tok.starts_with('-') && tok.len() > 1 {
            // Options taking a separate argument
            if matches!(
                tok,
                "-B" | "-b"
                    | "-c"
                    | "-D"
                    | "-E"
                    | "-e"
                    | "-F"
                    | "-I"
                    | "-i"
                    | "-J"
                    | "-L"
                    | "-l"
                    | "-m"
                    | "-O"
                    | "-o"
                    | "-P"
                    | "-p"
                    | "-Q"
                    | "-R"
                    | "-S"
                    | "-W"
                    | "-w"
            ) {
                if tok == "-O" || tok == "-W" || tok == "-Q" {
                    return None;
                }
                i += 2;
                continue;
            }
            // Clustered single-letter flags
            let flags = &tok[1..];
            if flags.contains('N')
                || flags.contains('f')
                || flags.contains('V')
                || flags.contains('G')
                || flags.contains('T')
                || flags.contains('O')
                || flags.contains('W')
            {
                return None;
            }
            if flags.contains('t') {
                has_tty_flag = true;
            }
            i += 1;
            continue;
        }
        // First non-option token is destination (`host` or `user@host`)
        dest = Some(tok.to_string());
        i += 1;
        break;
    }

    // If any trailing token exists after destination, the user passed a one-shot remote command
    if i < rest.len() {
        return None;
    }

    dest.map(|d| (has_tty_flag, d))
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ExecShellTarget {
    Zsh(Option<String>),
    Bash(Option<String>),
    PosixSh(String),
    EnvShell,
}

/// Splits a single-line POSIX command at the LAST top-level unquoted `;`, `&&`, or `||` chain
/// operator (strictly ignoring operators inside `'...'`, `"..."`, backticks, `(...)`, `{...}`, or
/// backslash escapes). Returns `(prefix_including_operator, trailing_clause)`.
fn split_trailing_chain_clause(raw: &str) -> (&str, &str) {
    let bytes = raw.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut in_single = false;
    let mut in_double = false;
    let mut in_backtick = false;
    let mut paren_depth: usize = 0;
    let mut brace_depth: usize = 0;
    let mut last_sep_end: Option<usize> = None;

    while i < len {
        let b = bytes[i];
        if in_single {
            if b == b'\'' {
                in_single = false;
            }
            i += 1;
            continue;
        }
        if b == b'\\' && i + 1 < len {
            i += 2;
            continue;
        }
        if in_double {
            if b == b'"' {
                in_double = false;
            }
            i += 1;
            continue;
        }
        if in_backtick {
            if b == b'`' {
                in_backtick = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'\'' => {
                in_single = true;
                i += 1;
            }
            b'"' => {
                in_double = true;
                i += 1;
            }
            b'`' => {
                in_backtick = true;
                i += 1;
            }
            b'(' => {
                paren_depth += 1;
                i += 1;
            }
            b')' => {
                paren_depth = paren_depth.saturating_sub(1);
                i += 1;
            }
            b'{' => {
                brace_depth += 1;
                i += 1;
            }
            b'}' => {
                brace_depth = brace_depth.saturating_sub(1);
                i += 1;
            }
            b';' if paren_depth == 0 && brace_depth == 0 => {
                last_sep_end = Some(i + 1);
                i += 1;
            }
            b'&' if paren_depth == 0 && brace_depth == 0 && i + 1 < len && bytes[i + 1] == b'&' => {
                last_sep_end = Some(i + 2);
                i += 2;
            }
            b'|' if paren_depth == 0 && brace_depth == 0 && i + 1 < len && bytes[i + 1] == b'|' => {
                last_sep_end = Some(i + 2);
                i += 2;
            }
            _ => i += 1,
        }
    }

    match last_sep_end {
        Some(pos) => (&raw[..pos], &raw[pos..]),
        None => ("", raw),
    }
}

/// Checks whether a shell command snippet contains unquoted pipes, redirections, backgrounding, or
/// newlines that disqualify safe `exec <shell>` rewriting.
fn clause_has_unsafe_shell_ops(clause: &str) -> bool {
    let bytes = clause.as_bytes();
    let mut i = 0usize;
    let mut in_single = false;
    let mut in_double = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_single {
            if b == b'\'' {
                in_single = false;
            }
            i += 1;
            continue;
        }
        if b == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if in_double {
            if b == b'"' {
                in_double = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'\'' => in_single = true,
            b'"' => in_double = true,
            b'|' | b'>' | b'<' | b'&' | b'\n' | b'\r' | b';' => return true,
            _ => {}
        }
        i += 1;
    }
    in_single || in_double
}

/// Attempts to parse a standalone or trailing-chain `exec <shell> [-l|-i|--login]` clause and
/// rewrite it into a hooked in-place shell replacement (`LauncherPlan::HookedReplace`).
fn try_rewrite_exec_shell_command(
    raw: &str,
    shell_kind: ShellKind,
    inner_nonce: &str,
    cols: u16,
    rows: u16,
) -> Option<LauncherPlan> {
    if shell_kind == ShellKind::PowerShell || shell_kind.is_native_osc133() || raw.contains('\n') {
        return None;
    }
    let (prefix_raw, tail_raw) = split_trailing_chain_clause(raw);
    let tail = tail_raw.trim();
    if tail.is_empty() || clause_has_unsafe_shell_ops(tail) {
        return None;
    }
    let tokens = split_shell_words_preserving_quotes(tail);
    if tokens.len() < 2 {
        return None;
    }

    // Preserve any leading KEY=VALUE env assignments on the `exec` clause itself
    let mut idx = 0usize;
    while idx < tokens.len() && tokens[idx].contains('=') && !tokens[idx].starts_with('-') {
        idx += 1;
    }
    if idx >= tokens.len() || tokens[idx] != "exec" {
        return None;
    }
    idx += 1;

    // Parse `exec` options (`-l` login, `-a <arg0>`, `--`); reject `-c` (clean env)
    let mut is_login = false;
    while idx < tokens.len() && tokens[idx].starts_with('-') {
        let flag = tokens[idx];
        if flag == "--" {
            idx += 1;
            break;
        }
        if flag == "-l" {
            is_login = true;
            idx += 1;
            continue;
        }
        if flag == "-a" {
            if idx + 1 >= tokens.len() {
                return None;
            }
            if tokens[idx + 1].starts_with('-') {
                is_login = true;
            }
            idx += 2;
            continue;
        }
        return None;
    }
    if idx >= tokens.len() {
        return None;
    }

    let env_prefix = if idx > 1 && tokens[0].contains('=') {
        let env_end = tokens.iter().take_while(|t| t.contains('=') && !t.starts_with('-')).count();
        format!("{} ", tokens[..env_end].join(" "))
    } else {
        String::new()
    };

    let shell_tok = tokens[idx];
    let rest = &tokens[idx + 1..];

    // Validate shell flags: only allow interactive/login flags (`-l`, `-i`, `-li`, `-il`, `--login`)
    for &arg in rest {
        match arg {
            "-l" | "--login" | "-li" | "-il" => is_login = true,
            "-i" => {}
            _ => return None,
        }
    }

    let is_safe_path = |p: &str| -> bool {
        !p.is_empty()
            && p.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-' | '+'))
    };

    let target = if matches!(shell_tok, "$SHELL" | "\"$SHELL\"" | "${SHELL}" | "\"${SHELL}\"") {
        ExecShellTarget::EnvShell
    } else {
        let stripped = shell_tok.trim_matches(['"', '\'']);
        if !is_safe_path(stripped) {
            return None;
        }
        let base = stripped.rsplit('/').next().unwrap_or(stripped).to_ascii_lowercase();
        let explicit_bin = if stripped.contains('/') {
            Some(stripped.to_string())
        } else {
            None
        };
        match base.as_str() {
            "zsh" => ExecShellTarget::Zsh(explicit_bin),
            "bash" => ExecShellTarget::Bash(explicit_bin),
            "sh" | "dash" | "ash" | "ksh" => ExecShellTarget::PosixSh(stripped.to_string()),
            _ => return None,
        }
    };

    let lead_ws = &tail_raw[..tail_raw.len() - tail_raw.trim_start().len()];
    let rewritten = match target {
        ExecShellTarget::EnvShell => {
            let loader = build_exec_env_shell_loader_cmd(inner_nonce, cols, rows, is_login);
            format!("{}{}{}exec sh -c '{}'", prefix_raw, lead_ws, env_prefix, loader)
        }
        ExecShellTarget::Zsh(ref bin) => {
            let loader =
                build_nested_zsh_loader_cmd_opts(inner_nonce, cols, rows, bin.as_deref(), is_login);
            format!("{}{}{}exec sh -c \"{}\"", prefix_raw, lead_ws, env_prefix, loader)
        }
        ExecShellTarget::Bash(ref bin) => {
            let loader =
                build_exec_bash_loader_cmd(inner_nonce, cols, rows, bin.as_deref(), is_login);
            format!("{}{}{}exec sh -c \"{}\"", prefix_raw, lead_ws, env_prefix, loader)
        }
        ExecShellTarget::PosixSh(ref _bin) => {
            let loader = build_nested_posix_loader_cmd(inner_nonce, cols, rows, is_login);
            format!("{}{}{}exec sh -c \"{}\"", prefix_raw, lead_ws, env_prefix, loader)
        }
    };
    Some(LauncherPlan::HookedReplace {
        rewritten,
        inner_nonce: inner_nonce.to_string(),
    })
}

/// Deterministically classifies and optionally rewrites a launcher command (`su`, `sudo -i/-s/su`,
/// `ssh host`, `docker/podman/kubectl exec -it ... bash|sh`, bare `bash`/`zsh`, and standalone or
/// trailing-chain `exec zsh|bash|sh|$SHELL [-l]`) so the new shell carries our in-memory Hook from
/// process birth — zero prompt-guessing, zero temp files left on disk.
pub fn classify_and_rewrite_command(
    command: &str,
    shell_kind: ShellKind,
    inner_nonce: &str,
    cols: u16,
    rows: u16,
) -> LauncherPlan {
    let raw = command.trim();
    if shell_kind.is_native_osc133() {
        return LauncherPlan::Normal;
    }
    if raw.is_empty() {
        return LauncherPlan::Normal;
    }

    // 0. Standalone or trailing-chain in-place shell replacement (`exec zsh -l`, `... && exec $SHELL -l`)
    if let Some(plan) = try_rewrite_exec_shell_command(raw, shell_kind, inner_nonce, cols, rows) {
        return plan;
    }

    if raw.contains('\n')
        || raw.contains('|')
        || raw.contains("&&")
        || raw.contains("||")
        || raw.contains(';')
        || raw.contains('>')
        || raw.contains('<')
    {
        return LauncherPlan::Normal;
    }

    let tokens: Vec<&str> = split_shell_words_preserving_quotes(raw);
    if tokens.is_empty() {
        return LauncherPlan::Normal;
    }

    // Preserve any leading KEY=VALUE env assignments
    let mut idx = 0usize;
    while idx < tokens.len() && tokens[idx].contains('=') && !tokens[idx].starts_with('-') {
        idx += 1;
    }
    if idx >= tokens.len() {
        return LauncherPlan::Normal;
    }
    let env_prefix = if idx > 0 {
        format!("{} ", tokens[..idx].join(" "))
    } else {
        String::new()
    };

    let first = tokens[idx].to_ascii_lowercase();
    let rest = &tokens[idx + 1..];

    // 1. `su` / `su -` / `su root` / `su - root` (exclude `su -c ...` / `--help`)
    if first == "su" {
        if rest
            .iter()
            .any(|t| *t == "-c" || t.starts_with("--command") || *t == "--help" || *t == "--version")
        {
            return LauncherPlan::Normal;
        }
        // Login `su -` already executes `/etc/profile` & `~/.bash_profile`; only source `~/.bashrc`
        // to avoid running `/etc/profile.d/*.sh` twice (huge speedup on Oracle / enterprise servers).
        let is_login_su = rest.iter().any(|t| matches!(*t, "-" | "-l" | "--login"));
        let su_loader = build_nested_posix_loader_cmd(inner_nonce, cols, rows, !is_login_su);
        let rewritten = if rest.is_empty() {
            format!("{}su -c \"{}\"", env_prefix, su_loader)
        } else {
            // Place `-c "<loader>"` BEFORE `[-]` / `<user>` to match POSIX/util-linux/BSD `su [options] [-] [user]`
            format!("{}su -c \"{}\" {}", env_prefix, su_loader, rest.join(" "))
        };
        return LauncherPlan::HookedNested {
            rewritten,
            inner_nonce: inner_nonce.to_string(),
            allow_raw_fallback: false,
        };
    }

    let loader = build_nested_posix_loader_cmd(inner_nonce, cols, rows, true);

    // 2. `sudo -i`, `sudo -s`, `sudo su [...]`, `sudo ssh [...]`, `sudo docker exec -it ...`
    if first == "sudo" {
        if rest.is_empty() {
            return LauncherPlan::Normal;
        }
        let mut r = 0usize;
        let mut sudo_flags: Vec<&str> = Vec::new();
        let mut is_login_or_shell = false;

        while r < rest.len() {
            let tok = rest[r];
            if matches!(tok, "-i" | "-s" | "--login" | "--shell") {
                is_login_or_shell = true;
                r += 1;
                continue;
            }
            if matches!(tok, "-u" | "-g" | "-p" | "-C" | "-T" | "-h") {
                if r + 1 < rest.len() {
                    sudo_flags.push(tok);
                    sudo_flags.push(rest[r + 1]);
                }
                r += 2;
                continue;
            }
            if tok.starts_with('-') {
                sudo_flags.push(tok);
                r += 1;
                continue;
            }
            break;
        }

        // Pure `sudo -i` / `sudo -s` (with optional `-u user` / `-E` / `-H`)
        if is_login_or_shell && r >= rest.len() {
            let flag_str = if sudo_flags.is_empty() {
                String::new()
            } else {
                format!("{} ", sudo_flags.join(" "))
            };
            let rewritten = format!("{}sudo {}sh -c \"{}\"", env_prefix, flag_str, loader);
            return LauncherPlan::HookedNested {
                rewritten,
                inner_nonce: inner_nonce.to_string(),
                allow_raw_fallback: true,
            };
        }

        // `sudo <sublauncher>` (e.g. `sudo su -`, `sudo ssh host`, `sudo docker exec -it c bash`)
        if r < rest.len() && !is_login_or_shell {
            let inner_cmd = rest[r..].join(" ");
            if let LauncherPlan::HookedNested {
                rewritten: inner_rewritten,
                inner_nonce: n,
                ..
            } = classify_and_rewrite_command(&inner_cmd, shell_kind, inner_nonce, cols, rows)
            {
                let flag_str = if sudo_flags.is_empty() {
                    String::new()
                } else {
                    format!("{} ", sudo_flags.join(" "))
                };
                return LauncherPlan::HookedNested {
                    rewritten: format!("{}sudo {}{}", env_prefix, flag_str, inner_rewritten),
                    inner_nonce: n,
                    allow_raw_fallback: true,
                };
            }
        }
        return LauncherPlan::Normal;
    }

    // 3. Interactive `ssh [opts] <dest>` (works from BOTH Linux/macOS Bash/Zsh AND Windows PowerShell!)
    if first == "ssh" {
        if let Some((has_tty_flag, _dest)) = parse_interactive_ssh_args(rest) {
            let tty_prefix = if has_tty_flag { "" } else { "-t " };
            let rewritten = format!(
                "{}ssh {}{} \"{}\"",
                env_prefix,
                tty_prefix,
                rest.join(" "),
                loader
            );
            return LauncherPlan::HookedNested {
                rewritten,
                inner_nonce: inner_nonce.to_string(),
                allow_raw_fallback: true,
            };
        }
        return LauncherPlan::Normal;
    }

    // 4. Container / Kubernetes interactive shells:
    //    `docker|podman|nerdctl exec|run -it <target> [--] <shell> [-l|-i|--login]`,
    //    `docker compose exec <svc> <shell>` / `docker-compose exec <svc> <shell>` (TTY by default unless `-T`),
    //    `kubectl|oc exec -it <pod> [-c x] -- <shell> [-l]`, `crictl exec -it <id> <shell>`,
    //    `lxc|incus exec <ctr> -- <shell>`, `oc rsh <pod>` (defaults to `/bin/sh`).
    let is_compose = (first == "docker" || first == "podman") && rest.first().copied() == Some("compose");
    let is_compose_bin = first == "docker-compose" || first == "podman-compose";
    if matches!(
        first.as_str(),
        "docker" | "podman" | "kubectl" | "nerdctl" | "crictl" | "oc" | "lxc" | "incus" | "docker-compose" | "podman-compose"
    ) {
        // Locate the trailing shell token, allowing only flag tokens (`-l`, `-i`, `--login`) after it
        let mut shell_idx: Option<usize> = None;
        for (k, t) in rest.iter().enumerate().rev() {
            let b = t.rsplit('/').next().unwrap_or(t);
            if matches!(b, "bash" | "sh" | "zsh" | "ash" | "dash") {
                shell_idx = Some(k);
                break;
            }
            if !t.starts_with('-') {
                break;
            }
        }
        let has_tty_flag = rest.iter().any(|t| {
            *t == "-it"
                || *t == "-ti"
                || (t.starts_with('-') && !t.starts_with("--") && t.contains('i') && t.contains('t'))
        }) || (rest.iter().any(|t| *t == "-i" || *t == "--interactive")
            && rest.iter().any(|t| *t == "-t" || *t == "--tty"));
        let no_tty = rest.iter().any(|t| *t == "-T" || *t == "--no-TTY" || *t == "--no-tty");
        let sub_has = |s: &str| rest.iter().any(|t| *t == s);

        // `oc rsh <pod>` without command -> `oc rsh <pod> sh -c "<loader>"`
        if first == "oc" && rest.first().copied() == Some("rsh") && shell_idx.is_none() {
            let positional = rest.iter().skip(1).filter(|t| !t.starts_with('-')).count();
            if positional == 1 {
                let rewritten = format!("{}oc {} sh -c \"{}\"", env_prefix, rest.join(" "), loader);
                return LauncherPlan::HookedNested {
                    rewritten,
                    inner_nonce: inner_nonce.to_string(),
                    allow_raw_fallback: true,
                };
            }
            return LauncherPlan::Normal;
        }

        let interactive_ok = if is_compose || is_compose_bin {
            sub_has("exec") && !no_tty
        } else if first == "lxc" || first == "incus" {
            sub_has("exec") && sub_has("--")
        } else {
            (sub_has("exec") || sub_has("run")) && has_tty_flag
        };

        if let Some(si) = shell_idx {
            if interactive_ok && si >= 2 {
                let last_base = rest[si].rsplit('/').next().unwrap_or(rest[si]);
                let prefix_args = rest[..si].join(" ");
                let effective_loader = if last_base == "zsh" {
                    build_nested_zsh_loader_cmd(inner_nonce, cols, rows)
                } else {
                    loader.clone()
                };
                let rewritten = format!(
                    "{}{} {} sh -c \"{}\"",
                    env_prefix, first, prefix_args, effective_loader
                );
                return LauncherPlan::HookedNested {
                    rewritten,
                    inner_nonce: inner_nonce.to_string(),
                    allow_raw_fallback: true,
                };
            }
        }
        return LauncherPlan::Normal;
    }

    // 4b. `chroot <dir>` / `nsenter <opts>` without a command run `$SHELL`: hook them deterministically
    if (first == "chroot" || first == "nsenter") && shell_kind != ShellKind::PowerShell {
        let bare_login = if first == "chroot" {
            rest.iter().filter(|t| !t.starts_with('-')).count() == 1
        } else {
            let mut k = 0usize;
            let mut has_cmd = false;
            while k < rest.len() {
                let t = rest[k];
                if matches!(t, "-t" | "--target" | "-S" | "--setuid" | "-G" | "--setgid" | "-w" | "--wd" | "-r" | "--root") {
                    k += 2;
                    continue;
                }
                if !t.starts_with('-') {
                    has_cmd = true;
                    break;
                }
                k += 1;
            }
            !has_cmd
        };
        if bare_login {
            let joined = rest.join(" ");
            let rewritten = if joined.is_empty() {
                format!("{}{} sh -c \"{}\"", env_prefix, first, loader)
            } else {
                format!("{}{} {} sh -c \"{}\"", env_prefix, first, joined, loader)
            };
            return LauncherPlan::HookedNested {
                rewritten,
                inner_nonce: inner_nonce.to_string(),
                allow_raw_fallback: true,
            };
        }
        return LauncherPlan::Normal;
    }

    // 5a. Windows PowerShell host: `bash` (WSL / Git Bash) and `wsl [-d <distro>] [-u <user>] [~]`.
    //     Never rewrite to `sh` here: Windows has no `sh` on PATH by default.
    if shell_kind == ShellKind::PowerShell {
        if first == "bash" || first == "bash.exe" {
            let has_cmd_or_script = rest.iter().any(|t| *t == "-c" || !t.starts_with('-'));
            if !has_cmd_or_script {
                let rewritten = format!("{}bash -c \"{}\"", env_prefix, loader);
                return LauncherPlan::HookedNested {
                    rewritten,
                    inner_nonce: inner_nonce.to_string(),
                    allow_raw_fallback: false,
                };
            }
            return LauncherPlan::Normal;
        }
        if first == "wsl" || first == "wsl.exe" {
            let mut k = 0usize;
            let mut kept: Vec<&str> = Vec::new();
            while k < rest.len() {
                let t = rest[k];
                match t {
                    "-d" | "--distribution" | "-u" | "--user" | "--cd" => {
                        if k + 1 >= rest.len() {
                            return LauncherPlan::Normal;
                        }
                        kept.push(t);
                        kept.push(rest[k + 1]);
                        k += 2;
                    }
                    "~" => {
                        kept.push("--cd");
                        kept.push("~");
                        k += 1;
                    }
                    // Any command / exec / management flag means this is not a bare interactive login
                    _ => return LauncherPlan::Normal,
                }
            }
            let opts = if kept.is_empty() { String::new() } else { format!("{} ", kept.join(" ")) };
            let rewritten = format!("{}wsl {}-e sh -c \"{}\"", env_prefix, opts, loader);
            return LauncherPlan::HookedNested {
                rewritten,
                inner_nonce: inner_nonce.to_string(),
                allow_raw_fallback: false,
            };
        }
        return LauncherPlan::Normal;
    }

    // 5. Bare POSIX subshell (`bash`, `bash -l`, `zsh`, `zsh -l`, `sh`) -> spawn child `sh -c "<loader>"` (never `exec` in parent!)
    let first_base = first.rsplit('/').next().unwrap_or(&first);
    if matches!(first_base, "bash" | "zsh" | "sh" | "dash" | "ash" | "ksh") {
        let has_cmd_or_script = rest.iter().any(|t| *t == "-c" || !t.starts_with('-'));
        if !has_cmd_or_script {
            let is_login = rest
                .iter()
                .any(|t| matches!(*t, "-l" | "--login" | "-li" | "-il"));
            let effective_loader = if first_base == "zsh" {
                let explicit_bin = if first.contains('/') { Some(tokens[idx]) } else { None };
                build_nested_zsh_loader_cmd_opts(inner_nonce, cols, rows, explicit_bin, is_login)
            } else if first_base == "bash" && is_login {
                let explicit_bin = if first.contains('/') { Some(tokens[idx]) } else { None };
                build_exec_bash_loader_cmd(inner_nonce, cols, rows, explicit_bin, true)
            } else {
                loader
            };
            let rewritten = format!("{}sh -c \"{}\"", env_prefix, effective_loader);
            return LauncherPlan::HookedNested {
                rewritten,
                inner_nonce: inner_nonce.to_string(),
                allow_raw_fallback: false,
            };
        }
    }

    LauncherPlan::Normal
}

/// Classifies launchers whose interactive shell can only be hooked AFTER launch (no safe rewrite):
/// - Deterministic: the launcher always ends in an interactive POSIX login shell.
/// - Inspect: `docker|podman|nerdctl run -it <img>` without a command, `docker attach`, `docker start -ai`
///   (the container's default program must be verified out-of-band before typing anything).
/// - Offer: `telnet` (a login may or may not reach a POSIX shell): only a one-click chip, never auto-write.
pub(super) fn classify_deferred_hook(command: &str) -> DeferredHook {
    let raw = command.trim();
    if raw.is_empty()
        || raw.contains('\n')
        || raw.contains('|')
        || raw.contains(';')
        || raw.contains("&&")
        || raw.contains('>')
        || raw.contains('<')
    {
        return DeferredHook::None;
    }
    let mut tokens: Vec<&str> = raw.split_whitespace().collect();
    // Strip `sudo [flags]` and leading env assignments
    loop {
        if tokens.first().map_or(false, |t| t.contains('=') && !t.starts_with('-')) {
            tokens.remove(0);
            continue;
        }
        if tokens.first().copied() == Some("sudo") {
            tokens.remove(0);
            while tokens.first().map_or(false, |t| t.starts_with('-')) {
                let flag = tokens.remove(0);
                if matches!(flag, "-u" | "-g" | "-p" | "-C" | "-h") && !tokens.is_empty() {
                    tokens.remove(0);
                }
            }
            continue;
        }
        break;
    }
    if tokens.is_empty() {
        return DeferredHook::None;
    }
    let first = tokens[0].rsplit(['/', '\\']).next().unwrap_or(tokens[0]).to_ascii_lowercase();
    let rest = &tokens[1..];
    let has_flag = |f: &str| rest.iter().any(|t| *t == f);

    match first.as_str() {
        "vagrant" if rest.first().copied() == Some("ssh") && !has_flag("-c") && !has_flag("--command") && !has_flag("--") => {
            DeferredHook::Deterministic
        }
        "distrobox" | "toolbox" if rest.first().copied() == Some("enter") && !has_flag("--") && !has_flag("-e") && !has_flag("--exec") => {
            DeferredHook::Deterministic
        }
        "machinectl" if rest.first().copied() == Some("shell") && rest.len() <= 2 => DeferredHook::Deterministic,
        "lxc" | "incus" | "multipass" if rest.first().copied() == Some("shell") && rest.len() == 2 => DeferredHook::Deterministic,
        "minikube" if rest.first().copied() == Some("ssh") && rest.len() == 1 => DeferredHook::Deterministic,
        "telnet" => DeferredHook::Offer,
        "docker" | "podman" | "nerdctl" => {
            let engine = first.clone();
            if rest.first().copied() == Some("attach") && rest.len() >= 2 {
                if let Some(target) = rest.iter().skip(1).rev().find(|t| !t.starts_with('-')) {
                    return DeferredHook::Inspect { engine, target: target.to_string(), is_image: false };
                }
            }
            if rest.first().copied() == Some("start")
                && rest.iter().any(|t| t.starts_with('-') && !t.starts_with("--") && t.contains('a') && t.contains('i'))
            {
                if let Some(target) = rest.iter().skip(1).rev().find(|t| !t.starts_with('-')) {
                    return DeferredHook::Inspect { engine, target: target.to_string(), is_image: false };
                }
            }
            if rest.first().copied() == Some("run") {
                let has_tty = rest.iter().any(|t| {
                    *t == "-it" || *t == "-ti" || (t.starts_with('-') && !t.starts_with("--") && t.contains('i') && t.contains('t'))
                }) || (has_flag("-i") && has_flag("-t"))
                    || (has_flag("--interactive") && has_flag("--tty"));
                if !has_tty {
                    return DeferredHook::None;
                }
                // Skip option values to locate the image; anything after the image is a command
                const BOOL_FLAGS: &[&str] = &[
                    "-i", "-t", "-d", "-P", "--rm", "--privileged", "--init", "--read-only", "--interactive",
                    "--tty", "--detach", "--publish-all", "--no-healthcheck", "--oom-kill-disable", "--sig-proxy",
                ];
                let mut k = 1usize;
                let mut entrypoint: Option<String> = None;
                while k < rest.len() {
                    let t = rest[k];
                    if t == "--" {
                        k += 1;
                        break;
                    }
                    if !t.starts_with('-') {
                        break;
                    }
                    if let Some(v) = t.strip_prefix("--entrypoint=") {
                        entrypoint = Some(v.to_string());
                        k += 1;
                        continue;
                    }
                    if t == "--entrypoint" {
                        entrypoint = rest.get(k + 1).map(|s| s.to_string());
                        k += 2;
                        continue;
                    }
                    let is_bool = BOOL_FLAGS.contains(&t)
                        || t.contains('=')
                        || (!t.starts_with("--") && t.len() > 2 && t[1..].chars().all(|c| "itdP".contains(c)));
                    k += if is_bool { 1 } else { 2 };
                }
                if k >= rest.len() {
                    return DeferredHook::None;
                }
                let image = rest[k];
                let has_command = k + 1 < rest.len();
                if let Some(ep) = entrypoint {
                    let base = ep.rsplit('/').next().unwrap_or(&ep).to_string();
                    if matches!(base.as_str(), "bash" | "sh" | "zsh" | "ash" | "dash") && !has_command {
                        return DeferredHook::Deterministic;
                    }
                    return DeferredHook::None;
                }
                if has_command {
                    return DeferredHook::None;
                }
                return DeferredHook::Inspect { engine, target: image.to_string(), is_image: true };
            }
            DeferredHook::None
        }
        _ => DeferredHook::None,
    }
}

/// Decides from `docker inspect` output (`<entrypoint json>|<cmd json>` or `<path json>|<args json>`)
/// whether the container's default program is an interactive POSIX shell.
pub(super) fn inspect_output_is_interactive_shell(output: &str) -> bool {
    let line = output.lines().map(str::trim).find(|l| l.contains('|')).unwrap_or("");
    let Some((a, b)) = line.split_once('|') else {
        return false;
    };
    let parse_list = |s: &str| -> Vec<String> {
        let s = s.trim();
        if s == "null" || s.is_empty() || s == "[]" {
            return Vec::new();
        }
        if s.starts_with('[') {
            return serde_json::from_str::<Vec<String>>(s).unwrap_or_default();
        }
        // `.Path` is a plain JSON string
        serde_json::from_str::<String>(s).map(|v| vec![v]).unwrap_or_default()
    };
    let is_shell = |p: &str| {
        let base = p.rsplit('/').next().unwrap_or(p);
        matches!(base, "bash" | "sh" | "zsh" | "ash" | "dash")
    };
    let only_shell_flags = |args: &[String]| args.iter().all(|x| matches!(x.as_str(), "-l" | "-i" | "--login"));
    let first = parse_list(a);
    let second = parse_list(b);
    if first.is_empty() {
        // image: no entrypoint -> CMD decides
        return !second.is_empty() && is_shell(&second[0]) && only_shell_flags(&second[1..]);
    }
    // image entrypoint (or container `.Path`) must itself be a shell with no command arguments
    is_shell(&first[0]) && only_shell_flags(&first[1..]) && (second.is_empty() || only_shell_flags(&second))
}


#[cfg(test)]
mod protocol_proptests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn recognizes_known_fullscreen_primary_tui_commands() {
        assert!(is_known_fullscreen_primary_tui_cmd("top"));
        assert!(is_known_fullscreen_primary_tui_cmd("sudo top -d 1"));
        assert!(is_known_fullscreen_primary_tui_cmd("TERM=xterm-256color /usr/bin/top -c"));
        assert!(is_known_fullscreen_primary_tui_cmd("watch -n 1 df -h"));
        assert!(is_known_fullscreen_primary_tui_cmd("sudo env LANG=C iotop -o"));
        assert!(!is_known_fullscreen_primary_tui_cmd("ls -la"));
        assert!(!is_known_fullscreen_primary_tui_cmd("cat /tmp/top.log"));
        assert!(!is_known_fullscreen_primary_tui_cmd("mysql -u root"));
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(96))]

        #[test]
        fn protocol_parsers_and_classifiers_are_panic_free_and_reject_forged_nonces(
            raw in "\\PC{0,160}",
            nonce in "[a-f0-9]{8}",
            other_nonce in "[a-f0-9]{8}",
        ) {
            let _ = parse_protocol_frame(&raw, &nonce);
            let _ = split_at_c_marker(&raw, &nonce);
            let _ = split_at_osc133_c(&raw);
            let _ = classify_idle_cursor_line(&raw, &raw);
            let _ = is_known_fullscreen_primary_tui_cmd(&raw);
            let _ = classify_and_rewrite_command(&raw, ShellKind::Bash, &nonce, 120, 32);

            // Forged nonce must never decode as a valid frame for `nonce`
            if nonce != other_nonce {
                let forged = format!("__AITM_{}_C_1__", other_nonce);
                prop_assert_eq!(parse_protocol_frame(&forged, &nonce), None);
                prop_assert_eq!(split_at_c_marker(&forged, &nonce), None);
            }
        }
    }
}
