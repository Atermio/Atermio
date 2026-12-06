//! Pure network switch & Telnet CLI text parsers: interactive prompt detection,
//! backspace/CR simulation, pager marker stripping, and command-echo cleaning.
//! Zero OS/network I/O dependencies — independently unit- and property-testable.

pub fn is_interactive_prompt_text(s: &str) -> bool {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_lowercase();
    // 1. Explicit [Y/N] or (y/n) confirmation queries (save, public-key local create rsa, overwrite, etc.)
    if lower.contains("[y/n]") || lower.contains("(y/n)") || lower.contains("[yes/no]") || lower.contains("(yes/no)") {
        if trimmed.ends_with(':') || trimmed.ends_with('：') || trimmed.ends_with(']') || trimmed.ends_with(')') {
            return true;
        }
    }
    if (lower.contains("are you sure")
        || lower.contains("confirm to replace")
        || lower.contains("continue?[y/n]")
        || lower.contains("continue? [y/n]")
        || lower.contains("overwrite?[y/n]")
        || lower.contains("overwrite? [y/n]"))
        && (trimmed.ends_with(':') || trimmed.ends_with('：') || trimmed.ends_with(']') || trimmed.ends_with(')'))
    {
        return true;
    }
    // 2. Interactive prompts ending with ':' or '?' with explicit query keywords (login:, Password:, Please input the file name...:, [flash:/startup.cfg]:, modulus[default = 1024]:)
    let last_line = trimmed.lines().last().unwrap_or(trimmed).trim();
    let last_lower = last_line.to_lowercase();
    if last_line.ends_with(':') || last_line.ends_with('：') {
        if !last_line.starts_with('%') && (
            last_lower.contains("login")
            || last_lower.contains("username")
            || last_lower.contains("user name")
            || last_lower.contains("password")
            || last_lower.contains("passcode")
            || last_lower.contains("verification code")
            || last_lower.contains("authenticator")
            || last_lower.contains("mfa")
            || last_lower.contains("otp")
            || last_lower.contains("动态口令")
            || last_lower.contains("验证码")
            || last_lower.contains("please input")
            || last_lower.contains("press the enter key")
            || last_lower.contains("enter key")
            || last_lower.contains("file name")
            || last_lower.contains(".cfg")
            || last_lower.contains("modulus")
            || last_lower.contains("default =")
            || last_lower.contains("default:")
            || last_lower.contains("confirm")
            || last_lower.contains("sure")
            || last_lower.contains("[y/n]")
            || last_lower.contains("(y/n)")
        ) {
            return true;
        }
    }
    if last_line.ends_with(']') && (lower.contains("[y/n]") || lower.contains("(y/n)")) {
        return true;
    }
    false
}

pub fn is_telnet_prompt(s: &str) -> bool {
    let trimmed = s.trim_end();
    if trimmed.is_empty() || trimmed.ends_with(':') {
        return false;
    }
    if let Some(last_line) = trimmed.lines().last() {
        let l = last_line.trim();
        // Pager strings (---- More ----) are pagination pauses, never final switch prompts
        if l.contains("---- More") || l.contains("--More--") {
            return false;
        }
        // Exclude special CLI help indicators and syntax error messages
        if l == "<cr>" || l.starts_with('(') || l.starts_with('%') || l.starts_with('^') {
            return false;
        }
        // Configuration lines starting with '#' are comments or block dividers, NEVER device prompts
        if l.starts_with('#') {
            return false;
        }
        // Shell commands, redirects, or scripts are NEVER device prompts.
        // Note: match explicit shell redirect forms (` 2>`, `2>&`, `2>/`, ` 1>`, `1>&`, `1>/`)
        // instead of bare `"1>"` / `"2>"`, which would falsely reject switch prompts ending in `1` or `2`
        // (e.g. `<SW1>`, `<SZNS_10D#1-10.0.0.1>`, `<CORE-10.0.0.2>`, `Switch2>`).
        if l.contains(" 2>")
            || l.contains(" 1>")
            || l.contains("2>&")
            || l.contains("1>&")
            || l.contains("2>/")
            || l.contains("1>/")
            || l.contains("&>")
            || l.contains(">&")
            || l.contains("/dev/null")
            || l.contains("expand_aliases")
            || l.contains("shopt")
            || l.contains("export ")
            || l.contains("printf ")
            || l.contains("HISTFILE")
        {
            return false;
        }

        // 1. H3C Comware / Huawei VRP prompt: <hostname> or [hostname] or [hostname-view]
        // Examples: <BL3F-JG10-10.0.0.27>, <SZNS_10D#1-10.0.0.1>, [BL3F-JG10-10.0.0.27-Vlan-interface300]
        // IMPORTANT: If a line starts with '<' (or non-Linux '['), it MUST be closed with '>' (or ']')
        // so switch sysnames containing '#' (e.g. `<SZNS_10D#1>`) are never truncated mid-prompt!
        if l.starts_with('<') {
            if !l.ends_with('>') {
                return false;
            }
            let inner = l[1..l.len() - 1].trim();
            return !inner.is_empty()
                && !inner.contains(' ')
                && !inner.contains(';')
                && inner.chars().any(|c| c.is_alphanumeric());
        }
        if l.starts_with('[') && !l.contains('@') && !l.contains('~') {
            if !l.ends_with(']') {
                return false;
            }
            let inner = l[1..l.len() - 1].trim();
            return !inner.is_empty()
                && !inner.contains(' ')
                && !inner.contains(';')
                && inner.chars().any(|c| c.is_alphanumeric());
        }

        // 2. Cisco IOS / Arista EOS / Linux shell prompt: Hostname# or Hostname> or user@host:~$
        // Must end with '#', '>', or '$' and have an alphanumeric hostname before it (no spaces before prompt char)
        if l.ends_with('#') || l.ends_with('>') || l.ends_with('$') {
            // Linux prompt: [root@ks ~]# or user@host:~$
            if l.starts_with('[') && (l.contains('@') || l.contains('~')) {
                return true;
            }
            if l.contains('@') && l.contains(':') && !l.contains(';') {
                return true;
            }
            // Device prompt: single word or Name(config)#, no spaces
            if !l.contains(' ') && !l.contains(';') && !l.contains('|') && !l.contains('\'') && !l.contains('"') {
                let prefix = &l[..l.len() - 1].trim();
                if !prefix.is_empty() && prefix.chars().any(|c| c.is_alphanumeric()) {
                    if let Some(last_char) = prefix.chars().last() {
                        if last_char.is_alphanumeric() || last_char == ')' || last_char == ']' {
                            return true;
                        }
                    }
                }
            }
        }
    }
    false
}

/// Strips ANSI VT100 escape sequences, emulates line-cell overwrites for bare Carriage Return (\r),
/// cursor backspaces (\x08 / \x7f / CSI D), and line clear (CSI K).
pub fn apply_backspaces(s: &str) -> String {
    let mut out: Vec<u8> = Vec::new();
    let mut current_line: Vec<u8> = Vec::new();
    let mut col: usize = 0;

    let src = s.as_bytes();
    let len = src.len();
    let mut i = 0;

    while i < len {
        let b = src[i];

        if b == 0x1B {
            // Escape sequence
            if i + 1 < len {
                let next = src[i + 1];
                if next == b'[' {
                    // CSI sequence: ESC [ ... [0x40-0x7E]
                    let start_params = i + 2;
                    let mut p = start_params;
                    while p < len && (src[p] >= 0x20 && src[p] <= 0x3F) {
                        p += 1;
                    }
                    if p < len && src[p] >= 0x40 && src[p] <= 0x7E {
                        let final_byte = src[p];
                        let params_str = std::str::from_utf8(&src[start_params..p]).unwrap_or("");
                        let count = params_str.parse::<usize>().unwrap_or(1).max(1);

                        match final_byte {
                            b'D' => {
                                // Cursor Back (left)
                                col = col.saturating_sub(count);
                            }
                            b'C' => {
                                // Cursor Forward (right)
                                col += count;
                            }
                            b'K' => {
                                // Erase in line
                                if params_str == "2" {
                                    current_line.clear();
                                    col = 0;
                                } else if params_str == "1" {
                                    for idx in 0..col.min(current_line.len()) {
                                        current_line[idx] = b' ';
                                    }
                                } else {
                                    current_line.truncate(col);
                                }
                            }
                            b'J' => {
                                // Erase in display (CSI J): 0 or empty = from cursor to end of screen/line
                                if params_str == "2" {
                                    current_line.clear();
                                    col = 0;
                                } else {
                                    current_line.truncate(col);
                                }
                            }
                            b'H' | b'f' => {
                                // Cursor Position: 1-indexed line;col
                                if let Some((_, col_str)) = params_str.split_once(';') {
                                    let c = col_str.parse::<usize>().unwrap_or(1).max(1);
                                    col = c - 1;
                                } else {
                                    col = 0;
                                }
                            }
                            b'G' => {
                                // Cursor Horizontal Absolute
                                col = count.saturating_sub(1);
                            }
                            _ => {}
                        }
                        i = p + 1;
                        continue;
                    } else {
                        i += 2;
                        continue;
                    }
                } else if next == b']' {
                    // OSC sequence: ESC ] ... (BEL \x07 or ST \x1b\)
                    i += 2;
                    while i < len {
                        if src[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if src[i] == 0x1B && i + 1 < len && src[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                    continue;
                } else if next == b'(' || next == b')' || next == b'*' || next == b'+' {
                    // Character set designation: ESC ( B
                    i += if i + 2 < len { 3 } else { len - i };
                    continue;
                } else {
                    // 2-byte escape sequence: ESC <char>
                    i += 2;
                    continue;
                }
            } else {
                i += 1;
                continue;
            }
        } else if b == 0x08 || b == 0x7F {
            // Backspace / DEL: move cursor left 1 column
            col = col.saturating_sub(1);
            i += 1;
        } else if b == 0x07 || b == 0x00 {
            // Ignore BEL / NUL control characters (e.g. Comware backspace beep)
            i += 1;
        } else if b == b'\r' {
            if i + 1 < len && src[i + 1] == b'\n' {
                // CRLF: standard line ending
                if col < current_line.len() && current_line[col..].iter().all(|&c| c == b' ') {
                    current_line.truncate(col);
                }
                out.extend_from_slice(&current_line);
                out.push(b'\r');
                out.push(b'\n');
                current_line.clear();
                col = 0;
                i += 2;
            } else {
                // Bare Carriage Return: move cursor to column 0 for cell overwriting
                col = 0;
                i += 1;
            }
        } else if b == b'\n' {
            // Bare Newline: flush line
            if col < current_line.len() && current_line[col..].iter().all(|&c| c == b' ') {
                current_line.truncate(col);
            }
            out.extend_from_slice(&current_line);
            out.push(b'\n');
            current_line.clear();
            col = 0;
            i += 1;
        } else {
            // Regular printable character (or utf-8 continuation byte)
            if col < current_line.len() {
                current_line[col] = b;
            } else {
                while current_line.len() < col {
                    current_line.push(b' ');
                }
                current_line.push(b);
            }
            col += 1;
            i += 1;
        }
    }

    if col < current_line.len() && current_line[col..].iter().all(|&c| c == b' ') {
        current_line.truncate(col);
    }
    out.extend_from_slice(&current_line);

    String::from_utf8_lossy(&out).to_string()
}

/// Cleans embedded network device pager markers (e.g. "---- More ----", "--More--")
/// and strips any terminal erasure spaces left by switch paging prompts while preserving line indentation.
pub fn clean_telnet_pager_markers(line: &str) -> String {
    let trimmed = line.trim();
    // Do not alter error caret indicator lines: every leading space is column-significant for alignment!
    if trimmed == "^" {
        return line.to_string();
    }
    // If the line is purely a standalone pager marker, keep it for pager UI pause detection
    if trimmed == "---- More ----" || trimmed == "--More--" {
        return line.to_string();
    }
    if trimmed == "---- More" || trimmed == "----" {
        return String::new();
    }
    if trimmed.starts_with("---- More") && trimmed.ends_with("----") {
        return line.to_string();
    }
    if trimmed == "---- More" || trimmed == "----" {
        return String::new();
    }

    let mut result = line.to_string();

    // 1. Clean embedded Comware style "---- More ... ----" markers
    while let Some(start_idx) = result.find("---- More") {
        let search_start = start_idx + 9;
        if search_start <= result.len() {
            if let Some(end_rel) = result[search_start..].find("----") {
                let marker_end = search_start + end_rel + 4;
                let after = result[marker_end..].to_string();
                if after.trim().is_empty() {
                    result.truncate(start_idx);
                    break;
                } else {
                    let before = result[..start_idx].to_string();
                    let leading_spaces = after.chars().take_while(|c| *c == ' ').count();
                    let spaces_to_strip = if leading_spaces >= 15 { 15 } else { leading_spaces };
                    let cleaned_after = &after[spaces_to_strip..];
                    result = format!("{}{}", before, cleaned_after);
                }
            } else {
                break;
            }
        } else {
            break;
        }
    }

    // 2. Clean embedded Cisco style "--More--" markers
    while let Some(start_idx) = result.find("--More--") {
        let marker_end = start_idx + 8;
        let after = result[marker_end..].to_string();
        if after.trim().is_empty() {
            result.truncate(start_idx);
            break;
        } else {
            let before = result[..start_idx].to_string();
            let leading_spaces = after.chars().take_while(|c| *c == ' ').count();
            let spaces_to_strip = if leading_spaces >= 8 { 8 } else { leading_spaces };
            let cleaned_after = &after[spaces_to_strip..];
            result = format!("{}{}", before, cleaned_after);
        }
    }

    // 3. Strip switch pager erasure spaces (15-18 leading spaces) left on config lines when
    // `---- More ----` was erased earlier. Strictly cap at <= 18 spaces and exclude port
    // continuation tokens so tabular column alignment (e.g. `display vlan brief` 43-space
    // port lists, Huawei 16-space `GE0/0/4(D)` continuations, MAC/ARP tables) is preserved intact.
    let lead_spaces = result.chars().take_while(|c| *c == ' ').count();
    if lead_spaces >= 8 && result.trim().is_empty() {
        return String::new();
    }
    let looks_like_port_continuation = {
        let first_tok = result.trim_start().split_whitespace().next().unwrap_or("");
        first_tok.contains('/')
            || first_tok.starts_with("UT:")
            || first_tok.starts_with("TG:")
            || first_tok.starts_with("Eth-Trunk")
            || first_tok.starts_with("BAGG")
    };
    if (15..=18).contains(&lead_spaces) && !looks_like_port_continuation {
        let remainder = &result[15..];
        if remainder.starts_with(' ') {
            let inner_trimmed = remainder.trim_start();
            let first_word = inner_trimmed.split_whitespace().next().unwrap_or("").to_lowercase();
            const TOP_KEYWORDS: &[&str] = &[
                "#", "vlan", "interface", "undo", "sysname", "stp", "return", "quit",
                "display", "version", "telnet", "irf", "lldp", "password-recovery",
                "user-interface", "ip", "radius", "domain", "local-user", "acl"
            ];
            if TOP_KEYWORDS.contains(&first_word.as_str()) {
                result = remainder[1..].to_string();
            } else {
                result = remainder.to_string();
            }
        } else {
            result = remainder.to_string();
        }
    }

    result
}

/// Cleans switch terminal output: removes prompt echoes, trailing switch prompts,
/// standalone/embedded pager markers (---- More ----), and SIGINT (^C) indicators.
pub fn clean_switch_final_output(raw_output: &str, trimmed_cmd: &str) -> String {
    let normalized = apply_backspaces(raw_output)
        .replace("\r\r\n", "\n")
        .replace("\r\n", "\n")
        .replace("\r\0", "")
        .replace('\r', "\n");
    let mut s = normalized.trim_start_matches('\n');
    if !trimmed_cmd.is_empty() && s.starts_with(trimmed_cmd) {
        s = s[trimmed_cmd.len()..].trim_start_matches('\n');
    }

    let mut clean_s = s.to_string();
    let mut detected_prompt = String::new();
    loop {
        let trimmed = clean_s.trim_end();
        if let Some(last_line) = trimmed.lines().last() {
            let l = last_line.trim();
            if is_telnet_prompt(l) {
                if detected_prompt.is_empty() {
                    detected_prompt = l.to_string();
                }
                if let Some(idx) = clean_s.rfind(last_line) {
                    clean_s = clean_s[..idx].to_string();
                    continue;
                }
            }
        }
        break;
    }

    let mut clean_lines: Vec<String> = Vec::new();
    for line in clean_s.lines() {
        let line_clean = line.trim_end_matches('\r');
        let mut line_final = clean_telnet_pager_markers(line_clean);
        if line_final.ends_with("^C") {
            line_final = line_final.trim_end_matches("^C").trim_end().to_string();
        }
        let t = line_final.trim();
        if t == "<cr>"
            || t == "^C"
            || t.starts_with("^C")
            || t == "---- More ----"
            || t == "--More--"
            || t == "---- More"
            || t == "----"
            || t.contains("---- More")
            || (t.starts_with("---- More") && t.ends_with("----"))
            || is_telnet_prompt(t)
        {
            continue;
        }
        clean_lines.push(line_final);
    }

    // Strip echoed command from start of stdout if present
    let first_cmd = trimmed_cmd.lines().next().unwrap_or("").trim();
    if let Some(first) = clean_lines.first() {
        let ft = first.trim();
        let is_echo = if ft == trimmed_cmd || (!first_cmd.is_empty() && ft == first_cmd) {
            true
        } else if ft.ends_with(trimmed_cmd) || (!first_cmd.is_empty() && ft.ends_with(first_cmd)) {
            let cmd_to_strip = if ft.ends_with(trimmed_cmd) { trimmed_cmd } else { first_cmd };
            let prefix = ft[..ft.len() - cmd_to_strip.len()].trim();
            prefix.is_empty()
                || prefix.starts_with('<')
                || prefix.starts_with('[')
                || prefix.ends_with('#')
                || prefix.ends_with('>')
                || prefix.ends_with('$')
                || is_telnet_prompt(prefix)
        } else {
            false
        };
        if is_echo {
            clean_lines.remove(0);
        }
    }

    // Strip leading blank lines
    while let Some(first) = clean_lines.first() {
        if first.trim().is_empty() {
            clean_lines.remove(0);
        } else {
            break;
        }
    }

    // Strip trailing blank lines
    while let Some(last) = clean_lines.last() {
        if last.trim().is_empty() {
            clean_lines.pop();
        } else {
            break;
        }
    }

    clean_lines.join("\n")
}


/// Returns whether a switch command is a view-exit / session-exit command (`quit`, `exit`, `logout`, etc.).
pub fn is_switch_command_echo(line: &str, trimmed_cmd: &str) -> bool {
    let trimmed = line.trim();
    if trimmed_cmd.is_empty() || trimmed.is_empty() {
        return false;
    }
    if trimmed == trimmed_cmd
        || trimmed.ends_with(trimmed_cmd)
        || (trimmed.starts_with('<') && trimmed.ends_with(trimmed_cmd))
        || (trimmed.starts_with('[') && trimmed.ends_with(trimmed_cmd))
    {
        return true;
    }
    // Strip optional leading switch prompt (`<SW>cmd` or `[SW-vlan303]cmd`)
    let body = if trimmed.starts_with('<') {
        trimmed.find('>').map(|i| trimmed[i + 1..].trim()).unwrap_or(trimmed)
    } else if trimmed.starts_with('[') {
        trimmed.find(']').map(|i| trimmed[i + 1..].trim()).unwrap_or(trimmed)
    } else {
        trimmed
    };
    if body == trimmed_cmd {
        return true;
    }
    // H3C Comware / Huawei VRP / Cisco switches frequently strip, filter, or re-encode
    // non-ASCII characters (e.g. `description 废弃` echoed back as `description` or `description ??`).
    // Match the ASCII prefix before the first non-ASCII character when the command contains CJK/Unicode.
    if !trimmed_cmd.is_ascii() {
        let ascii_prefix = trimmed_cmd
            .split(|c: char| !c.is_ascii())
            .next()
            .unwrap_or("")
            .trim();
        if ascii_prefix.len() >= 3 && (body == ascii_prefix || body.starts_with(ascii_prefix)) {
            return true;
        }
    }
    false
}

pub fn is_switch_exit_command(cmd: &str) -> bool {
    let lower = cmd.trim().to_ascii_lowercase();
    matches!(lower.as_str(), "quit" | "qui" | "q" | "exit" | "exi" | "ex" | "logout" | "bye")
}

#[cfg(test)]
mod switch_cli_proptests {
    use super::*;
    use proptest::prelude::*;

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(96))]

        #[test]
        fn switch_cli_parsers_are_panic_free_on_arbitrary_utf8_and_backspaces(
            raw in "\\PC{0,160}",
            cmd in "[a-zA-Z0-9 _/-]{0,40}",
        ) {
            let _ = is_interactive_prompt_text(&raw);
            let _ = is_telnet_prompt(&raw);
            let cleaned_bs = apply_backspaces(&raw);
            let _ = clean_telnet_pager_markers(&cleaned_bs);
            let _ = clean_switch_final_output(&raw, &cmd);
            let _ = is_switch_command_echo(&raw, &cmd);
            let _ = is_switch_exit_command(&cmd);
        }
    }
}
