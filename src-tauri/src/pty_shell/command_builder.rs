//! Command preparation, native-canvas heuristics, wire framing, and SSH CLI
//! argument/environment assembly for `pty_shell`.

use base64::Engine as _;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

use crate::remote::{self, RemoteSessionConfig};

use super::output_clean::{is_aitm_protocol_or_bootstrap_line, strip_ansi_simple};
use super::types::ShellKind;

/// Auto-injects `-e LANG=C.UTF-8` into interactive `docker`/`podman`/`nerdctl` `exec` commands
/// when the caller did not specify a locale (`LANG=` / `LC_ALL=` / `LC_CTYPE=`). Official database
/// images (`mysql:8.0`, `mariadb`, `postgres`, `debian`) default to 7-bit `LANG=C`, under which
/// `mysql`'s `libedit` silently strips all non-ASCII UTF-8 (Chinese/CJK) characters typed or pasted
/// on a TTY. Setting `LANG=C.UTF-8` (without `LC_ALL`) enables full UTF-8 interactive input with
/// zero `setlocale` warnings on glibc and musl containers.
pub(super) fn inject_container_utf8_locale(command: &str) -> Option<String> {
    let trimmed = command.trim();
    if trimmed.is_empty()
        || trimmed.contains("LANG=")
        || trimmed.contains("LC_ALL=")
        || trimmed.contains("LC_CTYPE=")
    {
        return None;
    }

    // Refuse commands with top-level unquoted shell chaining or pipes
    let mut in_sq = false;
    let mut in_dq = false;
    let mut escaped = false;
    for ch in trimmed.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if !in_sq && ch == '\\' {
            escaped = true;
            continue;
        }
        if !in_dq && ch == '\'' {
            in_sq = !in_sq;
            continue;
        }
        if !in_sq && ch == '"' {
            in_dq = !in_dq;
            continue;
        }
        if !in_sq && !in_dq && matches!(ch, ';' | '|' | '&' | '\n' | '\r') {
            return None;
        }
    }

    // Tokenize with byte offsets (outside quotes) to locate the exact `exec` subcommand span
    let bytes = trimmed.as_bytes();
    let mut spans: Vec<(usize, usize)> = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let start = i;
        let mut sq = false;
        let mut dq = false;
        let mut esc = false;
        while i < bytes.len() {
            let b = bytes[i];
            if esc {
                esc = false;
                i += 1;
                continue;
            }
            if !sq && b == b'\\' {
                esc = true;
                i += 1;
                continue;
            }
            if !dq && b == b'\'' {
                sq = !sq;
                i += 1;
                continue;
            }
            if !sq && b == b'"' {
                dq = !dq;
                i += 1;
                continue;
            }
            if !sq && !dq && b.is_ascii_whitespace() {
                break;
            }
            i += 1;
        }
        spans.push((start, i));
    }

    let tok = |idx: usize| -> &str { &trimmed[spans[idx].0..spans[idx].1] };
    let mut idx = 0usize;
    if idx < spans.len() && tok(idx) == "sudo" {
        idx += 1;
        while idx < spans.len() && tok(idx).starts_with('-') {
            let t = tok(idx);
            idx += 1;
            if matches!(t, "-u" | "-g" | "-C" | "-h" | "-p") && idx < spans.len() {
                idx += 1;
            }
        }
    }
    if idx + 1 >= spans.len() {
        return None;
    }

    let bin = tok(idx).rsplit('/').next().unwrap_or(tok(idx));
    let (exec_idx, is_compose) = if matches!(bin, "docker" | "podman" | "nerdctl") {
        if tok(idx + 1) == "exec" {
            (idx + 1, false)
        } else if tok(idx + 1) == "compose" && idx + 2 < spans.len() && tok(idx + 2) == "exec" {
            (idx + 2, true)
        } else {
            return None;
        }
    } else if bin == "docker-compose" && tok(idx + 1) == "exec" {
        (idx + 1, true)
    } else {
        return None;
    };

    // Inspect flags after `exec` up to the container/service positional argument
    let mut has_i = false;
    let mut has_t = false;
    let mut no_tty = false;
    let mut k = exec_idx + 1;
    while k < spans.len() {
        let t = tok(k);
        if !t.starts_with('-') {
            break;
        }
        if t == "-T" || t == "--no-TTY" || t == "--no-tty" {
            no_tty = true;
        } else if t == "-i" || t == "--interactive" {
            has_i = true;
        } else if t == "-t" || t == "--tty" {
            has_t = true;
        } else if t.starts_with('-') && !t.starts_with("--") {
            if t.contains('i') {
                has_i = true;
            }
            if t.contains('t') {
                has_t = true;
            }
        }
        if matches!(
            t,
            "-e" | "--env" | "--env-file" | "-u" | "--user" | "-w" | "--workdir" | "--index"
        ) {
            k += 2;
        } else {
            k += 1;
        }
    }

    let interactive = if is_compose { !no_tty } else { has_i && has_t };
    if !interactive || k >= spans.len() {
        return None;
    }

    let insert_pos = spans[exec_idx].1;
    let mut out = String::with_capacity(trimmed.len() + 18);
    out.push_str(&trimmed[..insert_pos]);
    out.push_str(" -e LANG=C.UTF-8");
    out.push_str(&trimmed[insert_pos..]);
    Some(out)
}

/// Returns true when early output of a deferred `NativeCanvas` CLI indicates the command is missing,
/// prompted a package installer (e.g. CentOS PackageKit), or immediately failed to connect — in all
/// such cases we stay smoothly in the block stream with zero screen jump.
pub(super) fn should_abort_pending_native_canvas(plain: &str) -> bool {
    let lower = plain.to_ascii_lowercase();
    lower.contains("command not found")
        || lower.contains("install package")
        || lower.contains("is not recognized as an internal or external command")
        || lower.contains("commandnotfoundexception")
        || lower.contains("unable to connect")
        || lower.contains("connection refused")
        || lower.contains("no route to host")
        || lower.contains("name or service not known")
        || lower.contains("nodename nor servname")
        || lower.contains("could not open connection")
        || lower.contains("failed to connect")
        || lower.contains("network is unreachable")
        || lower.contains("temporary failure in name resolution")
        || lower.contains("permission denied")
        || lower.contains("access denied")
        || plain.contains("未找到命令")
        || plain.contains("找不到命令")
        || plain.contains("无法将")
        || plain.contains("不是内部或外部命令")
}

/// Returns true once `telnet` output proves a live remote connection / device banner / prompt arrived
/// (so `Trying <ip>...` alone stays quietly in block stream until the host actually responds).
pub(super) fn should_promote_telnet_native_canvas(plain: &str) -> bool {
    let lower = plain.to_ascii_lowercase();
    if lower.contains("connected to ")
        || lower.contains("escape character is")
        || lower.contains("copyright")
        || lower.contains("user access verification")
        || lower.contains("login:")
        || lower.contains("username:")
        || lower.contains("user name:")
        || lower.contains("password:")
        || lower.contains("passcode:")
        || lower.contains("press any key")
        || lower.contains("authentication")
    {
        return true;
    }
    // Any non-empty line that is neither `Trying ...` nor a telnet client status line means remote banner arrived
    for line in plain.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let tl = t.to_ascii_lowercase();
        if tl.starts_with("trying ")
            || tl.starts_with("connecting to ")
            || tl.starts_with("telnet:")
            || tl.starts_with("telnet>")
        {
            continue;
        }
        return true;
    }
    false
}

/// Locates the start of a full-screen primary-buffer redraw (`CSI H CSI 2J`, `CSI 1;1H CSI 2J`,
/// `CSI 2J`, `CSI H CSI J`, or `CSI 1;1H CSI J`) inside `chunk`, allowing callers to strip any
/// preceding stale Windows ConPTY resize-repaint residue cleanly.
pub(super) fn slice_from_fullscreen_redraw(chunk: &str) -> Option<&str> {
    let patterns = [
        "\x1b[H\x1b[2J",
        "\x1b[1;1H\x1b[2J",
        "\x1b[2J\x1b[H",
        "\x1b[2J\x1b[1;1H",
        "\x1b[H\x1b[J",
        "\x1b[1;1H\x1b[J",
        "\x1b[H\x1b[0J",
        "\x1b[1;1H\x1b[0J",
        // Standalone `CSI 2J` catches ConPTY / `top` sequences that place `\x1b[m` or `\x1b[?25l`
        // between `CSI 2J` and `CSI H` (e.g. `\x1b[2J\x1b[m\x1b[H`) without ever matching delta `\x1b[H`.
        "\x1b[2J",
    ];
    let mut best: Option<usize> = None;
    for pat in &patterns {
        if let Some(idx) = chunk.find(pat) {
            best = Some(best.map_or(idx, |prev| prev.min(idx)));
        }
    }
    best.map(|idx| &chunk[idx..])
}

/// Finds the byte offset immediately after an `__AITM_<nonce>_C__` or `__AITM_<nonce>_C_<seq>__` marker.
pub(super) fn find_c_marker_end(chunk: &str) -> Option<usize> {
    let mut offset = 0usize;
    while let Some(rel) = chunk[offset..].find("__AITM_") {
        let start = offset + rel;
        let after_prefix = &chunk[start + 7..];
        if let Some(end_rel) = after_prefix.find("__") {
            let body = &after_prefix[..end_rel];
            if let Some(c_pos) = body.find("_C") {
                let tail = &body[c_pos + 2..];
                let valid_tail = tail.is_empty()
                    || (tail.starts_with('_')
                        && tail.len() > 1
                        && tail[1..].bytes().all(|b| b.is_ascii_digit()));
                if valid_tail {
                    return Some(start + 7 + end_rel + 2);
                }
            }
            offset = start + 7 + end_rel + 2;
        } else {
            break;
        }
    }
    None
}

/// Strips internal `__AITM_*__` protocol markers (and pre-start echoed shell wrappers) from raw
/// PTY chunks forwarded into `NativeCanvas` (`xterm.js`) so users never see protocol noise.
pub(super) fn strip_native_canvas_protocol_noise(chunk: &str, awaiting_start: bool) -> String {
    let body = if awaiting_start {
        if let Some(c_end) = find_c_marker_end(chunk) {
            chunk[c_end..].trim_start_matches(['\r', '\n'])
        } else {
            // Still receiving outer shell's command echo before `C` marker
            return String::new();
        }
    } else {
        chunk
    };

    // First drop entire internal protocol / bootstrap / raw-toggle / `history -s` lines cleanly
    // BEFORE cutting inline `__AITM_` spans (so `PS1=...;printf '\n__AITM_%s_RAWON__\n'` is deleted
    // whole-line instead of leaving half-eaten `PS1=...;printf '\n\n'`).
    let mut line_filtered = String::with_capacity(body.len());
    for seg in body.split_inclusive('\n') {
        let plain_seg = strip_ansi_simple(seg);
        if !plain_seg.trim_start().starts_with("__AITM_")
            && is_aitm_protocol_or_bootstrap_line(&plain_seg)
        {
            continue;
        }
        line_filtered.push_str(seg);
    }

    if !line_filtered.contains("__AITM_") {
        line_filtered
    } else {
        // Strip any remaining inline/trailing `__AITM_<nonce>_...__` marker spans cleanly
        let mut buf = String::with_capacity(line_filtered.len());
        let mut rest = line_filtered.as_str();
        while let Some(m_idx) = rest.find("__AITM_") {
            let before = rest[..m_idx].trim_end_matches(['\r', '\n']);
            buf.push_str(before);
            let after_prefix = &rest[m_idx + 7..];
            if let Some(end_rel) = after_prefix.find("__") {
                rest = after_prefix[end_rel + 2..].trim_start_matches(['\r', '\n']);
            } else {
                rest = "";
                break;
            }
        }
        buf.push_str(rest);
        buf
    }
}

pub(super) fn build_wire_command(
    kind: ShellKind,
    exec_command: &str,
    original_for_history: Option<&str>,
    silent_no_history: bool,
    ps_pre_clear: bool,
) -> String {
    let normalized = exec_command.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed = normalized.trim_end_matches('\n');

    match kind {
        ShellKind::PowerShell => {
            let clear_prefix = if ps_pre_clear { "[Console]::Clear(); " } else { "" };
            if !trimmed.contains('\n') && trimmed.is_ascii() {
                format!("{}__ait_c; {}\r", clear_prefix, trimmed)
            } else {
                // Tunnel multi-line or non-ASCII (CJK) PowerShell scripts via UTF-8 Base64 + dot-sourcing
                // so variables, `cd`, `Read-Host`, and Chinese literals execute natively in current scope.
                let b64 = base64::engine::general_purpose::STANDARD.encode(trimmed.as_bytes());
                format!(
                    "{}__ait_c; . ([scriptblock]::Create([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{}'))))\r",
                    clear_prefix, b64
                )
            }
        }
        ShellKind::Bash | ShellKind::Zsh => {
            if !trimmed.contains('\n') {
                if silent_no_history {
                    // Leading space respects HISTCONTROL=ignorespace / HIST_IGNORE_SPACE
                    format!(" {}\r", trimmed)
                } else if let Some(orig) = original_for_history {
                    let escaped = orig.trim().replace('\'', "'\\''");
                    if kind == ShellKind::Zsh {
                        format!(" print -s '{}' 2>/dev/null; {}\r", escaped, trimmed)
                    } else {
                        format!(" history -s '{}' 2>/dev/null; {}\r", escaped, trimmed)
                    }
                } else {
                    format!("{}\r", trimmed)
                }
            } else {
                // Multi-line compound script: decode & dot-source via `$TMPDIR`/`/tmp` temp file in current shell
                // so `PS0` fires ONCE, `PROMPT_COMMAND` fires ONCE, and variables/CWD/read persist cleanly;
                // falls back automatically to pure in-memory `eval` on read-only `/tmp` containers (e.g. K8s).
                let b64 = base64::engine::general_purpose::STANDARD.encode(trimmed.as_bytes());
                format!(
                    " __ait_b='{}'; __ait_mf=\"${{TMPDIR:-/tmp}}/.ait_ml_$$.sh\"; if (umask 077; printf '%s' \"$__ait_b\" | (base64 -d 2>/dev/null || base64 -D 2>/dev/null) > \"$__ait_mf\") 2>/dev/null && [ -s \"$__ait_mf\" ]; then . \"$__ait_mf\"; __ait_mrc=$?; elif __ait_ms=\"$(printf '%s' \"$__ait_b\" | (base64 -d 2>/dev/null || base64 -D 2>/dev/null))\" && [ -n \"$__ait_ms\" ]; then eval \"$__ait_ms\"; __ait_mrc=$?; else __ait_mrc=127; fi; rm -f \"$__ait_mf\" 2>/dev/null; unset __ait_b __ait_ms; (exit $__ait_mrc)\r",
                    b64
                )
            }
        }
        ShellKind::Sh => {
            let trimmed_ws = trimmed.trim_end();
            // In POSIX `sh`/`ksh`/`dash`, wrapping `cmd` inline as `__ait_c; <cmd>; __ait_emit_d`
            // fails if `<cmd>` ends with `&` (`&;` syntax error) or contains `#` (comments out `; __ait_emit_d`).
            let needs_file_wrap = trimmed.contains('\n')
                || trimmed.contains('#')
                || (trimmed_ws.ends_with('&') && !trimmed_ws.ends_with("&&"));
            if !needs_file_wrap {
                format!("__ait_c; {}; __ait_emit_d\r", trimmed)
            } else {
                let b64 = base64::engine::general_purpose::STANDARD.encode(trimmed.as_bytes());
                format!(
                    "__ait_c; __ait_b='{}'; __ait_mf=\"${{TMPDIR:-/tmp}}/.ait_ml_$$.sh\"; if (umask 077; printf '%s' \"$__ait_b\" | (base64 -d 2>/dev/null || base64 -D 2>/dev/null) > \"$__ait_mf\") 2>/dev/null && [ -s \"$__ait_mf\" ]; then . \"$__ait_mf\"; __ait_mrc=$?; elif __ait_ms=\"$(printf '%s' \"$__ait_b\" | (base64 -d 2>/dev/null || base64 -D 2>/dev/null))\" && [ -n \"$__ait_ms\" ]; then eval \"$__ait_ms\"; __ait_mrc=$?; else __ait_mrc=127; fi; rm -f \"$__ait_mf\" 2>/dev/null; unset __ait_b __ait_ms; (exit $__ait_mrc); __ait_emit_d\r",
                    b64
                )
            }
        }
        ShellKind::Fish | ShellKind::Nushell | ShellKind::OscNative => {
            // Native OSC 133 shells emit `133;C`/`133;D` directly without POSIX wrappers.
            format!("{}\r", trimmed)
        }
    }
}

/// Builds SSH CLI arguments & askpass environment for `UnifiedPtyManager::open_ssh`,
/// matching all Vault managed-key, TOTP 2FA, JumpHost, ProxyCommand, X11, and legacy algorithm features.
pub(super) fn build_unified_ssh_args_and_envs(
    app: &AppHandle,
    sess: &RemoteSessionConfig,
) -> Result<(String, Vec<String>, Vec<(String, String)>, Option<PathBuf>), String> {
    let mut resolved = sess.clone();

    // Resolve Vault managed SSH key if configured
    if let Some(mk_id) = resolved
        .managed_key_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
    {
        if let Some(vm) = app.try_state::<crate::vault::VaultManager>() {
            if let Ok((key_file, key_pass)) = vm.materialize_managed_key_path(&mk_id) {
                resolved.key_path = Some(key_file.to_string_lossy().to_string());
                if let Some(kp) = key_pass {
                    resolved.password = Some(kp);
                }
            }
        }
    }

    // Resolve live TOTP 2FA code:
    // 1. Explicit one-time code submitted by user (from 2FA prompt bar or manual entry) always applies.
    // 2. Bound Vault 2FA token auto-generates ONLY when `totp_auto_fill` is explicitly enabled;
    //    otherwise leave `otp_code = None` so `run_internal_askpass` signals `SSH_2FA_REQUIRED`
    //    and lets the user confirm with one click or enter a code from their authenticator app.
    let totp_target_key = crate::totp::build_totp_target_key(
        resolved.host.as_deref(),
        resolved.port,
        resolved.user.as_deref(),
    );
    let otp_code: Option<String> = resolved
        .one_time_otp
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|code| {
            crate::totp::record_totp_step_consumed(&totp_target_key, 30, code);
            code.to_string()
        })
        .or_else(|| {
            if resolved.totp_auto_fill != Some(true) {
                return None;
            }
            let tid = resolved
                .totp_entry_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            let vm = app.try_state::<crate::vault::VaultManager>()?;
            crate::totp::generate_fresh_code_for_target(&vm, tid, &totp_target_key, 4, |_| {})
                .ok()
                .map(|c| c.code)
        });

    let endpoint = crate::proxy_bridge::resolve_ssh_proxy_endpoint(&resolved)?;
    let host = endpoint.connect_host.as_str();
    let port = endpoint.connect_port;
    let user = resolved.user.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let target = match user {
        Some(u) => format!("{}@{}", u, host),
        None => host.to_string(),
    };

    let mut envs: Vec<(String, String)> = vec![
        ("TERM".into(), "xterm-256color".into()),
        ("COLORTERM".into(), "truecolor".into()),
        ("CLICOLOR".into(), "1".into()),
    ];

    let has_jump_host = endpoint.effective_jump_host.is_some();
    let has_proxy_command = !endpoint.uses_proxy_bridge
        && resolved
            .proxy_command
            .as_deref()
            .map(str::trim)
            .is_some_and(|pc| !pc.is_empty() && !pc.eq_ignore_ascii_case("none"));
    let jump_otp_code = remote::resolve_jump_host_otp(Some(app), &resolved);

    let mut args: Vec<String> = vec![
        "-tt".into(),
        "-p".into(),
        port.to_string(),
    ];
    args.extend(remote::build_common_ssh_transport_args(
        &remote::SshTransportOptions {
            connect_timeout_secs: if has_jump_host || has_proxy_command { 30 } else { 10 },
            server_alive_interval_secs: 15,
            server_alive_count_max: None,
            num_password_prompts: 1,
            log_level_error: true,
            batch_mode_no: false,
            low_delay_qos: true,
            disable_compression: true,
            canonicalize_hostname_no: true,
            check_host_ip_no: true,
            tcp_keepalive: true,
            algorithms: resolved.ssh_algorithms.as_deref(),
        },
    ));

    let has_pass = resolved.password.as_deref().filter(|p| !p.is_empty()).is_some();

    if let Some(k) = resolved.key_path.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
        args.push("-i".into());
        args.push(crate::vault::expand_portable_key_path(k));
        args.push("-o".into());
        args.push("IdentitiesOnly=yes".into());
        args.push("-o".into());
        args.push("PreferredAuthentications=publickey,keyboard-interactive,password".into());
    } else if has_pass && !has_jump_host {
        args.push("-o".into());
        args.push("PubkeyAuthentication=no".into());
        args.push("-o".into());
        args.push("PreferredAuthentications=keyboard-interactive,password".into());
    }

    for extra in &endpoint.extra_ssh_args {
        args.push(extra.clone());
    }
    args.extend(remote::build_proxy_jump_or_command_args(
        &resolved,
        endpoint.effective_jump_host.as_deref(),
        endpoint.uses_proxy_bridge,
    ));
    args.extend(remote::build_ssh_control_master_args(
        &resolved,
        host,
        port,
        endpoint.effective_jump_host.as_deref(),
        endpoint.uses_proxy_bridge,
    ));

    let resolved_x11_display = if resolved.x11_forwarding == Some(true) {
        args.push("-Y".into());
        args.push("-o".into());
        args.push("ForwardX11=yes".into());
        args.push("-o".into());
        args.push("ForwardX11Trusted=yes".into());
        args.push("-C".into());
        args.push("-o".into());
        args.push("Compression=yes".into());
        Some(
            resolved
                .x11_display
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .or_else(crate::x11::get_active_x11_display_env)
                .unwrap_or_else(|| "127.0.0.1:0.0".to_string()),
        )
    } else {
        None
    };

    let mut cleanup: Option<PathBuf> = None;
    let target_pass = resolved.password.as_deref().filter(|p| !p.is_empty());
    let jump_pass = resolved
        .jump_host_password
        .as_deref()
        .filter(|p| !p.is_empty());
    let jump_uses_key = resolved
        .jump_host_auth_type
        .as_deref()
        .map(|m| m.eq_ignore_ascii_case("key"))
        .unwrap_or(false)
        || resolved
            .jump_host_key_path
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
    let defer_jump_to_interactive_pty =
        has_jump_host && jump_pass.is_none() && !jump_uses_key;
    // Older OpenSSH (< 8.4, e.g. Windows 10 OpenSSH 8.1p1) ignores `SSH_ASKPASS_REQUIRE=force`
    // inside a PTY and prompts directly on the TTY (answered immediately by `session_open.rs`).
    // Skipping temp askpass setup for simple password-only connects avoids wasted disk/process I/O.
    let skip_askpass_for_legacy_pty_password = !remote::get_ssh_client_capabilities()
        .supports_askpass_require()
        && !has_jump_host
        && otp_code.is_none()
        && resolved
            .totp_entry_id
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty();

    if !defer_jump_to_interactive_pty
        && !skip_askpass_for_legacy_pty_password
        && (target_pass.is_some()
            || otp_code.is_some()
            || jump_pass.is_some()
            || jump_otp_code.is_some())
    {
        let jump_cfg = endpoint.effective_jump_host.as_deref().map(|jh| {
            remote::AskpassJumpConfig {
                host: jh,
                password: jump_pass,
                otp: jump_otp_code.as_deref(),
            }
        });
        if let Some((script_path, auth_dir)) = remote::create_ssh_askpass_dir_with_jump(
            target_pass.unwrap_or(""),
            otp_code.as_deref(),
            jump_cfg,
            "upty",
        ) {
            envs.push(("SSH_ASKPASS".into(), script_path.to_string_lossy().to_string()));
            envs.push(("ATERMIO_ASKPASS_DIR".into(), auth_dir.to_string_lossy().to_string()));
            envs.push(("SSH_ASKPASS_REQUIRE".into(), "force".into()));
            if resolved_x11_display.is_none() {
                envs.push(("DISPLAY".into(), "1".into()));
            }
            cleanup = Some(auth_dir);
        }
    }

    if let Some(disp) = resolved_x11_display {
        envs.push(("DISPLAY".into(), disp));
    }

    args.push(target);
    Ok((crate::resolve_ssh_binary(), args, envs, cleanup))
}
