use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use replaykit::classify::ScreenState;
use replaykit::session::{Command, CommandSource, Event, EventSink, Recv};
use tauri::{AppHandle, Emitter};
use tokio::sync::{broadcast, mpsc};

/// Formats an interactive `ScreenState` prompt line and returns `(formatted_line, kind_tag)`.
pub fn format_need_input_line(state: &ScreenState) -> Option<(String, &'static str)> {
    match state {
        ScreenState::Pager => Some(("---- More ----".to_string(), "pager")),
        ScreenState::Confirm { question, default } => {
            let q = question.trim_end();
            let line = if q.ends_with(':') || q.ends_with('：') || q.ends_with('?') {
                format!("{} ", q)
            } else {
                let def_str = default
                    .map(|b| if b { " [Y/N](Y): " } else { " [Y/N](N): " })
                    .unwrap_or(" [Y/N]: ");
                format!("{}{}", q, def_str)
            };
            Some((line, "confirm"))
        }
        ScreenState::Input { label, default } => {
            let l = label.trim_end();
            let line = if l.ends_with(':') || l.ends_with('：') || l.ends_with('?') {
                format!("{} ", l)
            } else if !default.is_empty() {
                format!("{}[{}]: ", l, default)
            } else {
                format!("{}: ", l)
            };
            Some((line, "input"))
        }
        ScreenState::Password { label } => {
            let prompt = if label.is_empty() {
                "Password: ".to_string()
            } else {
                format!("{} ", label.trim_end())
            };
            Some((prompt, "password"))
        }
        ScreenState::Login { label } => {
            let prompt = if label.is_empty() {
                "Username: ".to_string()
            } else {
                format!("{} ", label.trim_end())
            };
            Some((prompt, "login"))
        }
        ScreenState::AnyKey => Some(("Press RETURN to get started! ".to_string(), "anykey")),
        _ => None,
    }
}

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
    emit_unsolicited: Arc<AtomicBool>,
    broadcast_tx: broadcast::Sender<Event>,
    encoding: Option<String>,
    /// Tracks the last interactive prompt emitted via `Event::NeedInput` for the active stream
    /// `(exec_id, normalized_prompt_compact)` so identical re-prompts and committed prompt echoes
    /// are never duplicated on the frontend stream.
    last_need_input_emitted: Option<(String, String)>,
}

fn compact_prompt_key(s: &str) -> String {
    s.chars().filter(|c| !c.is_whitespace()).collect()
}

impl TauriDeviceEventSink {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        session_id: String,
        app: Option<AppHandle>,
        last_prompt: Arc<Mutex<Option<String>>>,
        is_logged_in: Arc<AtomicBool>,
        current_state: Arc<Mutex<ScreenState>>,
        active_stream_id: Arc<Mutex<Option<String>>>,
        emit_unsolicited: Arc<AtomicBool>,
        broadcast_tx: broadcast::Sender<Event>,
        encoding: Option<String>,
    ) -> Self {
        Self {
            session_id,
            app,
            last_prompt,
            is_logged_in,
            current_state,
            active_stream_id,
            emit_unsolicited,
            broadcast_tx,
            encoding,
            last_need_input_emitted: None,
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
            Event::Done { end_prompt, .. } => {
                if let Some(p) = end_prompt {
                    *self.last_prompt.lock().unwrap_or_else(|e| e.into_inner()) = Some(p.clone());
                }
                self.last_need_input_emitted = None;
            }
            Event::Closed(_) => {
                self.last_need_input_emitted = None;
            }
            _ => {}
        }

        // 2. Emit UI events to Tauri if app is present
        if let Some(ref app) = self.app {
            match &event {
                Event::Raw(bytes) => {
                    use tauri::Manager;
                    let event_name = format!("pty-data-{}", self.session_id);
                    let text = crate::pty::decode_bytes_with_encoding(bytes, self.encoding.as_deref());
                    if let Some(rec) = app.try_state::<crate::recorder::SessionRecorderManager>() {
                        rec.record_output(&self.session_id, &text);
                    }
                    let _ = app.emit(&event_name, text);
                }
                Event::Ready { prompt } => {
                    let _ = app.emit(
                        "device-ready",
                        serde_json::json!({
                            "session_id": self.session_id,
                            "prompt": prompt,
                        }),
                    );
                }
                Event::Output(lines) => {
                    let active_id = self.active_stream_id.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    if let Some(exec_id) = active_id {
                        for line in lines {
                            // Suppress exact committed echo of a prompt line that was already
                            // emitted via `Event::NeedInput` (e.g. H3C `(To leave...):` on Enter
                            // or `Are you sure? [Y/N]:y` after user answered `y`).
                            if let Some((ref prev_exec, ref prev_compact)) = self.last_need_input_emitted {
                                if prev_exec == &exec_id && !prev_compact.is_empty() {
                                    let line_compact = compact_prompt_key(line);
                                    if line_compact == *prev_compact
                                        || (line_compact.starts_with(prev_compact.as_str())
                                            && line_compact.len() <= prev_compact.len() + 4)
                                    {
                                        self.last_need_input_emitted = None;
                                        continue;
                                    }
                                    self.last_need_input_emitted = None;
                                }
                            }
                            let _ = app.emit(
                                "command-output-chunk",
                                serde_json::json!({
                                    "execution_id": exec_id,
                                    "line": line,
                                }),
                            );
                        }
                    } else if self.emit_unsolicited.load(Ordering::SeqCst) && !lines.is_empty() {
                        let known_prompt = self
                            .last_prompt
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .clone();
                        let kp_trim = known_prompt.as_deref().map(str::trim).unwrap_or("");
                        let filtered: Vec<String> = lines
                            .iter()
                            .filter(|l| {
                                let t = l.trim();
                                !t.is_empty() && (kp_trim.is_empty() || t != kp_trim)
                            })
                            .cloned()
                            .collect();
                        if !filtered.is_empty() {
                            let _ = app.emit(
                                "device-unsolicited-output",
                                serde_json::json!({
                                    "session_id": self.session_id,
                                    "lines": filtered,
                                }),
                            );
                        }
                    }
                }
                Event::NeedInput { id, state } => {
                    if let Some((line, kind)) = format_need_input_line(state) {
                        let active_id = self.active_stream_id.lock().unwrap_or_else(|e| e.into_inner()).clone();
                        if let Some(exec_id) = active_id {
                            let compact = compact_prompt_key(&line);
                            let is_dup_prompt = kind != "pager"
                                && self
                                    .last_need_input_emitted
                                    .as_ref()
                                    .is_some_and(|(pe, pc)| pe == &exec_id && pc == &compact);
                            if !is_dup_prompt {
                                if kind != "pager" {
                                    self.last_need_input_emitted = Some((exec_id.clone(), compact));
                                }
                                let _ = app.emit(
                                    "command-output-chunk",
                                    serde_json::json!({
                                        "execution_id": exec_id,
                                        "line": line,
                                    }),
                                );
                            }
                        } else if self.emit_unsolicited.load(Ordering::SeqCst) {
                            let _ = app.emit(
                                "device-need-input",
                                serde_json::json!({
                                    "session_id": self.session_id,
                                    "id": id,
                                    "prompt": line,
                                    "kind": kind,
                                }),
                            );
                        }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_need_input_line_handles_h3c_save_prompts_and_compact_dedup_key() {
        let confirm = ScreenState::Confirm {
            question: "The current configuration will be written to the device. Are you sure? [Y/N]:".into(),
            default: None,
        };
        let (line, kind) = format_need_input_line(&confirm).expect("confirm line");
        assert_eq!(kind, "confirm");
        assert_eq!(
            line,
            "The current configuration will be written to the device. Are you sure? [Y/N]: "
        );

        let key_prompt = compact_prompt_key(&line);
        let key_echo = compact_prompt_key(
            "The current configuration will be written to the device. Are you sure? [Y/N]:y",
        );
        assert!(key_echo.starts_with(&key_prompt));
        assert!(key_echo.len() <= key_prompt.len() + 4);

        let filename_prompt = ScreenState::Input {
            label: "(To leave the existing filename unchanged, press the enter key):".into(),
            default: String::new(),
        };
        let (fn_line, fn_kind) = format_need_input_line(&filename_prompt).expect("input line");
        assert_eq!(fn_kind, "input");
        assert_eq!(
            compact_prompt_key(&fn_line),
            compact_prompt_key("(To leave the existing filename unchanged, press the enter key):")
        );
    }
}
