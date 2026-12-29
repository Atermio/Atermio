//! OpenSSH host key verification policy, legacy algorithm profiles,
//! and shell-free internal `SSH_ASKPASS` / OTP credential provisioning.

use std::collections::HashSet;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Once, OnceLock};

/// Detected capabilities of the local OpenSSH client binary (`ssh -V` and `ssh -Q`).
/// Probed once per process so older Windows 10 builds (`OpenSSH_for_Windows_8.1p1` / `7.7p1`,
/// which reject `PubkeyAcceptedAlgorithms` and crash before connecting) and newer OpenSSH 9.8+/10.x
/// builds (which drop `ssh-dss` / legacy ciphers) never fail with `Bad configuration option`.
#[derive(Debug, Clone, Default)]
pub struct SshClientCapabilities {
    pub version: Option<(u16, u16)>,
    pub supported_keys: Option<HashSet<String>>,
    pub supported_kex: Option<HashSet<String>>,
    pub supported_ciphers: Option<HashSet<String>>,
    pub supported_macs: Option<HashSet<String>>,
}

impl SshClientCapabilities {
    pub fn supports_pubkey_accepted_algorithms(&self) -> bool {
        matches!(self.version, Some((maj, min)) if maj > 8 || (maj == 8 && min >= 5))
    }

    pub fn supports_askpass_require(&self) -> bool {
        matches!(self.version, Some((maj, min)) if maj > 8 || (maj == 8 && min >= 4))
    }

    /// Win32-OpenSSH 7.7p1–8.1p1 (Windows 10 inbox `ssh.exe`) suffers from a well-known
    /// `w32posix_poll` non-blocking connect bug (`PowerShell/Win32-OpenSSH#1352`) where passing
    /// `-o ConnectTimeout=N` causes `ssh.exe` to stall for the full `N` seconds even when TCP
    /// connect succeeds in 1ms. Omit `-o ConnectTimeout` on those legacy Windows builds (Atermio's
    /// own Rust handshake deadline still enforces timeouts safely).
    pub fn supports_safe_connect_timeout_for_os(&self, is_windows: bool) -> bool {
        if !is_windows {
            return true;
        }
        match self.version {
            Some((maj, min)) => maj > 8 || (maj == 8 && min >= 5),
            None => true,
        }
    }

    pub fn supports_safe_connect_timeout(&self) -> bool {
        self.supports_safe_connect_timeout_for_os(cfg!(target_os = "windows"))
    }

    pub fn supports_accept_new_host_key(&self) -> bool {
        match self.version {
            Some((maj, min)) => maj > 7 || (maj == 7 && min >= 6),
            None => true,
        }
    }
}

/// Parses OpenSSH version tuples like `(8, 1)` or `(9, 5)` from `ssh -V` output
/// (e.g. `OpenSSH_for_Windows_8.1p1, LibreSSL 3.0.2` or `OpenSSH_9.6p1 Ubuntu-3ubuntu13`).
pub fn parse_openssh_version(version_output: &str) -> Option<(u16, u16)> {
    let idx = version_output.find("OpenSSH")?;
    let rest = &version_output[idx + "OpenSSH".len()..];
    // Skip prefixes like `_for_Windows_` or `_` until the first ASCII digit
    let digit_start = rest.find(|c: char| c.is_ascii_digit())?;
    let ver_part = &rest[digit_start..];
    let mut parts = ver_part.split('.');
    let major_str = parts.next()?;
    let minor_raw = parts.next()?;
    let minor_str: String = minor_raw
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    if minor_str.is_empty() {
        return None;
    }
    let major = major_str.parse::<u16>().ok()?;
    let minor = minor_str.parse::<u16>().ok()?;
    Some((major, minor))
}

fn run_ssh_probe(ssh_bin: &str, args: &[&str]) -> Option<String> {
    let mut cmd = std::process::Command::new(ssh_bin);
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().ok()?;
    let mut combined = String::from_utf8_lossy(&out.stdout).into_owned();
    if !out.stderr.is_empty() {
        if !combined.is_empty() {
            combined.push('\n');
        }
        combined.push_str(&String::from_utf8_lossy(&out.stderr));
    }
    Some(combined)
}

fn query_ssh_algo_set(ssh_bin: &str, kind: &str) -> Option<HashSet<String>> {
    let out = run_ssh_probe(ssh_bin, &["-Q", kind])?;
    let set: HashSet<String> = out
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.contains(' '))
        .map(|l| l.to_string())
        .collect();
    if set.is_empty() {
        None
    } else {
        Some(set)
    }
}

static SSH_CLIENT_CAPS: OnceLock<SshClientCapabilities> = OnceLock::new();

pub fn get_ssh_client_capabilities() -> &'static SshClientCapabilities {
    SSH_CLIENT_CAPS.get_or_init(|| {
        let ssh_bin = crate::resolve_ssh_binary();
        // Run all 5 OpenSSH capability probes concurrently (~5x faster than serial spawns on Windows)
        std::thread::scope(|s| {
            let h_ver = s.spawn(|| {
                run_ssh_probe(&ssh_bin, &["-V"]).and_then(|o| parse_openssh_version(&o))
            });
            let h_key = s.spawn(|| query_ssh_algo_set(&ssh_bin, "key"));
            let h_kex = s.spawn(|| query_ssh_algo_set(&ssh_bin, "kex"));
            let h_cip = s.spawn(|| query_ssh_algo_set(&ssh_bin, "cipher"));
            let h_mac = s.spawn(|| query_ssh_algo_set(&ssh_bin, "mac"));
            SshClientCapabilities {
                version: h_ver.join().ok().flatten(),
                supported_keys: h_key.join().ok().flatten(),
                supported_kex: h_kex.join().ok().flatten(),
                supported_ciphers: h_cip.join().ok().flatten(),
                supported_macs: h_mac.join().ok().flatten(),
            }
        })
    })
}

/// Pre-warms `SSH_CLIENT_CAPS` on a background thread during app startup so the first SSH
/// session connect incurs 0ms of local OpenSSH probing latency.
pub fn prewarm_ssh_client_capabilities() {
    std::thread::spawn(|| {
        let _ = get_ssh_client_capabilities();
    });
}

fn filter_supported_algos<'a>(
    candidates: &[&'a str],
    supported: Option<&HashSet<String>>,
) -> Vec<&'a str> {
    match supported {
        Some(set) => candidates
            .iter()
            .copied()
            .filter(|c| set.contains(*c))
            .collect(),
        None => candidates.to_vec(),
    }
}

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
            if !get_ssh_client_capabilities().supports_accept_new_host_key() {
                return vec![
                    "-o".to_string(),
                    "StrictHostKeyChecking=no".to_string(),
                ];
            }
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

pub fn build_ssh_algorithm_args_for_caps(
    mode: Option<&str>,
    caps: &SshClientCapabilities,
) -> Vec<String> {
    let mode_str = mode.unwrap_or("legacy");
    if mode_str == "standard" {
        return Vec::new();
    }

    let (key_candidates, cipher_candidates): (&[&str], &[&str]) = if mode_str == "all" {
        (
            &["ssh-rsa", "ssh-dss"],
            &[
                "3des-cbc",
                "aes128-cbc",
                "aes192-cbc",
                "aes256-cbc",
                "aes128-ctr",
                "aes192-ctr",
                "aes256-ctr",
            ],
        )
    } else {
        (
            &["ssh-rsa"],
            &[
                "aes128-cbc",
                "3des-cbc",
                "aes192-cbc",
                "aes256-cbc",
                "aes128-ctr",
                "aes192-ctr",
                "aes256-ctr",
            ],
        )
    };
    let kex_candidates: &[&str] = &[
        "diffie-hellman-group1-sha1",
        "diffie-hellman-group14-sha1",
        "diffie-hellman-group-exchange-sha1",
        "diffie-hellman-group-exchange-sha256",
    ];
    let mac_candidates: &[&str] = &[
        "hmac-sha1",
        "hmac-sha1-96",
        "hmac-md5",
        "hmac-md5-96",
        "hmac-sha2-256",
        "hmac-sha2-512",
    ];

    let mut args = Vec::new();

    let keys = filter_supported_algos(key_candidates, caps.supported_keys.as_ref());
    if !keys.is_empty() {
        let joined = keys.join(",");
        args.push("-o".into());
        args.push(format!("HostKeyAlgorithms=+{}", joined));
        args.push("-o".into());
        if caps.supports_pubkey_accepted_algorithms() {
            args.push(format!("PubkeyAcceptedAlgorithms=+{}", joined));
        } else {
            args.push(format!("PubkeyAcceptedKeyTypes=+{}", joined));
        }
    }

    let kex = filter_supported_algos(kex_candidates, caps.supported_kex.as_ref());
    if !kex.is_empty() {
        args.push("-o".into());
        args.push(format!("KexAlgorithms=+{}", kex.join(",")));
    }

    let ciphers = filter_supported_algos(cipher_candidates, caps.supported_ciphers.as_ref());
    if !ciphers.is_empty() {
        args.push("-o".into());
        args.push(format!("Ciphers=+{}", ciphers.join(",")));
    }

    let macs = filter_supported_algos(mac_candidates, caps.supported_macs.as_ref());
    if !macs.is_empty() {
        args.push("-o".into());
        args.push(format!("MACs=+{}", macs.join(",")));
    }

    args
}

pub fn get_ssh_algorithm_args(mode: Option<&str>) -> Vec<String> {
    build_ssh_algorithm_args_for_caps(mode, get_ssh_client_capabilities())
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

/// Emits `["-o", "ConnectTimeout=<secs>"]` except on legacy Win32-OpenSSH (< 8.5, e.g. Windows 10
/// `OpenSSH_for_Windows_8.1p1`), where `-o ConnectTimeout=N` triggers a fixed `N`-second `poll()`
/// stall on every connect (`PowerShell/Win32-OpenSSH#1352`).
pub fn build_connect_timeout_args(secs: u16) -> Vec<String> {
    if get_ssh_client_capabilities().supports_safe_connect_timeout() {
        vec!["-o".into(), format!("ConnectTimeout={}", secs)]
    } else {
        Vec::new()
    }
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
    args.extend(build_connect_timeout_args(opts.connect_timeout_secs));
    args.push("-o".into());
    args.push(format!("ServerAliveInterval={}", opts.server_alive_interval_secs));
    if let Some(count) = opts.server_alive_count_max {
        args.push("-o".into());
        args.push(format!("ServerAliveCountMax={}", count));
    }
    args.push("-o".into());
    args.push("GSSAPIAuthentication=no".into());
    args.push("-o".into());
    args.push("VerifyHostKeyDNS=no".into());
    args.push("-o".into());
    args.push("UpdateHostKeys=no".into());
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
        // Use standard best-effort DSCP (`none`) instead of `lowdelay` / `af21` to prevent
        // packet throttling or drops on corporate firewalls, Wi-Fi WMM drivers, and Win10 OpenSSH.
        args.push("-o".into());
        args.push("IPQoS=none".into());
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

/// Deterministic FNV-1a 64-bit hash used to build compact, collision-free Unix socket filenames
/// for OpenSSH `ControlPath` multiplexing (guaranteed well under macOS's 104-byte `SUN_LEN`).
#[cfg(any(unix, test))]
fn fnv1a_64_hash(parts: &[&str]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for part in parts {
        for &b in part.as_bytes() {
            hash ^= b as u64;
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
        hash ^= 0xff;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Builds OpenSSH `ControlMaster` channel-multiplexing arguments on Unix (macOS / Linux) so
/// cloned tabs, SFTP, and interactive commands reuse an active authenticated SSH transport
/// channel instantaneously (matching Xshell's channel multiplexing with zero re-auth/2FA).
///
/// Safety guards:
/// - Disabled on Windows: Microsoft's Win32 OpenSSH (`ssh.exe`) does not support Unix-socket
///   `ControlMaster` fd-passing (`ControlPath` fails at runtime).
/// - Skipped for network switches/routers (often limit a TCP connection to 1 SSH channel),
///   single-use JumpServer KoKo tokens (`JMS-*`), and X11-forwarded sessions.
pub fn build_ssh_control_master_args(
    sess: &super::RemoteSessionConfig,
    endpoint_host: &str,
    endpoint_port: u16,
    effective_jump_host: Option<&str>,
    uses_proxy_bridge: bool,
) -> Vec<String> {
    #[cfg(not(unix))]
    {
        let _ = (sess, endpoint_host, endpoint_port, effective_jump_host, uses_proxy_bridge);
        Vec::new()
    }
    #[cfg(unix)]
    {
        build_ssh_control_master_args_unix_impl(
            sess,
            endpoint_host,
            endpoint_port,
            effective_jump_host,
            uses_proxy_bridge,
        )
    }
}

#[cfg(any(unix, test))]
fn build_ssh_control_master_args_unix_impl(
    sess: &super::RemoteSessionConfig,
    endpoint_host: &str,
    endpoint_port: u16,
    effective_jump_host: Option<&str>,
    uses_proxy_bridge: bool,
) -> Vec<String> {
    if super::is_network_device_session(sess) {
        return Vec::new();
    }
    if sess.x11_forwarding == Some(true) {
        return Vec::new();
    }
    let user = sess.user.as_deref().map(str::trim).unwrap_or("");
    if user.to_ascii_uppercase().starts_with("JMS-") {
        return Vec::new();
    }
    let port_str = endpoint_port.to_string();
    let proxy_port_str = sess.proxy_port.map(|p| p.to_string()).unwrap_or_default();
    let bridge_flag = if uses_proxy_bridge { "1" } else { "0" };
    let hash = fnv1a_64_hash(&[
        endpoint_host.trim(),
        &port_str,
        user,
        sess.key_path.as_deref().map(str::trim).unwrap_or(""),
        sess.managed_key_id.as_deref().map(str::trim).unwrap_or(""),
        effective_jump_host.map(str::trim).unwrap_or(""),
        sess.proxy_command.as_deref().map(str::trim).unwrap_or(""),
        sess.proxy_type.as_deref().map(str::trim).unwrap_or(""),
        sess.proxy_host.as_deref().map(str::trim).unwrap_or(""),
        &proxy_port_str,
        bridge_flag,
    ]);
    let base_dir = {
        let tmp = std::env::temp_dir();
        let tmp_str = tmp.to_string_lossy();
        if tmp_str.len() <= 50 {
            tmp
        } else {
            std::path::PathBuf::from("/tmp")
        }
    };
    let sock_path = base_dir.join(format!("atm_cm_{:016x}.sock", hash));
    vec![
        "-o".into(),
        "ControlMaster=auto".into(),
        "-o".into(),
        format!("ControlPath={}", sock_path.to_string_lossy()),
        "-o".into(),
        "ControlPersist=120".into(),
    ]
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
        if get_ssh_client_capabilities().supports_safe_connect_timeout() {
            assert!(args.iter().any(|a| a == "ConnectTimeout=10"));
        }
        assert!(args.iter().any(|a| a == "ServerAliveInterval=15"));
        assert!(args.iter().any(|a| a == "ServerAliveCountMax=3"));
        assert!(args.iter().any(|a| a == "GSSAPIAuthentication=no"));
        assert!(args.iter().any(|a| a == "VerifyHostKeyDNS=no"));
        assert!(args.iter().any(|a| a == "UpdateHostKeys=no"));
        assert!(args.iter().any(|a| a == "IPQoS=none"));
        assert!(args.iter().any(|a| a == "HostKeyAlgorithms=+ssh-rsa"));
    }

    #[test]
    fn control_master_unix_impl_skips_switches_jms_and_x11_and_keeps_short_path() {
        let mut normal = crate::remote::RemoteSessionConfig::default();
        normal.session_type = "ssh".into();
        normal.user = Some("root".into());
        normal.host = Some("10.0.2.200".into());
        let args = build_ssh_control_master_args_unix_impl(&normal, "10.0.2.200", 22, None, false);
        assert!(args.iter().any(|a| a == "ControlMaster=auto"));
        assert!(args.iter().any(|a| a == "ControlPersist=120"));
        let cp = args.iter().find(|a| a.starts_with("ControlPath=")).unwrap();
        assert!(cp.len() < 96, "ControlPath must stay under SUN_LEN: {}", cp);

        let mut jms = normal.clone();
        jms.user = Some("JMS-abcdef1234".into());
        assert!(build_ssh_control_master_args_unix_impl(&jms, "10.0.2.200", 2222, None, false).is_empty());

        let mut sw = normal.clone();
        sw.device_type = Some("switch".into());
        assert!(build_ssh_control_master_args_unix_impl(&sw, "10.0.2.200", 22, None, false).is_empty());

        let mut x11 = normal.clone();
        x11.x11_forwarding = Some(true);
        assert!(build_ssh_control_master_args_unix_impl(&x11, "10.0.2.200", 22, None, false).is_empty());
    }

    #[test]
    fn openshh_version_parser_and_algorithm_compat_avoid_win10_8_1_crash() {
        assert_eq!(
            parse_openssh_version("OpenSSH_for_Windows_8.1p1, LibreSSL 3.0.2"),
            Some((8, 1))
        );
        assert_eq!(
            parse_openssh_version("OpenSSH_for_Windows_9.5p2, LibreSSL 3.8.2"),
            Some((9, 5))
        );
        assert_eq!(
            parse_openssh_version("OpenSSH_7.4p1, OpenSSL 1.0.2k-fips"),
            Some((7, 4))
        );

        let win10_caps = SshClientCapabilities {
            version: Some((8, 1)),
            ..Default::default()
        };
        assert!(
            !win10_caps.supports_safe_connect_timeout_for_os(true),
            "Win32-OpenSSH 8.1p1 must omit ConnectTimeout to avoid 10s poll() stall"
        );
        assert!(win10_caps.supports_safe_connect_timeout_for_os(false));
        let win10_args = build_ssh_algorithm_args_for_caps(Some("legacy"), &win10_caps);
        assert!(win10_args.iter().any(|a| a == "PubkeyAcceptedKeyTypes=+ssh-rsa"));
        assert!(
            win10_args.iter().all(|a| !a.starts_with("PubkeyAcceptedAlgorithms=")),
            "OpenSSH 8.1 rejects PubkeyAcceptedAlgorithms"
        );

        let win11_caps = SshClientCapabilities {
            version: Some((9, 5)),
            supported_keys: Some(["ssh-rsa", "ssh-ed25519"].into_iter().map(String::from).collect()),
            ..Default::default()
        };
        assert!(win11_caps.supports_safe_connect_timeout_for_os(true));
        let win11_all = build_ssh_algorithm_args_for_caps(Some("all"), &win11_caps);
        assert!(win11_all.iter().any(|a| a == "PubkeyAcceptedAlgorithms=+ssh-rsa"));
        assert!(
            win11_all.iter().all(|a| !a.contains("ssh-dss")),
            "Unsupported ssh-dss must be filtered out"
        );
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

/// Extracts the host/IP component from a jump host specification such as
/// `admin@10.0.1.43:2222`, `10.0.1.43:2222`, `[::1]:2222`, or `bastion.corp`.
/// For comma-separated multi-hop jump chains, extracts the first hop's host.
pub fn extract_jump_host_name(jump_spec: &str) -> Option<String> {
    let first_hop = jump_spec.split(',').next()?.trim();
    if first_hop.is_empty() {
        return None;
    }
    let host_port = match first_hop.rsplit_once('@') {
        Some((_, hp)) => hp.trim(),
        None => first_hop,
    };
    let host = if let Some(rest) = host_port.strip_prefix('[') {
        rest.split(']').next().unwrap_or("").trim()
    } else if host_port.matches(':').count() == 1 {
        host_port.split(':').next().unwrap_or("").trim()
    } else {
        host_port
    };
    (!host.is_empty()).then(|| host.to_ascii_lowercase())
}

/// Returns `true` if OpenSSH's prompt text belongs to `jump_host` (normalized lowercase host/IP)
/// rather than the final target host.
pub fn prompt_matches_jump_host(prompt: &str, jump_host: &str) -> bool {
    let jh = jump_host.trim().to_ascii_lowercase();
    if jh.is_empty() {
        return false;
    }
    if let Some(target) = extract_ssh_prompt_target(prompt) {
        if let Some((_, host_part)) = target.rsplit_once('@') {
            let clean_host = host_part.trim_matches(|c| c == '[' || c == ']');
            return clean_host == jh;
        }
    }
    let lower = prompt.to_ascii_lowercase();
    lower.contains(&format!("@{}", jh)) || lower.contains(&format!("@{}'", jh))
}

/// Optional jump-host / bastion credentials provisioned alongside target credentials inside an askpass dir.
pub struct AskpassJumpConfig<'a> {
    pub host: &'a str,
    pub password: Option<&'a str>,
    pub otp: Option<&'a str>,
}

/// Builds OpenSSH `-J` or `-o ProxyCommand=...` arguments for a session, supporting a dedicated
/// jump-host private key (`jump_host_key_path`) cleanly via `ProxyCommand` when configured.
pub fn build_proxy_jump_or_command_args(
    sess: &crate::remote::RemoteSessionConfig,
    effective_jump_host: Option<&str>,
    uses_proxy_bridge: bool,
) -> Vec<String> {
    if let Some(jump) = effective_jump_host.map(str::trim).filter(|s| !s.is_empty()) {
        let jump_key = sess
            .jump_host_key_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let jump_uses_key = sess
            .jump_host_auth_type
            .as_deref()
            .map(|m| m.eq_ignore_ascii_case("key"))
            .unwrap_or(false)
            || jump_key.is_some();

        // OpenSSH's `-J` cannot pass a jump-only `-i <key>` without applying it to the target hop too;
        // for a single-hop jump with a dedicated key path, emit an explicit ProxyCommand instead.
        if jump_uses_key && jump_key.is_some() && !jump.contains(',') {
            let key_expanded = crate::vault::expand_portable_key_path(jump_key.unwrap());
            let (hop_user, hop_host, hop_port) = parse_single_jump_hop(jump);
            if !hop_host.is_empty() {
                let ssh_bin = crate::resolve_ssh_binary();
                let target_spec = match hop_user {
                    Some(u) => format!("{}@{}", u, hop_host),
                    None => hop_host,
                };
                let hk_policy = get_global_ssh_host_key_policy();
                let pc = format!(
                    "\"{}\" -i \"{}\" -o IdentitiesOnly=yes -o StrictHostKeyChecking={} -p {} -W %h:%p {}",
                    ssh_bin, key_expanded, hk_policy, hop_port, target_spec
                );
                return vec!["-o".to_string(), format!("ProxyCommand={}", pc)];
            }
        }
        return vec!["-J".to_string(), jump.to_string()];
    }

    if !uses_proxy_bridge {
        if let Some(pc) = sess
            .proxy_command
            .as_deref()
            .map(str::trim)
            .filter(|pc| !pc.is_empty() && !pc.eq_ignore_ascii_case("none"))
        {
            return vec!["-o".to_string(), format!("ProxyCommand={}", pc)];
        }
    }
    Vec::new()
}

fn parse_single_jump_hop(spec: &str) -> (Option<String>, String, u16) {
    let trimmed = spec.trim();
    let (user, host_port) = match trimmed.rsplit_once('@') {
        Some((u, hp)) if !u.trim().is_empty() => (Some(u.trim().to_string()), hp.trim()),
        Some((_, hp)) => (None, hp.trim()),
        None => (None, trimmed),
    };
    if let Some(rest) = host_port.strip_prefix('[') {
        if let Some((ip, after)) = rest.split_once(']') {
            let port = after
                .strip_prefix(':')
                .and_then(|p| p.parse::<u16>().ok())
                .filter(|&p| p > 0)
                .unwrap_or(22);
            return (user, ip.trim().to_string(), port);
        }
    }
    if host_port.matches(':').count() == 1 {
        if let Some((h, p)) = host_port.rsplit_once(':') {
            if let Ok(port_num) = p.parse::<u16>() {
                if port_num > 0 {
                    return (user, h.trim().to_string(), port_num);
                }
            }
        }
    }
    (user, host_port.to_string(), 22)
}

/// Resolves an optional live TOTP code for the jump host when `jump_host_totp_entry_id` is configured.
pub fn resolve_jump_host_otp(
    app: Option<&tauri::AppHandle>,
    sess: &crate::remote::RemoteSessionConfig,
) -> Option<String> {
    if let Some(explicit) = sess
        .jump_host_one_time_otp
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(explicit.to_string());
    }
    let tid = sess
        .jump_host_totp_entry_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let app_handle = app?;
    use tauri::Manager;
    let vm = app_handle.try_state::<crate::vault::VaultManager>()?;
    let jump_key = format!(
        "jump:{}",
        sess.jump_host.as_deref().unwrap_or("").trim().to_ascii_lowercase()
    );
    crate::totp::generate_fresh_code_for_target(&vm, tid, &jump_key, 4, |_| {})
        .ok()
        .map(|c| c.code)
}

/// Native, shell-free SSH_ASKPASS handler invoked directly by OpenSSH via `ATERMIO_ASKPASS_DIR`.
/// Evaluates prompt arguments purely in Rust (immune to CVE-2024-24576 `cmd.exe` injection) and
/// writes the matching secret (`jump_otp.txt` / `jump_pwd.txt` for ProxyJump hop, or `otp.txt` /
/// `pwd.txt` for target hop) directly to stdout. Never leaks target passwords to a jump host, and
/// never falls back to a password when an OTP prompt arrives without an OTP file.
pub fn run_internal_askpass(auth_dir: &std::path::Path, prompt_args: &[String]) -> i32 {
    use std::io::Write as _;
    let joined_prompt = prompt_args.join(" ");
    let is_otp_prompt = is_ssh_otp_prompt(&joined_prompt);

    // Host-aware ProxyJump routing: if `jump_host.txt` exists and OpenSSH is prompting for the
    // jump host, serve `jump_otp.txt` / `jump_pwd.txt` and NEVER fall back to target `pwd.txt`.
    let jump_host_file = auth_dir.join("jump_host.txt");
    if let Ok(jh_raw) = std::fs::read_to_string(&jump_host_file) {
        let jh = jh_raw.trim();
        if !jh.is_empty() && prompt_matches_jump_host(&joined_prompt, jh) {
            if is_otp_prompt {
                let jump_otp_file = auth_dir.join("jump_otp.txt");
                match std::fs::read(&jump_otp_file) {
                    Ok(bytes) if !bytes.is_empty() => {
                        append_askpass_trace(auth_dir, "jump_otp", &joined_prompt);
                        let mut out = std::io::stdout().lock();
                        return if out.write_all(&bytes).is_ok()
                            && out.write_all(b"\n").is_ok()
                            && out.flush().is_ok()
                        {
                            0
                        } else {
                            1
                        };
                    }
                    _ => {
                        append_askpass_trace(auth_dir, "need_jump_otp", &joined_prompt);
                        let _ = std::fs::write(
                            auth_dir.join("otp_requested.txt"),
                            joined_prompt.trim().as_bytes(),
                        );
                        return 1;
                    }
                }
            }
            let jump_pwd_file = auth_dir.join("jump_pwd.txt");
            match std::fs::read(&jump_pwd_file) {
                Ok(bytes) if !bytes.is_empty() => {
                    append_askpass_trace(auth_dir, "jump_pwd", &joined_prompt);
                    let mut out = std::io::stdout().lock();
                    return if out.write_all(&bytes).is_ok()
                        && out.write_all(b"\n").is_ok()
                        && out.flush().is_ok()
                    {
                        0
                    } else {
                        1
                    };
                }
                _ => {
                    append_askpass_trace(auth_dir, "missing_jump_pwd", &joined_prompt);
                    return 1;
                }
            }
        }
    }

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

/// Creates an askpass script and temporary secret files in an isolated directory,
/// supporting target password/OTP plus optional ProxyJump host-aware password/OTP.
pub fn create_ssh_askpass_dir_with_jump(
    pass: &str,
    otp_code: Option<&str>,
    jump: Option<AskpassJumpConfig<'_>>,
    tag: &str,
) -> Option<(std::path::PathBuf, std::path::PathBuf)> {
    let temp_dir = std::env::temp_dir();
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let seq = ASKPASS_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
    let auth_dir = temp_dir.join(format!("atermio_auth_{}_{}_{}_{}", tag, std::process::id(), ts, seq));
    if std::fs::create_dir_all(&auth_dir).is_err() {
        return None;
    }
    #[cfg(not(target_os = "windows"))]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&auth_dir, std::fs::Permissions::from_mode(0o700));
    }
    let write_secret_file = |name: &str, data: &[u8]| -> bool {
        let p = auth_dir.join(name);
        if std::fs::write(&p, data).is_err() {
            return false;
        }
        #[cfg(not(target_os = "windows"))]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600));
        }
        true
    };

    if !write_secret_file("pwd.txt", pass.as_bytes()) {
        let _ = std::fs::remove_dir_all(&auth_dir);
        return None;
    }
    let has_otp = otp_code.map(|c| !c.trim().is_empty()).unwrap_or(false);
    if let Some(code) = otp_code.filter(|c| !c.trim().is_empty()) {
        if !write_secret_file("otp.txt", code.trim().as_bytes()) {
            let _ = std::fs::remove_dir_all(&auth_dir);
            return None;
        }
    }

    let mut jump_host_clean: Option<String> = None;
    if let Some(jcfg) = jump {
        if let Some(jh) = extract_jump_host_name(jcfg.host) {
            if !write_secret_file("jump_host.txt", jh.as_bytes()) {
                let _ = std::fs::remove_dir_all(&auth_dir);
                return None;
            }
            if let Some(jp) = jcfg.password.filter(|s| !s.is_empty()) {
                if !write_secret_file("jump_pwd.txt", jp.as_bytes()) {
                    let _ = std::fs::remove_dir_all(&auth_dir);
                    return None;
                }
            }
            if let Some(jo) = jcfg.otp.map(str::trim).filter(|s| !s.is_empty()) {
                if !write_secret_file("jump_otp.txt", jo.as_bytes()) {
                    let _ = std::fs::remove_dir_all(&auth_dir);
                    return None;
                }
            }
            jump_host_clean = Some(jh);
        }
    }

    // On Windows, prefer invoking `atermio.exe` directly via `ATERMIO_ASKPASS_DIR` so
    // OpenSSH never spawns `cmd.exe` on an untrusted server prompt (eliminates CVE-2024-24576).
    #[cfg(target_os = "windows")]
    {
        if let Ok(exe_path) = std::env::current_exe() {
            let is_main_app = exe_path
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.eq_ignore_ascii_case("atermio.exe"))
                .unwrap_or(false);
            if is_main_app {
                let _ = (&has_otp, &jump_host_clean);
                return Some((exe_path, auth_dir));
            }
        }
        let script_path = auth_dir.join("askpass.cmd");
        if std::fs::write(&script_path, "@type \"%~dp0pwd.txt\"\r\n").is_err() {
            let _ = std::fs::remove_dir_all(&auth_dir);
            return None;
        }
        let _ = (&has_otp, &jump_host_clean);
        return Some((script_path, auth_dir));
    }

    #[cfg(not(target_os = "windows"))]
    {
        let otp_pattern = "*verification*|*otp*|*mfa*|*2fa*|*authenticator*|*one-time*|*\"one time\"*|*token*|*passcode*|*验证码*|*动态口令*|*二次验证*|*双因素*";
        let jump_branch = if let Some(ref jh) = jump_host_clean {
            format!(
                "case \"$PROMPT\" in\n  *@{jh}*)\n    case \"$PROMPT\" in\n      {otp_pat}) [ -f \"$(dirname \"$0\")/jump_otp.txt\" ] && cat \"$(dirname \"$0\")/jump_otp.txt\" && exit 0; exit 1 ;;\n      *) [ -f \"$(dirname \"$0\")/jump_pwd.txt\" ] && cat \"$(dirname \"$0\")/jump_pwd.txt\" && exit 0; exit 1 ;;\n    esac\n    ;;\nesac\n",
                jh = jh.replace('\'', ""),
                otp_pat = otp_pattern
            )
        } else {
            String::new()
        };
        let target_branch = if has_otp {
            format!(
                "case \"$PROMPT\" in\n  {otp_pat}) cat \"$(dirname \"$0\")/otp.txt\" ;;\n  *) cat \"$(dirname \"$0\")/pwd.txt\" ;;\nesac\n",
                otp_pat = otp_pattern
            )
        } else {
            format!(
                "case \"$PROMPT\" in\n  {otp_pat}) printf '%s' \"$*\" > \"$(dirname \"$0\")/otp_requested.txt\"; exit 1 ;;\n  *) cat \"$(dirname \"$0\")/pwd.txt\" ;;\nesac\n",
                otp_pat = otp_pattern
            )
        };
        let script_content = format!(
            "#!/bin/sh\nPROMPT=$(printf '%s' \"$*\" | tr '[:upper:]' '[:lower:]')\n{}{}",
            jump_branch, target_branch
        );
        let script_path = auth_dir.join("askpass.sh");
        if !write_secret_file("askpass.sh", script_content.as_bytes()) {
            let _ = std::fs::remove_dir_all(&auth_dir);
            return None;
        }
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o700));
        Some((script_path, auth_dir))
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
    create_ssh_askpass_dir_with_jump(pass, otp_code, None, tag)
}

/// Creates an askpass script and temporary password file in an isolated directory.
pub fn create_ssh_askpass_dir(pass: &str, tag: &str) -> Option<(std::path::PathBuf, std::path::PathBuf)> {
    create_ssh_askpass_dir_with_otp(pass, None, tag)
}

#[cfg(test)]
mod jump_askpass_tests {
    use super::*;

    #[test]
    fn extracts_jump_host_and_matches_prompts_without_cross_host_leak() {
        assert_eq!(
            extract_jump_host_name("admin@10.0.1.43:2222").as_deref(),
            Some("10.0.1.43")
        );
        assert_eq!(
            extract_jump_host_name("ops@[::1]:2200,bastion2").as_deref(),
            Some("::1")
        );
        assert!(prompt_matches_jump_host(
            "admin@10.0.1.43's password:",
            "10.0.1.43"
        ));
        assert!(prompt_matches_jump_host(
            "(admin@10.0.1.43) Verification code:",
            "10.0.1.43"
        ));
        assert!(!prompt_matches_jump_host(
            "root@10.0.2.200's password:",
            "10.0.1.43"
        ));
    }

    #[test]
    fn builds_proxy_command_for_dedicated_jump_key_and_j_flag_otherwise() {
        let mut sess = crate::remote::RemoteSessionConfig::default();
        sess.jump_host = Some("ops@10.0.1.43:2222".to_string());

        let args_default = build_proxy_jump_or_command_args(&sess, sess.jump_host.as_deref(), false);
        assert_eq!(args_default, vec!["-J", "ops@10.0.1.43:2222"]);

        sess.jump_host_auth_type = Some("key".to_string());
        sess.jump_host_key_path = Some("/tmp/jump_id_ed25519".to_string());
        let args_key = build_proxy_jump_or_command_args(&sess, sess.jump_host.as_deref(), false);
        assert_eq!(args_key.len(), 2);
        assert_eq!(args_key[0], "-o");
        assert!(args_key[1].starts_with("ProxyCommand="));
        assert!(args_key[1].contains("/tmp/jump_id_ed25519"));
        assert!(args_key[1].contains("-p 2222"));
        assert!(args_key[1].contains("ops@10.0.1.43"));
    }
}
