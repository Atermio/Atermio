//! Network switch/router interactive CLI completion and `?` help probing
//! across persistent Telnet and SSH switch channels.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::time::{Duration, Instant};

use super::{
    apply_backspaces, clean_telnet_pager_markers, close_telnet_session,
    drain_and_reset_switch_prompt, is_telnet_prompt, process_telnet_iac, PERSISTENT_SSH_SHELLS,
    PERSISTENT_TELNET_SESSIONS, SSH_SWITCH_INPUT_SENDERS, TELNET_INPUT_SENDERS,
};

/// Probes remote network appliance (switch/router) via Telnet or SSH Switch for native completions (<10ms latency)
pub fn probe_telnet_completion(session_id: &str, current_input: &str) -> Option<Vec<String>> {
    let clean_input = current_input.trim_end_matches(['?', '？']);
    let probe_payload = format!("{}?", clean_input);

    let raw_text = {
        let telnet_arc = {
            let mut guard = PERSISTENT_TELNET_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
            let map = guard.get_or_insert_with(HashMap::new);
            map.get(session_id).cloned()
        };

        if let Some(sess_arc) = telnet_arc {
            let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            if !sess.is_logged_in {
                return None;
            }

            // 1. Drain any residual bytes in TCP socket buffer before querying
            let _ = sess.stream.set_nonblocking(true);
            let mut drain_buf = [0u8; 4096];
            while let Ok(n) = sess.stream.read(&mut drain_buf) {
                if n == 0 {
                    break;
                }
            }
            let _ = sess.stream.set_nonblocking(false);

            // 2. Send input followed by '?' WITHOUT \r\n to query switch CLI
            let _ = sess
                .stream
                .write_all(probe_payload.as_bytes())
                .and_then(|_| sess.stream.flush());

            // 3. Fast read loop with candidate and prompt detection
            let _ = sess.stream.set_read_timeout(Some(Duration::from_millis(50)));
            let mut resp_bytes = Vec::new();
            let mut buf = [0u8; 4096];
            let start = Instant::now();
            let mut last_activity = Instant::now();
            let mut received_candidates = false;

            while start.elapsed() < Duration::from_millis(1500) {
                match sess.stream.read(&mut buf) {
                    Ok(n) if n > 0 => {
                        last_activity = Instant::now();
                        let clean = process_telnet_iac(&mut sess.stream, &buf[..n]);
                        resp_bytes.extend_from_slice(&clean);
                        let text = apply_backspaces(&String::from_utf8_lossy(&resp_bytes));
                        if text.contains("---- More") || text.contains("--More--") {
                            break;
                        }
                        if text.contains("(No commands or parameters available)")
                            || text.contains("% Unrecognized command")
                            || text.contains("% Incomplete command")
                        {
                            break;
                        }
                        for line in text.lines() {
                            let t = line.trim();
                            if (line.starts_with("  ") || line.starts_with('\t'))
                                && !t.starts_with('<')
                                && !t.starts_with('[')
                            {
                                received_candidates = true;
                                break;
                            }
                        }
                        let last_line = text.lines().last().unwrap_or("").trim();
                        let is_genuine_prompt = last_line != "<cr>" && is_telnet_prompt(last_line);
                        if is_genuine_prompt && received_candidates {
                            break;
                        }
                    }
                    Ok(_) => break,
                    Err(ref e)
                        if e.kind() == std::io::ErrorKind::TimedOut
                            || e.kind() == std::io::ErrorKind::WouldBlock =>
                    {
                        if received_candidates && last_activity.elapsed() >= Duration::from_millis(60) {
                            break;
                        }
                        if !received_candidates && last_activity.elapsed() >= Duration::from_millis(350) {
                            break;
                        }
                        if start.elapsed() >= Duration::from_millis(1200) {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }

            // 4. Abort query line on switch using Backspace/Ctrl+U and drain until clean prompt returns
            drain_and_reset_switch_prompt(&mut sess.stream);
            String::from_utf8_lossy(&resp_bytes).to_string()
        } else {
            let ssh_guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            let ssh_arc = ssh_guard.as_ref()?.get(session_id).cloned()?;
            let mut shell = ssh_arc.lock().unwrap_or_else(|e| e.into_inner());
            if !shell.alive || !shell.is_switch {
                return None;
            }

            while shell.line_rx.try_recv().is_ok() {}

            let _ = shell
                .stdin
                .write_all(probe_payload.as_bytes())
                .and_then(|_| shell.stdin.flush());

            let mut resp_lines = Vec::new();
            let start = Instant::now();
            let mut last_activity = Instant::now();
            let mut received_candidates = false;

            while start.elapsed() < Duration::from_millis(1500) {
                match shell.line_rx.recv_timeout(Duration::from_millis(40)) {
                    Ok(line) => {
                        last_activity = Instant::now();
                        let clean = apply_backspaces(&line);
                        let t = clean.trim().to_string();
                        if t.contains("---- More") || t.contains("--More--") {
                            break;
                        }
                        if t.contains("(No commands or parameters available)")
                            || t.contains("% Unrecognized command")
                            || t.contains("% Incomplete command")
                        {
                            break;
                        }
                        if (clean.starts_with("  ") || clean.starts_with('\t'))
                            && !t.starts_with('<')
                            && !t.starts_with('[')
                        {
                            received_candidates = true;
                        }
                        let is_genuine_prompt = t != "<cr>" && is_telnet_prompt(&t);
                        resp_lines.push(clean);
                        if is_genuine_prompt && received_candidates && t != "<cr>" {
                            shell.last_prompt = t;
                            break;
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        if received_candidates && last_activity.elapsed() >= Duration::from_millis(60) {
                            break;
                        }
                        if !received_candidates && last_activity.elapsed() >= Duration::from_millis(350) {
                            break;
                        }
                        if start.elapsed() >= Duration::from_millis(1200) {
                            break;
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }

            let raw_joined = resp_lines.join("\n");
            if raw_joined.contains("---- More") || raw_joined.contains("--More--") {
                let _ = shell.stdin.write_all(b"q").and_then(|_| shell.stdin.flush());
                std::thread::sleep(Duration::from_millis(30));
            }
            let backspaces = vec![0x08u8; 80];
            let _ = shell
                .stdin
                .write_all(&backspaces)
                .and_then(|_| shell.stdin.flush());
            let drain_start = Instant::now();
            while drain_start.elapsed() < Duration::from_millis(250) {
                if shell.line_rx.recv_timeout(Duration::from_millis(30)).is_err() {
                    break;
                }
            }
            while shell.line_rx.try_recv().is_ok() {}

            raw_joined
        }
    };

    // 5. Parse candidate words from switch response
    let cleaned = apply_backspaces(&raw_text)
        .replace("\r\r\n", "\n")
        .replace("\r\n", "\n");
    let mut candidates = Vec::new();

    // Partial token currently being typed
    let last_token = if clean_input.ends_with(' ') {
        ""
    } else {
        clean_input.split_whitespace().last().unwrap_or("")
    };
    let token_lower = last_token.to_lowercase();

    for line in cleaned.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || is_telnet_prompt(trimmed)
            || trimmed.starts_with('%')
            || trimmed.contains("---- More")
            || trimmed.contains("--More--")
            || trimmed.starts_with('^')
        {
            continue;
        }
        if trimmed == probe_payload || trimmed == clean_input {
            continue;
        }
        // Only inspect indented CLI help entries or entries with column spacing
        if !line.starts_with(' ') && !line.starts_with('\t') && !trimmed.contains("  ") {
            continue;
        }
        if let Some(first_word) = trimmed.split_whitespace().next() {
            if first_word == "<cr>" {
                continue;
            }
            let cand_clean =
                first_word.trim_matches(|c: char| !c.is_alphanumeric() && c != '-' && c != '_' && c != '/');
            if !cand_clean.is_empty()
                && (token_lower.is_empty() || cand_clean.to_lowercase().starts_with(&token_lower))
                && !candidates.contains(&cand_clean.to_string())
            {
                candidates.push(cand_clean.to_string());
            }
        }
    }

    if !candidates.is_empty() {
        Some(candidates)
    } else {
        None
    }
}

pub(crate) fn is_switch_pager_line(trimmed: &str) -> bool {
    trimmed.contains("---- More") || trimmed.contains("--More--")
}

/// Filters a single decoded switch `?` help output line, stripping pager prompts, device CLI
/// prompts, and echoed command fragments while preserving help entries, `<cr>`, and `%`/`^` hints.
pub(crate) fn clean_switch_help_line(
    raw: &str,
    cmd_to_send: &str,
    base_input: &str,
) -> Option<String> {
    let normalized = clean_telnet_pager_markers(
        &apply_backspaces(raw)
            .replace("\r\r\n", "\n")
            .replace("\r\n", "\n")
            .replace("\r\0", ""),
    );
    let trimmed = normalized.trim();
    if trimmed.is_empty() || is_switch_pager_line(trimmed) {
        return None;
    }

    // Never allow device prompts to leak into help output, while preserving CLI token `<cr>`.
    let is_prompt_line = trimmed != "<cr>"
        && ((trimmed.starts_with('<') && trimmed.contains('>'))
            || (trimmed.starts_with('[') && trimmed.contains(']'))
            || is_telnet_prompt(trimmed));
    if is_prompt_line {
        return None;
    }

    let trimmed_lower = trimmed.to_lowercase();
    let cmd_lower = cmd_to_send.trim().to_lowercase();
    let base_lower = base_input.trim().to_lowercase();
    let is_echo = trimmed_lower.ends_with('?')
        || trimmed_lower.ends_with('？')
        || trimmed_lower == cmd_lower
        || (!base_lower.is_empty() && trimmed_lower == base_lower)
        || (!base_lower.is_empty()
            && (trimmed_lower == format!("{}?", base_lower)
                || trimmed_lower == format!("{}? ", base_lower)
                || trimmed_lower == format!("{} ?", base_lower)))
        || (cmd_lower.ends_with(&trimmed_lower) && trimmed_lower.len() >= 2)
        || (!base_lower.is_empty()
            && trimmed_lower.ends_with('?')
            && base_lower.ends_with(trimmed_lower.trim_end_matches('?')))
        || (!base_lower.is_empty()
            && trimmed_lower.starts_with(&base_lower)
            && (trimmed_lower.contains('?') || trimmed_lower.contains('？')));
    if is_echo {
        return None;
    }

    Some(normalized.trim_end().to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SwitchHelpPagerAction {
    AutoAdvance,
    PauseForUser,
    QuitLimit,
}

/// Pure pager policy for switch `?` help probing:
/// - Interactive human probes default to `auto_page = false` and pause at `--More--` for user Space/Enter/A/Q.
/// - AI/MCP operations (or explicit user `AUTO_PAGE_ALL`) set `auto_page = true` and advance up to `max_pages`.
pub(crate) fn decide_switch_help_pager_action(
    auto_page: bool,
    pages_advanced: u32,
    max_pages: u32,
) -> SwitchHelpPagerAction {
    if !auto_page {
        SwitchHelpPagerAction::PauseForUser
    } else if pages_advanced < max_pages {
        SwitchHelpPagerAction::AutoAdvance
    } else {
        SwitchHelpPagerAction::QuitLimit
    }
}

/// Silent background probe wrapper (used by Tab completion where no interactive pager UI is open).
pub fn probe_switch_help(session_id: &str, current_input: &str) -> Result<String, String> {
    probe_switch_help_streaming(session_id, current_input, true, |_| {}, || false)
}

/// Probes remote network switch/router for CLI command help (`?`) with live chunk streaming
/// and interactive `--More--` pagination.
///
/// - When `auto_page_default` is `false` (default for human users), pauses at `---- More ----` /
///   `--More--`, emits the pager marker via `on_chunk`, and waits for interactive Space / Enter /
///   `AUTO_PAGE_ALL` / `STOP_AUTO_PAGE` / `Q` / cancellation input.
/// - When `auto_page_default` is `true` (AI / MCP / silent Tab completion), advances pages
///   automatically up to 25 pages.
pub fn probe_switch_help_streaming<F, C>(
    session_id: &str,
    current_input: &str,
    auto_page_default: bool,
    mut on_chunk: F,
    is_cancelled: C,
) -> Result<String, String>
where
    F: FnMut(&str),
    C: Fn() -> bool,
{
    // Transmit exactly the user's input with '?' directly to the switch without arbitrary rewriting
    let raw_trimmed = current_input.trim_end_matches('？');
    let cmd_to_send = if raw_trimmed.ends_with('?') {
        raw_trimmed.to_string()
    } else {
        format!("{}?", raw_trimmed)
    };
    let base_input = cmd_to_send.trim_end_matches('?');

    let telnet_arc = {
        let mut guard = PERSISTENT_TELNET_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        map.get(session_id).cloned()
    };

    if let Some(sess_arc) = telnet_arc {
        let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
        if !sess.is_logged_in {
            return Err("Telnet session is not logged in".to_string());
        }

        // 1. Liveliness probe: check if switch closed connection before querying
        let _ = sess.stream.set_nonblocking(true);
        let mut check_buf = [0u8; 1];
        let is_closed = match sess.stream.peek(&mut check_buf) {
            Ok(0) => true,
            Err(ref e)
                if e.kind() == std::io::ErrorKind::ConnectionReset
                    || e.kind() == std::io::ErrorKind::ConnectionAborted
                    || e.kind() == std::io::ErrorKind::BrokenPipe
                    || e.kind() == std::io::ErrorKind::NotConnected =>
            {
                true
            }
            _ => false,
        };
        if is_closed {
            drop(sess);
            close_telnet_session(session_id);
            return Err(
                "Telnet connection closed by remote switch (session timed out or disconnected)".to_string(),
            );
        }

        let mut drain_buf = [0u8; 4096];
        while let Ok(n) = sess.stream.read(&mut drain_buf) {
            if n == 0 {
                drop(sess);
                close_telnet_session(session_id);
                return Err(
                    "Telnet connection closed by remote switch (session timed out or disconnected)".to_string(),
                );
            }
        }
        let _ = sess.stream.set_nonblocking(false);

        let (input_tx, input_rx) = std::sync::mpsc::channel::<String>();
        {
            let mut senders_guard = TELNET_INPUT_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
            let map = senders_guard.get_or_insert_with(HashMap::new);
            map.insert(session_id.to_string(), input_tx);
        }
        struct TelnetHelpInputCleanup<'a>(&'a str);
        impl<'a> Drop for TelnetHelpInputCleanup<'a> {
            fn drop(&mut self) {
                let mut senders_guard = TELNET_INPUT_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(map) = senders_guard.as_mut() {
                    map.remove(self.0);
                }
            }
        }
        let _telnet_cleanup = TelnetHelpInputCleanup(session_id);

        // 2. Prepare probe command: send `<input>?` WITHOUT \r\n to query switch CLI help
        if let Err(e) = sess
            .stream
            .write_all(cmd_to_send.as_bytes())
            .and_then(|_| sess.stream.flush())
        {
            drop(sess);
            close_telnet_session(session_id);
            return Err(format!("Telnet session write failed: {}", e));
        }

        // 3. Read switch response with optional interactive `--More--` pagination
        let _ = sess.stream.set_read_timeout(Some(Duration::from_millis(40)));
        let mut resp_bytes = Vec::new();
        let mut buf = [0u8; 4096];
        let start = Instant::now();
        let mut last_activity = Instant::now();
        let mut auto_page = auto_page_default;
        let mut in_pager = false;
        let mut pages: u32 = 0;
        let mut received_help_content = false;
        let mut emitted_line_count: usize = 0;

        loop {
            if is_cancelled() {
                if in_pager {
                    let _ = sess.stream.write_all(b"q").and_then(|_| sess.stream.flush());
                    std::thread::sleep(Duration::from_millis(25));
                }
                break;
            }

            let mut pager_stopped = false;
            while let Ok(user_input) = input_rx.try_recv() {
                last_activity = Instant::now();
                let is_stop = user_input == "\x03"
                    || user_input == "q"
                    || user_input == "Q"
                    || user_input == "c"
                    || user_input == "C"
                    || user_input == "PAGER_STOP"
                    || user_input == "PAGER_QUIT";
                if is_stop {
                    let _ = sess.stream.write_all(b"q").and_then(|_| sess.stream.flush());
                    std::thread::sleep(Duration::from_millis(25));
                    in_pager = false;
                    pager_stopped = true;
                    break;
                } else if user_input == "AUTO_PAGE_ALL" {
                    auto_page = true;
                    in_pager = false;
                    let _ = sess.stream.write_all(b" ").and_then(|_| sess.stream.flush());
                } else if user_input == "STOP_AUTO_PAGE" {
                    auto_page = false;
                } else {
                    in_pager = false;
                    let _ = sess.stream.write_all(user_input.as_bytes()).and_then(|_| sess.stream.flush());
                }
            }
            if pager_stopped {
                break;
            }

            if in_pager {
                if last_activity.elapsed() >= Duration::from_secs(300) {
                    let _ = sess.stream.write_all(b"q").and_then(|_| sess.stream.flush());
                    break;
                }
            } else if !received_help_content && start.elapsed() >= Duration::from_millis(3000) {
                break;
            } else if received_help_content && last_activity.elapsed() >= Duration::from_millis(180) {
                break;
            }

            match sess.stream.read(&mut buf) {
                Ok(0) => {
                    drop(sess);
                    close_telnet_session(session_id);
                    return Err(
                        "Telnet connection closed by remote switch (session timed out or disconnected)"
                            .to_string(),
                    );
                }
                Ok(n) if n > 0 => {
                    last_activity = Instant::now();
                    let clean = process_telnet_iac(&mut sess.stream, &buf[..n]);
                    resp_bytes.extend_from_slice(&clean);

                    let chunk_str = String::from_utf8_lossy(&clean);
                    let text = apply_backspaces(&String::from_utf8_lossy(&resp_bytes))
                        .replace("\r\r\n", "\n")
                        .replace("\r\n", "\n")
                        .replace("\r\0", "");
                    let all_lines: Vec<&str> = text.lines().collect();
                    while emitted_line_count < all_lines.len() {
                        let raw_l = all_lines[emitted_line_count];
                        emitted_line_count += 1;
                        if let Some(cl) = clean_switch_help_line(raw_l, &cmd_to_send, base_input) {
                            received_help_content = true;
                            on_chunk(&cl);
                        }
                    }

                    if is_switch_pager_line(&chunk_str) {
                        received_help_content = true;
                        match decide_switch_help_pager_action(auto_page, pages, 25) {
                            SwitchHelpPagerAction::AutoAdvance => {
                                pages += 1;
                                in_pager = false;
                                let _ = sess.stream.write_all(b" ").and_then(|_| sess.stream.flush());
                            }
                            SwitchHelpPagerAction::PauseForUser => {
                                if !in_pager {
                                    in_pager = true;
                                    on_chunk("---- More ----");
                                }
                            }
                            SwitchHelpPagerAction::QuitLimit => {
                                let _ = sess.stream.write_all(b"q").and_then(|_| sess.stream.flush());
                                std::thread::sleep(Duration::from_millis(25));
                                in_pager = false;
                                break;
                            }
                        }
                    } else {
                        in_pager = false;
                        if let Some(last_line) = all_lines.last() {
                            let trimmed_last = last_line.trim();
                            let is_prompt = trimmed_last != "<cr>" && is_telnet_prompt(trimmed_last);
                            if is_prompt && received_help_content {
                                break;
                            }
                        }
                    }
                }
                Ok(_) => break,
                Err(ref e)
                    if e.kind() == std::io::ErrorKind::TimedOut
                        || e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(_) => break,
            }
        }

        let raw_text = String::from_utf8_lossy(&resp_bytes).to_string();
        if in_pager {
            let _ = sess.stream.write_all(b"q").and_then(|_| sess.stream.flush());
            std::thread::sleep(Duration::from_millis(25));
        }

        // 4. Safely erase query line on switch using \x15 (Ctrl+U) + \x03 + \r, and drain until clean prompt returns
        drain_and_reset_switch_prompt(&mut sess.stream);

        let cleaned = apply_backspaces(&raw_text)
            .replace("\r\r\n", "\n")
            .replace("\r\n", "\n")
            .replace("\r\0", "");
        let mut lines: Vec<String> = cleaned
            .lines()
            .filter_map(|line| clean_switch_help_line(line, &cmd_to_send, base_input))
            .collect();
        while lines.first().map_or(false, |l| l.trim().is_empty()) {
            lines.remove(0);
        }
        while lines.last().map_or(false, |l| l.trim().is_empty()) {
            lines.pop();
        }
        if lines.is_empty() {
            for line in cleaned.lines() {
                let t = line.trim();
                if t.starts_with('%') || t.starts_with('^') {
                    return Ok(t.to_string());
                }
            }
            return Ok(String::new());
        }
        return Ok(lines.join("\n"));
    }

    // Persistent SSH Switch channel
    let ssh_guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
    let ssh_arc = ssh_guard
        .as_ref()
        .and_then(|map| map.get(session_id))
        .cloned()
        .ok_or_else(|| "Switch session disconnected".to_string())?;
    drop(ssh_guard);

    let mut shell = ssh_arc.lock().unwrap_or_else(|e| e.into_inner());
    if !shell.alive {
        return Err("Switch session disconnected".to_string());
    }
    shell.is_switch = true;

    // Register interactive input channel so human Space / Enter / A (Show All) / Q / Ctrl+C drives `--More--`
    let (input_tx, input_rx) = std::sync::mpsc::channel::<String>();
    {
        let mut senders_guard = SSH_SWITCH_INPUT_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
        let map = senders_guard.get_or_insert_with(HashMap::new);
        map.insert(session_id.to_string(), input_tx);
    }
    struct SshHelpInputCleanup<'a>(&'a str);
    impl<'a> Drop for SshHelpInputCleanup<'a> {
        fn drop(&mut self) {
            let mut senders_guard = SSH_SWITCH_INPUT_SENDERS.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(map) = senders_guard.as_mut() {
                map.remove(self.0);
            }
        }
    }
    let _ssh_cleanup = SshHelpInputCleanup(session_id);

    // Drain any pending lines from channel
    while shell.line_rx.try_recv().is_ok() {}

    // Send `<input>?` WITHOUT \r\n to trigger switch CLI help
    if let Err(e) = shell
        .stdin
        .write_all(cmd_to_send.as_bytes())
        .and_then(|_| shell.stdin.flush())
    {
        return Err(format!("SSH switch write failed: {}", e));
    }

    let mut raw_lines: Vec<String> = Vec::new();
    let mut cleaned_lines: Vec<String> = Vec::new();
    let start = Instant::now();
    let mut last_activity = Instant::now();
    let mut auto_page = auto_page_default;
    let mut in_pager = false;
    let mut pages: u32 = 0;
    let mut received_help_content = false;

    loop {
        if is_cancelled() {
            if in_pager {
                let _ = shell.stdin.write_all(b"q").and_then(|_| shell.stdin.flush());
                let drain_stop = Instant::now();
                while drain_stop.elapsed() < Duration::from_millis(250) {
                    match shell.line_rx.recv_timeout(Duration::from_millis(25)) {
                        Ok(line) => {
                            let tr = apply_backspaces(&line).trim().to_string();
                            if is_telnet_prompt(&tr) {
                                shell.last_prompt = tr;
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                in_pager = false;
            }
            break;
        }

        let mut pager_stopped = false;
        while let Ok(user_input) = input_rx.try_recv() {
            last_activity = Instant::now();
            let is_stop = user_input == "\x03"
                || user_input == "q"
                || user_input == "Q"
                || user_input == "c"
                || user_input == "C"
                || user_input == "PAGER_STOP"
                || user_input == "PAGER_QUIT";
            if is_stop {
                // Exit switch pager cleanly with single 'q' (never append \r\n)
                let _ = shell.stdin.write_all(b"q").and_then(|_| shell.stdin.flush());
                let drain_stop = Instant::now();
                while drain_stop.elapsed() < Duration::from_millis(250) {
                    match shell.line_rx.recv_timeout(Duration::from_millis(25)) {
                        Ok(line) => {
                            let tr = apply_backspaces(&line).trim().to_string();
                            if is_telnet_prompt(&tr) {
                                shell.last_prompt = tr;
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                in_pager = false;
                pager_stopped = true;
                break;
            } else if user_input == "AUTO_PAGE_ALL" {
                auto_page = true;
                in_pager = false;
                let _ = shell.stdin.write_all(b" ").and_then(|_| shell.stdin.flush());
            } else if user_input == "STOP_AUTO_PAGE" {
                auto_page = false;
            } else {
                in_pager = false;
                let _ = shell
                    .stdin
                    .write_all(user_input.as_bytes())
                    .and_then(|_| shell.stdin.flush());
            }
        }
        if pager_stopped {
            break;
        }

        if in_pager {
            if last_activity.elapsed() >= Duration::from_secs(300) {
                let _ = shell.stdin.write_all(b"q").and_then(|_| shell.stdin.flush());
                in_pager = false;
                break;
            }
        } else if received_help_content && last_activity.elapsed() >= Duration::from_millis(160) {
            break;
        } else if !received_help_content && start.elapsed() >= Duration::from_millis(2500) {
            break;
        }

        match shell.line_rx.recv_timeout(Duration::from_millis(35)) {
            Ok(line) => {
                last_activity = Instant::now();
                let clean = apply_backspaces(&line);
                let chunk_str = clean.trim().to_string();
                if is_switch_pager_line(&chunk_str) {
                    received_help_content = true;
                    match decide_switch_help_pager_action(auto_page, pages, 25) {
                        SwitchHelpPagerAction::AutoAdvance => {
                            pages += 1;
                            in_pager = false;
                            let _ = shell.stdin.write_all(b" ").and_then(|_| shell.stdin.flush());
                        }
                        SwitchHelpPagerAction::PauseForUser => {
                            if !in_pager {
                                in_pager = true;
                                on_chunk("---- More ----");
                            }
                        }
                        SwitchHelpPagerAction::QuitLimit => {
                            let _ = shell.stdin.write_all(b"q").and_then(|_| shell.stdin.flush());
                            std::thread::sleep(Duration::from_millis(30));
                            in_pager = false;
                            break;
                        }
                    }
                } else {
                    in_pager = false;
                    raw_lines.push(clean.clone());
                    let is_prompt = chunk_str != "<cr>" && is_telnet_prompt(&chunk_str);
                    if is_prompt && received_help_content {
                        shell.last_prompt = chunk_str;
                        break;
                    }
                    if let Some(cl) = clean_switch_help_line(&clean, &cmd_to_send, base_input) {
                        received_help_content = true;
                        on_chunk(&cl);
                        cleaned_lines.push(cl);
                    } else if clean.starts_with(' ')
                        || clean.starts_with('\t')
                        || chunk_str.contains("  ")
                        || chunk_str.starts_with('%')
                        || chunk_str.starts_with('(')
                        || chunk_str.starts_with('^')
                        || chunk_str == "<cr>"
                    {
                        received_help_content = true;
                    }
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    if in_pager {
        let _ = shell.stdin.write_all(b"q").and_then(|_| shell.stdin.flush());
        std::thread::sleep(Duration::from_millis(30));
    }

    // Safely clear any residual `<base_input>` echoed back onto the switch's CLI line buffer
    if !base_input.is_empty() {
        std::thread::sleep(Duration::from_millis(25));
        let backspaces = vec![0x08u8; base_input.chars().count() + 2];
        let _ = shell
            .stdin
            .write_all(&backspaces)
            .and_then(|_| shell.stdin.flush());
    }
    std::thread::sleep(Duration::from_millis(50));
    while shell.line_rx.try_recv().is_ok() {}

    while cleaned_lines.first().map_or(false, |l| l.trim().is_empty()) {
        cleaned_lines.remove(0);
    }
    while cleaned_lines.last().map_or(false, |l| l.trim().is_empty()) {
        cleaned_lines.pop();
    }

    if cleaned_lines.is_empty() {
        for line in &raw_lines {
            let t = line.trim();
            if t.starts_with('%') || t.starts_with('^') {
                return Ok(t.to_string());
            }
        }
        Ok(String::new())
    } else {
        Ok(cleaned_lines.join("\n"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pager_policy_defaults_to_manual_pause_for_humans_and_auto_pages_only_for_ai() {
        // Human default (`auto_page = false`) MUST pause at `--More--`
        assert_eq!(
            decide_switch_help_pager_action(false, 0, 25),
            SwitchHelpPagerAction::PauseForUser
        );
        assert_eq!(
            decide_switch_help_pager_action(false, 5, 25),
            SwitchHelpPagerAction::PauseForUser
        );
        // AI / explicit `AUTO_PAGE_ALL` (`auto_page = true`) advances up to page limit
        assert_eq!(
            decide_switch_help_pager_action(true, 0, 25),
            SwitchHelpPagerAction::AutoAdvance
        );
        assert_eq!(
            decide_switch_help_pager_action(true, 24, 25),
            SwitchHelpPagerAction::AutoAdvance
        );
        assert_eq!(
            decide_switch_help_pager_action(true, 25, 25),
            SwitchHelpPagerAction::QuitLimit
        );
    }

    #[test]
    fn clean_switch_help_line_filters_prompts_echoes_and_pager_markers_while_keeping_entries() {
        assert_eq!(clean_switch_help_line("---- More ----", "display ?", "display "), None);
        assert_eq!(clean_switch_help_line("--More--", "show ?", "show "), None);
        assert_eq!(clean_switch_help_line("<BL3F-JG10-10.0.0.27>display ?", "display ?", "display "), None);
        assert_eq!(clean_switch_help_line("display ?", "display ?", "display "), None);
        assert_eq!(
            clean_switch_help_line("---- More ----                acl  ACL information", "display ?", "display "),
            Some(" acl  ACL information".to_string())
        );
        assert_eq!(
            clean_switch_help_line("  <cr>", "display version ?", "display version "),
            Some("  <cr>".to_string())
        );
    }
}
