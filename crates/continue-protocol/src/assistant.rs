//! Wire types for host-resident Assistant Agents.
use crate::{Effort, ProviderProtocol, ProviderSnapshot, ScheduleSpec, TurnProvider, UserQuestion};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

/// Autonomy policy enforced by the host Assistant supervisor before dispatching Worker tasks.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AssistantAutonomyMode {
    /// V1 default: drafts a `TaskPlan` decision card for user approval before dispatching Workers.
    #[default]
    PlanConfirm,
    /// V3: dispatches sessions in authorized projects under rolling budgets and 2-round review caps.
    AutoDispatch,
    /// Read-only inspection, memory curation, and reporting; cannot create or steer write sessions.
    ObserveOnly,
}

/// Lifecycle state of an Assistant actor on its bound execution host.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AssistantStatus {
    #[default]
    ArmedIdle,
    Waking,
    WaitingDecision,
    /// V1 `Unprovisioned` Assistant awaiting Desktop reconnection to supply transient snapshots.
    AwaitingCredentials,
    Paused,
    LeaseError,
}

/// Host credential lease status for unattended execution.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AssistantLeaseState {
    /// V1 default: uses Desktop-attached forward snapshots verified against local `assistant_grants`.
    #[default]
    Unprovisioned,
    /// V2+: `0600` host `lease.json` active for unattended offline execution.
    Active,
    /// Explicitly revoked by user; blocks background Provider auto-refresh until re-granted.
    Revoked,
    /// Rejected by upstream Provider (`401`/`403`) or corrupted on disk; fails closed.
    AuthFailed,
}

/// How Worker sessions dispatched by an Assistant obtain model credentials.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AssistantWorkerCredentialMode {
    #[default]
    Cli,
    SharedProvider,
}

/// Repository or document perception mode for an authorized project.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AssistantWatchMode {
    #[default]
    Off,
    Ambient,
    Trigger,
}

/// Path-fingerprint authorization validity for an Assistant-linked project.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ProjectAuthorizationState {
    #[default]
    Valid,
    /// `project.path` changed after authorization; blocks inspection/dispatch until re-approved.
    InvalidatedPathChanged,
    MissingOnDisk,
}

/// Ownership lease governing whether an Assistant or human drives a managed Worker session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum StewardshipMode {
    AssistantManaged,
    HumanTakeover,
}

/// Execution lifecycle of an Assistant-managed Worker task.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ManagedTaskStatus {
    Queued,
    Running,
    WaitingApproval,
    Reviewing,
    Accepted,
    Escalated,
    Failed,
    Stopped,
}

/// Provenance confidence for a managed task's `project.path`-rooted `ChangeSummary`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ChangeAttributionState {
    #[default]
    Pending,
    /// Clean project-rooted baseline with zero concurrent turns and `agent_cwd` inside `project.path`.
    IsolatedRoot,
    /// Worker moved `agent_cwd` outside `project.path` (e.g. external linked Git worktree).
    ExternalWorkdir,
    /// Concurrent turns overlapped on `project.path` or snapshot baseline was unavailable/truncated.
    SharedOrIncomplete,
}

/// Rolling-window background wake and task creation circuit breakers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AssistantBudgetPolicy {
    pub max_autonomous_wakes_per_hour: u32,
    pub max_autonomous_tasks_per_day: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[ts(type = "number")]
    pub max_control_tokens_per_day: Option<u64>,
}

impl Default for AssistantBudgetPolicy {
    fn default() -> Self {
        Self {
            max_autonomous_wakes_per_hour: 20,
            max_autonomous_tasks_per_day: 12,
            max_control_tokens_per_day: None,
        }
    }
}

/// Quiet-hours window suppressing desktop OS alert popups while background tasks continue.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct QuietHoursConfig {
    pub enabled: bool,
    pub start_local: String,
    pub end_local: String,
    pub timezone: String,
}

/// Per-project authorization and perception configuration attached to an Assistant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AssistantProjectScope {
    pub project_id: String,
    #[serde(default)]
    pub auth_state: ProjectAuthorizationState,
    #[serde(default)]
    pub watch_git: AssistantWatchMode,
    #[serde(default)]
    pub watch_doc_globs: Vec<String>,
}

/// Mutable configuration payload for creating or updating an Assistant.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AssistantConfigInput {
    pub name: String,
    #[serde(default)]
    pub authorized_projects: Vec<AssistantProjectScope>,
    #[serde(default)]
    pub allow_general_workspace: bool,
    pub provider_id: String,
    pub provider_name: String,
    pub provider_protocol: ProviderProtocol,
    pub interactive_model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub patrol_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<Effort>,
    pub default_worker_agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_worker_permission_mode: Option<String>,
    #[serde(default)]
    pub worker_credential_mode: AssistantWorkerCredentialMode,
    #[serde(default)]
    pub autonomy_mode: AssistantAutonomyMode,
    #[serde(default)]
    pub budget_policy: AssistantBudgetPolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub patrol_schedule: Option<ScheduleSpec>,
    pub timezone: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub quiet_hours: Option<QuietHoursConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub instructions_markdown: Option<String>,
}

/// Native-only V2 lease payload attached by Tauri / `continue-client`; never returned to WebView.
#[derive(Clone, Serialize, Deserialize, TS)]
pub struct AssistantLeasePayload {
    pub control_provider: Box<ProviderSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub worker_launch: Option<TurnProvider>,
}

impl std::fmt::Debug for AssistantLeasePayload {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AssistantLeasePayload")
            .field("provider_id", &self.control_provider.provider.id)
            .field("credential", &"[redacted]")
            .finish()
    }
}

/// Compact summary rendered in Sidebar rows, hover cards, and Settings lists.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AssistantSummary {
    pub id: String,
    pub name: String,
    pub status: AssistantStatus,
    pub lease_state: AssistantLeaseState,
    #[ts(type = "number")]
    pub lease_epoch: u64,
    pub autonomy_mode: AssistantAutonomyMode,
    pub provider_id: String,
    pub provider_name: String,
    pub provider_protocol: ProviderProtocol,
    pub interactive_model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub patrol_model: Option<String>,
    pub default_worker_agent: String,
    pub worker_credential_mode: AssistantWorkerCredentialMode,
    #[serde(default)]
    pub allow_general_workspace: bool,
    pub authorized_project_ids: Vec<String>,
    pub invalidated_project_ids: Vec<String>,
    pub running_task_count: u32,
    pub queued_task_count: u32,
    pub waiting_decision_count: u32,
    pub unread: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pause_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_wake_at: Option<f64>,
    pub created_at: f64,
    pub updated_at: f64,
}

/// Candidate Worker session proposed by `propose_task_plan`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ProposedTaskItem {
    pub item_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_name: Option<String>,
    pub title: String,
    pub agent: String,
    pub goal_prompt: String,
    pub done_when: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub depends_on_item_id: Option<String>,
}

/// Approved plan item paired with a pre-allocated UUIDv4 `session_id` registered in `session_grants`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ApprovedPlanTaskLaunch {
    pub item_id: String,
    pub session_id: String,
}

/// Bounded summary record (`< 1.5 KiB`); full file diffs load via `Request::ChangeSummary`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ManagedTaskRecord {
    pub session_id: String,
    pub assistant_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_name: Option<String>,
    pub title: String,
    pub agent: String,
    pub done_when: String,
    pub status: ManagedTaskStatus,
    pub stewardship_mode: StewardshipMode,
    #[ts(type = "number")]
    pub stewardship_epoch: u64,
    pub acceptance_round: u32,
    pub max_acceptance_rounds: u32,
    pub attribution_state: ChangeAttributionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub changed_files: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub added_lines: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub removed_lines: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub depends_on_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_verdict: Option<String>,
    pub created_at: f64,
    pub updated_at: f64,
}

/// Keyset pagination cursor for `ListAssistantTasks` (`ORDER BY updated_at DESC, session_id DESC`).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ManagedTaskCursor {
    pub updated_at: f64,
    pub session_id: String,
}

/// Filter tab for `ListAssistantTasks`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ManagedTaskFilter {
    #[default]
    All,
    Active,
    NeedsAttention,
    Settled,
}

/// Provenance origin of an Assistant control-plane wake turn.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AssistantWakeSource {
    UserMessage {
        request_id: String,
    },
    PlanDecision {
        decision_id: String,
        approved: bool,
    },
    ManagedTaskEvent {
        session_id: String,
        task_title: String,
        detail: String,
    },
    GitAdvance {
        project_id: String,
        project_name: String,
        branch: String,
        new_commits: u32,
    },
    WatchedDocChanged {
        project_id: String,
        project_name: String,
        paths: Vec<String>,
    },
    ScheduledPatrol {
        schedule_id: String,
        label: String,
    },
    FollowupTimer {
        timer_id: String,
        note: String,
    },
    ManualPatrol {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        request_id: Option<String>,
    },
}

/// Folded 1-line digest of a background wake that concluded via `finish_silent`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct SilentWakeDigest {
    pub turn_id: String,
    pub at: f64,
    pub duration_ms: f64,
    pub source: AssistantWakeSource,
    pub action_summary: String,
}

/// Actionable decision card docked above the Assistant Composer.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AssistantDecisionItem {
    TaskPlan {
        decision_id: String,
        title: String,
        items: Vec<ProposedTaskItem>,
    },
    EscalatedApproval {
        decision_id: String,
        session_id: String,
        task_title: String,
        request_id: String,
        tool: String,
        input: Value,
        assistant_diagnosis: String,
    },
    EscalatedQuestion {
        decision_id: String,
        session_id: String,
        task_title: String,
        request_id: String,
        questions: Vec<UserQuestion>,
        assistant_diagnosis: String,
    },
    ReworkLimitReached {
        decision_id: String,
        session_id: String,
        task_title: String,
        rounds_attempted: u32,
        attribution_state: ChangeAttributionState,
        blocker_summary: String,
    },
}

impl AssistantDecisionItem {
    pub fn decision_id(&self) -> &str {
        match self {
            Self::TaskPlan { decision_id, .. }
            | Self::EscalatedApproval { decision_id, .. }
            | Self::EscalatedQuestion { decision_id, .. }
            | Self::ReworkLimitReached { decision_id, .. } => decision_id,
        }
    }
}

/// Streamable presentation event inside an Assistant conversation transcript.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AssistantEventKind {
    UserMessage {
        request_id: String,
        text: String,
    },
    WakeStarted {
        turn_id: String,
        source: AssistantWakeSource,
        model: String,
    },
    ControlTool {
        turn_id: String,
        tool_call_id: String,
        name: String,
        summary: String,
        is_error: bool,
    },
    AssistantText {
        turn_id: String,
        text: String,
    },
    SilentWakeEntry {
        digest: SilentWakeDigest,
    },
    ManagedTaskCard {
        task: Box<ManagedTaskRecord>,
    },
    DecisionRequested {
        decision: Box<AssistantDecisionItem>,
    },
    DecisionResolved {
        decision_id: String,
        approved: bool,
        resolution: String,
    },
    SegmentRotated {
        closed_segment_id: String,
        new_segment_id: String,
        summary: String,
    },
    TurnState {
        turn_id: String,
        failed: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        message: Option<String>,
    },
}

/// Monotonic persisted event record in an Assistant's transcript.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AssistantEvent {
    #[ts(type = "number")]
    pub seq: u64,
    pub assistant_id: String,
    pub segment_id: String,
    pub at: f64,
    pub event: AssistantEventKind,
}

/// Bounded detail snapshot for an Assistant (`< 128 KiB`); full task history uses `ListAssistantTasks`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AssistantDetailPayload {
    pub summary: AssistantSummary,
    pub config: AssistantConfigInput,
    pub active_tasks: Vec<ManagedTaskRecord>,
    pub pending_decisions: Vec<AssistantDecisionItem>,
    pub total_task_count: u32,
    pub memory_workspace_path: String,
    pub memory_files: Vec<String>,
}
