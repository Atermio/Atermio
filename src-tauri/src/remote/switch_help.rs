//! Network switch/router interactive CLI completion and `?` help probing
//! across persistent Telnet and SSH switch channels.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::time::{Duration, Instant};

use super::{
    apply_backspaces, close_telnet_session, drain_and_reset_switch_prompt, is_telnet_prompt,
    process_telnet_iac, PERSISTENT_SSH_SHELLS, PERSISTENT_TELNET_SESSIONS,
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

/// Probes remote network switch/router for CLI command help (triggered on '?' key or command)
pub fn probe_switch_help(session_id: &str, current_input: &str) -> Result<String, String> {
    // Transmit exactly the user's input with '?' directly to the switch without any arbitrary guessing or rewriting
    let raw_trimmed = current_input.trim_end_matches('？');
    let cmd_to_send = if raw_trimmed.ends_with('?') {
        raw_trimmed.to_string()
    } else {
        format!("{}?", raw_trimmed)
    };
    let base_input = cmd_to_send.trim_end_matches('?');

    let raw_text = {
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

            // 3. Read switch response (50ms chunk read timeout, max 3000ms with pagination support)
            let _ = sess.stream.set_read_timeout(Some(Duration::from_millis(50)));
            let mut resp_bytes = Vec::new();
            let mut buf = [0u8; 4096];
            let start = Instant::now();
            let mut last_activity = Instant::now();
            let mut pages = 0;
            let mut received_help_content = false;

            while start.elapsed() < Duration::from_millis(3000) && pages < 25 {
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
                        if chunk_str.contains("---- More") || chunk_str.contains("--More--") {
                            pages += 1;
                            received_help_content = true;
                            let _ = sess.stream.write_all(b" ");
                            let _ = sess.stream.flush();
                        } else {
                            let text = apply_backspaces(&String::from_utf8_lossy(&resp_bytes));
                            for line in text.lines() {
                                let t = line.trim();
                                if line.starts_with(' ')
                                    || line.starts_with('\t')
                                    || t.contains("  ")
                                    || t.starts_with('%')
                                    || t.starts_with('(')
                                    || t.starts_with('^')
                                    || t == "<cr>"
                                {
                                    received_help_content = true;
                                    break;
                                }
                            }

                            if let Some(last_line) = text.lines().last() {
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
                            || e.kind() == std::io::ErrorKind::WouldBlock =>
                    {
                        if received_help_content && last_activity.elapsed() >= Duration::from_millis(150) {
                            break;
                        }
                        if start.elapsed() >= Duration::from_millis(2500) {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }

            // Exit pager if still active
            let raw_text = String::from_utf8_lossy(&resp_bytes).to_string();
            if raw_text.contains("---- More") || raw_text.contains("--More--") {
                let _ = sess.stream.write_all(b"q");
                let _ = sess.stream.flush();
                std::thread::sleep(Duration::from_millis(25));
            }

            // 4. Safely erase query line on switch using \x15 (Ctrl+U) + \x03 + \r, and drain until clean prompt returns
            drain_and_reset_switch_prompt(&mut sess.stream);
            raw_text
        } else {
            let ssh_guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
            let ssh_arc = ssh_guard
                .as_ref()
                .and_then(|map| map.get(session_id))
                .cloned()
                .ok_or_else(|| "Switch session disconnected".to_string())?;

            let mut shell = ssh_arc.lock().unwrap_or_else(|e| e.into_inner());
            if !shell.alive {
                return Err("Switch session disconnected".to_string());
            }
            shell.is_switch = true;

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

            let mut resp_lines = Vec::new();
            let start = Instant::now();
            let mut last_activity = Instant::now();
            let mut pages = 0;
            let mut received_help_content = false;

            while start.elapsed() < Duration::from_millis(3000) && pages < 25 {
                match shell.line_rx.recv_timeout(Duration::from_millis(50)) {
                    Ok(line) => {
                        last_activity = Instant::now();
                        let clean = apply_backspaces(&line);
                        let chunk_str = clean.trim().to_string();
                        if chunk_str.contains("---- More") || chunk_str.contains("--More--") {
                            pages += 1;
                            received_help_content = true;
                            let _ = shell.stdin.write_all(b" ").and_then(|_| shell.stdin.flush());
                        } else {
                            if clean.starts_with(' ')
                                || clean.starts_with('\t')
                                || chunk_str.contains("  ")
                                || chunk_str.starts_with('%')
                                || chunk_str.starts_with('(')
                                || chunk_str.starts_with('^')
                                || chunk_str == "<cr>"
                            {
                                received_help_content = true;
                            }

                            let is_prompt = chunk_str != "<cr>" && is_telnet_prompt(&chunk_str);

                            resp_lines.push(clean);

                            if is_prompt && received_help_content && chunk_str != "<cr>" {
                                shell.last_prompt = chunk_str;
                                break;
                            }
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        if received_help_content && last_activity.elapsed() >= Duration::from_millis(150) {
                            break;
                        }
                        if start.elapsed() >= Duration::from_millis(2500) {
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

            // Safely clear the probe line on switch using exact backspaces (\x08)
            let backspaces = vec![0x08u8; cmd_to_send.chars().count() + 2];
            let _ = shell
                .stdin
                .write_all(&backspaces)
                .and_then(|_| shell.stdin.flush());
            std::thread::sleep(Duration::from_millis(50));
            while shell.line_rx.try_recv().is_ok() {}

            raw_joined
        }
    };

    let cleaned = apply_backspaces(&raw_text)
        .replace("\r\r\n", "\n")
        .replace("\r\n", "\n")
        .replace("\r\0", "");

    let mut lines = Vec::new();
    let trimmed_cmd_to_send = cmd_to_send.trim();
    let trimmed_base = base_input.trim();

    for line in cleaned.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Filter out pagination indicators
        if trimmed.contains("---- More") || trimmed.contains("--More--") {
            continue;
        }
        // Filter out device prompts with or without command echoes (e.g. <BL3F-JG10-10.0.0.27>, <BL3F-JG10-10.0.0.27>displ, [BL3F-JG10-10.0.0.27])
        // Never allow device prompts to leak into help output, while preserving special CLI token <cr>
        let is_prompt_line = trimmed != "<cr>"
            && ((trimmed.starts_with('<') && trimmed.contains('>'))
                || (trimmed.starts_with('[') && trimmed.contains(']'))
                || is_telnet_prompt(trimmed));
        if is_prompt_line {
            continue;
        }
        // Filter out echoed input command lines or fragments of the command (e.g. "dis cu ?", "dis?", "ispl?", "i?")
        let trimmed_lower = trimmed.to_lowercase();
        let cmd_lower = trimmed_cmd_to_send.to_lowercase();
        let base_lower = trimmed_base.to_lowercase();
        if trimmed_lower.ends_with('?')
            || trimmed_lower.ends_with('？')
            || trimmed_lower == cmd_lower
            || trimmed_lower == base_lower
            || trimmed_lower == format!("{}?", base_lower)
            || trimmed_lower == format!("{}? ", base_lower)
            || trimmed_lower == format!("{} ?", base_lower)
            || (cmd_lower.ends_with(&trimmed_lower) && trimmed_lower.len() >= 2)
            || (trimmed_lower.ends_with('?') && base_lower.ends_with(trimmed_lower.trim_end_matches('?')))
            || (trimmed_lower.starts_with(&base_lower)
                && (trimmed_lower.contains('?') || trimmed_lower.contains('？')))
        {
            continue;
        }

        // Include valid help entries, subcommands, <cr>, and syntax indicators (^ or %)
        lines.push(line.trim_end().to_string());
    }

    // Strip leading and trailing empty lines
    while let Some(first) = lines.first() {
        if first.trim().is_empty() {
            lines.remove(0);
        } else {
            break;
        }
    }
    while let Some(last) = lines.last() {
        if last.trim().is_empty() {
            lines.pop();
        } else {
            break;
        }
    }

    if lines.is_empty() {
        for line in cleaned.lines() {
            let t = line.trim();
            if t.starts_with('%') || t.starts_with('^') {
                return Ok(t.to_string());
            }
        }
        Ok(String::new())
    } else {
        Ok(lines.join("\n"))
    }
}
