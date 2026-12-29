//! Session startup and shell-integration handshake (`open_local` & `open_ssh`)
//! for `UnifiedPtyManager`.

use std::time::{Duration, Instant};
use tauri::AppHandle;

use crate::remote::{self, RemoteSessionConfig};

use super::bootstrap::build_posix_bootstrap_chunks;
#[cfg(not(target_os = "windows"))]
use super::bootstrap::build_posix_hook_script;
#[cfg(target_os = "windows")]
use super::bootstrap::build_powershell_bootstrap;
use super::command_builder::build_unified_ssh_args_and_envs;
use super::output_clean::build_clean_output;
use super::protocol::{
    detect_explicit_osc133_shell_banner, detect_non_posix_raw_shell,
    extract_ssh_premature_close_detail, line_looks_like_password_prompt,
    looks_like_angle_path_prompt, looks_like_interactive_login_menu,
    looks_like_network_switch_banner, looks_like_non_posix_bootstrap_error,
    looks_like_ssh_auth_error, looks_like_strict_posix_prompt,
    should_fallback_to_switch_on_handshake_timeout,
};
use super::types::{next_canvas_epoch, ShellKind, UnifiedAltScreenEvent, UnifiedSessionInfo};
use super::{emit_unified_state_frame, UnifiedPtyManager};

/// Evaluates whether `open_ssh` should auto-answer an interactive TTY `password:` prompt
/// (emitted by older Windows 10 OpenSSH < 8.4 which ignores `SSH_ASKPASS_REQUIRE=force`).
/// Uses non-empty line count (NOT raw byte length) so `ssh.exe`'s echoed `\r\n` after password
/// submission NEVER triggers a second password write into the freshly logged-in remote shell
/// (which would both leak the password and trigger RHEL/Rocky `PackageKit-command-not-found`
/// D-Bus stalls for 5-10 seconds!).
pub(super) fn should_answer_pty_password_prompt(
    pre_ready_plain: &str,
    last_non_empty: &str,
    has_jump_pass: bool,
    has_target_pass: bool,
    pty_password_sent: u8,
    last_pty_pass_non_empty_lines: usize,
) -> (bool, usize, bool) {
    let is_pwd_line = !last_non_empty.is_empty()
        && line_looks_like_password_prompt(last_non_empty)
        && !remote::is_ssh_otp_prompt(last_non_empty);
    if !is_pwd_line {
        return (false, 0, false);
    }
    let non_empty_lines = pre_ready_plain
        .lines()
        .filter(|l| !l.trim().is_empty())
        .count();
    let max_sends: u8 = if has_jump_pass && has_target_pass {
        2
    } else if has_jump_pass || has_target_pass {
        1
    } else {
        0
    };
    let should_send = max_sends > 0
        && pty_password_sent < max_sends
        && non_empty_lines > last_pty_pass_non_empty_lines;
    // Stay in waiting-for-auth mode whenever a saved password is present (either about to be sent
    // or already sent while sshd PAM verifies it) so `password:` is NEVER misclassified as an
    // interactive login menu or fed the POSIX bootstrap script.
    let waiting_on_pwd = max_sends > 0;
    (should_send, non_empty_lines, waiting_on_pwd)
}

impl UnifiedPtyManager {
    /// Opens (or re-opens) a persistent Unified Real PTY for a local PowerShell / Bash / Zsh session.
    pub fn open_local(
        &self,
        app: AppHandle,
        session_id: String,
        initial_cwd: Option<String>,
        cols: u16,
        rows: u16,
    ) -> Result<UnifiedSessionInfo, String> {
        self.close_session(&session_id);

        let c = cols.max(40);
        let r = rows.max(12);
        let nonce = format!("{:x}", uuid::Uuid::new_v4().as_u128() & 0xFFFF_FFFF);

        #[cfg(target_os = "windows")]
        let (program, args, default_kind, extra_envs, cleanup_path, needs_stdin_bootstrap) = (
            "powershell.exe".to_string(),
            vec![
                "-NoLogo".to_string(),
                "-NoProfile".to_string(),
                "-NoExit".to_string(),
                "-ExecutionPolicy".to_string(),
                "Bypass".to_string(),
            ],
            ShellKind::PowerShell,
            Vec::<(String, String)>::new(),
            None::<std::path::PathBuf>,
            true,
        );

        #[cfg(not(target_os = "windows"))]
        let (program, args, default_kind, extra_envs, cleanup_path, needs_stdin_bootstrap) = {
            use std::os::unix::fs::PermissionsExt;

            let default_sh = if cfg!(target_os = "macos") {
                "/bin/zsh"
            } else {
                "/bin/bash"
            };
            let sh = std::env::var("SHELL").unwrap_or_else(|_| default_sh.to_string());
            let base = sh.rsplit('/').next().unwrap_or(&sh);
            let kind = match base {
                "zsh" => ShellKind::Zsh,
                "bash" => ShellKind::Bash,
                "fish" => ShellKind::Fish,
                "nu" | "nushell" => ShellKind::Nushell,
                _ => ShellKind::Sh,
            };

            let mut shell_envs: Vec<(String, String)> = Vec::new();
            let mut tmp_cleanup: Option<std::path::PathBuf> = None;
            let mut use_stdin_bootstrap = false;

            let launch_args = match kind {
                ShellKind::Nushell => vec!["--interactive".to_string()],
                ShellKind::Fish => vec!["-i".to_string()],
                ShellKind::Zsh => {
                    // Load hook at launch via a self-deleting 0700 ZDOTDIR so macOS Darwin PTY
                    // `MAX_CANON = 1024` NEVER truncates a large stdin bootstrap line, and macOS
                    // `-l -i` loads `/etc/zprofile` (`path_helper` & Homebrew PATH) automatically.
                    let zdir = std::env::temp_dir()
                        .join(format!(".ait_local_z_{}_{}", std::process::id(), nonce));
                    let setup_ok = (|| -> std::io::Result<()> {
                        std::fs::create_dir_all(&zdir)?;
                        let _ = std::fs::set_permissions(&zdir, std::fs::Permissions::from_mode(0o700));
                        let zdir_q = zdir.to_string_lossy().replace('\'', "'\\''");
                        let zshenv = concat!(
                            "_ait_zd=\"${_AIT_ORIG_ZDOTDIR:-$HOME}\"\n",
                            "[ -r \"$_ait_zd/.zshenv\" ] && . \"$_ait_zd/.zshenv\" 2>/dev/null\n",
                            "unset _ait_zd\n",
                        );
                        let zprofile = concat!(
                            "_ait_zd=\"${_AIT_ORIG_ZDOTDIR:-$HOME}\"\n",
                            "[ -r \"$_ait_zd/.zprofile\" ] && . \"$_ait_zd/.zprofile\" 2>/dev/null\n",
                            "unset _ait_zd\n",
                        );
                        let hook_body = build_posix_hook_script(&nonce, false, false, true);
                        let zshrc = format!(
                            "rm -rf '{}' 2>/dev/null\n\
if [ -n \"${{_AIT_ORIG_ZDOTDIR:-}}\" ]; then export ZDOTDIR=\"$_AIT_ORIG_ZDOTDIR\"; else unset ZDOTDIR; fi\n\
unset _AIT_ORIG_ZDOTDIR\n\
case \"${{HISTFILE:-}}\" in *\".ait_local_z_\"*|*\"/.ait_z_\"*) HISTFILE=\"${{ZDOTDIR:-$HOME}}/.zsh_history\";; esac\n\
case \"${{SHELL_SESSION_DIR:-}}\" in *\".ait_local_z_\"*|*\"/.ait_z_\"*) unset SHELL_SESSION_DIR;; esac\n\
_ait_zd=\"${{ZDOTDIR:-$HOME}}\"\n\
[ -r \"$_ait_zd/.zshrc\" ] && . \"$_ait_zd/.zshrc\" 2>/dev/null\n\
unset _ait_zd\n\
{}\n",
                            zdir_q, hook_body
                        );
                        for (fname, content) in [
                            (".zshenv", zshenv),
                            (".zprofile", zprofile),
                            (".zshrc", zshrc.as_str()),
                        ] {
                            let p = zdir.join(fname);
                            std::fs::write(&p, content.as_bytes())?;
                            let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600));
                        }
                        Ok(())
                    })()
                    .is_ok();

                    if setup_ok {
                        if let Ok(orig_zdotdir) = std::env::var("ZDOTDIR") {
                            if !orig_zdotdir.trim().is_empty() {
                                shell_envs.push(("_AIT_ORIG_ZDOTDIR".to_string(), orig_zdotdir));
                            }
                        }
                        shell_envs.push(("ZDOTDIR".to_string(), zdir.to_string_lossy().to_string()));
                        tmp_cleanup = Some(zdir);
                        if cfg!(target_os = "macos") {
                            vec!["-l".to_string(), "-i".to_string()]
                        } else {
                            vec!["-i".to_string()]
                        }
                    } else {
                        let _ = std::fs::remove_dir_all(&zdir);
                        use_stdin_bootstrap = true;
                        vec!["-i".to_string()]
                    }
                }
                ShellKind::Bash => {
                    let rc_file = std::env::temp_dir()
                        .join(format!(".ait_local_b_{}_{}.sh", std::process::id(), nonce));
                    let rc_q = rc_file.to_string_lossy().replace('\'', "'\\''");
                    let hook_body = build_posix_hook_script(&nonce, false, false, false);
                    let profile_preamble = if cfg!(target_os = "macos") {
                        "[ -r /etc/profile ] && . /etc/profile 2>/dev/null\n\
if [ -r \"$HOME/.bash_profile\" ]; then . \"$HOME/.bash_profile\" 2>/dev/null\n\
elif [ -r \"$HOME/.bash_login\" ]; then . \"$HOME/.bash_login\" 2>/dev/null\n\
elif [ -r \"$HOME/.profile\" ]; then . \"$HOME/.profile\" 2>/dev/null; fi\n"
                    } else {
                        ""
                    };
                    let rc_content = format!(
                        "rm -f '{}' 2>/dev/null\n\
{}[ -r \"$HOME/.bashrc\" ] && . \"$HOME/.bashrc\" 2>/dev/null\n\
{}\n",
                        rc_q, profile_preamble, hook_body
                    );
                    if std::fs::write(&rc_file, rc_content.as_bytes()).is_ok() {
                        let _ = std::fs::set_permissions(&rc_file, std::fs::Permissions::from_mode(0o600));
                        let rc_arg = rc_file.to_string_lossy().to_string();
                        tmp_cleanup = Some(rc_file);
                        vec!["--rcfile".to_string(), rc_arg, "-i".to_string()]
                    } else {
                        use_stdin_bootstrap = true;
                        vec!["-i".to_string()]
                    }
                }
                ShellKind::Sh | ShellKind::OscNative | ShellKind::PowerShell => {
                    let env_file = std::env::temp_dir()
                        .join(format!(".ait_local_s_{}_{}.sh", std::process::id(), nonce));
                    let env_q = env_file.to_string_lossy().replace('\'', "'\\''");
                    let hook_body = build_posix_hook_script(&nonce, false, false, false);
                    let env_content = format!(
                        "rm -f '{}' 2>/dev/null\n\
if [ -n \"${{_AIT_ORIG_ENV:-}}\" ] && [ -r \"$_AIT_ORIG_ENV\" ]; then . \"$_AIT_ORIG_ENV\" 2>/dev/null; fi\n\
unset _AIT_ORIG_ENV ENV\n\
{}\n",
                        env_q, hook_body
                    );
                    if std::fs::write(&env_file, env_content.as_bytes()).is_ok() {
                        let _ = std::fs::set_permissions(&env_file, std::fs::Permissions::from_mode(0o600));
                        if let Ok(orig_env) = std::env::var("ENV") {
                            if !orig_env.trim().is_empty() {
                                shell_envs.push(("_AIT_ORIG_ENV".to_string(), orig_env));
                            }
                        }
                        shell_envs.push(("ENV".to_string(), env_file.to_string_lossy().to_string()));
                        tmp_cleanup = Some(env_file);
                        vec!["-i".to_string()]
                    } else {
                        use_stdin_bootstrap = true;
                        vec!["-i".to_string()]
                    }
                }
            };
            (sh, launch_args, kind, shell_envs, tmp_cleanup, use_stdin_bootstrap)
        };

        let resolved_cwd = initial_cwd
            .as_deref()
            .map(str::trim)
            .filter(|d| !d.is_empty() && *d != "~" && std::path::Path::new(d).is_dir())
            .map(|s| s.to_string())
            .or_else(|| {
                // On macOS `.app` launches, `current_dir()` defaults to `/`; prefer `$HOME`.
                #[cfg(not(target_os = "windows"))]
                if let Ok(home) = std::env::var("HOME") {
                    if !home.trim().is_empty() && std::path::Path::new(&home).is_dir() {
                        return Some(home);
                    }
                }
                std::env::current_dir()
                    .ok()
                    .and_then(|p| p.to_str().map(|s| s.strip_prefix(r"\\?\").unwrap_or(s).to_string()))
            });

        let mut envs = vec![
            ("TERM".to_string(), "xterm-256color".to_string()),
            ("COLORTERM".to_string(), "truecolor".to_string()),
            ("CLICOLOR".to_string(), "1".to_string()),
            ("FORCE_COLOR".to_string(), "1".to_string()),
        ];
        envs.extend(extra_envs);

        let sess = self.spawn_unified_pty(
            app,
            session_id.clone(),
            false,
            default_kind,
            nonce.clone(),
            program,
            args,
            envs,
            resolved_cwd,
            cleanup_path,
            c,
            r,
            None,
        )?;

        // Inject in-memory shell integration bootstrap for PowerShell (or POSIX fallback if temp
        // launch file creation failed); chunked POSIX lines stay strictly below Darwin MAX_CANON=1024.
        if needs_stdin_bootstrap && !default_kind.is_native_osc133() {
            #[cfg(target_os = "windows")]
            {
                let bootstrap = build_powershell_bootstrap(&nonce);
                sess.write_raw(bootstrap.as_bytes())?;
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = sess.write_raw(b" stty -echo 2>/dev/null\r");
                std::thread::sleep(Duration::from_millis(12));
                let chunks = build_posix_bootstrap_chunks(&nonce, c, r);
                for (i, chunk) in chunks.iter().enumerate() {
                    sess.write_raw(chunk.as_bytes())?;
                    if i + 1 < chunks.len() {
                        std::thread::sleep(Duration::from_millis(12));
                    }
                }
            }
        }

        // Wait up to 8s for READY frame (or native OSC 133 prompt readiness)
        let started_wait = Instant::now();
        let deadline = started_wait + Duration::from_secs(8);
        let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
        while rt.ready_info.is_none() && rt.alive && rt.boot_error.is_none() {
            if rt.saw_native_osc133_prompt
                && (default_kind.is_native_osc133()
                    && (rt.saw_native_osc133_prompt_end
                        || started_wait.elapsed() >= Duration::from_millis(900))
                    || (!default_kind.is_native_osc133()
                        && (looks_like_non_posix_bootstrap_error(&rt.pre_ready_plain).is_some()
                            || started_wait.elapsed() >= Duration::from_millis(3500))))
            {
                let kind = detect_explicit_osc133_shell_banner(&rt.pre_ready_plain)
                    .or_else(|| looks_like_non_posix_bootstrap_error(&rt.pre_ready_plain))
                    .unwrap_or_else(|| {
                        if default_kind.is_native_osc133() {
                            default_kind
                        } else {
                            ShellKind::OscNative
                        }
                    });
                let local_host = std::env::var("HOSTNAME")
                    .or_else(|_| std::env::var("COMPUTERNAME"))
                    .unwrap_or_else(|_| "localhost".to_string());
                let local_user = std::env::var("USER")
                    .or_else(|_| std::env::var("USERNAME"))
                    .unwrap_or_default();
                let local_os = std::env::consts::OS.to_string();
                let info = rt.promote_root_to_native_osc133(
                    &session_id,
                    kind,
                    &local_host,
                    &local_user,
                    &local_os,
                    &nonce,
                    true,
                );
                let state_ev = rt.state_snapshot(&session_id);
                drop(rt);
                emit_unified_state_frame(&sess.app, &session_id, Some(state_ev), Vec::new(), None);
                return Ok(info);
            }
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                break;
            }
            let (guard, _) = sess
                .notify
                .wait_timeout(rt, rem.min(Duration::from_millis(25)))
                .unwrap_or_else(|e| e.into_inner());
            rt = guard;
        }

        if let Some(info) = rt.ready_info.clone() {
            return Ok(info);
        }
        let err = rt
            .boot_error
            .clone()
            .unwrap_or_else(|| "Local unified PTY initialization timed out".to_string());
        drop(rt);
        self.close_session(&session_id);
        Err(err)
    }

    /// Opens a persistent Unified Real PTY for an SSH session.
    /// Automatically detects Network Switches / non-POSIX appliances and returns `is_switch = true`
    /// so the caller seamlessly hands off to the independent Switch Engine.
    pub fn open_ssh(
        &self,
        app: AppHandle,
        sess_cfg: RemoteSessionConfig,
        cols: u16,
        rows: u16,
        prefer_block_stream_after_menu: bool,
    ) -> Result<UnifiedSessionInfo, String> {
        let session_id = sess_cfg.id.clone();
        self.close_session(&session_id);

        // Immediately route known switch sessions to the independent Device Engine
        if remote::is_network_device_session(&sess_cfg) || remote::is_ssh_session_switch(&session_id) {
            return Ok(UnifiedSessionInfo {
                session_id,
                cwd: "~".into(),
                hostname: sess_cfg.host.unwrap_or_default(),
                user: sess_cfg.user.unwrap_or_default(),
                os_name: "Network Switch CLI".into(),
                os_kernel: String::new(),
                welcome_banner: String::new(),
                shell_kind: "switch".into(),
                is_switch: true,
                prompt: String::new(),
            });
        }

        let c = cols.max(40);
        let r = rows.max(12);
        let nonce = format!("{:x}", uuid::Uuid::new_v4().as_u128() & 0xFFFF_FFFF);

        let open_started_at = Instant::now();
        let (program, args, envs, cleanup) = build_unified_ssh_args_and_envs(&app, &sess_cfg)?;
        let t_args_ms = open_started_at.elapsed().as_millis();
        let askpass_dir_for_otp = cleanup.clone();
        let sess = self.spawn_unified_pty(
            app.clone(),
            session_id.clone(),
            true,
            ShellKind::Bash,
            nonce.clone(),
            program,
            args,
            envs,
            None,
            cleanup,
            c,
            r,
            Some(sess_cfg.clone()),
        )?;
        let t_spawn_ms = open_started_at.elapsed().as_millis();
        let mut t_first_byte_ms: Option<u128> = None;
        let mut t_pass_sent_ms: Option<u128> = None;
        let mut t_injected_ms: Option<u128> = None;

        // Phase A: wait briefly for initial SSH handshake & remote prompt/banner (detecting auth
        // errors, switch prompts, native OSC 133 non-POSIX shells, or interactive login menus).
        // JumpServer KoKo (`JMS-*`) and ProxyJump/ProxyCommand sessions need extra handshake budget
        // while the bastion dials the downstream target host.
        let is_ephemeral_jms_token = sess_cfg
            .user
            .as_deref()
            .map(|u| u.trim().to_ascii_uppercase().starts_with("JMS-"))
            .unwrap_or(false);
        let has_hop_gateway = is_ephemeral_jms_token
            || sess_cfg.jump_host.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
            || sess_cfg.proxy_command.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false);
        let handshake_deadline = Instant::now() + Duration::from_secs(if has_hop_gateway { 20 } else { 12 });
        let mut injected = false;
        let mut injected_at: Option<Instant> = None;
        let mut last_len = 0usize;
        let mut quiet_since: Option<Instant> = None;
        let mut pty_password_sent: u8 = 0;
        let mut last_pty_pass_non_empty_lines: usize = 0;
        let fallback_target_pass = sess_cfg
            .password
            .as_deref()
            .filter(|p| !p.is_empty())
            .map(str::to_string);
        let fallback_jump_pass = sess_cfg
            .jump_host_password
            .as_deref()
            .filter(|p| !p.is_empty())
            .map(str::to_string);

        {
            let mut rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
            while rt.alive && rt.boot_error.is_none() && !rt.detected_switch && rt.ready_info.is_none() {
                if let Some(otp_prompt) = askpass_dir_for_otp
                    .as_deref()
                    .and_then(remote::read_askpass_otp_requested_prompt)
                {
                    drop(rt);
                    self.close_session(&session_id);
                    return Err(format!("SSH_2FA_REQUIRED::{}", otp_prompt));
                }
                if Instant::now() >= handshake_deadline {
                    break;
                }
                let cur_len = rt.pre_ready_plain.len();
                if cur_len > last_len {
                    if t_first_byte_ms.is_none() {
                        t_first_byte_ms = Some(open_started_at.elapsed().as_millis());
                    }
                    last_len = cur_len;
                    quiet_since = Some(Instant::now());
                }

                // If POSIX bootstrap was already injected and rejected (or timed out after 3s) on a
                // remote shell that emits native `OSC 133;A/B` (e.g. `fish` with empty greeting,
                // `nushell`, or no-`base64` Starship container), promote straight into Native OSC 133
                // Smart Block Stream instead of degrading to a non-POSIX legacy fallback!
                if injected && rt.saw_native_osc133_prompt {
                    let boot_err_kind = looks_like_non_posix_bootstrap_error(&rt.pre_ready_plain);
                    let timed_out = injected_at
                        .map(|t| t.elapsed() >= Duration::from_secs(3))
                        .unwrap_or(false);
                    if boot_err_kind.is_some() || timed_out {
                        let kind = boot_err_kind
                            .or_else(|| detect_explicit_osc133_shell_banner(&rt.pre_ready_plain))
                            .unwrap_or(ShellKind::OscNative);
                        let host_str = sess_cfg.host.clone().unwrap_or_default();
                        let user_str = sess_cfg.user.clone().unwrap_or_default();
                        let info = rt.promote_root_to_native_osc133(
                            &session_id,
                            kind,
                            &host_str,
                            &user_str,
                            "Linux",
                            &nonce,
                            false,
                        );
                        let state_ev = rt.state_snapshot(&session_id);
                        drop(rt);
                        emit_unified_state_frame(&app, &session_id, Some(state_ev), Vec::new(), None);
                        return Ok(info);
                    }
                }

                // Fast transparent fallback for non-POSIX shells that do NOT emit OSC 133
                // (`csh`/`tcsh`, `rbash`, minimal shells lacking `base64`, Windows `cmd.exe`/PS):
                // keep the live SSH PTY open in `NativeCanvas` right away instead of stalling 12s
                // or misclassifying the remote shell as a network switch!
                if injected && !rt.saw_native_osc133_prompt {
                    if let Some(os_label) = detect_non_posix_raw_shell(&rt.pre_ready_plain, true) {
                        let settled_err = quiet_since
                            .map(|t| t.elapsed() >= Duration::from_millis(180))
                            .unwrap_or(false);
                        if settled_err {
                            let host_str = sess_cfg.host.clone().unwrap_or_default();
                            let user_str = sess_cfg.user.clone().unwrap_or_default();
                            return Ok(Self::promote_locked_ssh_to_native_canvas(
                                &app,
                                rt,
                                &session_id,
                                host_str,
                                user_str,
                                os_label,
                                false,
                                false,
                            ));
                        }
                    }
                }

                if !injected && cur_len > 0 {
                    if looks_like_network_switch_banner(&rt.pre_ready_plain) {
                        rt.detected_switch = true;
                        break;
                    }
                    if let Some(auth_err) = looks_like_ssh_auth_error(&rt.pre_ready_plain) {
                        rt.boot_error = Some(auth_err);
                        break;
                    }
                    // Pre-injection detection of Windows OpenSSH (`cmd.exe` / PowerShell): skip
                    // POSIX bootstrap completely (zero syntax error noise) and open transparent
                    // live `NativeCanvas` directly on the same SSH PTY.
                    if let Some(raw_os_label) = detect_non_posix_raw_shell(&rt.pre_ready_plain, false) {
                        let settled_raw = quiet_since
                            .map(|t| t.elapsed() >= Duration::from_millis(160))
                            .unwrap_or(false);
                        if settled_raw {
                            let host_str = sess_cfg.host.clone().unwrap_or_default();
                            let user_str = sess_cfg.user.clone().unwrap_or_default();
                            return Ok(Self::promote_locked_ssh_to_native_canvas(
                                &app,
                                rt,
                                &session_id,
                                host_str,
                                user_str,
                                raw_os_label,
                                false,
                                false,
                            ));
                        }
                    }
                    // Explicit `fish` / `nushell` greeting WITH active native OSC 133 signals:
                    // skip POSIX bootstrap entirely and enter Smart Block Stream cleanly!
                    if rt.saw_native_osc133_prompt {
                        if let Some(explicit_kind) =
                            detect_explicit_osc133_shell_banner(&rt.pre_ready_plain)
                        {
                            let ready_now = rt.saw_native_osc133_prompt_end
                                || quiet_since
                                    .map(|t| t.elapsed() >= Duration::from_millis(120))
                                    .unwrap_or(false);
                            if ready_now {
                                let host_str = sess_cfg.host.clone().unwrap_or_default();
                                let user_str = sess_cfg.user.clone().unwrap_or_default();
                                let info = rt.promote_root_to_native_osc133(
                                    &session_id,
                                    explicit_kind,
                                    &host_str,
                                    &user_str,
                                    "Linux",
                                    &nonce,
                                    false,
                                );
                                let state_ev = rt.state_snapshot(&session_id);
                                drop(rt);
                                emit_unified_state_frame(&app, &session_id, Some(state_ev), Vec::new(), None);
                                return Ok(info);
                            }
                        }
                    }
                    let last_non_empty = rt
                        .pre_ready_plain
                        .lines()
                        .rev()
                        .find(|l| !l.trim().is_empty())
                        .map(str::trim)
                        .unwrap_or("");
                    if !last_non_empty.is_empty()
                        && last_non_empty.len() <= 120
                        && (last_non_empty.ends_with(':')
                            || last_non_empty.ends_with('：')
                            || last_non_empty.ends_with('?'))
                        && remote::is_ssh_otp_prompt(last_non_empty)
                        && quiet_since
                            .map(|t| t.elapsed() >= Duration::from_millis(120))
                            .unwrap_or(false)
                    {
                        let otp_prompt = last_non_empty.to_string();
                        drop(rt);
                        remote::mark_ssh_2fa_session(&session_id, true);
                        self.close_session(&session_id);
                        return Err(format!("SSH_2FA_REQUIRED::{}", otp_prompt));
                    }
                    // Compatibility fallback for older Windows 10 OpenSSH (< 8.4, e.g. 8.1p1 / 7.7p1)
                    // which ignores `SSH_ASKPASS_REQUIRE=force` inside a ConPTY and prints a direct
                    // TTY `password:` prompt instead: auto-answer ONCE per unique non-empty prompt
                    // line and stay in waiting-for-auth mode until post-auth output arrives.
                    let (should_send_pwd, non_empty_lines, waiting_on_pwd) =
                        should_answer_pty_password_prompt(
                            &rt.pre_ready_plain,
                            last_non_empty,
                            fallback_jump_pass.is_some(),
                            fallback_target_pass.is_some(),
                            pty_password_sent,
                            last_pty_pass_non_empty_lines,
                        );
                    if should_send_pwd
                        && quiet_since
                            .map(|t| t.elapsed() >= Duration::from_millis(10))
                            .unwrap_or(false)
                    {
                        let chosen_pass = if pty_password_sent == 0 && fallback_jump_pass.is_some() {
                            fallback_jump_pass.as_deref()
                        } else {
                            fallback_target_pass.as_deref()
                        };
                        if let Some(pwd) = chosen_pass {
                            pty_password_sent += 1;
                            last_pty_pass_non_empty_lines = non_empty_lines;
                            quiet_since = None;
                            if t_pass_sent_ms.is_none() {
                                t_pass_sent_ms = Some(open_started_at.elapsed().as_millis());
                            }
                            drop(rt);
                            let mut payload = pwd.as_bytes().to_vec();
                            payload.push(b'\r');
                            if let Err(e) = sess.write_raw(&payload) {
                                self.close_session(&session_id);
                                return Err(e);
                            }
                            rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                            continue;
                        }
                    }
                    if waiting_on_pwd {
                        // Still sitting on `user@host's password:` while sshd verifies the
                        // password; never misclassify this as an interactive login menu or inject
                        // POSIX bootstrap before the remote shell prompt appears.
                        let (guard, _) = sess
                            .notify
                            .wait_timeout(rt, Duration::from_millis(20))
                            .unwrap_or_else(|e| e.into_inner());
                        rt = guard;
                        continue;
                    }
                    let is_strict_shell = looks_like_strict_posix_prompt(last_non_empty)
                        || looks_like_angle_path_prompt(last_non_empty)
                        || (last_non_empty.len() <= 80
                            && (last_non_empty.ends_with('❯')
                                || last_non_empty.ends_with('➜')
                                || last_non_empty.ends_with('λ')));
                    let is_login_menu = !is_strict_shell
                        && !last_non_empty.is_empty()
                        && (rt.pre_ready_saw_tui
                            || rt.vt.in_alt_screen
                            || looks_like_interactive_login_menu(&rt.pre_ready_plain));
                    // Bastion gateway dial-out banner (e.g. JumpServer KoKo `Connecting to 10.0.2.200(root)@10.0.2.200 3.4`):
                    // never inject POSIX bootstrap prematurely while KoKo is still connecting to the downstream asset.
                    let is_bastion_connecting = !is_strict_shell
                        && (last_non_empty.to_ascii_lowercase().starts_with("connecting to ")
                            || last_non_empty.starts_with("正在连接"));
                    // Fast settle (45ms) when a genuine POSIX/custom shell prompt is already visible;
                    // 150ms when an interactive login menu is visible; 650ms when only `Last login:`
                    // or MOTD arrived so slow `.profile` scripts finish printing before we decide.
                    let required_quiet = if is_strict_shell {
                        Duration::from_millis(45)
                    } else if is_login_menu {
                        Duration::from_millis(150)
                    } else {
                        Duration::from_millis(650)
                    };
                    let settled = !is_bastion_connecting
                        && quiet_since
                            .map(|t| t.elapsed() >= required_quiet)
                            .unwrap_or(false);
                    if settled {
                        if is_login_menu {
                            // Keep the live SSH PTY open and hand control directly to the user in
                            // same-PTY `NativeCanvas` (NEVER type the POSIX bootstrap into a menu
                            // with `*)Exit`!). The user can interact with the menu natively and
                            // optionally click "Enable Smart Blocks" once at a POSIX shell prompt.
                            if sess_cfg
                                .one_time_otp
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .is_some()
                                || sess_cfg
                                    .totp_entry_id
                                    .as_deref()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .is_some()
                                || askpass_dir_for_otp
                                    .as_deref()
                                    .and_then(remote::read_askpass_trace_summary)
                                    .map(|tr| tr.contains("otp:"))
                                    .unwrap_or(false)
                            {
                                remote::mark_ssh_2fa_session(&session_id, true);
                            }
                            let host_str = sess_cfg.host.clone().unwrap_or_default();
                            let user_str = sess_cfg.user.clone().unwrap_or_default();
                            return Ok(Self::promote_locked_ssh_to_native_canvas(
                                &app,
                                rt,
                                &session_id,
                                host_str,
                                user_str,
                                "Interactive Login SSH",
                                true,
                                prefer_block_stream_after_menu,
                            ));
                        }
                        injected = true;
                        injected_at = Some(Instant::now());
                        t_injected_ms = Some(open_started_at.elapsed().as_millis());
                        drop(rt);
                        // Suppress remote PTY echo before streaming chunked bootstrap lines
                        // (<= 540 bytes each) so zero base64 characters ever leak into scrollback
                        // or welcome banners, while keeping lines strictly below Darwin/BSD MAX_CANON=1024.
                        // `stty echo` is unconditionally restored at the end of the final chunk & hook.
                        if let Err(e) = sess.write_raw(b" stty -echo 2>/dev/null\r") {
                            self.close_session(&session_id);
                            return Err(e);
                        }
                        std::thread::sleep(Duration::from_millis(6));
                        let chunks = build_posix_bootstrap_chunks(&nonce, c, r);
                        for (i, chunk) in chunks.iter().enumerate() {
                            if let Err(e) = sess.write_raw(chunk.as_bytes()) {
                                self.close_session(&session_id);
                                return Err(e);
                            }
                            if i + 1 < chunks.len() {
                                std::thread::sleep(Duration::from_millis(4));
                            }
                        }
                        rt = sess.runtime.lock().unwrap_or_else(|e| e.into_inner());
                        continue;
                    }
                }

                let (guard, _) = sess
                    .notify
                    .wait_timeout(rt, Duration::from_millis(20))
                    .unwrap_or_else(|e| e.into_inner());
                rt = guard;
            }

            if rt.detected_switch {
                // Ephemeral one-time JumpServer tokens (`JMS-*`) cannot be reconnected on a second
                // SSH session: keep the already-authenticated live PTY open inside NativeCanvas!
                if is_ephemeral_jms_token && rt.alive {
                    let host_str = sess_cfg.host.clone().unwrap_or_default();
                    let user_str = sess_cfg.user.clone().unwrap_or_default();
                    return Ok(Self::promote_locked_ssh_to_native_canvas(
                        &app,
                        rt,
                        &session_id,
                        host_str,
                        user_str,
                        "Network Switch CLI",
                        false,
                        false,
                    ));
                }
                drop(rt);
                self.close_session(&session_id);
                return Ok(UnifiedSessionInfo {
                    session_id,
                    cwd: "~".into(),
                    hostname: sess_cfg.host.unwrap_or_default(),
                    user: sess_cfg.user.unwrap_or_default(),
                    os_name: "Network Switch CLI".into(),
                    os_kernel: String::new(),
                    welcome_banner: String::new(),
                    shell_kind: "switch".into(),
                    is_switch: true,
                    prompt: String::new(),
                });
            }

            if let Some(otp_prompt) = askpass_dir_for_otp
                .as_deref()
                .and_then(remote::read_askpass_otp_requested_prompt)
            {
                drop(rt);
                remote::mark_ssh_2fa_session(&session_id, true);
                self.close_session(&session_id);
                return Err(format!("SSH_2FA_REQUIRED::{}", otp_prompt));
            }

            let has_2fa_attempt = sess_cfg
                .one_time_otp
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_some()
                || (sess_cfg.totp_auto_fill == Some(true)
                    && sess_cfg
                        .totp_entry_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .is_some());
            let askpass_trace = if has_2fa_attempt {
                askpass_dir_for_otp
                    .as_deref()
                    .and_then(remote::read_askpass_trace_summary)
            } else {
                None
            };
            let used_2fa = has_2fa_attempt
                || sess_cfg
                    .totp_entry_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .is_some()
                || askpass_trace
                    .as_deref()
                    .map(|tr| tr.contains("otp:"))
                    .unwrap_or(false);

            if let Some(err) = rt.boot_error.clone() {
                drop(rt);
                self.close_session(&session_id);
                if let Some(trace) = askpass_trace {
                    return Err(format!("{} [2FA trace: {}]", err, trace));
                }
                return Err(err);
            }

            if let Some(info) = rt.ready_info.clone() {
                if used_2fa {
                    remote::mark_ssh_2fa_session(&session_id, true);
                }
                crate::log_debug(format!(
                    "[SSH TIMING] ready host={} total={}ms args={}ms spawn={}ms first_byte={:?}ms pass_sent={:?}ms inject={:?}ms",
                    sess_cfg.host.as_deref().unwrap_or(""),
                    open_started_at.elapsed().as_millis(),
                    t_args_ms,
                    t_spawn_ms,
                    t_first_byte_ms,
                    t_pass_sent_ms,
                    t_injected_ms
                ));
                return Ok(info);
            }

            // Final rescue before deadline fallback: if the remote shell stayed alive and emitted
            // native `OSC 133` prompt markers, keep it in Smart Block Stream instead of downgrading.
            if rt.alive && rt.saw_native_osc133_prompt {
                if used_2fa {
                    remote::mark_ssh_2fa_session(&session_id, true);
                }
                let kind = looks_like_non_posix_bootstrap_error(&rt.pre_ready_plain)
                    .or_else(|| detect_explicit_osc133_shell_banner(&rt.pre_ready_plain))
                    .unwrap_or(ShellKind::OscNative);
                let host_str = sess_cfg.host.clone().unwrap_or_default();
                let user_str = sess_cfg.user.clone().unwrap_or_default();
                let info = rt.promote_root_to_native_osc133(
                    &session_id,
                    kind,
                    &host_str,
                    &user_str,
                    "Linux",
                    &nonce,
                    false,
                );
                let state_ev = rt.state_snapshot(&session_id);
                drop(rt);
                emit_unified_state_frame(&app, &session_id, Some(state_ev), Vec::new(), None);
                return Ok(info);
            }

            if !rt.alive {
                let err = looks_like_ssh_auth_error(&rt.pre_ready_plain).unwrap_or_else(|| {
                    match extract_ssh_premature_close_detail(&rt.pre_ready_plain) {
                        Some(detail) => format!(
                            "SSH connection closed before shell became ready ({})",
                            detail
                        ),
                        None => "SSH connection closed before shell became ready".to_string(),
                    }
                });
                drop(rt);
                self.close_session(&session_id);
                if let Some(trace) = askpass_trace {
                    return Err(format!("{} [2FA trace: {}]", err, trace));
                }
                return Err(err);
            }

            // Deadline reached while remote PTY is still alive: only hand off to the independent
            // Network Switch engine when the banner/prompt genuinely looks like a network appliance.
            // Otherwise keep the authenticated SSH PTY alive in transparent `NativeCanvas` mode so
            // exotic non-POSIX shells never lose their session or get misclassified as switches.
            if is_ephemeral_jms_token || !should_fallback_to_switch_on_handshake_timeout(&rt.pre_ready_plain) {
                if used_2fa {
                    remote::mark_ssh_2fa_session(&session_id, true);
                }
                let os_label = detect_non_posix_raw_shell(&rt.pre_ready_plain, injected)
                    .unwrap_or("Non-POSIX Shell (Native)");
                let host_str = sess_cfg.host.clone().unwrap_or_default();
                let user_str = sess_cfg.user.clone().unwrap_or_default();
                return Ok(Self::promote_locked_ssh_to_native_canvas(
                    &app,
                    rt,
                    &session_id,
                    host_str,
                    user_str,
                    os_label,
                    true,
                    false,
                ));
            }
        }

        // Genuine network switch / appliance prompt that did not respond to POSIX hook:
        // hand off cleanly to the independent Switch/Device engine.
        self.close_session(&session_id);
        Ok(UnifiedSessionInfo {
            session_id,
            cwd: "~".into(),
            hostname: sess_cfg.host.unwrap_or_default(),
            user: sess_cfg.user.unwrap_or_default(),
            os_name: "Network Switch CLI".into(),
            os_kernel: String::new(),
            welcome_banner: String::new(),
            shell_kind: "switch".into(),
            is_switch: true,
            prompt: String::new(),
        })
    }

    /// Promotes an already-authenticated, locked SSH `UnifiedRuntime` directly into a live
    /// same-PTY `NativeCanvas` (`xterm.js`) session, preserving the already-rendered banner/prompt
    /// without killing the SSH connection or misclassifying non-POSIX shells as network switches.
    #[allow(clippy::too_many_arguments)]
    fn promote_locked_ssh_to_native_canvas(
        app: &AppHandle,
        mut rt: std::sync::MutexGuard<'_, super::core_state::SessionRuntime>,
        session_id: &str,
        host_str: String,
        user_str: String,
        os_label: &str,
        allow_hook_inject: bool,
        auto_hook_after_menu: bool,
    ) -> UnifiedSessionInfo {
        let is_tui_screen = rt.pre_ready_saw_tui
            || rt.vt.in_alt_screen
            || rt.vt.mode_app_cursor
            || rt.vt.mode_mouse_tracking
            || rt.vt.has_inverse_video_bar();
        let seed = if is_tui_screen {
            // Preserve exact 2D cursor-addressed viewport, reverse-video highlight bars,
            // DECCKM (`?1h`) arrow-key mode, cursor visibility, and exact cursor coordinate
            // so curses/bastion menus (e.g. DAS-Security `[GateShell]`) redraw strictly in place.
            rt.vt.render_viewport_ansi()
        } else {
            let nonces = rt.all_nonces();
            let lines = rt.vt.extract_logical_lines_since(0);
            let (clean, _) = build_clean_output(&lines, &nonces, false);
            let mut linear_seed = clean.replace('\n', "\r\n");
            let cur_plain = rt.vt.current_cursor_line_plain();
            let trailing_spaces = cur_plain
                .len()
                .saturating_sub(cur_plain.trim_end_matches(' ').len());
            if trailing_spaces > 0 && !cur_plain.trim().is_empty() {
                for _ in 0..trailing_spaces {
                    linear_seed.push(' ');
                }
            }
            linear_seed
        };
        rt.hostname = host_str.clone();
        rt.user = user_str.clone();
        rt.os_name = os_label.to_string();
        if let Some(root) = rt.shell_stack.first_mut() {
            root.hostname = host_str.clone();
            root.user = user_str.clone();
            root.os_name = os_label.to_string();
        }
        rt.in_native_canvas = true;
        rt.canvas_epoch = next_canvas_epoch();
        rt.root_hook_pending = allow_hook_inject;
        rt.auto_hook_after_menu = auto_hook_after_menu;
        rt.login_menu_submitted = false;
        rt.active_cmd.used_interactive_canvas = true;
        rt.active_cmd.promoted_repl = !is_tui_screen;
        rt.active_cmd.promoted_primary_tui = is_tui_screen;
        rt.active_cmd.promoted_fullscreen_tui = is_tui_screen;
        rt.active_cmd.fullscreen_tui_drew_frame = is_tui_screen;
        rt.alt_screen_buf = seed.clone();
        rt.alt_screen_seq = if seed.is_empty() { 0 } else { 1 };
        let info = UnifiedSessionInfo {
            session_id: session_id.to_string(),
            cwd: "~".into(),
            hostname: host_str,
            user: user_str,
            os_name: os_label.to_string(),
            os_kernel: String::new(),
            welcome_banner: String::new(),
            shell_kind: "bash".into(),
            is_switch: false,
            prompt: String::new(),
        };
        rt.ready_info = Some(info.clone());
        let epoch = rt.canvas_epoch;
        let state_ev = rt.state_snapshot(session_id);
        drop(rt);
        emit_unified_state_frame(
            app,
            session_id,
            Some(state_ev),
            vec![UnifiedAltScreenEvent {
                session_id: session_id.to_string(),
                active: true,
                mode: "native".to_string(),
                allow_hook_inject,
                is_fullscreen_tui: is_tui_screen,
                canvas_epoch: epoch,
                initial_data: if seed.is_empty() { None } else { Some(seed) },
            }],
            None,
        );
        info
    }
}

#[cfg(test)]
mod session_open_tests {
    use super::should_answer_pty_password_prompt;

    #[test]
    fn pty_password_fallback_sends_once_and_never_retriggers_on_echoed_newline() {
        // 1. Initial Win10 OpenSSH 8.1p1 password prompt -> sends once
        let (send1, lines1, wait1) = should_answer_pty_password_prompt(
            "root@10.0.2.200's password:",
            "root@10.0.2.200's password:",
            false,
            true,
            0,
            0,
        );
        assert!(send1);
        assert_eq!(lines1, 1);
        assert!(wait1);

        // 2. OpenSSH echoes `\r\n` after Enter (byte length grows, non-empty line count stays 1):
        // MUST NOT send password a second time (would leak into bash / trigger PackageKit stall),
        // and MUST stay in waiting_on_pwd so it is never misclassified as an interactive login menu!
        let (send2, _, wait2) = should_answer_pty_password_prompt(
            "root@10.0.2.200's password:\n",
            "root@10.0.2.200's password:",
            false,
            true,
            1,
            lines1,
        );
        assert!(!send2);
        assert!(wait2);

        // 3. Post-auth banner & shell prompt arrives -> exits waiting_on_pwd cleanly
        let (send3, _, wait3) = should_answer_pty_password_prompt(
            "root@10.0.2.200's password:\nActivate the web console...\n[root@ks ~]#",
            "[root@ks ~]#",
            false,
            true,
            1,
            lines1,
        );
        assert!(!send3);
        assert!(!wait3);
    }
}
