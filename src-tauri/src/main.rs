// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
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
