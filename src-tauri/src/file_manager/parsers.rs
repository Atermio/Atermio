//! Pure I/O-free remote directory parsers, switch CLI path sanitizers, POSIX shell quoting,
//! and base64 decoding helpers for the File Manager.

use super::RemoteFileInfo;

/// Strictly single-quotes a remote path for POSIX `sh` so `$`, `` ` ``, `"`, `\`, spaces,
/// semicolons, and newlines can never expand or inject remote shell commands.
pub(crate) fn posix_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Validates that a token is a genuine POSIX `ls -la` permission mode string (e.g. `-rw-r--r--`, `drwxr-xr-x+`).
pub(crate) fn is_valid_posix_mode(mode: &str) -> bool {
    let bytes = mode.as_bytes();
    if bytes.len() < 10 {
        return false;
    }
    if !matches!(bytes[0], b'-' | b'd' | b'l' | b'c' | b'b' | b'p' | b's') {
        return false;
    }
    if !bytes[1..10]
        .iter()
        .all(|b| matches!(b, b'r' | b'w' | b'x' | b'-' | b's' | b'S' | b't' | b'T'))
    {
        return false;
    }
    // Optional trailing ACL/SELinux indicators (`+`, `@`, `.`)
    bytes[10..].iter().all(|b| matches!(b, b'+' | b'@' | b'.'))
}

/// Validates that a token is a network switch `dir` permission/attribute field (e.g. `-rw-`, `drw-`, `-rwx`, `drwx`).
pub(crate) fn is_valid_switch_mode(mode: &str) -> bool {
    let bytes = mode.as_bytes();
    if bytes.len() < 3 || bytes.len() > 10 {
        return false;
    }
    if !matches!(bytes[0], b'-' | b'd') {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| matches!(b.to_ascii_lowercase(), b'r' | b'w' | b'x' | b'-' | b's' | b't' | b'h' | b'a' | b'l'))
}

pub(crate) fn is_month_abbrev(s: &str) -> bool {
    matches!(
        s.to_ascii_lowercase().as_str(),
        "jan" | "feb" | "mar" | "apr" | "may" | "jun" | "jul" | "aug" | "sep" | "oct" | "nov" | "dec"
    )
}

pub(crate) fn normalize_switch_base_dir(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches(|c| c == '\r' || c == '\n');
    if trimmed.is_empty() {
        return "flash:/".to_string();
    }
    if trimmed.ends_with(':') {
        format!("{}/", trimmed)
    } else if trimmed.ends_with('/') {
        trimmed.to_string()
    } else {
        format!("{}/", trimmed)
    }
}

/// Parses network switch `dir` output (H3C Comware, Huawei VRP, Cisco IOS/IOS-XE, Ruijie) into RemoteFileInfo.
pub fn parse_switch_dir_output(stdout: &str, fallback_dir: &str) -> (String, Vec<RemoteFileInfo>) {
    let mut base_dir = normalize_switch_base_dir(fallback_dir);
    let mut files = Vec::new();

    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Detect header line: `Directory of flash:` or `Directory of flash:/diagfile/`
        if let Some(rest) = trimmed
            .strip_prefix("Directory of ")
            .or_else(|| trimmed.strip_prefix("directory of "))
        {
            let dir_token = rest.trim().trim_end_matches(|c| c == '\r' || c == '\n');
            if !dir_token.is_empty() {
                base_dir = normalize_switch_base_dir(dir_token);
            }
            continue;
        }

        let parts: Vec<&str> = trimmed.split_whitespace().collect();
        if parts.len() < 6 {
            continue;
        }

        // Column 0: numeric index (0, 1, 2, ...), Column 1: switch attr (-rw-, drw-, -rwx, drwx)
        if !parts[0].chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        if !is_valid_switch_mode(parts[1]) {
            continue;
        }

        let permissions = parts[1].to_string();
        let is_dir = permissions.starts_with('d');

        // Column 2: byte size (or '-' for directories, or comma-formatted numbers like 1,234,567)
        let size_clean = parts[2].replace(',', "");
        let size = if size_clean == "-" {
            0
        } else {
            match size_clean.parse::<u64>() {
                Ok(n) => n,
                Err(_) => continue,
            }
        };

        // Parse date/time and extract filename index:
        // Format A (ISO): 2024-06-09 00:02:37 [+00:00] <filename>
        // Format B (Mon DD YYYY HH:MM:SS): Jan 01 2013 00:00:00 [+00:00] <filename>
        let (modified_str, mut name_start_idx) = if parts[3].contains('-') && parts[3].len() >= 8 && parts.len() >= 6 {
            (Some(format!("{} {}", parts[3], parts[4])), 5usize)
        } else if is_month_abbrev(parts[3]) && parts.len() >= 8 {
            (Some(format!("{} {} {} {}", parts[3], parts[4], parts[5], parts[6])), 7usize)
        } else {
            continue;
        };

        // Optional timezone token (e.g. Cisco IOS `+00:00` or `-05:00`)
        if name_start_idx < parts.len() {
            let maybe_tz = parts[name_start_idx];
            if (maybe_tz.starts_with('+') || maybe_tz.starts_with('-')) && maybe_tz.contains(':') {
                name_start_idx += 1;
            }
        }

        if name_start_idx >= parts.len() {
            continue;
        }

        let name = parts[name_start_idx..].join(" ").trim().to_string();
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }

        let full_path = format!("{}{}", base_dir, name);
        files.push(RemoteFileInfo {
            name,
            path: full_path,
            is_dir,
            is_symlink: false,
            size: if is_dir { 0 } else { size },
            modified: 0,
            modified_str,
            permissions,
            owner: "switch".to_string(),
            group: "flash".to_string(),
            target: None,
        });
    }

    files.sort_by(|a, b| {
        if a.is_dir && !b.is_dir {
            std::cmp::Ordering::Less
        } else if !a.is_dir && b.is_dir {
            std::cmp::Ordering::Greater
        } else {
            a.name.to_lowercase().cmp(&b.name.to_lowercase())
        }
    });

    (base_dir, files)
}

pub(crate) fn looks_like_switch_banner(output: &str) -> bool {
    let lower = output.to_ascii_lowercase();
    lower.contains("new h3c")
        || lower.contains("h3c technologies")
        || lower.contains("huawei")
        || lower.contains("cisco")
        || lower.contains("ruijie")
        || lower.contains("comware")
        || lower.contains("unrecognized command")
        || lower.contains("% invalid input")
        || lower.contains("directory of flash")
        || (lower.contains("copyright") && lower.contains("all rights reserved"))
}

pub(crate) fn sanitize_switch_cli_path(path: &str) -> Result<String, String> {
    let mut trimmed = path.trim();
    // Strip accidental leading slash before switch storage prefix like `/flash:/diagfile`
    if let Some(stripped) = trimmed.strip_prefix('/') {
        if stripped.contains(':') {
            trimmed = stripped;
        }
    }
    if trimmed.contains('\n') || trimmed.contains('\r') || trimmed.contains(';') || trimmed.contains('|') || trimmed.contains('&') {
        return Err("Invalid characters in switch file path".to_string());
    }
    Ok(trimmed.replace("://", ":/"))
}

pub(crate) fn is_switch_binary_extension(path: &str) -> bool {
    let lower = path.trim().to_ascii_lowercase();
    [
        ".bin", ".zip", ".tar", ".gz", ".tgz", ".mdb", ".dat", ".img", ".pkg", ".ipe", ".cc", ".elf", ".so", ".exe",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

pub(crate) fn is_switch_text_extension(path: &str) -> bool {
    let lower = path.trim().to_ascii_lowercase();
    [
        ".cfg", ".txt", ".log", ".conf", ".ini", ".xml", ".json", ".csv", ".pem", ".crt", ".key", ".pub", ".sh", ".py",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

/// Parses POSIX `ls -la` or `ls -la --full-time` output into RemoteFileInfo.
pub fn parse_ls_output(stdout: &str, dir_path: &str) -> Vec<RemoteFileInfo> {
    let mut files = Vec::new();
    let base_dir = if dir_path.ends_with('/') {
        dir_path.to_string()
    } else {
        format!("{}/", dir_path)
    };

    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("total ") {
            continue;
        }

        // Standard ls -la fields:
        // [0: mode, 1: links, 2: owner, 3: group, 4: size, ...]
        let parts: Vec<&str> = trimmed.split_whitespace().collect();
        if parts.len() < 8 {
            continue;
        }

        // Strictly validate POSIX mode string and numeric link count to prevent misparsing banners/errors
        if !is_valid_posix_mode(parts[0]) {
            continue;
        }
        if !parts[1].chars().all(|c| c.is_ascii_digit()) {
            continue;
        }

        let permissions = parts[0].to_string();
        let is_dir = permissions.starts_with('d');
        let is_symlink = permissions.starts_with('l');

        let owner = parts[2].to_string();
        let group = parts[3].to_string();
        let size = parts[4].parse::<u64>().unwrap_or(0);

        // Find file name portion
        // Either full-time (YYYY-MM-DD HH:MM:SS.NNNN +ZZZZ name) or standard (Mon DD HH:MM name)
        let name_start_idx;
        let modified = 0u64;

        if parts[5].contains('-') && parts.len() >= 9 {
            // Full-time format: date time tz name...
            name_start_idx = 8;
        } else {
            // Standard format: month day time name...
            name_start_idx = 8.min(parts.len().saturating_sub(1));
        }

        if name_start_idx >= parts.len() {
            continue;
        }

        let full_name_raw = parts[name_start_idx..].join(" ");
        let (name, target) = if is_symlink && full_name_raw.contains(" -> ") {
            let mut split = full_name_raw.split(" -> ");
            let link_name = split.next().unwrap_or("").trim().to_string();
            let link_target = split.next().map(|s| s.trim().to_string());
            (link_name, link_target)
        } else {
            (full_name_raw, None)
        };

        if name == "." || name == ".." || name.is_empty() {
            continue;
        }

        let full_path = format!("{}{}", base_dir, name);
        let modified_str = if parts.len() >= 8 {
            Some(format!("{} {}", parts[5], parts[6]))
        } else {
            None
        };

        files.push(RemoteFileInfo {
            name,
            path: full_path,
            is_dir,
            is_symlink,
            size: if is_dir { 0 } else { size },
            modified,
            modified_str,
            permissions,
            owner,
            group,
            target,
        });
    }

    // Sort folders first, then alphabetical
    files.sort_by(|a, b| {
        if a.is_dir && !b.is_dir {
            std::cmp::Ordering::Less
        } else if !a.is_dir && b.is_dir {
            std::cmp::Ordering::Greater
        } else {
            a.name.to_lowercase().cmp(&b.name.to_lowercase())
        }
    });

    files
}

pub(crate) fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let clean: Vec<u8> = input
        .bytes()
        .filter(|&b| b != b'=' && !b.is_ascii_whitespace())
        .collect();
    let mut out = Vec::with_capacity((clean.len() * 3) / 4);
    let val = |b: u8| -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };

    let mut chunks = clean.chunks_exact(4);
    for chunk in chunks.by_ref() {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        let c = val(chunk[2])?;
        let d = val(chunk[3])?;
        out.push((a << 2) | (b >> 4));
        out.push((b << 4) | (c >> 2));
        out.push((c << 6) | d);
    }
    let rem = chunks.remainder();
    if rem.len() == 2 {
        let a = val(rem[0])?;
        let b = val(rem[1])?;
        out.push((a << 2) | (b >> 4));
    } else if rem.len() == 3 {
        let a = val(rem[0])?;
        let b = val(rem[1])?;
        let c = val(rem[2])?;
        out.push((a << 2) | (b >> 4));
        out.push((b << 4) | (c >> 2));
    }
    Some(out)
}

#[cfg(test)]
mod file_manager_parser_proptests {
    use super::*;
    use proptest::prelude::*;

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(96))]
        #[test]
        fn file_manager_parsers_and_sanitizers_are_panic_free_on_arbitrary_utf8(
            raw in ".*",
            dir_hint in ".*"
        ) {
            let _ = parse_ls_output(&raw, &dir_hint);
            let _ = parse_switch_dir_output(&raw, &dir_hint);
            let _ = looks_like_switch_banner(&raw);
            let _ = is_switch_binary_extension(&raw);
            let _ = is_switch_text_extension(&raw);
            let _ = decode_base64(&raw);

            let quoted = posix_single_quote(&raw);
            prop_assert!(quoted.starts_with('\''));
            prop_assert!(quoted.ends_with('\''));
            // Unquoting `'\\''` back to `'` inside the outer quotes must recover `raw` exactly.
            let inner = &quoted[1..quoted.len() - 1];
            prop_assert_eq!(inner.replace("'\\''", "'"), raw.as_str());

            if let Ok(clean_switch) = sanitize_switch_cli_path(&raw) {
                prop_assert!(!clean_switch.contains('\n'));
                prop_assert!(!clean_switch.contains('\r'));
                prop_assert!(!clean_switch.contains(';'));
                prop_assert!(!clean_switch.contains('|'));
                prop_assert!(!clean_switch.contains('&'));
            }
        }
    }
}
