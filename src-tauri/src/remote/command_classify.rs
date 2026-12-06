//! Pure SSH/POSIX shell command classification helpers for inline PTY routing,
//! stdin FIFO pairing, fast-path direct execution, shell `read` variable extraction,
//! background job detection, and leaked wrapper line filtering.

use std::collections::HashSet;
use std::sync::Mutex;
use std::time::Duration;

/// Detects foreground package-manager, image-pull, or file-transfer commands whose native animated
/// progress bars require a real TTY (`isatty(1) == 1`). Wrapping them with `script -qefc` inside
/// the existing inline SSH channel keeps them smoothly in-place with zero full-screen jump.
pub(super) fn is_inline_progress_command(cmd: &str) -> bool {
    let raw = cmd.trim();
    if raw.is_empty() || raw.contains('\n') {
        return false;
    }
    // Never wrap backgrounded, redirected, or piped commands
    if raw.ends_with('&') || raw.contains('|') || raw.contains('>') || raw.contains('<') {
        return false;
    }
    for seg in raw.split("&&").flat_map(|s| s.split(';')) {
        let s = seg.trim();
        if s.is_empty() {
            continue;
        }
        let mut parts = s.split_whitespace();
        let mut prog = match parts.next() {
            Some(p) => p,
            None => continue,
        };
        // Skip sudo / env / time wrappers
        while matches!(prog, "sudo" | "env" | "time" | "nice" | "ionice" | "nohup") || prog.contains('=') {
            prog = match parts.next() {
                Some(p) => p,
                None => break,
            };
        }
        let rest_tokens: Vec<&str> = parts.collect();
        if rest_tokens.iter().any(|&t| matches!(t, "-q" | "--quiet" | "-s" | "--silent" | "-h" | "--help" | "-V" | "--version")) {
            continue;
        }
        let pos: Vec<&str> = rest_tokens.iter().copied().filter(|t| !t.starts_with('-')).collect();
        let sub = pos.first().copied().unwrap_or("").to_ascii_lowercase();
        let sub2 = pos.get(1).copied().unwrap_or("").to_ascii_lowercase();
        let lower = prog.rsplit('/').next().unwrap_or(prog).to_ascii_lowercase();

        let matched = match lower.as_str() {
            "dnf" | "yum" | "apt" | "apt-get" | "zypper" | "apk" | "brew" => matches!(
                sub.as_str(),
                "install"
                    | "reinstall"
                    | "update"
                    | "upgrade"
                    | "dist-upgrade"
                    | "full-upgrade"
                    | "remove"
                    | "erase"
                    | "autoremove"
                    | "makecache"
                    | "download"
                    | "groupinstall"
                    | "add"
                    | "sync"
                    | "fetch"
            ),
            "pacman" => rest_tokens.iter().any(|t| t.starts_with('-') && (t.contains('S') || t.contains('U'))),
            "pip" | "pip3" | "uv" => matches!(sub.as_str(), "install" | "download" | "sync" | "pip"),
            "conda" | "mamba" => matches!(sub.as_str(), "install" | "create" | "update" | "upgrade"),
            "npm" | "pnpm" | "yarn" | "bun" => matches!(sub.as_str(), "i" | "install" | "add" | "up" | "update" | "upgrade" | "ci"),
            "cargo" => matches!(sub.as_str(), "build" | "install" | "update" | "fetch" | "check" | "test" | "run"),
            "docker" | "podman" | "nerdctl" | "crictl" | "ctr" => {
                matches!(sub.as_str(), "pull" | "push" | "build" | "buildx")
                    || (sub == "compose" && matches!(sub2.as_str(), "up" | "pull" | "build"))
                    || (sub == "image" && matches!(sub2.as_str(), "pull" | "push" | "build"))
            }
            "ollama" => matches!(sub.as_str(), "pull" | "push"),
            "wget" | "scp" | "rsync" | "pv" | "aria2c" | "axel" => !rest_tokens.is_empty(),
            "curl" => rest_tokens.iter().any(|&t| matches!(t, "-#" | "--progress-bar" | "-o" | "-O" | "--output")),
            "git" => matches!(sub.as_str(), "clone" | "fetch" | "pull" | "push"),
            "dd" => rest_tokens.iter().any(|t| t.eq_ignore_ascii_case("status=progress")),
            _ => false,
        };
        if matched {
            return true;
        }
    }
    false
}

/// Runtime self-learning cache of unlisted commands discovered to require `/dev/tty` (via `script -qefc`)
static DYNAMIC_INLINE_PTY_COMMANDS: Mutex<Option<HashSet<String>>> = Mutex::new(None);

pub(super) fn extract_base_binary_name(cmd: &str) -> Option<String> {
    let mut parts = cmd.trim().split_whitespace();
    let mut prog = parts.next()?;
    while matches!(prog, "sudo" | "env" | "time" | "nice" | "ionice" | "nohup") || prog.contains('=') {
        prog = parts.next()?;
    }
    let lower = prog.rsplit('/').next().unwrap_or(prog).to_ascii_lowercase();
    if lower.is_empty() {
        None
    } else {
        Some(lower)
    }
}

pub(super) fn is_dynamically_learned_inline_pty(cmd: &str) -> bool {
    if let Some(bin) = extract_base_binary_name(cmd) {
        if let Ok(guard) = DYNAMIC_INLINE_PTY_COMMANDS.lock() {
            if let Some(ref set) = *guard {
                return set.contains(&bin);
            }
        }
    }
    false
}

pub(super) fn remember_dynamic_inline_pty(cmd: &str) {
    if let Some(bin) = extract_base_binary_name(cmd) {
        if !is_trivial_no_stdin_command(&bin) {
            if let Ok(mut guard) = DYNAMIC_INLINE_PTY_COMMANDS.lock() {
                guard.get_or_insert_with(HashSet::new).insert(bin);
            }
        }
    }
}

/// Pure query / builtin utilities that never read interactive stdin, so we skip `mkfifo` overhead for them.
pub(super) fn is_trivial_no_stdin_command(lower_bin: &str) -> bool {
    matches!(
        lower_bin,
        "cd" | "pwd"
            | "echo"
            | "printf"
            | "true"
            | "false"
            | "export"
            | "unset"
            | "alias"
            | "unalias"
            | "history"
            | "type"
            | "which"
            | "whereis"
            | "ls"
            | "ll"
            | "la"
            | "dir"
            | "df"
            | "du"
            | "free"
            | "ps"
            | "uname"
            | "uptime"
            | "whoami"
            | "id"
            | "groups"
            | "w"
            | "who"
            | "last"
            | "hostname"
            | "date"
            | "cal"
            | "env"
            | "printenv"
            | "dmesg"
            | "lsblk"
            | "lscpu"
            | "ip"
            | "ifconfig"
            | "ss"
            | "netstat"
            | "route"
            | "ping"
            | "traceroute"
            | "dig"
            | "nslookup"
            | "mkdir"
            | "rmdir"
            | "touch"
            | "chmod"
            | "chown"
            | "ln"
            | "stat"
            | "file"
            | "wc"
            | "head"
            | "tail"
            | "cat"
            | "grep"
            | "egrep"
            | "fgrep"
            | "find"
            | "locate"
            | "systemctl"
            | "journalctl"
            | "kill"
            | "pkill"
            | "killall"
            | "sleep"
    )
}

/// Inspects a short-lived non-PTY command's output to detect whether an unlisted binary aborted
/// immediately because it tried to read `/dev/tty` or hit EOF on an interactive prompt.
pub(super) fn should_auto_retry_inline_pty(cmd: &str, lines: &[String], exit_code: i32, elapsed: Duration) -> bool {
    let raw = cmd.trim();
    if raw.is_empty()
        || raw.contains('\n')
        || raw.contains('|')
        || raw.contains('>')
        || raw.contains('<')
        || raw.contains("&&")
        || raw.contains(';')
        || raw.ends_with('&')
    {
        return false;
    }
    if elapsed > Duration::from_millis(2500) || lines.is_empty() || lines.len() > 8 {
        return false;
    }
    if let Some(bin) = extract_base_binary_name(raw) {
        if is_trivial_no_stdin_command(&bin) {
            return false;
        }
    }
    let joined = lines.join("\n");
    let lower = joined.to_ascii_lowercase();
    let explicit_tty_err = lower.contains("cannot open /dev/tty")
        || lower.contains("no tty present")
        || lower.contains("a terminal is required to read the password")
        || lower.contains("inappropriate ioctl for device")
        || lower.contains("stdin is not a tty")
        || lower.contains("the input device is not a tty")
        || lower.contains("must be run from a terminal")
        || lower.contains("must be run in a terminal")
        || lower.contains("tcgetattr");
    if explicit_tty_err {
        return true;
    }
    if let Some(last) = lines.iter().rev().find(|l| !l.trim().is_empty()) {
        let lt = last.trim().to_ascii_lowercase();
        let is_unanswered_prompt = lt == "password:"
            || lt == "verify:"
            || lt == "passphrase:"
            || lt == "密码:"
            || lt == "密码："
            || lt.ends_with("[y/n]:")
            || lt.ends_with("[y/n]?")
            || lt.ends_with("(y/n)?")
            || lt.ends_with("[yes/no]:")
            || lt.ends_with("(yes/no)?")
            || lt.ends_with("username:")
            || lt.ends_with("login:")
            || ((lt.ends_with(':') || lt.ends_with('：'))
                && lt.len() <= 80
                && (lt.ends_with("password:")
                    || lt.ends_with("password：")
                    || lt.ends_with("passphrase:")
                    || lt.ends_with("passphrase：")
                    || lt.ends_with("密码:")
                    || lt.ends_with("密码：")
                    || lt.ends_with("口令:")
                    || lt.ends_with("口令：")))
            || (exit_code != 0
                && lt.len() <= 80
                && !lt.starts_with("error")
                && !lt.contains("no such file")
                && !lt.contains("not found")
                && !lt.contains("permission denied")
                && (lt.ends_with("continue?") || lt.ends_with("overwrite?") || lt.ends_with("proceed?")));
        if is_unanswered_prompt {
            return true;
        }
    }
    false
}

/// Detects line-oriented interactive password / setup / confirmation tools that read from
/// `/dev/tty` or `getpass()` (e.g. `vncpasswd`, `passwd`, `smbpasswd`, `htpasswd`, `ssh-keygen`,
/// `ssh-copy-id`, `adduser`, `docker login`) so they run inside an inline PTY (`script -qefc`)
/// with a live stdin FIFO right in place — zero screen jump!
pub(super) fn needs_inline_tty_prompt(cmd: &str) -> bool {
    let raw = cmd.trim();
    if raw.is_empty()
        || raw.contains('\n')
        || raw.ends_with('&')
        || raw.contains('|')
        || raw.contains('<')
    {
        return false;
    }
    if is_dynamically_learned_inline_pty(raw) {
        return true;
    }
    let mut parts = raw.split_whitespace();
    let mut prog = match parts.next() {
        Some(p) => p,
        None => return false,
    };
    while matches!(prog, "sudo" | "env" | "time" | "nice" | "ionice" | "nohup") || prog.contains('=') {
        prog = match parts.next() {
            Some(p) => p,
            None => return false,
        };
    }
    let lower = prog.rsplit('/').next().unwrap_or(prog).to_ascii_lowercase();
    let rest: Vec<&str> = parts.collect();
    if rest
        .iter()
        .any(|&t| matches!(t, "-h" | "--help" | "-V" | "--version"))
    {
        return false;
    }
    let sub = rest
        .iter()
        .copied()
        .find(|t| !t.starts_with('-'))
        .unwrap_or("")
        .to_ascii_lowercase();

    // Password utilities (*passwd except batch-only chpasswd/mkpasswd/makepasswd)
    if lower.ends_with("passwd") && !matches!(lower.as_str(), "chpasswd" | "mkpasswd" | "makepasswd") {
        if lower == "vncpasswd" || lower.ends_with("vncpasswd") {
            return !rest.iter().any(|&t| matches!(t, "-f" | "--filter"));
        }
        if matches!(lower.as_str(), "htpasswd" | "mosquitto_passwd") {
            return !rest
                .iter()
                .any(|t| *t == "--batch" || (t.starts_with('-') && !t.starts_with("--") && (t.contains('b') || t.contains('i') || t.contains('D'))));
        }
        if lower == "smbpasswd" {
            return !rest
                .iter()
                .any(|t| *t == "--stdin" || (t.starts_with('-') && !t.starts_with("--") && (t.contains('s') || t.contains('d') || t.contains('e'))));
        }
        if lower == "passwd" {
            return !rest.iter().any(|&t| {
                matches!(
                    t,
                    "--stdin" | "-S" | "--status" | "-d" | "--delete" | "-l" | "--lock" | "-u" | "--unlock" | "-e" | "--expire"
                )
            });
        }
        return !rest
            .iter()
            .any(|&t| matches!(t, "--stdin" | "--batch" | "--non-interactive" | "-f"));
    }

    // Local executable scripts (`./install.sh`, `./setup`) frequently prompt via `read` or `getpass`
    if prog.starts_with("./") {
        return true;
    }

    match lower.as_str() {
        "vncserver" => !rest
            .iter()
            .any(|&t| matches!(t, "-list" | "-kill" | "-version" | "--version")),
        "sh" | "bash" | "zsh" | "python" | "python3" => {
            !sub.is_empty()
                && !rest
                    .iter()
                    .any(|&t| matches!(t, "-c" | "-m" | "-e" | "-n"))
        }
        "x11vnc" => {
            if let Some(pos) = rest.iter().position(|t| t.eq_ignore_ascii_case("-storepasswd")) {
                let after = rest[pos + 1..]
                    .iter()
                    .take_while(|t| !t.starts_with('-'))
                    .count();
                after < 2
            } else {
                false
            }
        }
        "ssh-copy-id" | "kinit" | "keytool" => true,
        "ssh-keygen" => !rest.iter().any(|t| {
            t.starts_with('-')
                && !t.starts_with("--")
                && t[1..]
                    .chars()
                    .any(|c| matches!(c, 'R' | 'F' | 'H' | 'B' | 'l' | 'i' | 'e' | 'y' | 'Q' | 'M' | 'T' | 'N'))
        }),
        "mysql_secure_installation" | "mariadb-secure-installation" => {
            !rest.iter().any(|&t| matches!(t, "--non-interactive" | "--noninteractive"))
        }
        "adduser" => !rest
            .iter()
            .any(|&t| matches!(t, "--disabled-password" | "--disabled-login" | "--gecos")),
        "chsh" | "chfn" => !rest
            .iter()
            .any(|t| matches!(*t, "--shell" | "--list-shells") || (t.starts_with('-') && !t.starts_with("--") && t[1..].chars().any(|c| matches!(c, 's' | 'l' | 'f' | 'r' | 'w' | 'h' | 'o')))),
        "certbot" => !rest
            .iter()
            .any(|&t| matches!(t, "-n" | "--non-interactive" | "--noninteractive")),
        "gpg" | "gpg2" => rest.iter().any(|&t| {
            matches!(
                t,
                "--gen-key" | "--full-generate-key" | "--quick-generate-key" | "--edit-key" | "--passwd" | "-c" | "--symmetric" | "-d" | "--decrypt"
            )
        }) && !rest.iter().any(|&t| matches!(t, "--batch" | "--passphrase" | "--passphrase-fd" | "--passphrase-file")),
        "cryptsetup" => {
            matches!(
                sub.as_str(),
                "luksformat" | "open" | "luksopen" | "luksaddkey" | "lukschangekey" | "luksremovekey"
            ) && !rest
                .iter()
                .any(|t| *t == "-d" || *t == "-q" || *t == "--batch-mode" || t.starts_with("--key-file"))
        }
        "docker" | "podman" | "nerdctl" => {
            sub == "login"
                && !rest
                    .iter()
                    .any(|t| *t == "-p" || *t == "--password" || *t == "--password-stdin" || t.starts_with("--password="))
        }
        "npm" | "pnpm" | "yarn" => matches!(sub.as_str(), "login" | "adduser"),
        _ => false,
    }
}

/// Detects interactive file confirmation flags (`rm -i`, `cp -i`, `mv -i`).
pub(super) fn is_interactive_file_op(cmd: &str) -> bool {
    let raw = cmd.trim();
    if raw.is_empty() || raw.contains('\n') || raw.ends_with('&') || raw.contains('|') {
        return false;
    }
    let mut parts = raw.split_whitespace();
    let mut prog = match parts.next() {
        Some(p) => p,
        None => return false,
    };
    while matches!(prog, "sudo" | "env" | "time") || prog.contains('=') {
        prog = match parts.next() {
            Some(p) => p,
            None => return false,
        };
    }
    let lower = prog.rsplit('/').next().unwrap_or(prog).to_ascii_lowercase();
    let rest: Vec<&str> = parts.collect();
    matches!(lower.as_str(), "rm" | "cp" | "mv") && rest.iter().any(|t| t.starts_with('-') && t.contains('i'))
}

/// Detects interactive shell `read` prompts (e.g. `read -rsp 'API Key: ' KEY; echo` or
/// a multi-line script containing `read -p ... VAR`) while excluding non-interactive
/// `echo x | read`, `read x <<< y`, and `while read ... done < file` idioms.
pub(super) fn has_interactive_shell_read(cmd: &str) -> bool {
    let raw = cmd.trim();
    if raw.is_empty() {
        return false;
    }
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        // Split top-level segments by `;`, `&&`, `||` outside quotes
        let mut segs: Vec<String> = Vec::new();
        let mut cur = String::new();
        let mut in_s = false;
        let mut in_d = false;
        let mut esc = false;
        let chars: Vec<char> = trimmed.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let c = chars[i];
            if esc {
                cur.push(c);
                esc = false;
                i += 1;
                continue;
            }
            if c == '\\' && !in_s {
                cur.push(c);
                esc = true;
                i += 1;
                continue;
            }
            if c == '\'' && !in_d {
                in_s = !in_s;
                cur.push(c);
                i += 1;
                continue;
            }
            if c == '"' && !in_s {
                in_d = !in_d;
                cur.push(c);
                i += 1;
                continue;
            }
            if !in_s && !in_d {
                if c == '#' && (i == 0 || chars[i - 1].is_whitespace()) {
                    break;
                }
                if c == ';' {
                    segs.push(std::mem::take(&mut cur));
                    i += 1;
                    continue;
                }
                if (c == '&' || c == '|') && i + 1 < chars.len() && chars[i + 1] == c {
                    segs.push(std::mem::take(&mut cur));
                    i += 2;
                    continue;
                }
            }
            cur.push(c);
            i += 1;
        }
        if !cur.trim().is_empty() {
            segs.push(cur);
        }

        for seg in segs {
            let s = seg.trim();
            if s.is_empty() || s.contains("<<<") || s.contains('|') {
                continue;
            }
            // Skip file-redirected read (`read x < file`)
            if s.contains(" < ") || s.contains(" <") {
                continue;
            }
            let mut parts = s.split_whitespace();
            let mut tok = match parts.next() {
                Some(t) => t,
                None => continue,
            };
            while matches!(tok, "builtin" | "command") || (tok.contains('=') && !tok.starts_with('-')) {
                tok = match parts.next() {
                    Some(t) => t,
                    None => break,
                };
            }
            if tok == "read" {
                return true;
            }
        }
    }
    false
}

/// Returns true if a shell `read` invocation requires a real PTY (`script -qefc`) — specifically
/// when `-p` (bash suppresses `-p` prompt unless `[ -t 0 ]`), `-s` (no-echo secret), or `-n`/`-N` is used.
/// Plain `read` / `read var` / `read -r a b` reads directly from FIFO fd 3 via `bash` with zero PTY overhead.
pub(super) fn shell_read_needs_tty(cmd: &str) -> bool {
    let raw = cmd.trim();
    if raw.is_empty() {
        return false;
    }
    for seg in raw.split(&[';', '\n'][..]) {
        let s = seg.trim();
        let mut parts = s.split_whitespace().peekable();
        while let Some(tok) = parts.next() {
            if matches!(tok, "&&" | "||" | "builtin" | "command") || (tok.contains('=') && !tok.starts_with('-')) {
                continue;
            }
            if tok == "read" {
                for opt in parts {
                    if opt == "--" {
                        break;
                    }
                    if !opt.starts_with('-') || opt.len() < 2 {
                        break;
                    }
                    if opt[1..].chars().any(|c| matches!(c, 'p' | 's' | 'n' | 'N')) {
                        return true;
                    }
                }
            }
            break;
        }
    }
    false
}

/// Extracts target shell variable names from a single-line `read` command
/// (e.g. `read -rsp 'API Key: ' KEY; echo` -> `["KEY"]`) so values read inside an
/// inline PTY subshell can be synced back into the parent persistent SSH shell.
pub(super) fn extract_read_var_names(cmd: &str) -> Vec<String> {
    let raw = cmd.trim();
    if raw.is_empty() || raw.contains('\n') {
        return Vec::new();
    }
    // Extract first `;`-separated segment that invokes `read`
    let mut in_s = false;
    let mut in_d = false;
    let mut esc = false;
    let mut read_seg = String::new();
    for ch in raw.chars() {
        if esc {
            read_seg.push(ch);
            esc = false;
            continue;
        }
        if ch == '\\' && !in_s {
            read_seg.push(ch);
            esc = true;
            continue;
        }
        if ch == '\'' && !in_d {
            in_s = !in_s;
            read_seg.push(ch);
            continue;
        }
        if ch == '"' && !in_s {
            in_d = !in_d;
            read_seg.push(ch);
            continue;
        }
        if !in_s && !in_d && ch == ';' {
            if read_seg.trim_start().starts_with("read") {
                break;
            }
            read_seg.clear();
            continue;
        }
        read_seg.push(ch);
    }

    // Tokenize respecting quotes
    let mut tokens: Vec<String> = Vec::new();
    let mut cur = String::new();
    in_s = false;
    in_d = false;
    esc = false;
    for ch in read_seg.chars() {
        if esc {
            cur.push(ch);
            esc = false;
            continue;
        }
        if ch == '\\' && !in_s {
            esc = true;
            continue;
        }
        if ch == '\'' && !in_d {
            in_s = !in_s;
            continue;
        }
        if ch == '"' && !in_s {
            in_d = !in_d;
            continue;
        }
        if !in_s && !in_d && ch.is_whitespace() {
            if !cur.is_empty() {
                tokens.push(std::mem::take(&mut cur));
            }
            continue;
        }
        cur.push(ch);
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }

    let Some(read_pos) = tokens.iter().position(|t| t == "read") else {
        return Vec::new();
    };
    let mut vars = Vec::new();
    let mut idx = read_pos + 1;
    let mut after_double_dash = false;
    while idx < tokens.len() {
        let tok = &tokens[idx];
        if !after_double_dash && tok == "--" {
            after_double_dash = true;
            idx += 1;
            continue;
        }
        if !after_double_dash && tok.starts_with('-') && tok.len() > 1 {
            // Options taking a separate argument when they appear at the end of a flag cluster (e.g. -rsp 'API Key: ', -t 5, -n 1, -d :, -a arr, -i init, -u 3)
            let last_flag = tok.chars().last().unwrap_or(' ');
            if matches!(last_flag, 'p' | 'a' | 'd' | 'i' | 'n' | 'N' | 't' | 'u') {
                idx += 2;
            } else {
                idx += 1;
            }
            continue;
        }
        let is_valid_ident = !tok.is_empty()
            && tok
                .chars()
                .next()
                .map(|c| c.is_ascii_alphabetic() || c == '_')
                .unwrap_or(false)
            && tok.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        if is_valid_ident {
            vars.push(tok.clone());
        }
        idx += 1;
    }
    if vars.is_empty() {
        vars.push("REPLY".to_string());
    }
    vars
}

/// Detects single-line shell state-mutating commands (`VAR=...`, `BODY=$(...)`, `export ...`, `unset ...`)
/// that must run in the parent persistent SSH shell so variables persist across sequential commands.
pub(super) fn is_parent_shell_state_command(trimmed_cmd: &str) -> bool {
    if trimmed_cmd.is_empty()
        || trimmed_cmd.contains('\n')
        || trimmed_cmd.ends_with('&')
        || trimmed_cmd.contains("<<<")
    {
        return false;
    }
    let first_word = trimmed_cmd.split_whitespace().next().unwrap_or("");
    if matches!(first_word, "export" | "unset" | "declare" | "typeset" | "readonly" | "alias" | "unalias")
        && !trimmed_cmd.contains(';')
        && !trimmed_cmd.contains("&&")
        && !trimmed_cmd.contains("||")
        && !trimmed_cmd.contains('|')
    {
        return true;
    }
    // Pure variable assignment: `IDENT=VALUE` with no trailing unquoted command token
    // (properly respects quotes and `$(...)` command substitutions like `BODY=$(python3 -c '...')`)
    let Some(eq_idx) = trimmed_cmd.find('=') else {
        return false;
    };
    let lhs = &trimmed_cmd[..eq_idx];
    if lhs.is_empty()
        || !lhs
            .chars()
            .next()
            .map(|c| c.is_ascii_alphabetic() || c == '_')
            .unwrap_or(false)
        || !lhs.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return false;
    }
    let rhs = &trimmed_cmd[eq_idx + 1..];
    let mut in_s = false;
    let mut in_d = false;
    let mut esc = false;
    let mut paren_depth = 0i32;
    let mut backtick = false;
    for ch in rhs.chars() {
        if esc {
            esc = false;
            continue;
        }
        if ch == '\\' && !in_s {
            esc = true;
            continue;
        }
        if ch == '\'' && !in_d && !backtick {
            in_s = !in_s;
            continue;
        }
        if ch == '"' && !in_s && !backtick {
            in_d = !in_d;
            continue;
        }
        if !in_s && !in_d {
            if ch == '`' {
                backtick = !backtick;
                continue;
            }
            if !backtick {
                if ch == '(' {
                    paren_depth += 1;
                    continue;
                }
                if ch == ')' && paren_depth > 0 {
                    paren_depth -= 1;
                    continue;
                }
                if paren_depth == 0 && (ch.is_whitespace() || matches!(ch, ';' | '|' | '&')) {
                    return false;
                }
            }
        }
    }
    !in_s && !in_d && !backtick && paren_depth == 0
}

/// Inline stdin FIFO + PTY pairing guard:
/// Always pair an open stdin FIFO (`<&3 3>&-`) with an inline PTY (`script -qefc`) so `isatty(1) == 1`
/// and libc stdout never 4KB-block-buffers a prompt into a silent deadlock!
/// Unlisted binaries run first with `</dev/null`, fail fast on EOF, and get auto-upgraded to inline PTY + FIFO.
pub(super) fn needs_inline_stdin_fifo(cmd: &str) -> bool {
    is_inline_progress_command(cmd)
        || needs_inline_tty_prompt(cmd)
        || is_interactive_file_op(cmd)
        || has_interactive_shell_read(cmd)
}

/// Extracts the inner command when a single-line shell command ends with a standalone background `&`
/// (e.g. `firefox &` -> `Some("firefox")`), ignoring `&&`, `>&`, `<&`, `|&`, and `\&`.
pub(super) fn extract_trailing_background_command(cmd: &str) -> Option<&str> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() || trimmed.contains('\n') || !trimmed.ends_with('&') {
        return None;
    }
    let before = &trimmed[..trimmed.len() - 1];
    if before.ends_with('&')
        || before.ends_with('>')
        || before.ends_with('<')
        || before.ends_with('|')
        || before.ends_with('\\')
    {
        return None;
    }
    let inner = before.trim_end();
    if inner.is_empty() {
        None
    } else {
        Some(inner)
    }
}

/// Identifies non-blocking, single-statement user commands (`ls`, `cd`, `pwd`, `ip addr`, `df -h`, etc.)
/// that can execute directly in the persistent shell without forking a job-controlled background subshell
/// or entering the `read -t` polling loop — cutting LAN execution latency to ~2ms in a single TCP packet!
pub(super) fn is_fast_direct_ssh_command(trimmed_cmd: &str) -> bool {
    if trimmed_cmd.is_empty()
        || trimmed_cmd.contains('\n')
        || trimmed_cmd.contains('|')
        || trimmed_cmd.contains(';')
        || trimmed_cmd.contains("&&")
        || trimmed_cmd.contains("||")
        || trimmed_cmd.contains('<')
        || trimmed_cmd.contains('$')
        || trimmed_cmd.contains('`')
        || trimmed_cmd.ends_with('&')
    {
        return false;
    }
    let mut parts = trimmed_cmd.split_whitespace();
    let Some(prog) = parts.next() else {
        return false;
    };
    if prog.contains('/') || prog.contains('=') {
        return false;
    }
    let rest: Vec<&str> = parts.collect();
    if rest.iter().any(|&t| {
        matches!(
            t,
            "-f" | "-F" | "--follow" | "-w" | "--watch" | "-i" | "--interactive" | "monitor" | "mon"
        )
    }) {
        return false;
    }
    let lower = prog.to_ascii_lowercase();
    let sub = rest
        .iter()
        .copied()
        .find(|t| !t.starts_with('-'))
        .unwrap_or("")
        .to_ascii_lowercase();
    match lower.as_str() {
        "cd" | "pwd" | "echo" | "printf" | "true" | "false" | "export" | "unset" | "alias"
        | "unalias" | "history" | "type" | "which" | "whereis" | "umask" | "ls" | "ll" | "la"
        | "dir" | "df" | "free" | "uname" | "uptime" | "whoami" | "id" | "groups" | "w"
        | "who" | "last" | "hostname" | "hostnamectl" | "timedatectl" | "localectl" | "date"
        | "cal" | "env" | "printenv" | "lsblk" | "lscpu" | "lsmod" | "lspci" | "lsusb" | "arch"
        | "nproc" | "ps" | "ip" | "ifconfig" | "ss" | "netstat" | "route" | "arp" | "mkdir"
        | "rmdir" | "touch" | "chmod" | "chown" | "ln" | "stat" | "file" | "wc" | "mount"
        | "findmnt" | "blkid" | "swapon" | "sysctl" | "ulimit" | "getent" | "realpath"
        | "readlink" | "basename" | "dirname" | "md5sum" | "sha256sum" | "dmesg" => true,
        "cat" | "head" | "tail" => rest.iter().any(|t| !t.starts_with('-')),
        "systemctl" => matches!(
            sub.as_str(),
            "status" | "is-active" | "is-enabled" | "is-failed" | "list-units" | "list-unit-files" | "list-timers" | "list-sockets" | "show" | "cat"
        ),
        "docker" | "podman" => matches!(
            sub.as_str(),
            "ps" | "images" | "info" | "version" | "network" | "volume" | "inspect" | "stats"
        ) && (sub != "stats" || rest.iter().any(|t| *t == "--no-stream")),
        "git" => matches!(
            sub.as_str(),
            "status" | "branch" | "log" | "diff" | "show" | "remote" | "rev-parse" | "tag" | "config"
        ),
        _ => false,
    }
}

/// Helper to detect and filter out leaked internal bash compound execution AST statements
/// when an interactive PTY shell unexpectedly echoes commands.
pub(super) fn is_leaked_bash_wrapper_line(s: &str) -> bool {
    let t = s.trim();
    if t == ">" || t == "{" || t == "}" || t == "} </dev/null" || t == "(" || t == ")" {
        return true;
    }
    t.starts_with("> ")
        || t.starts_with("export COLUMNS=")
        || t.starts_with("unset COLUMNS")
        || t.starts_with("export PYTHONUNBUFFERED=")
        || t.starts_with("set -m")
        || t.starts_with("set +m")
        || t.starts_with("trap ':' INT QUIT")
        || t.starts_with("trap ':' CHLD")
        || t.starts_with("trap - CHLD")
        || t.starts_with("history -s ")
        || t.starts_with("__aiterm_")
        || t.starts_with("while kill -0")
        || t.starts_with("if LC_NUMERIC=C read")
        || t.starts_with("if IFS= LC_NUMERIC=C read")
        || t.starts_with("if [ \"$__aiterm_")
        || t.starts_with("if [ \"$PWD\" != \"$__aiterm_")
        || t.starts_with("wait $__aiterm_")
        || (t.starts_with("cd '") && t.ends_with("2>/dev/null;"))
        || t == "cd ~ 2>/dev/null;"
}

#[cfg(test)]
mod command_classify_proptests {
    use super::*;
    use proptest::prelude::*;

    proptest! {
        #[test]
        fn shell_command_classifiers_never_panic_on_arbitrary_utf8(cmd in ".*") {
            let _ = is_inline_progress_command(&cmd);
            let _ = extract_base_binary_name(&cmd);
            let _ = needs_inline_tty_prompt(&cmd);
            let _ = is_interactive_file_op(&cmd);
            let _ = has_interactive_shell_read(&cmd);
            let _ = shell_read_needs_tty(&cmd);
            let vars = extract_read_var_names(&cmd);
            for v in vars {
                prop_assert!(!v.is_empty());
                prop_assert!(v.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'));
            }
            let _ = is_parent_shell_state_command(&cmd);
            let _ = needs_inline_stdin_fifo(&cmd);
            if let Some(bg) = extract_trailing_background_command(&cmd) {
                prop_assert!(!bg.is_empty());
                prop_assert!(cmd.trim().ends_with('&'));
            }
            let _ = is_fast_direct_ssh_command(&cmd);
            let _ = is_leaked_bash_wrapper_line(&cmd);
            let _ = should_auto_retry_inline_pty(&cmd, &[cmd.clone()], 1, Duration::from_millis(200));
        }
    }
}
