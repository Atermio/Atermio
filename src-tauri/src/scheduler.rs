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
const UNLIMITED_DIAG_SOFT_CEILING: u32 = 100;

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
    /// "command" | "ai_prompt"
    #[serde(default = "default_execution_mode")]
    pub execution_mode: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub ai_prompt: Option<String>,
    #[serde(default)]
    pub skill_id: Option<String>,
    /// "follow_global" (inherits main AI approval mode) | "standard" (Safe+Warning allowed, Critical blocked unless allowlisted) | "safe" (Safe only unless allowlisted)
    #[serde(default = "default_ai_risk_policy")]
    pub ai_risk_policy: String,
    /// Max autonomous AI steps per host (0 = unlimited, soft ceiling 100)
    #[serde(default = "default_ai_max_steps")]
    pub ai_max_steps: u32,
    /// Optional IDs of enabled outbound MCP servers this AI prompt task may invoke
    #[serde(default)]
    pub mcp_server_ids: Vec<String>,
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
fn default_execution_mode() -> String {
    "command".to_string()
}
fn default_ai_risk_policy() -> String {
    "follow_global".to_string()
}
fn default_approval_mode() -> String {
    "safe".to_string()
}
fn default_ai_max_steps() -> u32 {
    30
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
pub struct SchedulerSkillHint {
    pub id: String,
    pub name: String,
    pub instructions: String,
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
    #[serde(default)]
    pub global_allowlist: Vec<String>,
    #[serde(default = "default_approval_mode")]
    pub approval_mode: String,
    #[serde(default)]
    pub skills: Vec<SchedulerSkillHint>,
    #[serde(default)]
    pub mcp_servers: Vec<crate::mcp::McpServerConfig>,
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
        crate::ai::AiEngine::set_global_command_allowlist(payload.global_allowlist.clone());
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
        let is_ai_prompt_mode = task.execution_mode == "ai_prompt";

        // Assess command risk & verify SHA-256 pre-authorization for unattended high-risk command execution.
        // AI prompt mode enforces dynamic 3-tier risk checks + global allowlist per step instead.
        if !is_ai_prompt_mode {
            let (risk_level, _reason) = crate::ai::AiEngine::assess_risk(&task.command);
            let is_high_risk = risk_level != crate::ai::RiskLevel::Safe
                && !matches_command_allowlist(&task.command, &snapshot.global_allowlist);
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
        }

        let target_ids: Vec<String> = if task.target_session_ids.is_empty() {
            vec!["local".to_string()]
        } else {
            task.target_session_ids.clone()
        };

        let mut host_results: Vec<ScheduledHostRunResult> = Vec::with_capacity(target_ids.len());
        let timeout_ms = task.timeout_ms.clamp(5_000, 600_000);
        let mut ai_prompt_reports: Vec<String> = Vec::new();
        let mut ai_prompt_proposed: Vec<String> = Vec::new();
        let mut ai_prompt_steps_total: u32 = 0;
        let mut ai_prompt_has_warning = false;
        let mut ai_prompt_has_critical = false;

        let linked_skill_instructions = task
            .skill_id
            .as_deref()
            .and_then(|sid| snapshot.skills.iter().find(|s| s.id == sid))
            .map(|s| s.instructions.as_str());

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

            if is_ai_prompt_mode {
                let ai_out = run_ai_prompt_task_on_host(
                    app,
                    &snapshot,
                    &task,
                    linked_skill_instructions,
                    sid,
                    &session_name,
                    &host_label,
                    sess_cfg.as_ref(),
                    precheck_passed,
                    timeout_ms,
                )
                .await;
                ai_prompt_steps_total = ai_prompt_steps_total.saturating_add(ai_out.steps_run);
                if ai_out.finding_status == "warning" {
                    ai_prompt_has_warning = true;
                } else if ai_out.finding_status == "critical" {
                    ai_prompt_has_critical = true;
                }
                if let Some(rep) = ai_out.report_markdown {
                    if target_ids.len() > 1 {
                        ai_prompt_reports.push(format!("### {} (`{}`)\n\n{}", session_name, host_label, rep));
                    } else {
                        ai_prompt_reports.push(rep);
                    }
                }
                for p in ai_out.proposed_actions {
                    if !ai_prompt_proposed.contains(&p) {
                        ai_prompt_proposed.push(p);
                    }
                }
                host_results.push(ai_out.host_result);
                continue;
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
            if is_ai_prompt_mode && ai_prompt_has_critical {
                "failed".to_string()
            } else if is_ai_prompt_mode && ai_prompt_has_warning {
                "warning".to_string()
            } else {
                "success".to_string()
            }
        } else if all_precheck_skipped {
            "skipped_precheck".to_string()
        } else if failed_count < host_results.len() {
            "partial_failure".to_string()
        } else {
            "failed".to_string()
        };

        // 4-Tier Failure AI Handling (command mode) or AI Prompt collected metrics
        let mut ai_diagnosis: Option<String> = None;
        let mut diag_steps_run: u32 = ai_prompt_steps_total;
        let mut proposed_remediation: Option<Vec<String>> = if ai_prompt_proposed.is_empty() {
            None
        } else {
            Some(ai_prompt_proposed)
        };
        let mut remediation_executed: Option<String> = None;
        let mut updated_remediation_ts: Option<u64> = None;

        if !is_ai_prompt_mode && failed_count > 0 && task.on_failure.ai_policy != "off" && has_ai_config(&snapshot.ai_config) {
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

        // Optional AI Summary (in ai_prompt mode, reuse the autonomous AI report directly)
        let mut ai_summary: Option<String> = if is_ai_prompt_mode && !ai_prompt_reports.is_empty() {
            Some(ai_prompt_reports.join("\n\n---\n\n"))
        } else {
            None
        };
        if ai_summary.is_none() && task.output.enable_ai_summary {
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
            let localized_builtins = builtin_report_templates_for_lang(&snapshot.language);
            let tpl = snapshot
                .templates
                .iter()
                .find(|t| t.id == tpl_id)
                .cloned()
                .map(|t| {
                    if t.builtin {
                        localized_builtins
                            .iter()
                            .find(|b| b.id == t.id)
                            .cloned()
                            .unwrap_or(t)
                    } else {
                        t
                    }
                })
                .or_else(|| localized_builtins.into_iter().find(|t| t.id == tpl_id));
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
                    &snapshot.language,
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
            } else if record.status == "warning"
                || record.status == "partial_failure"
                || record.status == "skipped_precheck"
            {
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

pub fn builtin_report_templates_for_lang(language: &str) -> Vec<ReportTemplate> {
    if language.to_lowercase().starts_with("zh") {
        return vec![
            ReportTemplate {
                id: "tpl-linux-patrol".to_string(),
                name: "Linux 服务器智能巡检报告".to_string(),
                format: "markdown".to_string(),
                builtin: true,
                updated_at_ms: 0,
                content: "# {{task.name}} — 智能巡检报告\n\n- **运行 ID**: `{{run.id}}`\n- **执行时间**: {{run.date}}\n- **运行状态**: `{{run.status}}` ({{run.duration_ms}}ms)\n- **触发方式**: {{run.trigger}}\n\n## 主机执行汇总\n\n{{hosts_table}}\n\n## AI 巡检总结\n\n{{ai.summary}}\n\n## AI 根因诊断\n\n{{ai.diagnosis}}\n\n## 自愈执行轨迹\n\n{{remediation}}\n\n## 原样脱敏日志\n\n```text\n{{raw_output}}\n```\n".to_string(),
            },
            ReportTemplate {
                id: "tpl-switch-health".to_string(),
                name: "网络设备健康巡检报告".to_string(),
                format: "markdown".to_string(),
                builtin: true,
                updated_at_ms: 0,
                content: "# 网络设备巡检报告：{{task.name}}\n\n> 生成时间：{{run.date}} | 状态：**{{run.status}}**\n\n### 巡检设备列表\n{{hosts_table}}\n\n### AI 核心发现\n{{ai.summary}}\n\n### 异常诊断\n{{ai.diagnosis}}\n\n### 脱敏回显记录\n```text\n{{raw_output}}\n```\n".to_string(),
            },
            ReportTemplate {
                id: "tpl-ops-json".to_string(),
                name: "结构化 JSON 审计导出".to_string(),
                format: "json".to_string(),
                builtin: true,
                updated_at_ms: 0,
                content: "{\n  \"task\": \"{{task.name}}\",\n  \"run_id\": \"{{run.id}}\",\n  \"date\": \"{{run.date}}\",\n  \"status\": \"{{run.status}}\",\n  \"duration_ms\": {{run.duration_ms}},\n  \"hosts\": \"{{host.summary}}\"\n}\n".to_string(),
            },
        ];
    }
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
    language: &str,
) -> String {
    let is_zh = language.to_lowercase().starts_with("zh");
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

    let mut table = String::from(if is_zh {
        "| 会话 | 主机 | 退出码 | 耗时 | 错误 |\n| :--- | :--- | :---: | :---: | :--- |\n"
    } else {
        "| Session | Host | Exit Code | Duration | Error |\n| :--- | :--- | :---: | :---: | :--- |\n"
    });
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

    let empty_ai_summary = if is_zh {
        "（未启用或暂无内容）"
    } else {
        "(Not enabled or unavailable)"
    };
    let empty_ai_diag = if is_zh {
        "（本次巡检无故障诊断项）"
    } else {
        "(No failure diagnosis needed)"
    };
    let empty_remediation = if is_zh { "（无）" } else { "(None)" };
    let empty_grep = if is_zh { "（无匹配）" } else { "(no match)" };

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
                empty_ai_summary
            } else {
                ai_summary
            },
        )
        .replace(
            "{{ai.diagnosis}}",
            if ai_diagnosis.trim().is_empty() {
                empty_ai_diag
            } else {
                ai_diagnosis
            },
        )
        .replace(
            "{{remediation}}",
            if remediation.trim().is_empty() {
                empty_remediation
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
            empty_grep.to_string()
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
    if task.execution_mode == "ai_prompt" {
        out.push_str(&format!(
            "[SCHEDULED] Mode: ai_prompt | RiskPolicy: {} | Skill: {}\n[SCHEDULED] Prompt: {}\n",
            task.ai_risk_policy,
            task.skill_id.as_deref().unwrap_or("none"),
            task.ai_prompt.as_deref().unwrap_or("").trim()
        ));
    } else {
        out.push_str(&format!("[SCHEDULED] Command: {}\n", task.command));
    }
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
        "你是资深 SRE 运维助手。请严格使用简体中文（无论日志或命令输出为英文还是中文）根据定时巡检结果输出简洁、结构化的 Markdown 总结：1) 总体健康评级（正常/关注/严重）；2) 关键异常与指标摘要；3) 建议行动。严禁编造未在输出中出现的指标。"
    } else {
        "You are a senior SRE operations assistant. Write strictly in English. Produce a concise, structured Markdown summary for a scheduled patrol run: 1) Health Rating (Healthy/Warning/Critical); 2) Key metrics & anomalies; 3) Recommended actions. Never invent numbers absent from the output."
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

/// Checks whether a command matches any rule in the global or task allowlist.
pub fn matches_command_allowlist(command: &str, rules: &[String]) -> bool {
    crate::ai::AiEngine::matches_command_allowlist(command, rules)
}

pub fn resolve_effective_ai_risk_policy(ai_risk_policy: &str, global_approval_mode: &str) -> &'static str {
    match ai_risk_policy {
        "safe" => "safe",
        "standard" => "standard",
        _ => {
            // "follow_global": maps main AI approval mode (`full` -> standard; `safe`/`manual` -> safe unattended).
            if global_approval_mode == "full" {
                "standard"
            } else {
                "safe"
            }
        }
    }
}

/// Evaluates whether an AI-generated command is permitted under the 3-tier Agent risk policy
/// (`standard`: Safe+Warning allowed, Critical blocked unless allowlisted; `safe`: Safe only unless allowlisted).
/// Returns `(allowed, matched_via_allowlist)`.
pub fn is_ai_command_permitted(
    cmd: &str,
    risk: &crate::ai::RiskLevel,
    ai_risk_policy: &str,
    global_allowlist: &[String],
    task_remediations: &[ScheduledRemediationAction],
) -> (bool, bool) {
    let policy_allowed = match ai_risk_policy {
        "safe" => *risk == crate::ai::RiskLevel::Safe,
        _ => *risk != crate::ai::RiskLevel::Critical, // "standard" allows Safe + Warning
    };
    if policy_allowed {
        return (true, false);
    }
    if matches_command_allowlist(cmd, global_allowlist)
        || crate::ai::AiEngine::matches_global_command_allowlist(cmd)
    {
        return (true, true);
    }
    let task_cmds: Vec<String> = task_remediations.iter().map(|r| r.command.clone()).collect();
    if matches_command_allowlist(cmd, &task_cmds) {
        return (true, true);
    }
    (false, false)
}

struct AiPromptHostOutcome {
    host_result: ScheduledHostRunResult,
    report_markdown: Option<String>,
    finding_status: String,
    steps_run: u32,
    proposed_actions: Vec<String>,
}

#[allow(clippy::too_many_arguments)]
async fn run_ai_prompt_task_on_host(
    app: &AppHandle,
    snapshot: &SchedulerSyncPayload,
    task: &ScheduledTask,
    linked_skill_instructions: Option<&str>,
    session_id: &str,
    session_name: &str,
    host_label: &str,
    sess_cfg: Option<&crate::remote::RemoteSessionConfig>,
    precheck_passed: Option<bool>,
    timeout_ms: u64,
) -> AiPromptHostOutcome {
    let started = std::time::Instant::now();
    if !has_ai_config(&snapshot.ai_config) {
        return AiPromptHostOutcome {
            host_result: ScheduledHostRunResult {
                session_id: session_id.to_string(),
                session_name: session_name.to_string(),
                host_label: host_label.to_string(),
                precheck_passed,
                exit_code: -1,
                duration_ms: started.elapsed().as_millis() as u64,
                output: String::new(),
                error: Some(
                    "AI prompt task requires an AI API key/model configured in Settings -> AI."
                        .to_string(),
                ),
            },
            report_markdown: None,
            finding_status: "critical".to_string(),
            steps_run: 0,
            proposed_actions: Vec::new(),
        };
    }

    let user_goal = task
        .ai_prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| linked_skill_instructions.map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or("");
    if user_goal.is_empty() {
        return AiPromptHostOutcome {
            host_result: ScheduledHostRunResult {
                session_id: session_id.to_string(),
                session_name: session_name.to_string(),
                host_label: host_label.to_string(),
                precheck_passed,
                exit_code: -1,
                duration_ms: started.elapsed().as_millis() as u64,
                output: String::new(),
                error: Some("AI prompt task has an empty prompt and no linked skill instructions.".to_string()),
            },
            report_markdown: None,
            finding_status: "critical".to_string(),
            steps_run: 0,
            proposed_actions: Vec::new(),
        };
    }

    let max_steps = if task.ai_max_steps == 0 {
        UNLIMITED_DIAG_SOFT_CEILING
    } else {
        task.ai_max_steps.min(UNLIMITED_DIAG_SOFT_CEILING)
    };
    let effective_policy =
        resolve_effective_ai_risk_policy(&task.ai_risk_policy, &snapshot.approval_mode);
    let is_zh = snapshot.language.to_lowercase().starts_with("zh");
    let policy_desc = if effective_policy == "safe" {
        if is_zh {
            "当前策略为【严格只读】：仅允许执行只读检查命令，严禁执行任何修改/清理/重启命令。"
        } else {
            "Current policy is STRICT READ-ONLY: only read-only inspection commands are allowed; never execute mutating/cleanup/restart commands."
        }
    } else if is_zh {
        "当前策略为【常规运维放行+高危拦截】：允许执行只读巡检和常规维护（如安全清理旧日志、截断日志、重启普通应用服务），但严禁危及系统或数据安全的高危破坏性操作（如 rm -rf /、mkfs、dd、DROP DATABASE、系统关机重启），高危建议请放入 proposed_actions。"
    } else {
        "Current policy is STANDARD OPS: read-only inspection and routine maintenance (e.g. safe log cleanup/rotation) are allowed, while destructive system/data operations (e.g. rm -rf /, mkfs, dd, DROP DATABASE, reboot/shutdown) are forbidden and must be placed into proposed_actions instead."
    };

    // Discover tools from any opted-in enabled Outbound MCP servers for this task
    let mut mcp_tool_lookup: HashMap<String, (crate::mcp::McpServerConfig, String)> = HashMap::new();
    let mut mcp_tool_catalog_lines: Vec<String> = Vec::new();
    if !task.mcp_server_ids.is_empty() {
        for srv_id in &task.mcp_server_ids {
            let Some(srv) = snapshot
                .mcp_servers
                .iter()
                .find(|m| m.enabled && m.id == *srv_id)
            else {
                continue;
            };
            match tokio::time::timeout(
                Duration::from_secs(12),
                crate::mcp::discover_server_tools(srv),
            )
            .await
            {
                Ok(Ok(tools)) => {
                    for tool in tools.into_iter().take(24) {
                        let schema_compact = serde_json::to_string(&tool.input_schema)
                            .unwrap_or_else(|_| "{}".to_string());
                        let schema_short: String = schema_compact.chars().take(220).collect();
                        mcp_tool_catalog_lines.push(format!(
                            "- `{}`: {} | schema: {}",
                            tool.qualified_name,
                            tool.description.chars().take(140).collect::<String>(),
                            schema_short
                        ));
                        mcp_tool_lookup.insert(tool.qualified_name, (srv.clone(), tool.name));
                    }
                }
                Ok(Err(e)) => {
                    mcp_tool_catalog_lines.push(format!(
                        "- [MCP '{}' unavailable: {}]",
                        srv.name,
                        e.chars().take(180).collect::<String>()
                    ));
                }
                Err(_) => {
                    mcp_tool_catalog_lines.push(format!(
                        "- [MCP '{}' discovery timed out (12s)]",
                        srv.name
                    ));
                }
            }
        }
    }

    let has_mcp_tools = !mcp_tool_lookup.is_empty();
    let mcp_schema_hint = if has_mcp_tools {
        if is_zh {
            ", \"next_mcp_tool\": {\"qualified_name\": \"可用MCP工具全名\", \"arguments\": {}} 或 null（与 next_command 二选一）"
        } else {
            ", \"next_mcp_tool\": {\"qualified_name\": \"mcp_tool_name\", \"arguments\": {}} or null (choose either next_command or next_mcp_tool)"
        }
    } else {
        ""
    };

    let sys = if is_zh {
        format!(
            "你是自动化运维 AI 巡检与执行专家，正在无人值守定时任务中操作目标主机。{}\n【强制语言要求】当前软件界面语言为简体中文。无论任务提示词、技能 SOP 或主机命令回显是英文还是中文，你的 `reason`、`report_markdown`（包含所有标题、摘要、风险评级、检查项表格、异常发现与加固建议）都必须全程使用简体中文输出。\n【严格输出协议】你必须且只能输出单个纯 JSON 对象，禁止在 JSON 前后附加任何 bash 代码块、解释文字或 markdown 围栏，格式如下：\n{{\"done\": bool, \"next_command\": \"下一条要执行的单条或多行shell命令，完成或调用MCP时为null\"{}, \"reason\": \"用简体中文简短说明本步目的\", \"finding_status\": \"ok|warning|critical\", \"report_markdown\": \"当done=true时输出结构化简体中文Markdown报告（含巡检结论、关键指标/风险项表格、加固或后续建议）\", \"proposed_actions\": [\"需要人工确认的高危修复/加固命令\"]}}",
            policy_desc, mcp_schema_hint
        )
    } else {
        format!(
            "You are an autonomous DevOps inspection and maintenance AI running inside an unattended scheduled task. {}\n[MANDATORY LANGUAGE] The application UI language is English. Regardless of prompt, SOP, or host output language, write `reason` and `report_markdown` (all headings, summary, risk table, findings, and recommendations) strictly in English.\n[STRICT OUTPUT PROTOCOL] Output ONLY a single raw JSON object with NO bash blocks, NO markdown fences, and NO prose before/after the JSON:\n{{\"done\": bool, \"next_command\": \"next shell command to run or null when done/calling MCP\"{}, \"reason\": \"brief step purpose in English\", \"finding_status\": \"ok|warning|critical\", \"report_markdown\": \"structured English Markdown report when done=true (summary, key findings/metrics table, recommendations)\", \"proposed_actions\": [\"high-risk commands requiring operator approval\"]}}",
            policy_desc, mcp_schema_hint
        )
    };

    let mut transcript = format!(
        "Task: {}\nTarget Host: {} ({})\nSession Type: {}\nObjective / Prompt:\n{}\n",
        task.name,
        session_name,
        host_label,
        sess_cfg
            .map(|s| s.session_type.as_str())
            .unwrap_or("local"),
        user_goal
    );
    if !mcp_tool_catalog_lines.is_empty() {
        transcript.push_str("\nAvailable External Outbound MCP Tools (prefer read-only queries):\n");
        for line in &mcp_tool_catalog_lines {
            transcript.push_str(line);
            transcript.push('\n');
        }
    }
    if let Some(skill_instr) = linked_skill_instructions {
        let trimmed_skill = skill_instr.trim();
        if !trimmed_skill.is_empty() && trimmed_skill != user_goal {
            transcript.push_str(&format!("\nLinked Skill SOP:\n{}\n", trimmed_skill));
        }
    }
    if !task.command.trim().is_empty() && task.command.trim() != "hostname" {
        transcript.push_str(&format!("\nReference Commands:\n{}\n", task.command.trim()));
    }

    let mut step_trace = String::new();
    let mut steps_run: u32 = 0;
    let mut final_report: Option<String> = None;
    let mut finding_status = "ok".to_string();
    let mut proposed_actions: Vec<String> = Vec::new();
    let mut fatal_err: Option<String> = None;
    let mut invalid_json_retries: u8 = 0;
    let per_step_timeout = Duration::from_millis(timeout_ms.clamp(10_000, 120_000));

    for step_idx in 0..max_steps {
        let raw_reply = match call_scheduler_llm(&snapshot.ai_config, &sys, &transcript).await {
            Ok(r) => r,
            Err(e) => {
                fatal_err = Some(format!("AI step {} failed: {}", step_idx + 1, e));
                step_trace.push_str(&format!("[AI ERROR step {}] {}\n", step_idx + 1, e));
                break;
            }
        };

        let Some(obj) = extract_json_object(&raw_reply) else {
            // Never leak raw command drafts or unparsed JSON step objects as a final Markdown report.
            if invalid_json_retries < 2 && step_idx + 1 < max_steps {
                invalid_json_retries += 1;
                transcript.push_str(
                    "\n[System Format Error] Your previous reply could not be parsed as a single JSON object. Reply ONLY with a raw JSON object starting with `{` and ending with `}` (no bash blocks, no prose outside JSON).\n",
                );
                continue;
            }
            let looks_like_draft = raw_reply.contains("\"next_command\"")
                || raw_reply.contains("\"done\"")
                || raw_reply.contains("```bash");
            if !looks_like_draft && !raw_reply.trim().is_empty() {
                final_report = Some(raw_reply.trim().to_string());
            }
            break;
        };

        if let Some(fs) = obj.get("finding_status").and_then(|v| v.as_str()) {
            let norm = fs.trim().to_ascii_lowercase();
            if matches!(norm.as_str(), "ok" | "warning" | "critical") {
                finding_status = norm;
            }
        }
        if let Some(rep) = obj
            .get("report_markdown")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            final_report = Some(rep.to_string());
        }
        if let Some(arr) = obj.get("proposed_actions").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(c) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    if !proposed_actions.iter().any(|x| x == c) && proposed_actions.len() < 10 {
                        proposed_actions.push(c.to_string());
                    }
                }
            }
        }

        let done = obj.get("done").and_then(|v| v.as_bool()).unwrap_or(false);
        let next_cmd = obj
            .get("next_command")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let next_mcp_call = obj
            .get("next_mcp_tool")
            .and_then(|v| v.as_object())
            .and_then(|m| {
                let qn = m
                    .get("qualified_name")
                    .or_else(|| m.get("name"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())?;
                let args = m
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({}));
                Some((qn.to_string(), args))
            });
        let reason = obj
            .get("reason")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");

        if done || (next_cmd.is_none() && next_mcp_call.is_none()) || step_idx + 1 >= max_steps {
            break;
        }

        if let Some((qname, mcp_args)) = next_mcp_call {
            steps_run += 1;
            let step_start = std::time::Instant::now();
            if let Some((srv, raw_tool_name)) = mcp_tool_lookup.get(&qname) {
                let mcp_fut = crate::mcp::invoke_server_tool(srv, raw_tool_name, mcp_args.clone());
                match tokio::time::timeout(Duration::from_secs(25), mcp_fut).await {
                    Ok(Ok(raw_res)) => {
                        let clean = combine_and_clean_output(&raw_res, "", snapshot.privacy_masking);
                        let step_ms = step_start.elapsed().as_millis() as u64;
                        let entry = format!(
                            "[AI Step {} | MCP TOOL {} | {}ms] ({})\nargs: {}\n{}\n",
                            steps_run,
                            qname,
                            step_ms,
                            reason,
                            serde_json::to_string(&mcp_args).unwrap_or_default(),
                            clean.chars().take(3000).collect::<String>()
                        );
                        step_trace.push_str(&entry);
                        step_trace.push('\n');
                        transcript.push_str(&format!("\n{}\n", entry));
                    }
                    Ok(Err(e)) => {
                        let entry = format!(
                            "[AI Step {} | MCP TOOL {} | ERROR] ({})\nError: {}\n",
                            steps_run, qname, reason, e
                        );
                        step_trace.push_str(&entry);
                        step_trace.push('\n');
                        transcript.push_str(&format!("\n{}\n", entry));
                    }
                    Err(_) => {
                        let entry = format!(
                            "[AI Step {} | MCP TOOL {} | TIMEOUT 25000ms] ({})\n",
                            steps_run, qname, reason
                        );
                        step_trace.push_str(&entry);
                        step_trace.push('\n');
                        transcript.push_str(&format!("\n{}\n", entry));
                    }
                }
            } else {
                let entry = format!(
                    "[AI Step {} | MCP TOOL {} | NOT FOUND] Tool is not enabled for this task.\n",
                    steps_run, qname
                );
                step_trace.push_str(&entry);
                transcript.push_str(&format!("\n{}\n", entry));
            }
            continue;
        }

        let cmd = next_cmd.unwrap();
        let (risk, risk_reason) = crate::ai::AiEngine::assess_risk(cmd);
        let (allowed, via_allowlist) = is_ai_command_permitted(
            cmd,
            &risk,
            effective_policy,
            &snapshot.global_allowlist,
            &task.on_failure.allowlisted_remediations,
        );

        if !allowed {
            let reject_msg = format!(
                "[SECURITY GUARD REJECTED] risk={:?} cmd=`{}` reason={}",
                risk,
                cmd,
                risk_reason.as_deref().unwrap_or("policy restriction")
            );
            step_trace.push_str(&reject_msg);
            step_trace.push('\n');
            if !proposed_actions.iter().any(|x| x == cmd) && proposed_actions.len() < 10 {
                proposed_actions.push(cmd.to_string());
            }
            transcript.push_str(&format!(
                "\n{}\nThis command was blocked by the active risk policy ({}). Do NOT retry blocked destructive commands; either continue with permitted inspection commands or finish with done=true and include it in proposed_actions.\n",
                reject_msg, task.ai_risk_policy
            ));
            continue;
        }

        steps_run += 1;
        let step_start = std::time::Instant::now();
        let tag = if via_allowlist {
            format!("risk={:?} [ALLOWLIST_OVERRIDE]", risk)
        } else {
            format!("risk={:?}", risk)
        };
        let fut = crate::ai::AiEngine::execute_copilot_terminal_command_with_origin(
            Some(app),
            sess_cfg,
            cmd,
            "auto",
            None,
            "scheduled",
        );
        match tokio::time::timeout(per_step_timeout, fut).await {
            Ok(Ok((out, _))) => {
                let clean = combine_and_clean_output(&out.stdout, &out.stderr, snapshot.privacy_masking);
                let step_ms = step_start.elapsed().as_millis() as u64;
                let entry = format!(
                    "[AI Step {} | {} | exit={} | {}ms] ({})\n$ {}\n{}\n",
                    steps_run,
                    tag,
                    out.exit_code,
                    step_ms,
                    reason,
                    cmd,
                    clean.chars().take(3000).collect::<String>()
                );
                step_trace.push_str(&entry);
                step_trace.push('\n');
                transcript.push_str(&format!("\n{}\n", entry));
            }
            Ok(Err(e)) => {
                let entry = format!(
                    "[AI Step {} | {} | ERROR] ({})\n$ {}\nError: {}\n",
                    steps_run, tag, reason, cmd, e
                );
                step_trace.push_str(&entry);
                step_trace.push('\n');
                transcript.push_str(&format!("\n{}\n", entry));
            }
            Err(_) => {
                let entry = format!(
                    "[AI Step {} | {} | TIMEOUT {}ms] ({})\n$ {}\n",
                    steps_run,
                    tag,
                    per_step_timeout.as_millis(),
                    reason,
                    cmd
                );
                step_trace.push_str(&entry);
                step_trace.push('\n');
                transcript.push_str(&format!("\n{}\n", entry));
            }
        }
    }

    // If loop ended without a clean Markdown final report, request a dedicated pure-Markdown synthesis
    // in the user's software language so raw JSON or unexecuted command blocks never leak into the report.
    let report_looks_raw_json = final_report
        .as_deref()
        .map(|s| {
            let t = s.trim();
            t.starts_with('{') || t.contains("\"next_command\"") || t.contains("\"done\": false")
        })
        .unwrap_or(false);
    if (final_report.is_none() || report_looks_raw_json) && fatal_err.is_none() {
        let synth_sys = if is_zh {
            "你是资深 SRE 与 Linux 安全审计专家。请严格使用简体中文输出一份清晰、结构化的 Markdown 巡检报告（不要输出 JSON，不要输出未执行的命令草稿），包含：1) 总体风险评级（正常/关注/严重）；2) 各检查维度结果与关键数据汇总表；3) 发现的风险项与具体加固建议。严禁编造未在采集输出中出现的数据。"
        } else {
            "You are a senior SRE and Linux security audit expert. Write strictly in English and output a clean, structured Markdown patrol report (NO JSON, NO unexecuted command drafts) containing: 1) Overall Health/Risk Rating; 2) Key Findings & Metrics Summary Table; 3) Identified Risks and Actionable Recommendations. Never invent data absent from the collected output."
        };
        let synth_prompt = format!(
            "{}\n\n[System] Data collection has concluded. Produce the final Markdown report summarizing all verified findings above.",
            transcript
        );
        if let Ok(raw) = call_scheduler_llm(&snapshot.ai_config, synth_sys, &synth_prompt).await {
            if let Some(obj) = extract_json_object(&raw) {
                if let Some(rep) = obj
                    .get("report_markdown")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    final_report = Some(rep.to_string());
                }
            } else if !raw.trim().is_empty() {
                final_report = Some(raw.trim().to_string());
            }
        }
    }

    let exit_code = if fatal_err.is_some() { -1 } else { 0 };
    AiPromptHostOutcome {
        host_result: ScheduledHostRunResult {
            session_id: session_id.to_string(),
            session_name: session_name.to_string(),
            host_label: host_label.to_string(),
            precheck_passed,
            exit_code,
            duration_ms: started.elapsed().as_millis() as u64,
            output: step_trace.trim_end().to_string(),
            error: fatal_err,
        },
        report_markdown: final_report,
        finding_status,
        steps_run,
        proposed_actions,
    }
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

fn is_preferred_scheduler_json(val: &serde_json::Value) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    obj.contains_key("done")
        || obj.contains_key("next_command")
        || obj.contains_key("next_mcp_tool")
        || obj.contains_key("next_readonly_command")
        || obj.contains_key("report_markdown")
        || obj.contains_key("selected_id")
}

/// Robustly extracts a JSON object from an LLM reply, tolerating leading/trailing prose or
/// bash code blocks containing braces (e.g., `awk '{print $1}'`) before the JSON block.
fn extract_json_object(raw: &str) -> Option<serde_json::Value> {
    let trimmed = raw.trim();
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) {
        if v.is_object() {
            return Some(v);
        }
    }

    // 1. Inspect fenced code blocks (preferring the last valid JSON object, especially with action keys)
    let mut fence_candidates: Vec<serde_json::Value> = Vec::new();
    let mut cursor = trimmed;
    while let Some(open_idx) = cursor.find("```") {
        let after_open = &cursor[open_idx + 3..];
        let Some(nl_idx) = after_open.find('\n') else {
            break;
        };
        let body_and_rest = &after_open[nl_idx + 1..];
        let Some(close_idx) = body_and_rest.find("```") else {
            break;
        };
        let block = body_and_rest[..close_idx].trim();
        if block.starts_with('{') && block.ends_with('}') {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(block) {
                if v.is_object() {
                    fence_candidates.push(v);
                }
            }
        }
        cursor = &body_and_rest[close_idx + 3..];
    }
    if let Some(best) = fence_candidates
        .iter()
        .rev()
        .find(|v| is_preferred_scheduler_json(v))
    {
        return Some(best.clone());
    }
    if let Some(last) = fence_candidates.pop() {
        return Some(last);
    }

    // 2. Scan quote-aware balanced `{ ... }` spans across the full text
    let bytes = trimmed.as_bytes();
    let mut span_candidates: Vec<serde_json::Value> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'{' {
            let start = i;
            let mut depth: i32 = 0;
            let mut in_str = false;
            let mut escaped = false;
            let mut j = start;
            while j < bytes.len() {
                let b = bytes[j];
                if in_str {
                    if escaped {
                        escaped = false;
                    } else if b == b'\\' {
                        escaped = true;
                    } else if b == b'"' {
                        in_str = false;
                    }
                } else {
                    match b {
                        b'"' => in_str = true,
                        b'{' => depth += 1,
                        b'}' => {
                            depth -= 1;
                            if depth == 0 {
                                if let Ok(v) =
                                    serde_json::from_str::<serde_json::Value>(&trimmed[start..=j])
                                {
                                    if v.is_object() {
                                        span_candidates.push(v);
                                        i = j;
                                        break;
                                    }
                                }
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                j += 1;
            }
        }
        i += 1;
    }
    if let Some(best) = span_candidates
        .iter()
        .rev()
        .find(|v| is_preferred_scheduler_json(v))
    {
        return Some(best.clone());
    }
    span_candidates.pop()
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

fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn render_inline_md_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let chars: Vec<char> = text.chars().collect();
    let len = chars.len();
    let mut i = 0;
    while i < len {
        // Inline code: `...`
        if chars[i] == '`' {
            if let Some(rel) = chars[i + 1..].iter().position(|&c| c == '`') {
                let code: String = chars[i + 1..i + 1 + rel].iter().collect();
                out.push_str("<code style=\"background:#eef2ff;color:#312e81;padding:1px 5px;border-radius:4px;font-family:Consolas,Menlo,monospace;font-size:12px;\">");
                out.push_str(&escape_html(&code));
                out.push_str("</code>");
                i += rel + 2;
                continue;
            }
        }
        // Bold: **...**
        if i + 1 < len && chars[i] == '*' && chars[i + 1] == '*' {
            if let Some(rel) = (i + 2..len.saturating_sub(1))
                .find(|&k| chars[k] == '*' && chars[k + 1] == '*')
            {
                let inner: String = chars[i + 2..rel].iter().collect();
                out.push_str("<strong style=\"color:#0f172a;\">");
                out.push_str(&render_inline_md_html(&inner));
                out.push_str("</strong>");
                i = rel + 2;
                continue;
            }
        }
        match chars[i] {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
        i += 1;
    }
    out
}

fn is_md_table_separator(line: &str) -> bool {
    let trimmed = line.trim();
    if !trimmed.contains('-') {
        return false;
    }
    trimmed
        .trim_matches('|')
        .split('|')
        .all(|cell| {
            let c = cell.trim();
            !c.is_empty() && c.chars().all(|ch| ch == '-' || ch == ':' || ch == ' ')
        })
}

fn split_md_table_cells(line: &str) -> Vec<String> {
    line.trim()
        .trim_matches('|')
        .split('|')
        .map(|s| s.trim().to_string())
        .collect()
}

/// Converts Markdown patrol report content into an inline-styled HTML email body compatible
/// with desktop/web mail clients (Outlook, Gmail, QQ Mail, 163 Mail, Apple Mail).
pub fn markdown_to_email_html(body: &str, subject: &str) -> String {
    let trimmed_lower = body.trim_start().to_ascii_lowercase();
    if trimmed_lower.starts_with("<!doctype html") || trimmed_lower.starts_with("<html") {
        return body.to_string();
    }

    let lines: Vec<&str> = body.lines().collect();
    let mut html = String::with_capacity(body.len() + 1024);
    let mut i = 0;
    let mut in_ul = false;
    let mut in_ol = false;

    let close_lists = |buf: &mut String, ul: &mut bool, ol: &mut bool| {
        if *ul {
            buf.push_str("</ul>\n");
            *ul = false;
        }
        if *ol {
            buf.push_str("</ol>\n");
            *ol = false;
        }
    };

    while i < lines.len() {
        let line = lines[i];
        let t = line.trim();

        // Fenced code block
        if t.starts_with("```") {
            close_lists(&mut html, &mut in_ul, &mut in_ol);
            let mut code_buf = String::new();
            i += 1;
            while i < lines.len() && !lines[i].trim().starts_with("```") {
                code_buf.push_str(lines[i]);
                code_buf.push('\n');
                i += 1;
            }
            if i < lines.len() {
                i += 1;
            }
            html.push_str("<pre style=\"background:#0f172a;color:#e2e8f0;padding:12px 14px;border-radius:8px;overflow-x:auto;font-family:Consolas,Menlo,monospace;font-size:12px;line-height:1.5;margin:10px 0;\"><code>");
            html.push_str(&escape_html(code_buf.trim_end_matches('\n')));
            html.push_str("</code></pre>\n");
            continue;
        }

        // Empty line
        if t.is_empty() {
            close_lists(&mut html, &mut in_ul, &mut in_ol);
            i += 1;
            continue;
        }

        // Horizontal rule
        if t == "---" || t == "***" || t == "___" {
            close_lists(&mut html, &mut in_ul, &mut in_ol);
            html.push_str("<hr style=\"border:none;border-top:1px solid #e2e8f0;margin:16px 0;\"/>\n");
            i += 1;
            continue;
        }

        // Markdown table
        if t.contains('|') && i + 1 < lines.len() && is_md_table_separator(lines[i + 1]) {
            close_lists(&mut html, &mut in_ul, &mut in_ol);
            let headers = split_md_table_cells(line);
            html.push_str("<div style=\"overflow-x:auto;margin:12px 0;\"><table style=\"width:100%;border-collapse:collapse;font-size:13px;\"><thead><tr>");
            for h in headers {
                html.push_str("<th style=\"text-align:left;padding:8px 10px;background:#f1f5f9;border:1px solid #cbd5e1;color:#1e293b;font-weight:600;\">");
                html.push_str(&render_inline_md_html(&h));
                html.push_str("</th>");
            }
            html.push_str("</tr></thead><tbody>");
            i += 2;
            let mut row_idx = 0usize;
            while i < lines.len() && lines[i].trim().contains('|') && !lines[i].trim().is_empty() {
                let bg = if row_idx % 2 == 1 { "#f8fafc" } else { "#ffffff" };
                let cells = split_md_table_cells(lines[i]);
                html.push_str(&format!("<tr style=\"background:{};\">", bg));
                for c in cells {
                    html.push_str("<td style=\"padding:7px 10px;border:1px solid #e2e8f0;color:#334155;vertical-align:top;\">");
                    html.push_str(&render_inline_md_html(&c));
                    html.push_str("</td>");
                }
                html.push_str("</tr>");
                row_idx += 1;
                i += 1;
            }
            html.push_str("</tbody></table></div>\n");
            continue;
        }

        // Headings
        if let Some(rest) = t.strip_prefix("#### ") {
            close_lists(&mut html, &mut in_ul, &mut in_ol);
            html.push_str("<h4 style=\"margin:14px 0 6px;font-size:14px;color:#1e293b;\">");
            html.push_str(&render_inline_md_html(rest));
            html.push_str("</h4>\n");
            i += 1;
            continue;
        }
        if let Some(rest) = t.strip_prefix("### ") {
            close_lists(&mut html, &mut in_ul, &mut in_ol);
            html.push_str("<h3 style=\"margin:16px 0 8px;font-size:15px;color:#1e293b;\">");
            html.push_str(&render_inline_md_html(rest));
            html.push_str("</h3>\n");
            i += 1;
            continue;
        }
        if let Some(rest) = t.strip_prefix("## ") {
            close_lists(&mut html, &mut in_ul, &mut in_ol);
            html.push_str("<h2 style=\"margin:18px 0 8px;padding-bottom:4px;border-bottom:1px solid #e2e8f0;font-size:16px;color:#0f172a;\">");
            html.push_str(&render_inline_md_html(rest));
            html.push_str("</h2>\n");
            i += 1;
            continue;
        }
        if let Some(rest) = t.strip_prefix("# ") {
            close_lists(&mut html, &mut in_ul, &mut in_ol);
            html.push_str("<h1 style=\"margin:0 0 12px;font-size:20px;color:#0f172a;\">");
            html.push_str(&render_inline_md_html(rest));
            html.push_str("</h1>\n");
            i += 1;
            continue;
        }

        // Blockquote
        if let Some(rest) = t.strip_prefix("> ") {
            close_lists(&mut html, &mut in_ul, &mut in_ol);
            html.push_str("<blockquote style=\"margin:8px 0;padding:8px 12px;border-left:3px solid #6366f1;background:#f8fafc;color:#475569;font-size:13px;\">");
            html.push_str(&render_inline_md_html(rest));
            html.push_str("</blockquote>\n");
            i += 1;
            continue;
        }

        // Unordered list
        if let Some(rest) = t.strip_prefix("- ").or_else(|| t.strip_prefix("* ")) {
            if in_ol {
                html.push_str("</ol>\n");
                in_ol = false;
            }
            if !in_ul {
                html.push_str("<ul style=\"margin:6px 0;padding-left:20px;color:#334155;\">\n");
                in_ul = true;
            }
            html.push_str("<li style=\"margin:3px 0;line-height:1.6;\">");
            html.push_str(&render_inline_md_html(rest));
            html.push_str("</li>\n");
            i += 1;
            continue;
        }

        // Ordered list (e.g. `1. ...`)
        if let Some(dot_pos) = t.find(". ") {
            if dot_pos > 0 && t[..dot_pos].chars().all(|c| c.is_ascii_digit()) {
                let rest = &t[dot_pos + 2..];
                if in_ul {
                    html.push_str("</ul>\n");
                    in_ul = false;
                }
                if !in_ol {
                    html.push_str("<ol style=\"margin:6px 0;padding-left:22px;color:#334155;\">\n");
                    in_ol = true;
                }
                html.push_str("<li style=\"margin:3px 0;line-height:1.6;\">");
                html.push_str(&render_inline_md_html(rest));
                html.push_str("</li>\n");
                i += 1;
                continue;
            }
        }

        // Regular paragraph
        close_lists(&mut html, &mut in_ul, &mut in_ol);
        html.push_str("<p style=\"margin:6px 0;line-height:1.65;color:#334155;\">");
        html.push_str(&render_inline_md_html(line));
        html.push_str("</p>\n");
        i += 1;
    }

    close_lists(&mut html, &mut in_ul, &mut in_ol);

    format!(
        "<!DOCTYPE html><html lang=\"auto\"><head><meta charset=\"UTF-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{}</title></head><body style=\"margin:0;padding:24px 16px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;font-size:14px;color:#1e293b;\"><div style=\"max-width:760px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;box-shadow:0 2px 8px rgba(15,23,42,0.06);\"><div style=\"padding:16px 24px;background:linear-gradient(90deg,#312e81,#0284c7);color:#ffffff;font-size:15px;font-weight:600;\">{}</div><div style=\"padding:20px 24px;\">{}</div><div style=\"padding:12px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;\">Sent by Atermio Scheduled Tasks</div></div></body></html>",
        escape_html(subject),
        escape_html(subject),
        html
    )
}

fn wrap_base64_76(input: &[u8]) -> String {
    let b64 = base64::engine::general_purpose::STANDARD.encode(input);
    b64.as_bytes()
        .chunks(76)
        .filter_map(|c| std::str::from_utf8(c).ok())
        .collect::<Vec<_>>()
        .join("\r\n")
}

fn build_mime_message(from: &str, to_list: &[String], subject: &str, body: &str) -> String {
    let date = Local::now().to_rfc2822();
    let boundary = format!("----=_Atermio_{}", uuid::Uuid::new_v4().simple());
    let html_body = markdown_to_email_html(body, subject);
    let plain_b64 = wrap_base64_76(body.as_bytes());
    let html_b64 = wrap_base64_76(html_body.as_bytes());
    format!(
        "From: <{}>\r\nTo: {}\r\nDate: {}\r\nSubject: {}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary=\"{}\"\r\n\r\n--{}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n{}\r\n\r\n--{}\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n{}\r\n\r\n--{}--\r\n.\r\n",
        from,
        to_list.iter().map(|t| format!("<{}>", t)).collect::<Vec<_>>().join(", "),
        date,
        format_rfc2047_subject(subject),
        boundary,
        boundary,
        plain_b64,
        boundary,
        html_b64,
        boundary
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
            execution_mode: "command".to_string(),
            command: "df -h".to_string(),
            ai_prompt: None,
            skill_id: None,
            ai_risk_policy: "standard".to_string(),
            ai_max_steps: 30,
            mcp_server_ids: Vec::new(),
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
            "en-US",
        );
        assert!(rendered.contains("Daily Disk Check (success)"));
        assert!(rendered.contains("10.0.2.200"));
        assert!(rendered.contains("Disk: /dev/sda1 50G 42G 8G 84% /"));
        assert!(rendered.contains("AI: Healthy"));
        assert!(rendered.contains("| Session | Host | Exit Code | Duration | Error |"));

        let rendered_zh = render_report_template(
            &builtin_report_templates_for_lang("zh-CN")[0].content,
            &task,
            "run-002",
            "manual",
            "success",
            1700000000000,
            210,
            &hosts,
            "/dev/sda1 50G 42G 8G 84% /",
            "系统健康",
            "",
            "",
            "zh-CN",
        );
        assert!(rendered_zh.contains("智能巡检报告"));
        assert!(rendered_zh.contains("| 会话 | 主机 | 退出码 | 耗时 | 错误 |"));
    }

    #[test]
    fn test_extract_json_object_handles_preceding_bash_awk_braces() {
        let reply = r#"```bash
echo '=== ACCOUNTS ==='; awk -F: '($7 !~ /(nologin|false)/){print $1}' /etc/passwd
```

```json
{"done": false, "next_command": "ss -tulnp", "reason": "检查监听端口", "finding_status": "ok"}
```"#;
        let obj = extract_json_object(reply).expect("should extract json block despite awk braces");
        assert_eq!(obj["done"], false);
        assert_eq!(obj["next_command"], "ss -tulnp");
        assert_eq!(obj["reason"], "检查监听端口");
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
        assert!(body.contains("Content-Type: multipart/alternative;"));
        assert!(body.contains("Content-Type: text/html; charset=UTF-8"));
    }

    #[test]
    fn test_markdown_to_email_html_renders_tables_code_and_escapes_html() {
        let md = "# 巡检报告\n\n- **状态**: `warning`\n\n| 主机 | 退出码 |\n| :--- | :---: |\n| prod <1> | `0` |\n\n```bash\necho hi\n```";
        let html = markdown_to_email_html(md, "[Atermio] Patrol");
        assert!(html.contains("<!DOCTYPE html>"));
        assert!(html.contains("<table"));
        assert!(html.contains("prod &lt;1&gt;"));
        assert!(html.contains("<pre"));
        assert!(html.contains("echo hi"));
    }

    #[test]
    fn test_command_allowlist_and_three_tier_ai_policy() {
        let global = vec![
            "systemctl reboot".to_string(),
            "find /var/log/nginx -name *.log -mtime +7 -delete".to_string(),
            "rm -f /var/log/app/*.log".to_string(),
            "*".to_string(), // bare wildcard must be ignored
        ];
        assert!(matches_command_allowlist("  systemctl   reboot ", &global));
        assert!(matches_command_allowlist("rm -f /var/log/app/access.log", &global));
        assert!(!matches_command_allowlist("rm -rf /", &global));

        // Standard policy: Safe & Warning allowed, Critical blocked unless allowlisted
        assert_eq!(
            is_ai_command_permitted("df -h", &crate::ai::RiskLevel::Safe, "standard", &global, &[]),
            (true, false)
        );
        assert_eq!(
            is_ai_command_permitted("truncate -s 0 /var/log/app.log", &crate::ai::RiskLevel::Warning, "standard", &global, &[]),
            (true, false)
        );
        assert_eq!(
            is_ai_command_permitted("rm -rf /", &crate::ai::RiskLevel::Critical, "standard", &global, &[]),
            (false, false)
        );
        assert_eq!(
            is_ai_command_permitted("systemctl reboot", &crate::ai::RiskLevel::Critical, "standard", &global, &[]),
            (true, true)
        );

        // Safe policy: Warning blocked unless allowlisted
        assert_eq!(
            is_ai_command_permitted("truncate -s 0 /var/log/app.log", &crate::ai::RiskLevel::Warning, "safe", &global, &[]),
            (false, false)
        );
        assert_eq!(
            is_ai_command_permitted("rm -f /var/log/app/error.log", &crate::ai::RiskLevel::Warning, "safe", &global, &[]),
            (true, true)
        );
    }
}
