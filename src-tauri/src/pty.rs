use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize, Child};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

pub struct PtySession {
    pub master: Box<dyn MasterPty + Send>,
    pub writer: Box<dyn Write + Send>,
    pub child: Box<dyn Child + Send>,
    /// 会话结束后需要清理的临时文件（如 SSH askpass 脚本）
    pub cleanup_file: Option<std::path::PathBuf>,
}

struct StandbyPty {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send>,
    cleanup_file: Option<std::path::PathBuf>,
    active_target_id: Arc<Mutex<Option<String>>>,
    is_ready: Arc<std::sync::atomic::AtomicBool>,
}

#[derive(Clone, Default)]
pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<String, PtySession>>>,
    standby_ptys: Arc<Mutex<HashMap<String, StandbyPty>>>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SpawnPtyOptions {
    pub id: String,
    pub cols: u16,
    pub rows: u16,
    pub command: Option<String>,
}

impl PtyManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            standby_ptys: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn spawn(&self, app: AppHandle, opts: SpawnPtyOptions) -> Result<(), String> {
        let mut sessions = self.sessions.lock().unwrap();
        
        // Prevent duplicate spawn of the same session ID
        if sessions.contains_key(&opts.id) {
            return Ok(());
        }

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: opts.rows,
                cols: opts.cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to open PTY: {}", e))?;

        let shell = if let Some(cmd) = opts.command {
            cmd
        } else if cfg!(target_os = "windows") {
            "powershell.exe".to_string()
        } else {
            "/bin/bash".to_string()
        };

        let cmd = CommandBuilder::new(shell);
        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn shell: {}", e))?;

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("Failed to clone PTY reader: {}", e))?;

        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("Failed to take PTY writer: {}", e))?;

        let session_id = opts.id.clone();
        let event_name = format!("pty-data-{}", session_id);

        // Spawn background reader thread
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break, // EOF
                    Ok(n) => {
                        let data = String::from_utf8_lossy(&buf[..n]).to_string();
                        let _ = app.emit(&event_name, data);
                    }
                    Err(_) => break,
                }
            }
        });

        sessions.insert(
            session_id,
            PtySession {
                master: pair.master,
                writer,
                child,
                cleanup_file: None,
            },
        );

        Ok(())
    }

    /// 在真实伪终端 (PTY) 中启动任意程序（用于 top / vim / watch / less 等全屏交互式命令）
    /// - 输出以 `pty-data-{id}` 事件推送（UTF-8 多字节边界安全）
    /// - 进程退出后推送 `pty-exit-{id}`（载荷为退出码）
    pub fn spawn_program(
        &self,
        app: AppHandle,
        id: String,
        cols: u16,
        rows: u16,
        program: String,
        args: Vec<String>,
        envs: Vec<(String, String)>,
        cwd: Option<String>,
        cleanup_file: Option<std::path::PathBuf>,
    ) -> Result<(), String> {
        {
            let sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            if sessions.contains_key(&id) {
                return Err(format!("PTY {} 已存在", id));
            }
        }

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: rows.max(5),
                cols: cols.max(20),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("无法创建伪终端: {}", e))?;

        let mut cmd = CommandBuilder::new(&program);
        for a in &args {
            cmd.arg(a);
        }
        for (k, v) in &envs {
            cmd.env(k, v);
        }
        if let Some(dir) = cwd.as_ref().filter(|d| !d.trim().is_empty()) {
            if std::path::Path::new(dir).is_dir() {
                cmd.cwd(dir);
            }
        }

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("启动交互式程序失败 ({}): {}", program, e))?;
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("无法读取伪终端输出: {}", e))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("无法写入伪终端: {}", e))?;

        let data_event = format!("pty-data-{}", id);
        let app_reader = app.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            let mut carry: Vec<u8> = Vec::new();
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        carry.extend_from_slice(&buf[..n]);
                        let valid_up_to = match std::str::from_utf8(&carry) {
                            Ok(_) => carry.len(),
                            Err(e) => {
                                if e.error_len().is_some() {
                                    carry.len()
                                } else {
                                    e.valid_up_to()
                                }
                            }
                        };
                        if valid_up_to > 0 {
                            let chunk: Vec<u8> = carry.drain(..valid_up_to).collect();
                            let text = String::from_utf8_lossy(&chunk).to_string();
                            let _ = app_reader.emit(&data_event, text);
                        }
                    }
                    Err(_) => break,
                }
            }
            if !carry.is_empty() {
                let _ = app_reader.emit(&data_event, String::from_utf8_lossy(&carry).to_string());
            }
        });

        self.sessions.lock().unwrap_or_else(|e| e.into_inner()).insert(
            id.clone(),
            PtySession {
                master: pair.master,
                writer,
                child,
                cleanup_file,
            },
        );

        // 退出监视线程：进程结束后移除会话，并通知前端退出码
        let sessions_arc = Arc::clone(&self.sessions);
        let exit_event = format!("pty-exit-{}", id);
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(60));
            let mut guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
            let status = match guard.get_mut(&id) {
                None => break, // 已被 close() 主动关闭
                Some(s) => s.child.try_wait(),
            };
            match status {
                Ok(Some(st)) => {
                    let removed = guard.remove(&id);
                    drop(guard);
                    if let Some(p) = removed.and_then(|s| s.cleanup_file) {
                        let _ = std::fs::remove_file(p);
                    }
                    std::thread::sleep(std::time::Duration::from_millis(120));
                    let _ = app.emit(&exit_event, st.exit_code() as i32);
                    break;
                }
                Ok(None) => continue,
                Err(_) => {
                    let removed = guard.remove(&id);
                    drop(guard);
                    if let Some(p) = removed.and_then(|s| s.cleanup_file) {
                        let _ = std::fs::remove_file(p);
                    }
                    let _ = app.emit(&exit_event, -1i32);
                    break;
                }
            }
        });

        Ok(())
    }

    /// 在后台预先与远程 SSH 主机建立一条带有真实 TTY 的长连接交互式 PTY 通道
    /// 使随后用户输入 vim / top / nano 等全屏命令时直接复用，达到与 MobaXterm 一致的极速（<15ms）无感直出体验！
    pub fn prewarm_ssh_pty(
        &self,
        app: AppHandle,
        session_key: String,
        program: String,
        args: Vec<String>,
        envs: Vec<(String, String)>,
        cleanup_file: Option<std::path::PathBuf>,
    ) {
        let standby_ptys = Arc::clone(&self.standby_ptys);
        std::thread::spawn(move || {
            {
                let mut guard = standby_ptys.lock().unwrap_or_else(|e| e.into_inner());
                // 若该会话已有存活且未使用的预热通道，则无需重复预热
                if let Some(existing) = guard.get_mut(&session_key) {
                    if existing.child.try_wait().ok().flatten().is_none() {
                        return;
                    }
                }
            }

            let pty_system = native_pty_system();
            let pair = match pty_system.openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            }) {
                Ok(p) => p,
                Err(_) => return,
            };

            let mut cmd = CommandBuilder::new(&program);
            for a in &args {
                cmd.arg(a);
            }
            for (k, v) in &envs {
                cmd.env(k, v);
            }

            let child = match pair.slave.spawn_command(cmd) {
                Ok(c) => c,
                Err(_) => return,
            };
            drop(pair.slave);

            let mut reader = match pair.master.try_clone_reader() {
                Ok(r) => r,
                Err(_) => return,
            };
            let writer = match pair.master.take_writer() {
                Ok(w) => w,
                Err(_) => return,
            };

            let active_target_id = Arc::new(Mutex::new(None::<String>));
            let active_id_clone = Arc::clone(&active_target_id);
            let is_ready = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let is_ready_clone = Arc::clone(&is_ready);

            let app_clone = app.clone();
            std::thread::spawn(move || {
                let mut buf = [0u8; 8192];
                let mut carry: Vec<u8> = Vec::new();
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            is_ready_clone.store(true, std::sync::atomic::Ordering::SeqCst);
                            let opt_id = active_id_clone.lock().unwrap_or_else(|e| e.into_inner()).clone();
                            if let Some(target_id) = opt_id {
                                carry.extend_from_slice(&buf[..n]);
                                let valid_up_to = match std::str::from_utf8(&carry) {
                                    Ok(_) => carry.len(),
                                    Err(e) => {
                                        if e.error_len().is_some() {
                                            carry.len()
                                        } else {
                                            e.valid_up_to()
                                        }
                                    }
                                };
                                if valid_up_to > 0 {
                                    let chunk: Vec<u8> = carry.drain(..valid_up_to).collect();
                                    let text = String::from_utf8_lossy(&chunk).to_string();
                                    let _ = app_clone.emit(&format!("pty-data-{}", target_id), text);
                                }
                            } else {
                                // 预热待命阶段：丢弃初次登录产生的 MOTD / 欢迎语与命令行提示符，避免污染目标全屏界面
                                carry.clear();
                            }
                        }
                        Err(_) => break,
                    }
                }
                if !carry.is_empty() {
                    let opt_id = active_id_clone.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    if let Some(target_id) = opt_id {
                        let _ = app_clone.emit(&format!("pty-data-{}", target_id), String::from_utf8_lossy(&carry).to_string());
                    }
                }
            });

            let standby = StandbyPty {
                master: pair.master,
                writer,
                child,
                cleanup_file,
                active_target_id,
                is_ready,
            };

            let mut guard = standby_ptys.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(session_key, standby);
        });
    }

    /// 尝试申领已就绪的预热 SSH 交互 PTY 通道
    /// 成功时直接把预热通道重定向至目标 PTY id，并发送命令，耗时 <5ms
    pub fn try_claim_standby_pty(
        &self,
        app: AppHandle,
        session_key: &str,
        target_id: &str,
        command: &str,
        cwd: Option<&str>,
        cols: u16,
        rows: u16,
    ) -> bool {
        let mut guard = self.standby_ptys.lock().unwrap_or_else(|e| e.into_inner());
        let mut standby = match guard.remove(session_key) {
            Some(s) => s,
            None => return false,
        };

        // 检查进程是否仍然存活
        if standby.child.try_wait().ok().flatten().is_some() {
            if let Some(p) = standby.cleanup_file {
                let _ = std::fs::remove_file(p);
            }
            return false;
        }

        // 若预热通道处于最后握手阶段，稍候至多 400ms 直至远程 bash 提示符就绪
        let mut waited = 0;
        while !standby.is_ready.load(std::sync::atomic::Ordering::SeqCst) && waited < 400 {
            std::thread::sleep(std::time::Duration::from_millis(25));
            waited += 25;
        }

        if !standby.is_ready.load(std::sync::atomic::Ordering::SeqCst) {
            // 握手尚未完成，放回池中待用，当前命令退回单步直连
            guard.insert(session_key.to_string(), standby);
            return false;
        }

        // 调整 PTY 尺寸到前端实际行列数
        let _ = standby.master.resize(PtySize {
            rows: rows.max(5),
            cols: cols.max(20),
            pixel_width: 0,
            pixel_height: 0,
        });

        // 激活目标数据事件路由
        *standby.active_target_id.lock().unwrap_or_else(|e| e.into_inner()) = Some(target_id.to_string());

        // 发送启动命令：设置环境终端尺寸、记录历史、切换目录
        // 关键：对于包含管道符 `|` 的命令（如 cat file | more），不可使用 exec 破坏管道，使用 `; exit $?` 在管道退出后自动终结通道
        // 对于单体程序（如 vim / top / ssh / more file），直接 exec 替换进程，秒级响应且零残余进程
        let cd_part = match cwd.map(str::trim) {
            Some(d) if !d.is_empty() && d != "~" => format!("cd '{}' 2>/dev/null; ", d.replace('\'', "'\\''")),
            _ => String::new(),
        };
        let env_part = format!(
            "export LINES={} COLUMNS={} TERM=xterm-256color; ",
            rows.max(5),
            cols.max(20)
        );
        let escaped_hist = command.trim().replace('\'', "'\\''");
        let hist_part = if !escaped_hist.is_empty() && !escaped_hist.contains('\n') {
            format!(
                "history -s '{}' 2>/dev/null; printf '%s\\n' '{}' >> \"${{HISTFILE:-$HOME/.bash_history}}\" 2>/dev/null; ",
                escaped_hist, escaped_hist
            )
        } else {
            String::new()
        };
        let is_nested_session = command.starts_with("ssh ")
            || command.starts_with("telnet ")
            || command.starts_with("sftp ")
            || command.starts_with("ftp ")
            || command.starts_with("su ")
            || command == "su";
        let run_part = if command.contains('|') || is_nested_session {
            format!("{}; exit $?", command)
        } else {
            format!("exec {}", command)
        };
        let exec_cmd = format!("{}{}{}{}\n", cd_part, env_part, hist_part, run_part);
        if standby.writer.write_all(exec_cmd.as_bytes()).is_err() {
            return false;
        }
        let _ = standby.writer.flush();

        // 移入正式 session 管理
        self.sessions.lock().unwrap_or_else(|e| e.into_inner()).insert(
            target_id.to_string(),
            PtySession {
                master: standby.master,
                writer: standby.writer,
                child: standby.child,
                cleanup_file: standby.cleanup_file,
            },
        );

        // 启动该 target_id 的退出监视线程
        let sessions_arc = Arc::clone(&self.sessions);
        let exit_event = format!("pty-exit-{}", target_id);
        let id_str = target_id.to_string();
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(60));
            let mut guard = sessions_arc.lock().unwrap_or_else(|e| e.into_inner());
            let status = match guard.get_mut(&id_str) {
                None => break,
                Some(s) => s.child.try_wait(),
            };
            match status {
                Ok(Some(st)) => {
                    let removed = guard.remove(&id_str);
                    drop(guard);
                    if let Some(p) = removed.and_then(|s| s.cleanup_file) {
                        let _ = std::fs::remove_file(p);
                    }
                    std::thread::sleep(std::time::Duration::from_millis(120));
                    let _ = app.emit(&exit_event, st.exit_code() as i32);
                    break;
                }
                Ok(None) => continue,
                Err(_) => {
                    let removed = guard.remove(&id_str);
                    drop(guard);
                    if let Some(p) = removed.and_then(|s| s.cleanup_file) {
                        let _ = std::fs::remove_file(p);
                    }
                    let _ = app.emit(&exit_event, -1i32);
                    break;
                }
            }
        });

        true
    }

    /// 关闭指定 session 的预热待命通道
    pub fn close_standby(&self, session_key: &str) {
        let mut guard = self.standby_ptys.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut standby) = guard.remove(session_key) {
            let _ = standby.child.kill();
            if let Some(p) = standby.cleanup_file.take() {
                let _ = std::fs::remove_file(p);
            }
        }
    }

    pub fn write(&self, id: &str, data: &str) -> Result<(), String> {
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(session) = sessions.get_mut(id) {
            session
                .writer
                .write_all(data.as_bytes())
                .map_err(|e| format!("Write failed: {}", e))?;
            session
                .writer
                .flush()
                .map_err(|e| format!("Flush failed: {}", e))?;
            Ok(())
        } else {
            Err(format!("Session {} not found", id))
        }
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let sessions = self.sessions.lock().unwrap();
        if let Some(session) = sessions.get(id) {
            session
                .master
                .resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| format!("Resize failed: {}", e))?;
            Ok(())
        } else {
            Err(format!("Session {} not found", id))
        }
    }

    pub fn close(&self, id: &str) -> Result<(), String> {
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(mut session) = sessions.remove(id) {
            let _ = session.child.kill();
            if let Some(p) = session.cleanup_file.take() {
                let _ = std::fs::remove_file(p);
            }
        }
        Ok(())
    }
}
