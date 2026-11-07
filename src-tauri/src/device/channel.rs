use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, Ordering};
use replaykit::classify::ScreenState;
use replaykit::session::{Command, CommandSource, Event, EventSink, Recv};
use tauri::{AppHandle, Emitter};
use tokio::sync::{broadcast, mpsc};

/// Command source reading from a Tokio mpsc channel.
pub struct TokioCommandSource {
    rx: mpsc::Receiver<Command>,
}

impl TokioCommandSource {
    pub fn new(rx: mpsc::Receiver<Command>) -> Self {
        Self { rx }
    }
}

impl CommandSource for TokioCommandSource {
    fn try_recv(&mut self, _now_ms: u64) -> Recv {
        match self.rx.try_recv() {
            Ok(cmd) => Recv::Cmd(cmd),
            Err(mpsc::error::TryRecvError::Empty) => Recv::Empty,
            Err(mpsc::error::TryRecvError::Disconnected) => Recv::Closed,
        }
    }
}

/// Event sink forwarding events to Tauri frontend and local subscribers.
pub struct TauriDeviceEventSink {
    session_id: String,
    app: Option<AppHandle>,
    last_prompt: Arc<Mutex<Option<String>>>,
    is_logged_in: Arc<AtomicBool>,
    current_state: Arc<Mutex<ScreenState>>,
    active_stream_id: Arc<Mutex<Option<String>>>,
    broadcast_tx: broadcast::Sender<Event>,
}

impl TauriDeviceEventSink {
    pub fn new(
        session_id: String,
        app: Option<AppHandle>,
        last_prompt: Arc<Mutex<Option<String>>>,
        is_logged_in: Arc<AtomicBool>,
        current_state: Arc<Mutex<ScreenState>>,
        active_stream_id: Arc<Mutex<Option<String>>>,
        broadcast_tx: broadcast::Sender<Event>,
    ) -> Self {
        Self {
            session_id,
            app,
            last_prompt,
            is_logged_in,
            current_state,
            active_stream_id,
            broadcast_tx,
        }
    }
}

impl EventSink for TauriDeviceEventSink {
    fn send(&mut self, event: Event) -> bool {
        // 1. Maintain internal session state
        match &event {
            Event::Ready { prompt } => {
                *self.last_prompt.lock().unwrap_or_else(|e| e.into_inner()) = Some(prompt.clone());
                self.is_logged_in.store(true, Ordering::SeqCst);
            }
            Event::State(st) => {
                *self.current_state.lock().unwrap_or_else(|e| e.into_inner()) = st.clone();
                if let ScreenState::Prompt { prompt, .. } = st {
                    *self.last_prompt.lock().unwrap_or_else(|e| e.into_inner()) = Some(prompt.clone());
                }
            }
            Event::Done { end_prompt: Some(p), .. } => {
                *self.last_prompt.lock().unwrap_or_else(|e| e.into_inner()) = Some(p.clone());
            }
            _ => {}
        }

        // 2. Emit UI events to Tauri if app is present
        if let Some(ref app) = self.app {
            match &event {
                Event::Raw(bytes) => {
                    let event_name = format!("pty-data-{}", self.session_id);
                    let text = String::from_utf8_lossy(bytes).to_string();
                    let _ = app.emit(&event_name, text);
                }
                Event::Output(lines) => {
                    let active_id = self.active_stream_id.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    if let Some(exec_id) = active_id {
                        for line in lines {
                            let _ = app.emit(
                                "command-output-chunk",
                                serde_json::json!({
                                    "execution_id": exec_id,
                                    "line": line,
                                }),
                            );
                        }
                    }
                }
                Event::NeedInput { state: ScreenState::Pager, .. } => {
                    let active_id = self.active_stream_id.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    if let Some(exec_id) = active_id {
                        let _ = app.emit(
                            "command-output-chunk",
                            serde_json::json!({
                                "execution_id": exec_id,
                                "line": "---- More ----",
                            }),
                        );
                    }
                }
                Event::NeedInput { state: ScreenState::Confirm { question, default }, .. } => {
                    let active_id = self.active_stream_id.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    if let Some(exec_id) = active_id {
                        let q = question.trim_end();
                        let line = if q.ends_with(':') || q.ends_with('：') || q.ends_with('?') {
                            format!("{} ", q)
                        } else {
                            let def_str = default.map(|b| if b { " [Y/N](Y): " } else { " [Y/N](N): " }).unwrap_or(" [Y/N]: ");
                            format!("{}{}", q, def_str)
                        };
                        let _ = app.emit(
                            "command-output-chunk",
                            serde_json::json!({
                                "execution_id": exec_id,
                                "line": line,
                            }),
                        );
                    }
                }
                Event::NeedInput { state: ScreenState::Input { label, default }, .. } => {
                    let active_id = self.active_stream_id.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    if let Some(exec_id) = active_id {
                        let l = label.trim_end();
                        let line = if l.ends_with(':') || l.ends_with('：') || l.ends_with('?') {
                            format!("{} ", l)
                        } else if !default.is_empty() {
                            format!("{}[{}]: ", l, default)
                        } else {
                            format!("{}: ", l)
                        };
                        let _ = app.emit(
                            "command-output-chunk",
                            serde_json::json!({
                                "execution_id": exec_id,
                                "line": line,
                            }),
                        );
                    }
                }
                Event::NeedInput { state: ScreenState::Password { label }, .. } => {
                    let active_id = self.active_stream_id.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    if let Some(exec_id) = active_id {
                        let prompt = if label.is_empty() { "Password: ".to_string() } else { format!("{} ", label.trim_end()) };
                        let _ = app.emit(
                            "command-output-chunk",
                            serde_json::json!({
                                "execution_id": exec_id,
                                "line": prompt,
                            }),
                        );
                    }
                }
                Event::NeedInput { state: ScreenState::Login { label }, .. } => {
                    let active_id = self.active_stream_id.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    if let Some(exec_id) = active_id {
                        let prompt = if label.is_empty() { "login: ".to_string() } else { format!("{} ", label.trim_end()) };
                        let _ = app.emit(
                            "command-output-chunk",
                            serde_json::json!({
                                "execution_id": exec_id,
                                "line": prompt,
                            }),
                        );
                    }
                }
                Event::NeedInput { state: ScreenState::AnyKey, .. } => {
                    let active_id = self.active_stream_id.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    if let Some(exec_id) = active_id {
                        let _ = app.emit(
                            "command-output-chunk",
                            serde_json::json!({
                                "execution_id": exec_id,
                                "line": "Press any key to continue...",
                            }),
                        );
                    }
                }
                _ => {}
            }
        }

        // 3. Broadcast event to listeners (e.g. command runners awaiting Done)
        let _ = self.broadcast_tx.send(event);
        true
    }
}
