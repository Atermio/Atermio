//! Built-in Scheduled Tasks & Intelligent Patrol Engine for Atermio.
//!
//! Runs a Rust `tokio` background scheduler decoupled from frontend focus/tray state,
//! enforces per-host serial queues and SHA-256 immutable pre-authorization for high-risk
//! unattended tasks, renders multi-mode reports (Raw Log / Custom Template / AI Summary),
//! runs configurable 4-tier failure AI policies (with customizable or unlimited read-only
//! diagnostic steps), and dispatches Local Desktop + Pure-Rust SMTP Email notifications.

use base64::Engine as _;
use chrono::{Datelike, Local, TimeZone, Timelike};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const MAX_RUNS_PER_TASK: usize = 50;
/// Internal safety ceiling when the user configures `max_diag_steps = 0` (unlimited read-only steps).
const UNLIMITED_DIAG_SOFT_CEILING: u32 = 50;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTaskSchedule {
    /// "interval" | "daily" | "weekly" | "once" | "cron"
    #[serde(default = "default_schedule_kind")]
    pub kind: String,
    #[serde(default = "default_cron_expr")]
    pub cron_expr: String,
    #[serde(default = "default_interval_minutes")]
    pub interval_minutes: u32,
    #[serde(default = "default_time_of_day")]
    pub time_of_day: String,
    #[serde(default)]
    pub weekdays: Vec<u8>,
    #[serde(default)]
    pub run_at_iso: Option<String>,
}

fn default_schedule_kind() -> String {
    "daily".to_string()
}
fn default_cron_expr() -> String {
    "0 9 * * *".to_string()
}
fn default_interval_minutes() -> u32 {
    60
}
fn default_time_of_day() -> String {
    "09:00".to_string()
}
fn default_true() -> bool {
    true
}

impl Default for ScheduledTaskSchedule {
    fn default() -> Self {
        Self {
            kind: default_schedule_kind(),
            cron_expr: default_cron_expr(),
            interval_minutes: default_interval_minutes(),
            time_of_day: default_time_of_day(),
            weekdays: vec![1, 2, 3, 4, 5],
            run_at_iso: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTaskOutputConfig {
    #[serde(default = "default_true")]
    pub save_raw_log: bool,
    #[serde(default)]
    pub template_id: Option<String>,
    #[serde(default)]
    pub enable_ai_summary: bool,
    #[serde(default)]
    pub ai_prompt_extra: Option<String>,
    #[serde(default)]
    pub report_dir: Option<String>,
}

impl Default for ScheduledTaskOutputConfig {
    fn default() -> Self {
        Self {
            save_raw_log: true,
            template_id: None,
            enable_ai_summary: false,
            ai_prompt_extra: None,
            report_dir: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledRemediationAction {
    pub id: String,
    pub label: String,
    pub command: String,
    #[serde(default)]
    pub verify_command: Option<String>,
    #[serde(default)]
    pub auth_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTaskFailurePolicy {
    /// "off" | "diagnose_only" | "propose_approval" | "auto_remediate_allowlisted"
    #[serde(default = "default_ai_policy")]
    pub ai_policy: String,
    /// Number of read-only diagnostic steps on failure. `0` = unlimited (soft safety cap 50).
    #[serde(default)]
    pub max_diag_steps: u32,
    #[serde(default)]
    pub allowlisted_remediations: Vec<ScheduledRemediationAction>,
    #[serde(default = "default_cooldown_minutes")]
    pub cooldown_minutes: u32,
}

fn default_ai_policy() -> String {
    "diagnose_only".to_string()
}
fn default_cooldown_minutes() -> u32 {
    60
}

impl Default for ScheduledTaskFailurePolicy {
    fn default() -> Self {
        Self {
            ai_policy: default_ai_policy(),
            max_diag_steps: 0, // 0 = unlimited read-only diagnostics
            allowlisted_remediations: Vec::new(),
            cooldown_minutes: default_cooldown_minutes(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTaskNotifyConfig {
    /// "never" | "on_failure" | "always"
    #[serde(default = "default_notify_on_failure")]
    pub desktop: String,
    /// "never" | "on_failure" | "always"
    #[serde(default = "default_notify_never")]
    pub email: String,
    #[serde(default)]
    pub email_recipients: Option<String>,
}

fn default_notify_on_failure() -> String {
    "on_failure".to_string()
}
fn default_notify_never() -> String {
    "never".to_string()
}

impl Default for ScheduledTaskNotifyConfig {
    fn default() -> Self {
        Self {
            desktop: default_notify_on_failure(),
            email: default_notify_never(),
            email_recipients: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTask {
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub target_session_ids: Vec<String>,
    #[serde(default)]
    pub schedule: ScheduledTaskSchedule,
    /// "skip" | "catch_up_once"
    #[serde(default = "default_missed_policy")]
    pub missed_run_policy: String,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    pub command: String,
    #[serde(default)]
    pub precheck_command: Option<String>,
    #[serde(default = "default_risk_safe")]
    pub risk_level: String,
    #[serde(default)]
    pub allow_unattended_high_risk: bool,
    #[serde(default)]
    pub authorization_hash: Option<String>,
    #[serde(default)]
    pub max_runs: Option<u32>,
    #[serde(default)]
    pub run_count: u32,
    #[serde(default)]
    pub expires_at_ms: Option<u64>,
    #[serde(default)]
    pub mcp_triggerable: bool,
    #[serde(default)]
    pub output: ScheduledTaskOutputConfig,
    #[serde(default)]
    pub on_failure: ScheduledTaskFailurePolicy,
    #[serde(default)]
    pub notify: ScheduledTaskNotifyConfig,
    #[serde(default)]
    pub last_run_at_ms: Option<u64>,
    #[serde(default)]
    pub last_status: Option<String>,
    #[serde(default)]
    pub last_remediation_at_ms: Option<u64>,
    #[serde(default)]
    pub created_at_ms: u64,
    #[serde(default)]
    pub updated_at_ms: u64,
}

fn default_missed_policy() -> String {
    "skip".to_string()
}
fn default_timeout_ms() -> u64 {
    60_000
}
fn default_risk_safe() -> String {
    "safe".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportTemplate {
    pub id: String,
    pub name: String,
    /// "markdown" | "html" | "json"
    #[serde(default = "default_markdown")]
    pub format: String,
    pub content: String,
    #[serde(default)]
    pub builtin: bool,
    #[serde(default)]
    pub updated_at_ms: u64,
}

fn default_markdown() -> String {
    "markdown".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EmailNotifyConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub smtp_host: String,
    #[serde(default = "default_smtp_port")]
    pub smtp_port: u16,
    /// "starttls" | "tls" | "none"
    #[serde(default = "default_smtp_security")]
    pub security: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub from_address: String,
    #[serde(default)]
    pub to_addresses: String,
    #[serde(default = "default_subject_prefix")]
    pub subject_prefix: String,
}

fn default_smtp_port() -> u16 {
    587
}
fn default_smtp_security() -> String {
    "starttls".to_string()
}
fn default_subject_prefix() -> String {
    "[Atermio Patrol]".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SchedulerAiRuntimeConfig {
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub provider: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SchedulerSyncPayload {
    #[serde(default)]
    pub tasks: Vec<ScheduledTask>,
    #[serde(default)]
    pub templates: Vec<ReportTemplate>,
    #[serde(default)]
    pub email_config: EmailNotifyConfig,
    #[serde(default)]
    pub sessions: Vec<crate::remote::RemoteSessionConfig>,
    #[serde(default)]
    pub ai_config: SchedulerAiRuntimeConfig,
    #[serde(default = "default_true")]
    pub privacy_masking: bool,
    #[serde(default = "default_lang")]
    pub language: String,
}

fn default_lang() -> String {
    "en-US".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledHostRunResult {
    pub session_id: String,
    pub session_name: String,
    pub host_label: String,
    pub precheck_passed: Option<bool>,
    pub exit_code: i32,
    pub duration_ms: u64,
    pub output: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledRunRecord {
    pub run_id: String,
    pub task_id: String,
    pub task_name: String,
    /// "schedule" | "manual" | "mcp"
    pub trigger: String,
    pub started_at_ms: u64,
    pub finished_at_ms: u64,
    pub duration_ms: u64,
    /// "success" | "partial_failure" | "failed" | "skipped_precheck" | "blocked_auth" | "timed_out"
    pub status: String,
    pub host_results: Vec<ScheduledHostRunResult>,
    #[serde(default)]
    pub rendered_report: Option<String>,
    #[serde(default)]
    pub report_file_path: Option<String>,
    #[serde(default)]
    pub raw_log_path: Option<String>,
    #[serde(default)]
    pub ai_summary: Option<String>,
    #[serde(default)]
    pub ai_diagnosis: Option<String>,
    #[serde(default)]
    pub diag_steps_run: u32,
    #[serde(default)]
    pub proposed_remediation: Option<Vec<String>>,
    #[serde(default)]
    pub remediation_executed: Option<String>,
    #[serde(default)]
    pub email_sent: bool,
    #[serde(default)]
    pub email_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledNotificationEvent {
    pub task_id: String,
    pub run_id: String,
    pub title: String,
    pub body: String,
    pub severity: String, // "info" | "warning" | "error"
    pub has_proposed_remediation: bool,
}

#[derive(Clone, Default)]
pub struct SchedulerManager {
    state: Arc<Mutex<SchedulerSyncPayload>>,
    host_locks: Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    running_tasks: Arc<Mutex<HashMap<String, bool>>>,
    last_checked_minute: Arc<Mutex<i64>>,
}

impl SchedulerManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn sync_state(&self, payload: SchedulerSyncPayload) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        *st = payload;
    }

    pub fn list_tasks_snapshot(&self) -> Vec<ScheduledTask> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .tasks
            .clone()
    }

    fn get_host_lock(&self, session_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut map = self.host_locks.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(
            map.entry(session_id.to_string())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    pub fn start_background_loop(&self, app: AppHandle) {
        let mgr = self.clone();
        tauri::async_runtime::spawn(async move {
            // Brief startup delay so frontend hydrates saved tasks/sessions first
            tokio::time::sleep(Duration::from_secs(6)).await;
            let mut interval = tokio::time::interval(Duration::from_secs(15));
            loop {
                interval.tick().await;
                mgr.check_and_dispatch_due_tasks(&app).await;
            }
        });
    }

    async fn check_and_dispatch_due_tasks(&self, app: &AppHandle) {
        let now_dt = Local::now();
        let now_minute = now_dt.timestamp() / 60;
        let prev_minute = {
            let mut guard = self
                .last_checked_minute
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let p = *guard;
            *guard = now_minute;
            p
        };
        if prev_minute == now_minute {
            return;
        }
        let now_ms = now_epoch_ms();
        let tasks = self.list_tasks_snapshot();

        for task in tasks {
            if !task.enabled {
                continue;
            }
            if let Some(exp) = task.expires_at_ms {
                if exp > 0 && now_ms > exp {
                    continue;
                }
            }
            if let Some(max_r) = task.max_runs {
                if max_r > 0 && task.run_count >= max_r {
                    continue;
                }
            }
            // Prevent double-firing within the same minute
            if let Some(last_ms) = task.last_run_at_ms {
                if (last_ms / 60_000) == (now_ms / 60_000) {
                    continue;
                }
            }

            let is_due = is_task_due_at(&task, now_dt, prev_minute);
            if !is_due {
                continue;
            }

            let mgr_bg = self.clone();
            let app_bg = app.clone();
            let tid = task.id.clone();
            tauri::async_runtime::spawn(async move {
                let _ = mgr_bg.execute_task_by_id(&app_bg, &tid, "schedule").await;
            });
        }
    }

    pub async fn execute_task_by_id(
        &self,
        app: &AppHandle,
        task_id: &str,
        trigger: &str,
    ) -> Result<ScheduledRunRecord, String> {
        {
            let mut running = self
                .running_tasks
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if running.get(task_id).copied().unwrap_or(false) {
                return Err(format!("Scheduled task '{}' is already running", task_id));
            }
            running.insert(task_id.to_string(), true);
        }

        let result = self.execute_task_inner(app, task_id, trigger).await;

        {
            let mut running = self
                .running_tasks
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            running.remove(task_id);
        }
        result
    }

    async fn execute_task_inner(
        &self,
        app: &AppHandle,
        task_id: &str,
        trigger: &str,
    ) -> Result<ScheduledRunRecord, String> {
        let snapshot = self
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let task = snapshot
            .tasks
            .iter()
            .find(|t| t.id == task_id)
            .cloned()
            .ok_or_else(|| format!("Scheduled task '{}' not found", task_id))?;

        let started_at_ms = now_epoch_ms();
        let run_id = format!("run-{}-{}", started_at_ms, &uuid::Uuid::new_v4().to_string()[..6]);

        // Assess command risk & verify SHA-256 pre-authorization for unattended high-risk execution
        let (risk_level, _reason) = crate::ai::AiEngine::assess_risk(&task.command);
        let is_high_risk = risk_level != crate::ai::RiskLevel::Safe;
        let expected_hash = compute_task_auth_hash(
            &task.target_session_ids,
            &task.command,
            task.precheck_command.as_deref(),
        );
        if trigger != "manual" && is_high_risk {
            let authorized = task.allow_unattended_high_risk
                && task.authorization_hash.as_deref() == Some(expected_hash.as_str());
            if !authorized {
                let finished = now_epoch_ms();
                let rec = ScheduledRunRecord {
                    run_id: run_id.clone(),
                    task_id: task.id.clone(),
                    task_name: task.name.clone(),
                    trigger: trigger.to_string(),
                    started_at_ms,
                    finished_at_ms: finished,
                    duration_ms: finished.saturating_sub(started_at_ms),
                    status: "blocked_auth".to_string(),
                    host_results: vec![ScheduledHostRunResult {
                        session_id: String::new(),
                        session_name: task.name.clone(),
                        host_label: "security-guard".to_string(),
                        precheck_passed: None,
                        exit_code: -1,
                        duration_ms: 0,
                        output: String::new(),
                        error: Some(
                            "Blocked unattended execution: high-risk task lacks valid local pre-authorization signature (re-confirm task in Scheduled Tasks UI)."
                                .to_string(),
                        ),
                    }],
                    rendered_report: None,
                    report_file_path: None,
                    raw_log_path: None,
                    ai_summary: None,
                    ai_diagnosis: None,
                    diag_steps_run: 0,
                    proposed_remediation: None,
                    remediation_executed: None,
                    email_sent: false,
                    email_error: None,
                };
                self.persist_and_notify(app, &snapshot, &task, &rec).await;
                return Ok(rec);
            }
        }

        let target_ids: Vec<String> = if task.target_session_ids.is_empty() {
            vec!["local".to_string()]
        } else {
            task.target_session_ids.clone()
        };

        let mut host_results: Vec<ScheduledHostRunResult> = Vec::with_capacity(target_ids.len());
        let timeout_ms = task.timeout_ms.clamp(5_000, 600_000);

        for sid in &target_ids {
            let host_lock = self.get_host_lock(sid);
            let _guard = host_lock.lock().await;

            let sess_cfg = if sid == "local" {
                None
            } else {
                snapshot.sessions.iter().find(|s| &s.id == sid).cloned()
            };
            if sid != "local" && sess_cfg.is_none() {
                host_results.push(ScheduledHostRunResult {
                    session_id: sid.clone(),
                    session_name: sid.clone(),
                    host_label: sid.clone(),
                    precheck_passed: None,
                    exit_code: -1,
                    duration_ms: 0,
                    output: String::new(),
                    error: Some(format!("Target session '{}' not found in saved sessions", sid)),
                });
                continue;
            }

            let session_name = sess_cfg
                .as_ref()
                .map(|s| s.name.clone())
                .unwrap_or_else(|| "Local Host".to_string());
            let host_label = sess_cfg
                .as_ref()
                .and_then(|s| s.host.clone())
                .unwrap_or_else(|| "localhost".to_string());

            let host_start = std::time::Instant::now();

            // Optional pre-check guard command
            let mut precheck_passed: Option<bool> = None;
            if let Some(pre_cmd) = task
                .precheck_command
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let pre_fut = crate::ai::AiEngine::execute_copilot_terminal_command_with_origin(
                    Some(app),
                    sess_cfg.as_ref(),
                    pre_cmd,
                    "auto",
                    None,
                    "scheduled",
                );
                match tokio::time::timeout(Duration::from_millis(timeout_ms), pre_fut).await {
                    Ok(Ok((out, _))) => {
                        let ok = out.exit_code == 0;
                        precheck_passed = Some(ok);
                        if !ok {
                            let combined = combine_and_clean_output(&out.stdout, &out.stderr, snapshot.privacy_masking);
                            host_results.push(ScheduledHostRunResult {
                                session_id: sid.clone(),
                                session_name,
                                host_label,
                                precheck_passed: Some(false),
                                exit_code: out.exit_code,
                                duration_ms: host_start.elapsed().as_millis() as u64,
                                output: combined,
                                error: Some(format!(
                                    "Pre-check guard failed with exit code {}; main command skipped.",
                                    out.exit_code
                                )),
                            });
                            continue;
                        }
                    }
                    Ok(Err(e)) => {
                        host_results.push(ScheduledHostRunResult {
                            session_id: sid.clone(),
                            session_name,
                            host_label,
                            precheck_passed: Some(false),
                            exit_code: -1,
                            duration_ms: host_start.elapsed().as_millis() as u64,
                            output: String::new(),
                            error: Some(format!("Pre-check guard error: {}", e)),
                        });
                        continue;
                    }
                    Err(_) => {
                        host_results.push(ScheduledHostRunResult {
                            session_id: sid.clone(),
                            session_name,
                            host_label,
                            precheck_passed: Some(false),
                            exit_code: -1,
                            duration_ms: host_start.elapsed().as_millis() as u64,
                            output: String::new(),
                            error: Some(format!("Pre-check timed out after {}ms", timeout_ms)),
                        });
                        continue;
                    }
                }
            }

            // Main command execution
            let exec_fut = crate::ai::AiEngine::execute_copilot_terminal_command_with_origin(
                Some(app),
                sess_cfg.as_ref(),
                &task.command,
                "auto",
                None,
                "scheduled",
            );
            match tokio::time::timeout(Duration::from_millis(timeout_ms), exec_fut).await {
                Ok(Ok((out, _))) => {
                    let clean = combine_and_clean_output(&out.stdout, &out.stderr, snapshot.privacy_masking);
                    host_results.push(ScheduledHostRunResult {
                        session_id: sid.clone(),
                        session_name,
                        host_label,
                        precheck_passed,
                        exit_code: out.exit_code,
                        duration_ms: host_start.elapsed().as_millis() as u64,
                        output: clean,
                        error: if out.exit_code != 0 {
                            Some(format!("Command exited with code {}", out.exit_code))
                        } else {
                            None
                        },
                    });
                }
                Ok(Err(e)) => {
                    host_results.push(ScheduledHostRunResult {
                        session_id: sid.clone(),
                        session_name,
                        host_label,
                        precheck_passed,
                        exit_code: -1,
                        duration_ms: host_start.elapsed().as_millis() as u64,
                        output: String::new(),
                        error: Some(e),
                    });
                }
                Err(_) => {
                    host_results.push(ScheduledHostRunResult {
                        session_id: sid.clone(),
                        session_name,
                        host_label,
                        precheck_passed,
                        exit_code: -1,
                        duration_ms: host_start.elapsed().as_millis() as u64,
                        output: String::new(),
                        error: Some(format!("Command timed out after {}ms", timeout_ms)),
                    });
                }
            }
        }

        let failed_count = host_results
            .iter()
            .filter(|h| h.exit_code != 0 || h.error.is_some())
            .count();
        let all_precheck_skipped = !host_results.is_empty()
            && host_results.iter().all(|h| h.precheck_passed == Some(false));
        let status = if failed_count == 0 {
            "success".to_string()
        } else if all_precheck_skipped {
            "skipped_precheck".to_string()
        } else if failed_count < host_results.len() {
            "partial_failure".to_string()
        } else {
            "failed".to_string()
        };

        // 4-Tier Failure AI Handling
        let mut ai_diagnosis: Option<String> = None;
        let mut diag_steps_run: u32 = 0;
        let mut proposed_remediation: Option<Vec<String>> = None;
        let mut remediation_executed: Option<String> = None;
        let mut updated_remediation_ts: Option<u64> = None;

        if failed_count > 0 && task.on_failure.ai_policy != "off" && has_ai_config(&snapshot.ai_config) {
            if let Some(first_failed) = host_results.iter().find(|h| h.exit_code != 0 || h.error.is_some()) {
                let fail_sess = if first_failed.session_id == "local" {
                    None
                } else {
                    snapshot.sessions.iter().find(|s| s.id == first_failed.session_id).cloned()
                };
                let (diag_text, steps_used, proposed_cmds) = run_ai_readonly_diagnosis(
                    app,
                    &snapshot.ai_config,
                    &snapshot.language,
                    snapshot.privacy_masking,
                    &task,
                    first_failed,
                    fail_sess.as_ref(),
                )
                .await;
                ai_diagnosis = diag_text;
                diag_steps_run = steps_used;
                if task.on_failure.ai_policy == "propose_approval" && !proposed_cmds.is_empty() {
                    proposed_remediation = Some(proposed_cmds);
                } else if task.on_failure.ai_policy == "auto_remediate_allowlisted"
                    && !task.on_failure.allowlisted_remediations.is_empty()
                {
                    let cooldown_ms = (task.on_failure.cooldown_minutes as u64).saturating_mul(60_000);
                    let in_cooldown = task
                        .last_remediation_at_ms
                        .map(|ts| now_epoch_ms().saturating_sub(ts) < cooldown_ms)
                        .unwrap_or(false);
                    if in_cooldown {
                        remediation_executed = Some(format!(
                            "Skipped allowlisted auto-remediation: within {}-minute cooldown window.",
                            task.on_failure.cooldown_minutes
                        ));
                    } else {
                        let rem_res = try_allowlisted_remediation(
                            app,
                            &snapshot.ai_config,
                            &snapshot.language,
                            snapshot.privacy_masking,
                            &task,
                            first_failed,
                            fail_sess.as_ref(),
                            ai_diagnosis.as_deref().unwrap_or(""),
                        )
                        .await;
                        if let Some(trace) = rem_res {
                            remediation_executed = Some(trace);
                            updated_remediation_ts = Some(now_epoch_ms());
                        }
                    }
                }
            }
        }

        // Optional AI Summary
        let mut ai_summary: Option<String> = None;
        if task.output.enable_ai_summary {
            if has_ai_config(&snapshot.ai_config) {
                match generate_ai_run_summary(
                    &snapshot.ai_config,
                    &snapshot.language,
                    &task,
                    &status,
                    &host_results,
                    ai_diagnosis.as_deref(),
                )
                .await
                {
                    Ok(summary) => ai_summary = Some(summary),
                    Err(err) => {
                        ai_summary = Some(format!("(AI Summary failed: {})", err));
                    }
                }
            } else {
                ai_summary = Some(
                    "(AI Summary skipped: no AI API key/model configured in Settings -> AI)"
                        .to_string(),
                );
            }
        }

        // Save Raw Log & Render Custom Template Report
        let base_runs_dir = resolve_task_runs_dir(app, &task.id);
        let _ = std::fs::create_dir_all(&base_runs_dir);

        let raw_log_text = format_raw_scheduled_log(
            &task,
            &run_id,
            trigger,
            &status,
            &host_results,
            ai_diagnosis.as_deref(),
            remediation_executed.as_deref(),
        );
        let raw_log_path = if task.output.save_raw_log {
            let p = base_runs_dir.join(format!("{}.log", run_id));
            if std::fs::write(&p, raw_log_text.as_bytes()).is_ok() {
                Some(p.to_string_lossy().replace('\\', "/"))
            } else {
                None
            }
        } else {
            None
        };

        let mut rendered_report: Option<String> = None;
        let mut report_file_path: Option<String> = None;
        if let Some(tpl_id) = task.output.template_id.as_deref().filter(|s| !s.trim().is_empty()) {
            let tpl = snapshot
                .templates
                .iter()
                .find(|t| t.id == tpl_id)
                .cloned()
                .or_else(|| builtin_report_templates().into_iter().find(|t| t.id == tpl_id));
            if let Some(template) = tpl {
                let rendered = render_report_template(
                    &template.content,
                    &task,
                    &run_id,
                    trigger,
                    &status,
                    started_at_ms,
                    now_epoch_ms().saturating_sub(started_at_ms),
                    &host_results,
                    &raw_log_text,
                    ai_summary.as_deref().unwrap_or(""),
                    ai_diagnosis.as_deref().unwrap_or(""),
                    remediation_executed.as_deref().unwrap_or(""),
                );
                let ext = match template.format.as_str() {
                    "html" => "html",
                    "json" => "json",
                    _ => "md",
                };
                let target_dir = task
                    .output
                    .report_dir
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from)
                    .unwrap_or_else(|| base_runs_dir.clone());
                let _ = std::fs::create_dir_all(&target_dir);
                let rp = target_dir.join(format!("{}_{}.{}", sanitize_filename(&task.name), run_id, ext));
                if std::fs::write(&rp, rendered.as_bytes()).is_ok() {
                    report_file_path = Some(rp.to_string_lossy().replace('\\', "/"));
                }
                rendered_report = Some(rendered);
            }
        }

        let finished_at_ms = now_epoch_ms();
        let mut record = ScheduledRunRecord {
            run_id,
            task_id: task.id.clone(),
            task_name: task.name.clone(),
            trigger: trigger.to_string(),
            started_at_ms,
            finished_at_ms,
            duration_ms: finished_at_ms.saturating_sub(started_at_ms),
            status: status.clone(),
            host_results,
            rendered_report,
            report_file_path,
            raw_log_path,
            ai_summary,
            ai_diagnosis,
            diag_steps_run,
            proposed_remediation,
            remediation_executed,
            email_sent: false,
            email_error: None,
        };

        // Optional SMTP Email notification
        let should_email = snapshot.email_config.enabled
            && (task.notify.email == "always"
                || (task.notify.email == "on_failure" && status != "success"));
        if should_email {
            let mut mail_cfg = snapshot.email_config.clone();
            if let Some(custom_to) = task
                .notify
                .email_recipients
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                mail_cfg.to_addresses = custom_to.to_string();
            }
            let subject = format!(
                "{} {} - {}",
                mail_cfg.subject_prefix.trim(),
                task.name,
                status.to_uppercase()
            );
            let body = build_email_report_body(&record);
            match send_smtp_email(&mail_cfg, &subject, &body).await {
                Ok(()) => record.email_sent = true,
                Err(e) => record.email_error = Some(e),
            }
        }

        // Update in-memory task runtime stats
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(t) = st.tasks.iter_mut().find(|t| t.id == task.id) {
                t.last_run_at_ms = Some(finished_at_ms);
                t.last_status = Some(status.clone());
                t.run_count = t.run_count.saturating_add(1);
                if let Some(ts) = updated_remediation_ts {
                    t.last_remediation_at_ms = Some(ts);
                }
                if t.schedule.kind == "once" {
                    t.enabled = false;
                }
            }
        }

        self.persist_and_notify(app, &snapshot, &task, &record).await;
        Ok(record)
    }

    async fn persist_and_notify(
        &self,
        app: &AppHandle,
        snapshot: &SchedulerSyncPayload,
        task: &ScheduledTask,
        record: &ScheduledRunRecord,
    ) {
        append_run_record(app, record);
        let _ = app.emit("scheduled-task-run-completed", record);

        let should_desktop = task.notify.desktop == "always"
            || (task.notify.desktop == "on_failure" && record.status != "success");
        if should_desktop {
            let is_zh = snapshot.language.to_lowercase().starts_with("zh");
            let title = if is_zh {
                format!("定时任务 [{}] - {}", task.name, record.status)
            } else {
                format!("Scheduled Task [{}] - {}", task.name, record.status)
            };
            let body = record
                .ai_summary
                .as_deref()
                .or(record.ai_diagnosis.as_deref())
                .map(|s| s.chars().take(180).collect::<String>())
                .unwrap_or_else(|| {
                    format!(
                        "{} hosts | {}ms",
                        record.host_results.len(),
                        record.duration_ms
                    )
                });
            let severity = if record.status == "success" {
                "info"
            } else if record.status == "partial_failure" || record.status == "skipped_precheck" {
                "warning"
            } else {
                "error"
            };
            let _ = app.emit(
                "scheduled-task-notification",
                ScheduledNotificationEvent {
                    task_id: task.id.clone(),
                    run_id: record.run_id.clone(),
                    title: title.clone(),
                    body: body.clone(),
                    severity: severity.to_string(),
                    has_proposed_remediation: record
                        .proposed_remediation
                        .as_ref()
                        .map(|v| !v.is_empty())
                        .unwrap_or(false),
                },
            );
            spawn_os_desktop_notification(title, body);
        }
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn combine_and_clean_output(stdout: &str, stderr: &str, privacy_masking: bool) -> String {
    let mut combined = stdout.trim_end().to_string();
    if !stderr.trim().is_empty() {
        if !combined.is_empty() {
            combined.push('\n');
        }
        combined.push_str(stderr.trim_end());
    }
    let clean = crate::strip_ansi_and_control_chars(&combined);
    if privacy_masking {
        crate::mcp::mask_sensitive_text(&clean)
    } else {
        clean
    }
}

fn sanitize_filename(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('_');
    if trimmed.is_empty() {
        "task".to_string()
    } else {
        trimmed.chars().take(48).collect()
    }
}

/// Computes a deterministic SHA-256 signature binding target session IDs, main command, and pre-check guard.
pub fn compute_task_auth_hash(
    target_session_ids: &[String],
    command: &str,
    precheck_command: Option<&str>,
) -> String {
    let mut sorted_ids: Vec<String> = target_session_ids
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    sorted_ids.sort();
    sorted_ids.dedup();
    let mut hasher = Sha256::new();
    hasher.update(sorted_ids.join(",").as_bytes());
    hasher.update(b"\x1f");
    hasher.update(command.trim().as_bytes());
    hasher.update(b"\x1f");
    hasher.update(precheck_command.unwrap_or("").trim().as_bytes());
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{:02x}", b)).collect()
}

/// Computes a SHA-256 signature for a single allowlisted remediation action.
pub fn compute_remediation_auth_hash(command: &str, verify_command: Option<&str>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(command.trim().as_bytes());
    hasher.update(b"\x1f");
    hasher.update(verify_command.unwrap_or("").trim().as_bytes());
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{:02x}", b)).collect()
}

// ============================================================================
// Pure-Rust 5-Field Cron Expression Matcher
// ============================================================================

fn parse_cron_field(field: &str, min: u32, max: u32, value: u32) -> bool {
    let f = field.trim();
    if f == "*" || f == "?" {
        return true;
    }
    for part in f.split(',') {
        let p = part.trim();
        if p.is_empty() {
            continue;
        }
        let (range_part, step) = if let Some((l, r)) = p.split_once('/') {
            let st = r.parse::<u32>().unwrap_or(1).max(1);
            (l, st)
        } else {
            (p, 1)
        };
        if range_part == "*" {
            if value >= min && (value - min) % step == 0 {
                return true;
            }
            continue;
        }
        if let Some((a_str, b_str)) = range_part.split_once('-') {
            if let (Ok(a), Ok(b)) = (a_str.parse::<u32>(), b_str.parse::<u32>()) {
                let lo = a.clamp(min, max);
                let hi = b.clamp(min, max);
                if value >= lo && value <= hi && (value - lo) % step == 0 {
                    return true;
                }
            }
        } else if let Ok(v) = range_part.parse::<u32>() {
            // Normalize Sunday 7 -> 0 for weekday field
            let normalized = if max == 6 && v == 7 { 0 } else { v };
            if value == normalized {
                return true;
            }
        }
    }
    false
}

/// Evaluates whether a standard 5-field cron expression (`min hour dom month dow`) matches `dt`.
pub fn cron_matches_local_dt(expr: &str, dt: chrono::DateTime<Local>) -> bool {
    let fields: Vec<&str> = expr.split_whitespace().collect();
    if fields.len() != 5 {
        return false;
    }
    let dow = dt.weekday().num_days_from_sunday(); // 0=Sun..6=Sat
    parse_cron_field(fields[0], 0, 59, dt.minute())
        && parse_cron_field(fields[1], 0, 23, dt.hour())
        && parse_cron_field(fields[2], 1, 31, dt.day())
        && parse_cron_field(fields[3], 1, 12, dt.month())
        && parse_cron_field(fields[4], 0, 6, dow)
}

pub fn effective_cron_expr(schedule: &ScheduledTaskSchedule) -> String {
    match schedule.kind.as_str() {
        "cron" => schedule.cron_expr.clone(),
        "interval" => {
            let mins = schedule.interval_minutes.max(1);
            if mins < 60 {
                format!("*/{} * * * *", mins)
            } else {
                let hrs = (mins / 60).clamp(1, 23);
                format!("0 */{} * * *", hrs)
            }
        }
        "daily" => {
            let (hh, mm) = parse_hh_mm(&schedule.time_of_day);
            format!("{} {} * * *", mm, hh)
        }
        "weekly" => {
            let (hh, mm) = parse_hh_mm(&schedule.time_of_day);
            let days = if schedule.weekdays.is_empty() {
                "1".to_string()
            } else {
                schedule
                    .weekdays
                    .iter()
                    .map(|d| (d % 7).to_string())
                    .collect::<Vec<_>>()
                    .join(",")
            };
            format!("{} {} * * {}", mm, hh, days)
        }
        _ => schedule.cron_expr.clone(),
    }
}

fn parse_hh_mm(raw: &str) -> (u32, u32) {
    let mut parts = raw.trim().split(':');
    let hh = parts
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(9)
        .min(23);
    let mm = parts
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0)
        .min(59);
    (hh, mm)
}

fn is_task_due_at(task: &ScheduledTask, now_dt: chrono::DateTime<Local>, prev_minute: i64) -> bool {
    if task.schedule.kind == "once" {
        if let Some(ref iso) = task.schedule.run_at_iso {
            if let Ok(target) = chrono::DateTime::parse_from_rfc3339(iso) {
                let target_min = target.timestamp() / 60;
                let now_min = now_dt.timestamp() / 60;
                if now_min == target_min {
                    return true;
                }
                if task.missed_run_policy == "catch_up_once"
                    && task.last_run_at_ms.is_none()
                    && now_min > target_min
                {
                    return true;
                }
            }
        }
        return false;
    }

    let expr = effective_cron_expr(&task.schedule);
    if cron_matches_local_dt(&expr, now_dt) {
        return true;
    }

    // Optional catch-up once after sleep/restart if missed within the past 24h
    if task.missed_run_policy == "catch_up_once" && prev_minute > 0 {
        let now_min = now_dt.timestamp() / 60;
        let gap = now_min - prev_minute;
        if gap > 1 && gap <= 24 * 60 {
            let scan_start = (now_min - gap.min(180)).max(prev_minute + 1);
            for m in scan_start..now_min {
                if let chrono::LocalResult::Single(dt) = Local.timestamp_opt(m * 60, 0) {
                    if cron_matches_local_dt(&expr, dt) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

// ============================================================================
// Template Rendering & Raw Log Archiving
// ============================================================================

pub fn builtin_report_templates() -> Vec<ReportTemplate> {
    vec![
        ReportTemplate {
            id: "tpl-linux-patrol".to_string(),
            name: "Linux Server Patrol Report".to_string(),
            format: "markdown".to_string(),
            builtin: true,
            updated_at_ms: 0,
            content: "# {{task.name}} — Patrol Report\n\n- **Run ID**: `{{run.id}}`\n- **Time**: {{run.date}}\n- **Status**: `{{run.status}}` ({{run.duration_ms}}ms)\n- **Trigger**: {{run.trigger}}\n\n## Host Execution Summary\n\n{{hosts_table}}\n\n## AI Summary\n\n{{ai.summary}}\n\n## AI Root-Cause Diagnosis\n\n{{ai.diagnosis}}\n\n## Remediation Trace\n\n{{remediation}}\n\n## Raw Output (Masked)\n\n```text\n{{raw_output}}\n```\n".to_string(),
        },
        ReportTemplate {
            id: "tpl-switch-health".to_string(),
            name: "Network Switch Health Audit".to_string(),
            format: "markdown".to_string(),
            builtin: true,
            updated_at_ms: 0,
            content: "# Network Device Patrol: {{task.name}}\n\n> Generated at {{run.date}} | Status: **{{run.status}}**\n\n### Devices Checked\n{{hosts_table}}\n\n### Key Findings (AI)\n{{ai.summary}}\n\n### Diagnostics\n{{ai.diagnosis}}\n\n### Masked CLI Transcript\n```text\n{{raw_output}}\n```\n".to_string(),
        },
        ReportTemplate {
            id: "tpl-ops-json".to_string(),
            name: "Structured JSON Audit Export".to_string(),
            format: "json".to_string(),
            builtin: true,
            updated_at_ms: 0,
            content: "{\n  \"task\": \"{{task.name}}\",\n  \"run_id\": \"{{run.id}}\",\n  \"date\": \"{{run.date}}\",\n  \"status\": \"{{run.status}}\",\n  \"duration_ms\": {{run.duration_ms}},\n  \"hosts\": \"{{host.summary}}\"\n}\n".to_string(),
        },
    ]
}

#[allow(clippy::too_many_arguments)]
pub fn render_report_template(
    template: &str,
    task: &ScheduledTask,
    run_id: &str,
    trigger: &str,
    status: &str,
    started_at_ms: u64,
    duration_ms: u64,
    host_results: &[ScheduledHostRunResult],
    raw_output: &str,
    ai_summary: &str,
    ai_diagnosis: &str,
    remediation: &str,
) -> String {
    let dt_str = Local
        .timestamp_millis_opt(started_at_ms as i64)
        .single()
        .map(|d| d.format("%Y-%m-%d %H:%M:%S %z").to_string())
        .unwrap_or_else(|| started_at_ms.to_string());

    let host_summary = host_results
        .iter()
        .map(|h| format!("{} ({}: exit={})", h.session_name, h.host_label, h.exit_code))
        .collect::<Vec<_>>()
        .join("; ");

    let mut table = String::from("| Session | Host | Exit Code | Duration | Error |\n| :--- | :--- | :---: | :---: | :--- |\n");
    for h in host_results {
        table.push_str(&format!(
            "| {} | `{}` | `{}` | {}ms | {} |\n",
            h.session_name.replace('|', "\\|"),
            h.host_label.replace('|', "\\|"),
            h.exit_code,
            h.duration_ms,
            h.error.as_deref().unwrap_or("-").replace('|', "\\|")
        ));
    }

    let mut out = template
        .replace("{{task.name}}", &task.name)
        .replace("{{task.id}}", &task.id)
        .replace("{{run.id}}", run_id)
        .replace("{{run.status}}", status)
        .replace("{{run.date}}", &dt_str)
        .replace("{{run.duration_ms}}", &duration_ms.to_string())
        .replace("{{run.trigger}}", trigger)
        .replace("{{host.summary}}", &host_summary)
        .replace("{{hosts_table}}", &table)
        .replace("{{raw_output}}", raw_output)
        .replace(
            "{{ai.summary}}",
            if ai_summary.trim().is_empty() {
                "(Not enabled or unavailable)"
            } else {
                ai_summary
            },
        )
        .replace(
            "{{ai.diagnosis}}",
            if ai_diagnosis.trim().is_empty() {
                "(No failure diagnosis needed)"
            } else {
                ai_diagnosis
            },
        )
        .replace(
            "{{remediation}}",
            if remediation.trim().is_empty() {
                "(None)"
            } else {
                remediation
            },
        );

    // Support lightweight `{{grep:KEYWORD}}` extraction from raw output
    while let Some(start) = out.find("{{grep:") {
        let rest = &out[start + 7..];
        let Some(end_rel) = rest.find("}}") else {
            break;
        };
        let keyword = rest[..end_rel].trim().to_lowercase();
        let matched: Vec<&str> = raw_output
            .lines()
            .filter(|l| !keyword.is_empty() && l.to_lowercase().contains(&keyword))
            .take(10)
            .collect();
        let replacement = if matched.is_empty() {
            "(no match)".to_string()
        } else {
            matched.join("\n")
        };
        out.replace_range(start..start + 7 + end_rel + 2, &replacement);
    }

    out
}

fn format_raw_scheduled_log(
    task: &ScheduledTask,
    run_id: &str,
    trigger: &str,
    status: &str,
    host_results: &[ScheduledHostRunResult],
    ai_diagnosis: Option<&str>,
    remediation: Option<&str>,
) -> String {
    let mut out = format!(
        "[SCHEDULED] Task: {} ({}) | Run: {} | Trigger: {} | Status: {}\n",
        task.name, task.id, run_id, trigger, status
    );
    out.push_str(&format!("[SCHEDULED] Command: {}\n", task.command));
    for h in host_results {
        out.push_str(&format!(
            "\n--- [SCHEDULED HOST: {} ({}) | exit={} | {}ms] ---\n",
            h.session_name, h.host_label, h.exit_code, h.duration_ms
        ));
        if let Some(ref err) = h.error {
            out.push_str(&format!("[ERROR] {}\n", err));
        }
        if !h.output.trim().is_empty() {
            out.push_str(&h.output);
            out.push('\n');
        }
    }
    if let Some(diag) = ai_diagnosis {
        out.push_str("\n--- [AI DIAGNOSIS] ---\n");
        out.push_str(diag);
        out.push('\n');
    }
    if let Some(rem) = remediation {
        out.push_str("\n--- [AI REMEDIATION] ---\n");
        out.push_str(rem);
        out.push('\n');
    }
    out
}

fn build_email_report_body(record: &ScheduledRunRecord) -> String {
    if let Some(ref rep) = record.rendered_report {
        return rep.clone();
    }
    let mut body = format!(
        "Atermio Scheduled Task Report\n\nTask: {}\nRun ID: {}\nStatus: {}\nDuration: {} ms\nTrigger: {}\n\n",
        record.task_name, record.run_id, record.status, record.duration_ms, record.trigger
    );
    if let Some(ref sum) = record.ai_summary {
        body.push_str("=== AI Summary ===\n");
        body.push_str(sum);
        body.push_str("\n\n");
    }
    if let Some(ref diag) = record.ai_diagnosis {
        body.push_str("=== AI Root-Cause Diagnosis ===\n");
        body.push_str(diag);
        body.push_str("\n\n");
    }
    if let Some(ref rem) = record.remediation_executed {
        body.push_str("=== Remediation ===\n");
        body.push_str(rem);
        body.push_str("\n\n");
    }
    body.push_str("=== Host Results ===\n");
    for h in &record.host_results {
        body.push_str(&format!(
            "- {} ({}): exit={} ({}ms){}\n",
            h.session_name,
            h.host_label,
            h.exit_code,
            h.duration_ms,
            h.error
                .as_ref()
                .map(|e| format!(" | Error: {}", e))
                .unwrap_or_default()
        ));
    }
    body
}

fn resolve_task_runs_dir(app: &AppHandle, task_id: &str) -> PathBuf {
    let default_dir = crate::storage_prefs::default_app_data_dir(app);
    let (active_dir, _) = crate::storage_prefs::resolve_data_dir_from_base(&default_dir);
    active_dir
        .join("scheduled_runs")
        .join(sanitize_filename(task_id))
}

fn append_run_record(app: &AppHandle, record: &ScheduledRunRecord) {
    let dir = resolve_task_runs_dir(app, &record.task_id);
    let _ = std::fs::create_dir_all(&dir);
    let index_path = dir.join("index.json");
    let mut records: Vec<ScheduledRunRecord> = std::fs::read_to_string(&index_path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    records.insert(0, record.clone());
    records.truncate(MAX_RUNS_PER_TASK);
    if let Ok(json) = serde_json::to_string_pretty(&records) {
        let _ = std::fs::write(&index_path, json.as_bytes());
    }
}

fn load_run_records(app: &AppHandle, task_id: &str) -> Vec<ScheduledRunRecord> {
    let index_path = resolve_task_runs_dir(app, task_id).join("index.json");
    std::fs::read_to_string(&index_path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

// ============================================================================
// AI Summary, Customizable Read-Only Diagnosis, and Allowlisted Remediation
// ============================================================================

fn has_ai_config(cfg: &SchedulerAiRuntimeConfig) -> bool {
    !cfg.model.trim().is_empty()
        && (!cfg.api_key.trim().is_empty() || cfg.base_url.to_lowercase().contains("localhost") || cfg.base_url.contains("127.0.0.1"))
}

async fn call_scheduler_llm(
    ai_cfg: &SchedulerAiRuntimeConfig,
    system_prompt: &str,
    user_prompt: &str,
) -> Result<String, String> {
    let base_opt = {
        let trimmed = ai_cfg.base_url.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    };
    let candidates = crate::ai::AiEngine::get_candidate_chat_urls(base_opt);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(45))
        .build()
        .map_err(|e| format!("HTTP client error: {}", e))?;

    let payload = serde_json::json!({
        "model": ai_cfg.model.trim(),
        "temperature": 0.2,
        "stream": false,
        "messages": [
            { "role": "system", "content": system_prompt },
            { "role": "user", "content": user_prompt }
        ]
    });

    let mut last_error = String::from("No candidate AI endpoint succeeded");
    for endpoint in &candidates {
        let mut req = client
            .post(endpoint)
            .header("Accept", "application/json")
            .json(&payload);
        if !ai_cfg.api_key.trim().is_empty() {
            req = req.bearer_auth(ai_cfg.api_key.trim());
        }
        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) => {
                last_error = format!("Request failed ({}): {}", endpoint, e);
                continue;
            }
        };
        let status = resp.status();
        let raw_body = match resp.text().await {
            Ok(t) => t,
            Err(e) => {
                last_error = format!("Body read failed (HTTP {}, {}): {}", status, endpoint, e);
                continue;
            }
        };
        if status == reqwest::StatusCode::NOT_FOUND {
            last_error = format!("Endpoint {} returned 404 Not Found", endpoint);
            continue;
        }
        if !status.is_success() {
            return Err(format!(
                "Scheduler AI HTTP {} ({}): {}",
                status,
                endpoint,
                raw_body.chars().take(300).collect::<String>()
            ));
        }

        let trimmed_lower = raw_body.trim_start().to_ascii_lowercase();
        if trimmed_lower.starts_with("<!doctype html") || trimmed_lower.starts_with("<html") {
            last_error = format!("Endpoint {} returned HTML page instead of JSON", endpoint);
            continue;
        }

        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw_body) {
            if let Some(err_msg) = json
                .pointer("/error/message")
                .and_then(|v| v.as_str())
                .or_else(|| json.get("error").and_then(|v| v.as_str()))
            {
                return Err(format!("Upstream AI error: {}", err_msg));
            }
            if let Some(text) = json
                .pointer("/choices/0/message/content")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Ok(text.to_string());
            }
            if let Some(parts) = json
                .pointer("/choices/0/message/content")
                .and_then(|v| v.as_array())
            {
                let joined = parts
                    .iter()
                    .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
                    .collect::<Vec<_>>()
                    .join("");
                if !joined.trim().is_empty() {
                    return Ok(joined.trim().to_string());
                }
            }
            if let Some(reasoning) = json
                .pointer("/choices/0/message/reasoning_content")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Ok(reasoning.to_string());
            }
            return Err(format!("Empty AI response content from {}", endpoint));
        }

        // Fallback for gateways that ignore `stream: false` and reply with SSE `data:` frames.
        let mut sse_acc = String::new();
        for line in raw_body.lines() {
            let trimmed = line.trim();
            if let Some(data) = trimmed.strip_prefix("data:") {
                let payload_str = data.trim();
                if payload_str.is_empty() || payload_str == "[DONE]" {
                    continue;
                }
                if let Ok(chunk) = serde_json::from_str::<serde_json::Value>(payload_str) {
                    if let Some(delta) = chunk
                        .pointer("/choices/0/delta/content")
                        .and_then(|v| v.as_str())
                        .or_else(|| chunk.pointer("/choices/0/message/content").and_then(|v| v.as_str()))
                    {
                        sse_acc.push_str(delta);
                    }
                }
            }
        }
        if !sse_acc.trim().is_empty() {
            return Ok(sse_acc.trim().to_string());
        }

        last_error = format!(
            "Invalid Scheduler AI JSON from {}: {}",
            endpoint,
            raw_body.chars().take(240).collect::<String>()
        );
    }

    Err(format!(
        "Scheduler AI failed across candidate endpoints [{}]. Last error: {}",
        candidates.join(", "),
        last_error
    ))
}

async fn generate_ai_run_summary(
    ai_cfg: &SchedulerAiRuntimeConfig,
    language: &str,
    task: &ScheduledTask,
    status: &str,
    host_results: &[ScheduledHostRunResult],
    ai_diagnosis: Option<&str>,
) -> Result<String, String> {
    let is_zh = language.to_lowercase().starts_with("zh");
    let sys = if is_zh {
        "你是资深 SRE 运维助手。请根据定时巡检结果输出简洁、结构化的 Markdown 总结：1) 总体健康评级（正常/关注/严重）；2) 关键异常与指标摘要；3) 建议行动。严禁编造未在输出中出现的指标。"
    } else {
        "You are a senior SRE operations assistant. Produce a concise, structured Markdown summary for a scheduled patrol run: 1) Health Rating (Healthy/Warning/Critical); 2) Key metrics & anomalies; 3) Recommended actions. Never invent numbers absent from the output."
    };
    let mut context = format!(
        "Task: {}\nCommand: {}\nStatus: {}\n",
        task.name, task.command, status
    );
    if let Some(extra) = task.output.ai_prompt_extra.as_deref().filter(|s| !s.trim().is_empty()) {
        context.push_str(&format!("Operator Focus: {}\n", extra));
    }
    for h in host_results {
        context.push_str(&format!(
            "\n[Host: {} ({}) | exit={}]\n{}\n",
            h.session_name,
            h.host_label,
            h.exit_code,
            h.output.chars().take(3500).collect::<String>()
        ));
    }
    if let Some(d) = ai_diagnosis {
        context.push_str(&format!("\n[AI Diagnosis]\n{}\n", d));
    }
    call_scheduler_llm(ai_cfg, sys, &context).await
}

/// Runs an iterative read-only AI diagnostic loop on a failed host.
/// `task.on_failure.max_diag_steps == 0` means unlimited read-only steps (bounded by internal safety cap 50).
async fn run_ai_readonly_diagnosis(
    app: &AppHandle,
    ai_cfg: &SchedulerAiRuntimeConfig,
    language: &str,
    privacy_masking: bool,
    task: &ScheduledTask,
    failed_host: &ScheduledHostRunResult,
    sess_cfg: Option<&crate::remote::RemoteSessionConfig>,
) -> (Option<String>, u32, Vec<String>) {
    let max_steps = if task.on_failure.max_diag_steps == 0 {
        UNLIMITED_DIAG_SOFT_CEILING
    } else {
        task.on_failure.max_diag_steps.min(UNLIMITED_DIAG_SOFT_CEILING)
    };
    let is_zh = language.to_lowercase().starts_with("zh");
    let sys = if is_zh {
        "你是生产环境只读排障专家。你只能返回严格 JSON 对象，格式为：{\"done\": bool, \"next_readonly_command\": \"...或null\", \"diagnosis\": \"中文根因结论\", \"proposed_remediation_commands\": [\"建议修复命令\"] }。如果还需要排查信息，将 done 设为 false 并给出一条严格只读命令（例如 df -h, systemctl status, journalctl -n 50, ss -tlnp）；如果已定位根因，将 done 设为 true。严禁返回任何修改/重启/删除命令作为 next_readonly_command。"
    } else {
        "You are a production read-only diagnostics expert. Return STRICT JSON only: {\"done\": bool, \"next_readonly_command\": \"...or null\", \"diagnosis\": \"root cause\", \"proposed_remediation_commands\": [\"remediation cmd\"] }. Set done=false and propose ONE strictly read-only command (e.g. df -h, systemctl status, journalctl -n 50) if more evidence is needed; set done=true once root cause is identified. NEVER put mutating/restart/delete commands in next_readonly_command."
    };

    let mut transcript = format!(
        "Failed Task: {}\nOriginal Command: {}\nHost: {} ({})\nExit Code: {}\nError: {}\nOutput:\n{}\n",
        task.name,
        task.command,
        failed_host.session_name,
        failed_host.host_label,
        failed_host.exit_code,
        failed_host.error.as_deref().unwrap_or("none"),
        failed_host.output.chars().take(4000).collect::<String>()
    );

    let mut steps_used: u32 = 0;
    let mut final_diag: Option<String> = None;
    let mut proposed: Vec<String> = Vec::new();

    for step in 0..max_steps {
        let Ok(raw_reply) = call_scheduler_llm(ai_cfg, sys, &transcript).await else {
            break;
        };
        let parsed = extract_json_object(&raw_reply);
        let Some(obj) = parsed else {
            final_diag = Some(raw_reply);
            break;
        };
        if let Some(d) = obj.get("diagnosis").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
            final_diag = Some(d.trim().to_string());
        }
        if let Some(arr) = obj.get("proposed_remediation_commands").and_then(|v| v.as_array()) {
            proposed = arr
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .take(5)
                .collect();
        }
        let done = obj.get("done").and_then(|v| v.as_bool()).unwrap_or(true);
        let next_cmd = obj
            .get("next_readonly_command")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if done || next_cmd.is_none() || step + 1 >= max_steps {
            break;
        }
        let cmd = next_cmd.unwrap();
        let (risk, _) = crate::ai::AiEngine::assess_risk(cmd);
        if risk != crate::ai::RiskLevel::Safe {
            transcript.push_str(&format!(
                "\n[Security Guard] Rejected non-read-only diagnostic command '{}'. Provide final diagnosis now.\n",
                cmd
            ));
            continue;
        }
        steps_used += 1;
        let fut = crate::ai::AiEngine::execute_copilot_terminal_command_with_origin(
            Some(app),
            sess_cfg,
            cmd,
            "auto",
            None,
            "scheduled",
        );
        match tokio::time::timeout(Duration::from_secs(20), fut).await {
            Ok(Ok((out, _))) => {
                let clean = combine_and_clean_output(&out.stdout, &out.stderr, privacy_masking);
                transcript.push_str(&format!(
                    "\n[Diag Step {}] $ {} (exit={})\n{}\n",
                    steps_used,
                    cmd,
                    out.exit_code,
                    clean.chars().take(2500).collect::<String>()
                ));
            }
            Ok(Err(e)) => {
                transcript.push_str(&format!("\n[Diag Step {}] $ {} -> error: {}\n", steps_used, cmd, e));
            }
            Err(_) => {
                transcript.push_str(&format!("\n[Diag Step {}] $ {} -> timed out\n", steps_used, cmd));
            }
        }
    }

    (final_diag, steps_used, proposed)
}

#[allow(clippy::too_many_arguments)]
async fn try_allowlisted_remediation(
    app: &AppHandle,
    ai_cfg: &SchedulerAiRuntimeConfig,
    language: &str,
    privacy_masking: bool,
    task: &ScheduledTask,
    failed_host: &ScheduledHostRunResult,
    sess_cfg: Option<&crate::remote::RemoteSessionConfig>,
    diagnosis: &str,
) -> Option<String> {
    let options_desc: Vec<String> = task
        .on_failure
        .allowlisted_remediations
        .iter()
        .map(|r| format!("- id=\"{}\" | label=\"{}\" | command=\"{}\"", r.id, r.label, r.command))
        .collect();
    let is_zh = language.to_lowercase().starts_with("zh");
    let sys = if is_zh {
        "请根据故障诊断结果，从下方已预授权的自愈白名单中选择最匹配的一项 ID。严格返回 JSON：{\"selected_id\": \"白名单ID或null\", \"reason\": \"简短理由\"}。若无合适项必须返回 null。"
    } else {
        "Choose the single best matching pre-authorized remediation ID from the allowlist below. Return STRICT JSON: {\"selected_id\": \"id or null\", \"reason\": \"short reason\"}. Return null if none safely applies."
    };
    let prompt = format!(
        "Task: {}\nHost: {} ({})\nDiagnosis: {}\nFailure Output:\n{}\n\nAllowlisted Remediations:\n{}",
        task.name,
        failed_host.session_name,
        failed_host.host_label,
        diagnosis,
        failed_host.output.chars().take(2000).collect::<String>(),
        options_desc.join("\n")
    );
    let reply = call_scheduler_llm(ai_cfg, sys, &prompt).await.ok()?;
    let obj = extract_json_object(&reply)?;
    let selected_id = obj.get("selected_id").and_then(|v| v.as_str())?.trim();
    let action = task
        .on_failure
        .allowlisted_remediations
        .iter()
        .find(|r| r.id == selected_id)?;

    // Verify immutable authorization hash before executing allowlisted remediation
    let expected = compute_remediation_auth_hash(&action.command, action.verify_command.as_deref());
    if action.auth_hash != expected {
        return Some(format!(
            "Blocked allowlisted remediation '{}': authorization signature mismatch.",
            action.label
        ));
    }

    let fut = crate::ai::AiEngine::execute_copilot_terminal_command_with_origin(
        Some(app),
        sess_cfg,
        &action.command,
        "auto",
        None,
        "scheduled",
    );
    let mut trace = format!("Executed allowlisted remediation [{}]: `{}`\n", action.label, action.command);
    match tokio::time::timeout(Duration::from_secs(60), fut).await {
        Ok(Ok((out, _))) => {
            let clean = combine_and_clean_output(&out.stdout, &out.stderr, privacy_masking);
            trace.push_str(&format!("Exit Code: {}\nOutput:\n{}\n", out.exit_code, clean.chars().take(1500).collect::<String>()));
            if let Some(verify_cmd) = action.verify_command.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let v_fut = crate::ai::AiEngine::execute_copilot_terminal_command_with_origin(
                    Some(app),
                    sess_cfg,
                    verify_cmd,
                    "auto",
                    None,
                    "scheduled",
                );
                if let Ok(Ok((v_out, _))) = tokio::time::timeout(Duration::from_secs(30), v_fut).await {
                    trace.push_str(&format!("Post-verify `{}` exit={}\n", verify_cmd, v_out.exit_code));
                }
            }
        }
        Ok(Err(e)) => trace.push_str(&format!("Remediation error: {}\n", e)),
        Err(_) => trace.push_str("Remediation timed out after 60s.\n"),
    }
    Some(trace)
}

fn extract_json_object(raw: &str) -> Option<serde_json::Value> {
    let trimmed = raw.trim();
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) {
        if v.is_object() {
            return Some(v);
        }
    }
    let start = trimmed.find('{')?;
    let end = trimmed.rfind('}')?;
    if end > start {
        serde_json::from_str::<serde_json::Value>(&trimmed[start..=end]).ok()
    } else {
        None
    }
}

// ============================================================================
// Pure-Rust Async SMTP Email Notification Client (STARTTLS / SMTPS / Plain)
// ============================================================================

fn build_rustls_client_config() -> Arc<rustls::ClientConfig> {
    let mut root_store = rustls::RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let cfg = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .expect("valid default TLS versions")
    .with_root_certificates(root_store)
    .with_no_client_auth();
    Arc::new(cfg)
}

async fn smtp_read_reply<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
) -> Result<(u16, String), String> {
    let mut full = String::new();
    let mut code = 0u16;
    loop {
        let mut line = String::new();
        let n = reader
            .read_line(&mut line)
            .await
            .map_err(|e| format!("SMTP read error: {}", e))?;
        if n == 0 {
            return Err("SMTP server closed connection unexpectedly".to_string());
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.len() >= 3 {
            if let Ok(c) = trimmed[..3].parse::<u16>() {
                code = c;
            }
        }
        if !full.is_empty() {
            full.push('\n');
        }
        full.push_str(trimmed);
        if trimmed.len() < 4 || trimmed.as_bytes()[3] != b'-' {
            break;
        }
    }
    Ok((code, full))
}

async fn smtp_cmd<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    reader: &mut BufReader<S>,
    cmd: &str,
    expected_prefix: u16,
) -> Result<String, String> {
    reader
        .get_mut()
        .write_all(format!("{}\r\n", cmd).as_bytes())
        .await
        .map_err(|e| format!("SMTP write error: {}", e))?;
    reader
        .get_mut()
        .flush()
        .await
        .map_err(|e| format!("SMTP flush error: {}", e))?;
    let (code, msg) = smtp_read_reply(reader).await?;
    if code / 100 != expected_prefix {
        return Err(format!("SMTP command failed ({}): {}", code, msg));
    }
    Ok(msg)
}

fn format_rfc2047_subject(subject: &str) -> String {
    let b64 = base64::engine::general_purpose::STANDARD.encode(subject.as_bytes());
    format!("=?UTF-8?B?{}?=", b64)
}

fn build_mime_message(from: &str, to_list: &[String], subject: &str, body: &str) -> String {
    let date = Local::now().to_rfc2822();
    let b64_body = base64::engine::general_purpose::STANDARD.encode(body.as_bytes());
    let wrapped: Vec<&str> = b64_body
        .as_bytes()
        .chunks(76)
        .filter_map(|c| std::str::from_utf8(c).ok())
        .collect();
    format!(
        "From: <{}>\r\nTo: {}\r\nDate: {}\r\nSubject: {}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n{}\r\n.\r\n",
        from,
        to_list.iter().map(|t| format!("<{}>", t)).collect::<Vec<_>>().join(", "),
        date,
        format_rfc2047_subject(subject),
        wrapped.join("\r\n")
    )
}

async fn run_smtp_session<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    mut reader: BufReader<S>,
    cfg: &EmailNotifyConfig,
    from: &str,
    recipients: &[String],
    subject: &str,
    body: &str,
    already_greeted: bool,
) -> Result<(), String> {
    if !already_greeted {
        let (code, msg) = smtp_read_reply(&mut reader).await?;
        if code / 100 != 2 {
            return Err(format!("SMTP banner error ({}): {}", code, msg));
        }
    }
    let ehlo_reply = smtp_cmd(&mut reader, "EHLO atermio.local", 2).await?;

    if !cfg.username.trim().is_empty() && !cfg.password.is_empty() {
        let supports_plain = ehlo_reply.to_ascii_uppercase().contains("PLAIN");
        if supports_plain {
            let auth_blob = format!("\0{}\0{}", cfg.username.trim(), cfg.password);
            let b64 = base64::engine::general_purpose::STANDARD.encode(auth_blob.as_bytes());
            smtp_cmd(&mut reader, &format!("AUTH PLAIN {}", b64), 2).await?;
        } else {
            smtp_cmd(&mut reader, "AUTH LOGIN", 3).await?;
            let u_b64 = base64::engine::general_purpose::STANDARD.encode(cfg.username.trim().as_bytes());
            smtp_cmd(&mut reader, &u_b64, 3).await?;
            let p_b64 = base64::engine::general_purpose::STANDARD.encode(cfg.password.as_bytes());
            smtp_cmd(&mut reader, &p_b64, 2).await?;
        }
    }

    smtp_cmd(&mut reader, &format!("MAIL FROM:<{}>", from), 2).await?;
    for rcpt in recipients {
        smtp_cmd(&mut reader, &format!("RCPT TO:<{}>", rcpt), 2).await?;
    }
    smtp_cmd(&mut reader, "DATA", 3).await?;
    let mime = build_mime_message(from, recipients, subject, body);
    reader
        .get_mut()
        .write_all(mime.as_bytes())
        .await
        .map_err(|e| format!("SMTP DATA write failed: {}", e))?;
    reader
        .get_mut()
        .flush()
        .await
        .map_err(|e| format!("SMTP DATA flush failed: {}", e))?;
    let (data_code, data_msg) = smtp_read_reply(&mut reader).await?;
    if data_code / 100 != 2 {
        return Err(format!("SMTP DATA rejected ({}): {}", data_code, data_msg));
    }
    let _ = smtp_cmd(&mut reader, "QUIT", 2).await;
    Ok(())
}

pub async fn send_smtp_email(
    cfg: &EmailNotifyConfig,
    subject: &str,
    body: &str,
) -> Result<(), String> {
    let host = cfg.smtp_host.trim();
    if host.is_empty() {
        return Err("SMTP host is required".to_string());
    }
    let from = if cfg.from_address.trim().is_empty() {
        cfg.username.trim()
    } else {
        cfg.from_address.trim()
    };
    if from.is_empty() {
        return Err("Sender email address (from_address or username) is required".to_string());
    }
    let recipients: Vec<String> = cfg
        .to_addresses
        .split([',', ';', '\n'])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if recipients.is_empty() {
        return Err("At least one recipient email address is required".to_string());
    }

    let addr = format!("{}:{}", host, cfg.smtp_port);
    let fut = async {
        let tcp = tokio::net::TcpStream::connect(&addr)
            .await
            .map_err(|e| format!("Failed connecting to SMTP {}: {}", addr, e))?;

        match cfg.security.trim().to_ascii_lowercase().as_str() {
            "tls" | "smtps" | "ssl" => {
                let tls_cfg = build_rustls_client_config();
                let connector = tokio_rustls::TlsConnector::from(tls_cfg);
                let server_name = rustls::pki_types::ServerName::try_from(host.to_string())
                    .map_err(|e| format!("Invalid TLS server name '{}': {}", host, e))?;
                let tls_stream = connector
                    .connect(server_name, tcp)
                    .await
                    .map_err(|e| format!("SMTPS TLS handshake failed: {}", e))?;
                run_smtp_session(BufReader::new(tls_stream), cfg, from, &recipients, subject, body, false).await
            }
            "starttls" => {
                let mut reader = BufReader::new(tcp);
                let (code, msg) = smtp_read_reply(&mut reader).await?;
                if code / 100 != 2 {
                    return Err(format!("SMTP banner error ({}): {}", code, msg));
                }
                let _ = smtp_cmd(&mut reader, "EHLO atermio.local", 2).await?;
                let _ = smtp_cmd(&mut reader, "STARTTLS", 2).await?;
                let raw_tcp = reader.into_inner();
                let tls_cfg = build_rustls_client_config();
                let connector = tokio_rustls::TlsConnector::from(tls_cfg);
                let server_name = rustls::pki_types::ServerName::try_from(host.to_string())
                    .map_err(|e| format!("Invalid TLS server name '{}': {}", host, e))?;
                let tls_stream = connector
                    .connect(server_name, raw_tcp)
                    .await
                    .map_err(|e| format!("STARTTLS upgrade failed: {}", e))?;
                run_smtp_session(BufReader::new(tls_stream), cfg, from, &recipients, subject, body, true).await
            }
            _ => {
                run_smtp_session(BufReader::new(tcp), cfg, from, &recipients, subject, body, false).await
            }
        }
    };

    tokio::time::timeout(Duration::from_secs(25), fut)
        .await
        .map_err(|_| format!("SMTP email delivery to {} timed out after 25s", addr))?
}

fn spawn_os_desktop_notification(title: String, body: String) {
    std::thread::spawn(move || {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let safe_t = title.replace('\'', "''").replace('\n', " ");
            let safe_b = body.replace('\'', "''").replace('\n', " ");
            let script = format!(
                "Add-Type -AssemblyName System.Windows.Forms; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.BalloonTipTitle = '{}'; $n.BalloonTipText = '{}'; $n.Visible = $true; $n.ShowBalloonTip(5000); Start-Sleep -Seconds 6; $n.Dispose()",
                safe_t, safe_b
            );
            let _ = std::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &script])
                .creation_flags(CREATE_NO_WINDOW)
                .status();
        }
        #[cfg(target_os = "macos")]
        {
            let safe_t = title.replace('"', "\\\"").replace('\n', " ");
            let safe_b = body.replace('"', "\\\"").replace('\n', " ");
            let script = format!(
                "display notification \"{}\" with title \"{}\"",
                safe_b, safe_t
            );
            let _ = std::process::Command::new("osascript")
                .args(["-e", &script])
                .status();
        }
        #[cfg(target_os = "linux")]
        {
            let _ = std::process::Command::new("notify-send")
                .args([&title, &body])
                .status();
        }
    });
}

// ============================================================================
// Tauri Commands
// ============================================================================

#[tauri::command]
pub fn sync_scheduler_state(
    app: AppHandle,
    scheduler_state: State<'_, SchedulerManager>,
    payload: SchedulerSyncPayload,
) -> Result<(), String> {
    // Mirror non-secret task/template definitions to disk for backup inspection
    let default_dir = crate::storage_prefs::default_app_data_dir(&app);
    let (active_dir, _) = crate::storage_prefs::resolve_data_dir_from_base(&default_dir);
    let mirror = serde_json::json!({
        "tasks": payload.tasks,
        "templates": payload.templates,
    });
    if let Ok(raw) = serde_json::to_string_pretty(&mirror) {
        let _ = crate::storage_prefs::atomic_write_pretty_json(
            &active_dir.join("scheduled_tasks.json"),
            &raw,
            "scheduled_tasks.json",
        );
    }
    scheduler_state.sync_state(payload);
    Ok(())
}

#[tauri::command]
pub async fn run_scheduled_task_now(
    app: AppHandle,
    scheduler_state: State<'_, SchedulerManager>,
    task_id: String,
) -> Result<ScheduledRunRecord, String> {
    scheduler_state
        .execute_task_by_id(&app, &task_id, "manual")
        .await
}

#[tauri::command]
pub fn list_scheduled_task_runs(
    app: AppHandle,
    task_id: String,
) -> Result<Vec<ScheduledRunRecord>, String> {
    Ok(load_run_records(&app, &task_id))
}

#[tauri::command]
pub fn delete_scheduled_task_runs(app: AppHandle, task_id: String) -> Result<(), String> {
    let dir = resolve_task_runs_dir(&app, &task_id);
    if dir.exists() {
        std::fs::remove_dir_all(&dir)
            .map_err(|e| format!("Failed clearing scheduled runs: {}", e))?;
    }
    Ok(())
}

#[tauri::command]
pub fn compute_scheduled_task_auth_hash(
    target_session_ids: Vec<String>,
    command: String,
    precheck_command: Option<String>,
) -> String {
    compute_task_auth_hash(&target_session_ids, &command, precheck_command.as_deref())
}

#[tauri::command]
pub fn compute_scheduled_remediation_hash(
    command: String,
    verify_command: Option<String>,
) -> String {
    compute_remediation_auth_hash(&command, verify_command.as_deref())
}

#[tauri::command]
pub async fn test_email_notification(
    config: EmailNotifyConfig,
    language: Option<String>,
) -> Result<String, String> {
    let is_zh = language
        .as_deref()
        .unwrap_or("en-US")
        .to_lowercase()
        .starts_with("zh");
    let subject = format!(
        "{} {}",
        config.subject_prefix.trim(),
        if is_zh { "SMTP 通知测试" } else { "SMTP Notification Test" }
    );
    let body = if is_zh {
        "这是一封来自 Atermio 定时任务引擎的测试邮件，说明您的 SMTP 邮箱通知配置已生效。"
    } else {
        "This is a test email from Atermio Scheduled Tasks. Your SMTP email notification configuration is working."
    };
    send_smtp_email(&config, &subject, body).await?;
    Ok("ok".to_string())
}

#[tauri::command]
pub async fn execute_proposed_remediation(
    app: AppHandle,
    scheduler_state: State<'_, SchedulerManager>,
    session_id: String,
    command: String,
) -> Result<String, String> {
    let snapshot = scheduler_state
        .state
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let sess_cfg = if session_id == "local" {
        None
    } else {
        snapshot.sessions.iter().find(|s| s.id == session_id).cloned()
    };
    let (out, _) = crate::ai::AiEngine::execute_copilot_terminal_command_with_origin(
        Some(&app),
        sess_cfg.as_ref(),
        &command,
        "auto",
        None,
        "scheduled",
    )
    .await?;
    let clean = combine_and_clean_output(&out.stdout, &out.stderr, snapshot.privacy_masking);
    Ok(format!("[Exit Code: {}]\n{}", out.exit_code, clean))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_task_auth_hash_detects_command_and_target_tampering() {
        let h1 = compute_task_auth_hash(
            &["s2".to_string(), "s1".to_string()],
            "systemctl restart nginx",
            Some("nginx -t"),
        );
        let h2 = compute_task_auth_hash(
            &["s1".to_string(), "s2".to_string()],
            "systemctl restart nginx",
            Some("nginx -t"),
        );
        assert_eq!(h1, h2, "target order should normalize identically");

        let h_tampered = compute_task_auth_hash(
            &["s1".to_string(), "s2".to_string()],
            "rm -rf /var/log/*",
            Some("nginx -t"),
        );
        assert_ne!(h1, h_tampered);
    }

    #[test]
    fn test_cron_expression_matching() {
        let dt = Local.with_ymd_and_hms(2026, 12, 30, 9, 15, 0).unwrap();
        assert!(cron_matches_local_dt("15 9 * * *", dt));
        assert!(cron_matches_local_dt("*/15 9 * * *", dt));
        assert!(!cron_matches_local_dt("0 9 * * *", dt));
        assert!(cron_matches_local_dt("15 8-10 30 12 *", dt));
        assert!(cron_matches_local_dt("15 9 * * 3", dt)); // 2026-12-30 is Wednesday (3)
        assert!(!cron_matches_local_dt("15 9 * * 1,2", dt));
    }

    #[test]
    fn test_template_rendering_and_grep_extractor() {
        let task = ScheduledTask {
            id: "t1".to_string(),
            name: "Daily Disk Check".to_string(),
            enabled: true,
            target_session_ids: vec!["s1".to_string()],
            schedule: ScheduledTaskSchedule::default(),
            missed_run_policy: "skip".to_string(),
            timeout_ms: 30_000,
            command: "df -h".to_string(),
            precheck_command: None,
            risk_level: "safe".to_string(),
            allow_unattended_high_risk: false,
            authorization_hash: None,
            max_runs: None,
            run_count: 0,
            expires_at_ms: None,
            mcp_triggerable: true,
            output: ScheduledTaskOutputConfig::default(),
            on_failure: ScheduledTaskFailurePolicy::default(),
            notify: ScheduledTaskNotifyConfig::default(),
            last_run_at_ms: None,
            last_status: None,
            last_remediation_at_ms: None,
            created_at_ms: 0,
            updated_at_ms: 0,
        };
        let hosts = vec![ScheduledHostRunResult {
            session_id: "s1".to_string(),
            session_name: "Prod Web".to_string(),
            host_label: "10.0.2.200".to_string(),
            precheck_passed: None,
            exit_code: 0,
            duration_ms: 210,
            output: "/dev/sda1 50G 42G 8G 84% /".to_string(),
            error: None,
        }];
        let rendered = render_report_template(
            "# {{task.name}} ({{run.status}})\n{{hosts_table}}\nDisk: {{grep:/dev/sda1}}\nAI: {{ai.summary}}",
            &task,
            "run-001",
            "manual",
            "success",
            1700000000000,
            210,
            &hosts,
            "/dev/sda1 50G 42G 8G 84% /",
            "Healthy",
            "",
            "",
        );
        assert!(rendered.contains("Daily Disk Check (success)"));
        assert!(rendered.contains("10.0.2.200"));
        assert!(rendered.contains("Disk: /dev/sda1 50G 42G 8G 84% /"));
        assert!(rendered.contains("AI: Healthy"));
    }

    #[tokio::test]
    async fn test_smtp_plain_delivery_against_local_mock_server() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            sock.write_all(b"220 mock.smtp.local ESMTP\r\n").await.unwrap();
            let mut reader = BufReader::new(sock);
            let mut in_data = false;
            let mut received_body = String::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).await.unwrap() == 0 {
                    break;
                }
                if in_data {
                    if line.trim_end_matches(['\r', '\n']) == "." {
                        in_data = false;
                        reader.get_mut().write_all(b"250 OK queued\r\n").await.unwrap();
                    } else {
                        received_body.push_str(&line);
                    }
                    continue;
                }
                let upper = line.trim().to_ascii_uppercase();
                if upper.starts_with("EHLO") {
                    reader.get_mut().write_all(b"250-mock.smtp.local\r\n250 AUTH PLAIN\r\n").await.unwrap();
                } else if upper.starts_with("AUTH PLAIN") {
                    reader.get_mut().write_all(b"235 Auth OK\r\n").await.unwrap();
                } else if upper.starts_with("MAIL FROM") || upper.starts_with("RCPT TO") {
                    reader.get_mut().write_all(b"250 OK\r\n").await.unwrap();
                } else if upper == "DATA" {
                    in_data = true;
                    reader.get_mut().write_all(b"354 End data with <CR><LF>.<CR><LF>\r\n").await.unwrap();
                } else if upper == "QUIT" {
                    reader.get_mut().write_all(b"221 Bye\r\n").await.unwrap();
                    break;
                }
            }
            received_body
        });

        let cfg = EmailNotifyConfig {
            enabled: true,
            smtp_host: "127.0.0.1".to_string(),
            smtp_port: port,
            security: "none".to_string(),
            username: "ops@example.com".to_string(),
            password: "secret".to_string(),
            from_address: "ops@example.com".to_string(),
            to_addresses: "admin@example.com".to_string(),
            subject_prefix: "[Atermio]".to_string(),
        };
        send_smtp_email(&cfg, "Patrol Alert", "Disk 95% full on prod-web").await.unwrap();
        let body = server.await.unwrap();
        assert!(body.contains("Subject: =?UTF-8?B?"));
        assert!(body.contains("To: <admin@example.com>"));
    }
}
