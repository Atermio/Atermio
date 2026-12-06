// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Fast-path native SSH_ASKPASS mode: executes directly via CreateProcess/execve with ZERO
    // cmd.exe/sh shell parsing (immune to CVE-2024-24576 hostile SSH prompt injection) and exits
    // before Tauri / WebView2 / single-instance locks initialize.
    if let Some(askpass_dir) = std::env::var_os("AITERMINAL_ASKPASS_DIR") {
        let prompt_args: Vec<String> = std::env::args().skip(1).collect();
        let code = aiterminal_lib::remote::run_internal_askpass(
            std::path::Path::new(&askpass_dir),
            &prompt_args,
        );
        std::process::exit(code);
    }

    // Fast-path internal Win32 console helper modes: invoked detached by AITerminal itself
    // to attach to a ConPTY PowerShell console without racing the GUI process's console state
    // or initializing WebView2 / single-instance locks.
    #[cfg(windows)]
    {
        let mut args = std::env::args().skip(1);
        if let Some(flag) = args.next() {
            if flag == "--internal-win-ctrl-c" {
                let code = args
                    .next()
                    .and_then(|s| s.parse::<u32>().ok())
                    .map(aiterminal_lib::pty_shell::win_helper_ctrl_c)
                    .unwrap_or(1);
                std::process::exit(code);
            }
            if flag == "--internal-win-reset-console" {
                let code = args
                    .next()
                    .and_then(|s| s.parse::<u32>().ok())
                    .map(|pid| {
                        let flush = args.next().as_deref() == Some("flush");
                        aiterminal_lib::pty_shell::win_helper_reset_console(pid, flush)
                    })
                    .unwrap_or(1);
                std::process::exit(code);
            }
        }
    }

    aiterminal_lib::run()
}
