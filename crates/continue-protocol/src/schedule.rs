//! Wire types for managed workspaces and host-owned scheduled tasks.
use crate::{Effort, ProviderSelection};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Owning workspace classification for a conversation.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceKind {
    /// Standard user-registered project directory.
    #[default]
    Project,
    /// Host-managed isolated directory for a project-less conversation.
    General,
    /// Host-managed isolated directory for a project-less scheduled task.
    Schedule,
    /// Host-managed memory directory for a persistent Assistant (`workspaces/assistants/<id>`).
    Assistant,
}

/// Trigger specification for a scheduled task.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleSpec {
    /// One-shot trigger at an explicit Unix epoch timestamp in seconds.
    Once { run_at: f64 },
    /// Fixed-interval trigger in seconds (minimum 60 seconds).
    Interval {
        #[ts(type = "number")]
        every_secs: u64,
    },
    /// Standard 5-field cron expression (`min hour dom mon dow`) evaluated in the task timezone.
    Cron { expression: String },
}

/// How a scheduled task maps executions onto Continue conversations.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleSessionMode {
    /// Create a fresh conversation for each run.
    #[default]
    NewSession,
    /// Reuse one dedicated conversation created on first run.
    DedicatedSession,
    /// Append turns to an existing user conversation.
    TargetSession,
}

/// Behavior when a scheduled trigger arrives while a previous run is still active.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleOverlapPolicy {
    /// Skip the new trigger and record a `skipped` run.
    #[default]
    Skip,
    /// Enqueue onto the reused session's message queue (bounded depth).
    Queue,
    /// Launch a concurrent run (only for `new_session`, bounded concurrency).
    Allow,
}

/// Behavior when scheduled triggers were missed while the host slept or was offline.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleMisfirePolicy {
    /// Skip missed triggers and wait for the next future fire time.
    #[default]
    Skip,
    /// Coalesce missed triggers into at most one catch-up run within an optional grace window.
    RunOnce {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        #[ts(type = "number")]
        grace_secs: Option<u64>,
    },
}

/// Desktop notification preference stored alongside a scheduled task.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleNotifyPolicy {
    #[default]
    ErrorsAndWaiting,
    Always,
    Silent,
}

/// Lifecycle state of a scheduled task definition.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ScheduledTaskStatus {
    #[default]
    Enabled,
    Paused,
    Completed,
    AutoPaused,
}

/// Execution state of a single scheduled task run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ScheduledRunStatus {
    Running,
    Waiting,
    Completed,
    Failed,
    Stopped,
    TimedOut,
    Skipped,
    Unknown,
}

/// Origin of a scheduled task execution.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ScheduledRunTrigger {
    Scheduled,
    Manual,
    MisfireCatchup,
}

/// Kind of mutation recorded inline in a conversation transcript.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleActionKind {
    Created,
    Updated,
    Paused,
    Resumed,
    Deleted,
    Triggered,
}

/// Input payload for creating or replacing a scheduled task's mutable configuration.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ScheduledTaskInput {
    /// Optional user-registered project ID. `None` runs inside a host-managed isolated workspace.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<String>,
    /// Display name; when blank, the server derives a concise title from `prompt`.
    #[serde(default)]
    pub name: String,
    pub prompt: String,
    pub spec: ScheduleSpec,
    /// IANA timezone identifier (for example `Asia/Shanghai`).
    pub timezone: String,
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<Effort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub permission_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider_selection: Option<ProviderSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider_name: Option<String>,
    #[serde(default)]
    pub session_mode: ScheduleSessionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_session_id: Option<String>,
    #[serde(default)]
    pub overlap_policy: ScheduleOverlapPolicy,
    #[serde(default)]
    pub misfire_policy: ScheduleMisfirePolicy,
    /// Single-run execution timeout in seconds (clamped server-side).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[ts(type = "number")]
    pub timeout_secs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_runs: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub expires_at: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_consecutive_failures: Option<u32>,
    #[serde(default)]
    pub notify_policy: ScheduleNotifyPolicy,
    /// Whether the task starts enabled (`true` by default on create).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub enabled: Option<bool>,
}

/// Durable host-owned scheduled task definition plus live schedule summary.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ScheduledTask {
    pub id: String,
    /// Optional user-registered project ID (`None` for project-less tasks).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<String>,
    /// Display name of the linked user project when `project_id` is present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_name: Option<String>,
    pub name: String,
    pub prompt: String,
    /// True when `prompt` was shortened for a list response; fetch full prompt via `get_scheduled_task`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub prompt_truncated: Option<bool>,
    pub spec: ScheduleSpec,
    pub timezone: String,
    /// Human-readable summary of the schedule in the configured timezone.
    pub schedule_summary: String,
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<Effort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub permission_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider_selection: Option<ProviderSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider_name: Option<String>,
    pub session_mode: ScheduleSessionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_session_id: Option<String>,
    pub overlap_policy: ScheduleOverlapPolicy,
    pub misfire_policy: ScheduleMisfirePolicy,
    #[ts(type = "number")]
    pub timeout_secs: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_runs: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub expires_at: Option<f64>,
    pub max_consecutive_failures: u32,
    pub notify_policy: ScheduleNotifyPolicy,
    pub status: ScheduledTaskStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pause_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_run_at: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_run_at: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_run_status: Option<ScheduledRunStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_run_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_run_duration_ms: Option<f64>,
    #[serde(default)]
    pub active_runs: u32,
    pub run_count: u32,
    pub consecutive_failures: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub created_by_session_id: Option<String>,
    pub created_at: f64,
    pub updated_at: f64,
}

/// Durable execution record for one trigger of a scheduled task.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ScheduledRun {
    pub id: String,
    pub task_id: String,
    pub trigger: ScheduledRunTrigger,
    pub scheduled_for: f64,
    pub started_at: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub finished_at: Option<f64>,
    pub status: ScheduledRunStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error_message: Option<String>,
}

/// Validation and upcoming fire-time preview for a candidate schedule specification.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct SchedulePreview {
    pub valid: bool,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub normalized_expr: Option<String>,
    pub timezone: String,
    pub next_runs: Vec<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
}
