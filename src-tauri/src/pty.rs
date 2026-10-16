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
}

#[derive(Clone, Default)]
pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<String, PtySession>>>,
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
            },
        );

        Ok(())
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
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::time::Duration;

    #[test]
    fn test_powershell_pty_ctrl_c() {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();

        let cmd = CommandBuilder::new("powershell.exe");
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut writer = pair.master.take_writer().unwrap();

        std::thread::sleep(Duration::from_millis(1500));

        // Drain initial prompt output
        let mut buf = [0u8; 8192];
        let _ = reader.read(&mut buf);

        // Write "where is the file of mysql.log"
        writer.write_all(b"where is the file of mysql.log").unwrap();
        writer.flush().unwrap();
        std::thread::sleep(Duration::from_millis(500));

        // Now write Ctrl+C (\x03)
        writer.write_all(b"\x03").unwrap();
        writer.flush().unwrap();
        std::thread::sleep(Duration::from_millis(500));

        // Now write Enter (\r)
        writer.write_all(b"\r").unwrap();
        writer.flush().unwrap();
        std::thread::sleep(Duration::from_millis(800));

        // Read output
        let mut out = String::new();
        let mut read_buf = [0u8; 8192];
        if let Ok(n) = reader.read(&mut read_buf) {
            out.push_str(&String::from_utf8_lossy(&read_buf[..n]));
        }

        println!("PTY OUTPUT AFTER CTRL-C AND ENTER:\n{}", out);
        let _ = child.kill();
        assert!(!out.contains("Where-Object"), "PowerShell should NOT have executed Where-Object!");
    }
}
