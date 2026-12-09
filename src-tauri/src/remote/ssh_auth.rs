//! OpenSSH host key verification policy, legacy algorithm profiles,
//! and shell-free internal `SSH_ASKPASS` / OTP credential provisioning.

use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Once;

/// Global configurable SSH host key verification policy:
/// - `0`: `accept-new` (Trust on First Use / TOFU — default)
/// - `1`: `yes` (Strict verification against `~/.ssh/known_hosts`)
/// - `2`: `no` (Compatibility mode — skips check and writes known_hosts to null device)
static SSH_HOST_KEY_POLICY: AtomicU8 = AtomicU8::new(0);
static ENSURE_SSH_DIR_ONCE: Once = Once::new();
static ASKPASS_DIR_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn ensure_user_ssh_dir_exists() {
    ENSURE_SSH_DIR_ONCE.call_once(|| {
        let home = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(std::path::PathBuf::from);
        if let Some(h) = home {
            let _ = std::fs::create_dir_all(h.join(".ssh"));
        }
    });
}

/// Sets the global SSH host key verification policy (`accept-new` | `yes` | `no`).
pub fn set_global_ssh_host_key_policy(policy: &str) -> &'static str {
    let (code, canonical) = match policy.trim().to_ascii_lowercase().as_str() {
        "yes" | "strict" => (1, "yes"),
        "no" | "off" | "disabled" => (2, "no"),
        _ => (0, "accept-new"),
    };
    SSH_HOST_KEY_POLICY.store(code, Ordering::Relaxed);
    canonical
}

/// Returns the current canonical global SSH host key policy (`accept-new` | `yes` | `no`).
pub fn get_global_ssh_host_key_policy() -> &'static str {
    match SSH_HOST_KEY_POLICY.load(Ordering::Relaxed) {
        1 => "yes",
        2 => "no",
        _ => "accept-new",
    }
}

/// Builds OpenSSH CLI arguments (`-o StrictHostKeyChecking=...` and optional `-o UserKnownHostsFile=...`)
/// for an explicit policy value.
pub fn get_ssh_host_key_args_for_policy(policy: &str) -> Vec<String> {
    #[cfg(target_os = "windows")]
    let null_host = "NUL";
    #[cfg(not(target_os = "windows"))]
    let null_host = "/dev/null";

    match policy.trim().to_ascii_lowercase().as_str() {
        "yes" | "strict" => vec![
            "-o".to_string(),
            "StrictHostKeyChecking=yes".to_string(),
        ],
        "no" | "off" | "disabled" => vec![
            "-o".to_string(),
            "StrictHostKeyChecking=no".to_string(),
            "-o".to_string(),
            format!("UserKnownHostsFile={}", null_host),
        ],
        _ => {
            ensure_user_ssh_dir_exists();
            vec![
                "-o".to_string(),
                "StrictHostKeyChecking=accept-new".to_string(),
            ]
        }
    }
}

/// Builds OpenSSH CLI arguments according to the current global SSH host key verification policy.
pub fn get_ssh_host_key_args() -> Vec<String> {
    get_ssh_host_key_args_for_policy(get_global_ssh_host_key_policy())
}

/// Builds shell-inline SSH host key options for nested remote `ssh` invocations,
/// preserving any explicit `-o StrictHostKeyChecking` / `UserKnownHostsFile` passed by the user.
pub fn get_nested_ssh_host_key_opts(trimmed_cmd: &str) -> String {
    let policy = get_global_ssh_host_key_policy();
    let mut out = String::new();
    if !trimmed_cmd.contains("StrictHostKeyChecking") {
        out.push_str(&format!(" -o StrictHostKeyChecking={}", policy));
    }
    if policy == "no" && !trimmed_cmd.contains("UserKnownHostsFile") {
        out.push_str(" -o UserKnownHostsFile=/dev/null");
    }
    out
}

pub fn get_ssh_algorithm_args(mode: Option<&str>) -> Vec<String> {
    let mode_str = mode.unwrap_or("legacy");
    match mode_str {
        "standard" => Vec::new(),
        "all" => vec![
            "-o".into(),
            "HostKeyAlgorithms=+ssh-rsa,ssh-dss".into(),
            "-o".into(),
            "PubkeyAcceptedKeyTypes=+ssh-rsa,ssh-dss".into(),
            "-o".into(),
            "PubkeyAcceptedAlgorithms=+ssh-rsa,ssh-dss".into(),
            "-o".into(),
            "KexAlgorithms=+diffie-hellman-group1-sha1,diffie-hellman-group14-sha1,diffie-hellman-group-exchange-sha1,diffie-hellman-group-exchange-sha256".into(),
            "-o".into(),
            "Ciphers=+3des-cbc,aes128-cbc,aes192-cbc,aes256-cbc,aes128-ctr,aes192-ctr,aes256-ctr".into(),
            "-o".into(),
            "MACs=+hmac-sha1,hmac-sha1-96,hmac-md5,hmac-md5-96,hmac-sha2-256,hmac-sha2-512".into(),
        ],
        _ => vec![
            // "legacy" (default compatible)
            "-o".into(),
            "HostKeyAlgorithms=+ssh-rsa".into(),
            "-o".into(),
            "PubkeyAcceptedKeyTypes=+ssh-rsa".into(),
            "-o".into(),
            "PubkeyAcceptedAlgorithms=+ssh-rsa".into(),
            "-o".into(),
            "KexAlgorithms=+diffie-hellman-group1-sha1,diffie-hellman-group14-sha1,diffie-hellman-group-exchange-sha1,diffie-hellman-group-exchange-sha256".into(),
            "-o".into(),
            "Ciphers=+aes128-cbc,3des-cbc,aes192-cbc,aes256-cbc,aes128-ctr,aes192-ctr,aes256-ctr".into(),
            "-o".into(),
            "MACs=+hmac-sha1,hmac-sha1-96,hmac-md5,hmac-md5-96,hmac-sha2-256,hmac-sha2-512".into(),
        ],
    }
}

/// Shared OpenSSH transport tuning parameters used as the single source of truth
/// across Unified PTY (`pty_shell`), Native PTY (`lib.rs`), SFTP (`sftp_client.rs`),
/// and graphical VNC/RDP/SPICE SSH tunnels (`graphical.rs`).
pub struct SshTransportOptions<'a> {
    pub connect_timeout_secs: u16,
    pub server_alive_interval_secs: u16,
    pub server_alive_count_max: Option<u8>,
    pub num_password_prompts: u8,
    pub log_level_error: bool,
    pub batch_mode_no: bool,
    pub low_delay_qos: bool,
    pub disable_compression: bool,
    pub canonicalize_hostname_no: bool,
    pub check_host_ip_no: bool,
    pub tcp_keepalive: bool,
    pub algorithms: Option<&'a str>,
}

/// Assembles canonical OpenSSH transport CLI arguments (host-key policy, keepalive,
/// timeouts, GSSAPI disable, algorithm compatibility) with guaranteed dual-stack
/// IPv4/IPv6 support (never injects `AddressFamily=inet`).
pub fn build_common_ssh_transport_args(opts: &SshTransportOptions<'_>) -> Vec<String> {
    let mut args = get_ssh_host_key_args();
    if opts.log_level_error {
        args.push("-o".into());
        args.push("LogLevel=ERROR".into());
    }
    args.push("-o".into());
    args.push(format!("ConnectTimeout={}", opts.connect_timeout_secs));
    args.push("-o".into());
    args.push(format!("ServerAliveInterval={}", opts.server_alive_interval_secs));
    if let Some(count) = opts.server_alive_count_max {
        args.push("-o".into());
        args.push(format!("ServerAliveCountMax={}", count));
    }
    args.push("-o".into());
    args.push("GSSAPIAuthentication=no".into());
    args.push("-o".into());
    args.push(format!("NumberOfPasswordPrompts={}", opts.num_password_prompts));
    if opts.batch_mode_no {
        args.push("-o".into());
        args.push("BatchMode=no".into());
    }
    if opts.tcp_keepalive {
        args.push("-o".into());
        args.push("TCPKeepAlive=yes".into());
    }
    if opts.low_delay_qos {
        args.push("-o".into());
        args.push("IPQoS=lowdelay".into());
    }
    if opts.disable_compression {
        args.push("-o".into());
        args.push("Compression=no".into());
    }
    if opts.canonicalize_hostname_no {
        args.push("-o".into());
        args.push("CanonicalizeHostname=no".into());
    }
    if opts.check_host_ip_no {
        args.push("-o".into());
        args.push("CheckHostIP=no".into());
    }
    args.extend(get_ssh_algorithm_args(opts.algorithms));
    args
}

#[cfg(test)]
mod ssh_transport_tests {
    use super::*;

    #[test]
    fn common_ssh_transport_args_are_dual_stack_ipv6_ready_and_respect_policy() {
        let args = build_common_ssh_transport_args(&SshTransportOptions {
            connect_timeout_secs: 10,
            server_alive_interval_secs: 15,
            server_alive_count_max: Some(3),
            num_password_prompts: 1,
            log_level_error: true,
            batch_mode_no: false,
            low_delay_qos: true,
            disable_compression: true,
            canonicalize_hostname_no: true,
            check_host_ip_no: true,
            tcp_keepalive: true,
            algorithms: Some("legacy"),
        });
        assert!(args.iter().all(|a| !a.contains("AddressFamily=inet")));
        assert!(args.iter().any(|a| a.starts_with("StrictHostKeyChecking=")));
        assert!(args.iter().any(|a| a == "ConnectTimeout=10"));
        assert!(args.iter().any(|a| a == "ServerAliveInterval=15"));
        assert!(args.iter().any(|a| a == "ServerAliveCountMax=3"));
        assert!(args.iter().any(|a| a == "GSSAPIAuthentication=no"));
        assert!(args.iter().any(|a| a == "HostKeyAlgorithms=+ssh-rsa"));
    }
}

/// Strips leading OpenSSH target prefixes like `(root@10.0.2.200) ` or `root@2fa-host's `
/// so hostnames or usernames containing `otp` / `2fa` / `mfa` / `token` never misclassify
/// a regular password prompt as a 2FA challenge.
fn strip_ssh_prompt_target_prefix(prompt: &str) -> &str {
    let trimmed = prompt.trim();
    if let Some(rest) = trimmed.strip_prefix('(') {
        if let Some(close_idx) = rest.find(')') {
            let inside = &rest[..close_idx];
            if inside.contains('@') {
                return rest[close_idx + 1..].trim_start();
            }
        }
    }
    if let Some(pos) = trimmed.find("'s ") {
        let before = &trimmed[..pos];
        if !before.contains(' ') && before.contains('@') {
            return trimmed[pos + 3..].trim_start();
        }
    }
    trimmed
}

/// Returns `true` when an OpenSSH prompt is requesting a 2FA / TOTP / MFA verification code.
pub fn is_ssh_otp_prompt(prompt: &str) -> bool {
    let body = strip_ssh_prompt_target_prefix(prompt);
    let prompt_lower = body.to_ascii_lowercase();
    prompt_lower.contains("verification")
        || prompt_lower.contains("otp")
        || prompt_lower.contains("mfa")
        || prompt_lower.contains("2fa")
        || prompt_lower.contains("authenticator")
        || prompt_lower.contains("one-time")
        || prompt_lower.contains("one time")
        || prompt_lower.contains("token")
        || prompt_lower.contains("passcode")
        || body.contains("验证码")
        || body.contains("动态口令")
        || body.contains("二次验证")
        || body.contains("双因素")
}

/// Reads the 2FA challenge prompt recorded by `run_internal_askpass` when the remote SSH server
/// requested a verification code but no OTP was provisioned for this handshake.
pub fn read_askpass_otp_requested_prompt(auth_dir: &std::path::Path) -> Option<String> {
    let marker = auth_dir.join("otp_requested.txt");
    let raw = std::fs::read_to_string(marker).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        Some("Verification code:".to_string())
    } else {
        Some(trimmed.to_string())
    }
}

/// Appends a single secret-free askpass event line (`otp:...`, `pwd:...`, `need_otp:...`,
/// `missing_pwd:...`) to `askpass_trace.txt` for diagnosing multi-step PAM/2FA handshakes.
fn append_askpass_trace(auth_dir: &std::path::Path, kind: &str, prompt: &str) {
    use std::io::Write as _;
    let clean_prompt: String = prompt
        .trim()
        .chars()
        .map(|c| if c == '\r' || c == '\n' { ' ' } else { c })
        .take(96)
        .collect();
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(auth_dir.join("askpass_trace.txt"))
    {
        let _ = writeln!(f, "{}: {}", kind, clean_prompt);
    }
}

/// Returns a concise, secret-free summary of the askpass prompts answered during the handshake
/// (e.g. `otp: (root@10.0.2.200) Verification code: -> pwd: (root@10.0.2.200) Password:`).
pub fn read_askpass_trace_summary(auth_dir: &std::path::Path) -> Option<String> {
    let raw = std::fs::read_to_string(auth_dir.join("askpass_trace.txt")).ok()?;
    let entries: Vec<&str> = raw
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .take(6)
        .collect();
    if entries.is_empty() {
        None
    } else {
        Some(entries.join(" -> "))
    }
}

/// Extracts the normalized `user@host` target prefix from OpenSSH prompts like
/// `(root@10.0.2.200) Verification code:` or `root@10.0.2.200's password:`.
fn extract_ssh_prompt_target(prompt: &str) -> Option<String> {
    let trimmed = prompt.trim();
    if let Some(rest) = trimmed.strip_prefix('(') {
        if let Some(close_idx) = rest.find(')') {
            let inside = rest[..close_idx].trim();
            if inside.contains('@') && !inside.contains(' ') {
                return Some(inside.to_ascii_lowercase());
            }
        }
    }
    if let Some(pos) = trimmed.find("'s ") {
        let before = trimmed[..pos].trim();
        if before.contains('@') && !before.contains(' ') {
            return Some(before.to_ascii_lowercase());
        }
    }
    None
}

/// Returns `true` when OpenSSH is prompting for the legacy `password` auth method
/// (`user@host's password:`), distinct from PAM `keyboard-interactive` (`(user@host) Password:`)
/// and SSH private key passphrases (`Enter passphrase for key ...:`).
fn is_ssh_password_method_fallback_prompt(prompt: &str) -> bool {
    let lower = prompt.trim().to_ascii_lowercase();
    lower.contains("'s password:") || lower.ends_with("'s password")
}

/// Returns `true` when `askpass_trace.txt` already recorded an `otp:` or `pwd:` reply for the
/// same `user@host` target during this single SSH process (used to stop OpenSSH from trying a
/// doomed fallback `password` auth method after PAM `keyboard-interactive` already ran with 2FA,
/// which otherwise doubles PAM failure counts and trips `RATE_LIMIT 3 30` / `pam_faillock`).
fn trace_already_answered_kbd_interactive(auth_dir: &std::path::Path, prompt_target: Option<&str>) -> bool {
    let Ok(raw) = std::fs::read_to_string(auth_dir.join("askpass_trace.txt")) else {
        return false;
    };
    for line in raw.lines() {
        let trimmed = line.trim();
        let rest = if let Some(r) = trimmed.strip_prefix("otp:") {
            r.trim()
        } else if let Some(r) = trimmed.strip_prefix("pwd:") {
            r.trim()
        } else {
            continue;
        };
        let trace_target = extract_ssh_prompt_target(rest);
        match (prompt_target, trace_target.as_deref()) {
            (Some(pt), Some(tt)) if pt == tt => return true,
            (Some(_), None) | (None, _) => return true,
            _ => {}
        }
    }
    false
}

/// Native, shell-free SSH_ASKPASS handler invoked directly by OpenSSH via `AITERMINAL_ASKPASS_DIR`.
/// Evaluates prompt arguments purely in Rust (immune to CVE-2024-24576 `cmd.exe` injection) and
/// writes the matching secret (`otp.txt` for 2FA/OTP prompts, else `pwd.txt`) directly to stdout.
/// Never falls back to `pwd.txt` when an OTP prompt arrives without `otp.txt`; instead records
/// `otp_requested.txt` and exits non-zero so the caller can display an interactive 2FA challenge.
pub fn run_internal_askpass(auth_dir: &std::path::Path, prompt_args: &[String]) -> i32 {
    use std::io::Write as _;
    let joined_prompt = prompt_args.join(" ");
    let is_otp_prompt = is_ssh_otp_prompt(&joined_prompt);
    let otp_file = auth_dir.join("otp.txt");
    if is_otp_prompt {
        if !otp_file.is_file() {
            let prompt_text = joined_prompt.trim();
            let recorded = if prompt_text.is_empty() {
                "Verification code:"
            } else {
                prompt_text
            };
            append_askpass_trace(auth_dir, "need_otp", recorded);
            let _ = std::fs::write(auth_dir.join("otp_requested.txt"), recorded.as_bytes());
            return 1;
        }
    } else if otp_file.is_file() && is_ssh_password_method_fallback_prompt(&joined_prompt) {
        let prompt_target = extract_ssh_prompt_target(&joined_prompt);
        if trace_already_answered_kbd_interactive(auth_dir, prompt_target.as_deref()) {
            append_askpass_trace(auth_dir, "skip_fallback_pwd", &joined_prompt);
            return 1;
        }
    }
    let target = if is_otp_prompt {
        otp_file
    } else {
        auth_dir.join("pwd.txt")
    };
    match std::fs::read(&target) {
        Ok(bytes) => {
            if !is_otp_prompt && bytes.is_empty() {
                append_askpass_trace(auth_dir, "missing_pwd", &joined_prompt);
                return 1;
            }
            append_askpass_trace(
                auth_dir,
                if is_otp_prompt { "otp" } else { "pwd" },
                &joined_prompt,
            );
            let mut out = std::io::stdout().lock();
            if out.write_all(&bytes).is_ok()
                && out.write_all(b"\n").is_ok()
                && out.flush().is_ok()
            {
                0
            } else {
                1
            }
        }
        Err(_) => {
            append_askpass_trace(
                auth_dir,
                if is_otp_prompt { "missing_otp" } else { "missing_pwd" },
                &joined_prompt,
            );
            1
        }
    }
}

/// Creates an askpass script and temporary password file in an isolated directory.
/// When `otp_code` is provided, the askpass script inspects OpenSSH's prompt argument
/// and returns the OTP code for 2FA/MFA/Verification/OTP challenges while returning
/// the regular password for standard password prompts.
pub fn create_ssh_askpass_dir_with_otp(
    pass: &str,
    otp_code: Option<&str>,
    tag: &str,
) -> Option<(std::path::PathBuf, std::path::PathBuf)> {
    let temp_dir = std::env::temp_dir();
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let seq = ASKPASS_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
    let auth_dir = temp_dir.join(format!("aiterminal_auth_{}_{}_{}_{}", tag, std::process::id(), ts, seq));
    if std::fs::create_dir_all(&auth_dir).is_err() {
        return None;
    }
    #[cfg(not(target_os = "windows"))]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&auth_dir, std::fs::Permissions::from_mode(0o700));
    }
    let pwd_file = auth_dir.join("pwd.txt");
    if std::fs::write(&pwd_file, pass.as_bytes()).is_err() {
        let _ = std::fs::remove_dir_all(&auth_dir);
        return None;
    }
    #[cfg(not(target_os = "windows"))]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&pwd_file, std::fs::Permissions::from_mode(0o600));
    }
    let has_otp = otp_code.map(|c| !c.trim().is_empty()).unwrap_or(false);
    if let Some(code) = otp_code.filter(|c| !c.trim().is_empty()) {
        let otp_file = auth_dir.join("otp.txt");
        if std::fs::write(&otp_file, code.trim().as_bytes()).is_err() {
            let _ = std::fs::remove_dir_all(&auth_dir);
            return None;
        }
        #[cfg(not(target_os = "windows"))]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&otp_file, std::fs::Permissions::from_mode(0o600));
        }
    }

    // On Windows, prefer invoking `aiterminal.exe` directly via `AITERMINAL_ASKPASS_DIR` so
    // OpenSSH never spawns `cmd.exe` on an untrusted server prompt (eliminates CVE-2024-24576).
    #[cfg(target_os = "windows")]
    {
        if let Ok(exe_path) = std::env::current_exe() {
            let is_main_app = exe_path
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.eq_ignore_ascii_case("aiterminal.exe"))
                .unwrap_or(false);
            if is_main_app {
                return Some((exe_path, auth_dir));
            }
        }
        let script_path = auth_dir.join("askpass.cmd");
        if std::fs::write(&script_path, "@type \"%~dp0pwd.txt\"\r\n").is_err() {
            let _ = std::fs::remove_dir_all(&auth_dir);
            return None;
        }
        let _ = has_otp;
        return Some((script_path, auth_dir));
    }

    #[cfg(not(target_os = "windows"))]
    {
        let (script_name, script_content) = if has_otp {
            (
                "askpass.sh",
                concat!(
                    "#!/bin/sh\n",
                    "PROMPT=$(printf '%s' \"$*\" | tr '[:upper:]' '[:lower:]')\n",
                    "case \"$PROMPT\" in\n",
                    "  *verification*|*otp*|*mfa*|*2fa*|*authenticator*|*one-time*|*\"one time\"*|*token*|*passcode*|*验证码*|*动态口令*|*二次验证*|*双因素*) cat \"$(dirname \"$0\")/otp.txt\" ;;\n",
                    "  *) cat \"$(dirname \"$0\")/pwd.txt\" ;;\n",
                    "esac\n"
                ),
            )
        } else {
            (
                "askpass.sh",
                concat!(
                    "#!/bin/sh\n",
                    "PROMPT=$(printf '%s' \"$*\" | tr '[:upper:]' '[:lower:]')\n",
                    "case \"$PROMPT\" in\n",
                    "  *verification*|*otp*|*mfa*|*2fa*|*authenticator*|*one-time*|*\"one time\"*|*token*|*passcode*|*验证码*|*动态口令*|*二次验证*|*双因素*) printf '%s' \"$*\" > \"$(dirname \"$0\")/otp_requested.txt\"; exit 1 ;;\n",
                    "  *) cat \"$(dirname \"$0\")/pwd.txt\" ;;\n",
                    "esac\n"
                ),
            )
        };

        let script_path = auth_dir.join(script_name);
        if std::fs::write(&script_path, script_content).is_err() {
            let _ = std::fs::remove_dir_all(&auth_dir);
            return None;
        }
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o700));
        Some((script_path, auth_dir))
    }
}

/// Creates an askpass script and temporary password file in an isolated directory.
pub fn create_ssh_askpass_dir(pass: &str, tag: &str) -> Option<(std::path::PathBuf, std::path::PathBuf)> {
    create_ssh_askpass_dir_with_otp(pass, None, tag)
}
