use super::*;
use base64::Engine as _;
use super::bootstrap::build_posix_hook_script;

#[test]
fn parses_protocol_frames_with_cjk_base64_cwd() {
    let nonce = "a1b2c3d4";
    let cwd_b64 = base64::engine::general_purpose::STANDARD.encode("E:\\项目\\测试目录".as_bytes());
    let host_b64 = base64::engine::general_purpose::STANDARD.encode("DEV-PC".as_bytes());
    let user_b64 = base64::engine::general_purpose::STANDARD.encode("alice".as_bytes());
    let os_b64 = base64::engine::general_purpose::STANDARD.encode("Ubuntu 24.04".as_bytes());
    let kn_b64 = base64::engine::general_purpose::STANDARD.encode("6.8.0".as_bytes());

    assert_eq!(
        parse_protocol_frame("__AITM_a1b2c3d4_C__", nonce),
        Some(ProtocolFrame::CommandStart { seq: None })
    );
    assert_eq!(
        parse_protocol_frame("__AITM_a1b2c3d4_C_7__", nonce),
        Some(ProtocolFrame::CommandStart { seq: Some(7) })
    );
    assert_eq!(
        parse_protocol_frame(
            &format!("__AITM_a1b2c3d4_D_127|{}|{}|{}__", cwd_b64, host_b64, user_b64),
            nonce
        ),
        Some(ProtocolFrame::CommandEnd {
            exit_code: 127,
            cwd: "E:\\项目\\测试目录".into(),
            hostname: "DEV-PC".into(),
            user: "alice".into(),
            seq: None,
            prompt: String::new(),
        })
    );
    let prompt_b64 = base64::engine::general_purpose::STANDARD.encode("<toptst:/u1/toptst> ".as_bytes());
    assert_eq!(
        parse_protocol_frame(
            &format!("__AITM_a1b2c3d4_D_0|{}|{}|{}|42|{}__", cwd_b64, host_b64, user_b64, prompt_b64),
            nonce
        ),
        Some(ProtocolFrame::CommandEnd {
            exit_code: 0,
            cwd: "E:\\项目\\测试目录".into(),
            hostname: "DEV-PC".into(),
            user: "alice".into(),
            seq: Some(42),
            prompt: "<toptst:/u1/toptst>".into(),
        })
    );
    assert_eq!(
        parse_protocol_frame(
            &format!(
                "__AITM_a1b2c3d4_READY_{}|{}|{}|{}|{}|zsh|{}__",
                cwd_b64, host_b64, user_b64, os_b64, kn_b64, prompt_b64
            ),
            nonce
        ),
        Some(ProtocolFrame::Ready {
            cwd: "E:\\项目\\测试目录".into(),
            hostname: "DEV-PC".into(),
            user: "alice".into(),
            os_name: "Ubuntu 24.04".into(),
            os_kernel: "6.8.0".into(),
            shell_kind: ShellKind::Zsh,
            prompt: "<toptst:/u1/toptst>".into(),
        })
    );
    assert!(
        parse_protocol_frame("__AITM_deadbeef_C__", nonce).is_none()
    );

    // Compact D frame omitting static host/user and unchanged prompt parses cleanly
    assert_eq!(
        parse_protocol_frame(
            &format!("__AITM_a1b2c3d4_D_0|{}|||9|__", cwd_b64),
            nonce
        ),
        Some(ProtocolFrame::CommandEnd {
            exit_code: 0,
            cwd: "E:\\项目\\测试目录".into(),
            hostname: String::new(),
            user: String::new(),
            seq: Some(9),
            prompt: String::new(),
        })
    );

    // Multi-row hard-wrapped D frame reassembly & clean output stripping
    let wrapped_full = format!(
        "__AITM_a1b2c3d4_D_0|{}|||42|{}__",
        cwd_b64, prompt_b64
    );
    let mid = wrapped_full.len() / 2;
    let wrapped_lines = vec![
        LogicalLine {
            start_abs_row: 1,
            end_abs_row: 1,
            plain: "Complete!".into(),
            colored: "Complete!".into(),
        },
        LogicalLine {
            start_abs_row: 2,
            end_abs_row: 2,
            plain: wrapped_full[..mid].into(),
            colored: wrapped_full[..mid].into(),
        },
        LogicalLine {
            start_abs_row: 3,
            end_abs_row: 3,
            plain: wrapped_full[mid..].into(),
            colored: wrapped_full[mid..].into(),
        },
    ];
    let (reassembled, end_idx) =
        reader_loop::try_parse_protocol_frame_window(&wrapped_lines, 1, nonce)
            .expect("multi-row wrapped D frame must reassemble cleanly");
    assert_eq!(end_idx, 2);
    assert_eq!(
        reassembled,
        ProtocolFrame::CommandEnd {
            exit_code: 0,
            cwd: "E:\\项目\\测试目录".into(),
            hostname: String::new(),
            user: String::new(),
            seq: Some(42),
            prompt: "<toptst:/u1/toptst>".into(),
        }
    );
    let (cleaned_wrapped, _) = build_clean_output(&wrapped_lines, &[nonce.to_string()], true);
    assert_eq!(cleaned_wrapped, "Complete!");
}

#[test]
fn vt_grid_handles_alt_screen_across_fragmented_chunks() {
    let mut vt = VtGrid::new(80, 24);
    let r1 = vt.feed("hello\r\n\x1b[?104");
    assert!(r1.alt_screen_transitions.is_empty());
    assert!(!vt.in_alt_screen);

    let r2 = vt.feed("9hINSIDE_VIM\x1b[?1049lworld\r\n");
    assert_eq!(r2.alt_screen_transitions, vec![true, false]);
    assert!(!vt.in_alt_screen);

    let lines = vt.extract_logical_lines_since(0);
    let joined: String = lines.iter().map(|l| l.plain.as_str()).collect::<Vec<_>>().join("|");
    assert!(joined.contains("hello"));
    assert!(joined.contains("world"));
    assert!(!joined.contains("INSIDE_VIM"));
}

#[test]
fn vt_grid_handles_cr_progress_and_soft_wrap_rejoin() {
    let mut vt = VtGrid::new(20, 10);
    vt.feed("Downloading 20%\rDownloading 100%\r\n");
    vt.feed("0123456789abcdefghijKLMNOP\r\n");
    let lines = vt.extract_logical_lines_since(0);
    assert_eq!(lines[0].plain, "Downloading 100%");
    assert_eq!(lines[1].plain, "0123456789abcdefghijKLMNOP");
}

#[test]
fn vt_grid_parses_native_osc_133_and_osc_7() {
    let mut vt = VtGrid::new(80, 24);
    let res = vt.feed("\x1b]133;A\x07\x1b]7;file://host/var/log%20dir\x07\x1b]133;C\x07ok\r\n\x1b]133;D;42\x07");
    assert_eq!(
        res.osc_signals,
        vec![
            OscNativeSignal::PromptStart,
            OscNativeSignal::Cwd("/var/log dir".into()),
            OscNativeSignal::CommandStart,
            OscNativeSignal::CommandEnd(42),
        ]
    );
}

#[test]
fn switch_classifier_distinguishes_switches_from_linux() {
    assert!(looks_like_network_switch_banner("Warning: Huawei VRP\n<Core-SW-01>"));
    assert!(looks_like_network_switch_banner("New H3C Technologies\n[H3C-Core]"));
    assert!(looks_like_network_switch_banner("\n<SwitchA>"));
    assert!(!looks_like_network_switch_banner("Welcome to Ubuntu 24.04 LTS\n[root@web01 ~]# "));
    assert!(!looks_like_network_switch_banner("Last login: Mon Dec 1\nubuntu@ip-10-0-0-1:~$ "));

    // Interactive `.profile` / ERP / bastion login menus (e.g. TIPTOP `*)Exit [1]:`) MUST be
    // detected so SSH login enters NativeCanvas instead of typing bootstrap into `*)Exit`!
    assert!(looks_like_interactive_login_menu(
        "Last login: Sat Dec  5 17:00:37 2026 from 10.0.101.12\n\nPlease Select (1)正式區:topprd (2)測試區:toptst (3)標準區:topstd (4)Patch:toppth *)Exit [1]:"
    ));
    assert!(looks_like_interactive_login_menu("请选择要登录的环境 [1-3]："));
    assert!(looks_like_interactive_login_menu("Enter ORACLE_SID [orcl]: "));
    assert!(looks_like_interactive_login_menu("Verification code: "));
    // Normal POSIX prompts and plain `Last login:` banners must NOT trigger login-menu mode
    assert!(!looks_like_interactive_login_menu("Last login: Sat Dec  5 17:00:37 2026 from 10.0.101.12\n[root@ks ~]# "));
    assert!(!looks_like_interactive_login_menu("Welcome to Ubuntu 24.04 LTS\nubuntu@web01:~$ "));
    assert!(!looks_like_interactive_login_menu("Last login: Sat Dec  5 17:00:37 2026 from 10.0.101.12"));
}

#[test]
fn password_prompt_hint_detects_bilingual_prompts() {
    assert!(line_looks_like_password_prompt("[sudo] password for root: "));
    assert!(line_looks_like_password_prompt("请输入密码："));
    assert!(line_looks_like_password_prompt("Enter API Key: "));
    assert!(!line_looks_like_password_prompt("Total memory: 16GB"));
    assert!(!line_looks_like_password_prompt("Enter name: "));
}

#[test]
fn vt_grid_clear_screen_preserves_monotonic_abs_rows() {
    let mut vt = VtGrid::new(80, 24);
    vt.feed("line1\r\nline2\r\n\r\n\r\n");
    let before_clear = vt.abs_cursor_row();
    assert!(before_clear >= 4);
    vt.feed("\x1b[2J\x1b[H");
    let after_clear = vt.abs_cursor_row();
    assert!(after_clear > before_clear, "abs_cursor_row must not regress after CSI 2 J");
    vt.feed("__AITM_dead1234_D_0|||__\r\n");
    let lines = vt.extract_logical_lines_since(after_clear);
    assert!(lines.iter().any(|l| parse_protocol_frame(&l.plain, "dead1234").is_some()));
}

#[test]
fn launcher_rewriter_and_native_canvas_classifier_work() {
    let nonce = "cafebabe";
    let loader = build_nested_posix_loader_cmd(nonce, 120, 36, true);
    // Critical quoting safety invariant for both Linux Bash/Zsh AND Windows PowerShell:
    assert!(!loader.contains('$'), "loader must not contain `$` to prevent outer double-quote expansion");
    assert!(!loader.contains('"'), "loader must not contain double quotes");
    assert!(loader.contains("exec bash --rcfile /tmp/.ait_r_"), "loader must launch single exec bash --rcfile with self-deleting 0600 hook");

    // Hook script must prioritize `id -un` over `$USER` so non-login `su` reports `root`,
    // and stay 100% strict POSIX `sh`-parseable (no `${BASH_VERSINFO[0]}` or bare Zsh array syntax)
    // so Alpine/BusyBox `ash` and Debian `dash` containers execute it cleanly.
    let hook = build_posix_hook_script(nonce, true, true, false);
    assert!(hook.contains("$(id -un 2>/dev/null||printf '%s' \"${USER:-}\")"));
    assert!(!hook.contains("BASH_VERSINFO["), "must not contain bash array syntax that breaks BusyBox ash/dash");
    assert!(loader.contains("ENV=/tmp/.ait_r_"), "loader must support Alpine/BusyBox POSIX sh via ENV");

    // Deferred NativeCanvas telnet guards (zero screen jump on missing command / Connection refused / Trying...)
    assert!(should_abort_pending_native_canvas("bash: telnet: command not found...\nInstall package 'telnet'? [N/y]"));
    assert!(should_abort_pending_native_canvas("Trying 10.0.0.1...\ntelnet: Unable to connect to remote host: Connection refused"));
    assert!(!should_promote_telnet_native_canvas("Trying 10.0.0.1...\n"));
    assert!(should_promote_telnet_native_canvas("Trying 10.0.0.28...\nConnected to 10.0.0.28.\nEscape character is '^]'.\n"));
    assert!(should_promote_telnet_native_canvas("**** Copyright New H3C ****\nlogin: "));

    // Zero command-name whitelist for ALL TUIs & line-oriented REPLs: `telnet`, `mysql`, `sqlplus`,
    // `python3`, `redis-cli`, `top`, `claude`, `watch` all launch as `LauncherPlan::Normal` and
    // promote dynamically at runtime via CSI VT signals or idle-cursor REPL prompt detection!
    for cmd in [
        "telnet 10.0.0.28",
        "mysql -u root -p",
        "sqlplus / as sysdba",
        "python3",
        "python3 app.py",
        "redis-cli ping",
        "redis-cli -h 127.0.0.1",
        "top",
        "watch df -h",
    ] {
        assert_eq!(
            classify_and_rewrite_command(cmd, ShellKind::Bash, nonce, 120, 36),
            LauncherPlan::Normal,
            "expected Normal (zero whitelist) for `{}`",
            cmd
        );
    }
    assert_eq!(
        classify_and_rewrite_command("claude", ShellKind::PowerShell, nonce, 120, 36),
        LauncherPlan::Normal
    );

    // Protocol-standard Primary-Buffer TUI detection unit tests:
    // 1. Linux procps-ng `top` emits CSI ?1h + ?25l + H + 2J
    let mut vt_top = VtGrid::new(120, 30);
    let res_top = vt_top.feed("\x1b[?1h\x1b=\x1b[?25l\x1b[H\x1b[2Jtop - 19:20:05");
    assert!(res_top.tui_signals.app_cursor_keys);
    assert!(res_top.tui_signals.hidden_cursor_clear_screen);
    assert!(should_promote_primary_tui(&res_top.tui_signals, "top", 5));
    assert!(!should_promote_primary_tui(&res_top.tui_signals, "clear", 5));

    // 2. Claude Code / Ink / Codex / Gemini emit ?2026h, ?2004h, ?1004h, or Kitty `>1u`
    let mut vt_claude = VtGrid::new(120, 30);
    let res_sync = vt_claude.feed("\x1b[?2026h\x1b[?25lAccessing workspace:");
    assert!(res_sync.tui_signals.sync_output);
    assert!(should_promote_primary_tui(&res_sync.tui_signals, "claude", 10));

    let mut vt_bp = VtGrid::new(120, 30);
    let res_bp = vt_bp.feed("\x1b[?2004h\x1b[>1u");
    assert!(res_bp.tui_signals.bracketed_paste);
    assert!(res_bp.tui_signals.kitty_keyboard);
    assert!(should_promote_primary_tui(&res_bp.tui_signals, "codex", 10));

    // 3. ConPTY 2D cursor takeover above output_start_abs_row (e.g. Claude/top on Windows ConPTY)
    let mut vt_conpty = VtGrid::new(120, 30);
    vt_conpty.feed("line0\r\nline1\r\nline2\r\nline3\r\nline4\r\nline5\r\n");
    let start_row = vt_conpty.abs_cursor_row();
    let res_jump = vt_conpty.feed("\x1b[?25l\x1b[2;1HAccessing workspace:");
    assert!(should_promote_primary_tui(&res_jump.tui_signals, "claude", start_row));

    // 3b. ConPTY `top` on a fresh SSH tab (`output_start_abs_row = 1`) where ConPTY strips `?1h` and omits `2J`
    let mut vt_fresh_top = VtGrid::new(120, 30);
    let res_fresh = vt_fresh_top.feed("\x1b[?25l\x1b[Htop - 20:36:28 up 1 day");
    assert!(res_fresh.tui_signals.hidden_cursor_home_draw);
    assert!(should_promote_primary_tui(&res_fresh.tui_signals, "top", 1));
    assert!(!should_promote_primary_tui(&res_fresh.tui_signals, "Clear-Host", 1));
    // Repeated frame at row 0 still reports min_repositioned_abs_row = Some(0)
    let res_fresh_2 = vt_fresh_top.feed("\x1b[1;1Htop - 20:36:31 up 1 day");
    assert_eq!(res_fresh_2.tui_signals.min_repositioned_abs_row, Some(0));

    // 4. Normal linear commands & progress bars (curl `\r`, docker pull `CSI 2A` within own output) MUST NOT promote
    let mut vt_prog = VtGrid::new(120, 30);
    vt_prog.feed("cmd\r\n");
    let cmd_start = vt_prog.abs_cursor_row();
    vt_prog.feed("layer1: 10%\r\nlayer2: 20%\r\nlayer3: 30%\r\n");
    let res_prog = vt_prog.feed("\x1b[2A\x1b[2Klayer1: 99%\r\n");
    assert!(!should_promote_primary_tui(&res_prog.tui_signals, "docker pull alpine", cmd_start));

    // 5. DSR `CSI 6n` cursor position query detection
    let mut vt_dsr = VtGrid::new(120, 30);
    let res_dsr = vt_dsr.feed("hello\x1b[6n");
    assert!(res_dsr.tui_signals.dsr_cursor_pos_requested);

    // 6. PowerShell pre-clear ordering: `[Console]::Clear()` MUST precede `__ait_c;`
    let ps_wire = build_wire_command(ShellKind::PowerShell, "node", None, false, true);
    assert_eq!(ps_wire, "[Console]::Clear(); __ait_c; node\r");

    // 7. PowerShell Clear-Host (`CSI 1;1H` without `CSI 2J`) reports dirty_row_range on row 0/1
    let mut vt_ch = VtGrid::new(80, 24);
    vt_ch.feed("r0\r\nr1\r\nr2\r\nr3\r\nr4\r\nr5\r\n");
    let prev_scan = vt_ch.abs_cursor_row() + 1;
    let res_ch = vt_ch.feed("\x1b[1;1H   \x1b[2;1H__AITM_cafebabe_D_0|||__\r\n");
    let (dlo, dhi) = res_ch.dirty_row_range.expect("expected dirty_row_range");
    assert!(dlo < prev_scan && dhi < prev_scan);
    let recovered = vt_ch.extract_logical_lines_since(dlo);
    assert!(recovered.iter().any(|l| parse_protocol_frame(&l.plain, "cafebabe").is_some()));

    // Nested Zsh loader invariants (single base64 copy, zero `$`/`"`, launches real `zsh -i` via ZDOTDIR)
    let zsh_loader = build_nested_zsh_loader_cmd(nonce, 120, 36);
    assert!(!zsh_loader.contains('$'), "zsh loader must not contain `$`");
    assert!(!zsh_loader.contains('"'), "zsh loader must not contain double quotes");
    assert!(zsh_loader.contains("ZDOTDIR=/tmp/.ait_z_cafebabe exec zsh -i"));
    assert!(zsh_loader.len() < 3900, "zsh loader must stay under Linux N_TTY_BUF_SIZE=4096 (got {})", zsh_loader.len());
    match classify_and_rewrite_command("zsh", ShellKind::Bash, nonce, 120, 36) {
        LauncherPlan::HookedNested { rewritten, .. } => {
            assert!(rewritten.contains("ZDOTDIR=/tmp/.ait_z_"));
            assert!(rewritten.contains("exec zsh -i"));
        }
        other => panic!("expected HookedNested for bare zsh, got {:?}", other),
    }
    match classify_and_rewrite_command("docker exec -it dev zsh", ShellKind::Bash, nonce, 120, 36) {
        LauncherPlan::HookedNested { rewritten, .. } => {
            assert!(rewritten.starts_with("docker exec -it dev sh -c \""));
            assert!(rewritten.contains("exec zsh -i"));
        }
        other => panic!("expected HookedNested for docker exec zsh, got {:?}", other),
    }

    // Ephemeral VtGrid with ignore_alt_mode renders Alt-Screen (`less`/`vim`) content cleanly
    let mut alt_vt = VtGrid::new(80, 24);
    alt_vt.ignore_alt_mode = true;
    alt_vt.feed("\x1b[?1049h\x1b[H\x1b[2JLINE_119\r\nLINE_120\r\n");
    let rendered: String = alt_vt
        .extract_logical_lines_since(0)
        .into_iter()
        .map(|l| l.plain)
        .collect::<Vec<_>>()
        .join("\n");
    assert!(rendered.contains("LINE_120"), "rendered={}", rendered);

    // Hooked nested launchers (su, sudo, ssh from Linux AND PowerShell, docker/kubectl, bare bash)
    match classify_and_rewrite_command("su", ShellKind::Bash, nonce, 120, 36) {
        LauncherPlan::HookedNested { rewritten, allow_raw_fallback, .. } => {
            assert!(rewritten.starts_with("su -c \"stty cols 120 rows 36"));
            assert!(!allow_raw_fallback);
        }
        other => panic!("expected HookedNested for su, got {:?}", other),
    }
    match classify_and_rewrite_command("su - root", ShellKind::Bash, nonce, 120, 36) {
        LauncherPlan::HookedNested { rewritten, .. } => {
            assert!(rewritten.starts_with("su -c \""));
            assert!(rewritten.ends_with("\" - root"));
        }
        other => panic!("expected HookedNested for su - root, got {:?}", other),
    }
    match classify_and_rewrite_command("sudo -i", ShellKind::Bash, nonce, 120, 36) {
        LauncherPlan::HookedNested { rewritten, allow_raw_fallback, .. } => {
            assert!(rewritten.starts_with("sudo sh -c \""));
            assert!(allow_raw_fallback);
        }
        other => panic!("expected HookedNested for sudo -i, got {:?}", other),
    }
    match classify_and_rewrite_command("ssh root@10.0.2.19", ShellKind::PowerShell, nonce, 120, 36) {
        LauncherPlan::HookedNested { rewritten, allow_raw_fallback, .. } => {
            assert!(rewritten.starts_with("ssh -t root@10.0.2.19 \""));
            assert!(allow_raw_fallback);
        }
        other => panic!("expected HookedNested for PowerShell ssh, got {:?}", other),
    }
    match classify_and_rewrite_command("docker exec -it nginx bash", ShellKind::Bash, nonce, 120, 36) {
        LauncherPlan::HookedNested { rewritten, .. } => {
            assert!(rewritten.starts_with("docker exec -it nginx sh -c \""));
        }
        other => panic!("expected HookedNested for docker exec, got {:?}", other),
    }
    match classify_and_rewrite_command("bash", ShellKind::Bash, nonce, 120, 36) {
        LauncherPlan::HookedNested { rewritten, .. } => {
            assert!(rewritten.starts_with("sh -c \""));
        }
        other => panic!("expected HookedNested for bare bash, got {:?}", other),
    }

    // Non-nested / one-shot commands must remain Normal
    assert_eq!(
        classify_and_rewrite_command("ssh root@10.0.2.19 uptime", ShellKind::Bash, nonce, 120, 36),
        LauncherPlan::Normal
    );
    assert_eq!(
        classify_and_rewrite_command("su -c id", ShellKind::Bash, nonce, 120, 36),
        LauncherPlan::Normal
    );
    assert_eq!(
        classify_and_rewrite_command("ping www.baidu.com", ShellKind::Bash, nonce, 120, 36),
        LauncherPlan::Normal
    );
    assert_eq!(
        classify_and_rewrite_command("vim /etc/hosts", ShellKind::Bash, nonce, 120, 36),
        LauncherPlan::Normal
    );

    // NativeCanvas protocol noise stripping (both legacy `_C__` and monotonic `_C_<seq>__`) & ESC c alt-screen reset
    assert_eq!(
        strip_native_canvas_protocol_noise(" __ait_c; telnet 10.0.0.28\r\n__AITM_4aecafe5_C__\r\nTrying 10.0.0.28...\r\n", true),
        "Trying 10.0.0.28...\r\n"
    );
    assert_eq!(
        strip_native_canvas_protocol_noise(" __ait_c; python\r\n__AITM_4aecafe5_C_12__\r\nPython 3.11.0\r\n>>> ", true),
        "Python 3.11.0\r\n>>> "
    );
    assert_eq!(
        strip_native_canvas_protocol_noise("Trying 10.0.0.28...\r\n__AITM_4aecafe5_D_1|a|b|c__\r\n", false),
        "Trying 10.0.0.28..."
    );

    // ConPTY `C`-coalescing recovery: strong primary-buffer TUI signals (like `top`) pass
    // `has_unambiguous_primary_tui_signal`, while Bash 5.1 readline `?2004h` and `clear` do not.
    let mut vt_pending_top = VtGrid::new(120, 36);
    let r_ptop = vt_pending_top.feed("\x1b[?25l\x1b[1;1Htop - 21:00:00 up 1 day");
    assert!(has_unambiguous_primary_tui_signal(&r_ptop.tui_signals, "top"));
    assert!(!has_unambiguous_primary_tui_signal(&r_ptop.tui_signals, "clear"));

    let mut vt_bp = VtGrid::new(120, 36);
    let r_bp = vt_bp.feed("\x1b[?2004h");
    assert!(!has_unambiguous_primary_tui_signal(&r_bp.tui_signals, "ls"));
    assert!(!should_promote_primary_tui(&r_bp.tui_signals, "mysql", 0));

    // Bare `libedit` smkx (`CSI ?1h`) without 2D cursor/hidden-cursor signals also stays a REPL
    let mut vt_libedit = VtGrid::new(120, 36);
    let r_le = vt_libedit.feed("\x1b[?1h\x1b=mysql> ");
    assert!(!has_unambiguous_primary_tui_signal(&r_le.tui_signals, "mysql"));
    assert!(!should_promote_primary_tui(&r_le.tui_signals, "mysql", 0));

    // Bash 4.4+/5.x hook emits monotonic sequenced `C` markers via `PS0`
    let bash_hook = build_posix_hook_script(nonce, false, false, true);
    assert!(bash_hook.contains("shopt -s promptvars"));
    assert!(bash_hook.contains(&format!("PS0='\\n__AITM_{}_C_${{__ait_c_next}}__\\n'", nonce)));

    // Nested loader must stay compact (< 2400 bytes, well under Linux N_TTY_BUF_SIZE = 4096)
    // AND restore `/dev/tty` job control via `script -q -c` when `su -c` detaches controlling TTY
    let compact_loader = build_nested_posix_loader_cmd(nonce, 120, 36, false);
    assert!(
        compact_loader.contains("(: </dev/tty)") && compact_loader.contains("exec script -q -c"),
        "nested loader must re-attach PTY job control when /dev/tty is absent"
    );
    assert!(
        compact_loader.len() < 2400,
        "nested loader unexpectedly large: {} bytes",
        compact_loader.len()
    );

    // Zero-whitelist runtime idle-cursor classification (REPLs vs inline prompts vs progress/streaming)
    for repl in [
        "SQL> ",
        "RMAN> ",
        "LSNRCTL> ",
        "mysql> ",
        "MariaDB [(none)]> ",
        "postgres=# ",
        "gsql=> ",
        "db2 => ",
        "127.0.0.1:6379> ",
        "sqlite> ",
        ">>> ",
        "> ",
        "(gdb) ",
        "In [1]: ",
        "custom-erp-cli> ",
        "<H3C>",
    ] {
        assert_eq!(
            classify_idle_cursor_line(repl, ""),
            IdleCursorKind::ReplPrompt,
            "expected ReplPrompt for `{}`",
            repl
        );
    }
    assert_eq!(
        classify_idle_cursor_line("Username: ", "Connected to 10.0.0.28.\nEscape character is '^]'.\n"),
        IdleCursorKind::ReplPrompt
    );
    for inline_prompt in [
        "Password: ",
        "[sudo] password for root: ",
        "Is this ok [y/d/N]: ",
        "Do you want to continue? [Y/n] ",
        "Are you sure you want to continue connecting (yes/no)? ",
        "Enter name: ",
        "Command (m for help): ",
    ] {
        assert_eq!(
            classify_idle_cursor_line(inline_prompt, ""),
            IdleCursorKind::InlineInputPrompt,
            "expected InlineInputPrompt for `{}`",
            inline_prompt
        );
    }
    for streaming in [
        "",
        "   ",
        "########## 42.3%",
        "12.5 MB/s ETA 0:10",
        "Compiling core... ",
        "</div>",
        "<html lang=\"en\">",
        "This is a long prose log line pointing ->",
        "The following packages were automatically installed and are no longer required:",
        "The following NEW packages will be installed:",
        "Suggested packages:",
        "Processing triggers for libc-bin (2.39-0ubuntu8.4):",
        "E: Unable to fetch some archives, maybe run apt-get update or try with --fix-missing?",
        "E: Failed to fetch http://cn.archive.ubuntu.com/ubuntu/pool/main/x/xorriso.deb  Cannot initiate the connection to cn.archive.ubuntu.com:80 (2403:2c80:5::6). - connect (101: Network is unreachable)",
        "[Working]",
        "[Waiting for headers]",
        "[Connecting to cn.archive.ubuntu.com]",
        "Get:5 http://security.ubuntu.com/ubuntu noble-security InRelease [126 kB]",
    ] {
        assert_eq!(
            classify_idle_cursor_line(streaming, ""),
            IdleCursorKind::Streaming,
            "expected Streaming for `{}`",
            streaming
        );
    }
    // `current_cursor_line_plain` preserves exact trailing space for cursor-aligned NativeCanvas seeding
    let mut vt_sql = VtGrid::new(80, 24);
    vt_sql.feed("Connected to Oracle\r\nSQL> ");
    assert_eq!(vt_sql.current_cursor_line_plain(), "SQL> ");
    // ConPTY REPL resize-repaint guard drops full-viewport history dumps & CSI r;cH cursor jumps
    // but never drops real REPL output or authenticated `__AITM_` markers
    assert!(is_conpty_repl_resize_repaint("\x1b[?25l\x1b[1;1H tail -n 150 ~/.bash_history\r\nSQL> "));
    assert!(is_conpty_repl_resize_repaint("\x1b[Hdf -h\r\n"));
    assert!(is_conpty_repl_resize_repaint("\x1b[12;7Hmysql> "));
    assert!(is_conpty_repl_resize_repaint("\x1b[2Jmysql> "));
    assert!(!is_conpty_repl_resize_repaint("SQL> SELECT 1 FROM dual;\r\n"));
    assert!(!is_conpty_repl_resize_repaint("mysql> SHOW DATABASES;\r\n"));
    assert!(!is_conpty_repl_resize_repaint("\x1b[1;1H__AITM_cafebabe_D_0|a|b|c|1__\r\n"));
    // Nested loader restores `erase '^?'` before `script` captures termios so `/u1/usr/oracle/.profile` never leaves `^H`
    assert!(compact_loader.contains("erase '^?'"));

    // Primary-buffer 2D TUI (`top`) multi-frame suppression preserves post-TUI output only
    let mut vt_top = VtGrid::new(80, 10);
    vt_top.feed("\x1b[?25l\x1b[H\x1b[2Jtop - 21:00:01\r\nTasks: 100\r\n");
    let mut suppress_until = vt_top.max_populated_abs_row() + 1;
    vt_top.feed("\x1b[?25l\x1b[H\x1b[2Jtop - 21:00:04\r\nTasks: 101\r\n");
    suppress_until = suppress_until.max(vt_top.max_populated_abs_row() + 1);
    vt_top.feed("\x1b[10;1H\x1b[?1l\x1b>\x1b[?25h\x1b[K\r\n");
    suppress_until = suppress_until.max(vt_top.max_populated_abs_row() + 1);
    let d_start = vt_top.abs_cursor_row();
    vt_top.feed("__AITM_cafebabe_D_0|||1__\r\n");
    let top_out: Vec<LogicalLine> = vt_top
        .extract_logical_lines_since(suppress_until)
        .into_iter()
        .filter(|row| row.end_abs_row < d_start)
        .collect();
    assert!(top_out.is_empty(), "expected zero stacked top frames on exit, got {:?}", top_out.len());

    // ConPTY stale resize-repaint stripping keeps only the clean SIGWINCH full-screen redraw
    assert_eq!(
        slice_from_fullscreen_redraw("stty size\r\n28 113\r\n\x1b[H\x1b[2Jtop - 22:15:00"),
        Some("\x1b[H\x1b[2Jtop - 22:15:00")
    );
    assert_eq!(slice_from_fullscreen_redraw("stty size\r\n28 113\r\n"), None);

    let mut vt = VtGrid::new(80, 24);
    vt.feed("\x1b[?1049hALT");
    assert!(vt.in_alt_screen);
    let ris = vt.feed("\x1bcPRIMARY");
    assert!(!vt.in_alt_screen);
    assert_eq!(ris.alt_screen_transitions, vec![false]);

    // Coalesced ConPTY pre-`C` wrapped command echo (`CSI 5;1H` + Bash 5.1 `?2004h`) + `curl -#`
    // progress bar MUST NOT falsely promote `curl -#` into NativeCanvas.
    let mut vt_curl = VtGrid::new(120, 36);
    vt_curl.feed("\r\n\r\n\r\n\r\n\r\n");
    let coalesced_curl = format!(
        "\x1b[?2004h\x1b[5;1H __ait_c; curl -# -L -o /tmp/a.img https://example.com/a.img\r\n__AITM_{}_C_1__\r\n\x1b[?25l\x1b[8;1H####  12.3%\x1b[?25h",
        nonce
    );
    let (pre_c, post_c) = split_at_c_marker(&coalesced_curl, nonce).expect("expected C split");
    vt_curl.feed(pre_c);
    vt_curl.clear_pending_home_draw();
    let output_start = vt_curl.abs_cursor_row();
    let post_curl_res = vt_curl.feed(post_c);
    assert!(
        !should_promote_primary_tui(&post_curl_res.tui_signals, "curl -# -L -o /tmp/a.img https://example.com/a.img", output_start),
        "curl -# with coalesced pre-C echo must stay in Block Stream"
    );

    // Coalesced `C` marker followed immediately by `top` still promotes cleanly on the first chunk
    let mut vt_coalesced_top = VtGrid::new(120, 36);
    let coalesced_top = format!(
        "\x1b[1;1H __ait_c; top\r\n__AITM_{}_C_2__\r\n\x1b[?25l\x1b[1;1Htop - 23:55:00 up 1 day\r\nTasks: 120\r\n%Cpu(s): 1.0",
        nonce
    );
    let (pre_t, post_t) = split_at_c_marker(&coalesced_top, nonce).expect("expected top C split");
    vt_coalesced_top.feed(pre_t);
    vt_coalesced_top.clear_pending_home_draw();
    let top_start = vt_coalesced_top.abs_cursor_row();
    let post_top_res = vt_coalesced_top.feed(post_t);
    assert!(
        should_promote_primary_tui(&post_top_res.tui_signals, "top", top_start),
        "coalesced C + top must still promote to NativeCanvas"
    );

    // ConPTY temporary cursor-blink on row 0 (`\x1b[?25l\x1b[1;1H#### 10%\x1b[?25h`) must NOT
    // set `hidden_cursor_home_draw` or promote a progress bar sitting on row 0.
    let mut vt_row0_blink = VtGrid::new(120, 36);
    let r_blink = vt_row0_blink.feed("\x1b[?25l\x1b[1;1H####  10.0%\x1b[?25h");
    assert!(!r_blink.tui_signals.hidden_cursor_home_draw);
    assert!(!should_promote_primary_tui(&r_blink.tui_signals, "curl -# https://example.com", 0));

    // Inline primary-buffer TUI (e.g. Windows PowerShell ConPTY `claude`) starting at row 5:
    // seeding `alt_screen_buf` with `\x1b[2J\x1b[6;1H` (matching `cmd_start_vp_row + 1`) keeps
    // subsequent ConPTY absolute `CSI r;c H` partial diffs aligned to the exact row (zero overlap).
    let mut vt_live = VtGrid::new(120, 28);
    let pre_cmd = format!("Width Height\r\n-----\r\n  120\r\n __ait_c; claude\r\n__AITM_{}_C_1__\r\n", nonce);
    vt_live.feed(&pre_cmd);
    let start_vp_row = vt_live.cursor_row;
    let start_vp_col = vt_live.cursor_col;
    assert_eq!(start_vp_row, 5);
    let claude_init = "\x1b[?2026hSecurity guide\r\n\r\n> 1. Yes, I trust this folder\r\n  2. No, exit";
    let conpty_arrow_diff = "\x1b[8;1H \x1b[9;1H>";
    vt_live.feed(claude_init);
    vt_live.feed(conpty_arrow_diff);

    let mut alt_vt = VtGrid::new(120, 28);
    alt_vt.ignore_alt_mode = true;
    let seeded = format!("\x1b[2J\x1b[{};{}H{}", start_vp_row + 1, start_vp_col + 1, claude_init);
    alt_vt.feed(&seeded);
    alt_vt.feed(conpty_arrow_diff);
    let alt_text: String = alt_vt
        .extract_logical_lines_since(0)
        .into_iter()
        .map(|l| l.plain)
        .collect::<Vec<_>>()
        .join("\n");
    assert!(alt_text.contains("Security guide"), "Security guide must remain intact, got:\n{}", alt_text);
    assert!(alt_text.contains("  1. Yes, I trust this folder"), "row 8 cursor should clear cleanly, got:\n{}", alt_text);
    assert!(alt_text.contains("> 2. No, exit"), "row 9 cursor should move to option 2 cleanly, got:\n{}", alt_text);
}

#[test]
fn split_repl_statements_handles_sql_plsql_python_and_generic() {
    // 1. Two Oracle SELECT statements separated by a blank line (exact real-world case)
    let dg_sql = "SELECT NAME, VALUE, DATUM_TIME FROM V$DATAGUARD_STATS WHERE NAME IN ('transport lag', 'apply lag');\n\nSELECT PROCESS, STATUS, SEQUENCE#, BLOCK# FROM V$MANAGED_STANDBY WHERE PROCESS LIKE 'MRP%';";
    let dg_parts = split_repl_statements(dg_sql, "SQL> ");
    assert_eq!(dg_parts.len(), 2);
    assert!(dg_parts[0].starts_with("SELECT NAME, VALUE"));
    assert!(dg_parts[1].starts_with("SELECT PROCESS, STATUS"));

    // 2. SQL*Plus meta commands + multi-line SELECT (with blank line inside SELECT stripped safely)
    let meta_sql = "SET LINESIZE 200\nSET PAGESIZE 50\n-- check lag\nSELECT\n  NAME,\n\n  VALUE\nFROM V$DATAGUARD_STATS;";
    let meta_parts = split_repl_statements(meta_sql, "SQL> ");
    assert_eq!(meta_parts.len(), 3);
    assert_eq!(meta_parts[0], "SET LINESIZE 200");
    assert_eq!(meta_parts[1], "SET PAGESIZE 50");
    assert_eq!(meta_parts[2], "SELECT\n  NAME,\n  VALUE\nFROM V$DATAGUARD_STATS;");

    // 3. Oracle PL/SQL block with internal semicolons + `/` terminator followed by SELECT
    let plsql = "BEGIN\n  DBMS_OUTPUT.PUT_LINE('a;b');\n  NULL;\nEND;\n/\nSELECT 'x;y' FROM DUAL;";
    let plsql_parts = split_repl_statements(plsql, "SQL> ");
    assert_eq!(plsql_parts.len(), 2);
    assert!(plsql_parts[0].starts_with("BEGIN") && plsql_parts[0].ends_with('/'));
    assert_eq!(plsql_parts[1], "SELECT 'x;y' FROM DUAL;");

    // 4. Multiple MySQL statements on same line + psql backslash commands
    let my_parts = split_repl_statements("SHOW DATABASES; USE demo;\nSHOW TABLES;", "mysql> ");
    assert_eq!(my_parts, vec!["SHOW DATABASES;", "USE demo;", "SHOW TABLES;"]);
    let pg_parts = split_repl_statements("\\l\n\\dt\nSELECT 1;", "postgres=# ");
    assert_eq!(pg_parts, vec!["\\l", "\\dt", "SELECT 1;"]);

    // 5. Python REPL groups indented block with committing trailing newline
    let py_parts = split_repl_statements("import os\nfor i in range(2):\n    print(i)\nprint('ok')", ">>> ");
    assert_eq!(py_parts.len(), 3);
    assert_eq!(py_parts[0], "import os");
    assert_eq!(py_parts[1], "for i in range(2):\n    print(i)\n");
    assert_eq!(py_parts[2], "print('ok')");

    // 6. Generic / switch / redis REPL splits non-empty lines sequentially
    let sw_parts = split_repl_statements("display version\n\ndisplay ip interface brief", "<Huawei>");
    assert_eq!(sw_parts, vec!["display version", "display ip interface brief"]);
}

#[test]
fn vt_grid_fidelity_sgr_il_dl_strings_charsets_and_widths() {
    // Accumulating SGR: bold + red stays bold red; `22` drops only bold
    let mut vt = VtGrid::new(40, 5);
    vt.feed("\x1b[1m\x1b[31mA\x1b[22mB\x1b[0mC");
    let colored = vt.extract_logical_lines_since(0)[0].colored.clone();
    assert!(colored.contains("\x1b[1;31mA"), "colored={:?}", colored);
    assert!(colored.contains("\x1b[31mB"), "colored={:?}", colored);

    // IL / DL inside the screen
    let mut vt = VtGrid::new(20, 5);
    vt.feed("l1\r\nl2\r\nl3");
    vt.feed("\x1b[2;1H\x1b[L");
    let rows = vt.screen_lines_plain();
    assert_eq!(rows[0], "l1");
    assert_eq!(rows[1], "");
    assert_eq!(rows[2], "l2");
    vt.feed("\x1b[1;1H\x1b[2M");
    let rows = vt.screen_lines_plain();
    assert_eq!(rows[0], "l2");

    // DCS / APC payloads and long OSC never leak into the grid, even split across chunks
    let mut vt = VtGrid::new(40, 5);
    vt.feed("a\x1bP+q544e\x1b\\b\x1b_hidden-apc");
    vt.feed("-payload\x07c");
    let long_osc = format!("\x1b]0;{}\x07d", "x".repeat(5000));
    vt.feed(&long_osc);
    assert_eq!(vt.screen_lines_plain()[0], "abcd");

    // Kitty keyboard pop `CSI <u` must not act as `CSI u` (restore cursor)
    let mut vt = VtGrid::new(40, 5);
    vt.feed("ab\x1b[s\r\nxyz\x1b[<u!");
    assert_eq!(vt.screen_lines_plain()[1], "xyz!");

    // DEC Special Graphics line drawing
    let mut vt = VtGrid::new(40, 5);
    vt.feed("\x1b(0lqqk\x1b(B ok");
    assert_eq!(vt.screen_lines_plain()[0], "\u{250c}\u{2500}\u{2500}\u{2510} ok");

    // Combining marks / VS16 are zero width; CJK is two cells
    let mut vt = VtGrid::new(40, 5);
    vt.feed("e\u{0301}|\u{4e2d}\u{6587}|\u{2764}\u{fe0f}|");
    let line = vt.screen_lines_plain()[0].clone();
    assert!(line.starts_with("e\u{0301}|\u{4e2d}\u{6587}|"), "line={:?}", line);
    assert_eq!(vt.cursor_col, 1 + 1 + 4 + 1 + 1 + 1);

    // REP repeats the last printed char; live bracketed-paste mode state toggles
    let mut vt = VtGrid::new(40, 5);
    vt.feed("-\x1b[4b");
    assert_eq!(vt.screen_lines_plain()[0], "-----");
    vt.feed("\x1b[?2004h");
    assert!(vt.mode_bracketed_paste);
    vt.feed("\x1b[?2004l");
    assert!(!vt.mode_bracketed_paste);
}

#[test]
fn repl_prompt_shapes_continuation_and_strict_shell_detection() {
    for p in ["virsh # ", "[bluetooth]# ", "[Huawei]", "localhost :) ", "D "] {
        assert_eq!(classify_idle_cursor_line(p, ""), IdleCursorKind::ReplPrompt, "prompt {:?}", p);
    }
    // Shell prompts are not REPL prompts
    for p in ["root@abc:/# ", "[root@host ~]# ", "bash-5.1$ "] {
        assert_ne!(classify_idle_cursor_line(p, ""), IdleCursorKind::ReplPrompt, "shell {:?}", p);
    }
    // Continuation prompts relative to the primary prompt
    assert!(is_repl_continuation_prompt("    -> ", "mysql> "));
    assert!(is_repl_continuation_prompt("postgres-# ", "postgres=# "));
    assert!(is_repl_continuation_prompt("postgres(# ", "postgres=# "));
    assert!(is_repl_continuation_prompt("... ", ">>> "));
    assert!(is_repl_continuation_prompt("   ...: ", "In [3]: "));
    assert!(is_repl_continuation_prompt("  2  ", "SQL> "));
    assert!(is_repl_continuation_prompt("2> ", "1> "));
    assert!(!is_repl_continuation_prompt("mysql> ", "mysql> "));
    assert!(!is_repl_continuation_prompt("MariaDB [test]> ", "MariaDB [(none)]> "));
    // Strict POSIX shell prompts (runtime Hook injection precondition)
    for p in ["root@c0ffee:/# ", "[app@web01 html]$ ", "bash-5.1$ ", "/ # ", "~ $ ", "/var/www # "] {
        assert!(looks_like_strict_posix_prompt(p), "strict {:?}", p);
    }
    for p in ["mysql> ", "postgres=# ", "<Huawei>", "[Huawei]", "Router#", "Password: ", ">>> ", "virsh # "] {
        assert!(!looks_like_strict_posix_prompt(p), "not strict {:?}", p);
    }
    assert!(looks_like_primary_pager_prompt("--More--(42%)"));
    assert!(looks_like_primary_pager_prompt("(END)"));
    assert!(looks_like_primary_pager_prompt(":"));
    assert_eq!(repl_program_key("sudo -u postgres psql -d app"), "psql");
    assert_eq!(repl_program_key("docker exec -it db mysql -uroot -p"), "mysql");
    assert_eq!(repl_program_key("kubectl exec -it pg-0 -- psql -U app"), "psql");
    assert_eq!(repl_program_key("docker compose exec redis redis-cli"), "redis-cli");
}

#[test]
fn launcher_rewrites_and_deferred_hook_classification() {
    let nonce = "cafebabe";
    let hooked = |cmd: &str, kind: ShellKind| match classify_and_rewrite_command(cmd, kind, nonce, 120, 36) {
        LauncherPlan::HookedNested { rewritten, .. } | LauncherPlan::HookedReplace { rewritten, .. } => Some(rewritten),
        LauncherPlan::Normal => None,
    };
    let r = hooked("docker compose exec web bash", ShellKind::Bash).expect("compose exec");
    assert!(r.starts_with("docker compose exec web sh -c \""), "{}", r);
    assert!(hooked("docker compose exec -T web bash", ShellKind::Bash).is_none());
    let r = hooked("kubectl exec -it pod-0 -c app -- bash -l", ShellKind::Bash).expect("kubectl --");
    assert!(r.starts_with("kubectl exec -it pod-0 -c app -- sh -c \""), "{}", r);
    assert!(hooked("docker exec -it db sh -c ls", ShellKind::Bash).is_none());
    assert!(hooked("oc rsh mypod", ShellKind::Bash).unwrap().starts_with("oc rsh mypod sh -c \""));
    assert!(hooked("lxc exec c1 -- bash", ShellKind::Bash).is_some());
    assert!(hooked("chroot /mnt/sysroot", ShellKind::Bash).unwrap().starts_with("chroot /mnt/sysroot sh -c \""));
    assert!(hooked("chroot /mnt/sysroot ls", ShellKind::Bash).is_none());
    assert!(hooked("nsenter -t 1 -m -u -i -n -p", ShellKind::Bash).is_some());
    // Windows PowerShell host: never rewrite to `sh`
    let r = hooked("bash", ShellKind::PowerShell).expect("ps bash");
    assert!(r.starts_with("bash -c \""), "{}", r);
    let r = hooked("wsl -d Ubuntu", ShellKind::PowerShell).expect("ps wsl");
    assert!(r.starts_with("wsl -d Ubuntu -e sh -c \""), "{}", r);
    assert!(hooked("wsl ls -la", ShellKind::PowerShell).is_none());

    assert_eq!(
        classify_deferred_hook("docker run -it --rm -e A=1 -v /a:/b ubuntu:22.04"),
        DeferredHook::Inspect { engine: "docker".into(), target: "ubuntu:22.04".into(), is_image: true }
    );
    assert_eq!(classify_deferred_hook("docker run -it nginx nginx -g 'daemon off;'"), DeferredHook::None);
    assert_eq!(classify_deferred_hook("docker run -d nginx"), DeferredHook::None);
    assert_eq!(classify_deferred_hook("docker run -it --entrypoint bash img"), DeferredHook::Deterministic);
    assert_eq!(
        classify_deferred_hook("docker attach web"),
        DeferredHook::Inspect { engine: "docker".into(), target: "web".into(), is_image: false }
    );
    assert_eq!(classify_deferred_hook("vagrant ssh"), DeferredHook::Deterministic);
    assert_eq!(classify_deferred_hook("vagrant ssh -c uptime"), DeferredHook::None);
    assert_eq!(classify_deferred_hook("telnet 10.0.0.1"), DeferredHook::Offer);

    assert!(inspect_output_is_interactive_shell("null|[\"/bin/bash\"]"));
    assert!(inspect_output_is_interactive_shell("[]|[\"sh\"]"));
    assert!(!inspect_output_is_interactive_shell("[\"/docker-entrypoint.sh\"]|[\"nginx\",\"-g\",\"daemon off;\"]"));
    assert!(inspect_output_is_interactive_shell("\"bash\"|[]"));
    assert!(!inspect_output_is_interactive_shell("\"node\"|[\"server.js\"]"));
}

#[test]
fn sql_splitter_dialect_awareness_echo_strip_and_pager_merge() {
    // PostgreSQL dollar-quoted function bodies are never split at inner `;`, and CREATE FUNCTION
    // does not wait for an Oracle `/` terminator
    let pg = "CREATE FUNCTION f() RETURNS int AS $$\nBEGIN\n  RETURN 1;\nEND;\n$$ LANGUAGE plpgsql;\nSELECT f();";
    let parts = split_repl_statements(pg, "postgres=# ");
    assert_eq!(parts.len(), 2, "parts={:?}", parts);
    assert!(parts[0].ends_with("LANGUAGE plpgsql;"));
    assert_eq!(parts[1], "SELECT f();");
    let do_block = split_repl_statements("DO $tag$ BEGIN PERFORM 1; END $tag$;\nSELECT 2;", "app=> ");
    assert_eq!(do_block.len(), 2, "do_block={:?}", do_block);
    // Oracle `v$session` is not a dollar quote
    let ora = split_repl_statements("SELECT sid FROM v$session;\nSELECT 1 FROM dual;", "SQL> ");
    assert_eq!(ora.len(), 2);
    // SQL Server batches split only on GO
    let go = split_repl_statements_for("SELECT 1;\nSELECT 2;\nGO\nSELECT 3\nGO", "1> ", "sqlserver");
    assert_eq!(go, vec!["SELECT 1;\nSELECT 2;\nGO", "SELECT 3\nGO"]);

    // Echo stripping keeps only the statement output
    let mk = |rows: &[&str]| -> Vec<LogicalLine> {
        rows.iter()
            .enumerate()
            .map(|(i, r)| LogicalLine {
                start_abs_row: i,
                end_abs_row: i,
                plain: r.to_string(),
                colored: r.to_string(),
            })
            .collect()
    };
    let out = strip_statement_echo(
        mk(&["mysql> SELECT 1", "    -> FROM dual;", "+---+", "| 1 |", "+---+"]),
        "mysql> ",
        "SELECT 1\nFROM dual;",
        "mysql> ",
    );
    assert_eq!(out.iter().map(|l| l.plain.as_str()).collect::<Vec<_>>(), vec!["+---+", "| 1 |", "+---+"]);

    // Pager pages viewed in `less` are stitched by overlap and the status row is dropped
    let page1 = "\x1b[H\x1b[2Jrow1\r\nrow2\r\nrow3\r\nrow4\x1b[5;1H:";
    let page2 = "\x1b[H\x1b[2Jrow3\r\nrow4\r\nrow5\r\nrow6\x1b[5;1H(END)";
    let merged = merge_pager_snapshots(&[page1.to_string(), page2.to_string()], 20, 5);
    assert_eq!(merged, "row1\nrow2\nrow3\nrow4\nrow5\nrow6");

    // Bare continuation prompt residue (`...`) is stripped after Python def blocks
    let py_out = strip_statement_echo(
        mk(&[">>> def f(x):", "...     return x * 2", "..."]),
        ">>> ",
        "def f(x):\n    return x * 2",
        ">>> ",
    );
    assert!(py_out.is_empty(), "expected no ... residue, got {:?}", py_out);

    // Protocol & chunked bootstrap lines are stripped regardless of active nonce stack
    assert!(is_aitm_protocol_or_bootstrap_line("__AITM_b3bdb523_READY_Lw==|a|b|c|d|bash__"));
    assert!(is_aitm_protocol_or_bootstrap_line("__AITM_b3bdb523_C_1__"));
    assert!(is_aitm_protocol_or_bootstrap_line("__AITM_b3bdb523_D_0|Lw==|a|b|1__"));
    assert!(is_aitm_protocol_or_bootstrap_line(" _ab='cm0gLWYg'"));
    assert!(is_aitm_protocol_or_bootstrap_line(" _ab=\"$_ab\"'abc'"));
    assert!(!is_aitm_protocol_or_bootstrap_line("SELECT 1 FROM dual;"));

    // Chunked runtime POSIX bootstrap stays <= 560 bytes per line (safe for BusyBox editline)
    let chunks = build_posix_bootstrap_chunks("deadbeef", 120, 36);
    assert!(chunks.len() >= 2);
    for c in &chunks {
        assert!(c.len() <= 560, "chunk too long for BusyBox editline: {} bytes", c.len());
        assert!(c.starts_with(' '), "chunk must start with space for ignorespace");
    }

    // Oracle PL/SQL line-number continuation echo (`  2  `) is stripped cleanly
    let ora_out = strip_statement_echo(
        mk(&[
            "SQL> DECLARE",
            "  2    v_x NUMBER := 1;",
            "  3  BEGIN",
            "  4    NULL;",
            "  5  END;",
            "  6  /",
            "PL/SQL procedure successfully completed.",
        ]),
        "SQL> ",
        "DECLARE\n  v_x NUMBER := 1;\nBEGIN\n  NULL;\nEND;\n/",
        "SQL> ",
    );
    assert_eq!(
        ora_out.iter().map(|l| l.plain.as_str()).collect::<Vec<_>>(),
        vec!["PL/SQL procedure successfully completed."]
    );

    // ANSI-safe tail truncation never cuts mid-CSI or mid-CR progress bar
    let pb_stream = "\x1b[1;1H[==== 10% ====]\r\x1b[1;1H[======== 50% ====]\r\x1b[1;1H[=========== 100%]";
    let cut = truncate_tail_ansi_safe(pb_stream, 30);
    assert!(
        cut.starts_with('\x1b') || cut.starts_with("[==========="),
        "expected clean ANSI/CR boundary, got {:?}",
        cut
    );

    // VtGrid tracks Win32 Input Mode (`CSI ?9001h`) so Windows ConPTY self-heals on command exit
    let mut vt_9001 = VtGrid::new(80, 24);
    assert!(!vt_9001.saw_win32_input_mode);
    vt_9001.feed("\x1b[?9001hhello");
    assert!(vt_9001.saw_win32_input_mode);
}

#[test]
fn win_descendant_filter_protects_root_shell_and_conhost() {
    let entries = vec![
        (100u32, 1u32, "atermio.exe".to_string()),
        (200, 100, "conhost.exe".to_string()),
        (300, 100, "powershell.exe".to_string()),
        (400, 300, "wsl.exe".to_string()),
        (401, 400, "conhost.exe".to_string()),
        (402, 400, "OpenConsole.exe".to_string()),
        (403, 400, "dism.exe".to_string()),
        (500, 999, "unrelated.exe".to_string()),
    ];
    let targets = collect_descendant_pids(300, 100, &entries);
    // Deepest child first (`dism.exe`), then direct child (`wsl.exe`); never root shell or conhost
    assert_eq!(targets, vec![403, 400]);

    #[cfg(all(windows, target_pointer_width = "64"))]
    assert_eq!(
        std::mem::size_of::<win_console::ProcessEntry32W>(),
        568,
        "PROCESSENTRY32W ABI layout mismatch on 64-bit Windows"
    );
}

#[test]
fn primary_tui_split_chunk_and_fullscreen_exit_leak_zero_rows() {
    // Simulate `top` painting rows 0..7 in chunk 1 with hidden cursor, then finishing the last
    // 2 rows (`19 root ...` / `20 root ...`) and restoring `?25h` in chunk 2 before exiting.
    let mut vt = VtGrid::new(100, 10);
    let base_extract_from = 0usize;
    let mut suppress_until = 0usize;

    let was_hidden_1 = vt.cursor_hidden;
    let res1 = vt.feed(
        "\x1b[?25l\x1b[H\x1b[2Jtop - 13:00:00 up 1 day\r\nTasks: 100\r\nPID USER PR NI\r\n 1 root 20 0 systemd\r\n",
    );
    if was_hidden_1 || vt.cursor_hidden || res1.tui_signals.hidden_cursor_clear_screen {
        if let Some(max_nb) = vt.max_nonblank_abs_row() {
            suppress_until = suppress_until.max(max_nb + 1);
        }
    }

    // Chunk 2 arrives with cursor ALREADY hidden from chunk 1, paints bottom 2 rows, ends with ?25h
    let was_hidden_2 = vt.cursor_hidden;
    assert!(was_hidden_2, "cursor should remain hidden between chunk 1 and chunk 2");
    let res2 = vt.feed(
        "   19 root 20 0 0 0 0 S 0.0 0.0 0:00.05 rcu_exp_gp_kthr\r\n   20 root rt 0 0 0 0 S 0.0 0.0 0:00.77 migration/0\x1b[?25h",
    );
    assert!(!vt.cursor_hidden, "chunk 2 restored cursor visible");
    assert!(res2.tui_signals.min_repositioned_abs_row.is_none());
    if was_hidden_2 || vt.cursor_hidden {
        if let Some(max_nb) = vt.max_nonblank_abs_row() {
            suppress_until = suppress_until.max(max_nb + 1);
        }
    }

    // `top` jumps to bottom row, restores modes, emits newline, and shell emits `D` marker
    vt.feed("\x1b[10;1H\x1b[?1l\x1b>\r\n");
    let d_start = vt.abs_cursor_row();
    vt.feed("__AITM_cafebabe_D_0|||1__\r\n");

    // Case 1: clamped primary-TUI extraction suppresses both trailing rows even when equal to d_start
    let clamped_from = base_extract_from.max(suppress_until).min(d_start);
    let leaked: Vec<LogicalLine> = vt
        .extract_logical_lines_since(clamped_from)
        .into_iter()
        .filter(|row| row.end_abs_row < d_start)
        .filter(|row| !row.plain.trim().is_empty())
        .collect();
    assert!(
        leaked.is_empty(),
        "expected zero leaked top rows after split-chunk ?25h exit, got {:?}",
        leaked.iter().map(|r| &r.plain).collect::<Vec<_>>()
    );

    // Case 2: inline primary TUI (`claude`) printing post-exit resume hint AFTER `?25h\r\n` still keeps both lines
    let mut vt_claude = VtGrid::new(100, 12);
    let _ = vt_claude.feed("\x1b[?25l\x1b[1;1HClaude TUI frame line 1\r\nframe line 2\x1b[?25h\r\n");
    let claude_suppress = vt_claude.max_nonblank_abs_row().map_or(0, |r| r + 1);
    // Now cursor is visible; Claude prints post-exit summary line below the suppressed TUI frame
    vt_claude.feed("Resume this session with:\r\nclaude --resume abc-123\r\n");
    let claude_d_start = vt_claude.abs_cursor_row();
    vt_claude.feed("__AITM_cafebabe_D_0|||2__\r\n");
    let claude_from = 0usize.max(claude_suppress).min(claude_d_start);
    let claude_lines: Vec<String> = vt_claude
        .extract_logical_lines_since(claude_from)
        .into_iter()
        .filter(|row| row.end_abs_row < claude_d_start)
        .map(|row| row.plain)
        .filter(|s| !s.trim().is_empty())
        .collect();
    assert_eq!(
        claude_lines,
        vec!["Resume this session with:", "claude --resume abc-123"]
    );
}

#[test]
fn viewport_canvas_seed_preserves_exact_row_coords_and_filters_protocol() {
    let mut vt = VtGrid::new(80, 10);
    // Row 0: visible host history (kept on column-resize repaint so there is zero blank hole)
    vt.feed("prior host command\r\n");
    // Row 1: protocol marker (must be filtered without shifting lower rows)
    vt.feed("__AITM_deadbeef_C_1__\r\n");
    // Row 2: MySQL banner
    vt.feed("Welcome to the MySQL monitor.\r\n");
    // Row 3: active prompt with trailing space (`mysql> `, cursor_col == 7)
    vt.feed("mysql> ");

    let nonces = vec!["deadbeef".to_string()];
    let seed = build_resized_viewport_seed(&vt, &nonces, true, true);

    assert!(seed.starts_with("\x1b[?1h\x1b[?2004h\x1b[2J\x1b[H"));
    assert!(seed.contains("\x1b[1;1Hprior host command"));
    assert!(!seed.contains("__AITM_deadbeef"));
    // Exact 1-based row coordinates: row 2 -> `\x1b[3;1H`, row 3 -> `\x1b[4;1H`
    assert!(seed.contains("\x1b[3;1HWelcome to the MySQL monitor."));
    assert!(seed.contains("\x1b[4;1Hmysql>"));
    // Exact final cursor position: row 4, col 8 (after trailing space in `"mysql> "`)
    assert!(seed.ends_with("\x1b[0m\x1b[4;8H"), "unexpected seed tail: {:?}", seed);

    // Wrapped READY tail (`Dg2XzY0|bash__`) is filtered out while preserving seamless history
    assert!(is_aitm_protocol_or_bootstrap_line("Dg2XzY0|bash__"));
    assert!(!is_aitm_protocol_or_bootstrap_line("mysql> SELECT 1;"));
    assert_eq!(
        strip_native_canvas_protocol_noise("Dg2XzY0|bash__\r\nmysql> ", false),
        "mysql> "
    );
    let mut vt_conpty = VtGrid::new(100, 10);
    vt_conpty.feed("Dg2XzY0|bash__\r\n");
    vt_conpty.feed("docker ps\r\n");
    vt_conpty.feed("Welcome to the MySQL monitor.\r\n");
    vt_conpty.feed("mysql> ");
    let repainted_seed = build_resized_viewport_seed(&vt_conpty, &nonces, false, false);
    assert!(!repainted_seed.contains("Dg2XzY0|bash__"));
    assert!(repainted_seed.contains("\x1b[2;1Hdocker ps"));
    assert!(repainted_seed.contains("\x1b[3;1HWelcome to the MySQL monitor."));
    assert!(repainted_seed.contains("\x1b[4;1Hmysql>"));
    assert!(repainted_seed.ends_with("\x1b[0m\x1b[4;8H"));

    // Interactive container exec commands automatically inherit `-e LANG=C.UTF-8` so `mysql`
    // (`libedit`) accepts UTF-8 Chinese input instead of silently stripping non-ASCII bytes.
    assert_eq!(
        inject_container_utf8_locale("docker exec -it bd22aa6cfe53 sh -c 'mysql -uroot -p\"$MYSQL_ROOT_PASSWORD\"'").as_deref(),
        Some("docker exec -e LANG=C.UTF-8 -it bd22aa6cfe53 sh -c 'mysql -uroot -p\"$MYSQL_ROOT_PASSWORD\"'")
    );
    assert_eq!(
        inject_container_utf8_locale("sudo docker compose exec db mysql -uroot").as_deref(),
        Some("sudo docker compose exec -e LANG=C.UTF-8 db mysql -uroot")
    );
    // Respects explicit user locale and never alters non-interactive or piped commands
    assert_eq!(inject_container_utf8_locale("docker exec -it -e LANG=zh_CN.UTF-8 db mysql"), None);
    assert_eq!(inject_container_utf8_locale("docker exec db ls -la"), None);
    assert_eq!(inject_container_utf8_locale("docker exec -it db mysql | tee out.log"), None);
}

#[test]
fn csi_home_row_matches_conpty_full_repaint_and_ignores_lower_rows() {
    assert!(contains_csi_home_row("\x1b[H"));
    assert!(contains_csi_home_row("\x1b[?25l\x1b[1;1Hmysql> "));
    assert!(contains_csi_home_row("\x1b[1;5Hbanner"));
    assert!(contains_csi_home_row("\x1b[;1Hbanner"));
    assert!(contains_csi_home_row("\x1b[1Hbanner"));
    assert!(contains_csi_home_row("\x1b[1;1fbanner"));
    // Lower-row typing/editing updates must NOT trigger a full viewport clear
    assert!(!contains_csi_home_row("\x1b[25;8Ha"));
    assert!(!contains_csi_home_row("\x1b[12;7Hmysql> "));
    assert!(!contains_csi_home_row("\x1b[2;1Hsecond row"));
    assert!(!contains_csi_home_row("plain stdout text"));
}

#[test]
fn post_menu_prompt_idle_async_and_resize_helpers_work() {
    // Post-menu shell prompt detection: accepts POSIX & TIPTOP `<env:/path>` prompts
    assert!(looks_like_post_menu_shell_prompt("<toptst:/u1/toptst>"));
    assert!(looks_like_post_menu_shell_prompt("<topprd:/u1/topprd> "));
    assert!(looks_like_post_menu_shell_prompt("[tiptop@T100-AP toptst]$ "));
    assert!(looks_like_post_menu_shell_prompt("ubuntu@web01:~$ "));
    assert!(looks_like_post_menu_shell_prompt("bash-5.1$ "));
    // Strictly rejects interactive login menus, network switches, password prompts, and dirty lines
    assert!(!looks_like_post_menu_shell_prompt(
        "Please Select (1)正式區:topprd (2)測試區:toptst (3)標準區:topstd (4)Patch:toppth *)Exit [1]:"
    ));
    assert!(!looks_like_post_menu_shell_prompt("<H3C>"));
    assert!(!looks_like_post_menu_shell_prompt("<Core-SW-01>"));
    assert!(!looks_like_post_menu_shell_prompt("<toptst:/u1/toptst> aaa"));
    assert!(!looks_like_post_menu_shell_prompt("Password: "));

    // Unsolicited idle background output classifier (e.g. Genero GUI timeout after `menu`)
    assert!(is_meaningful_idle_async_output(
        "FORMS statement error number -6300.\nCan not connect to GUI."
    ));
    assert!(is_meaningful_idle_async_output("[1]+  Done                    menu"));
    assert!(!is_meaningful_idle_async_output(""));
    assert!(!is_meaningful_idle_async_output("   \n\t  "));
    assert!(!is_meaningful_idle_async_output("^C\n<toptst:/u1/toptst> "));
    assert!(!is_meaningful_idle_async_output("[tiptop@T100-AP toptst]$ "));
    assert!(!is_meaningful_idle_async_output("PS E:\\Atermio> "));
    assert!(!is_meaningful_idle_async_output("__AITM_deadbeef_D_0|||1__"));

    assert!(is_aitm_protocol_or_bootstrap_line(
        " history -s 'docker exec -it bd22aa6cfe53 sh -c mysql' 2>/dev/null; docker exec -e LANG=C.UTF-8 -it bd22aa6cfe53 sh -c mysql"
    ));
    assert!(is_aitm_protocol_or_bootstrap_line(
        " | (base64 -d 2>/dev/null || base64 -D 2>/dev/null))\""
    ));

    // Exact regression test for Windows ConPTY resize repaints carrying ALREADY-CONSUMED `__AITM_`
    // markers (`C_1` where `last_c_seq == 1`, `D_1` where `last_d_seq == 1`):
    // must be dropped `(true, false)` while genuinely NEW `D_2` exit markers end suppression `(false, true)`!
    let stack = vec![ShellFrame {
        nonce: "cafebabe".to_string(),
        shell_kind: ShellKind::Bash,
        cwd: "/root".to_string(),
        hostname: "ks".to_string(),
        user: "root".to_string(),
        os_name: "Linux".to_string(),
        os_kernel: "5.14".to_string(),
        prompt: "[root@ks ~]#".to_string(),
        is_local: false,
        native_osc133: false,
        last_c_seq: 1,
        last_d_seq: 1,
    }];
    // MySQL ConPTY repaint with `history -s` + already-consumed `C_1` + cursor jump `\x1b[20;7H`: DROPPED!
    assert_eq!(
        classify_conpty_resize_chunk(
            "\x1b[?25l\x1b[4;1H history -s 'docker exec -it bd22aa6cfe53 sh -c mysql' 2>/dev/null;\r\n__AITM_cafebabe_C_1__\r\nmysql: [Warning]\r\nmysql> \x1b[20;7H",
            &stack,
            &None,
            false,
        ),
        (true, false)
    );
    // Continuation chunk 2 of the same ConPTY repaint burst (`in_burst = true`): DROPPED!
    assert_eq!(
        classify_conpty_resize_chunk(
            "docker exec -e LANG=C.UTF-8 -it bd22aa6cfe53 sh -c mysql\r\nmysql> ",
            &stack,
            &None,
            true,
        ),
        (true, false)
    );
    // Genuinely NEW `D_2` (`2 > last_d_seq`) when `mysql` exits during resize window: NOT dropped!
    assert_eq!(
        classify_conpty_resize_chunk(
            "\x1b[1;1HBye\r\n__AITM_cafebabe_D_0|Lw==|a|b|2__\r\n",
            &stack,
            &None,
            true,
        ),
        (false, true)
    );

    // Chunked POSIX bootstrap resets `_ahb`, does not clobber `_ab`, and stays <= 560 bytes/chunk
    let chunks = build_posix_bootstrap_chunks("deadbeef", 120, 36);
    assert!(chunks.len() >= 2);
    assert!(chunks[0].starts_with(" unset _ahb; _ahb='"));
    assert!(chunks.last().unwrap().contains("unset _ahb"));
    for c in &chunks {
        assert!(c.len() <= 560, "chunk too long: {} bytes", c.len());
    }
    // Nested loader remains well below Linux N_TTY_BUF_SIZE (4096 bytes)
    let nested_loader = build_nested_posix_loader_cmd("deadbeef", 120, 36, false);
    assert!(
        nested_loader.len() < 2400,
        "nested loader unexpectedly large: {} bytes",
        nested_loader.len()
    );
    assert!(is_aitm_protocol_or_bootstrap_line(" unset _ahb; _ahb='cm0g'"));
}

#[test]
fn conpty_cursor_relativizes_repl_cup_and_tracks_dropped_resizes() {
    // 1. Exact reproduction of the MySQL cursor jump onto banner (`Oracle exit;`):
    //    ConPTY has `mysql> ` on row 22 (0-based 21), col 8 (0-based 7), while `xterm.js`
    //    has `mysql> ` on row 28 because `initialHistory` prepended 14 prior Block Stream rows.
    //    Typing `exit` advances sequentially; typing `;` causes ConPTY to emit `\x1b[22;8Hexit;\x1b[K`.
    //    Relativization MUST turn `\x1b[22;8H` into `\x1b[8G` (same row, col 8) — ZERO upward jump!
    let mut cur = ConptyCursor::default();
    cur.advance("\x1b[22;1Hmysql> ", 111, 31);
    assert_eq!((cur.row, cur.col), (21, 7));

    let typed_exit = cur.relativize("exit", 111, 31);
    assert_eq!(typed_exit, "exit");
    assert_eq!((cur.row, cur.col), (21, 11));

    let semicolon_redraw = cur.relativize("\x1b[?25l\x1b[22;8Hexit;\x1b[K\x1b[?25h", 111, 31);
    assert_eq!(semicolon_redraw, "\x1b[?25l\x1b[8Gexit;\x1b[K\x1b[?25h");
    assert_eq!((cur.row, cur.col), (21, 12));

    // 2. Dropped ConPTY resize repaint updates `ConptyCursor` to new row 19 without emitting to xterm.js:
    //    next redraw `\x1b[19;8Hexit\x1b[K` STILL computes delta = 0 -> `\x1b[8Gexit\x1b[K`!
    cur.on_resize(140, 35);
    cur.advance("\x1b[?25l\x1b[1;1Hmysql: [Warning]\r\nmysql> \x1b[19;8H\x1b[?25h", 140, 35);
    assert_eq!((cur.row, cur.col), (18, 7));
    assert_eq!(
        cur.relativize("\x1b[19;8HSELECT 1;\x1b[K", 140, 35),
        "\x1b[8GSELECT 1;\x1b[K"
    );

    // 3. Multi-line wrapped SQL editing moving UP 1 row (`delta = -1`) and DOWN 1 row (`delta = +1`):
    let mut wrap_cur = ConptyCursor::default();
    wrap_cur.advance("\x1b[23;5H", 100, 31);
    assert_eq!(
        wrap_cur.relativize("\x1b[22;8HSELECT 1;\x1b[K\x1b[23;1H\x1b[K\x1b[22;17H", 100, 31),
        "\x1b[1A\x1b[8GSELECT 1;\x1b[K\n\x1b[1G\x1b[K\x1b[1A\x1b[17G"
    );
    assert_eq!((wrap_cur.row, wrap_cur.col), (21, 16));

    // 4. Downward CUP + VPA + CUD use scroll-safe `\n` so xterm.js scrolls cleanly when at bottom row:
    let mut down_cur = ConptyCursor::default();
    down_cur.advance("\x1b[22;12H", 100, 31);
    assert_eq!(
        down_cur.relativize("\x1b[23;1H+---+\x1b[24;1H| 1 |", 100, 31),
        "\n\x1b[1G+---+\n\x1b[1G| 1 |"
    );
    assert_eq!(down_cur.relativize("\x1b[24d", 100, 31), "");
    assert_eq!(down_cur.relativize("\x1b[23d", 100, 31), "\x1b[1A");
    assert_eq!(down_cur.relativize("\x1b[2B", 100, 31), "\n\n");

    // 5. Split CSI sequence across two read() chunks is buffered cleanly without breaking CUP rewrite:
    let mut split_cur = ConptyCursor::default();
    split_cur.advance("\x1b[22;8H", 100, 31);
    let p1 = split_cur.relativize("abc\x1b[22;", 100, 31);
    let p2 = split_cur.relativize("8Hxyz\x1b[K", 100, 31);
    assert_eq!(p1, "abc");
    assert_eq!(p2, "\x1b[8Gxyz\x1b[K");

    // 6. Explicit full-screen clear (`Ctrl+L` emitting `CSI 2J CSI H`) passes through verbatim:
    let mut clr_cur = ConptyCursor::default();
    clr_cur.advance("\x1b[22;8H", 100, 31);
    assert_eq!(
        clr_cur.relativize("\x1b[2J\x1b[Hmysql> ", 100, 31),
        "\x1b[2J\x1b[Hmysql> "
    );
    assert_eq!((clr_cur.row, clr_cur.col), (0, 7));

    // 7. Alt-screen pager (`less` inside `psql`) preserves primary cursor across `?1049h` / `?1049l`:
    let mut alt_cur = ConptyCursor::default();
    alt_cur.advance("\x1b[22;8H", 100, 31);
    alt_cur.advance("\x1b[?1049h\x1b[1;1HPAGER ROW\x1b[?1049l", 100, 31);
    assert_eq!((alt_cur.row, alt_cur.col), (21, 7));
    assert_eq!(alt_cur.relativize("\x1b[22;8H\\q\x1b[K", 100, 31), "\x1b[8G\\q\x1b[K");
}

#[test]
fn native_prompt_normalization_and_repl_cur_abs_seed_work() {
    // TIPTOP ERP ksh native prompt (expanded & unexpanded `$PWD` fallback)
    assert_eq!(
        normalize_shell_prompt("<toptst:/u1/toptst> ", "tiptop", "T100-AP", "/u1/toptst"),
        "<toptst:/u1/toptst>"
    );
    assert_eq!(
        normalize_shell_prompt("<toptst:$PWD> ", "tiptop", "T100-AP", "/u1/toptst/ap"),
        "<toptst:/u1/toptst/ap>"
    );
    // Ubuntu/Debian Bash 5 PS1 with OSC 0 window title + readline \x01/\x02 + ANSI SGR colors
    assert_eq!(
        normalize_shell_prompt(
            "\x01\x1b]0;ubuntu@web01: ~/app\x07\x02\x01\x1b[01;32m\x02ubuntu@web01\x01\x1b[00m\x02:\x01\x1b[01;34m\x02~/app\x01\x1b[00m\x02$ ",
            "ubuntu",
            "web01",
            "/home/ubuntu/app"
        ),
        "ubuntu@web01:~/app$"
    );
    // CentOS 7 / Bash 4.2 fallback expansion (`\u`, `\h`, `\W`, `\$`, `\[...\]`)
    assert_eq!(
        normalize_shell_prompt(
            "\\[\\e[32m\\][\\u@\\h \\W]\\$\\[\\e[0m\\] ",
            "root",
            "db01.corp.local",
            "/root"
        ),
        "[root@db01 ~]#"
    );
    // 2-line Starship-style prompt collapses cleanly
    assert_eq!(
        normalize_shell_prompt("\n~/proj (main)\n❯ ", "dev", "mac", "/home/dev/proj"),
        "~/proj (main) ❯"
    );
    // Bare/generic shell prompts fall back to empty so structured `[user@host dir]$` renders
    assert_eq!(normalize_shell_prompt("$ ", "user", "host", "/tmp"), "");
    assert_eq!(normalize_shell_prompt("# ", "root", "host", "/root"), "");
    assert_eq!(normalize_shell_prompt("bash-5.1# ", "root", "host", "/root"), "");
    assert_eq!(normalize_shell_prompt("-sh-4.2$ ", "user", "host", "/tmp"), "");

    // Smart REPL `cur_abs` seed emits strictly the live prompt line (never replaying banner or old queries)
    let mut vt = VtGrid::new(100, 24);
    vt.feed("mysql: [Warning] Using a password...\r\nWelcome to the MySQL monitor.\r\nmysql> SHOW DATABASES;\r\n+---+\r\n| a |\r\n+---+\r\nmysql> ");
    let cur_abs = vt.abs_cursor_row();
    let prompt_only = vt.extract_logical_lines_since(cur_abs);
    let (clean_prompt_only, _) = build_clean_output(&prompt_only, &[], true);
    assert_eq!(clean_prompt_only, "mysql>");
    let cur_plain = vt.current_cursor_line_plain();
    assert_eq!(cur_plain, "mysql> ");

    // POSIX hook script syntax safety: never emit broken `*[]` brackets or unquoted `>` in `case` patterns,
    // verify syntax with real `bash -n` and `sh -n` when available, and ensure `<toptst:/u1/toptst>`
    // is never misclassified as an active interactive login menu.
    let shell_bins: Vec<&str> = [
        "/bin/sh",
        "/bin/bash",
        r"C:\Program Files\Git\bin\sh.exe",
        r"C:\Program Files\Git\bin\bash.exe",
    ]
    .into_iter()
    .filter(|p| std::path::Path::new(p).exists())
    .collect();
    for (lp, lb, iz) in [(false, false, true), (true, true, false), (false, true, false)] {
        let script = build_posix_hook_script("deadbeef", lp, lb, iz);
        assert!(
            !script.contains("*[]"),
            "broken POSIX bracket glob in hook script"
        );
        assert!(
            script.contains("stty erase '^?'"),
            "stty erase ^? must stay single-quoted for glob safety"
        );
        for sh_bin in &shell_bins {
            let mut child = std::process::Command::new(sh_bin)
                .arg("-n")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .expect("spawn shell for -n syntax check");
            if let Some(mut stdin) = child.stdin.take() {
                use std::io::Write as _;
                stdin.write_all(script.as_bytes()).expect("write script to shell -n");
            }
            let out = child.wait_with_output().expect("wait shell -n");
            assert!(
                out.status.success(),
                "shell `{}` rejected hook script (lp={}, lb={}, iz={}): stderr={}",
                sh_bin,
                lp,
                lb,
                iz,
                String::from_utf8_lossy(&out.stderr)
            );
        }
    }
    // Also execute the POSIX `sh` prompt-expansion path in real `sh` (when available) to verify
    // `<toptst:$PWD> ` expands cleanly to `<toptst:/...>` with zero stderr.
    if let Some(sh_bin) = shell_bins.first() {
        let script = build_posix_hook_script("deadbeef", false, false, true);
        let test_cmd = format!(
            "PS1='<toptst:$PWD> '; unset BASH_VERSION ZSH_VERSION; eval \"$(cat <<'__AIT_EOF__'\n{}\n__AIT_EOF__\n)\"",
            script
        );
        let out = std::process::Command::new(sh_bin)
            .arg("-c")
            .arg(&test_cmd)
            .output()
            .expect("run POSIX hook eval test");
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            out.status.success() && stderr.trim().is_empty(),
            "POSIX hook runtime eval failed: status={:?}, stderr={:?}",
            out.status,
            stderr
        );
        assert!(
            stdout.contains("__AITM_deadbeef_READY_"),
            "POSIX hook did not emit READY marker: stdout={:?}",
            stdout
        );
    }
    assert!(!looks_like_interactive_login_menu("<toptst:/u1/toptst> "));
    assert!(looks_like_post_menu_shell_prompt("<toptst:/u1/toptst> "));
    assert!(!looks_like_interactive_login_menu("<toptst:/u1/"));
    assert!(looks_like_interactive_login_menu(
        "Please Select (1)正式區:topprd (2)測試區:toptst (3)標準區:topstd (4)Patch:toppth *)Exit [1]:"
    ));
}

#[test]
fn round1_pty_hardening_wire_cmd_flood_and_utf8_carry() {
    // 1. macOS/BSD base64 compatibility + `umask 077` on multi-line Bash/Zsh and Sh commands
    let bash_ml = build_wire_command(ShellKind::Bash, "echo a\necho b", None, false, false);
    assert!(bash_ml.contains("umask 077"));
    assert!(bash_ml.contains("base64 -d 2>/dev/null || base64 -D 2>/dev/null"));

    // 2. POSIX `Sh` trailing `&` and inline `# comment` wrap safely via temp file (no `&;` syntax
    // error and no swallowed `; __ait_emit_d` hang), while normal single-line commands stay fast.
    let sh_fast = build_wire_command(ShellKind::Sh, "echo ok && pwd", None, false, false);
    assert_eq!(sh_fast, "__ait_c; echo ok && pwd; __ait_emit_d\r");

    let sh_bg = build_wire_command(ShellKind::Sh, "sleep 0.1 &", None, false, false);
    assert!(sh_bg.contains("umask 077") && sh_bg.contains("__ait_emit_d"));

    let sh_comment = build_wire_command(ShellKind::Sh, "echo hi # trailing comment", None, false, false);
    assert!(sh_comment.contains("umask 077") && sh_comment.contains("__ait_emit_d"));

    // Execute the generated `Sh` wire command with `# comment` in real POSIX `sh` when available
    let sh_bin = ["/bin/sh", r"C:\Program Files\Git\bin\sh.exe"]
        .into_iter()
        .find(|p| std::path::Path::new(p).exists());
    if let Some(sh_bin) = sh_bin {
        let wire_no_cr = sh_comment.trim_end_matches('\r');
        let test_script = format!(
            "__ait_c(){{ echo MARK_C; }}; __ait_emit_d(){{ echo MARK_D_$?; }}; {}",
            wire_no_cr
        );
        let out = std::process::Command::new(sh_bin)
            .arg("-c")
            .arg(&test_script)
            .output()
            .expect("run Sh wire command with comment");
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(
            out.status.success() && stdout.contains("MARK_C") && stdout.contains("hi") && stdout.contains("MARK_D_0"),
            "Sh wire command with # comment failed: status={:?}, stdout={:?}, stderr={:?}",
            out.status,
            stdout,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    // 3. High-throughput VecDeque scrollback flood: 15,000 lines (> 2.5x VT_MAX_SCROLLBACK)
    let mut vt = VtGrid::new(80, 24);
    let mut payload = String::with_capacity(15_000 * 16);
    for i in 0..15_000 {
        use std::fmt::Write as _;
        let _ = writeln!(payload, "line-{:05}", i);
    }
    vt.feed(&payload);
    assert_eq!(vt.scrollback.len(), VT_MAX_SCROLLBACK);
    assert!(vt.dropped_scrollback > 8_000);
    let tail_start = vt.abs_cursor_row().saturating_sub(5);
    let tail = vt.extract_logical_lines_since(tail_start);
    assert!(tail.iter().any(|l| l.plain.contains("line-14999")));

    // 4. UTF-8 8KB boundary carry preserves split CJK char EVEN after an earlier invalid byte
    let mut bytes = vec![b'A', 0xFF, b'B'];
    let cjk = "中".as_bytes(); // 3 bytes: E4 B8 AD
    bytes.extend_from_slice(&cjk[..2]); // incomplete trailing 2 bytes
    let prefix = crate::pty::utf8_complete_prefix_len(&bytes);
    assert_eq!(prefix, 3, "must hold back incomplete trailing CJK bytes even with prior invalid byte");
}

#[test]
fn round2_fullscreen_tui_shell_hooks_and_quote_tokenizer() {
    // 1. Quote-preserving tokenizer keeps paths & env values containing spaces intact
    let ssh_words = split_shell_words_preserving_quotes(
        r#"ssh -i "/my keys/id_ed25519" -o 'ProxyCommand=nc %h %p' root@10.0.2.200"#,
    );
    assert_eq!(
        ssh_words,
        vec![
            "ssh",
            "-i",
            "\"/my keys/id_ed25519\"",
            "-o",
            "'ProxyCommand=nc %h %p'",
            "root@10.0.2.200",
        ]
    );
    match classify_and_rewrite_command(
        r#"ssh -i "/my keys/id_ed25519" root@10.0.2.200"#,
        ShellKind::Bash,
        "r2ssh",
        100,
        30,
    ) {
        LauncherPlan::HookedNested { rewritten, .. } => {
            assert!(
                rewritten.contains("\"/my keys/id_ed25519\""),
                "rewritten ssh command must preserve quoted key path: {}",
                rewritten
            );
        }
        other => panic!("expected HookedNested for quoted ssh key, got {:?}", other),
    }
    match classify_and_rewrite_command(
        r#"docker exec -it -e "FOO=hello world" app_ctr bash"#,
        ShellKind::Bash,
        "r2doc",
        100,
        30,
    ) {
        LauncherPlan::HookedNested { rewritten, .. } => {
            assert!(
                rewritten.contains("\"FOO=hello world\""),
                "rewritten docker exec must preserve quoted env arg: {}",
                rewritten
            );
        }
        other => panic!("expected HookedNested for docker exec with quoted env, got {:?}", other),
    }

    // 2. Multilingual launcher rejection detector catches zh_CN / ja_JP / en_US errors
    assert!(looks_like_launcher_exec_rejection("su: 权限不够"));
    assert!(looks_like_launcher_exec_rejection("sudo: 不允许执行该命令"));
    assert!(looks_like_launcher_exec_rejection("ssh: 无效选项 -- t"));
    assert!(looks_like_launcher_exec_rejection("su: 不正なオプション -- c"));
    assert!(looks_like_launcher_exec_rejection("docker: unrecognized option '--bad'"));
    assert!(!looks_like_launcher_exec_rejection("Last login: Sat Dec 5 2026"));

    // 3. Nested loader length budget stays compact (< 2400 bytes for standard, < 2600 bytes with /etc/profile)
    let nested_loader = build_nested_posix_loader_cmd("r2nest01", 100, 30, false);
    assert!(
        nested_loader.len() < 2400,
        "nested loader exceeded 2400 byte budget: {} bytes",
        nested_loader.len()
    );
    let nested_profile_loader = build_nested_posix_loader_cmd("r2nest01", 100, 30, true);
    assert!(
        nested_profile_loader.len() < 2600,
        "nested profile loader exceeded 2600 byte budget: {} bytes",
        nested_profile_loader.len()
    );

    // 4. Full POSIX hook preserves Zsh precmd_functions / preexec_functions & chains Bash PROMPT_COMMAND
    let full_hook = build_posix_hook_script("r2hook01", false, false, true);
    assert!(
        full_hook.contains("${precmd_functions:#__ait_emit_d}"),
        "Zsh hook must preserve existing precmd_functions"
    );
    assert!(
        full_hook.contains("${preexec_functions:#__ait_c}"),
        "Zsh hook must preserve existing preexec_functions"
    );
    assert!(full_hook.contains("_apc="), "Bash hook must save pre-existing PROMPT_COMMAND");

    // 5. Real Bash execution test: verify pre-existing PROMPT_COMMAND runs AND exit code `$?` is intact
    let bash_candidates = [
        "C:\\Program Files\\Git\\bin\\bash.exe",
        "/bin/bash",
        "/usr/bin/bash",
    ];
    if let Some(bash_bin) = bash_candidates.iter().find(|p| std::path::Path::new(p).exists()) {
        let syntax_out = std::process::Command::new(bash_bin)
            .args(["-n", "-c", &full_hook])
            .output()
            .expect("bash -n on full hook");
        assert!(
            syntax_out.status.success(),
            "bash -n failed on full POSIX hook: {}",
            String::from_utf8_lossy(&syntax_out.stderr)
        );

        // Simulate a Starship/direnv user who already set PROMPT_COMMAND before Atermio loads its hook:
        // call __ait_emit_d once for READY boot, then run `false` and call __ait_emit_d for D_1.
        let chain_test = format!(
            "AIT_CHAIN_COUNT=0\nPROMPT_COMMAND='AIT_CHAIN_COUNT=$((AIT_CHAIN_COUNT+1)); printf \"CHAIN=%s\\n\" \"$AIT_CHAIN_COUNT\"'\n{}\n__ait_emit_d\nfalse\n__ait_emit_d\n",
            full_hook
        );
        let out = std::process::Command::new(bash_bin)
            .args(["-c", &chain_test])
            .output()
            .expect("run Bash PROMPT_COMMAND chaining test");
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(
            out.status.success()
                && stdout.contains("CHAIN=1")
                && stdout.contains("CHAIN=2")
                && stdout.contains("__AITM_r2hook01_READY_")
                && stdout.contains("__AITM_r2hook01_D_1|"),
            "Bash PROMPT_COMMAND chaining or exit-code capture failed: status={:?}, stdout={:?}, stderr={:?}",
            out.status,
            stdout,
            String::from_utf8_lossy(&out.stderr)
        );
    }
}

#[test]
fn round3_readonly_tmp_canvas_epoch_and_vt_fuzz() {
    // 1. Monotonic global canvas_epoch never goes backwards across transitions/reconnects
    let e1 = next_canvas_epoch();
    let e2 = next_canvas_epoch();
    let e3 = next_canvas_epoch();
    assert!(e1 < e2 && e2 < e3, "canvas_epoch must strictly increase: {} {} {}", e1, e2, e3);

    // 2. Zsh hook enables INTERACTIVE_COMMENTS so standalone `# comment` lines never error in Zsh
    let zsh_hook = build_posix_hook_script("r3zsh01", false, false, true);
    assert!(
        zsh_hook.contains("INTERACTIVE_COMMENTS"),
        "Zsh hook must enable INTERACTIVE_COMMENTS"
    );

    // 3. Read-only / non-existent TMPDIR falls back seamlessly to pure in-memory `eval` in real Bash & Sh
    let bash_candidates = [
        "C:\\Program Files\\Git\\bin\\bash.exe",
        "/bin/bash",
        "/usr/bin/bash",
    ];
    if let Some(bash_bin) = bash_candidates.iter().find(|p| std::path::Path::new(p).exists()) {
        let multi_script = "# comment line\nX=hello_ro\necho \"VAL=$X\"\n(exit 42)";
        let wire_bash = build_wire_command(ShellKind::Bash, multi_script, None, false, false);
        let test_bash = format!(
            "TMPDIR=/nonexistent_ro_dir_ait_test_999\n{}\necho \"RC=$?\"\n",
            wire_bash.trim_end_matches('\r')
        );
        let out_bash = std::process::Command::new(bash_bin)
            .args(["-c", &test_bash])
            .output()
            .expect("run Bash read-only TMPDIR fallback test");
        let stdout_bash = String::from_utf8_lossy(&out_bash.stdout);
        assert!(
            out_bash.status.success()
                && stdout_bash.contains("VAL=hello_ro")
                && stdout_bash.contains("RC=42"),
            "Bash read-only TMPDIR fallback failed: status={:?}, stdout={:?}, stderr={:?}",
            out_bash.status,
            stdout_bash,
            String::from_utf8_lossy(&out_bash.stderr)
        );

        let wire_sh = build_wire_command(ShellKind::Sh, multi_script, None, false, false);
        let test_sh = format!(
            "__ait_c(){{ echo MARK_C; }}\n__ait_emit_d(){{ echo \"MARK_D_$?\"; }}\nTMPDIR=/nonexistent_ro_dir_ait_test_999\n{}\n",
            wire_sh.trim_end_matches('\r')
        );
        let out_sh = std::process::Command::new(bash_bin)
            .args(["-c", &test_sh])
            .output()
            .expect("run Sh read-only TMPDIR fallback test");
        let stdout_sh = String::from_utf8_lossy(&out_sh.stdout);
        assert!(
            out_sh.status.success()
                && stdout_sh.contains("MARK_C")
                && stdout_sh.contains("VAL=hello_ro")
                && stdout_sh.contains("MARK_D_42"),
            "Sh read-only TMPDIR fallback failed: status={:?}, stdout={:?}, stderr={:?}",
            out_sh.status,
            stdout_sh,
            String::from_utf8_lossy(&out_sh.stderr)
        );
    }

    // 4. Deterministic VT100 random-chunk fragmentation fuzz test:
    //    Verify VtGrid produces identical logical output, CWD OSC-7, OSC-133, and alt-screen
    //    transitions regardless of arbitrary TCP/PTY split boundaries across 32 pseudo-random schedules.
    let sample_stream = concat!(
        "\x1b]133;A\x07\x1b]7;file://host/var/log/app\x07",
        "\x1b[38;2;56;189;248m[root@ks /var/log/app]# \x1b[0m",
        "echo 中文测试 & progress\r\n",
        "\x1b]133;C\x07",
        "Downloading 10%\rDownloading 50%\rDownloading 100% 完成\r\n",
        "\x1b[?1049h\x1b[2J\x1b[1;1HALT SCREEN FRAME\x1b[?1049l",
        "\x1b[1;32mOK: 多字节宽字符表格对齐检查\x1b[0m\r\n",
        "\x1b]133;D;0\x07",
        "__AITM_fuzznonce_D_0|L3Zhci9sb2cvYXBw|a3M=|cm9vdA==|1|__\r\n"
    );
    let mut baseline_vt = VtGrid::new(80, 24);
    let baseline_res = baseline_vt.feed(sample_stream);
    let baseline_lines: Vec<String> = baseline_vt
        .extract_logical_lines_since(0)
        .into_iter()
        .map(|l| l.plain)
        .collect();
    assert_eq!(baseline_res.alt_screen_transitions, vec![true, false]);
    assert!(!baseline_vt.in_alt_screen);

    let chars: Vec<char> = sample_stream.chars().collect();
    for seed in 1u64..=32u64 {
        let mut state = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let mut vt = VtGrid::new(80, 24);
        let mut alt_events = Vec::new();
        let mut osc_events = Vec::new();
        let mut pos = 0usize;
        while pos < chars.len() {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
            let step = ((state >> 33) as usize % 11) + 1;
            let end = (pos + step).min(chars.len());
            let piece: String = chars[pos..end].iter().collect();
            let res = vt.feed(&piece);
            alt_events.extend(res.alt_screen_transitions);
            osc_events.extend(res.osc_signals);
            pos = end;
        }
        let lines: Vec<String> = vt
            .extract_logical_lines_since(0)
            .into_iter()
            .map(|l| l.plain)
            .collect();
        assert_eq!(lines, baseline_lines, "VT fragmentation mismatch on seed {}", seed);
        assert_eq!(alt_events, baseline_res.alt_screen_transitions, "Alt-screen mismatch on seed {}", seed);
        assert_eq!(osc_events.len(), baseline_res.osc_signals.len(), "OSC signal count mismatch on seed {}", seed);
        assert!(!vt.in_alt_screen);
    }

    // 5. OSC 7 CWD normalization handles POSIX paths, Windows `/C:/...` file URIs, and rejects blanks
    assert_eq!(normalize_osc7_cwd("/var/log/app"), Some("/var/log/app".to_string()));
    assert_eq!(normalize_osc7_cwd("/C:/Users/ops/project"), Some("C:/Users/ops/project".to_string()));
    assert_eq!(normalize_osc7_cwd("   "), None);

    // 6. Fullscreen redraw slicer matches ConPTY split `CSI 2J CSI m CSI H` and never matches delta `CSI H`
    assert_eq!(
        slice_from_fullscreen_redraw("stale\x1b[2J\x1b[m\x1b[Htop - 08:30:19"),
        Some("\x1b[2J\x1b[m\x1b[Htop - 08:30:19")
    );
    assert_eq!(
        slice_from_fullscreen_redraw("stale\x1b[H\x1b[0Jtop - 08:30:19"),
        Some("\x1b[H\x1b[0Jtop - 08:30:19")
    );
    assert_eq!(
        slice_from_fullscreen_redraw("\x1b[?25l\x1b[Htop - 08:30:19"),
        None
    );
}

fn make_test_runtime(kind: ShellKind, native_osc133: bool) -> SessionRuntime {
    SessionRuntime {
        vt: VtGrid::new(80, 24),
        alive: true,
        ready_info: Some(UnifiedSessionInfo {
            session_id: "sess-osc".into(),
            cwd: "/home/dev".into(),
            hostname: "fishbox".into(),
            user: "dev".into(),
            os_name: "Linux".into(),
            os_kernel: "6.8".into(),
            welcome_banner: String::new(),
            shell_kind: kind.as_str().into(),
            is_switch: false,
            prompt: "dev@fishbox ~>".into(),
        }),
        boot_error: None,
        detected_switch: false,
        root_hook_pending: false,
        auto_hook_after_menu: false,
        login_menu_submitted: false,
        auto_hook_gen: 0,
        hook_inject_in_progress: false,
        pre_hook_prompt_hint: String::new(),
        conpty_cursor: ConptyCursor::default(),
        idle_async_start_abs_row: 0,
        idle_async_committed_end_row: 0,
        idle_async_burst_id: None,
        idle_async_last_emitted: String::new(),
        idle_async_last_at: Instant::now() - Duration::from_secs(10),
        idle_async_seq: 0,
        cwd: "/home/dev".into(),
        hostname: "fishbox".into(),
        user: "dev".into(),
        os_name: "Linux".into(),
        os_kernel: "6.8".into(),
        prompt: "dev@fishbox ~>".into(),
        shell_kind: kind,
        shell_stack: vec![ShellFrame {
            nonce: "deadbeef".into(),
            shell_kind: kind,
            cwd: "/home/dev".into(),
            hostname: "fishbox".into(),
            user: "dev".into(),
            os_name: "Linux".into(),
            os_kernel: "6.8".into(),
            prompt: "dev@fishbox ~>".into(),
            is_local: false,
            native_osc133,
            last_c_seq: 0,
            last_d_seq: 0,
        }],
        pending_nest_nonce: None,
        pending_nest_replace: false,
        in_native_canvas: false,
        pending_native_canvas: None,
        active_cmd: ActiveCommandState::default(),
        last_marker_scan_row: 0,
        pre_ready_plain: String::new(),
        pre_ready_saw_tui: false,
        alt_screen_buf: String::new(),
        alt_screen_seq: 0,
        canvas_epoch: 0,
        cmd_raw_since_start: String::new(),
        last_resize_at: Instant::now() - Duration::from_secs(10),
        drop_repl_resize_until: None,
        in_conpty_repaint_burst: false,
        pending_pty_resize: None,
        needs_ps_pre_clear: false,
        needs_win_console_reset: false,
        needs_win_input_flush: false,
        repl: None,
        saw_native_osc133_prompt: native_osc133,
        saw_native_osc133_prompt_end: native_osc133,
        native_osc133_prompt_hint: "dev@fishbox ~>".into(),
        raw_marker_tail: String::new(),
        nested_osc133_saw_prompt_start: false,
    }
}

#[test]
fn osc133_full_lifecycle_coalesced_and_partial_line_nonzero_exit() {
    let mut rt = make_test_runtime(ShellKind::Fish, true);
    // Initial prompt on row 0
    let boot = rt.vt.feed("\x1b]133;A\x07dev@fishbox ~> \x1b]133;B\x07");
    rt.process_native_osc133_events("sess-osc", &boot.osc_events, false, false);
    assert_eq!(rt.prompt, "dev@fishbox ~>");

    // 1. Coalesced single chunk: command echo + 133;C + colored stdout + OSC 7 + 133;D;0 + next prompt
    rt.active_cmd.phase = ActiveCmdPhase::PendingStart;
    rt.active_cmd.raw_command = "cd /var/log; ls".into();
    rt.active_cmd.sent_abs_row = rt.vt.abs_cursor_row();
    let coalesced = "cd /var/log; ls\r\n\x1b]133;C\x07\x1b[32msyslog\x1b[0m\r\nauth.log\r\n\x1b]7;file://fishbox/var/log\x07\x1b]133;D;0\x07\x1b]133;A\x07dev@fishbox /var/log> \x1b]133;B\x07";
    let feed = rt.vt.feed(coalesced);
    for sig in &feed.osc_signals {
        if let OscNativeSignal::Cwd(c) = sig {
            if let Some(norm) = normalize_osc7_cwd(c) {
                rt.cwd = norm.clone();
                rt.shell_stack[0].cwd = norm;
            }
        }
    }
    let outcome = rt.process_native_osc133_events("sess-osc", &feed.osc_events, false, false);
    assert!(outcome.notify_waiters);
    assert_eq!(rt.active_cmd.phase, ActiveCmdPhase::Idle);
    let res = rt.active_cmd.completed.take().expect("command completed");
    assert_eq!(res.exit_code, 0);
    assert_eq!(res.cwd.as_deref(), Some("/var/log"));
    let plain_out = strip_ansi_simple(&res.stdout);
    assert_eq!(plain_out, "syslog\nauth.log");
    assert!(!plain_out.contains("dev@fishbox"), "next prompt must not leak into stdout");
    assert_eq!(rt.prompt, "dev@fishbox /var/log>");

    // 2. Partial line without trailing newline (`printf "bad"`) overwritten by fish `⏎` + non-zero exit 42
    rt.active_cmd.phase = ActiveCmdPhase::PendingStart;
    rt.active_cmd.raw_command = "printf bad; return 42".into();
    rt.active_cmd.sent_abs_row = rt.vt.abs_cursor_row();
    let partial = "printf bad; return 42\r\n\x1b]133;C\x07bad\x1b]133;D;42\x07⏎\r\n\x1b]133;A\x07dev@fishbox /var/log> \x1b]133;B\x07";
    let feed2 = rt.vt.feed(partial);
    rt.process_native_osc133_events("sess-osc", &feed2.osc_events, false, false);
    let res2 = rt.active_cmd.completed.take().expect("partial command completed");
    assert_eq!(res2.exit_code, 42);
    assert_eq!(strip_ansi_simple(&res2.stdout), "bad");
}

#[test]
fn osc133_hooked_bash_strictly_ignores_foreign_starship_c_and_d() {
    let mut rt = make_test_runtime(ShellKind::Bash, false);
    rt.active_cmd.phase = ActiveCmdPhase::PendingStart;
    rt.active_cmd.raw_command = "echo hi".into();
    rt.active_cmd.sent_abs_row = 0;

    let feed = rt.vt.feed("echo hi\r\n\x1b]133;C\x07hi\r\n\x1b]133;D;0\x07\x1b]133;A\x07❯ \x1b]133;B\x07");
    rt.process_native_osc133_events("sess-osc", &feed.osc_events, false, false);
    // Hooked Bash frame MUST stay PendingStart and never complete from foreign Starship OSC 133!
    assert_eq!(rt.active_cmd.phase, ActiveCmdPhase::PendingStart);
    assert!(rt.active_cmd.completed.is_none());
}

#[test]
fn osc133_nested_fish_pushes_native_frame_cleanly() {
    let mut rt = make_test_runtime(ShellKind::Bash, false);
    rt.active_cmd.phase = ActiveCmdPhase::Running;
    rt.active_cmd.raw_command = "fish".into();
    rt.active_cmd.output_start_abs_row = 0;

    let feed = rt.vt.feed("Welcome to fish, the friendly interactive shell\r\n\x1b]133;A\x07dev@fishbox ~> \x1b]133;B\x07");
    let outcome = rt.process_native_osc133_events("sess-osc", &feed.osc_events, false, false);
    assert!(outcome.notify_waiters);
    assert_eq!(rt.shell_stack.len(), 2);
    assert!(rt.shell_stack[1].native_osc133);
    assert_eq!(rt.shell_stack[1].shell_kind, ShellKind::Fish);
    assert_eq!(rt.shell_kind, ShellKind::Fish);
    assert_eq!(rt.active_cmd.phase, ActiveCmdPhase::Idle);
    let res = rt.active_cmd.completed.take().expect("nested fish launch completed");
    assert_eq!(res.exit_code, 0);
    assert!(res.stdout.contains("Welcome to fish"));
    assert_eq!(res.nesting_depth, 1);
}

#[test]
fn osc133_detection_split_and_wire_command_helpers() {
    assert_eq!(
        detect_explicit_osc133_shell_banner("Welcome to fish, the friendly interactive shell\n"),
        Some(ShellKind::Fish)
    );
    assert_eq!(
        detect_explicit_osc133_shell_banner("Welcome to Nushell 0.99.1 (https://nushell.sh)\n"),
        Some(ShellKind::Nushell)
    );
    assert_eq!(detect_explicit_osc133_shell_banner("Welcome to Ubuntu 24.04\n"), None);

    assert_eq!(
        looks_like_non_posix_bootstrap_error("fish: Unsupported use of '&&'."),
        Some(ShellKind::Fish)
    );
    assert_eq!(
        looks_like_non_posix_bootstrap_error("Error: nu::parser::unexpected_eof"),
        Some(ShellKind::Nushell)
    );

    assert_eq!(is_osc133_shell_launcher("fish"), Some(ShellKind::Fish));
    assert_eq!(is_osc133_shell_launcher("sudo /usr/bin/fish -l"), Some(ShellKind::Fish));
    assert_eq!(is_osc133_shell_launcher("fish -c 'echo hi'"), None);
    assert_eq!(is_osc133_shell_launcher("nu"), Some(ShellKind::Nushell));
    assert_eq!(is_osc133_shell_launcher("docker exec -it dev fish"), Some(ShellKind::Fish));
    assert_eq!(is_osc133_shell_launcher("echo fish"), None);

    let (pre, post) = split_at_osc133_c("ls\r\n\x1b]133;C\x07\x1b[?25ltop").expect("split BEL");
    assert_eq!(pre, "ls\r\n\x1b]133;C\x07");
    assert_eq!(post, "\x1b[?25ltop");
    let (pre2, post2) = split_at_osc133_c("ls\r\n\x1b]133;C;cmdline=ls\x1b\\ok").expect("split ST");
    assert_eq!(pre2, "ls\r\n\x1b]133;C;cmdline=ls\x1b\\");
    assert_eq!(post2, "ok");

    // Native OSC 133 wire command must NEVER inject bash `history -s` or POSIX `/tmp/.ait_ml_` wrappers
    let wire_fish = build_wire_command(ShellKind::Fish, "set x 1; echo $x", Some("orig"), false, false);
    assert_eq!(wire_fish, "set x 1; echo $x\r");
    let wire_nu = build_wire_command(ShellKind::Nushell, "ls | where size > 10kb", None, true, false);
    assert_eq!(wire_nu, "ls | where size > 10kb\r");
    assert_eq!(
        classify_and_rewrite_command("su -", ShellKind::Nushell, "abc123", 120, 36),
        LauncherPlan::Normal
    );
}

mod vt100_differential_tests {
    use super::*;
    use proptest::prelude::*;
    use std::num::NonZeroU16;

    fn trim_trailing_empty(mut rows: Vec<String>) -> Vec<String> {
        while rows.last().map_or(false, |l| l.is_empty()) {
            rows.pop();
        }
        rows
    }

    fn vt100_viewport_rows(parser: &vt100::Parser, cols: u16) -> Vec<String> {
        trim_trailing_empty(
            parser
                .screen()
                .rows(0, cols)
                .map(|r| r.trim_end().to_string())
                .collect(),
        )
    }

    #[test]
    fn vt_grid_matches_vt100_crate_on_cursor_erase_sgr_and_cjk() {
        let cases = [
            "hello world\r\nline two\r\n",
            "abc\rXYZ\r\n",
            "\x1b[32mgreen\x1b[0m plain \x1b[1;31mred\x1b[0m\r\n",
            "123456\x1b[3D\x1b[K!\r\n",
            "\u{4e2d}\u{6587}\u{6d4b}\u{8bd5} OK\r\nsecond \u{884c}\r\n",
            "row1\r\nrow2\x1b[1;1HTOP\r\n",
        ];

        for sample in cases {
            let mut grid = VtGrid::new(80, 24);
            let rows_nz = NonZeroU16::new(24).expect("non-zero");
            let cols_nz = NonZeroU16::new(80).expect("non-zero");
            let mut ref_parser = vt100::Parser::new(rows_nz, cols_nz, 0);
            grid.feed(sample);
            ref_parser.process(sample.as_bytes());

            let grid_rows = trim_trailing_empty(grid.viewport_plain_rows());
            let ref_rows = vt100_viewport_rows(&ref_parser, 80);
            assert_eq!(
                grid_rows,
                ref_rows,
                "VtGrid diverged from vt100::Parser on input {:?}",
                sample
            );
            let (ref_r, ref_c) = ref_parser.screen().cursor_position();
            assert_eq!(
                (grid.cursor_row, grid.cursor_col),
                (ref_r as usize, ref_c as usize),
                "Cursor position diverged from vt100::Parser on input {:?}",
                sample
            );
        }
    }

    proptest! {
        #[test]
        fn vt_grid_and_vt100_agree_on_printable_ascii_and_cjk_streams(
            chunks in prop::collection::vec(
                prop_oneof![
                    "[a-zA-Z0-9 _.:/-]{1,24}",
                    Just("\r\n".to_string()),
                    Just("\x1b[32mOK\x1b[0m".to_string()),
                    Just("\u{4e2d}\u{6587}".to_string()),
                ],
                1..24
            )
        ) {
            let mut grid = VtGrid::new(40, 12);
            let rows_nz = NonZeroU16::new(12).expect("non-zero");
            let cols_nz = NonZeroU16::new(40).expect("non-zero");
            let mut ref_parser = vt100::Parser::new(rows_nz, cols_nz, 0);
            for chunk in &chunks {
                grid.feed(chunk);
                ref_parser.process(chunk.as_bytes());
            }
            prop_assert_eq!(
                trim_trailing_empty(grid.viewport_plain_rows()),
                vt100_viewport_rows(&ref_parser, 40)
            );
        }

        #[test]
        fn vt_grid_and_vt100_agree_on_csi_cursor_motion_erase_and_overwrite(
            ops in prop::collection::vec(
                prop_oneof![
                    "[a-zA-Z0-9_]{1,12}",
                    Just("\r\n".to_string()),
                    Just("\r".to_string()),
                    Just("\x1b[K".to_string()),
                    Just("\x1b[2D".to_string()),
                    Just("\x1b[2C".to_string()),
                    Just("\x1b[1A".to_string()),
                    Just("\x1b[1B".to_string()),
                    Just("\x1b[1;1H".to_string()),
                    Just("\x1b[3;5H".to_string()),
                    Just("\x1b[1;33mWARN\x1b[0m".to_string()),
                    Just("\u{6d4b}\u{8bd5}".to_string()),
                ],
                1..32
            )
        ) {
            let mut grid = VtGrid::new(40, 12);
            let rows_nz = NonZeroU16::new(12).expect("non-zero");
            let cols_nz = NonZeroU16::new(40).expect("non-zero");
            let mut ref_parser = vt100::Parser::new(rows_nz, cols_nz, 0);
            for op in &ops {
                grid.feed(op);
                ref_parser.process(op.as_bytes());
            }
            prop_assert_eq!(
                trim_trailing_empty(grid.viewport_plain_rows()),
                vt100_viewport_rows(&ref_parser, 40)
            );
            let (ref_r, ref_c) = ref_parser.screen().cursor_position();
            prop_assert_eq!((grid.cursor_row, grid.cursor_col), (ref_r as usize, ref_c as usize));
        }
    }
}

#[test]
fn non_posix_raw_shell_detection_and_switch_timeout_policy_avoid_false_switch_routing() {
    use super::protocol::{
        detect_non_posix_raw_shell, should_fallback_to_switch_on_handshake_timeout,
    };
    // Pre-injection: Windows OpenSSH cmd.exe & PowerShell degrade cleanly to raw transparent terminal
    assert_eq!(
        detect_non_posix_raw_shell("Microsoft Windows [Version 10.0.22631]\r\nC:\\Users\\admin>", false),
        Some("Windows Command Prompt")
    );
    assert_eq!(
        detect_non_posix_raw_shell("Windows PowerShell\r\nPS C:\\Users\\admin> ", false),
        Some("Windows PowerShell")
    );

    // Post-injection: tcsh/csh, missing base64, and rbash fast-degrade instead of stalling 12s
    assert_eq!(
        detect_non_posix_raw_shell("Bad : modifier in $ (/).\nfreebsd% ", true),
        Some("C Shell (csh/tcsh)")
    );
    assert_eq!(
        detect_non_posix_raw_shell("sh: base64: command not found\n/ # ", true),
        Some("POSIX Shell (No base64)")
    );
    assert_eq!(
        detect_non_posix_raw_shell("-rbash: /tmp/.ait_r: restricted: cannot specify `/' in command names", true),
        Some("Restricted Shell")
    );

    // Real network switches MUST NEVER match raw shell detection, and DO match switch fallback
    assert_eq!(
        detect_non_posix_raw_shell("New H3C Technologies\n<BL3F-JG10-10.0.0.27>", false),
        None
    );
    assert!(should_fallback_to_switch_on_handshake_timeout("New H3C Technologies\n<BL3F-JG10-10.0.0.27>"));
    assert!(should_fallback_to_switch_on_handshake_timeout("Cisco IOS\nCoreRouter#"));
    assert!(should_fallback_to_switch_on_handshake_timeout("Switch>"));

    // Non-POSIX Unix/Windows hosts MUST NOT fall back to switch engine on handshake timeout
    assert!(!should_fallback_to_switch_on_handshake_timeout("Welcome to FreeBSD!\nadmin@bsd-box:~ % "));
    assert!(!should_fallback_to_switch_on_handshake_timeout("C:\\Users\\admin>"));
    assert!(!should_fallback_to_switch_on_handshake_timeout("sh: base64: not found\n/ # "));

    // Idempotent shutdown cleanup guards never panic on empty pools
    crate::remote::close_all_ssh_sessions();
    crate::mcp::close_all_stdio_clients();
    crate::graphical::GraphicalSessionManager::new().close_all();
    crate::device::transport::RawSerialManager::new().close_all();
    crate::recorder::SessionRecorderManager::new().stop_all();
    crate::mcp::InboundMcpServerManager::new().stop();
}

#[test]
fn atomic_state_frame_sequence_is_strictly_monotonic_and_serializes_cleanly() {
    let s1 = next_state_seq();
    let s2 = next_state_seq();
    assert!(s2 > s1);
    let epoch = next_canvas_epoch();
    let frame = UnifiedAtomicStateFrame {
        session_id: "sess-atomic".to_string(),
        seq: s2,
        state: Some(UnifiedSessionStateEvent {
            session_id: "sess-atomic".to_string(),
            phase: "alt_screen".to_string(),
            stack: Vec::new(),
            active_depth: 0,
            session_chain: "root@ks".to_string(),
            is_fullscreen_tui: false,
            canvas_epoch: epoch,
        }),
        canvas_transitions: vec![UnifiedAltScreenEvent {
            session_id: "sess-atomic".to_string(),
            active: true,
            mode: "alt_screen".to_string(),
            allow_hook_inject: false,
            is_fullscreen_tui: false,
            canvas_epoch: epoch,
            initial_data: Some("\x1b[?1049h".to_string()),
        }],
        repl: None,
    };
    let json = serde_json::to_value(&frame).expect("serialize UnifiedAtomicStateFrame");
    assert_eq!(json["seq"], serde_json::json!(s2));
    assert_eq!(json["canvas_transitions"].as_array().map(|a| a.len()), Some(1));
    assert_eq!(json["state"]["canvas_epoch"], serde_json::json!(epoch));
}

#[test]
fn top_anchored_decstbm_preserves_apt_scrollback_and_collapses_pinned_bar_blank_gap() {
    let mut vt = VtGrid::new(90, 8);
    let start_abs = vt.abs_cursor_row();

    // Simulate apt `DPkg::Progress-Fancy`: top-anchored scroll region rows 1..7, pinned Progress on row 8
    vt.feed("Reading package lists... Done\r\n");
    vt.feed("\x1b7\x1b[1;7r\x1b[8;1H\x1b[42m\x1b[30mProgress: [  5%]\x1b[0m [####....]\x1b8");

    // Half-full screen: rows 2..6 are blank above row 7 (Progress), must collapse blank gap!
    let mid_lines: Vec<String> = vt
        .extract_logical_lines_since(start_abs)
        .into_iter()
        .map(|l| l.plain)
        .collect();
    assert_eq!(
        mid_lines,
        vec![
            "Reading package lists... Done".to_string(),
            "Progress: [  5%] [####....]".to_string(),
        ],
        "blank padding rows between output and pinned apt progress bar must collapse"
    );

    // Emit 10 dpkg lines so the 7-row scroll region scrolls multiple times into scrollback
    for i in 1..=10 {
        vt.feed(&format!("Unpacking pkg-{:02} (1.0) ...\r\n", i));
        vt.feed(&format!(
            "\x1b7\x1b[8;1H\x1b[42m\x1b[30mProgress: [{:3}%]\x1b[0m [########]\x1b8",
            i * 10
        ));
    }

    let streamed: Vec<String> = vt
        .extract_logical_lines_since(start_abs)
        .into_iter()
        .map(|l| l.plain)
        .collect();
    assert!(
        streamed.iter().any(|l| l == "Reading package lists... Done"),
        "initial apt line must be preserved in scrollback: {:?}",
        streamed
    );
    for i in 1..=10 {
        let expected = format!("Unpacking pkg-{:02} (1.0) ...", i);
        assert!(
            streamed.iter().any(|l| l == &expected),
            "scrolled dpkg line {:?} must never be dropped: {:?}",
            expected,
            streamed
        );
    }
    assert_eq!(
        streamed.last().map(String::as_str),
        Some("Progress: [100%] [########]")
    );
    // No blank gap line immediately above the pinned Progress bar
    assert_eq!(
        streamed.get(streamed.len().saturating_sub(2)).map(String::as_str),
        Some("Unpacking pkg-10 (1.0) ..."),
        "trailing blank cursor row above Progress must collapse: {:?}",
        streamed
    );

    // apt cleanup: clear row 8 and restore full-screen DECSTBM
    vt.feed("\x1b7\x1b[1;8r\x1b[8;1H\x1b[K\x1b8");
    let finished: Vec<String> = vt
        .extract_logical_lines_since(start_abs)
        .into_iter()
        .map(|l| l.plain)
        .filter(|l| !l.trim().is_empty())
        .collect();
    assert_eq!(finished.len(), 11, "all 11 non-empty apt lines must survive cleanup: {:?}", finished);
    assert!(!finished.iter().any(|l| l.starts_with("Progress:")));
}

#[test]
fn conpty_decstbm_cursor_home_blink_never_promotes_streaming_command_to_tui() {
    // Reproduces the exact Windows ConPTY VT stream captured when a remote Linux command
    // (apt `DPkg::Progress-Fancy` or a DECSTBM pinned-status-bar loop) sets/resets scroll
    // margins via `CSI 1;<rows-1>r` / `CSI 1;<rows>r`: ConPTY swallows `CSI r` and flushes
    // a no-draw cursor-home blink `\x1b[?25l\x1b[H\x1b[?25h`.
    let mut vt = VtGrid::new(90, 12);
    vt.feed("prior-1\r\nprior-2\r\nprior-3\r\nprior-4\r\n__AITM_deadbeef_C_1__\r\n");
    vt.clear_pending_home_draw();
    let output_start = vt.abs_cursor_row();
    assert_eq!(output_start, 5);

    let cmd = "bash -c 'rows=$(tput lines); printf \"\\033[1;$((rows-1))r\"'";

    // Chunk 2 (split packet): ConPTY flushes pure cursor-home blink with ZERO drawn text
    let r_home = vt.feed("\x1b[?25l\x1b[H\x1b[?25h");
    assert!(r_home.tui_signals.min_repositioned_abs_row.is_none());
    assert!(!r_home.tui_signals.hidden_cursor_home_draw);
    assert!(
        !should_promote_primary_tui(&r_home.tui_signals, cmd, output_start),
        "no-draw ConPTY cursor-home blink must never falsely promote into NativeCanvas"
    );

    // Chunk 3 (first log line on row 11) + Chunk 4 (pinned status line on row 12)
    let r_line1 = vt.feed(
        "\x1b[?25l\x1b[?25l\x1b[11;1H\x1b[?25h\r\n\n\x1b[11;1HSetting up demo-service-001 (1.0.1) ...                                                   \r\n\x1b[11;1H\x1b[?25h",
    );
    assert!(!should_promote_primary_tui(&r_line1.tui_signals, cmd, output_start));

    let r_status1 = vt.feed(
        "\x1b[?25l\r\n\n\x1b[11;1H                                                                                          \x1b[30m\x1b[42m\r\n Status:   1 / 18 packages processed \x1b[m  elapsed=0s\x1b[K\x1b[11;1H\x1b[?25h",
    );
    assert!(!should_promote_primary_tui(&r_status1.tui_signals, cmd, output_start));

    // Coalesced case: `\x1b[?25l\x1b[H\x1b[?25h` followed in the SAME read chunk by `\x1b[11;1H` draw
    let r_coalesced = vt.feed(
        "\x1b[?25l\x1b[H\x1b[?25h\x1b[?25l\r\n\n\x1b[11;1HSetting up demo-service-002 (1.0.2) ...                                                   \x1b[30m\x1b[42m\r\n Status:   2 / 18 packages processed \x1b[m  elapsed=0s\x1b[K\x1b[11;1H\x1b[?25h",
    );
    assert!(
        !should_promote_primary_tui(&r_coalesced.tui_signals, cmd, output_start),
        "coalesced no-draw cursor-home + row-11 draw must record row 11, not row 0"
    );

    // Short-run exit trap: `\x1b[1;12r` -> `\x1b[?25l\x1b[H\x1b[?25h` then `\x1b[12;1H\x1b[K`
    let r_exit_home = vt.feed("\x1b[?25l\x1b[H\x1b[?25h");
    assert!(r_exit_home.tui_signals.min_repositioned_abs_row.is_none());
    assert!(!should_promote_primary_tui(&r_exit_home.tui_signals, cmd, output_start));
    let r_exit_clear = vt.feed("\x1b[?25l\x1b[12;1H\x1b[K\x1b[?25h");
    assert!(r_exit_clear.tui_signals.min_repositioned_abs_row.is_none());
    assert!(!should_promote_primary_tui(&r_exit_clear.tui_signals, cmd, output_start));

    // Real apt DPkg::Progress-Fancy on a half-empty ConPTY screen (output_start = 2)
    let mut vt_apt = VtGrid::new(90, 12);
    vt_apt.feed("welcome-1\r\n__AITM_deadbeef_C_1__\r\n");
    vt_apt.clear_pending_home_draw();
    let apt_start = vt_apt.abs_cursor_row();
    assert_eq!(apt_start, 2);
    for chunk in [
        "\x1b[?25l\x1b[H\x1b[?25h",
        "\x1b[?25l\x1b[3;1H\x1b[?25h",
        "Preparing to unpack .../pkg-1.deb ...\r\n",
        "\x1b[?25l\x1b[30m\x1b[42m\x1b[12;1HProgress: [  5%]\x1b[m [####....]\x1b[4;1H\x1b[?25h",
        "\x1b[?25l\x1b[H\x1b[?25h",
        "\x1b[?25l\x1b[12;1H\x1b[K\x1b[11;1H\x1b[?25h",
    ] {
        let res = vt_apt.feed(chunk);
        assert!(
            !should_promote_primary_tui(&res.tui_signals, "apt install -y demo", apt_start),
            "apt DECSTBM chunk {:?} must stay in Block Stream",
            chunk
        );
    }

    // Split-chunk real primary-buffer TUI (`\x1b[?25l\x1b[1;1H` followed by `top - ...` while
    // cursor stays hidden) MUST still promote cleanly, whereas visible-cursor exit positioning
    // (`\x1b[?25h\x1b[10;1H\r\n` followed by `claude --resume`) MUST NOT leak into chunk 2.
    let mut vt_split_top = VtGrid::new(90, 12);
    vt_split_top.feed("r0\r\nr1\r\nr2\r\nr3\r\nr4\r\n");
    let top_start = vt_split_top.abs_cursor_row();
    let r_top_1 = vt_split_top.feed("\x1b[?25l\x1b[1;1H");
    assert!(r_top_1.tui_signals.min_repositioned_abs_row.is_none());
    let r_top_2 = vt_split_top.feed("top - 19:00:00 up 1 day");
    assert!(r_top_2.tui_signals.hidden_cursor_home_draw);
    assert_eq!(r_top_2.tui_signals.min_repositioned_abs_row, Some(0));
    assert!(should_promote_primary_tui(&r_top_2.tui_signals, "top", top_start));

    let mut vt_claude_exit = VtGrid::new(90, 12);
    vt_claude_exit.feed("\x1b[?25h\x1b[10;1H\r\n");
    let r_resume = vt_claude_exit.feed("claude --resume abc123\r\n");
    assert!(
        r_resume.tui_signals.min_repositioned_abs_row.is_none(),
        "visible-cursor exit reposition must not bleed into next chunk's resume hint"
    );
}

#[test]
fn gateshell_bastion_tui_menu_detection_and_viewport_snapshot() {
    let menu_text = "\
001: 10.0.1.13-Mail01       10.0.1.13:22    ssh     root    IT
002: 10.0.1.14-Proxy        10.0.1.14:22    ssh     root    IT
\" Sorting: Use \"ctrl+s\" to change sorting mode between NAME, IP and GROUP
[GateShell]";
    assert!(
        looks_like_interactive_login_menu(menu_text),
        "DAS-Security [GateShell] list must be recognized as an interactive login menu"
    );

    let mut vt = VtGrid::new(90, 8);
    vt.feed(
        "\x1b[?1h\x1b[2J\x1b[1;1H\
         \x1b[7m001: 10.0.1.13-Mail01       10.0.1.13:22    ssh     root    IT\x1b[0m\r\n\
         002: 10.0.1.14-Proxy        10.0.1.14:22    ssh     root    IT\r\n\
         \" Sorting: Use \"ctrl+s\" to change sorting mode\r\n\
         [GateShell]",
    );
    assert!(
        vt.has_inverse_video_bar(),
        "reverse-video selection bar must mark the bastion screen as a 2D TUI"
    );
    let snap = vt.render_viewport_ansi();
    assert!(snap.contains("\x1b[?1h"), "viewport snapshot must preserve DECCKM app cursor mode");
    assert!(snap.contains("\x1b[7m"), "viewport snapshot must preserve reverse-video highlight");
    assert!(snap.contains("\x1b[1;1H"), "viewport snapshot must anchor rows via explicit CUP");

    // Simulate pressing Down Arrow: GateShell unhighlights row 1 and highlights row 2 in place
    vt.feed(
        "\x1b[1;1H001: 10.0.1.13-Mail01       10.0.1.13:22    ssh     root    IT\x1b[K\
         \x1b[2;1H\x1b[7m002: 10.0.1.14-Proxy        10.0.1.14:22    ssh     root    IT\x1b[0m\x1b[K",
    );
    let snap_after = vt.render_viewport_ansi();
    assert_eq!(
        snap_after.matches("001: 10.0.1.13-Mail01").count(),
        1,
        "row 001 must be updated in place rather than duplicated"
    );
    assert_eq!(
        snap_after.matches("002: 10.0.1.14-Proxy").count(),
        1,
        "row 002 must be updated in place rather than duplicated"
    );

    // Regression guard: Windows ConPTY startup `\x1b[?25l\x1b[2J\x1b[H\x1b[?25h` followed by
    // a normal Linux MOTD + Last login + `[root@ks ~]# ` prompt must NEVER trigger pre-ready TUI
    // classification (`has_inverse_video_bar`, `mode_app_cursor`, `in_alt_screen`, or login menu).
    let mut conpty_linux = VtGrid::new(100, 24);
    let c1 = conpty_linux.feed("\x1b[?25l\x1b[2J\x1b[m\x1b[H\x1b[?25h");
    assert!(c1.tui_signals.hidden_cursor_clear_screen);
    assert!(!conpty_linux.in_alt_screen);
    assert!(!conpty_linux.mode_app_cursor);
    assert!(!conpty_linux.mode_mouse_tracking);
    assert!(!conpty_linux.has_inverse_video_bar());

    conpty_linux.feed(
        "\x1b[?25l\x1b[1;1HActivate the web console with: systemctl enable --now cockpit.socket\r\n\r\n\
         Last login: Fri Dec 11 10:11:08 2026 from 10.0.101.10\r\n\
         [root@ks ~]# \x1b[?25h",
    );
    assert!(!conpty_linux.has_inverse_video_bar());
    assert!(!conpty_linux.mode_app_cursor);
    let plain = conpty_linux
        .extract_logical_lines_since(0)
        .iter()
        .map(|l| l.plain.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        !looks_like_interactive_login_menu(&plain),
        "normal Linux MOTD + root prompt must stay in Smart Block Stream"
    );
    assert!(looks_like_strict_posix_prompt("[root@ks ~]#"));

    // Regression guard: `build_welcome_banner` must preserve genuine MOTD/Last-login lines while
    // cutting off completely before chunked `_ahb` bootstrap lines and their wrapped base64 tails.
    let pre_ready = concat!(
        "Activate the web console with: systemctl enable --now cockpit.socket\n",
        "Last login: Tue Dec 15 10:47:10 2026 from 10.0.2.202\n",
        "[root@ks ~]#  stty -echo 2>/dev/null\n",
        "[root@ks ~]#  unset _ahb; _ahb='cm0gLWYgL3RtcC8uYWl0X3JfNjhmYTJmNWk='\n",
        "wrappedBase64ContinuationLineThatMustNeverLeakIntoBanner1234567890=='\n",
        "[root@ks ~]#  _ahb=\"$_ahb\"'WyAkX2FiID0gMCBd'\n",
    );
    let banner = super::output_clean::build_welcome_banner(pre_ready, "68fa2f5i");
    assert_eq!(
        banner,
        "Activate the web console with: systemctl enable --now cockpit.socket\nLast login: Tue Dec 15 10:47:10 2026 from 10.0.2.202"
    );
}

#[test]
fn alt_screen_self_heal_ignores_command_start_and_recovers_chunk_split_command_end() {
    use super::reader_loop::{append_raw_marker_tail, find_unconsumed_raw_marker_offset};

    let nonce = "a1b2c3d4";
    let mut rt = make_test_runtime(ShellKind::Bash, false);
    rt.shell_stack[0].nonce = nonce.to_string();
    rt.shell_stack[0].last_c_seq = 5;
    rt.shell_stack[0].last_d_seq = 4;
    rt.ready_info = Some(UnifiedSessionInfo {
        session_id: "sess-alt".into(),
        cwd: "/root".into(),
        hostname: "ks".into(),
        user: "root".into(),
        os_name: "Rocky Linux 9".into(),
        os_kernel: "5.14".into(),
        welcome_banner: String::new(),
        shell_kind: "bash".into(),
        is_switch: false,
        prompt: "[root@ks ~]#".into(),
    });
    rt.active_cmd.phase = ActiveCmdPhase::Running;
    rt.vt.in_alt_screen = true;

    // Regression guard (`watch -n 1 date` / `tmux new -s test1`): the command's own `C` marker
    // and previously consumed `D` marker sitting in `raw_marker_tail` MUST NEVER eject alt-screen!
    append_raw_marker_tail(
        &mut rt.raw_marker_tail,
        &format!(
            "__AITM_{n}_D_0|L3Jvb3Q=|a3M=|cm9vdA==|4|__\r\n__AITM_{n}_C_5__\r\n\x1b[?1049h\x1b[1;1HEvery 1.0s: date",
            n = nonce
        ),
    );
    assert_eq!(
        find_unconsumed_raw_marker_offset(&rt),
        None,
        "stale D_4 and current C_5 must never falsely exit alt-screen"
    );

    // Partial chunk-split D_5 (no closing `__` yet) must also wait cleanly
    append_raw_marker_tail(
        &mut rt.raw_marker_tail,
        &format!("\r\n__AITM_{n}_garbage__AITM_{n}_D_0|L3Jvb3Q=", n = nonce),
    );
    assert_eq!(find_unconsumed_raw_marker_offset(&rt), None);

    // Second half of chunk-split D_5 arrives -> must self-heal and point straight at D_5
    append_raw_marker_tail(&mut rt.raw_marker_tail, "|a3M=|cm9vdA==|5|__\r\n");
    let off = find_unconsumed_raw_marker_offset(&rt)
        .expect("complete unconsumed D_5 must trigger alt-screen self-heal and Pass 1 recovery");
    assert!(
        rt.raw_marker_tail[off..].starts_with(&format!("__AITM_{}_D_0|", nonce)),
        "returned slice must start directly at the fresh D_5 marker, got: {}",
        &rt.raw_marker_tail[off..]
    );
    assert!(matches!(
        parse_protocol_frame(&rt.raw_marker_tail[off..], nonce),
        Some(ProtocolFrame::CommandEnd { seq: Some(5), .. })
    ));
}

#[test]
fn exec_shell_in_place_replacement_and_zsh_histfile_repair() {
    use base64::Engine;

    let nonce = "cafebabe";

    // 1. Exact chained macOS NVM + `exec zsh -l` command must rewrite ONLY the trailing `exec zsh -l`
    //    into `LauncherPlan::HookedReplace` while leaving single-quoted `&&` untouched.
    let nvm_cmd = r#"cp -p ~/.zshrc ~/.zshrc.bak_$(date +%Y%m%d%H%M%S) 2>/dev/null; printf '\nexport NVM_DIR="$HOME/.nvm"\n[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"\n[ -s "$NVM_DIR/bash_completion" ] && . "$NVM_DIR/bash_completion"\n' >> ~/.zshrc && tail -4 ~/.zshrc && exec zsh -l"#;
    match classify_and_rewrite_command(nvm_cmd, ShellKind::Zsh, nonce, 120, 36) {
        LauncherPlan::HookedReplace {
            rewritten,
            inner_nonce,
        } => {
            assert_eq!(inner_nonce, nonce);
            let expected_prefix = r#"cp -p ~/.zshrc ~/.zshrc.bak_$(date +%Y%m%d%H%M%S) 2>/dev/null; printf '\nexport NVM_DIR="$HOME/.nvm"\n[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"\n[ -s "$NVM_DIR/bash_completion" ] && . "$NVM_DIR/bash_completion"\n' >> ~/.zshrc && tail -4 ~/.zshrc && exec sh -c ""#;
            assert!(
                rewritten.starts_with(expected_prefix),
                "unexpected rewritten prefix: {}",
                rewritten
            );
            assert!(rewritten.contains("ZDOTDIR=/tmp/.ait_z_cafebabe exec zsh -l -i"));
            assert!(rewritten.contains("/tmp/.ait_z_cafebabe/.zprofile"));
            assert!(rewritten.ends_with('"'));
        }
        other => panic!("expected HookedReplace for chained exec zsh -l, got {:?}", other),
    }

    // 2. Zsh loader base64 payload must repair poisoned temp HISTFILE & SHELL_SESSION_DIR
    let zsh_login_loader = build_nested_zsh_loader_cmd_opts(nonce, 120, 36, None, true);
    assert!(!zsh_login_loader.contains('$'));
    assert!(!zsh_login_loader.contains('"'));
    assert!(
        zsh_login_loader.len() < 3900,
        "zsh login loader too long: {}",
        zsh_login_loader.len()
    );
    let b64_token = zsh_login_loader
        .split("printf %s ")
        .nth(1)
        .and_then(|s| s.split([' ', '|']).next())
        .expect("b64 payload");
    let decoded = String::from_utf8(
        base64::engine::general_purpose::STANDARD
            .decode(b64_token)
            .expect("valid base64"),
    )
    .expect("utf8");
    assert!(
        decoded.contains(".ait_local_z_") && decoded.contains("HISTFILE=\"$HOME/.zsh_history\""),
        "decoded zshrc must repair poisoned HISTFILE: {}",
        decoded
    );
    assert!(
        decoded.contains("SHELL_SESSION_DIR"),
        "decoded zshrc must sanitize poisoned SHELL_SESSION_DIR"
    );

    // 3. Standalone and variant `exec` forms: `exec -l zsh`, custom path, `exec bash -l`, `exec $SHELL -l`
    for cmd in [
        "exec zsh",
        "exec zsh -l",
        "exec -l zsh",
        "exec /opt/homebrew/bin/zsh -l",
        "exec bash -l",
        "exec bash",
        "exec sh -l",
        "exec $SHELL -l",
        "exec \"$SHELL\" -l",
        "FOO=1 exec zsh -l",
        "echo ready; exec $SHELL -l",
        "false || exec bash -l",
    ] {
        match classify_and_rewrite_command(cmd, ShellKind::Zsh, nonce, 120, 36) {
            LauncherPlan::HookedReplace { rewritten, .. } => {
                assert!(
                    rewritten.contains("exec sh -c \"") || rewritten.contains("exec sh -c '"),
                    "cmd={} -> {}",
                    cmd,
                    rewritten
                );
                if cmd.contains("/opt/homebrew/bin/zsh") {
                    assert!(rewritten.contains("exec /opt/homebrew/bin/zsh -l -i"));
                }
            }
            other => panic!("expected HookedReplace for {:?}, got {:?}", cmd, other),
        }
    }

    // Universal `$SHELL` loader must be zero-`'` (safe inside `exec sh -c '...'`) and stay under Linux N_TTY_BUF_SIZE
    let env_loader = build_exec_env_shell_loader_cmd(nonce, 120, 36, true);
    assert!(!env_loader.contains('\''));
    assert!(
        env_loader.len() < 3900,
        "env shell loader too long: {}",
        env_loader.len()
    );

    // 4. Negative guards: quoted strings, `-c`, scripts, pipes, redirections, non-shell exec must remain Normal
    for cmd in [
        "echo \"foo && exec zsh -l\"",
        "echo 'exec bash -l'",
        "exec zsh -c \"echo hi\"",
        "exec zsh ./script.sh",
        "exec 3>&1",
        "exec >/tmp/out.log",
        "cat file | exec zsh -l",
        "exec /usr/bin/python3",
        "exec zsh -l &",
        "(cd /tmp && exec zsh -l)",
        "if true; then exec zsh -l; fi",
    ] {
        assert_eq!(
            classify_and_rewrite_command(cmd, ShellKind::Zsh, nonce, 120, 36),
            LauncherPlan::Normal,
            "must NOT rewrite {:?}",
            cmd
        );
    }
}

#[test]
fn strict_posix_prompt_rejects_percentages_and_detects_same_shell_hook_loss() {
    // Real macOS / Linux POSIX prompts must pass
    for p in [
        "aestro@AestrodeiMac ~ % ",
        "aestro@AestrodeiMac ~/Projects %",
        "(base) aestro@AestrodeiMac ~ % ",
        "zsh-5.9% ",
        "root@server-01:/etc# ",
        "[dev@prod-web ~]$ ",
    ] {
        assert!(looks_like_strict_posix_prompt(p), "should accept {:?}", p);
    }

    // Percentage progress bars & prose sentences must NEVER trigger POSIX prompt recovery
    for p in [
        "Downloading package@1.2.3 50%",
        "user@10.0.0.1:/tmp/archive.tar.gz   100%",
        "Cloning user@github.com:org/repo... 45%",
        "Sending notification email to alice@example.com $",
        "https://user@example.com/path %",
    ] {
        assert!(!looks_like_strict_posix_prompt(p), "should reject {:?}", p);
    }

    // Same-shell identity & shell-reload heuristics for defense-in-depth anti-hang recovery
    assert!(prompt_matches_current_shell(
        "aestro@AestrodeiMac ~ % ",
        "aestro",
        "AestrodeiMac.local",
        "aestro@AestrodeiMac ~/work %"
    ));
    assert!(!prompt_matches_current_shell(
        "ops@prod-db-01:~$ ",
        "aestro",
        "AestrodeiMac.local",
        "aestro@AestrodeiMac ~ %"
    ));

    assert!(command_may_reload_or_replace_shell("source ~/.zshrc"));
    assert!(command_may_reload_or_replace_shell(". ~/.bashrc"));
    assert!(command_may_reload_or_replace_shell("PROMPT_COMMAND=''"));
    assert!(command_may_reload_or_replace_shell("if true; then exec zsh -l; fi"));
    assert!(!command_may_reload_or_replace_shell("cat ~/.zshrc"));
    assert!(!command_may_reload_or_replace_shell("docker exec -it web ls"));
}
