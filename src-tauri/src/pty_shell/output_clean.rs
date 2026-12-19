//! Output cleaning, protocol-marker filtering, UTF-8/ANSI-safe tail truncation,
//! welcome-banner extraction, and ConPTY viewport seed rendering for `pty_shell`.

use super::vt::{row_to_string, LogicalLine, VtGrid};

/// Matches a soft-wrapped tail fragment of an `__AITM_<nonce>_READY_...|<shell>[|<promptB64>]__` or
/// `__AITM_<nonce>_D_...|<seq>[|<promptB64>]__` frame when a terminal wraps the Base64 marker across
/// two or more physical rows (e.g. `Dg2XzY0|bash__` or `12|W3Jvb3RAa3M=__`).
pub(super) fn is_wrapped_aitm_protocol_tail(plain: &str) -> bool {
    let t = plain.trim();
    if t.len() < 4 || !t.ends_with("__") {
        return false;
    }
    let body = &t[..t.len() - 2];
    if body.is_empty()
        || !body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'|' | b'-'))
    {
        return false;
    }
    let Some((prefix, last_seg)) = body.rsplit_once('|') else {
        return false;
    };
    if prefix.is_empty() && last_seg.is_empty() {
        return false;
    }
    if matches!(last_seg, "bash" | "zsh" | "sh" | "pwsh" | "powershell")
        || (!last_seg.is_empty()
            && last_seg.len() <= 6
            && last_seg.bytes().all(|b| b.is_ascii_digit()))
    {
        return true;
    }
    // Wrapped `D` or `READY` ending with `|<seq>|<promptB64>__` or `|<shell>|<promptB64>__` or `|<seq>|__`
    if let Some((_, prev_seg)) = prefix.rsplit_once('|') {
        if matches!(prev_seg, "bash" | "zsh" | "sh" | "pwsh" | "powershell")
            || (!prev_seg.is_empty()
                && prev_seg.len() <= 6
                && prev_seg.bytes().all(|b| b.is_ascii_digit()))
        {
            return true;
        }
    }
    false
}

/// Returns true when `plain` begins an `__AITM_<hex>_(READY|C|D)_` protocol marker that was hard-wrapped
/// before its closing `__` delimiter.
fn is_unclosed_aitm_marker_head(plain: &str) -> bool {
    let Some(pos) = plain.find("__AITM_") else {
        return false;
    };
    let rest = &plain[pos + 7..];
    let Some(sep) = rest.find('_') else {
        return false;
    };
    if !(4..=16).contains(&sep) || !rest[..sep].bytes().all(|b| b.is_ascii_hexdigit()) {
        return false;
    }
    let after = &rest[sep + 1..];
    (after.starts_with("READY_") || after.starts_with("C_") || after.starts_with("D_"))
        && !after.contains("__")
}

fn looks_like_aitm_continuation_fragment(plain: &str) -> bool {
    let t = plain.trim();
    if t.is_empty() {
        return false;
    }
    let core = t.strip_suffix("__").unwrap_or(t);
    !core.is_empty()
        && core
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'|' | b'-'))
}

/// Detects Atermio protocol markers (`__AITM_<hex>_(READY|C|D)_...`) from both active and
/// previously exited nested shells, as well as internal multiline/bootstrap loader echoes.
pub(super) fn is_aitm_protocol_or_bootstrap_line(plain: &str) -> bool {
    if is_wrapped_aitm_protocol_tail(plain) {
        return true;
    }
    if let Some(pos) = plain.find("__AITM_") {
        let rest = &plain[pos + 7..];
        if let Some(sep) = rest.find('_') {
            if (4..=16).contains(&sep)
                && rest[..sep].bytes().all(|b| b.is_ascii_hexdigit())
            {
                let after = &rest[sep + 1..];
                if after.starts_with("READY_")
                    || after.starts_with("C_")
                    || after.starts_with("D_")
                    || after.starts_with("RAWON__")
                {
                    return true;
                }
            }
        }
    }
    plain.contains("__ait_mf=\"/tmp/.ait_ml_")
        || plain.contains("$__ait_mf")
        || plain.contains("__ait_mrc=")
        || plain.contains("/tmp/.ait_r_")
        || plain.contains("/tmp/.ait_z_")
        || plain.contains("(base64 -d||base64 -D)")
        || (plain.contains("stty cols ")
            && (plain.contains("base64 -d") || plain.contains("unset _ab") || plain.contains("unset _ahb")))
        || (plain.contains("history -s ") && plain.contains("base64 -d"))
        || (plain.contains("history -s '") && plain.contains("2>/dev/null;"))
        || (plain.contains("print -s '") && plain.contains("2>/dev/null;"))
        || (plain.contains(" -e LANG=C.UTF-8 ")
            && (plain.contains("docker exec ")
                || plain.contains("podman exec ")
                || plain.contains("nerdctl exec ")))
        || plain.contains("| (base64 -d 2>/dev/null || base64 -D 2>/dev/null))")
        || plain.contains("__AITM_%s_RAWON__")
        || plain.contains(" _ab='")
        || plain.contains(" _ab=\"$_ab\"'")
        || plain.trim_start().starts_with("_ab='")
        || plain.trim_start().starts_with("_ab=\"$_ab\"'")
        || plain.contains("stty -echo 2>/dev/null")
        || plain.contains(" _ahb='")
        || plain.contains("unset _ahb;")
        || plain.contains(" _ahb=\"$_ahb\"'")
        || plain.contains("_ahb=\"$_ahb\"'")
        || plain.contains("ahb=\"$_ahb\"'")
        || plain.trim_start().starts_with("_ahb='")
        || plain.trim_start().starts_with("_ahb=\"$_ahb\"'")
        || plain.contains("__ait_raw_on")
        || plain.contains("__ait_raw_off")
        || plain.contains("_ar=1;PROMPT=")
        || plain.contains("_ar=0;PROMPT=")
        || plain.contains("PROMPT_COMMAND=__ait_emit_d")
        || (plain.contains("PS1=") && plain.contains("__ait_emit_d"))
        || (plain.contains("PS1=") && plain.contains("_RAWON__"))
}

/// Extracts cleaned output lines from a logical lines slice, stripping protocol marker lines
/// across all active/nested shell nonces and optionally trimming trailing blank lines.
pub(super) fn build_clean_output(
    lines: &[LogicalLine],
    nonces: &[String],
    trim_trailing_blanks: bool,
) -> (String, String) {
    let marker_prefixes: Vec<String> = nonces.iter().map(|n| format!("__AITM_{}_", n)).collect();
    let mut colored_lines: Vec<String> = Vec::with_capacity(lines.len());
    let mut last_non_empty_plain = String::new();
    let mut pending_ps_indent_shift: usize = 0;
    let mut wrapped_marker_cont_remaining: usize = 0;

    for l in lines {
        if wrapped_marker_cont_remaining > 0 {
            if looks_like_aitm_continuation_fragment(&l.plain) {
                let closed = l.plain.trim_end().ends_with("__");
                wrapped_marker_cont_remaining = if closed {
                    0
                } else {
                    wrapped_marker_cont_remaining.saturating_sub(1)
                };
                continue;
            }
            wrapped_marker_cont_remaining = 0;
        }
        if marker_prefixes.iter().any(|p| l.plain.contains(p))
            || is_aitm_protocol_or_bootstrap_line(&l.plain)
        {
            if is_unclosed_aitm_marker_head(&l.plain) {
                wrapped_marker_cont_remaining = 4;
            }
            continue;
        }
        // Skip echoed internal wrapper command line, EXCEPT PowerShell error context lines (`+ __ait_c; <cmd>`)
        // where we strip ONLY the internal `__ait_c; ` prefix and align the following `+ ~~~` pointer line.
        let trimmed_plain = l.plain.trim_start();
        if trimmed_plain.starts_with("__ait_c;") {
            continue;
        }
        if l.plain.contains("__ait_c; ") && trimmed_plain.starts_with("+ ") {
            let cleaned_colored = l.colored.replacen("__ait_c; ", "", 1);
            let cleaned_plain = l.plain.replacen("__ait_c; ", "", 1);
            pending_ps_indent_shift = "__ait_c; ".len();
            if !cleaned_plain.trim().is_empty() {
                last_non_empty_plain = cleaned_plain;
            }
            colored_lines.push(cleaned_colored);
            continue;
        }
        if pending_ps_indent_shift > 0 {
            let shift = pending_ps_indent_shift;
            pending_ps_indent_shift = 0;
            if trimmed_plain.starts_with("+ ") && l.plain.contains('~') {
                // Remove `shift` leading spaces right after `+ ` so `~~~` stays aligned with user command
                let spaces = " ".repeat(shift);
                if l.colored.contains(&format!("+ {}", spaces)) {
                    let shifted_colored = l.colored.replacen(&format!("+ {}", spaces), "+ ", 1);
                    let shifted_plain = l.plain.replacen(&format!("+ {}", spaces), "+ ", 1);
                    if !shifted_plain.trim().is_empty() {
                        last_non_empty_plain = shifted_plain;
                    }
                    colored_lines.push(shifted_colored);
                    continue;
                }
            }
        }
        if !l.plain.trim().is_empty() {
            last_non_empty_plain = l.plain.clone();
        }
        colored_lines.push(l.colored.clone());
    }

    if trim_trailing_blanks {
        while colored_lines
            .last()
            .map(|s| strip_ansi_simple(s).trim().is_empty())
            .unwrap_or(false)
        {
            colored_lines.pop();
        }
    }

    let joined = colored_lines.join("\n");
    (joined, last_non_empty_plain)
}

pub(super) fn strip_ansi_simple(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '\x1b' && i + 1 < chars.len() {
            if chars[i + 1] == '[' {
                i += 2;
                while i < chars.len() {
                    let c = chars[i] as u32;
                    i += 1;
                    if (0x40..=0x7E).contains(&c) {
                        break;
                    }
                }
                continue;
            } else if chars[i + 1] == ']' {
                i += 2;
                while i < chars.len() {
                    if chars[i] == '\x07' {
                        i += 1;
                        break;
                    }
                    if chars[i] == '\x1b' && i + 1 < chars.len() && chars[i + 1] == '\\' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

pub(super) fn truncate_tail_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut start = s.len() - max_bytes;
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    // Snap forward to next newline for clean rendering
    if let Some(nl) = s[start..].find('\n') {
        start += nl + 1;
    }
    s[start..].to_string()
}

/// Truncates a raw ANSI terminal stream (`alt_screen_buf` / `cmd_raw_since_start`) without cutting
/// mid-escape-sequence or mid-CR-progress-bar when there are no `\n` newlines in the buffer.
pub(super) fn truncate_tail_ansi_safe(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut start = s.len() - max_bytes;
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    let tail = &s[start..];
    // Snap forward to the earliest clean frame boundary (`\n`, `\r`, or `\x1b`)
    if let Some(pos) = tail.find(|c| matches!(c, '\n' | '\r' | '\x1b')) {
        if tail.as_bytes()[pos] == b'\x1b' {
            start += pos;
        } else {
            start += pos + 1;
        }
    }
    s[start..].to_string()
}

pub(super) fn build_welcome_banner(pre_ready_plain: &str, nonce: &str) -> String {
    let marker_prefix = format!("__AITM_{}_", nonce);
    let mut out: Vec<&str> = Vec::new();
    for line in pre_ready_plain.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        // Stop immediately once our injected bootstrap preamble/chunks start appearing:
        // everything from the first bootstrap line onward is internal setup echo (including
        // wrapped base64 continuation lines on hosts that ignore `stty -echo`), never MOTD.
        if t.contains(&marker_prefix)
            || t.contains("stty -echo")
            || t.contains("unset _ahb")
            || t.contains("_ahb='")
            || t.contains("_ahb=\"$_ahb\"'")
            || t.contains("ahb=\"$_ahb\"'")
            || t.contains("stty cols")
            || t.contains("base64 -d")
            || t.contains("__ait_tok")
            || t.contains("Remove-Module PSReadLine")
            || t.contains("chcp 65001")
            || is_aitm_protocol_or_bootstrap_line(t)
        {
            break;
        }
        // Skip bare trailing shell prompts (e.g. `[root@host ~]#` or `user@host:~$`)
        if (t.ends_with('#') || t.ends_with('$') || t.ends_with('%')) && t.contains('@') && t.len() < 80 {
            continue;
        }
        out.push(line.trim_end());
    }
    // Keep up to 16 lines of genuine MOTD / last login banner
    if out.len() > 16 {
        out = out[out.len() - 16..].to_vec();
    }
    out.join("\n")
}

/// Renders the live `VtGrid` viewport 1-to-1 after a Windows ConPTY column-width resize repaint
/// (`ResizePseudoConsole`), clearing stale right-half cells (`CSI 2J CSI H`), filtering out any
/// `__AITM_` / wrapped-tail protocol rows (`Dg2XzY0|bash__`) without leaving artificial blank
/// holes over visible history, and parking the cursor at the exact `(cursor_row + 1, cursor_col + 1)` cell.
#[allow(dead_code)]
pub(super) fn build_resized_viewport_seed(
    vt: &VtGrid,
    nonces: &[String],
    saw_app_cursor_keys: bool,
    saw_bracketed_paste: bool,
) -> String {
    use std::fmt::Write as _;

    let mut seed = String::new();
    if saw_app_cursor_keys {
        seed.push_str("\x1b[?1h");
    }
    if saw_bracketed_paste {
        seed.push_str("\x1b[?2004h");
    }
    seed.push_str("\x1b[2J\x1b[H");

    for (r, row) in vt.screen.iter().enumerate() {
        let plain = row_to_string(row, false, true);
        if plain.is_empty() {
            continue;
        }
        if nonces.iter().any(|n| plain.contains(n.as_str()))
            || is_aitm_protocol_or_bootstrap_line(&plain)
        {
            continue;
        }
        let colored = row_to_string(row, true, true);
        if !colored.is_empty() {
            let _ = write!(seed, "\x1b[{};1H{}", r + 1, colored);
        }
    }

    let cur_r = vt.cursor_row.min(vt.rows.saturating_sub(1)) + 1;
    let cur_c = vt.cursor_col.min(vt.cols.saturating_sub(1)) + 1;
    let _ = write!(seed, "\x1b[0m\x1b[{};{}H", cur_r, cur_c);
    seed
}

/// Recognizes concise multiplexer detach / exit status lines printed right before a shell returns
/// to prompt after exiting `tmux` or GNU `screen` (including `ti@:te@` / `smcup@` primary-buffer mode).
pub(super) fn is_multiplexer_detach_or_exit_line(plain: &str) -> bool {
    let t = plain.trim();
    if t.is_empty() || t.len() > 160 || t.contains('│') || t.contains('─') {
        return false;
    }
    let lower = t.to_ascii_lowercase();
    lower.starts_with("[detached")
        || lower.starts_with("[remote detached")
        || lower == "[exited]"
        || lower == "[screen is terminating]"
        || lower == "[lost server]"
        || lower == "[server exited]"
        || lower.starts_with("no sockets found")
        || lower.starts_with("there is no screen to be")
        || lower.starts_with("no server running")
        || lower.starts_with("can't find session:")
}

/// Extracts only trailing multiplexer detach/exit notices immediately preceding `d_start_abs_row`
/// when a promoted primary-buffer fullscreen TUI (`screen ti@:te@`, `tmux smcup@`, `top`, `watch`)
/// finishes, keeping zero TUI frame rows or blank viewport padding.
pub(super) fn extract_post_fullscreen_status_tail(
    vt: &VtGrid,
    d_start_abs_row: usize,
    nonces: &[String],
) -> Vec<LogicalLine> {
    let marker_prefixes: Vec<String> = nonces.iter().map(|n| format!("__AITM_{}_", n)).collect();
    let window_start = d_start_abs_row.saturating_sub(8);
    let mut tail_matches: Vec<LogicalLine> = Vec::new();
    for row in vt
        .extract_logical_lines_since(window_start)
        .into_iter()
        .filter(|r| r.end_abs_row < d_start_abs_row)
        .rev()
    {
        if marker_prefixes.iter().any(|p| row.plain.contains(p))
            || is_aitm_protocol_or_bootstrap_line(&row.plain)
        {
            continue;
        }
        if row.plain.trim().is_empty() {
            if !tail_matches.is_empty() {
                break;
            }
            continue;
        }
        if is_multiplexer_detach_or_exit_line(&row.plain) && tail_matches.len() < 2 {
            tail_matches.push(row);
        } else {
            break;
        }
    }
    tail_matches.reverse();
    tail_matches
}

/// Collapses runs of more than `max_consecutive` blank lines to keep idle screen snapshots compact
/// after primary-buffer full-screen programs (such as `screen` with `ti@:te@`) exit.
pub(super) fn collapse_excessive_blank_lines(text: &str, max_consecutive: usize) -> String {
    let mut out: Vec<&str> = Vec::new();
    let mut blanks = 0usize;
    for line in text.lines() {
        if line.trim().is_empty() {
            blanks += 1;
            if blanks <= max_consecutive {
                out.push("");
            }
        } else {
            blanks = 0;
            out.push(line);
        }
    }
    out.join("\n")
}

#[cfg(test)]
mod output_clean_proptests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn multiplexer_detach_tail_preserves_notice_and_drops_tui_grid() {
        assert!(is_multiplexer_detach_or_exit_line("[detached from 55.ait_noalt]"));
        assert!(is_multiplexer_detach_or_exit_line("[detached (from session ait_tnoalt)]"));
        assert!(is_multiplexer_detach_or_exit_line("[screen is terminating]"));
        assert!(is_multiplexer_detach_or_exit_line("[exited]"));
        assert!(!is_multiplexer_detach_or_exit_line("top - 09:05:35 up 5 days"));
        assert!(!is_multiplexer_detach_or_exit_line("foo │ bar"));

        let mut vt = VtGrid::new(80, 10);
        vt.feed("pane1 │ pane2\r\n\r\n\r\n\r\n[detached from 55.ait_noalt]\r\n__AITM_abcd_D_0|1__\r\n");
        let lines = vt.extract_logical_lines_since(0);
        let d_row = lines
            .iter()
            .find(|l| l.plain.contains("__AITM_abcd_D_0|1__"))
            .map(|l| l.start_abs_row)
            .unwrap_or(0);
        let tail = extract_post_fullscreen_status_tail(&vt, d_row, &["abcd".to_string()]);
        assert_eq!(tail.len(), 1);
        assert_eq!(tail[0].plain.trim(), "[detached from 55.ait_noalt]");

        let collapsed = collapse_excessive_blank_lines("a\n\n\n\n\n\nb", 2);
        assert_eq!(collapsed, "a\n\n\nb");
    }

    proptest! {
        #[test]
        fn strip_ansi_simple_never_panics_and_never_grows(input in ".*") {
            let cleaned = strip_ansi_simple(&input);
            prop_assert!(cleaned.len() <= input.len());
            // Stripping an already-stripped string with no ESC chars is idempotent
            if !cleaned.contains('\x1b') {
                prop_assert_eq!(strip_ansi_simple(&cleaned), cleaned);
            }
        }

        #[test]
        fn truncate_tail_helpers_preserve_utf8_and_bound_bytes(
            input in "[\\x00-\\x7f\\u4e00-\\u9fff\\r\\n\\x1b]{0,256}",
            max_bytes in 0usize..256usize,
        ) {
            let t1 = truncate_tail_utf8(&input, max_bytes);
            prop_assert!(t1.len() <= max_bytes);
            prop_assert!(input.ends_with(&t1));

            let t2 = truncate_tail_ansi_safe(&input, max_bytes);
            prop_assert!(t2.len() <= max_bytes);
            prop_assert!(input.ends_with(&t2));
        }

        #[test]
        fn protocol_line_and_welcome_banner_never_panic_on_arbitrary_utf8(
            text in ".*",
            nonce in "[0-9a-f]{4,12}",
        ) {
            let _ = is_wrapped_aitm_protocol_tail(&text);
            let _ = is_aitm_protocol_or_bootstrap_line(&text);
            let banner = build_welcome_banner(&text, &nonce);
            let marker = format!("__AITM_{}_", nonce);
            prop_assert!(banner.lines().count() <= 16);
            prop_assert!(!banner.contains(&marker));
        }
    }
}
