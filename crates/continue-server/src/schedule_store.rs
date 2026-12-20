//! SQLite persistence, validation, and atomic due-trigger claiming for scheduled tasks.
use crate::{
    cron::{self, now_secs as now},
    store::Store,
    workspaces,
};
use anyhow::{Context, Result, bail};
use continue_protocol::{
    Effort, ProviderSelection, ScheduleMisfirePolicy, ScheduleNotifyPolicy, ScheduleOverlapPolicy,
    ScheduleSessionMode, ScheduleSpec, ScheduledRun, ScheduledRunStatus, ScheduledRunTrigger,
    ScheduledTask, ScheduledTaskInput, ScheduledTaskStatus, WorkspaceKind,
};
use rusqlite::{OptionalExtension, params};
use std::path::Path;
use uuid::Uuid;

pub const MAX_SCHEDULED_TASKS: usize = 100;
pub const DEFAULT_TIMEOUT_SECS: u64 = 1800;
pub const MIN_TIMEOUT_SECS: u64 = 60;
pub const MAX_TIMEOUT_SECS: u64 = 14_400;
pub const DEFAULT_MAX_CONSECUTIVE_FAILURES: u32 = 5;
pub const MAX_PROMPT_BYTES: usize = 64 * 1024;
pub const MAX_NAME_CHARS: usize = 100;
pub const MAX_CONCURRENT_RUNS_PER_TASK: u32 = 2;
const DEFAULT_MISFIRE_GRACE_SECS: u64 = 3600;
const LIST_PROMPT_PREVIEW_BYTES: usize = 512;

/// One atomically claimed trigger ready for the scheduler loop to launch.
#[derive(Debug, Clone)]
pub struct ClaimedTrigger {
    pub task: ScheduledTask,
    pub effective_project_id: String,
    pub trigger: ScheduledRunTrigger,
    pub scheduled_for: f64,
}

/// Result of atomically evaluating overlap limits and reserving a run slot in SQLite.
#[derive(Debug, Clone)]
pub enum RunSlotReservation {
    Reserved(ScheduledRun),
    Skipped(ScheduledRun),
}

/// Request-scoped lifecycle state of a single scheduled run turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RequestTurnState {
    Queued,
    Running,
    Waiting,
    Settled {
        status: ScheduledRunStatus,
        error: Option<String>,
    },
}

/// Compare two optional `ProviderSelection` values treating `None` and `Some(Cli)` as equivalent.
pub fn providers_equivalent(a: Option<&ProviderSelection>, b: Option<&ProviderSelection>) -> bool {
    match (a, b) {
        (None | Some(ProviderSelection::Cli), None | Some(ProviderSelection::Cli)) => true,
        (
            Some(ProviderSelection::Provider { provider_id: pa }),
            Some(ProviderSelection::Provider { provider_id: pb }),
        ) => pa == pb,
        _ => false,
    }
}

fn truncate_prompt_preview(prompt: &str) -> (String, bool) {
    if prompt.len() <= LIST_PROMPT_PREVIEW_BYTES {
        return (prompt.to_owned(), false);
    }
    let mut end = LIST_PROMPT_PREVIEW_BYTES.min(prompt.len());
    while end > 0 && !prompt.is_char_boundary(end) {
        end -= 1;
    }
    let trimmed = prompt[..end].trim_end();
    (format!("{trimmed}…"), true)
}

fn effort_to_str(effort: Effort) -> &'static str {
    match effort {
        Effort::Low => "low",
        Effort::Medium => "medium",
        Effort::High => "high",
        Effort::Xhigh => "xhigh",
        Effort::Max => "max",
    }
}

fn str_to_effort(raw: &str) -> Option<Effort> {
    match raw {
        "low" => Some(Effort::Low),
        "medium" => Some(Effort::Medium),
        "high" => Some(Effort::High),
        "xhigh" => Some(Effort::Xhigh),
        "max" => Some(Effort::Max),
        _ => None,
    }
}

fn session_mode_to_str(mode: ScheduleSessionMode) -> &'static str {
    match mode {
        ScheduleSessionMode::NewSession => "new_session",
        ScheduleSessionMode::DedicatedSession => "dedicated_session",
        ScheduleSessionMode::TargetSession => "target_session",
    }
}

fn str_to_session_mode(raw: &str) -> ScheduleSessionMode {
    match raw {
        "dedicated_session" => ScheduleSessionMode::DedicatedSession,
        "target_session" => ScheduleSessionMode::TargetSession,
        _ => ScheduleSessionMode::NewSession,
    }
}

fn overlap_to_str(policy: ScheduleOverlapPolicy) -> &'static str {
    match policy {
        ScheduleOverlapPolicy::Skip => "skip",
        ScheduleOverlapPolicy::Queue => "queue",
        ScheduleOverlapPolicy::Allow => "allow",
    }
}

fn str_to_overlap(raw: &str) -> ScheduleOverlapPolicy {
    match raw {
        "queue" => ScheduleOverlapPolicy::Queue,
        "allow" => ScheduleOverlapPolicy::Allow,
        _ => ScheduleOverlapPolicy::Skip,
    }
}

fn notify_to_str(policy: ScheduleNotifyPolicy) -> &'static str {
    match policy {
        ScheduleNotifyPolicy::ErrorsAndWaiting => "errors_and_waiting",
        ScheduleNotifyPolicy::Always => "always",
        ScheduleNotifyPolicy::Silent => "silent",
    }
}

fn str_to_notify(raw: &str) -> ScheduleNotifyPolicy {
    match raw {
        "always" => ScheduleNotifyPolicy::Always,
        "silent" => ScheduleNotifyPolicy::Silent,
        _ => ScheduleNotifyPolicy::ErrorsAndWaiting,
    }
}

fn task_status_to_str(status: ScheduledTaskStatus) -> &'static str {
    match status {
        ScheduledTaskStatus::Enabled => "enabled",
        ScheduledTaskStatus::Paused => "paused",
        ScheduledTaskStatus::Completed => "completed",
        ScheduledTaskStatus::AutoPaused => "auto_paused",
    }
}

fn str_to_task_status(raw: &str) -> ScheduledTaskStatus {
    match raw {
        "paused" => ScheduledTaskStatus::Paused,
        "completed" => ScheduledTaskStatus::Completed,
        "auto_paused" => ScheduledTaskStatus::AutoPaused,
        _ => ScheduledTaskStatus::Enabled,
    }
}

pub fn run_status_to_str(status: ScheduledRunStatus) -> &'static str {
    match status {
        ScheduledRunStatus::Running => "running",
        ScheduledRunStatus::Waiting => "waiting",
        ScheduledRunStatus::Completed => "completed",
        ScheduledRunStatus::Failed => "failed",
        ScheduledRunStatus::Stopped => "stopped",
        ScheduledRunStatus::TimedOut => "timed_out",
        ScheduledRunStatus::Skipped => "skipped",
        ScheduledRunStatus::Unknown => "unknown",
    }
}

fn str_to_run_status(raw: &str) -> ScheduledRunStatus {
    match raw {
        "running" => ScheduledRunStatus::Running,
        "waiting" => ScheduledRunStatus::Waiting,
        "completed" => ScheduledRunStatus::Completed,
        "failed" => ScheduledRunStatus::Failed,
        "stopped" => ScheduledRunStatus::Stopped,
        "timed_out" => ScheduledRunStatus::TimedOut,
        "skipped" => ScheduledRunStatus::Skipped,
        _ => ScheduledRunStatus::Unknown,
    }
}

fn trigger_to_str(trigger: ScheduledRunTrigger) -> &'static str {
    match trigger {
        ScheduledRunTrigger::Scheduled => "scheduled",
        ScheduledRunTrigger::Manual => "manual",
        ScheduledRunTrigger::MisfireCatchup => "misfire_catchup",
    }
}

fn str_to_trigger(raw: &str) -> ScheduledRunTrigger {
    match raw {
        "manual" => ScheduledRunTrigger::Manual,
        "misfire_catchup" => ScheduledRunTrigger::MisfireCatchup,
        _ => ScheduledRunTrigger::Scheduled,
    }
}

fn derive_name(name: &str, prompt: &str) -> Result<String> {
    let trimmed = name.trim();
    let candidate = if !trimmed.is_empty() {
        trimmed.to_owned()
    } else {
        prompt
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("定时任务")
            .chars()
            .take(36)
            .collect()
    };
    if candidate.chars().count() > MAX_NAME_CHARS || candidate.chars().any(char::is_control) {
        bail!("定时任务名称不能超过 {MAX_NAME_CHARS} 个字符或包含控制字符");
    }
    Ok(candidate)
}

fn validate_prompt(prompt: &str) -> Result<String> {
    let trimmed = prompt.trim();
    if trimmed.is_empty() {
        bail!("定时任务指令不能为空");
    }
    if trimmed.len() > MAX_PROMPT_BYTES {
        bail!("定时任务指令不能超过 64 KiB");
    }
    Ok(trimmed.to_owned())
}

fn validate_provider(
    selection: Option<ProviderSelection>,
    name: Option<String>,
) -> Result<(Option<ProviderSelection>, Option<String>)> {
    if let Some(ProviderSelection::Provider { provider_id }) = &selection
        && (provider_id.trim().is_empty()
            || provider_id.len() > 255
            || provider_id.chars().any(char::is_control))
    {
        bail!("定时任务绑定的 Provider ID 无效");
    }
    let clean_name = match (&selection, name) {
        (Some(ProviderSelection::Provider { .. }), Some(n)) => {
            let trimmed = n.trim();
            if trimmed.chars().any(char::is_control) {
                bail!("Provider 名称包含无效字符");
            }
            (!trimmed.is_empty()).then(|| trimmed.chars().take(128).collect())
        }
        _ => None,
    };
    Ok((selection, clean_name))
}

impl Store {
    fn map_scheduled_task_row(
        &self,
        row: &rusqlite::Row<'_>,
        truncate_prompt: bool,
    ) -> Result<ScheduledTask> {
        let id: String = row.get(0)?;
        let project_id: Option<String> = row.get(1)?;
        let name: String = row.get(2)?;
        let raw_prompt: String = row.get(3)?;
        let (prompt, prompt_truncated) = if truncate_prompt {
            truncate_prompt_preview(&raw_prompt)
        } else {
            (raw_prompt, false)
        };
        let spec_json: String = row.get(4)?;
        let timezone: String = row.get(5)?;
        let agent: String = row.get(6)?;
        let model: Option<String> = row.get(7)?;
        let effort: Option<String> = row.get(8)?;
        let permission_mode: Option<String> = row.get(9)?;
        let provider_selection_json: Option<String> = row.get(10)?;
        let provider_name: Option<String> = row.get(11)?;
        let session_mode: String = row.get(12)?;
        let target_session_id: Option<String> = row.get(13)?;
        let overlap_policy: String = row.get(14)?;
        let misfire_policy_json: String = row.get(15)?;
        let timeout_secs: i64 = row.get(16)?;
        let max_runs: Option<u32> = row.get(17)?;
        let expires_at: Option<f64> = row.get(18)?;
        let max_consecutive_failures: u32 = row.get(19)?;
        let notify_policy: String = row.get(20)?;
        let status: String = row.get(21)?;
        let pause_reason: Option<String> = row.get(22)?;
        let next_run_at: Option<f64> = row.get(23)?;
        let last_run_at: Option<f64> = row.get(24)?;
        let last_run_status: Option<String> = row.get(25)?;
        let last_run_summary: Option<String> = row.get(26)?;
        let last_run_duration_ms: Option<f64> = row.get(27)?;
        let run_count: u32 = row.get(28)?;
        let consecutive_failures: u32 = row.get(29)?;
        let created_by_session_id: Option<String> = row.get(30)?;
        let created_at: f64 = row.get(31)?;
        let updated_at: f64 = row.get(32)?;
        let project_name: Option<String> = row.get(33)?;
        let active_runs: u32 = row.get(34)?;

        let spec: ScheduleSpec = serde_json::from_str(&spec_json)?;
        let schedule_summary = cron::validate_and_summarize(&spec, &timezone)
            .map(|(_, s)| s)
            .unwrap_or_else(|_| "定时任务".to_owned());
        let provider_selection = provider_selection_json
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?;
        let misfire_policy: ScheduleMisfirePolicy = serde_json::from_str(&misfire_policy_json)?;

        Ok(ScheduledTask {
            id,
            project_id,
            project_name,
            name,
            prompt,
            prompt_truncated: prompt_truncated.then_some(true),
            spec,
            timezone,
            schedule_summary,
            agent,
            model,
            effort: effort.as_deref().and_then(str_to_effort),
            permission_mode,
            provider_selection,
            provider_name,
            session_mode: str_to_session_mode(&session_mode),
            target_session_id,
            overlap_policy: str_to_overlap(&overlap_policy),
            misfire_policy,
            timeout_secs: u64::try_from(timeout_secs.max(0)).unwrap_or(DEFAULT_TIMEOUT_SECS),
            max_runs,
            expires_at,
            max_consecutive_failures,
            notify_policy: str_to_notify(&notify_policy),
            status: str_to_task_status(&status),
            pause_reason,
            next_run_at,
            last_run_at,
            last_run_status: last_run_status.as_deref().map(str_to_run_status),
            last_run_summary,
            last_run_duration_ms,
            active_runs,
            run_count,
            consecutive_failures,
            created_by_session_id,
            created_at,
            updated_at,
        })
    }

    pub fn list_scheduled_tasks(
        &self,
        project_id: Option<&str>,
        session_id: Option<&str>,
        include_disabled: bool,
        include_assistant_schedules: bool,
    ) -> Result<Vec<ScheduledTask>> {
        let mut stmt = self.db.prepare_cached(
            "SELECT
                t.id, t.project_id, t.name, t.prompt, t.spec_json, t.timezone,
                t.agent, t.model, t.effort, t.permission_mode, t.provider_selection_json,
                t.provider_name, t.session_mode, t.target_session_id, t.overlap_policy,
                t.misfire_policy_json, t.timeout_secs, t.max_runs, t.expires_at,
                t.max_consecutive_failures, t.notify_policy, t.status, t.pause_reason,
                t.next_run_at, t.last_run_at, t.last_run_status, t.last_run_summary,
                t.last_run_duration_ms, t.run_count, t.consecutive_failures,
                t.created_by_session_id, t.created_at, t.updated_at,
                p.name,
                (SELECT COUNT(*) FROM scheduled_runs r WHERE r.task_id=t.id AND r.status IN ('running','waiting'))
             FROM scheduled_tasks t
             LEFT JOIN projects p ON p.id = t.project_id
             WHERE (?1 IS NULL OR t.project_id = ?1)
               AND (?2 IS NULL OR t.target_session_id = ?2 OR t.created_by_session_id = ?2)
               AND (?3 = 1 OR t.status = 'enabled')
               AND (?4 = 1 OR t.owner_assistant_id IS NULL)
             ORDER BY
                CASE t.status WHEN 'enabled' THEN 0 WHEN 'auto_paused' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END,
                COALESCE(t.next_run_at, 9e18) ASC,
                t.updated_at DESC",
        )?;
        let rows = stmt.query_map(
            params![
                project_id,
                session_id,
                i32::from(include_disabled),
                i32::from(include_assistant_schedules)
            ],
            |row| Ok(self.map_scheduled_task_row(row, true)),
        )?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item??);
        }
        Ok(out)
    }

    pub fn get_scheduled_task(&self, task_id: &str) -> Result<ScheduledTask> {
        let mut stmt = self.db.prepare_cached(
            "SELECT
                t.id, t.project_id, t.name, t.prompt, t.spec_json, t.timezone,
                t.agent, t.model, t.effort, t.permission_mode, t.provider_selection_json,
                t.provider_name, t.session_mode, t.target_session_id, t.overlap_policy,
                t.misfire_policy_json, t.timeout_secs, t.max_runs, t.expires_at,
                t.max_consecutive_failures, t.notify_policy, t.status, t.pause_reason,
                t.next_run_at, t.last_run_at, t.last_run_status, t.last_run_summary,
                t.last_run_duration_ms, t.run_count, t.consecutive_failures,
                t.created_by_session_id, t.created_at, t.updated_at,
                p.name,
                (SELECT COUNT(*) FROM scheduled_runs r WHERE r.task_id=t.id AND r.status IN ('running','waiting'))
             FROM scheduled_tasks t
             LEFT JOIN projects p ON p.id = t.project_id
             WHERE t.id = ?1",
        )?;
        stmt.query_row([task_id], |row| Ok(self.map_scheduled_task_row(row, false)))
            .optional()?
            .context("定时任务不存在")?
    }

    pub fn list_scheduled_runs(
        &self,
        task_id: &str,
        limit: usize,
        before_id: Option<&str>,
    ) -> Result<(Vec<ScheduledRun>, bool)> {
        self.get_scheduled_task(task_id)?;
        let limit = limit.clamp(1, 200);
        let before_rowid: Option<i64> = before_id
            .map(|id| {
                self.db
                    .query_row(
                        "SELECT rowid FROM scheduled_runs WHERE task_id=?1 AND id=?2",
                        params![task_id, id],
                        |row| row.get(0),
                    )
                    .context("运行历史游标无效")
            })
            .transpose()?;
        let mut stmt = self.db.prepare_cached(
            "SELECT id, task_id, trigger_kind, scheduled_for, started_at, finished_at,
                    status, session_id, request_id, summary, error_message
             FROM scheduled_runs
             WHERE task_id = ?1 AND (?2 IS NULL OR rowid < ?2)
             ORDER BY rowid DESC
             LIMIT ?3",
        )?;
        let mut runs = stmt
            .query_map(
                params![
                    task_id,
                    before_rowid,
                    i64::try_from(limit + 1).unwrap_or(201)
                ],
                |row| {
                    let trigger_raw: String = row.get(2)?;
                    let status_raw: String = row.get(6)?;
                    Ok(ScheduledRun {
                        id: row.get(0)?,
                        task_id: row.get(1)?,
                        trigger: str_to_trigger(&trigger_raw),
                        scheduled_for: row.get(3)?,
                        started_at: row.get(4)?,
                        finished_at: row.get(5)?,
                        status: str_to_run_status(&status_raw),
                        session_id: row.get(7)?,
                        request_id: row.get(8)?,
                        summary: row.get(9)?,
                        error_message: row.get(10)?,
                    })
                },
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let has_more = runs.len() > limit;
        runs.truncate(limit);
        Ok((runs, has_more))
    }

    fn validate_bound_project(&self, project_id: &str) -> Result<()> {
        let kind = self.project_kind(project_id)?;
        if kind != WorkspaceKind::Project {
            bail!("只能关联用户项目，或留空以不绑定项目");
        }
        let hidden: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM hidden_projects WHERE project_id=?1)",
            [project_id],
            |row| row.get(0),
        )?;
        if hidden {
            bail!("所选项目已移除，请重新选择项目或留空");
        }
        Ok(())
    }

    fn validate_task_targets(
        &self,
        project_id: Option<&str>,
        session_mode: ScheduleSessionMode,
        overlap_policy: ScheduleOverlapPolicy,
        target_session_id: Option<&str>,
        agent: &str,
        provider_selection: Option<&ProviderSelection>,
    ) -> Result<(Option<String>, Option<String>)> {
        if session_mode == ScheduleSessionMode::NewSession
            && overlap_policy == ScheduleOverlapPolicy::Queue
        {
            bail!("「每次新建独立对话」模式不支持排队重叠策略，请改用「跳过本次」或「允许并发」");
        }
        let explicit_project = match project_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(pid) => {
                self.validate_bound_project(pid)?;
                Some(pid.to_owned())
            }
            None => None,
        };
        let mut resolved_project = explicit_project.clone();
        let resolved_target = match session_mode {
            ScheduleSessionMode::TargetSession => {
                let sid = target_session_id
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .context("选择「发送到指定对话」时必须指定目标对话")?;
                let session = self.session(sid)?;
                if session.archived {
                    bail!("目标对话已归档，无法绑定定时任务");
                }
                if self.side_parent(sid)?.is_some() {
                    bail!("侧边聊天不支持绑定定时任务，请选择主对话");
                }
                if session.agent != agent {
                    bail!(
                        "目标对话使用的 Agent（{}）与任务配置（{}）不一致",
                        session.agent,
                        agent
                    );
                }
                if !providers_equivalent(session.provider_selection.as_ref(), provider_selection) {
                    bail!("目标对话已锁定的 Provider 与任务配置不一致");
                }
                let sess_proj_kind = self.project_kind(&session.project_id)?;
                if sess_proj_kind == WorkspaceKind::Project {
                    self.validate_bound_project(&session.project_id)?;
                    if let Some(pid) = explicit_project.as_deref()
                        && pid != session.project_id
                    {
                        bail!("所选项目与目标对话所属项目不一致");
                    }
                    resolved_project = Some(session.project_id);
                } else {
                    if explicit_project.is_some() {
                        bail!("目标对话未绑定项目，不能与所选项目同时绑定");
                    }
                    resolved_project = None;
                }
                Some(sid.to_owned())
            }
            ScheduleSessionMode::DedicatedSession => {
                if let Some(sid) = target_session_id.map(str::trim).filter(|s| !s.is_empty()) {
                    let session = self.session(sid)?;
                    if session.archived {
                        bail!("专属对话已归档，请取消归档或清空专属对话后再修改");
                    }
                    if session.agent != agent {
                        bail!(
                            "专属对话使用的 Agent（{}）与任务配置（{}）不一致",
                            session.agent,
                            agent
                        );
                    }
                    if !providers_equivalent(
                        session.provider_selection.as_ref(),
                        provider_selection,
                    ) {
                        bail!("专属对话已锁定的 Provider 与任务配置不一致");
                    }
                    let sess_proj_kind = self.project_kind(&session.project_id)?;
                    match (&resolved_project, sess_proj_kind) {
                        (Some(pid), WorkspaceKind::Project) if pid == &session.project_id => {}
                        (None, WorkspaceKind::Schedule) => {}
                        _ => bail!("专属对话所属工作区与任务项目配置不一致"),
                    }
                    Some(sid.to_owned())
                } else {
                    None
                }
            }
            ScheduleSessionMode::NewSession => None,
        };
        Ok((resolved_project, resolved_target))
    }

    pub fn create_scheduled_task(
        &self,
        state_dir: &Path,
        input: ScheduledTaskInput,
        created_by_session_id: Option<String>,
    ) -> Result<ScheduledTask> {
        let count: i64 = self
            .db
            .query_row("SELECT COUNT(*) FROM scheduled_tasks", [], |r| r.get(0))?;
        if usize::try_from(count).unwrap_or(usize::MAX) >= MAX_SCHEDULED_TASKS {
            bail!("当前主机定时任务数量已达上限（{MAX_SCHEDULED_TASKS}），请先清理不再使用的任务");
        }

        let prompt = validate_prompt(&input.prompt)?;
        let name = derive_name(&input.name, &prompt)?;
        let timezone = input.timezone.trim().to_owned();
        let (spec, _) = cron::validate_and_summarize(&input.spec, &timezone)?;
        let (provider_selection, provider_name) =
            validate_provider(input.provider_selection, input.provider_name)?;
        let (project_id, target_session_id) = self.validate_task_targets(
            input.project_id.as_deref(),
            input.session_mode,
            input.overlap_policy,
            input.target_session_id.as_deref(),
            &input.agent,
            provider_selection.as_ref(),
        )?;

        let now_ts = now();
        let enabled = input.enabled.unwrap_or(true);
        let next_run_at = if enabled {
            let next = cron::next_fire_after(&spec, &timezone, now_ts)?;
            if next.is_none() {
                bail!("触发时间已过期，请选择未来的时间点");
            }
            next
        } else {
            None
        };
        let status = if enabled {
            ScheduledTaskStatus::Enabled
        } else {
            ScheduledTaskStatus::Paused
        };

        let id = Uuid::new_v4().to_string();
        let managed_project_id =
            if project_id.is_none() && input.session_mode != ScheduleSessionMode::TargetSession {
                let dir = workspaces::schedule_dir(state_dir, &id)?;
                let pid = format!("ws-schedule:{id}");
                self.ensure_managed_project(&pid, &name, &dir, WorkspaceKind::Schedule)?;
                Some(pid)
            } else {
                None
            };

        let timeout_secs = input
            .timeout_secs
            .unwrap_or(DEFAULT_TIMEOUT_SECS)
            .clamp(MIN_TIMEOUT_SECS, MAX_TIMEOUT_SECS);
        let max_consecutive_failures = input
            .max_consecutive_failures
            .unwrap_or(DEFAULT_MAX_CONSECUTIVE_FAILURES)
            .clamp(1, 50);

        self.db.execute(
            "INSERT INTO scheduled_tasks(
                id, project_id, managed_project_id, name, prompt, spec_json, timezone,
                agent, model, effort, permission_mode, provider_selection_json, provider_name,
                session_mode, target_session_id, overlap_policy, misfire_policy_json,
                timeout_secs, max_runs, expires_at, max_consecutive_failures, notify_policy,
                status, pause_reason, next_run_at, created_by_session_id, created_at, updated_at
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7,
                ?8, ?9, ?10, ?11, ?12, ?13,
                ?14, ?15, ?16, ?17,
                ?18, ?19, ?20, ?21, ?22,
                ?23, NULL, ?24, ?25, ?26, ?26
             )",
            params![
                id,
                project_id,
                managed_project_id,
                name,
                prompt,
                serde_json::to_string(&spec)?,
                timezone,
                input.agent,
                input.model,
                input.effort.map(effort_to_str),
                input.permission_mode,
                provider_selection
                    .as_ref()
                    .map(serde_json::to_string)
                    .transpose()?,
                provider_name,
                session_mode_to_str(input.session_mode),
                target_session_id,
                overlap_to_str(input.overlap_policy),
                serde_json::to_string(&input.misfire_policy)?,
                i64::try_from(timeout_secs).unwrap_or(DEFAULT_TIMEOUT_SECS as i64),
                input.max_runs,
                input.expires_at,
                max_consecutive_failures,
                notify_to_str(input.notify_policy),
                task_status_to_str(status),
                next_run_at,
                created_by_session_id,
                now_ts,
            ],
        )?;
        self.bump_schedules_hub();
        self.get_scheduled_task(&id)
    }

    pub fn update_scheduled_task(
        &self,
        state_dir: &Path,
        task_id: &str,
        input: ScheduledTaskInput,
    ) -> Result<ScheduledTask> {
        let existing = self.get_scheduled_task(task_id)?;
        let prompt = validate_prompt(&input.prompt)?;
        let name = derive_name(&input.name, &prompt)?;
        let timezone = input.timezone.trim().to_owned();
        let (spec, _) = cron::validate_and_summarize(&input.spec, &timezone)?;
        let (provider_selection, provider_name) =
            validate_provider(input.provider_selection, input.provider_name)?;
        let normalized_input_project = input
            .project_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let dedicated_env_unchanged = existing.project_id.as_deref() == normalized_input_project
            && existing.agent == input.agent
            && providers_equivalent(
                existing.provider_selection.as_ref(),
                provider_selection.as_ref(),
            );
        let keep_dedicated = if input.session_mode == ScheduleSessionMode::DedicatedSession
            && existing.session_mode == ScheduleSessionMode::DedicatedSession
            && input.target_session_id.is_none()
            && dedicated_env_unchanged
        {
            existing.target_session_id.as_deref()
        } else {
            input.target_session_id.as_deref()
        };
        let (project_id, target_session_id) = self.validate_task_targets(
            input.project_id.as_deref(),
            input.session_mode,
            input.overlap_policy,
            keep_dedicated,
            &input.agent,
            provider_selection.as_ref(),
        )?;

        let now_ts = now();
        let was_enabled = existing.status == ScheduledTaskStatus::Enabled;
        let want_enabled = input.enabled.unwrap_or(was_enabled);
        let schedule_changed = existing.spec != spec || existing.timezone != timezone;
        let (status, pause_reason, next_run_at): (
            ScheduledTaskStatus,
            Option<String>,
            Option<f64>,
        ) = if want_enabled {
            if was_enabled && !schedule_changed && existing.next_run_at.is_some() {
                (ScheduledTaskStatus::Enabled, None, existing.next_run_at)
            } else {
                let next = cron::next_fire_after(&spec, &timezone, now_ts)?;
                if next.is_none() {
                    bail!("触发时间已过期，请选择未来的时间点");
                }
                (ScheduledTaskStatus::Enabled, None, next)
            }
        } else {
            (ScheduledTaskStatus::Paused, None, None)
        };

        let existing_managed: Option<String> = self
            .db
            .query_row(
                "SELECT managed_project_id FROM scheduled_tasks WHERE id=?1",
                [task_id],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        let managed_project_id =
            if project_id.is_none() && input.session_mode != ScheduleSessionMode::TargetSession {
                if let Some(mpid) = existing_managed {
                    Some(mpid)
                } else {
                    let dir = workspaces::schedule_dir(state_dir, task_id)?;
                    let pid = format!("ws-schedule:{task_id}");
                    self.ensure_managed_project(&pid, &name, &dir, WorkspaceKind::Schedule)?;
                    Some(pid)
                }
            } else {
                existing_managed
            };

        let timeout_secs = input
            .timeout_secs
            .unwrap_or(existing.timeout_secs)
            .clamp(MIN_TIMEOUT_SECS, MAX_TIMEOUT_SECS);
        let max_consecutive_failures = input
            .max_consecutive_failures
            .unwrap_or(existing.max_consecutive_failures)
            .clamp(1, 50);

        self.db.execute(
            "UPDATE scheduled_tasks SET
                project_id=?2, managed_project_id=?3, name=?4, prompt=?5, spec_json=?6,
                timezone=?7, agent=?8, model=?9, effort=?10, permission_mode=?11,
                provider_selection_json=?12, provider_name=?13, session_mode=?14,
                target_session_id=?15, overlap_policy=?16, misfire_policy_json=?17,
                timeout_secs=?18, max_runs=?19, expires_at=?20, max_consecutive_failures=?21,
                notify_policy=?22, status=?23, pause_reason=?24, next_run_at=?25,
                consecutive_failures=0, updated_at=?26
             WHERE id=?1",
            params![
                task_id,
                project_id,
                managed_project_id,
                name,
                prompt,
                serde_json::to_string(&spec)?,
                timezone,
                input.agent,
                input.model,
                input.effort.map(effort_to_str),
                input.permission_mode,
                provider_selection
                    .as_ref()
                    .map(serde_json::to_string)
                    .transpose()?,
                provider_name,
                session_mode_to_str(input.session_mode),
                target_session_id,
                overlap_to_str(input.overlap_policy),
                serde_json::to_string(&input.misfire_policy)?,
                i64::try_from(timeout_secs).unwrap_or(DEFAULT_TIMEOUT_SECS as i64),
                input.max_runs,
                input.expires_at,
                max_consecutive_failures,
                notify_to_str(input.notify_policy),
                task_status_to_str(status),
                pause_reason,
                next_run_at,
                now_ts,
            ],
        )?;
        self.bump_schedules_hub();
        self.get_scheduled_task(task_id)
    }

    pub fn set_scheduled_task_enabled(
        &self,
        task_id: &str,
        enabled: bool,
    ) -> Result<ScheduledTask> {
        let task = self.get_scheduled_task(task_id)?;
        let now_ts = now();
        if enabled {
            // Re-validate bound project/session before re-enabling.
            self.validate_task_targets(
                task.project_id.as_deref(),
                task.session_mode,
                task.overlap_policy,
                task.target_session_id.as_deref(),
                &task.agent,
                task.provider_selection.as_ref(),
            )?;
            let next = cron::next_fire_after(&task.spec, &task.timezone, now_ts)?;
            if next.is_none() {
                bail!("一次性任务的触发时间已过期，请先编辑修改触发时间后再启用");
            }
            self.db.execute(
                "UPDATE scheduled_tasks
                 SET status='enabled', pause_reason=NULL, consecutive_failures=0, next_run_at=?2, updated_at=?3
                 WHERE id=?1",
                params![task_id, next, now_ts],
            )?;
        } else {
            self.db.execute(
                "UPDATE scheduled_tasks
                 SET status='paused', pause_reason=NULL, next_run_at=NULL, updated_at=?2
                 WHERE id=?1",
                params![task_id, now_ts],
            )?;
        }
        self.bump_schedules_hub();
        self.get_scheduled_task(task_id)
    }

    pub fn delete_scheduled_task(&self, task_id: &str) -> Result<ScheduledTask> {
        let task = self.get_scheduled_task(task_id)?;
        self.db
            .execute("DELETE FROM scheduled_tasks WHERE id=?1", [task_id])?;
        self.bump_schedules_hub();
        Ok(task)
    }

    pub fn has_enabled_scheduled_tasks(&self) -> Result<bool> {
        Ok(self
            .db
            .prepare_cached("SELECT EXISTS(SELECT 1 FROM scheduled_tasks WHERE status='enabled')")?
            .query_row([], |r| r.get(0))?)
    }

    pub fn next_scheduled_wake_at(&self) -> Result<Option<f64>> {
        Ok(self
            .db
            .prepare_cached(
                "SELECT MIN(next_run_at) FROM scheduled_tasks WHERE status='enabled' AND next_run_at IS NOT NULL",
            )?
            .query_row([], |r| r.get::<_, Option<f64>>(0))?)
    }

    pub fn scheduled_task_effective_project_id(&self, task_id: &str) -> Result<String> {
        let (project_id, managed_project_id, target_session_id): (
            Option<String>,
            Option<String>,
            Option<String>,
        ) = self
            .db
            .query_row(
                "SELECT project_id, managed_project_id, target_session_id FROM scheduled_tasks WHERE id=?1",
                [task_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
            .context("定时任务不存在")?;
        if let Some(pid) = project_id {
            self.validate_bound_project(&pid)?;
            return Ok(pid);
        }
        if let Some(mpid) = managed_project_id {
            return Ok(mpid);
        }
        if let Some(sid) = target_session_id {
            let sess = self.session(&sid)?;
            if self.project_kind(&sess.project_id)? == WorkspaceKind::Project {
                self.validate_bound_project(&sess.project_id)?;
            }
            return Ok(sess.project_id);
        }
        bail!("定时任务缺少有效的工作区配置")
    }

    /// Atomically claim all enabled tasks whose `next_run_at <= now_ts`, advancing `next_run_at`
    /// inside a single transaction so duplicate triggers can never occur.
    pub fn claim_due_scheduled_tasks(&self, now_ts: f64) -> Result<Vec<ClaimedTrigger>> {
        let ids: Vec<String> = self
            .db
            .prepare_cached(
                "SELECT id FROM scheduled_tasks
                 WHERE status='enabled' AND next_run_at IS NOT NULL AND next_run_at <= ?1
                 ORDER BY next_run_at ASC",
            )?
            .query_map([now_ts], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if ids.is_empty() {
            return Ok(Vec::new());
        }

        let mut claimed = Vec::new();
        for task_id in ids {
            let task = match self.get_scheduled_task(&task_id) {
                Ok(t) => t,
                Err(_) => continue,
            };
            if task.status != ScheduledTaskStatus::Enabled {
                continue;
            }
            let Some(due_at) = task.next_run_at else {
                continue;
            };
            if due_at > now_ts {
                continue;
            }
            // Check expiration or max_runs limit before firing.
            if task.expires_at.is_some_and(|exp| now_ts > exp)
                || task.max_runs.is_some_and(|max| task.run_count >= max)
            {
                self.db.execute(
                    "UPDATE scheduled_tasks SET status='completed', next_run_at=NULL, updated_at=?2 WHERE id=?1",
                    params![task.id, now_ts],
                )?;
                self.bump_schedules_hub();
                continue;
            }

            let lateness_secs = (now_ts - due_at).max(0.0);
            let is_misfire = lateness_secs > 120.0;
            let (should_fire, trigger_kind) = if !is_misfire {
                (true, ScheduledRunTrigger::Scheduled)
            } else {
                match task.misfire_policy {
                    ScheduleMisfirePolicy::Skip => (false, ScheduledRunTrigger::Scheduled),
                    ScheduleMisfirePolicy::RunOnce { grace_secs } => {
                        let grace = grace_secs.unwrap_or(DEFAULT_MISFIRE_GRACE_SECS) as f64;
                        if lateness_secs <= grace {
                            (true, ScheduledRunTrigger::MisfireCatchup)
                        } else {
                            (false, ScheduledRunTrigger::Scheduled)
                        }
                    }
                }
            };

            // Advance `next_run_at` strictly past `now_ts` (never replay a storm of missed ticks).
            let (new_status, next_after) = match &task.spec {
                ScheduleSpec::Once { .. } => (ScheduledTaskStatus::Completed, None),
                _ => {
                    let next = cron::next_fire_after(&task.spec, &task.timezone, now_ts)?;
                    let expired = task
                        .expires_at
                        .is_some_and(|exp| next.is_some_and(|n| n > exp));
                    if expired || next.is_none() {
                        (ScheduledTaskStatus::Completed, None)
                    } else {
                        (ScheduledTaskStatus::Enabled, next)
                    }
                }
            };

            let updated = self.db.execute(
                "UPDATE scheduled_tasks
                 SET status=?2, next_run_at=?3, updated_at=?4
                 WHERE id=?1 AND status='enabled' AND next_run_at=?5",
                params![
                    task.id,
                    task_status_to_str(new_status),
                    next_after,
                    now_ts,
                    due_at
                ],
            )?;
            if updated != 1 {
                continue;
            }
            self.bump_schedules_hub();

            if should_fire {
                let effective_project_id = match self.scheduled_task_effective_project_id(&task.id)
                {
                    Ok(pid) => pid,
                    Err(err) => {
                        self.db.execute(
                            "UPDATE scheduled_tasks
                             SET status='auto_paused', pause_reason=?2, next_run_at=NULL, updated_at=?3
                             WHERE id=?1",
                            params![task.id, err.to_string(), now_ts],
                        )?;
                        self.bump_schedules_hub();
                        continue;
                    }
                };
                claimed.push(ClaimedTrigger {
                    task,
                    effective_project_id,
                    trigger: trigger_kind,
                    scheduled_for: due_at,
                });
            }
        }
        Ok(claimed)
    }

    pub fn prepare_manual_run(&self, task_id: &str, now_ts: f64) -> Result<ClaimedTrigger> {
        let task = self.get_scheduled_task(task_id)?;
        // Re-validate bound project and target session before allowing a manual run
        // so deleted/hidden projects or archived target sessions cannot execute stale state.
        if let Some(pid) = task.project_id.as_deref() {
            self.validate_bound_project(pid)?;
        }
        let effective_project_id = self.scheduled_task_effective_project_id(task_id)?;
        Ok(ClaimedTrigger {
            task,
            effective_project_id,
            trigger: ScheduledRunTrigger::Manual,
            scheduled_for: now_ts,
        })
    }

    /// Atomically evaluate overlap policy and reserve a running slot inside a single
    /// `BEGIN IMMEDIATE` transaction so simultaneous triggers can never exceed concurrency limits.
    pub fn reserve_scheduled_run_slot(
        &self,
        task: &ScheduledTask,
        trigger: ScheduledRunTrigger,
        scheduled_for: f64,
        run_id: &str,
        request_id: &str,
    ) -> Result<RunSlotReservation> {
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let active_runs: u32 = {
            let count: i64 = tx.query_row(
                "SELECT COUNT(*) FROM scheduled_runs WHERE task_id=?1 AND status IN ('running','waiting')",
                [&task.id],
                |r| r.get(0),
            )?;
            u32::try_from(count.max(0)).unwrap_or(0)
        };
        let skip_reason: Option<&str> = if active_runs > 0 {
            match task.overlap_policy {
                ScheduleOverlapPolicy::Skip => Some("上一次运行尚未完成，已按重叠策略跳过本次触发"),
                ScheduleOverlapPolicy::Queue
                    if task.session_mode == ScheduleSessionMode::NewSession =>
                {
                    Some("每次新建对话模式不支持排队，已跳过本次重叠触发")
                }
                ScheduleOverlapPolicy::Allow if active_runs >= MAX_CONCURRENT_RUNS_PER_TASK => {
                    Some("已达到单任务最大并发运行数（2），已跳过本次触发")
                }
                _ => None,
            }
        } else {
            None
        };

        let ts = now();
        if let Some(reason) = skip_reason {
            let skipped = ScheduledRun {
                id: run_id.to_owned(),
                task_id: task.id.clone(),
                trigger,
                scheduled_for,
                started_at: ts,
                finished_at: Some(ts),
                status: ScheduledRunStatus::Skipped,
                session_id: None,
                request_id: None,
                summary: Some(reason.to_owned()),
                error_message: Some(reason.to_owned()),
            };
            tx.execute(
                "INSERT INTO scheduled_runs(
                    id, task_id, trigger_kind, scheduled_for, started_at, finished_at,
                    status, session_id, request_id, summary, error_message
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'skipped', NULL, NULL, ?7, ?7)",
                params![
                    skipped.id,
                    skipped.task_id,
                    trigger_to_str(skipped.trigger),
                    skipped.scheduled_for,
                    skipped.started_at,
                    skipped.finished_at,
                    reason,
                ],
            )?;
            tx.execute(
                "UPDATE scheduled_tasks
                 SET last_run_at=?2, last_run_status='skipped', last_run_summary=?3,
                     last_run_duration_ms=0, updated_at=?2
                 WHERE id=?1",
                params![task.id, ts, reason],
            )?;
            tx.commit()?;
            self.bump_schedules_hub();
            return Ok(RunSlotReservation::Skipped(skipped));
        }

        let reserved = ScheduledRun {
            id: run_id.to_owned(),
            task_id: task.id.clone(),
            trigger,
            scheduled_for,
            started_at: ts,
            finished_at: None,
            status: ScheduledRunStatus::Running,
            session_id: None,
            request_id: Some(request_id.to_owned()),
            summary: Some("正在执行定时任务…".to_owned()),
            error_message: None,
        };
        tx.execute(
            "INSERT INTO scheduled_runs(
                id, task_id, trigger_kind, scheduled_for, started_at, finished_at,
                status, session_id, request_id, summary, error_message
             ) VALUES (?1, ?2, ?3, ?4, ?5, NULL, 'running', NULL, ?6, ?7, NULL)",
            params![
                reserved.id,
                reserved.task_id,
                trigger_to_str(reserved.trigger),
                reserved.scheduled_for,
                reserved.started_at,
                reserved.request_id,
                reserved.summary,
            ],
        )?;
        tx.execute(
            "UPDATE scheduled_tasks
             SET last_run_at=?2, last_run_status='running', last_run_summary=?3,
                 run_count=run_count+1, updated_at=?2
             WHERE id=?1",
            params![reserved.task_id, reserved.started_at, reserved.summary],
        )?;
        tx.commit()?;
        self.bump_schedules_hub();
        Ok(RunSlotReservation::Reserved(reserved))
    }

    pub fn attach_scheduled_run_session(&self, run_id: &str, session_id: &str) -> Result<()> {
        self.db.execute(
            "UPDATE scheduled_runs SET session_id=?2 WHERE id=?1",
            params![run_id, session_id],
        )?;
        self.bump_schedules_hub();
        Ok(())
    }

    /// Release a pre-dispatch reserved slot as `skipped` (e.g., when offline desktop cannot
    /// resolve an App Provider snapshot) and roll back the optimistic `run_count` increment.
    pub fn settle_reserved_run_skipped(&self, run_id: &str, reason: &str) -> Result<ScheduledRun> {
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let (task_id, trigger_raw, scheduled_for, started_at): (String, String, f64, f64) = tx
            .query_row(
                "SELECT task_id, trigger_kind, scheduled_for, started_at FROM scheduled_runs WHERE id=?1",
                [run_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .context("定时运行记录不存在")?;
        let finished_at = now();
        let clean_summary: String = reason.trim().chars().take(280).collect();
        tx.execute(
            "UPDATE scheduled_runs
             SET status='skipped', finished_at=?2, summary=?3, error_message=?4
             WHERE id=?1 AND status IN ('running','waiting')",
            params![run_id, finished_at, clean_summary, reason],
        )?;
        tx.execute(
            "UPDATE scheduled_tasks
             SET last_run_at=?2, last_run_status='skipped', last_run_summary=?3,
                 last_run_duration_ms=0,
                 run_count=CASE WHEN run_count > 0 THEN run_count - 1 ELSE 0 END,
                 updated_at=?2
             WHERE id=?1",
            params![task_id, finished_at, clean_summary],
        )?;
        tx.commit()?;
        self.bump_schedules_hub();
        Ok(ScheduledRun {
            id: run_id.to_owned(),
            task_id,
            trigger: str_to_trigger(&trigger_raw),
            scheduled_for,
            started_at,
            finished_at: Some(finished_at),
            status: ScheduledRunStatus::Skipped,
            session_id: None,
            request_id: None,
            summary: Some(clean_summary),
            error_message: Some(reason.to_owned()),
        })
    }

    #[cfg(test)]
    pub fn record_scheduled_run_start(&self, run: &ScheduledRun) -> Result<()> {
        self.db.execute(
            "INSERT INTO scheduled_runs(
                id, task_id, trigger_kind, scheduled_for, started_at, finished_at,
                status, session_id, request_id, summary, error_message
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                run.id,
                run.task_id,
                trigger_to_str(run.trigger),
                run.scheduled_for,
                run.started_at,
                run.finished_at,
                run_status_to_str(run.status),
                run.session_id,
                run.request_id,
                run.summary,
                run.error_message,
            ],
        )?;
        self.db.execute(
            "UPDATE scheduled_tasks
             SET last_run_at=?2, last_run_status=?3, last_run_summary=?4,
                 run_count=run_count+1, updated_at=?2
             WHERE id=?1",
            params![
                run.task_id,
                run.started_at,
                run_status_to_str(run.status),
                run.summary,
            ],
        )?;
        self.bump_schedules_hub();
        Ok(())
    }

    /// Record that a running scheduled task exceeded its timeout while already forwarded to
    /// the native Agent and therefore could not be recalled without interrupting an active turn.
    /// Keeps the run in an active status (`running`/`waiting`, `finished_at = NULL`) so
    /// concurrency slots remain held and UI/API never falsely report "已自动停止".
    pub fn mark_scheduled_run_unrecallable_timeout(&self, run_id: &str, note: &str) -> Result<()> {
        let clean_note: String = note.trim().chars().take(280).collect();
        let changed = self.db.execute(
            "UPDATE scheduled_runs
             SET summary=?2, error_message=?3
             WHERE id=?1 AND status IN ('running','waiting')",
            params![run_id, clean_note, note],
        )?;
        if changed > 0 {
            let task_id: Option<String> = self
                .db
                .query_row(
                    "SELECT task_id FROM scheduled_runs WHERE id=?1",
                    [run_id],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(tid) = task_id {
                self.db.execute(
                    "UPDATE scheduled_tasks SET last_run_summary=?2, updated_at=?3 WHERE id=?1",
                    params![tid, clean_note, now()],
                )?;
            }
            self.bump_schedules_hub();
        }
        Ok(())
    }

    pub fn update_scheduled_run_waiting(&self, run_id: &str, waiting: bool) -> Result<()> {
        let status = if waiting { "waiting" } else { "running" };
        let changed = self.db.execute(
            "UPDATE scheduled_runs SET status=?2 WHERE id=?1 AND status IN ('running','waiting') AND status != ?2",
            params![run_id, status],
        )?;
        if changed > 0 {
            let task_id: Option<String> = self
                .db
                .query_row(
                    "SELECT task_id FROM scheduled_runs WHERE id=?1",
                    [run_id],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(tid) = task_id {
                self.db.execute(
                    "UPDATE scheduled_tasks SET last_run_status=?2, updated_at=?3 WHERE id=?1",
                    params![tid, status, now()],
                )?;
            }
            self.bump_schedules_hub();
        }
        Ok(())
    }

    pub fn settle_scheduled_run(
        &self,
        run_id: &str,
        status: ScheduledRunStatus,
        summary: Option<String>,
        error_message: Option<String>,
    ) -> Result<()> {
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let changed = self.settle_run_in_tx(run_id, status, summary, error_message)?;
        tx.commit()?;
        if changed {
            self.bump_schedules_hub();
        }
        Ok(())
    }

    // Both normal settlement and queue cancellation update the run and task together.
    fn settle_run_in_tx(
        &self,
        run_id: &str,
        status: ScheduledRunStatus,
        summary: Option<String>,
        error_message: Option<String>,
    ) -> Result<bool> {
        let row: Option<(String, f64, String)> = self
            .db
            .query_row(
                "SELECT task_id, started_at, status FROM scheduled_runs WHERE id=?1",
                [run_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((task_id, started_at, current_status)) = row else {
            return Ok(false);
        };
        if !matches!(current_status.as_str(), "running" | "waiting") {
            return Ok(false);
        }
        let finished_at = now();
        let duration_ms = ((finished_at - started_at).max(0.0)) * 1000.0;
        let clean_summary = summary
            .as_deref()
            .map(|s| s.trim().chars().take(280).collect::<String>())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                error_message
                    .as_deref()
                    .map(|s| s.trim().chars().take(280).collect())
            });
        self.db.execute(
            "UPDATE scheduled_runs
             SET status=?2, finished_at=?3, summary=?4, error_message=?5
             WHERE id=?1",
            params![
                run_id,
                run_status_to_str(status),
                finished_at,
                clean_summary,
                error_message,
            ],
        )?;

        let is_failure = matches!(
            status,
            ScheduledRunStatus::Failed | ScheduledRunStatus::TimedOut
        );
        let task = self.get_scheduled_task(&task_id)?;
        let new_failures = if status == ScheduledRunStatus::Completed {
            0
        } else if is_failure {
            task.consecutive_failures.saturating_add(1)
        } else {
            task.consecutive_failures
        };
        let hit_breaker = task.status == ScheduledTaskStatus::Enabled
            && is_failure
            && new_failures >= task.max_consecutive_failures;
        if hit_breaker {
            let reason = format!(
                "连续失败 {} 次已自动暂停（{}）",
                new_failures,
                clean_summary.as_deref().unwrap_or("执行失败")
            );
            self.db.execute(
                "UPDATE scheduled_tasks
                     SET last_run_at=?2, last_run_status=?3, last_run_summary=?4,
                         last_run_duration_ms=?5, consecutive_failures=?6,
                         status='auto_paused', pause_reason=?7, next_run_at=NULL, updated_at=?2
                     WHERE id=?1",
                params![
                    task_id,
                    finished_at,
                    run_status_to_str(status),
                    clean_summary,
                    duration_ms,
                    new_failures,
                    reason,
                ],
            )?;
        } else {
            // Also retire `max_runs` tasks once the quota has been met.
            let reached_max = task.status == ScheduledTaskStatus::Enabled
                && task.max_runs.is_some_and(|max| task.run_count >= max);
            if reached_max {
                self.db.execute(
                    "UPDATE scheduled_tasks
                         SET last_run_at=?2, last_run_status=?3, last_run_summary=?4,
                             last_run_duration_ms=?5, consecutive_failures=?6,
                             status='completed', next_run_at=NULL, updated_at=?2
                         WHERE id=?1",
                    params![
                        task_id,
                        finished_at,
                        run_status_to_str(status),
                        clean_summary,
                        duration_ms,
                        new_failures,
                    ],
                )?;
            } else {
                self.db.execute(
                    "UPDATE scheduled_tasks
                         SET last_run_at=?2, last_run_status=?3, last_run_summary=?4,
                             last_run_duration_ms=?5, consecutive_failures=?6, updated_at=?2
                         WHERE id=?1",
                    params![
                        task_id,
                        finished_at,
                        run_status_to_str(status),
                        clean_summary,
                        duration_ms,
                        new_failures,
                    ],
                )?;
            }
        }
        Ok(true)
    }

    pub fn set_task_dedicated_session(&self, task_id: &str, session_id: &str) -> Result<()> {
        self.db.execute(
            "UPDATE scheduled_tasks SET target_session_id=?2, updated_at=?3 WHERE id=?1",
            params![task_id, session_id, now()],
        )?;
        self.bump_schedules_hub();
        Ok(())
    }

    /// True if `session_id` is currently executing (or was spawned by) a scheduled run.
    pub fn is_scheduled_run_session(&self, session_id: &str) -> Result<bool> {
        let sess = self.session(session_id)?;
        if sess.scheduled_task_id.is_some() || sess.scheduled_run_id.is_some() {
            return Ok(true);
        }
        let active: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM scheduled_runs WHERE session_id=?1 AND status IN ('running','waiting'))",
            [session_id],
            |r| r.get(0),
        )?;
        Ok(active)
    }

    /// Locate the `(user_seq, next_turn_seq)` event bounds for a specific `request_id`
    /// using the `events_turn_starts` partial index (works across arbitrarily long sessions).
    fn request_event_bounds(
        &self,
        session_id: &str,
        request_id: &str,
    ) -> Result<Option<(i64, Option<i64>)>> {
        let user_seq: Option<i64> = self
            .db
            .prepare_cached(
                "SELECT seq FROM events
                 WHERE session_id=?1
                   AND json_extract(data,'$.kind') IN ('user','queued_message_sent')
                   AND json_extract(data,'$.request_id')=?2
                 ORDER BY seq DESC
                 LIMIT 1",
            )?
            .query_row(params![session_id, request_id], |r| r.get(0))
            .optional()?;
        let Some(start_seq) = user_seq else {
            return Ok(None);
        };
        let next_seq: Option<i64> = self
            .db
            .prepare_cached(
                "SELECT seq FROM events
                 WHERE session_id=?1
                   AND json_extract(data,'$.kind') IN ('user','queued_message_sent')
                   AND seq > ?2
                 ORDER BY seq ASC
                 LIMIT 1",
            )?
            .query_row(params![session_id, start_seq], |r| r.get(0))
            .optional()?;
        Ok(Some((start_seq, next_seq)))
    }

    /// Track a scheduled run strictly by its own `request_id` across queue admission,
    /// execution, waiting-for-approval, and terminal settlement — immune to subsequent user turns.
    pub fn request_turn_status(
        &self,
        session_id: &str,
        request_id: &str,
    ) -> Result<RequestTurnState> {
        let queue_status: Option<String> = self
            .db
            .prepare_cached(
                "SELECT status FROM message_queue WHERE session_id=?1 AND request_id=?2",
            )?
            .query_row(params![session_id, request_id], |r| r.get(0))
            .optional()?;

        // While the request is still in `message_queue` as `pending` or `forwarded` (not yet
        // consumed via `InputsConsumed` / host dequeue), NEVER consult session `events` —
        // a preceding user turn's `State { Completed }` emitted after `QueuedMessageSent`
        // must not falsely settle the forwarded scheduled request before the Agent consumes it.
        match queue_status.as_deref() {
            Some("pending" | "forwarded") => return Ok(RequestTurnState::Queued),
            Some("cancelled" | "taken") => {
                return Ok(RequestTurnState::Settled {
                    status: ScheduledRunStatus::Stopped,
                    error: Some("排队中的定时消息已被取消".to_owned()),
                });
            }
            Some("uncertain") => {
                return Ok(RequestTurnState::Settled {
                    status: ScheduledRunStatus::Unknown,
                    error: Some("排队中的定时消息派发状态待确认".to_owned()),
                });
            }
            Some("dispatched") | None | Some(_) => {}
        }

        if let Some((start_seq, next_seq)) = self.request_event_bounds(session_id, request_id)? {
            let latest_state_raw: Option<String> = self
                .db
                .prepare_cached(
                    "SELECT data FROM events
                     WHERE session_id=?1
                       AND json_extract(data,'$.kind')='state'
                       AND seq > ?2
                       AND (?3 IS NULL OR seq < ?3)
                     ORDER BY seq DESC
                     LIMIT 1",
                )?
                .query_row(params![session_id, start_seq, next_seq], |r| r.get(0))
                .optional()?;
            if let Some(raw) = latest_state_raw
                && let Ok(continue_protocol::EventKind::State { status, message }) =
                    serde_json::from_str::<continue_protocol::EventKind>(&raw)
            {
                match status {
                    continue_protocol::Status::Completed | continue_protocol::Status::Ready => {
                        return Ok(RequestTurnState::Settled {
                            status: ScheduledRunStatus::Completed,
                            error: None,
                        });
                    }
                    continue_protocol::Status::Failed => {
                        return Ok(RequestTurnState::Settled {
                            status: ScheduledRunStatus::Failed,
                            error: message,
                        });
                    }
                    continue_protocol::Status::Stopped => {
                        return Ok(RequestTurnState::Settled {
                            status: ScheduledRunStatus::Stopped,
                            error: message,
                        });
                    }
                    continue_protocol::Status::Unknown => {
                        return Ok(RequestTurnState::Settled {
                            status: ScheduledRunStatus::Unknown,
                            error: message,
                        });
                    }
                    continue_protocol::Status::Waiting => {
                        if next_seq.is_none() {
                            return Ok(RequestTurnState::Waiting);
                        }
                    }
                    continue_protocol::Status::Running => {
                        if next_seq.is_none() {
                            // If session itself already transitioned to a terminal state without
                            // another turn starting, settle accordingly.
                            let session = self.session(session_id)?;
                            return match session.status {
                                continue_protocol::Status::Running => Ok(RequestTurnState::Running),
                                continue_protocol::Status::Waiting => Ok(RequestTurnState::Waiting),
                                continue_protocol::Status::Completed
                                | continue_protocol::Status::Ready => {
                                    Ok(RequestTurnState::Settled {
                                        status: ScheduledRunStatus::Completed,
                                        error: None,
                                    })
                                }
                                continue_protocol::Status::Failed => {
                                    Ok(RequestTurnState::Settled {
                                        status: ScheduledRunStatus::Failed,
                                        error: None,
                                    })
                                }
                                continue_protocol::Status::Stopped => {
                                    Ok(RequestTurnState::Settled {
                                        status: ScheduledRunStatus::Stopped,
                                        error: None,
                                    })
                                }
                                continue_protocol::Status::Unknown => {
                                    Ok(RequestTurnState::Settled {
                                        status: ScheduledRunStatus::Unknown,
                                        error: None,
                                    })
                                }
                            };
                        }
                    }
                }
            }
            // A subsequent turn has already started after our turn, so ours is no longer active.
            if next_seq.is_some() {
                return Ok(RequestTurnState::Settled {
                    status: ScheduledRunStatus::Completed,
                    error: None,
                });
            }
            // No state event yet after our user event; fall back to session status while still latest.
            let session = self.session(session_id)?;
            return match session.status {
                continue_protocol::Status::Running => Ok(RequestTurnState::Running),
                continue_protocol::Status::Waiting => Ok(RequestTurnState::Waiting),
                continue_protocol::Status::Completed | continue_protocol::Status::Ready => {
                    Ok(RequestTurnState::Settled {
                        status: ScheduledRunStatus::Completed,
                        error: None,
                    })
                }
                continue_protocol::Status::Failed => Ok(RequestTurnState::Settled {
                    status: ScheduledRunStatus::Failed,
                    error: None,
                }),
                continue_protocol::Status::Stopped => Ok(RequestTurnState::Settled {
                    status: ScheduledRunStatus::Stopped,
                    error: None,
                }),
                continue_protocol::Status::Unknown => Ok(RequestTurnState::Settled {
                    status: ScheduledRunStatus::Unknown,
                    error: None,
                }),
            };
        }

        // Direct `Send` not yet committed to `events` (still in pre-launch snapshot).
        let session = self.session(session_id)?;
        match session.status {
            continue_protocol::Status::Waiting => Ok(RequestTurnState::Waiting),
            _ => Ok(RequestTurnState::Running),
        }
    }

    /// Cancel only this pending request and release its run slot in the same commit.
    /// Return whether a pending queue entry was cancelled. An acknowledged interrupt
    /// also settles a request that has already left the queue.
    pub fn settle_scheduled_timeout(
        &self,
        run_id: &str,
        session_id: &str,
        request_id: &str,
        interrupted: bool,
        note: String,
    ) -> Result<bool> {
        let tx = self.db.unchecked_transaction()?;
        let cancelled = tx.execute(
            "UPDATE message_queue SET status='cancelled' WHERE session_id=?1 AND request_id=?2 AND status='pending'",
            params![session_id, request_id],
        )? > 0;
        if !cancelled && !interrupted {
            return Ok(false);
        }
        let changed =
            self.settle_run_in_tx(run_id, ScheduledRunStatus::TimedOut, None, Some(note))?;
        tx.commit()?;
        if cancelled {
            self.publish_execution(session_id);
        }
        if changed {
            self.bump_schedules_hub();
        }
        Ok(cancelled)
    }

    /// True if a subsequent user/scheduled turn has started after `request_id` in `session_id`.
    pub fn has_subsequent_user_turn(&self, session_id: &str, request_id: &str) -> Result<bool> {
        Ok(self
            .request_event_bounds(session_id, request_id)?
            .is_some_and(|(_, next)| next.is_some()))
    }

    /// Extract the latest assistant text produced for `request_id` using indexed SQL bounds,
    /// unaffected by event pagination in long-lived sessions.
    pub fn latest_assistant_summary_for_request(
        &self,
        session_id: &str,
        request_id: &str,
    ) -> Result<Option<String>> {
        let Some((start_seq, next_seq)) = self.request_event_bounds(session_id, request_id)? else {
            return Ok(None);
        };
        let mut stmt = self.db.prepare_cached(
            "SELECT data FROM events
             WHERE session_id=?1
               AND json_extract(data,'$.kind')='text'
               AND seq > ?2
               AND (?3 IS NULL OR seq < ?3)
             ORDER BY seq ASC
             LIMIT 64",
        )?;
        let rows = stmt.query_map(params![session_id, start_seq, next_seq], |r| {
            r.get::<_, String>(0)
        })?;
        let mut buf = String::new();
        for row in rows {
            let raw = row?;
            if let Ok(continue_protocol::EventKind::Text { text }) =
                serde_json::from_str::<continue_protocol::EventKind>(&raw)
            {
                buf.push_str(&text);
                if buf.len() >= 1024 {
                    break;
                }
            }
        }
        let first_line = buf
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .map(|l| l.chars().take(240).collect::<String>());
        Ok(first_line)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_input(spec: ScheduleSpec) -> ScheduledTaskInput {
        ScheduledTaskInput {
            name: "Test task".into(),
            prompt: "Run daily check".into(),
            spec,
            timezone: "UTC".into(),
            project_id: None,
            agent: "claude".into(),
            model: None,
            effort: None,
            permission_mode: None,
            provider_selection: None,
            provider_name: None,
            session_mode: ScheduleSessionMode::NewSession,
            target_session_id: None,
            overlap_policy: ScheduleOverlapPolicy::Skip,
            misfire_policy: ScheduleMisfirePolicy::Skip,
            timeout_secs: Some(600),
            max_runs: None,
            expires_at: None,
            max_consecutive_failures: Some(2),
            notify_policy: ScheduleNotifyPolicy::ErrorsAndWaiting,
            enabled: Some(true),
        }
    }

    fn make_run(id: &str, task_id: &str, trigger: ScheduledRunTrigger, ts: f64) -> ScheduledRun {
        ScheduledRun {
            id: id.into(),
            task_id: task_id.into(),
            trigger,
            scheduled_for: ts,
            started_at: ts,
            finished_at: None,
            status: ScheduledRunStatus::Running,
            session_id: Some(format!("sess-{id}")),
            request_id: Some(format!("req-{id}")),
            summary: None,
            error_message: None,
        }
    }

    #[test]
    fn crud_misfire_circuit_breaker_and_cascade_auto_pause() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("state.sqlite3");
        let store = Store::open(&db_path).unwrap();
        let now_ts = 1_750_000_000.0;

        // 1. Create unbound interval task, claim due after interval elapses.
        let task = store
            .create_scheduled_task(
                dir.path(),
                sample_input(ScheduleSpec::Interval { every_secs: 60 }),
                None,
            )
            .unwrap();
        assert_eq!(task.status, ScheduledTaskStatus::Enabled);
        assert!(task.project_id.is_none());
        let first_due = task.next_run_at.unwrap();

        // Misfire Skip: if `now` is 5 minutes past `first_due`, claim skips catch-up and advances.
        let skipped_claims = store.claim_due_scheduled_tasks(first_due + 300.0).unwrap();
        assert!(skipped_claims.is_empty());
        let after_skip = store.get_scheduled_task(&task.id).unwrap();
        assert!(after_skip.next_run_at.unwrap() > first_due + 300.0);

        // 2. Misfire RunOnce with grace window fires once when inside grace.
        let mut run_once_in = sample_input(ScheduleSpec::Interval { every_secs: 60 });
        run_once_in.misfire_policy = ScheduleMisfirePolicy::RunOnce {
            grace_secs: Some(600),
        };
        let t2 = store
            .create_scheduled_task(dir.path(), run_once_in, None)
            .unwrap();
        let due2 = t2.next_run_at.unwrap();
        let claims = store.claim_due_scheduled_tasks(due2 + 120.0).unwrap();
        assert_eq!(claims.len(), 1);
        assert_eq!(claims[0].task.id, t2.id);

        // 3. Consecutive failures trigger AutoPaused circuit breaker at max_consecutive_failures=2.
        let run1 = make_run("r1", &t2.id, ScheduledRunTrigger::Scheduled, now_ts);
        store.record_scheduled_run_start(&run1).unwrap();
        store
            .settle_scheduled_run(
                &run1.id,
                ScheduledRunStatus::Failed,
                None,
                Some("boom 1".into()),
            )
            .unwrap();
        assert_eq!(
            store.get_scheduled_task(&t2.id).unwrap().status,
            ScheduledTaskStatus::Enabled
        );

        let run2 = make_run("r2", &t2.id, ScheduledRunTrigger::Scheduled, now_ts + 60.0);
        store.record_scheduled_run_start(&run2).unwrap();
        store
            .settle_scheduled_run(
                &run2.id,
                ScheduledRunStatus::Failed,
                None,
                Some("boom 2".into()),
            )
            .unwrap();
        let paused = store.get_scheduled_task(&t2.id).unwrap();
        assert_eq!(paused.status, ScheduledTaskStatus::AutoPaused);
        assert_eq!(paused.consecutive_failures, 2);
        assert!(paused.next_run_at.is_none());

        // 4. Restart recovery marks active running/waiting runs as Unknown.
        let active_run = make_run("r3", &task.id, ScheduledRunTrigger::Manual, now_ts + 100.0);
        store.record_scheduled_run_start(&active_run).unwrap();
        drop(store);
        let reopened = Store::open(&db_path).unwrap();
        let (runs, _) = reopened.list_scheduled_runs(&task.id, 10, None).unwrap();
        let recovered = runs.iter().find(|r| r.id == active_run.id).unwrap();
        assert_eq!(recovered.status, ScheduledRunStatus::Unknown);

        // 5. Removing a bound project auto-pauses tasks bound to that project.
        let proj_dir = dir.path().join("proj");
        std::fs::create_dir(&proj_dir).unwrap();
        let project = reopened.add_project(&proj_dir).unwrap();
        let mut bound_in = sample_input(ScheduleSpec::Interval { every_secs: 120 });
        bound_in.project_id = Some(project.id.clone());
        let bound_task = reopened
            .create_scheduled_task(dir.path(), bound_in, None)
            .unwrap();
        reopened.remove_project(&project.id).unwrap();
        let after_rm = reopened.get_scheduled_task(&bound_task.id).unwrap();
        assert_eq!(after_rm.status, ScheduledTaskStatus::AutoPaused);
        assert!(
            after_rm
                .pause_reason
                .as_deref()
                .unwrap_or("")
                .contains("项目")
        );
    }

    #[test]
    fn latest_assistant_summary_works_beyond_first_event_page() {
        // Regression test for Should-fix #15:
        // Long-lived dedicated sessions with hundreds of events spanning multiple pages
        // must still resolve `latest_assistant_summary_for_request` and `request_turn_status`.
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("state.sqlite3");
        let store = Store::open(&db_path).unwrap();
        let sess = store
            .create_general_session(dir.path(), "claude".into(), None, None)
            .unwrap();

        // Write 350 historical events so page 1 cannot possibly reach the later scheduled turn.
        for i in 0..350 {
            store
                .event(
                    &sess.id,
                    continue_protocol::EventKind::Text {
                        text: format!("historical-line-{i}\n"),
                    },
                )
                .unwrap();
        }
        store
            .event(
                &sess.id,
                continue_protocol::EventKind::User {
                    text: "run check".into(),
                    request_id: "sched-req-page2".into(),
                },
            )
            .unwrap();
        store
            .event(
                &sess.id,
                continue_protocol::EventKind::Text {
                    text: "Final summary on deep page\nDetails below".into(),
                },
            )
            .unwrap();
        store
            .event(
                &sess.id,
                continue_protocol::EventKind::State {
                    status: continue_protocol::Status::Completed,
                    message: None,
                },
            )
            .unwrap();

        let summary = store
            .latest_assistant_summary_for_request(&sess.id, "sched-req-page2")
            .unwrap();
        assert_eq!(summary.as_deref(), Some("Final summary on deep page"));
        assert_eq!(
            store
                .request_turn_status(&sess.id, "sched-req-page2")
                .unwrap(),
            RequestTurnState::Settled {
                status: ScheduledRunStatus::Completed,
                error: None,
            }
        );
    }

    #[test]
    fn renaming_enabled_task_preserves_next_run_at() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("state.sqlite3");
        let store = Store::open(&db_path).unwrap();

        let mut input = sample_input(ScheduleSpec::Interval { every_secs: 90 });
        input.max_runs = Some(3);
        input.expires_at = Some(2_000_000_000.0);
        input.timeout_secs = Some(90);
        let created = store
            .create_scheduled_task(dir.path(), input.clone(), None)
            .unwrap();
        let original_next = created.next_run_at.expect("initial next_run_at");

        std::thread::sleep(std::time::Duration::from_millis(40));
        input.name = "Renamed Task Only".into();
        let renamed = store
            .update_scheduled_task(dir.path(), &created.id, input.clone())
            .unwrap();
        assert_eq!(renamed.name, "Renamed Task Only");
        assert_eq!(
            renamed.next_run_at,
            Some(original_next),
            "renaming an enabled task must preserve next_run_at verbatim"
        );
        assert_eq!(renamed.max_runs, Some(3));
        assert_eq!(renamed.expires_at, Some(2_000_000_000.0));
        assert_eq!(renamed.timeout_secs, 90);

        // Changing the schedule spec MUST recompute next_run_at.
        input.spec = ScheduleSpec::Interval { every_secs: 300 };
        let rescheduled = store
            .update_scheduled_task(dir.path(), &created.id, input)
            .unwrap();
        assert!(rescheduled.next_run_at.unwrap() > original_next + 100.0);
    }
}
