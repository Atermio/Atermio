pub mod ai;
pub mod completion;
pub mod pty;

use ai::{AiEngine, AiSuggestion, ExecutionReview, RiskLevel};
use pty::{PtyManager, SpawnPtyOptions};
use tauri::{AppHandle, State};

#[tauri::command]
fn spawn_pty(
    app: AppHandle,
    state: State<'_, PtyManager>,
    opts: SpawnPtyOptions,
) -> Result<(), String> {
    state.spawn(app, opts)
}

#[tauri::command]
fn log_debug(msg: String) {
    use std::io::Write;
    let path = std::path::PathBuf::from("E:\\AITerminal\\aiterminal_debug.log");
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{}", msg);
    }
}

#[tauri::command]
fn write_pty(state: State<'_, PtyManager>, id: String, data: String) -> Result<(), String> {
    log_debug(format!("[PTY WRITE] data: {:?} (len={})", data, data.len()));
    state.write(&id, &data)
}

#[tauri::command]
fn resize_pty(
    state: State<'_, PtyManager>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    state.resize(&id, cols, rows)
}

#[tauri::command]
fn close_pty(state: State<'_, PtyManager>, id: String) -> Result<(), String> {
    state.close(&id)
}

#[tauri::command]
fn check_ai_intent(input: String) -> bool {
    AiEngine::is_ai_intent(&input)
}

#[tauri::command]
async fn ask_ai(
    prompt: String,
    context: String,
    api_key: Option<String>,
    base_url: Option<String>,
    model: Option<String>,
    system_prompt: Option<String>,
) -> Result<AiSuggestion, String> {
    AiEngine::generate_suggestion(&prompt, &context, api_key, base_url, model, system_prompt).await
}

#[tauri::command]
async fn review_command_execution(
    goal: String,
    command: String,
    output: String,
    api_key: Option<String>,
    base_url: Option<String>,
    model: Option<String>,
    system_prompt: Option<String>,
) -> Result<ExecutionReview, String> {
    AiEngine::review_execution(&goal, &command, &output, api_key, base_url, model, system_prompt).await
}

#[tauri::command]
fn assess_command_risk(command: String) -> (RiskLevel, Option<String>) {
    AiEngine::assess_risk(&command)
}

#[tauri::command]
async fn test_ai_connection(
    api_key: String,
    base_url: Option<String>,
    model: Option<String>,
) -> Result<String, String> {
    AiEngine::test_connection(&api_key, base_url, model).await
}

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

#[derive(Default, Clone)]
pub struct CommandManager {
    running_pids: Arc<Mutex<HashMap<String, u32>>>,
    cancelled_ids: Arc<Mutex<HashSet<String>>>,
}

impl CommandManager {
    pub fn new() -> Self {
        Self {
            running_pids: Arc::new(Mutex::new(HashMap::new())),
            cancelled_ids: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    pub fn register(&self, id: &str, pid: u32) {
        if let Ok(mut map) = self.running_pids.lock() {
            map.insert(id.to_string(), pid);
        }
    }

    pub fn unregister(&self, id: &str) {
        if let Ok(mut map) = self.running_pids.lock() {
            map.remove(id);
        }
    }

    pub fn cancel(&self, id: &str) -> bool {
        if let Ok(mut set) = self.cancelled_ids.lock() {
            set.insert(id.to_string());
        }

        let pid_opt = if let Ok(mut map) = self.running_pids.lock() {
            map.remove(id)
        } else {
            None
        };

        if let Some(pid) = pid_opt {
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x08000000;
                let mut cmd = std::process::Command::new("taskkill");
                cmd.args(&["/F", "/T", "/PID", &pid.to_string()]);
                cmd.creation_flags(CREATE_NO_WINDOW);
                let _ = cmd.output();
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = std::process::Command::new("kill")
                    .args(&["-9", &pid.to_string()])
                    .output();
            }
            true
        } else {
            false
        }
    }

    pub fn is_cancelled(&self, id: &str) -> bool {
        if let Ok(set) = self.cancelled_ids.lock() {
            set.contains(id)
        } else {
            false
        }
    }

    pub fn clear_cancelled(&self, id: &str) {
        if let Ok(mut set) = self.cancelled_ids.lock() {
            set.remove(id);
        }
    }
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct CommandOutputResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub duration_ms: u64,
}

#[tauri::command]
async fn execute_system_command(
    state: State<'_, CommandManager>,
    execution_id: Option<String>,
    command: String,
    cwd: Option<String>,
) -> Result<CommandOutputResult, String> {
    let start = std::time::Instant::now();
    let exec_id = execution_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let state_inner = state.inner().clone();
    let id_for_task = exec_id.clone();

    let res = tokio::task::spawn_blocking(move || {
        let mut cmd = if cfg!(target_os = "windows") {
            let mut c = std::process::Command::new("powershell.exe");
            let utf8_script = format!(
                "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; {}",
                command
            );
            c.args(&["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &utf8_script]);
            c
        } else {
            let mut c = std::process::Command::new("bash");
            c.args(&["-c", &command]);
            c
        };

        if let Some(ref dir) = cwd {
            if !dir.is_empty() {
                cmd.current_dir(dir);
            }
        }

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::piped());

        let child = cmd.spawn().map_err(|e| format!("执行命令失败: {}", e))?;
        let pid = child.id();
        state_inner.register(&id_for_task, pid);

        let output = child.wait_with_output();
        state_inner.unregister(&id_for_task);

        output.map_err(|e| format!("等待命令输出失败: {}", e))
    })
    .await
    .map_err(|e| format!("执行任务发生异常: {}", e))??;

    let duration_ms = start.elapsed().as_millis() as u64;
    let was_cancelled = state.is_cancelled(&exec_id);
    state.clear_cancelled(&exec_id);

    let stdout = String::from_utf8_lossy(&res.stdout).to_string();
    let mut stderr = String::from_utf8_lossy(&res.stderr).to_string();
    let mut exit_code = res.status.code().unwrap_or(-1);

    if was_cancelled {
        exit_code = 130;
        if stderr.is_empty() {
            stderr = "(命令已被用户手动终止)".to_string();
        } else {
            stderr = format!("{}\n(命令已被用户手动终止)", stderr);
        }
    }

    Ok(CommandOutputResult {
        stdout,
        stderr,
        exit_code,
        duration_ms,
    })
}

#[tauri::command]
fn cancel_system_command(
    state: State<'_, CommandManager>,
    execution_id: String,
) -> Result<bool, String> {
    Ok(state.cancel(&execution_id))
}

#[tauri::command]
fn get_tab_completions(
    input: String,
    cursor_pos: usize,
    cwd: Option<String>,
) -> completion::TabCompletionResult {
    completion::complete_input(&input, cursor_pos, cwd)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let pty_manager = PtyManager::new();
    let command_manager = CommandManager::new();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(pty_manager)
        .manage(command_manager)
        .invoke_handler(tauri::generate_handler![
            log_debug,
            spawn_pty,
            write_pty,
            resize_pty,
            close_pty,
            check_ai_intent,
            ask_ai,
            review_command_execution,
            assess_command_risk,
            test_ai_connection,
            execute_system_command,
            cancel_system_command,
            get_tab_completions
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

