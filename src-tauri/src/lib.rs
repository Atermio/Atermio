pub mod ai;
pub mod completion;
pub mod pty;
pub mod remote;

use ai::{AiEngine, AiSuggestion, ExecutionReview, RiskLevel};
use pty::{PtyManager, SpawnPtyOptions};
use tauri::{AppHandle, Emitter, State};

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
    environment: Option<String>,
) -> Result<AiSuggestion, String> {
    AiEngine::generate_suggestion(&prompt, &context, api_key, base_url, model, system_prompt, environment).await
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
    environment: Option<String>,
) -> Result<ExecutionReview, String> {
    AiEngine::review_execution(&goal, &command, &output, api_key, base_url, model, system_prompt, environment).await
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
    pub cwd: Option<String>,
    pub hostname: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct CommandStreamChunk {
    pub execution_id: String,
    pub line: String,
}

#[tauri::command]
async fn execute_system_command(
    app: AppHandle,
    state: State<'_, CommandManager>,
    execution_id: Option<String>,
    command: String,
    cwd: Option<String>,
) -> Result<CommandOutputResult, String> {
    let exec_id = execution_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let exec_id_for_cleanup = exec_id.clone();
    let state_inner = state.inner().clone();
    let app_for_task = app.clone();
    let cwd_for_task = cwd.clone();

    let res = tokio::task::spawn_blocking(move || {
        let id_emit = exec_id.clone();
        let id_cancel = exec_id.clone();
        remote::run_local_command_streaming(
            &exec_id,
            &command,
            cwd_for_task.as_deref(),
            |line| {
                let _ = app_for_task.emit(
                    "command-output-chunk",
                    CommandStreamChunk {
                        execution_id: id_emit.clone(),
                        line: line.to_string(),
                    },
                );
            },
            || state_inner.is_cancelled(&id_cancel),
        )
    })
    .await
    .map_err(|e| format!("执行任务发生异常: {}", e))??;

    state.clear_cancelled(&exec_id_for_cleanup);

    Ok(CommandOutputResult {
        stdout: res.stdout,
        stderr: res.stderr,
        exit_code: res.exit_code,
        duration_ms: res.duration_ms,
        cwd: res.cwd,
        hostname: res.hostname,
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
async fn get_tab_completions(
    input: String,
    cursor_pos: usize,
    cwd: Option<String>,
    session: Option<remote::RemoteSessionConfig>,
) -> Result<completion::TabCompletionResult, String> {
    tokio::task::spawn_blocking(move || {
        completion::complete_input(&input, cursor_pos, cwd, session.as_ref())
    })
    .await
    .map_err(|e| format!("Tab 补全执行失败: {}", e))
}

#[tauri::command]
fn list_serial_ports() -> Result<Vec<String>, String> {
    remote::get_available_serial_ports()
}

#[tauri::command]
async fn execute_session_command(
    app: AppHandle,
    state: State<'_, CommandManager>,
    session: Option<remote::RemoteSessionConfig>,
    execution_id: Option<String>,
    command: String,
    cwd: Option<String>,
) -> Result<CommandOutputResult, String> {
    if let Some(ref sess) = session {
        match sess.session_type.as_str() {
            "serial" => {
                let port_name = sess.serial_port.clone().unwrap_or_else(|| "COM1".to_string());
                let baud = sess.baud_rate.unwrap_or(9600);
                let data_bits = sess.data_bits.unwrap_or(8);
                let stop_bits = sess.stop_bits.unwrap_or(1);
                let parity = sess.parity.clone().unwrap_or_else(|| "none".to_string());
                let res = tokio::task::spawn_blocking(move || {
                    remote::run_serial_command(
                        &port_name,
                        baud,
                        data_bits,
                        stop_bits,
                        &parity,
                        &command,
                        5000,
                    )
                })
                .await
                .map_err(|e| format!("串口异步任务执行失败: {}", e))??;

                return Ok(CommandOutputResult {
                    stdout: res.stdout,
                    stderr: res.stderr,
                    exit_code: res.exit_code,
                    duration_ms: res.duration_ms,
                    cwd: res.cwd,
                    hostname: res.hostname,
                });
            }
            "telnet" => {
                let host = sess.host.clone().unwrap_or_else(|| "127.0.0.1".to_string());
                let port = sess.port.unwrap_or(23);
                let user = sess.user.clone();
                let pass = sess.password.clone();
                let res = tokio::task::spawn_blocking(move || {
                    remote::run_telnet_command(
                        &host,
                        port,
                        user.as_deref(),
                        pass.as_deref(),
                        &command,
                        5000,
                    )
                })
                .await
                .map_err(|e| format!("Telnet 异步任务执行失败: {}", e))??;

                return Ok(CommandOutputResult {
                    stdout: res.stdout,
                    stderr: res.stderr,
                    exit_code: res.exit_code,
                    duration_ms: res.duration_ms,
                    cwd: res.cwd,
                    hostname: res.hostname,
                });
            }
            "ssh" => {
                let sess_clone = sess.clone();
                let exec_id = execution_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                let exec_id_for_cleanup = exec_id.clone();
                let state_inner = state.inner().clone();
                let app_for_ssh = app.clone();
                let cwd_for_ssh = cwd.clone();

                let res = tokio::task::spawn_blocking(move || {
                    let id_emit = exec_id.clone();
                    let id_cancel = exec_id.clone();
                    remote::run_ssh_command_streaming(
                        &sess_clone,
                        &exec_id,
                        &command,
                        cwd_for_ssh.as_deref(),
                        |line| {
                            let _ = app_for_ssh.emit(
                                "command-output-chunk",
                                CommandStreamChunk {
                                    execution_id: id_emit.clone(),
                                    line: line.to_string(),
                                },
                            );
                        },
                        || state_inner.is_cancelled(&id_cancel),
                    )
                })
                .await
                .map_err(|e| format!("SSH 异步任务执行失败: {}", e))??;

                state.clear_cancelled(&exec_id_for_cleanup);

                return Ok(CommandOutputResult {
                    stdout: res.stdout,
                    stderr: res.stderr,
                    exit_code: res.exit_code,
                    duration_ms: res.duration_ms,
                    cwd: res.cwd,
                    hostname: res.hostname,
                });
            }
            _ => {}
        }
    }

    // 本地默认直接走 execute_system_command
    execute_system_command(app, state, execution_id, command, cwd).await
}

#[tauri::command]
async fn get_session_system_metrics(
    session: Option<remote::RemoteSessionConfig>,
) -> Result<remote::SystemMetrics, String> {
    if let Some(sess) = session {
        if sess.session_type == "ssh" {
            let sess_clone = sess.clone();
            return tokio::task::spawn_blocking(move || {
                remote::get_or_create_session_metrics(&sess_clone)
            })
            .await
            .map_err(|e| format!("查询系统监控异常: {}", e))?;
        }
    }
    Ok(remote::get_local_system_metrics())
}

#[tauri::command]
async fn stop_session_monitor(session_id: String) -> Result<(), String> {
    remote::stop_session_monitor(&session_id);
    Ok(())
}

#[tauri::command]
async fn reconnect_ssh_session(
    session: remote::RemoteSessionConfig,
    cwd: Option<String>,
) -> Result<remote::SystemMetrics, String> {
    tokio::task::spawn_blocking(move || {
        remote::reconnect_ssh_session(&session, cwd.as_deref())
    })
    .await
    .map_err(|e| format!("重连任务执行异常: {}", e))?
}

#[tauri::command]
async fn get_session_command_history(
    session: Option<remote::RemoteSessionConfig>,
) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        remote::get_session_command_history(session.as_ref())
    })
    .await
    .map_err(|e| format!("读取原生历史命令失败: {}", e))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let pty_manager = PtyManager::new();
    let command_manager = CommandManager::new();

    // 应用启动时即刻在后台预热本地常驻 PowerShell / Bash 交互通道与 Tab 补全缓存，使命令执行与 Tab 补全零延迟响应
    std::thread::spawn(|| {
        let _ = completion::complete_input("", 0, None, None);
        remote::prewarm_persistent_local_shell(None);
    });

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
            get_tab_completions,
            list_serial_ports,
            execute_session_command,
            get_session_system_metrics,
            stop_session_monitor,
            reconnect_ssh_session,
            get_session_command_history
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

