//! Unified Bastion Launcher & Adapter Engine.
//!
//! Covers:
//! 1. External CLI launch compatibility (SecureCRT `/SSH2` for DAS-Security/安恒, Xshell `-url`, PuTTY `-ssh`).
//! 2. Custom URI scheme registration & handling (`aiterminal://`, `jms://`, `ssh://`, `telnet://`).
//! 3. JumpServer REST API v1 asset tree discovery & Connection Token direct connect.
//! 4. Cloud-native ProxyCommand preset templates & interactive menu bastion Expect scripts.

pub mod cli_compat;
pub mod jumpserver;
pub mod protocol_reg;

use cli_compat::{parse_cli_args, parse_uri_launch, ExternalLaunchRequest};
use jumpserver::{JumpServerAsset, JumpServerConfig, JumpServerTestResult};
use protocol_reg::{
    current_exe_path_string, query_scheme_status, register_scheme, unregister_scheme,
    ProtocolRegistrationStatus,
};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};

#[derive(Clone, Default)]
pub struct BastionState {
    pending_launches: Arc<Mutex<Vec<ExternalLaunchRequest>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BastionLauncherInfo {
    pub executable_path: String,
    pub os_platform: String,
    pub securecrt_template: String,
    pub xshell_template: String,
    pub putty_template: String,
    pub protocols: Vec<ProtocolRegistrationStatus>,
}

impl BastionState {
    pub fn new() -> Self {
        Self {
            pending_launches: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub fn enqueue(&self, req: ExternalLaunchRequest) {
        let mut guard = self.pending_launches.lock().unwrap_or_else(|e| e.into_inner());
        guard.push(req);
    }

    pub fn take_all(&self) -> Vec<ExternalLaunchRequest> {
        let mut guard = self.pending_launches.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut *guard)
    }

    /// Processes CLI arguments from either cold-start or `tauri-plugin-single-instance`.
    pub fn handle_incoming_argv(&self, app: &AppHandle, argv: &[String], emit_live: bool) -> bool {
        // argv[0] is typically the executable path
        let slice = if argv.len() > 1 { &argv[1..] } else { argv };
        if let Some(req) = parse_cli_args(slice) {
            if emit_live {
                let _ = app.emit("bastion-external-launch", &req);
            } else {
                self.enqueue(req);
            }
            return true;
        }
        false
    }
}

#[tauri::command]
pub fn bastion_get_launcher_info() -> BastionLauncherInfo {
    let exe = current_exe_path_string();
    let protocols = ["aiterminal", "jms", "ssh", "telnet"]
        .iter()
        .map(|s| query_scheme_status(s))
        .collect();

    BastionLauncherInfo {
        executable_path: exe.clone(),
        os_platform: std::env::consts::OS.to_string(),
        securecrt_template: format!(
            "\"{}\" /T /SSH2 /L %u /PASSWORD %p /P %P %h",
            exe
        ),
        xshell_template: format!("\"{}\" -url ssh://%u:%p@%h:%P", exe),
        putty_template: format!("\"{}\" -ssh %u@%h -P %P -pw %p", exe),
        protocols,
    }
}

#[tauri::command]
pub fn bastion_register_protocol(scheme: String) -> Result<ProtocolRegistrationStatus, String> {
    register_scheme(&scheme.to_lowercase())
}

#[tauri::command]
pub fn bastion_unregister_protocol(scheme: String) -> Result<ProtocolRegistrationStatus, String> {
    unregister_scheme(&scheme.to_lowercase())
}

#[tauri::command]
pub fn bastion_take_pending_launches(
    state: State<'_, BastionState>,
) -> Vec<ExternalLaunchRequest> {
    state.take_all()
}

#[tauri::command]
pub fn bastion_parse_external_input(input: String) -> Result<ExternalLaunchRequest, String> {
    let trimmed = input.trim();
    if trimmed.contains("://") && !trimmed.starts_with('/') && !trimmed.starts_with('-') {
        return parse_uri_launch(trimmed);
    }
    let tokens = shell_split_simple(trimmed);
    parse_cli_args(&tokens)
        .ok_or_else(|| "Unable to parse launch command or URI. Supported: SecureCRT /SSH2, Xshell -url, PuTTY -ssh, jms://, aiterminal://, ssh://".to_string())
}

#[tauri::command]
pub async fn bastion_jumpserver_test(
    config: JumpServerConfig,
) -> Result<JumpServerTestResult, String> {
    jumpserver::test_connection(&config).await
}

#[tauri::command]
pub async fn bastion_jumpserver_list_assets(
    config: JumpServerConfig,
    search: Option<String>,
) -> Result<Vec<JumpServerAsset>, String> {
    jumpserver::list_assets(&config, search.as_deref()).await
}

#[tauri::command]
pub async fn bastion_jumpserver_connect_token(
    config: JumpServerConfig,
    asset_id: String,
    asset_name: String,
    account: String,
    protocol: String,
) -> Result<ExternalLaunchRequest, String> {
    jumpserver::create_connection_token(&config, &asset_id, &asset_name, &account, &protocol).await
}

fn shell_split_simple(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    for ch in input.chars() {
        match quote {
            Some(q) if ch == q => {
                quote = None;
            }
            Some(_) => cur.push(ch),
            None if ch == '"' || ch == '\'' => {
                quote = Some(ch);
            }
            None if ch.is_whitespace() => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            None => cur.push(ch),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}
