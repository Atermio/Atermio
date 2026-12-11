//! User-level OS URI scheme registration (`aiterminal://`, `jms://`, `ssh://`, `telnet://`).
//!
//! Works without Administrator privileges on Windows (`HKCU\Software\Classes`) — including
//! portable `--no-bundle` executables — and via XDG `.desktop` entries on Linux.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtocolRegistrationStatus {
    pub scheme: String,
    pub registered: bool,
    pub registered_command: Option<String>,
    pub supported: bool,
}

pub fn current_exe_path_string() -> String {
    std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default()
}

pub fn is_valid_scheme(scheme: &str) -> bool {
    matches!(
        scheme,
        "aiterminal" | "jms" | "jms2" | "ssh" | "sftp" | "telnet" | "rdp" | "vnc"
    )
}

#[cfg(target_os = "windows")]
fn decode_windows_cmd_output(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => {
            let (decoded, _, _) = encoding_rs::GBK.decode(bytes);
            decoded.into_owned()
        }
    }
}

#[cfg(target_os = "windows")]
pub fn query_scheme_status(scheme: &str) -> ProtocolRegistrationStatus {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    let key = format!(r"HKCU\Software\Classes\{}\shell\open\command", scheme);
    let output = std::process::Command::new("reg")
        .args(["query", &key, "/ve"])
        .creation_flags(CREATE_NO_WINDOW)
        .output();

    let exe = current_exe_path_string().to_lowercase();
    if let Ok(out) = output {
        if out.status.success() {
            let text = decode_windows_cmd_output(&out.stdout);
            for line in text.lines() {
                if let Some(idx) = line.find("REG_SZ") {
                    let cmd = line[idx + 6..].trim().to_string();
                    let matches_us = !exe.is_empty() && cmd.to_lowercase().contains(&exe);
                    return ProtocolRegistrationStatus {
                        scheme: scheme.to_string(),
                        registered: matches_us,
                        registered_command: Some(cmd),
                        supported: true,
                    };
                }
            }
        }
    }
    ProtocolRegistrationStatus {
        scheme: scheme.to_string(),
        registered: false,
        registered_command: None,
        supported: true,
    }
}

#[cfg(target_os = "windows")]
pub fn register_scheme(scheme: &str) -> Result<ProtocolRegistrationStatus, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    if !is_valid_scheme(scheme) {
        return Err(format!("Unsupported URI scheme '{}'", scheme));
    }
    let exe = current_exe_path_string();
    if exe.is_empty() {
        return Err("Unable to resolve AITerminal executable path".to_string());
    }

    let base_key = format!(r"HKCU\Software\Classes\{}", scheme);
    let cmd_key = format!(r"{}\shell\open\command", base_key);
    let desc = format!("URL:AITerminal {} Protocol", scheme.to_uppercase());
    let cmd_val = format!("\"{}\" \"%1\"", exe);

    let steps = [
        vec!["add", &base_key, "/ve", "/d", &desc, "/f"],
        vec!["add", &base_key, "/v", "URL Protocol", "/d", "", "/f"],
        vec!["add", &cmd_key, "/ve", "/d", &cmd_val, "/f"],
    ];

    for args in steps {
        let out = std::process::Command::new("reg")
            .args(&args)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("Failed invoking reg.exe: {}", e))?;
        if !out.status.success() {
            return Err(format!(
                "Registry registration failed: {}",
                decode_windows_cmd_output(&out.stderr)
            ));
        }
    }

    Ok(query_scheme_status(scheme))
}

#[cfg(target_os = "windows")]
pub fn unregister_scheme(scheme: &str) -> Result<ProtocolRegistrationStatus, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    if !is_valid_scheme(scheme) {
        return Err(format!("Unsupported URI scheme '{}'", scheme));
    }
    let base_key = format!(r"HKCU\Software\Classes\{}", scheme);
    let _ = std::process::Command::new("reg")
        .args(["delete", &base_key, "/f"])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    Ok(query_scheme_status(scheme))
}

#[cfg(target_os = "linux")]
pub fn query_scheme_status(scheme: &str) -> ProtocolRegistrationStatus {
    let mime = format!("x-scheme-handler/{}", scheme);
    let out = std::process::Command::new("xdg-mime")
        .args(["query", "default", &mime])
        .output();
    if let Ok(o) = out {
        if o.status.success() {
            let val = String::from_utf8_lossy(&o.stdout).trim().to_string();
            let is_us = val == "aiterminal.desktop";
            return ProtocolRegistrationStatus {
                scheme: scheme.to_string(),
                registered: is_us,
                registered_command: if val.is_empty() { None } else { Some(val) },
                supported: true,
            };
        }
    }
    ProtocolRegistrationStatus {
        scheme: scheme.to_string(),
        registered: false,
        registered_command: None,
        supported: true,
    }
}

#[cfg(target_os = "linux")]
pub fn register_scheme(scheme: &str) -> Result<ProtocolRegistrationStatus, String> {
    if !is_valid_scheme(scheme) {
        return Err(format!("Unsupported URI scheme '{}'", scheme));
    }
    let home = std::env::var("HOME").map_err(|_| "HOME not set".to_string())?;
    let apps_dir = std::path::PathBuf::from(home).join(".local/share/applications");
    std::fs::create_dir_all(&apps_dir).map_err(|e| e.to_string())?;
    let exe = current_exe_path_string();
    let desktop_path = apps_dir.join("aiterminal.desktop");
    let desktop_content = format!(
        "[Desktop Entry]\nType=Application\nName=AITerminal\nExec=\"{}\" %u\nTerminal=false\nMimeType=x-scheme-handler/aiterminal;x-scheme-handler/jms;x-scheme-handler/jms2;x-scheme-handler/ssh;x-scheme-handler/sftp;x-scheme-handler/telnet;x-scheme-handler/rdp;x-scheme-handler/vnc;\n",
        exe
    );
    std::fs::write(&desktop_path, desktop_content).map_err(|e| e.to_string())?;
    let mime = format!("x-scheme-handler/{}", scheme);
    let _ = std::process::Command::new("xdg-mime")
        .args(["default", "aiterminal.desktop", &mime])
        .output();
    Ok(query_scheme_status(scheme))
}

#[cfg(target_os = "linux")]
pub fn unregister_scheme(scheme: &str) -> Result<ProtocolRegistrationStatus, String> {
    Ok(query_scheme_status(scheme))
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
pub fn query_scheme_status(scheme: &str) -> ProtocolRegistrationStatus {
    ProtocolRegistrationStatus {
        scheme: scheme.to_string(),
        registered: false,
        registered_command: None,
        supported: false,
    }
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
pub fn register_scheme(scheme: &str) -> Result<ProtocolRegistrationStatus, String> {
    Err(format!(
        "Runtime URI registration for '{}' is managed by app bundle Info.plist / AndroidManifest on this platform",
        scheme
    ))
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
pub fn unregister_scheme(scheme: &str) -> Result<ProtocolRegistrationStatus, String> {
    Ok(query_scheme_status(scheme))
}
