//! Single-database (`state.sqlite`) persistence, provenance, and concurrency coordination for Assistant Agents.
use crate::{
    files,
    store::{Store, now},
    workspaces,
};
use anyhow::{Context, Result, bail};
use continue_protocol::{
    ApprovedPlanTaskLaunch, AssistantAutonomyMode, AssistantBudgetPolicy, AssistantConfigInput,
    AssistantDecisionItem, AssistantDetailPayload, AssistantEvent, AssistantEventKind,
    AssistantLeaseState, AssistantProjectScope, AssistantStatus, AssistantSummary,
    AssistantWakeSource, AssistantWatchMode, AssistantWorkerCredentialMode, ChangeAttributionState,
    Effort, EventKind, ManagedTaskCursor, ManagedTaskFilter, ManagedTaskRecord, ManagedTaskStatus,
    ProjectAuthorizationState, ProposedTaskItem, ProviderProtocol, ProviderSelection,
    QuietHoursConfig, ScheduleSpec, SilentWakeDigest, Status, StewardshipMode, WorkspaceKind,
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};
use uuid::Uuid;

pub(crate) const MAX_MEMORY_MD_BYTES: usize = 32 * 1024;
pub(crate) const MAX_NOTE_MD_BYTES: usize = 64 * 1024;
pub(crate) const MAX_INSTRUCTIONS_MD_BYTES: usize = 32 * 1024;
pub(crate) const ASSISTANT_EVENTS_PAGE_MAX_BYTES: usize = 512 * 1024;
pub(crate) const MAX_SINGLE_ASSISTANT_EVENT_BYTES: usize = 200 * 1024;
pub(crate) const MAX_SINGLE_DECISION_BYTES: usize = 64 * 1024;
pub(crate) const MAX_DETAIL_DECISIONS_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum QueuedTaskReadiness {
    NotRunnable,
    Blocked,
    Aborted,
    Ready { assistant_id: String },
}

#[derive(Debug, Clone)]
pub(crate) struct LatestSessionTurnDigest {
    pub summary_verdict: Option<String>,
    pub recent_assistant_messages: Vec<String>,
    pub pending_approval: Option<serde_json::Value>,
}

/// Server-minted provenance for every `Session` turn admission and queue entry.
/// Never deserialized from untrusted client request fields.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum SubmissionOrigin {
    /// Authenticated desktop/client user submitting via UI Composer or queue controls.
    HumanInteractive,
    /// Assistant Brain dispatching a managed Worker session or rework turn.
    AssistantSteward {
        assistant_id: String,
        expected_epoch: u64,
    },
    /// Host scheduler executing a `ScheduledTask` run.
    ScheduledRun { task_id: String, run_id: String },
    /// Cross-session delivery from `peer_sessions.rs`.
    PeerSession {
        caller_host_id: String,
        caller_session_id: String,
    },
    /// Pre-Assistant historical rows whose origin was not deterministically attributable.
    LegacyUnknown,
}

impl SubmissionOrigin {
    pub(crate) fn to_db(&self) -> (&'static str, Option<String>) {
        match self {
            Self::HumanInteractive => ("human_interactive", None),
            Self::AssistantSteward { assistant_id, .. } => {
                ("assistant_steward", Some(assistant_id.clone()))
            }
            Self::ScheduledRun { task_id, .. } => ("scheduled_run", Some(task_id.clone())),
            Self::PeerSession {
                caller_host_id,
                caller_session_id,
            } => (
                "peer_session",
                Some(if caller_host_id.trim().is_empty() {
                    caller_session_id.clone()
                } else {
                    format!("{caller_host_id}/{caller_session_id}")
                }),
            ),
            Self::LegacyUnknown => ("legacy_unknown", None),
        }
    }

    pub(crate) fn from_queued_db(kind: &str, actor_id: Option<String>) -> Self {
        match kind {
            "human_interactive" => Self::HumanInteractive,
            "assistant_steward" => Self::AssistantSteward {
                assistant_id: actor_id.unwrap_or_default(),
                expected_epoch: 0,
            },
            "scheduled_run" => Self::ScheduledRun {
                task_id: actor_id.unwrap_or_default(),
                run_id: String::new(),
            },
            "peer_session" => Self::PeerSession {
                caller_host_id: String::new(),
                caller_session_id: actor_id.unwrap_or_default(),
            },
            _ => Self::LegacyUnknown,
        }
    }
}

pub(crate) fn canonical_path_fingerprint(path: &Path) -> Result<String> {
    let canonical = path
        .canonicalize()
        .with_context(|| format!("项目目录不存在或无法访问：{}", path.display()))?;
    let text = canonical.to_str().context("项目路径不是 UTF-8")?;
    Ok(sha256_hex(text.as_bytes()))
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn enum_to_snake<T: serde::Serialize>(val: &T) -> Result<String> {
    serde_json::to_value(val)?
        .as_str()
        .map(str::to_owned)
        .context("enum serialization was not a string")
}

fn enum_from_snake<T: serde::de::DeserializeOwned>(raw: &str) -> Result<T> {
    Ok(serde_json::from_value(serde_json::Value::String(
        raw.to_owned(),
    ))?)
}

/// Create Assistant tables, triggers, and safely migrate `requests` + `scheduled_tasks` provenance.
pub(crate) fn initialize_in_migration(migration: &Transaction<'_>) -> Result<()> {
    migration.execute_batch(
        "DROP TRIGGER IF EXISTS trg_assistant_managed_tasks_insert;
         DROP TRIGGER IF EXISTS trg_assistant_managed_tasks_update;
         DROP TRIGGER IF EXISTS trg_assistant_managed_tasks_delete;
         CREATE TABLE IF NOT EXISTS assistants(
             id TEXT PRIMARY KEY,
             name TEXT NOT NULL,
             status TEXT NOT NULL,
             pause_reason TEXT,
             autonomy_mode TEXT NOT NULL,
             provider_id TEXT NOT NULL,
             provider_name TEXT NOT NULL,
             provider_protocol TEXT NOT NULL,
             interactive_model TEXT NOT NULL,
             patrol_model TEXT,
             effort TEXT,
             default_worker_agent TEXT NOT NULL,
             default_worker_permission_mode TEXT,
             worker_credential_mode TEXT NOT NULL,
             allow_general_workspace INTEGER NOT NULL DEFAULT 0,
             lease_state TEXT NOT NULL DEFAULT 'unprovisioned',
             lease_epoch INTEGER NOT NULL DEFAULT 0,
             budget_policy_json TEXT NOT NULL,
             budget_epoch_at REAL NOT NULL,
             patrol_schedule_json TEXT,
             timezone TEXT NOT NULL DEFAULT 'UTC',
             quiet_hours_json TEXT,
             active_segment_id TEXT NOT NULL,
             unread INTEGER NOT NULL DEFAULT 0,
             consecutive_failures INTEGER NOT NULL DEFAULT 0,
             state_seq INTEGER NOT NULL DEFAULT 1,
             last_wake_at REAL,
             created_at REAL NOT NULL,
             updated_at REAL NOT NULL
         );
         CREATE TABLE IF NOT EXISTS assistant_projects(
             assistant_id TEXT NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
             project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
             canonical_path_fingerprint TEXT NOT NULL,
             auth_state TEXT NOT NULL DEFAULT 'valid',
             watch_git_mode TEXT NOT NULL DEFAULT 'off',
             watch_doc_globs_json TEXT NOT NULL DEFAULT '[]',
             PRIMARY KEY(assistant_id, project_id)
         );
         CREATE INDEX IF NOT EXISTS assistant_projects_by_project
             ON assistant_projects(project_id);
         CREATE TABLE IF NOT EXISTS assistant_managed_tasks(
             session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
             assistant_id TEXT NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
             project_id TEXT,
             canonical_path_fingerprint TEXT,
             plan_id TEXT,
             ordinal INTEGER NOT NULL DEFAULT 0,
             depends_on_session_id TEXT,
             title TEXT NOT NULL,
             goal_prompt TEXT NOT NULL,
             done_when TEXT NOT NULL,
             status TEXT NOT NULL,
             stewardship_mode TEXT NOT NULL,
             stewardship_epoch INTEGER NOT NULL DEFAULT 1,
             acceptance_round INTEGER NOT NULL DEFAULT 0,
             max_acceptance_rounds INTEGER NOT NULL DEFAULT 2,
             attribution_state TEXT NOT NULL DEFAULT 'pending',
             concurrent_overlap INTEGER NOT NULL DEFAULT 0,
             last_verdict TEXT,
             created_at REAL NOT NULL,
             updated_at REAL NOT NULL
         );
         CREATE INDEX IF NOT EXISTS assistant_managed_tasks_by_assistant
             ON assistant_managed_tasks(assistant_id, updated_at DESC, session_id DESC);
         CREATE INDEX IF NOT EXISTS assistant_managed_tasks_by_path
             ON assistant_managed_tasks(canonical_path_fingerprint, status);
         CREATE TABLE IF NOT EXISTS assistant_decisions(
             id TEXT PRIMARY KEY,
             assistant_id TEXT NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
             kind TEXT NOT NULL,
             status TEXT NOT NULL,
             payload_json TEXT NOT NULL,
             resolution_json TEXT,
             created_at REAL NOT NULL,
             resolved_at REAL
         );
         CREATE INDEX IF NOT EXISTS assistant_decisions_open
             ON assistant_decisions(assistant_id, status, created_at ASC);
         CREATE TABLE IF NOT EXISTS assistant_inbox(
             id TEXT PRIMARY KEY,
             assistant_id TEXT NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
             dedup_key TEXT,
             trigger_tier TEXT NOT NULL,
             source_kind TEXT NOT NULL,
             payload_json TEXT NOT NULL,
             coalesced_count INTEGER NOT NULL DEFAULT 1,
             created_at REAL NOT NULL,
             updated_at REAL NOT NULL,
             consumed_by_turn_id TEXT
         );
         CREATE INDEX IF NOT EXISTS assistant_inbox_pending
             ON assistant_inbox(assistant_id, consumed_by_turn_id, created_at ASC);
         CREATE TABLE IF NOT EXISTS assistant_segments(
             id TEXT PRIMARY KEY,
             assistant_id TEXT NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
             segment_index INTEGER NOT NULL,
             status TEXT NOT NULL,
             handoff_json TEXT,
             opened_at REAL NOT NULL,
             closed_at REAL
         );
         CREATE INDEX IF NOT EXISTS assistant_segments_by_assistant
             ON assistant_segments(assistant_id, segment_index DESC);
         CREATE TABLE IF NOT EXISTS assistant_events(
             seq INTEGER PRIMARY KEY AUTOINCREMENT,
             assistant_id TEXT NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
             segment_id TEXT NOT NULL,
             turn_id TEXT,
             at REAL NOT NULL,
             kind TEXT NOT NULL,
             payload_json TEXT NOT NULL,
             blob_hash TEXT
         );
         CREATE INDEX IF NOT EXISTS assistant_events_by_assistant
             ON assistant_events(assistant_id, seq DESC);
         CREATE TABLE IF NOT EXISTS assistant_wake_ledger(
             turn_id TEXT PRIMARY KEY,
             assistant_id TEXT NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
             origin_tier TEXT NOT NULL,
             spawned_tasks INTEGER NOT NULL DEFAULT 0,
             input_tokens INTEGER NOT NULL DEFAULT 0,
             output_tokens INTEGER NOT NULL DEFAULT 0,
             at REAL NOT NULL
         );
         CREATE INDEX IF NOT EXISTS assistant_wake_ledger_window
             ON assistant_wake_ledger(assistant_id, at);
         CREATE TABLE IF NOT EXISTS assistant_watch_cursors(
             assistant_id TEXT NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
             project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
             cursor_kind TEXT NOT NULL,
             cursor_key TEXT NOT NULL,
             digest_or_oid TEXT NOT NULL,
             updated_at REAL NOT NULL,
             PRIMARY KEY(assistant_id, project_id, cursor_kind, cursor_key)
         );
         CREATE TRIGGER trg_assistant_managed_tasks_insert AFTER INSERT ON assistant_managed_tasks
         BEGIN
             UPDATE state_seq_counter SET seq = seq + 1 WHERE id = 1;
             UPDATE session_activity
             SET state_seq = (SELECT seq FROM state_seq_counter WHERE id = 1),
                 meta_seq = (SELECT seq FROM state_seq_counter WHERE id = 1)
             WHERE session_id = NEW.session_id;
         END;
         CREATE TRIGGER trg_assistant_managed_tasks_update AFTER UPDATE ON assistant_managed_tasks
         BEGIN
             UPDATE state_seq_counter SET seq = seq + 1 WHERE id = 1;
             UPDATE session_activity
             SET state_seq = (SELECT seq FROM state_seq_counter WHERE id = 1),
                 meta_seq = CASE
                     WHEN OLD.assistant_id IS NOT NEW.assistant_id
                       OR OLD.stewardship_mode IS NOT NEW.stewardship_mode
                       OR OLD.acceptance_round IS NOT NEW.acceptance_round
                     THEN (SELECT seq FROM state_seq_counter WHERE id = 1)
                     ELSE meta_seq
                 END
             WHERE session_id = NEW.session_id;
         END;
         CREATE TRIGGER trg_assistant_managed_tasks_delete AFTER DELETE ON assistant_managed_tasks
         BEGIN
             UPDATE state_seq_counter SET seq = seq + 1 WHERE id = 1;
             UPDATE session_activity
             SET state_seq = (SELECT seq FROM state_seq_counter WHERE id = 1),
                 meta_seq = (SELECT seq FROM state_seq_counter WHERE id = 1)
             WHERE session_id = OLD.session_id;
         END;",
    )?;

    if !migration.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('scheduled_tasks') WHERE name='owner_assistant_id')",
        [],
        |row| row.get::<_, bool>(0),
    )? {
        migration.execute(
            "ALTER TABLE scheduled_tasks ADD COLUMN owner_assistant_id TEXT REFERENCES assistants(id) ON DELETE CASCADE",
            [],
        )?;
    }

    let has_origin_kind: bool = migration.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('requests') WHERE name='origin_kind')",
        [],
        |row| row.get(0),
    )?;
    if !has_origin_kind {
        // Never default historical rows to `'human_interactive'`: pre-Assistant scheduled and
        // inter-session turns must never gain human privilege on upgrade.
        migration.execute(
            "ALTER TABLE requests ADD COLUMN origin_kind TEXT NOT NULL DEFAULT 'legacy_unknown'",
            [],
        )?;
    }
    if !migration.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('requests') WHERE name='origin_actor_id')",
        [],
        |row| row.get::<_, bool>(0),
    )? {
        migration.execute("ALTER TABLE requests ADD COLUMN origin_actor_id TEXT", [])?;
    }
    // Deterministically backfill automated origins from existing relational tables when present.
    let has_inter_session: bool = migration.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='inter_session_turns')",
        [],
        |row| row.get(0),
    )?;
    if has_inter_session {
        migration.execute(
            "UPDATE requests
             SET origin_kind = 'peer_session',
                 origin_actor_id = (
                     SELECT CASE WHEN from_host_id = '' THEN from_session_id
                                 ELSE from_host_id || '/' || from_session_id END
                     FROM inter_session_turns
                     WHERE inter_session_turns.request_id = requests.id
                 )
             WHERE origin_kind = 'legacy_unknown'
               AND EXISTS (SELECT 1 FROM inter_session_turns WHERE inter_session_turns.request_id = requests.id)",
            [],
        )?;
    }
    let has_scheduled_runs: bool = migration.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='scheduled_runs')",
        [],
        |row| row.get(0),
    )?;
    if has_scheduled_runs {
        migration.execute(
            "UPDATE requests
             SET origin_kind = 'scheduled_run',
                 origin_actor_id = (
                     SELECT task_id FROM scheduled_runs WHERE scheduled_runs.request_id = requests.id
                 )
             WHERE origin_kind = 'legacy_unknown'
               AND EXISTS (SELECT 1 FROM scheduled_runs WHERE scheduled_runs.request_id = requests.id)",
            [],
        )?;
    }
    Ok(())
}

/// Safely add and backfill `origin_kind` / `origin_actor_id` on `message_queue`.
pub(crate) fn initialize_queue_provenance(db: &Connection) -> Result<()> {
    let cols = db
        .prepare("PRAGMA table_info(message_queue)")?
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let need_kind = !cols.iter().any(|c| c == "origin_kind");
    let need_actor = !cols.iter().any(|c| c == "origin_actor_id");
    if need_kind || need_actor {
        let tx = db.unchecked_transaction()?;
        if need_kind {
            tx.execute(
                "ALTER TABLE message_queue ADD COLUMN origin_kind TEXT NOT NULL DEFAULT 'legacy_unknown'",
                [],
            )?;
        }
        if need_actor {
            tx.execute(
                "ALTER TABLE message_queue ADD COLUMN origin_actor_id TEXT",
                [],
            )?;
        }
        let has_inter_session: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='inter_session_turns')",
            [],
            |row| row.get(0),
        )?;
        if has_inter_session {
            tx.execute(
                "UPDATE message_queue
                 SET origin_kind = 'peer_session',
                     origin_actor_id = (
                         SELECT CASE WHEN from_host_id = '' THEN from_session_id
                                     ELSE from_host_id || '/' || from_session_id END
                         FROM inter_session_turns
                         WHERE inter_session_turns.request_id = message_queue.request_id
                     )
                 WHERE origin_kind = 'legacy_unknown'
                   AND EXISTS (SELECT 1 FROM inter_session_turns WHERE inter_session_turns.request_id = message_queue.request_id)",
                [],
            )?;
        }
        let has_scheduled_runs: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='scheduled_runs')",
            [],
            |row| row.get(0),
        )?;
        if has_scheduled_runs {
            tx.execute(
                "UPDATE message_queue
                 SET origin_kind = 'scheduled_run',
                     origin_actor_id = (
                         SELECT task_id FROM scheduled_runs WHERE scheduled_runs.request_id = message_queue.request_id
                     )
                 WHERE origin_kind = 'legacy_unknown'
                   AND EXISTS (SELECT 1 FROM scheduled_runs WHERE scheduled_runs.request_id = message_queue.request_id)",
                [],
            )?;
        }
        tx.commit()?;
    }
    Ok(())
}

/// Recover interrupted Assistant turns and managed tasks after an unclean daemon restart.
pub(crate) fn recover_after_restart(store: &Store) -> Result<()> {
    let waking_ids: Vec<(String, String)> = store
        .db
        .prepare("SELECT id, active_segment_id FROM assistants WHERE status = 'waking'")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let ts = now();
    for (assistant_id, segment_id) in waking_ids {
        store.db.execute(
            "UPDATE assistants
             SET status = CASE
                     WHEN EXISTS(SELECT 1 FROM assistant_decisions WHERE assistant_id = ?1 AND status = 'pending')
                     THEN 'waiting_decision'
                     ELSE 'armed_idle'
                 END,
                 state_seq = state_seq + 1,
                 updated_at = ?2
             WHERE id = ?1",
            params![assistant_id, ts],
        )?;
        let ev = AssistantEventKind::TurnState {
            turn_id: "restart-recovery".into(),
            failed: true,
            message: Some("Server 已重启，先前唤醒轮次已中断；请核对当前托管任务状态。".into()),
        };
        store.append_assistant_event_raw(
            &assistant_id,
            &segment_id,
            Some("restart-recovery"),
            &ev,
        )?;
    }

    // Reconcile every active managed task against its Worker session and deterministic launch request ID.
    type RecoveryTaskRow = (String, String, String, i64, Option<String>, Option<String>);
    let active_tasks: Vec<RecoveryTaskRow> = {
        let mut stmt = store.db.prepare(
            "SELECT t.session_id, t.assistant_id, t.stewardship_mode, t.stewardship_epoch,
                    t.plan_id, json_extract(s.data, '$.status')
             FROM assistant_managed_tasks t
             LEFT JOIN sessions s ON s.id = t.session_id
             WHERE t.status IN ('running', 'waiting_approval', 'reviewing')",
        )?;
        stmt.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };

    for (sid, _aid, mode, epoch_raw, plan_id_opt, sess_status_opt) in active_tasks {
        let epoch = u64::try_from(epoch_raw.max(1)).unwrap_or(1);
        match sess_status_opt.as_deref() {
            Some("ready") => {
                if mode == "human_takeover" {
                    store.db.execute(
                        "UPDATE assistant_managed_tasks
                         SET status = 'stopped',
                             attribution_state = 'shared_or_incomplete',
                             last_verdict = COALESCE(last_verdict, '人工已接管未启动的任务会话'),
                             updated_at = ?2
                         WHERE session_id = ?1",
                        params![sid, ts],
                    )?;
                } else {
                    let launch_req_id = format!("asst-launch:{sid}:{epoch}");
                    let has_launch_req: bool = store.db.query_row(
                        "SELECT EXISTS(SELECT 1 FROM requests WHERE id = ?1)",
                        [&launch_req_id],
                        |r| r.get(0),
                    )?;
                    let has_any_events: bool = store.db.query_row(
                        "SELECT EXISTS(SELECT 1 FROM events WHERE session_id = ?1)",
                        [&sid],
                        |r| r.get(0),
                    )?;
                    if !has_launch_req && !has_any_events {
                        // Daemon crashed between claiming `ManagedTask -> running` and committing
                        // `Request::Send`. Zero instructions reached any Worker; safely re-queue.
                        store.db.execute(
                            "UPDATE assistant_managed_tasks
                             SET status = 'queued', updated_at = ?2
                             WHERE session_id = ?1",
                            params![sid, ts],
                        )?;
                    } else {
                        store.db.execute(
                            "UPDATE assistant_managed_tasks
                             SET status = 'failed',
                                 attribution_state = 'shared_or_incomplete',
                                 last_verdict = COALESCE(last_verdict, 'Server 在任务启动期间中断，执行状态未知，已停止自动重放以防重复执行'),
                                 updated_at = ?2
                             WHERE session_id = ?1",
                            params![sid, ts],
                        )?;
                    }
                }
            }
            Some("completed") => {
                let has_steward_launch = has_assistant_steward_launch_in_conn(&store.db, &sid)?;
                if mode == "human_takeover" || (plan_id_opt.is_some() && !has_steward_launch) {
                    store.db.execute(
                        "UPDATE assistant_managed_tasks
                         SET status = 'stopped',
                             attribution_state = 'shared_or_incomplete',
                             last_verdict = COALESCE(last_verdict, '人工接管会话已结束，未确认原计划目标完成，助理自动推进已停止'),
                             updated_at = ?2
                         WHERE session_id = ?1",
                        params![sid, ts],
                    )?;
                } else {
                    store.db.execute(
                        "UPDATE assistant_managed_tasks
                         SET status = 'accepted',
                             attribution_state = CASE WHEN concurrent_overlap <> 0
                                 THEN 'shared_or_incomplete' ELSE attribution_state END,
                             updated_at = ?2
                         WHERE session_id = ?1",
                        params![sid, ts],
                    )?;
                }
            }
            Some("stopped") => {
                store.db.execute(
                    "UPDATE assistant_managed_tasks
                     SET status = 'stopped',
                         attribution_state = 'shared_or_incomplete',
                         updated_at = ?2
                     WHERE session_id = ?1",
                    params![sid, ts],
                )?;
            }
            Some("unknown") | Some("failed") | None => {
                store.db.execute(
                    "UPDATE assistant_managed_tasks
                     SET status = 'failed',
                         attribution_state = 'shared_or_incomplete',
                         last_verdict = COALESCE(last_verdict, 'Server 已重启，先前任务执行状态未知，请核对工作区'),
                         updated_at = ?2
                     WHERE session_id = ?1",
                    params![sid, ts],
                )?;
            }
            _ => {}
        }
    }

    let _ = store.abort_queued_tasks_with_failed_dependencies()?;
    Ok(())
}

pub(crate) fn has_assistant_steward_launch_in_conn(
    conn: &Connection,
    session_id: &str,
) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM requests
             WHERE session_id = ?1 AND origin_kind = 'assistant_steward'
         )",
        [session_id],
        |r| r.get(0),
    )?)
}

fn verify_task_workspace_authorization_in_conn(
    conn: &Connection,
    assistant_id: &str,
    project_id: Option<&str>,
    expected_task_fp: Option<&str>,
    allow_general: bool,
    launch_workdir: Option<&Path>,
) -> Result<std::result::Result<(), String>> {
    if let Some(pid) = project_id {
        let is_hidden: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM hidden_projects WHERE project_id = ?1)",
            [pid],
            |r| r.get(0),
        )?;
        if is_hidden {
            return Ok(Err("关联项目已移除，拒绝执行原计划任务".into()));
        }
        let auth_row: Option<(String, String, Option<String>)> = conn
            .query_row(
                "SELECT ap.canonical_path_fingerprint, ap.auth_state, p.path
                 FROM assistant_projects ap
                 LEFT JOIN projects p ON p.id = ap.project_id
                 WHERE ap.assistant_id = ?1 AND ap.project_id = ?2",
                params![assistant_id, pid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        match auth_row {
            None => return Ok(Err("项目授权已被移除，未启动的排队任务已终止".into())),
            Some((_, _, None)) => return Ok(Err("关联项目已删除，未启动的排队任务已终止".into())),
            Some((stored_fp, auth_state, Some(live_path))) => {
                match canonical_path_fingerprint(Path::new(&live_path)) {
                    Err(_) => {
                        let _ = conn.execute(
                            "UPDATE assistant_projects SET auth_state = 'missing_on_disk'
                             WHERE assistant_id = ?1 AND project_id = ?2",
                            params![assistant_id, pid],
                        );
                        return Ok(Err(
                            "项目目录在磁盘上不存在或无法访问，已终止未启动的排队任务".into(),
                        ));
                    }
                    Ok(live_fp) if live_fp != stored_fp => {
                        let _ = conn.execute(
                            "UPDATE assistant_projects SET auth_state = 'invalidated_path_changed'
                             WHERE assistant_id = ?1 AND project_id = ?2",
                            params![assistant_id, pid],
                        );
                        return Ok(Err(
                            "项目目录已变更，原目录计划任务拒绝在新路径执行；请重新确认授权并重新生成计划"
                                .into(),
                        ));
                    }
                    Ok(_) if auth_state != "valid" => {
                        return Ok(Err(format!(
                            "项目授权当前处于失效状态（{auth_state}），已终止未启动的排队任务"
                        )));
                    }
                    Ok(live_fp) if expected_task_fp != Some(live_fp.as_str()) => {
                        return Ok(Err(
                            "项目目录在计划批准后已发生变更，拒绝在新目录执行原计划任务".into(),
                        ));
                    }
                    Ok(live_fp) => {
                        if let Some(workdir) = launch_workdir {
                            let Ok(workdir_fp) = canonical_path_fingerprint(workdir) else {
                                return Ok(Err(
                                    "实际启动工作目录不存在或无法访问，已中止托管任务派发".into(),
                                ));
                            };
                            if workdir_fp != live_fp {
                                return Ok(Err(
                                    "实际启动工作目录与已授权项目目录不一致，已中止托管任务派发"
                                        .into(),
                                ));
                            }
                        }
                    }
                }
            }
        }
    } else if !allow_general {
        return Ok(Err(
            "通用工作区任务权限已关闭，未启动的排队任务已终止".into()
        ));
    }
    Ok(Ok(()))
}

pub(crate) fn verify_session_matches_assistant_worker_config_in_conn(
    conn: &Connection,
    session_id: &str,
    default_worker_agent: &str,
    worker_credential_mode: &str,
    provider_id: &str,
) -> Result<std::result::Result<(), String>> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT data FROM sessions WHERE id = ?1",
            [session_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(raw) = raw else {
        return Ok(Err("关联的托管会话不存在，排队任务已终止".into()));
    };
    let session: continue_protocol::Session = serde_json::from_str(&raw)?;
    if session.agent != default_worker_agent {
        return Ok(Err(format!(
            "助理默认托管执行器已变更为「{default_worker_agent}」，与该排队任务锁定的「{}」会话不兼容；请重新生成计划",
            session.agent
        )));
    }
    match (worker_credential_mode, &session.provider_selection) {
        ("cli", None | Some(ProviderSelection::Cli)) => Ok(Ok(())),
        ("cli", Some(ProviderSelection::Provider { .. })) => Ok(Err(
            "助理已切换为沿用 CLI 凭据，与该排队任务锁定的共享提供商会话不兼容；请重新生成计划"
                .into(),
        )),
        ("shared_provider", None) => Ok(Ok(())),
        (
            "shared_provider",
            Some(ProviderSelection::Provider {
                provider_id: locked_pid,
            }),
        ) if locked_pid == provider_id => Ok(Ok(())),
        ("shared_provider", Some(ProviderSelection::Provider { .. })) => Ok(Err(
            "助理绑定的提供商已变更，与该排队任务锁定的提供商不兼容；请重新生成计划".into(),
        )),
        ("shared_provider", Some(ProviderSelection::Cli)) => Ok(Err(
            "助理已切换为共享提供商凭据，与该排队任务锁定的 CLI 会话不兼容；请重新生成计划".into(),
        )),
        _ => Ok(Err("助理 Worker 凭据模式不兼容，排队任务已终止".into())),
    }
}

fn abort_queued_dependents_in_tx(
    tx: &Connection,
    ts: f64,
    affected_assistants: &mut Vec<String>,
) -> Result<()> {
    loop {
        let blocked: Vec<(String, String)> = {
            let mut stmt = tx.prepare(
                "SELECT t.session_id, t.assistant_id
                 FROM assistant_managed_tasks t
                 LEFT JOIN assistant_managed_tasks dep ON dep.session_id = t.depends_on_session_id
                 WHERE t.status = 'queued'
                   AND t.depends_on_session_id IS NOT NULL
                   AND (dep.session_id IS NULL OR dep.status IN ('failed', 'stopped', 'escalated'))",
            )?;
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        if blocked.is_empty() {
            break;
        }
        for (sid, aid) in blocked {
            tx.execute(
                "UPDATE assistant_managed_tasks
                 SET status = 'stopped',
                     last_verdict = '前置依赖任务未成功完成，已自动中止后续排队任务',
                     updated_at = ?2
                 WHERE session_id = ?1 AND status = 'queued'",
                params![sid, ts],
            )?;
            tx.execute(
                "UPDATE assistants SET state_seq = state_seq + 1, updated_at = ?2 WHERE id = ?1",
                params![aid, ts],
            )?;
            if !affected_assistants.contains(&aid) {
                affected_assistants.push(aid);
            }
        }
    }
    Ok(())
}

/// Apply provenance fencing, dual-path atomic `HumanTakeover`, and bidirectional same-project
/// overlap tainting inside the caller's active SQLite transaction.
pub(crate) fn apply_admission_provenance_in_tx(
    tx: &Connection,
    session_id: &str,
    origin: &SubmissionOrigin,
    is_direct_admission: bool,
    launch_workdir: Option<&Path>,
) -> Result<Vec<String>> {
    let mut affected_assistants = Vec::new();
    let ts = now();

    match origin {
        SubmissionOrigin::AssistantSteward {
            assistant_id,
            expected_epoch,
        } => {
            type StewardRow = (String, String, i64, Option<String>, Option<String>);
            let row: Option<StewardRow> = tx
                .query_row(
                    "SELECT assistant_id, stewardship_mode, stewardship_epoch, project_id, canonical_path_fingerprint
                     FROM assistant_managed_tasks
                     WHERE session_id = ?1",
                    [session_id],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                        ))
                    },
                )
                .optional()?;
            let Some((owner_id, mode, epoch, task_project_id, task_fp)) = row else {
                bail!("目标会话未绑定助理托管记录");
            };
            let epoch_u64 = u64::try_from(epoch.max(0)).unwrap_or(0);
            let has_pending_human_queue: bool = tx.query_row(
                "SELECT EXISTS(
                     SELECT 1 FROM message_queue
                     WHERE session_id = ?1
                       AND origin_kind = 'human_interactive'
                       AND status IN ('pending', 'forwarded')
                 )",
                [session_id],
                |r| r.get(0),
            )?;
            if &owner_id != assistant_id
                || mode != "assistant_managed"
                || (*expected_epoch > 0 && epoch_u64 != *expected_epoch)
                || has_pending_human_queue
            {
                bail!("当前任务已由人工接管（StewardshipLostToHuman），助理自动干预已中止");
            }
            let (asst_status, pause_reason, allow_general, default_agent, cred_mode, prov_id): (
                String,
                Option<String>,
                bool,
                String,
                String,
                String,
            ) = tx
                .query_row(
                    "SELECT status, pause_reason, allow_general_workspace, default_worker_agent, worker_credential_mode, provider_id
                     FROM assistants WHERE id = ?1",
                    [assistant_id],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get::<_, i32>(2)? != 0,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                        ))
                    },
                )
                .optional()?
                .context("关联助理不存在")?;
            if asst_status == "paused" || pause_reason.is_some() {
                bail!("助理当前处于暂停状态，已中止托管任务派发");
            }
            if let Err(reason) = verify_task_workspace_authorization_in_conn(
                tx,
                assistant_id,
                task_project_id.as_deref(),
                task_fp.as_deref(),
                allow_general,
                launch_workdir,
            )? {
                bail!("{reason}");
            }
            if let Err(reason) = verify_session_matches_assistant_worker_config_in_conn(
                tx,
                session_id,
                &default_agent,
                &cred_mode,
                &prov_id,
            )? {
                bail!("{reason}");
            }
        }
        SubmissionOrigin::HumanInteractive => {
            let managed: Option<(String, String, String, Option<String>)> = tx
                .query_row(
                    "SELECT assistant_id, stewardship_mode, status, plan_id
                     FROM assistant_managed_tasks
                     WHERE session_id = ?1",
                    [session_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?;
            if let Some((assistant_id, mode, cur_status, plan_id)) = managed
                && mode == "assistant_managed"
            {
                let unstarted_planned = cur_status == "queued"
                    || (plan_id.is_some()
                        && !has_assistant_steward_launch_in_conn(tx, session_id)?);
                let (next_status, takeover_verdict) = if unstarted_planned {
                    (
                        "stopped",
                        Some("任务启动前已由人工接管会话，原计划目标未自动执行"),
                    )
                } else {
                    (cur_status.as_str(), None)
                };
                tx.execute(
                    "UPDATE assistant_managed_tasks
                     SET stewardship_mode = 'human_takeover',
                         stewardship_epoch = stewardship_epoch + 1,
                         status = ?2,
                         concurrent_overlap = 1,
                         attribution_state = 'shared_or_incomplete',
                         last_verdict = COALESCE(?3, last_verdict),
                         updated_at = ?4
                     WHERE session_id = ?1",
                    params![session_id, next_status, takeover_verdict, ts],
                )?;
                tx.execute(
                    "UPDATE message_queue
                     SET status = 'cancelled'
                     WHERE session_id = ?1
                       AND origin_kind = 'assistant_steward'
                       AND status = 'pending'",
                    [session_id],
                )?;
                tx.execute(
                    "UPDATE assistants
                     SET state_seq = state_seq + 1, updated_at = ?2
                     WHERE id = ?1",
                    params![assistant_id, ts],
                )?;
                affected_assistants.push(assistant_id);
                if unstarted_planned {
                    abort_queued_dependents_in_tx(tx, ts, &mut affected_assistants)?;
                }
            }
        }
        SubmissionOrigin::ScheduledRun { .. }
        | SubmissionOrigin::PeerSession { .. }
        | SubmissionOrigin::LegacyUnknown => {}
    }

    // Human-first bidirectional project write coordination:
    // Human turns and standalone ScheduledTask turns never block on an active Assistant task,
    // and atomically taint any active managed tasks sharing the same canonical project path.
    if is_direct_admission
        && matches!(
            origin,
            SubmissionOrigin::HumanInteractive | SubmissionOrigin::ScheduledRun { .. }
        )
        && let Some((proj_path, proj_kind)) = tx
            .query_row(
                "SELECT p.path, p.kind
                 FROM sessions s
                 JOIN projects p ON p.id = s.project_id
                 WHERE s.id = ?1",
                [session_id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
        && proj_kind == "user"
        && let Ok(fp) = canonical_path_fingerprint(Path::new(&proj_path))
    {
        let mut stmt = tx.prepare(
            "SELECT session_id, assistant_id
             FROM assistant_managed_tasks
             WHERE canonical_path_fingerprint = ?1
               AND session_id <> ?2
               AND status IN ('running', 'waiting_approval', 'reviewing')",
        )?;
        let overlapping = stmt
            .query_map(params![fp, session_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (managed_sid, asst_id) in overlapping {
            tx.execute(
                "UPDATE assistant_managed_tasks
                 SET concurrent_overlap = 1,
                     attribution_state = 'shared_or_incomplete',
                     updated_at = ?2
                 WHERE session_id = ?1",
                params![managed_sid, ts],
            )?;
            tx.execute(
                "UPDATE assistants SET state_seq = state_seq + 1, updated_at = ?2 WHERE id = ?1",
                params![asst_id, ts],
            )?;
            if !affected_assistants.contains(&asst_id) {
                affected_assistants.push(asst_id);
            }
        }
    }

    Ok(affected_assistants)
}

impl Store {
    /// Invalidate `assistant_projects` rows when a `Project` directory path changes.
    pub(crate) fn sync_assistant_project_path_change(
        &self,
        project_id: &str,
        new_path: &str,
    ) -> Result<()> {
        let new_fp = canonical_path_fingerprint(Path::new(new_path))?;
        let ts = now();
        let mut stmt = self.db.prepare(
            "SELECT assistant_id, canonical_path_fingerprint FROM assistant_projects WHERE project_id = ?1",
        )?;
        let rows = stmt
            .query_map([project_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut changed = false;
        for (assistant_id, old_fp) in rows {
            if old_fp != new_fp {
                self.db.execute(
                    "UPDATE assistant_projects
                     SET auth_state = 'invalidated_path_changed'
                     WHERE assistant_id = ?1 AND project_id = ?2",
                    params![assistant_id, project_id],
                )?;
                self.db.execute(
                    "UPDATE assistants SET state_seq = state_seq + 1, updated_at = ?2 WHERE id = ?1",
                    params![assistant_id, ts],
                )?;
                changed = true;
            }
        }
        if changed {
            self.state_hub.bump_assistants();
        }
        Ok(())
    }

    /// Check whether a `requests` or `message_queue` turn was explicitly submitted by an interactive human.
    pub(crate) fn is_human_interactive_turn(
        &self,
        request_id: &str,
        from_queue_event: bool,
    ) -> Result<bool> {
        let req_origin: Option<String> = self
            .db
            .prepare_cached("SELECT origin_kind FROM requests WHERE id = ?1")?
            .query_row([request_id], |r| r.get(0))
            .optional()?;
        if let Some(kind) = req_origin {
            return Ok(kind == "human_interactive");
        }
        if from_queue_event {
            let q_origin: Option<String> = self
                .db
                .prepare_cached("SELECT origin_kind FROM message_queue WHERE request_id = ?1")?
                .query_row([request_id], |r| r.get(0))
                .optional()?;
            return Ok(q_origin.as_deref() == Some("human_interactive"));
        }
        Ok(false)
    }

    pub(crate) fn queued_submission_origin(&self, request_id: &str) -> Result<SubmissionOrigin> {
        let row: Option<(String, Option<String>)> = self
            .db
            .prepare_cached(
                "SELECT origin_kind, origin_actor_id FROM message_queue WHERE request_id = ?1",
            )?
            .query_row([request_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        Ok(match row {
            Some((kind, actor)) => SubmissionOrigin::from_queued_db(&kind, actor),
            None => SubmissionOrigin::LegacyUnknown,
        })
    }

    pub fn has_armed_assistants(&self) -> Result<bool> {
        Ok(self
            .db
            .prepare_cached(
                "SELECT EXISTS(
                     SELECT 1 FROM assistants
                     WHERE status IN ('armed_idle', 'waking', 'waiting_decision', 'awaiting_credentials')
                 )",
            )?
            .query_row([], |r| r.get(0))?)
    }

    pub fn has_waking_assistants(&self) -> Result<bool> {
        Ok(self
            .db
            .prepare_cached("SELECT EXISTS(SELECT 1 FROM assistants WHERE status = 'waking')")?
            .query_row([], |r| r.get(0))?)
    }

    pub fn is_assistant_managed_session(&self, session_id: &str) -> Result<bool> {
        Ok(self
            .db
            .prepare_cached(
                "SELECT EXISTS(
                     SELECT 1 FROM assistant_managed_tasks
                     WHERE session_id = ?1 AND stewardship_mode = 'assistant_managed'
                 )",
            )?
            .query_row([session_id], |r| r.get(0))?)
    }

    pub fn assistant_owner_for_session(
        &self,
        session_id: &str,
    ) -> Result<Option<(String, StewardshipMode)>> {
        let row: Option<(String, String)> = self
            .db
            .prepare_cached(
                "SELECT assistant_id, stewardship_mode FROM assistant_managed_tasks WHERE session_id = ?1",
            )?
            .query_row([session_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        row.map(|(aid, raw)| Ok((aid, enum_from_snake(&raw)?)))
            .transpose()
    }

    pub(crate) fn project_session_stewardship(
        &self,
        session: &mut continue_protocol::Session,
    ) -> Result<()> {
        let row: Option<(String, String, u32)> = self
            .db
            .prepare_cached(
                "SELECT assistant_id, stewardship_mode, acceptance_round
                 FROM assistant_managed_tasks
                 WHERE session_id = ?1",
            )?
            .query_row([&session.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()?;
        if let Some((assistant_id, mode_raw, round)) = row {
            session.assistant_id = Some(assistant_id);
            session.stewardship_mode = Some(enum_from_snake(&mode_raw)?);
            session.acceptance_round = Some(round);
        } else {
            session.assistant_id = None;
            session.stewardship_mode = None;
            session.acceptance_round = None;
        }
        Ok(())
    }

    pub(crate) fn load_session_stewardship_map(
        &self,
    ) -> Result<HashMap<String, (String, StewardshipMode, u32)>> {
        let mut map = HashMap::new();
        let mut stmt = self.db.prepare_cached(
            "SELECT session_id, assistant_id, stewardship_mode, acceptance_round
             FROM assistant_managed_tasks",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, u32>(3)?,
            ))
        })?;
        for row in rows {
            let (sid, aid, mode_raw, round) = row?;
            if let Ok(mode) = enum_from_snake(&mode_raw) {
                map.insert(sid, (aid, mode, round));
            }
        }
        Ok(map)
    }

    fn validate_assistant_config(&self, input: &AssistantConfigInput) -> Result<()> {
        let name = input.name.trim();
        if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
            bail!("助理名称不能为空、超过 80 个字符或包含控制字符");
        }
        if input.provider_id.trim().is_empty() || input.provider_id.len() > 128 {
            bail!("请选择有效的模型提供商");
        }
        if input.interactive_model.trim().is_empty() || input.interactive_model.len() > 256 {
            bail!("请选择助理的主对话与规划模型");
        }
        if input.default_worker_agent.trim().is_empty() || input.default_worker_agent.len() > 64 {
            bail!("请选择默认的任务执行 Agent");
        }
        if input.authorized_projects.is_empty() && !input.allow_general_workspace {
            bail!("请至少授权一个项目，或允许助理创建通用工作区任务");
        }
        if let Some(md) = &input.instructions_markdown
            && md.len() > MAX_INSTRUCTIONS_MD_BYTES
        {
            bail!("助理指令文档不能超过 32 KiB");
        }
        for scope in &input.authorized_projects {
            let project = self.project(&scope.project_id)?;
            if self.project_kind(&project.id)? != WorkspaceKind::Project {
                bail!("只能向助理授权普通用户项目目录");
            }
        }
        Ok(())
    }

    pub fn create_assistant(
        &self,
        state_dir: &Path,
        input: &AssistantConfigInput,
    ) -> Result<AssistantDetailPayload> {
        self.validate_assistant_config(input)?;
        let assistant_id = Uuid::new_v4().to_string();
        let segment_id = Uuid::new_v4().to_string();
        let ts = now();
        let ws_dir = workspaces::assistant_dir(
            state_dir,
            &assistant_id,
            input.instructions_markdown.as_deref(),
        )?;
        let ws_project_id = format!("ws-assistant:{assistant_id}");
        self.ensure_managed_project(
            &ws_project_id,
            input.name.trim(),
            &ws_dir,
            WorkspaceKind::Assistant,
        )?;

        let mut prepared_projects = Vec::with_capacity(input.authorized_projects.len());
        for scope in &input.authorized_projects {
            let proj = self.project(&scope.project_id)?;
            let fp = canonical_path_fingerprint(Path::new(&proj.path))?;
            prepared_projects.push((
                scope.project_id.clone(),
                fp,
                enum_to_snake(&scope.watch_git)?,
                serde_json::to_string(&scope.watch_doc_globs)?,
            ));
        }

        let autonomy_str = enum_to_snake(&input.autonomy_mode)?;
        let protocol_str = enum_to_snake(&input.provider_protocol)?;
        let cred_mode_str = enum_to_snake(&input.worker_credential_mode)?;
        let budget_json = serde_json::to_string(&input.budget_policy)?;
        let patrol_json = input
            .patrol_schedule
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let quiet_json = input
            .quiet_hours
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;

        let tx = self.db.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO assistants(
                 id, name, status, pause_reason, autonomy_mode,
                 provider_id, provider_name, provider_protocol,
                 interactive_model, patrol_model, effort,
                 default_worker_agent, default_worker_permission_mode, worker_credential_mode,
                 allow_general_workspace, lease_state, lease_epoch,
                 budget_policy_json, budget_epoch_at, patrol_schedule_json, timezone, quiet_hours_json,
                 active_segment_id, unread, consecutive_failures, state_seq, last_wake_at,
                 created_at, updated_at
             ) VALUES (
                 ?1, ?2, 'armed_idle', NULL, ?3,
                 ?4, ?5, ?6,
                 ?7, ?8, ?9,
                 ?10, ?11, ?12,
                 ?13, 'unprovisioned', 0,
                 ?14, ?15, ?16, ?17, ?18,
                 ?19, 0, 0, 1, NULL,
                 ?15, ?15
             )",
            params![
                assistant_id,
                input.name.trim(),
                autonomy_str,
                input.provider_id.trim(),
                input.provider_name.trim(),
                protocol_str,
                input.interactive_model.trim(),
                input.patrol_model.as_deref(),
                input.effort.map(Effort::as_str),
                input.default_worker_agent.trim(),
                input.default_worker_permission_mode.as_deref(),
                cred_mode_str,
                i32::from(input.allow_general_workspace),
                budget_json,
                ts,
                patrol_json,
                if input.timezone.trim().is_empty() {
                    "UTC"
                } else {
                    input.timezone.trim()
                },
                quiet_json,
                segment_id,
            ],
        )?;
        tx.execute(
            "INSERT INTO assistant_segments(id, assistant_id, segment_index, status, handoff_json, opened_at, closed_at)
             VALUES (?1, ?2, 0, 'open', NULL, ?3, NULL)",
            params![segment_id, assistant_id, ts],
        )?;
        for (proj_id, fp, watch_git, watch_docs) in prepared_projects {
            tx.execute(
                "INSERT INTO assistant_projects(
                     assistant_id, project_id, canonical_path_fingerprint, auth_state, watch_git_mode, watch_doc_globs_json
                 ) VALUES (?1, ?2, ?3, 'valid', ?4, ?5)",
                params![assistant_id, proj_id, fp, watch_git, watch_docs],
            )?;
        }
        tx.commit()?;
        self.state_hub.bump_assistants();
        self.get_assistant_detail(state_dir, &assistant_id)
    }

    pub fn update_assistant(
        &self,
        state_dir: &Path,
        assistant_id: &str,
        input: &AssistantConfigInput,
    ) -> Result<AssistantDetailPayload> {
        self.validate_assistant_config(input)?;
        // Verify existence first.
        let _ = self.get_assistant_summary(assistant_id)?;
        let ws_dir = workspaces::assistant_dir(
            state_dir,
            assistant_id,
            input.instructions_markdown.as_deref(),
        )?;
        let _ = ws_dir;

        // Preserve existing `auth_state` if project already exists and fingerprint still matches;
        // newly added projects record their current verified fingerprint.
        let existing_fps: HashMap<String, (String, String)> = self
            .db
            .prepare(
                "SELECT project_id, canonical_path_fingerprint, auth_state
                 FROM assistant_projects WHERE assistant_id = ?1",
            )?
            .query_map([assistant_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    (r.get::<_, String>(1)?, r.get::<_, String>(2)?),
                ))
            })?
            .collect::<rusqlite::Result<HashMap<_, _>>>()?;

        let mut next_projects = Vec::with_capacity(input.authorized_projects.len());
        for scope in &input.authorized_projects {
            let proj = self.project(&scope.project_id)?;
            let live_fp = canonical_path_fingerprint(Path::new(&proj.path))?;
            let (stored_fp, auth_state) = match existing_fps.get(&scope.project_id) {
                Some((old_fp, old_state)) if old_fp != &live_fp => {
                    (old_fp.clone(), "invalidated_path_changed".to_owned())
                }
                Some((old_fp, old_state)) => (old_fp.clone(), old_state.clone()),
                None => (live_fp, "valid".to_owned()),
            };
            next_projects.push((
                scope.project_id.clone(),
                stored_fp,
                auth_state,
                enum_to_snake(&scope.watch_git)?,
                serde_json::to_string(&scope.watch_doc_globs)?,
            ));
        }

        let ts = now();
        let autonomy_str = enum_to_snake(&input.autonomy_mode)?;
        let protocol_str = enum_to_snake(&input.provider_protocol)?;
        let cred_mode_str = enum_to_snake(&input.worker_credential_mode)?;
        let budget_json = serde_json::to_string(&input.budget_policy)?;
        let patrol_json = input
            .patrol_schedule
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let quiet_json = input
            .quiet_hours
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;

        let tx = self.db.unchecked_transaction()?;
        tx.execute(
            "UPDATE assistants
             SET name = ?2,
                 autonomy_mode = ?3,
                 provider_id = ?4,
                 provider_name = ?5,
                 provider_protocol = ?6,
                 interactive_model = ?7,
                 patrol_model = ?8,
                 effort = ?9,
                 default_worker_agent = ?10,
                 default_worker_permission_mode = ?11,
                 worker_credential_mode = ?12,
                 allow_general_workspace = ?13,
                 budget_policy_json = ?14,
                 patrol_schedule_json = ?15,
                 timezone = ?16,
                 quiet_hours_json = ?17,
                 state_seq = state_seq + 1,
                 updated_at = ?18
             WHERE id = ?1",
            params![
                assistant_id,
                input.name.trim(),
                autonomy_str,
                input.provider_id.trim(),
                input.provider_name.trim(),
                protocol_str,
                input.interactive_model.trim(),
                input.patrol_model.as_deref(),
                input.effort.map(Effort::as_str),
                input.default_worker_agent.trim(),
                input.default_worker_permission_mode.as_deref(),
                cred_mode_str,
                i32::from(input.allow_general_workspace),
                budget_json,
                patrol_json,
                if input.timezone.trim().is_empty() {
                    "UTC"
                } else {
                    input.timezone.trim()
                },
                quiet_json,
                ts,
            ],
        )?;
        tx.execute(
            "DELETE FROM assistant_projects WHERE assistant_id = ?1",
            [assistant_id],
        )?;
        for (proj_id, fp, auth_state, watch_git, watch_docs) in next_projects {
            tx.execute(
                "INSERT INTO assistant_projects(
                     assistant_id, project_id, canonical_path_fingerprint, auth_state, watch_git_mode, watch_doc_globs_json
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![assistant_id, proj_id, fp, auth_state, watch_git, watch_docs],
            )?;
        }
        tx.commit()?;
        self.abort_incompatible_queued_tasks_for_assistant(assistant_id)?;
        self.state_hub.bump_assistants();
        self.get_assistant_detail(state_dir, assistant_id)
    }

    fn abort_incompatible_queued_tasks_for_assistant(&self, assistant_id: &str) -> Result<()> {
        let row: Option<(bool, String, String, String)> = self
            .db
            .query_row(
                "SELECT allow_general_workspace, default_worker_agent, worker_credential_mode, provider_id
                 FROM assistants WHERE id = ?1",
                [assistant_id],
                |r| {
                    Ok((
                        r.get::<_, i32>(0)? != 0,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                    ))
                },
            )
            .optional()?;
        let Some((allow_general, default_agent, cred_mode, prov_id)) = row else {
            return Ok(());
        };
        let queued: Vec<(String, Option<String>, Option<String>)> = {
            let mut stmt = self.db.prepare(
                "SELECT session_id, project_id, canonical_path_fingerprint
                 FROM assistant_managed_tasks
                 WHERE assistant_id = ?1
                   AND status = 'queued'
                   AND stewardship_mode = 'assistant_managed'
                 ORDER BY created_at ASC, session_id ASC",
            )?;
            stmt.query_map([assistant_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        for (sid, pid_opt, fp_opt) in queued {
            if let Err(reason) = verify_task_workspace_authorization_in_conn(
                &self.db,
                assistant_id,
                pid_opt.as_deref(),
                fp_opt.as_deref(),
                allow_general,
                None,
            )? {
                self.abort_queued_task_and_dependents(&sid, ManagedTaskStatus::Failed, &reason)?;
                continue;
            }
            if let Err(reason) = verify_session_matches_assistant_worker_config_in_conn(
                &self.db,
                &sid,
                &default_agent,
                &cred_mode,
                &prov_id,
            )? {
                self.abort_queued_task_and_dependents(&sid, ManagedTaskStatus::Failed, &reason)?;
            }
        }
        Ok(())
    }

    pub fn reauthorize_assistant_project(
        &self,
        state_dir: &Path,
        assistant_id: &str,
        project_id: &str,
    ) -> Result<AssistantDetailPayload> {
        let proj = self.project(project_id)?;
        let fp = canonical_path_fingerprint(Path::new(&proj.path))?;
        let ts = now();
        let updated = self.db.execute(
            "UPDATE assistant_projects
             SET canonical_path_fingerprint = ?3, auth_state = 'valid'
             WHERE assistant_id = ?1 AND project_id = ?2",
            params![assistant_id, project_id, fp],
        )?;
        anyhow::ensure!(updated == 1, "该助理未绑定此项目");
        self.db.execute(
            "UPDATE assistants SET state_seq = state_seq + 1, updated_at = ?2 WHERE id = ?1",
            params![assistant_id, ts],
        )?;
        self.state_hub.bump_assistants();
        self.get_assistant_detail(state_dir, assistant_id)
    }

    /// Removes `assistant_projects` bindings and aborts queued tasks when a user removes a project from Continue.
    pub(crate) fn revoke_assistant_grants_for_removed_project(
        &self,
        project_id: &str,
    ) -> Result<()> {
        let affected_assistants: Vec<String> = self
            .db
            .prepare("SELECT assistant_id FROM assistant_projects WHERE project_id = ?1")?
            .query_map([project_id], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        self.db.execute(
            "DELETE FROM assistant_projects WHERE project_id = ?1",
            [project_id],
        )?;
        let ts = now();
        for aid in &affected_assistants {
            self.db.execute(
                "UPDATE assistants SET state_seq = state_seq + 1, updated_at = ?2 WHERE id = ?1",
                params![aid, ts],
            )?;
            self.abort_incompatible_queued_tasks_for_assistant(aid)?;
        }
        if !affected_assistants.is_empty() {
            self.state_hub.bump_assistants();
        }
        Ok(())
    }

    /// Re-verify a project's live canonical path fingerprint before any Assistant inspection or dispatch.
    pub fn verify_assistant_project_access(
        &self,
        assistant_id: &str,
        project_id: &str,
    ) -> Result<(continue_protocol::Project, String)> {
        let is_hidden: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM hidden_projects WHERE project_id = ?1)",
            [project_id],
            |r| r.get(0),
        )?;
        if is_hidden {
            bail!("关联项目已被移除，助理无权访问");
        }
        let row: Option<(String, String)> = self
            .db
            .prepare_cached(
                "SELECT canonical_path_fingerprint, auth_state
                 FROM assistant_projects
                 WHERE assistant_id = ?1 AND project_id = ?2",
            )?
            .query_row(params![assistant_id, project_id], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()?;
        let Some((stored_fp, auth_state)) = row else {
            bail!("助理无权访问未授权的项目");
        };
        if auth_state != "valid" {
            bail!("项目目录已变更或失效（{auth_state}），请在助理设置中重新确认授权");
        }
        let proj = self.project(project_id)?;
        let Ok(live_fp) = canonical_path_fingerprint(Path::new(&proj.path)) else {
            let _ = self.db.execute(
                "UPDATE assistant_projects SET auth_state = 'missing_on_disk' WHERE assistant_id = ?1 AND project_id = ?2",
                params![assistant_id, project_id],
            );
            self.state_hub.bump_assistants();
            bail!("项目目录在主机磁盘上不存在或无法访问");
        };
        if live_fp != stored_fp {
            let _ = self.db.execute(
                "UPDATE assistant_projects SET auth_state = 'invalidated_path_changed' WHERE assistant_id = ?1 AND project_id = ?2",
                params![assistant_id, project_id],
            );
            self.state_hub.bump_assistants();
            bail!("项目目录路径已变更，已自动冻结助理对该项目的访问；请重新授权");
        }
        Ok((proj, live_fp))
    }

    pub fn set_assistant_paused(
        &self,
        assistant_id: &str,
        paused: bool,
        pause_reason: Option<&str>,
    ) -> Result<AssistantSummary> {
        let current = self.get_assistant_summary(assistant_id)?;
        if current.status == AssistantStatus::Waking && paused {
            bail!("助理当前正在执行推理轮次，请先停止当前轮次后再暂停");
        }
        let ts = now();
        if paused {
            self.db.execute(
                "UPDATE assistants
                 SET status = 'paused',
                     pause_reason = ?2,
                     state_seq = state_seq + 1,
                     updated_at = ?3
                 WHERE id = ?1",
                params![assistant_id, pause_reason.or(Some("已手动暂停")), ts],
            )?;
        } else {
            let has_open_decision: bool = self.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM assistant_decisions WHERE assistant_id = ?1 AND status = 'pending')",
                [assistant_id],
                |r| r.get(0),
            )?;
            let next_status = if has_open_decision {
                "waiting_decision"
            } else {
                "armed_idle"
            };
            self.db.execute(
                "UPDATE assistants
                 SET status = ?2,
                     pause_reason = NULL,
                     budget_epoch_at = ?3,
                     consecutive_failures = 0,
                     state_seq = state_seq + 1,
                     updated_at = ?3
                 WHERE id = ?1",
                params![assistant_id, next_status, ts],
            )?;
        }
        self.state_hub.bump_assistants();
        self.get_assistant_summary(assistant_id)
    }

    pub fn set_assistant_status(
        &self,
        assistant_id: &str,
        status: AssistantStatus,
        pause_reason: Option<&str>,
        mark_unread: bool,
    ) -> Result<AssistantSummary> {
        let (cur_status, cur_pause_reason, cur_unread): (String, Option<String>, i32) = self
            .db
            .query_row(
                "SELECT status, pause_reason, unread FROM assistants WHERE id = ?1",
                [assistant_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
            .context("助理不存在")?;

        let requested_str = enum_to_snake(&status)?;
        // User-initiated `Paused` state (`status == 'paused'` or persistent `pause_reason IS NOT NULL`,
        // including while a manual user message temporarily places `status` in `Waking`) takes strict
        // precedence over credential or idle transitions; only `set_assistant_paused(false)` clears it.
        if (cur_status == "paused" || cur_pause_reason.is_some())
            && !matches!(status, AssistantStatus::Paused | AssistantStatus::Waking)
        {
            return self.get_assistant_summary(assistant_id);
        }

        let next_pause_reason = if requested_str == "paused" {
            pause_reason
                .map(str::to_owned)
                .or_else(|| cur_pause_reason.clone())
        } else {
            cur_pause_reason.clone()
        };
        let next_unread = if mark_unread { 1 } else { cur_unread };

        // Idempotency guard: avoid redundant writes, `state_seq` churn, and 25ms supervisor wake loops.
        if status != AssistantStatus::Waking
            && requested_str == cur_status
            && next_pause_reason == cur_pause_reason
            && next_unread == cur_unread
        {
            return self.get_assistant_summary(assistant_id);
        }

        let ts = now();
        self.db.execute(
            "UPDATE assistants
             SET status = ?2,
                 pause_reason = ?3,
                 unread = ?4,
                 last_wake_at = CASE WHEN ?2 = 'waking' THEN ?5 ELSE last_wake_at END,
                 state_seq = state_seq + 1,
                 updated_at = ?5
             WHERE id = ?1",
            params![
                assistant_id,
                requested_str,
                next_pause_reason,
                next_unread,
                ts
            ],
        )?;
        self.state_hub.bump_assistants();
        self.get_assistant_summary(assistant_id)
    }

    pub fn mark_assistant_unread(
        &self,
        assistant_id: &str,
        unread: bool,
        expected_last_event_seq: Option<u64>,
    ) -> Result<AssistantSummary> {
        if !unread && let Some(expected) = expected_last_event_seq {
            let latest: i64 = self.db.query_row(
                "SELECT COALESCE(MAX(seq), 0) FROM assistant_events WHERE assistant_id = ?1",
                [assistant_id],
                |r| r.get(0),
            )?;
            if u64::try_from(latest.max(0)).unwrap_or(0) > expected {
                return self.get_assistant_summary(assistant_id);
            }
        }
        let ts = now();
        self.db.execute(
            "UPDATE assistants SET unread = ?2, state_seq = state_seq + 1, updated_at = ?3 WHERE id = ?1",
            params![assistant_id, i32::from(unread), ts],
        )?;
        self.state_hub.bump_assistants();
        self.get_assistant_summary(assistant_id)
    }

    pub fn delete_assistant(&self, state_dir: &Path, assistant_id: &str) -> Result<Vec<String>> {
        let summary = self.get_assistant_summary(assistant_id)?;
        if summary.status == AssistantStatus::Waking {
            bail!("助理正在运行推理轮次，请先停止当前轮次后再删除");
        }
        let managed_sessions: Vec<String> = self
            .db
            .prepare("SELECT session_id FROM assistant_managed_tasks WHERE assistant_id = ?1")?
            .query_map([assistant_id], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let tx = self.db.unchecked_transaction()?;
        tx.execute("DELETE FROM assistants WHERE id = ?1", [assistant_id])?;
        tx.commit()?;
        if let Ok(lease_dir) = workspaces::assistant_private_state_dir(state_dir, assistant_id) {
            let _ = std::fs::remove_file(lease_dir.join("lease.json"));
        }
        self.publish_state_seq();
        self.state_hub.bump_assistants();
        Ok(managed_sessions)
    }

    pub fn grant_assistant_lease_meta(
        &self,
        assistant_id: &str,
    ) -> Result<(u64, AssistantSummary)> {
        let ts = now();
        let updated = self.db.execute(
            "UPDATE assistants
             SET lease_state = 'active',
                 lease_epoch = lease_epoch + 1,
                 status = CASE WHEN status IN ('lease_error', 'awaiting_credentials') THEN 'armed_idle' ELSE status END,
                 state_seq = state_seq + 1,
                 updated_at = ?2
             WHERE id = ?1",
            params![assistant_id, ts],
        )?;
        anyhow::ensure!(updated == 1, "助理不存在");
        self.state_hub.bump_assistants();
        let summary = self.get_assistant_summary(assistant_id)?;
        Ok((summary.lease_epoch, summary))
    }

    pub fn refresh_assistant_lease_meta(
        &self,
        assistant_id: &str,
        expected_lease_epoch: u64,
    ) -> Result<AssistantSummary> {
        let current = self.get_assistant_summary(assistant_id)?;
        if current.lease_state == AssistantLeaseState::Revoked {
            bail!("该助理的离线值守租约已被吊销，禁止后台自动刷新重新激活；请显式重新开启授权");
        }
        if !matches!(
            current.lease_state,
            AssistantLeaseState::Active | AssistantLeaseState::AuthFailed
        ) {
            bail!("该助理尚未开启离线值守租约");
        }
        if current.lease_epoch != expected_lease_epoch {
            bail!("离线租约代数（lease_epoch）已变化，拒绝写入过期凭据");
        }
        let ts = now();
        self.db.execute(
            "UPDATE assistants
             SET lease_state = 'active',
                 status = CASE WHEN status = 'lease_error' THEN 'armed_idle' ELSE status END,
                 state_seq = state_seq + 1,
                 updated_at = ?2
             WHERE id = ?1",
            params![assistant_id, ts],
        )?;
        self.state_hub.bump_assistants();
        self.get_assistant_summary(assistant_id)
    }

    pub fn revoke_assistant_lease_meta(
        &self,
        state_dir: &Path,
        assistant_id: &str,
    ) -> Result<AssistantSummary> {
        let ts = now();
        let updated = self.db.execute(
            "UPDATE assistants
             SET lease_state = 'revoked',
                 lease_epoch = lease_epoch + 1,
                 state_seq = state_seq + 1,
                 updated_at = ?2
             WHERE id = ?1",
            params![assistant_id, ts],
        )?;
        anyhow::ensure!(updated == 1, "助理不存在");
        if let Ok(dir) = workspaces::assistant_private_state_dir(state_dir, assistant_id) {
            let _ = std::fs::remove_file(dir.join("lease.json"));
        }
        self.state_hub.bump_assistants();
        self.get_assistant_summary(assistant_id)
    }

    pub fn list_assistants(&self) -> Result<Vec<AssistantSummary>> {
        let ids: Vec<String> = self
            .db
            .prepare_cached("SELECT id FROM assistants ORDER BY updated_at DESC, id ASC")?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            out.push(self.get_assistant_summary(&id)?);
        }
        Ok(out)
    }

    pub fn get_assistant_summary(&self, assistant_id: &str) -> Result<AssistantSummary> {
        let row = self
            .db
            .prepare_cached(
                "SELECT
                     a.id, a.name, a.status, a.lease_state, a.lease_epoch, a.autonomy_mode,
                     a.provider_id, a.provider_name, a.provider_protocol,
                     a.interactive_model, a.patrol_model,
                     a.default_worker_agent, a.worker_credential_mode,
                     a.unread, a.pause_reason, a.last_wake_at, a.created_at, a.updated_at,
                     (SELECT COUNT(*) FROM assistant_managed_tasks t
                      WHERE t.assistant_id = a.id
                        AND t.stewardship_mode = 'assistant_managed'
                        AND t.status IN ('running', 'reviewing')),
                     (SELECT COUNT(*) FROM assistant_managed_tasks t
                      WHERE t.assistant_id = a.id
                        AND t.stewardship_mode = 'assistant_managed'
                        AND t.status = 'queued'),
                     (SELECT COUNT(*) FROM assistant_decisions d
                      WHERE d.assistant_id = a.id AND d.status = 'pending'),
                     a.allow_general_workspace
                 FROM assistants a
                 WHERE a.id = ?1",
            )?
            .query_row([assistant_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, String>(9)?,
                    r.get::<_, Option<String>>(10)?,
                    r.get::<_, String>(11)?,
                    r.get::<_, String>(12)?,
                    r.get::<_, i32>(13)? != 0,
                    r.get::<_, Option<String>>(14)?,
                    r.get::<_, Option<f64>>(15)?,
                    r.get::<_, f64>(16)?,
                    r.get::<_, f64>(17)?,
                    r.get::<_, u32>(18)?,
                    r.get::<_, u32>(19)?,
                    r.get::<_, u32>(20)?,
                    r.get::<_, i32>(21)? != 0,
                ))
            })
            .optional()?
            .context("助理不存在")?;

        // Reconcile project path validity on read without writing on read-only connections.
        let proj_rows: Vec<(String, String, String, Option<String>)> = self
            .db
            .prepare_cached(
                "SELECT ap.project_id, ap.canonical_path_fingerprint, ap.auth_state, p.path
                 FROM assistant_projects ap
                 LEFT JOIN projects p ON p.id = ap.project_id
                 WHERE ap.assistant_id = ?1
                   AND NOT EXISTS(SELECT 1 FROM hidden_projects hp WHERE hp.project_id = ap.project_id)
                 ORDER BY ap.rowid ASC",
            )?
            .query_map([assistant_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let mut authorized_project_ids = Vec::with_capacity(proj_rows.len());
        let mut invalidated_project_ids = Vec::new();
        for (pid, stored_fp, auth_state, path_opt) in proj_rows {
            let valid = auth_state == "valid"
                && path_opt
                    .as_deref()
                    .and_then(|p| canonical_path_fingerprint(Path::new(p)).ok())
                    .is_some_and(|live_fp| live_fp == stored_fp);
            authorized_project_ids.push(pid.clone());
            if !valid {
                invalidated_project_ids.push(pid);
            }
        }

        Ok(AssistantSummary {
            id: row.0,
            name: row.1,
            status: enum_from_snake(&row.2)?,
            lease_state: enum_from_snake(&row.3)?,
            lease_epoch: u64::try_from(row.4.max(0)).unwrap_or(0),
            autonomy_mode: enum_from_snake(&row.5)?,
            provider_id: row.6,
            provider_name: row.7,
            provider_protocol: enum_from_snake(&row.8)?,
            interactive_model: row.9,
            patrol_model: row.10,
            default_worker_agent: row.11,
            worker_credential_mode: enum_from_snake(&row.12)?,
            allow_general_workspace: row.21,
            authorized_project_ids,
            invalidated_project_ids,
            running_task_count: row.18,
            queued_task_count: row.19,
            waiting_decision_count: row.20,
            unread: row.13,
            pause_reason: row.14,
            last_wake_at: row.15,
            created_at: row.16,
            updated_at: row.17,
        })
    }

    pub fn get_assistant_config(
        &self,
        state_dir: &Path,
        assistant_id: &str,
    ) -> Result<(AssistantConfigInput, String)> {
        let row = self
            .db
            .prepare_cached(
                "SELECT
                     name, allow_general_workspace, provider_id, provider_name, provider_protocol,
                     interactive_model, patrol_model, effort, default_worker_agent,
                     default_worker_permission_mode, worker_credential_mode, autonomy_mode,
                     budget_policy_json, patrol_schedule_json, timezone, quiet_hours_json,
                     active_segment_id
                 FROM assistants WHERE id = ?1",
            )?
            .query_row([assistant_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i32>(1)? != 0,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<String>>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, Option<String>>(9)?,
                    r.get::<_, String>(10)?,
                    r.get::<_, String>(11)?,
                    r.get::<_, String>(12)?,
                    r.get::<_, Option<String>>(13)?,
                    r.get::<_, String>(14)?,
                    r.get::<_, Option<String>>(15)?,
                    r.get::<_, String>(16)?,
                ))
            })
            .optional()?
            .context("助理不存在")?;

        let proj_rows: Vec<(String, String, String, String, String, Option<String>)> = self
            .db
            .prepare_cached(
                "SELECT ap.project_id, ap.canonical_path_fingerprint, ap.auth_state,
                        ap.watch_git_mode, ap.watch_doc_globs_json, p.path
                 FROM assistant_projects ap
                 LEFT JOIN projects p ON p.id = ap.project_id
                 WHERE ap.assistant_id = ?1
                   AND NOT EXISTS(SELECT 1 FROM hidden_projects hp WHERE hp.project_id = ap.project_id)
                 ORDER BY ap.rowid ASC",
            )?
            .query_map([assistant_id], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let mut authorized_projects = Vec::with_capacity(proj_rows.len());
        for (pid, stored_fp, auth_raw, watch_git_raw, globs_raw, path_opt) in proj_rows {
            let mut auth_state: ProjectAuthorizationState = enum_from_snake(&auth_raw)
                .unwrap_or(ProjectAuthorizationState::InvalidatedPathChanged);
            if auth_state == ProjectAuthorizationState::Valid {
                match path_opt
                    .as_deref()
                    .map(|p| canonical_path_fingerprint(Path::new(p)))
                {
                    Some(Ok(live_fp)) if live_fp == stored_fp => {}
                    Some(Ok(_)) => auth_state = ProjectAuthorizationState::InvalidatedPathChanged,
                    _ => auth_state = ProjectAuthorizationState::MissingOnDisk,
                }
            }
            let watch_git: AssistantWatchMode = enum_from_snake(&watch_git_raw).unwrap_or_default();
            let watch_doc_globs: Vec<String> = serde_json::from_str(&globs_raw).unwrap_or_default();
            authorized_projects.push(AssistantProjectScope {
                project_id: pid,
                auth_state,
                watch_git,
                watch_doc_globs,
            });
        }

        let ws_root = workspaces::root_for_state_dir(state_dir)?;
        let ws_dir = ws_root.join("assistants").join(assistant_id);
        let instructions_markdown = std::fs::read_to_string(ws_dir.join("INSTRUCTIONS.md")).ok();

        let effort = row
            .7
            .as_deref()
            .and_then(|s| enum_from_snake::<Effort>(s).ok());
        let provider_protocol: ProviderProtocol = enum_from_snake(&row.4)?;
        let worker_credential_mode: AssistantWorkerCredentialMode = enum_from_snake(&row.10)?;
        let autonomy_mode: AssistantAutonomyMode = enum_from_snake(&row.11)?;
        let budget_policy: AssistantBudgetPolicy = serde_json::from_str(&row.12)?;
        let patrol_schedule: Option<ScheduleSpec> =
            row.13.as_deref().map(serde_json::from_str).transpose()?;
        let quiet_hours: Option<QuietHoursConfig> =
            row.15.as_deref().map(serde_json::from_str).transpose()?;

        Ok((
            AssistantConfigInput {
                name: row.0,
                authorized_projects,
                allow_general_workspace: row.1,
                provider_id: row.2,
                provider_name: row.3,
                provider_protocol,
                interactive_model: row.5,
                patrol_model: row.6,
                effort,
                default_worker_agent: row.8,
                default_worker_permission_mode: row.9,
                worker_credential_mode,
                autonomy_mode,
                budget_policy,
                patrol_schedule,
                timezone: row.14,
                quiet_hours,
                instructions_markdown,
            },
            row.16,
        ))
    }

    pub fn get_assistant_detail(
        &self,
        state_dir: &Path,
        assistant_id: &str,
    ) -> Result<AssistantDetailPayload> {
        let summary = self.get_assistant_summary(assistant_id)?;
        let (config, _) = self.get_assistant_config(state_dir, assistant_id)?;
        let (active_tasks, _) =
            self.list_assistant_tasks(assistant_id, ManagedTaskFilter::Active, Some(32), None)?;
        let pending_decisions = self.list_open_assistant_decisions(assistant_id, 16)?;
        let total_task_count: u32 = self.db.query_row(
            "SELECT COUNT(*) FROM assistant_managed_tasks WHERE assistant_id = ?1",
            [assistant_id],
            |r| r.get(0),
        )?;
        let ws_root = workspaces::root_for_state_dir(state_dir)?;
        let memory_workspace_path = ws_root
            .join("assistants")
            .join(assistant_id)
            .to_string_lossy()
            .into_owned();
        let memory_files = self.list_assistant_note_files(state_dir, assistant_id)?;
        Ok(AssistantDetailPayload {
            summary,
            config,
            active_tasks,
            pending_decisions,
            total_task_count,
            memory_workspace_path,
            memory_files,
        })
    }

    pub fn list_open_assistant_decisions(
        &self,
        assistant_id: &str,
        limit: usize,
    ) -> Result<Vec<AssistantDecisionItem>> {
        let clamped = i64::try_from(limit.min(32)).unwrap_or(16);
        let mut stmt = self.db.prepare_cached(
            "SELECT payload_json
             FROM assistant_decisions
             WHERE assistant_id = ?1 AND status = 'pending'
             ORDER BY created_at ASC
             LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![assistant_id, clamped], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut items = Vec::with_capacity(rows.len());
        let mut total_bytes = 0usize;
        for raw in rows {
            if !items.is_empty()
                && total_bytes.saturating_add(raw.len()) > MAX_DETAIL_DECISIONS_BYTES
            {
                break;
            }
            total_bytes = total_bytes.saturating_add(raw.len());
            items.push(serde_json::from_str(&raw)?);
        }
        Ok(items)
    }

    fn map_managed_task_row(&self, row: &rusqlite::Row<'_>) -> Result<ManagedTaskRecord> {
        let session_id: String = row.get(0)?;
        let assistant_id: String = row.get(1)?;
        let project_id: Option<String> = row.get(2)?;
        let project_name: Option<String> = row.get(3)?;
        let title: String = row.get(4)?;
        let agent: String = row
            .get::<_, Option<String>>(5)?
            .unwrap_or_else(|| "claude".into());
        let done_when: String = row.get(6)?;
        let status_raw: String = row.get(7)?;
        let mode_raw: String = row.get(8)?;
        let epoch_raw: i64 = row.get(9)?;
        let acceptance_round: u32 = row.get(10)?;
        let max_acceptance_rounds: u32 = row.get(11)?;
        let attr_raw: String = row.get(12)?;
        let depends_on_session_id: Option<String> = row.get(13)?;
        let last_verdict: Option<String> = row.get(14)?;
        let created_at: f64 = row.get(15)?;
        let updated_at: f64 = row.get(16)?;
        let latest_turn_diff_json: Option<String> = row.get(17)?;

        let (changed_files, added_lines, removed_lines) = latest_turn_diff_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
            .map(|v| {
                let summary = v
                    .get("changes")
                    .and_then(|c| c.get("summary"))
                    .unwrap_or(&v);
                let files = summary
                    .get("total_files")
                    .and_then(serde_json::Value::as_u64)
                    .map(|n| u32::try_from(n).unwrap_or(u32::MAX))
                    .or_else(|| {
                        summary
                            .get("entries")
                            .and_then(serde_json::Value::as_array)
                            .map(|arr| u32::try_from(arr.len()).unwrap_or(u32::MAX))
                    });
                let added = summary
                    .get("added")
                    .and_then(serde_json::Value::as_u64)
                    .map(|n| u32::try_from(n).unwrap_or(u32::MAX));
                let removed = summary
                    .get("removed")
                    .and_then(serde_json::Value::as_u64)
                    .map(|n| u32::try_from(n).unwrap_or(u32::MAX));
                (files, added, removed)
            })
            .unwrap_or((None, None, None));

        Ok(ManagedTaskRecord {
            session_id,
            assistant_id,
            project_id,
            project_name,
            title: continue_log::clip_utf8(&title, 240),
            agent,
            done_when: continue_log::clip_utf8(&done_when, 512),
            status: enum_from_snake(&status_raw)?,
            stewardship_mode: enum_from_snake(&mode_raw)?,
            stewardship_epoch: u64::try_from(epoch_raw.max(0)).unwrap_or(1),
            acceptance_round,
            max_acceptance_rounds,
            attribution_state: enum_from_snake(&attr_raw).unwrap_or_default(),
            changed_files,
            added_lines,
            removed_lines,
            depends_on_session_id,
            last_verdict: last_verdict.map(|v| continue_log::clip_utf8(&v, 512)),
            created_at,
            updated_at,
        })
    }

    pub fn get_managed_task(&self, session_id: &str) -> Result<ManagedTaskRecord> {
        let mut stmt = self.db.prepare_cached(
            "SELECT
                 t.session_id, t.assistant_id, t.project_id, p.name, t.title,
                 json_extract(s.data, '$.agent'), t.done_when, t.status, t.stewardship_mode,
                 t.stewardship_epoch, t.acceptance_round, t.max_acceptance_rounds,
                 t.attribution_state, t.depends_on_session_id, t.last_verdict,
                 t.created_at, t.updated_at,
                 (SELECT tc.data FROM turn_changes tc
                  WHERE tc.session_id = t.session_id AND tc.data IS NOT NULL
                  ORDER BY tc.rowid DESC LIMIT 1)
             FROM assistant_managed_tasks t
             JOIN sessions s ON s.id = t.session_id
             LEFT JOIN projects p ON p.id = t.project_id
             WHERE t.session_id = ?1",
        )?;
        stmt.query_row([session_id], |r| Ok(self.map_managed_task_row(r)))
            .optional()?
            .context("托管任务不存在")?
    }

    pub fn list_assistant_tasks(
        &self,
        assistant_id: &str,
        filter: ManagedTaskFilter,
        limit: Option<u32>,
        before: Option<&ManagedTaskCursor>,
    ) -> Result<(Vec<ManagedTaskRecord>, Option<ManagedTaskCursor>)> {
        let _ = self.get_assistant_summary(assistant_id)?;
        if let Some(cursor) = before
            && (!cursor.updated_at.is_finite()
                || cursor.updated_at < 0.0
                || cursor.session_id.is_empty()
                || cursor.session_id.len() > 128)
        {
            bail!("托管任务分页游标无效");
        }
        let page_size = usize::try_from(limit.unwrap_or(25).clamp(1, 100)).unwrap_or(25);
        let fetch_limit = i64::try_from(page_size + 1).unwrap_or(26);
        let filter_code = match filter {
            ManagedTaskFilter::All => 0,
            ManagedTaskFilter::Active => 1,
            ManagedTaskFilter::NeedsAttention => 2,
            ManagedTaskFilter::Settled => 3,
        };
        let mut stmt = self.db.prepare_cached(
            "SELECT
                 t.session_id, t.assistant_id, t.project_id, p.name, t.title,
                 json_extract(s.data, '$.agent'), t.done_when, t.status, t.stewardship_mode,
                 t.stewardship_epoch, t.acceptance_round, t.max_acceptance_rounds,
                 t.attribution_state, t.depends_on_session_id, t.last_verdict,
                 t.created_at, t.updated_at,
                 (SELECT tc.data FROM turn_changes tc
                  WHERE tc.session_id = t.session_id AND tc.data IS NOT NULL
                  ORDER BY tc.rowid DESC LIMIT 1)
             FROM assistant_managed_tasks t
             JOIN sessions s ON s.id = t.session_id
             LEFT JOIN projects p ON p.id = t.project_id
             WHERE t.assistant_id = ?1
               AND (
                   ?2 = 0
                   OR (?2 = 1 AND t.status IN ('queued', 'running', 'waiting_approval', 'reviewing'))
                   OR (?2 = 2 AND (t.status IN ('waiting_approval', 'escalated', 'failed') OR t.stewardship_mode = 'human_takeover'))
                   OR (?2 = 3 AND t.status IN ('accepted', 'failed', 'stopped'))
               )
               AND (?3 IS NULL OR t.updated_at < ?3 OR (t.updated_at = ?3 AND t.session_id < ?4))
             ORDER BY t.updated_at DESC, t.session_id DESC
             LIMIT ?5",
        )?;
        let rows = stmt
            .query_map(
                params![
                    assistant_id,
                    filter_code,
                    before.map(|c| c.updated_at),
                    before.map(|c| c.session_id.as_str()),
                    fetch_limit,
                ],
                |r| Ok(self.map_managed_task_row(r)),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let mut tasks = Vec::with_capacity(rows.len());
        for item in rows {
            tasks.push(item?);
        }
        let has_more = tasks.len() > page_size;
        tasks.truncate(page_size);
        let next = has_more.then(|| {
            let last = tasks.last().expect("full task page");
            ManagedTaskCursor {
                updated_at: last.updated_at,
                session_id: last.session_id.clone(),
            }
        });
        Ok((tasks, next))
    }

    pub(crate) fn append_assistant_event_raw(
        &self,
        assistant_id: &str,
        segment_id: &str,
        turn_id: Option<&str>,
        event: &AssistantEventKind,
    ) -> Result<AssistantEvent> {
        let ts = now();
        let bounded = bounded_assistant_event_kind(event.clone());
        let payload_json = serde_json::to_string(&bounded)?;
        let kind = serde_json::from_str::<serde_json::Value>(&payload_json)?
            .get("kind")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("unknown")
            .to_owned();
        self.db.execute(
            "INSERT INTO assistant_events(assistant_id, segment_id, turn_id, at, kind, payload_json, blob_hash)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL)",
            params![assistant_id, segment_id, turn_id, ts, kind, payload_json],
        )?;
        let seq = u64::try_from(self.db.last_insert_rowid().max(1)).unwrap_or(1);
        self.db.execute(
            "UPDATE assistants SET state_seq = state_seq + 1, updated_at = ?2 WHERE id = ?1",
            params![assistant_id, ts],
        )?;
        self.state_hub.bump_assistants();
        Ok(AssistantEvent {
            seq,
            assistant_id: assistant_id.to_owned(),
            segment_id: segment_id.to_owned(),
            at: ts,
            event: bounded,
        })
    }

    pub fn append_assistant_event(
        &self,
        assistant_id: &str,
        turn_id: Option<&str>,
        event: &AssistantEventKind,
    ) -> Result<AssistantEvent> {
        let segment_id: String = self
            .db
            .prepare_cached("SELECT active_segment_id FROM assistants WHERE id = ?1")?
            .query_row([assistant_id], |r| r.get(0))
            .optional()?
            .context("助理不存在")?;
        self.append_assistant_event_raw(assistant_id, &segment_id, turn_id, event)
    }

    pub fn assistant_user_message_already_accepted(
        &self,
        assistant_id: &str,
        request_id: &str,
    ) -> Result<bool> {
        Ok(self
            .db
            .prepare_cached(
                "SELECT EXISTS(
                     SELECT 1 FROM assistant_events
                     WHERE assistant_id = ?1
                       AND kind = 'user_message'
                       AND json_extract(payload_json, '$.request_id') = ?2
                 )",
            )?
            .query_row(params![assistant_id, request_id], |r| r.get(0))?)
    }

    /// Look up the original user message body by `(assistant_id, request_id)` directly from
    /// `assistant_events`, independent of the 48-event prompt history window or segment rotations.
    pub fn assistant_user_message_text(
        &self,
        assistant_id: &str,
        request_id: &str,
    ) -> Result<Option<String>> {
        let raw: Option<String> = self
            .db
            .prepare_cached(
                "SELECT payload_json
                 FROM assistant_events
                 WHERE assistant_id = ?1
                   AND kind = 'user_message'
                   AND json_extract(payload_json, '$.request_id') = ?2
                 ORDER BY seq DESC
                 LIMIT 1",
            )?
            .query_row(params![assistant_id, request_id], |r| r.get(0))
            .optional()?;
        let Some(raw) = raw else {
            return Ok(None);
        };
        match serde_json::from_str::<AssistantEventKind>(&raw)? {
            AssistantEventKind::UserMessage { text, .. } => Ok(Some(text)),
            _ => Ok(None),
        }
    }

    pub fn assistant_history(
        &self,
        assistant_id: &str,
        before_seq: Option<u64>,
        limit: Option<u32>,
    ) -> Result<(AssistantSummary, Vec<AssistantEvent>, bool)> {
        let summary = self.get_assistant_summary(assistant_id)?;
        let clamped = usize::try_from(limit.unwrap_or(24).clamp(1, 64)).unwrap_or(24);
        let fetch_limit = i64::try_from(clamped + 1).unwrap_or(25);
        let before_i64 = before_seq.map(|s| i64::try_from(s).unwrap_or(i64::MAX));
        let mut stmt = self.db.prepare_cached(
            "SELECT seq, segment_id, at, payload_json
             FROM assistant_events
             WHERE assistant_id = ?1
               AND (?2 IS NULL OR seq < ?2)
             ORDER BY seq DESC
             LIMIT ?3",
        )?;
        let rows = stmt
            .query_map(params![assistant_id, before_i64, fetch_limit], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, f64>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut has_more = rows.len() > clamped;
        let mut events = Vec::with_capacity(rows.len().min(clamped));
        let mut page_bytes = 0usize;
        for (idx, (seq, segment_id, at, raw)) in rows.into_iter().take(clamped).enumerate() {
            let parsed = bounded_assistant_event_kind(serde_json::from_str(&raw)?);
            let ev = AssistantEvent {
                seq: u64::try_from(seq.max(0)).unwrap_or(0),
                assistant_id: assistant_id.to_owned(),
                segment_id,
                at,
                event: parsed,
            };
            let wire_len = serde_json::to_vec(&ev)?.len() + 8;
            if idx > 0 && page_bytes.saturating_add(wire_len) > ASSISTANT_EVENTS_PAGE_MAX_BYTES {
                has_more = true;
                break;
            }
            page_bytes = page_bytes.saturating_add(wire_len);
            events.push(ev);
        }
        events.reverse();
        Ok((summary, events, has_more))
    }

    pub fn assistant_events_after(
        &self,
        assistant_id: &str,
        after_seq: u64,
        limit: usize,
    ) -> Result<(AssistantSummary, Vec<AssistantEvent>, bool)> {
        let summary = self.get_assistant_summary(assistant_id)?;
        let clamped = limit.clamp(1, 128);
        let fetch_limit = i64::try_from(clamped + 1).unwrap_or(65);
        let after_i64 = i64::try_from(after_seq).unwrap_or(i64::MAX);
        let mut stmt = self.db.prepare_cached(
            "SELECT seq, segment_id, at, payload_json
             FROM assistant_events
             WHERE assistant_id = ?1 AND seq > ?2
             ORDER BY seq ASC
             LIMIT ?3",
        )?;
        let rows = stmt
            .query_map(params![assistant_id, after_i64, fetch_limit], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, f64>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut has_more = rows.len() > clamped;
        let mut events = Vec::with_capacity(rows.len().min(clamped));
        let mut page_bytes = 0usize;
        for (idx, (seq, segment_id, at, raw)) in rows.into_iter().take(clamped).enumerate() {
            let parsed = bounded_assistant_event_kind(serde_json::from_str(&raw)?);
            let ev = AssistantEvent {
                seq: u64::try_from(seq.max(0)).unwrap_or(0),
                assistant_id: assistant_id.to_owned(),
                segment_id,
                at,
                event: parsed,
            };
            let wire_len = serde_json::to_vec(&ev)?.len() + 8;
            if idx > 0 && page_bytes.saturating_add(wire_len) > ASSISTANT_EVENTS_PAGE_MAX_BYTES {
                has_more = true;
                break;
            }
            page_bytes = page_bytes.saturating_add(wire_len);
            events.push(ev);
        }
        Ok((summary, events, has_more))
    }

    pub fn active_segment_events_for_prompt(
        &self,
        assistant_id: &str,
        max_events: usize,
    ) -> Result<(Option<String>, Vec<AssistantEvent>)> {
        self.active_segment_history_for_prompt(assistant_id, max_events, None)
    }

    /// Reads up to `max_events` historical events in `active_segment_id` while excluding both the
    /// active turn's triggering `UserMessage` (fetched independently by `request_id`) and any
    /// unstarted future `UserMessage` rows still waiting in the serial wake queue.
    pub fn active_segment_history_for_prompt(
        &self,
        assistant_id: &str,
        max_events: usize,
        active_user_req_id: Option<&str>,
    ) -> Result<(Option<String>, Vec<AssistantEvent>)> {
        let (segment_id, handoff_json): (String, Option<String>) = self
            .db
            .query_row(
                "SELECT a.active_segment_id, s.handoff_json
                 FROM assistants a
                 LEFT JOIN assistant_segments s ON s.id = a.active_segment_id
                 WHERE a.id = ?1",
                [assistant_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .context("助理不存在")?;
        let target_len = max_events.clamp(1, 200);
        let mut stmt = self.db.prepare_cached(
            "SELECT seq, at, payload_json
             FROM assistant_events
             WHERE assistant_id = ?1 AND segment_id = ?2
             ORDER BY seq DESC",
        )?;
        let rows = stmt.query_map(params![assistant_id, segment_id], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, f64>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;
        let mut started_user_reqs: HashSet<String> = HashSet::new();
        let mut events = Vec::with_capacity(target_len);
        for row in rows {
            let (seq, at, raw) = row?;
            let parsed: AssistantEventKind = serde_json::from_str(&raw)?;
            if let AssistantEventKind::WakeStarted {
                source:
                    AssistantWakeSource::UserMessage { request_id }
                    | AssistantWakeSource::ManualPatrol {
                        request_id: Some(request_id),
                    },
                ..
            } = &parsed
            {
                started_user_reqs.insert(request_id.clone());
            }
            if let AssistantEventKind::UserMessage { request_id, .. } = &parsed
                && (active_user_req_id == Some(request_id.as_str())
                    || !started_user_reqs.contains(request_id))
            {
                continue;
            }
            events.push(AssistantEvent {
                seq: u64::try_from(seq.max(0)).unwrap_or(0),
                assistant_id: assistant_id.to_owned(),
                segment_id: segment_id.clone(),
                at,
                event: parsed,
            });
            if events.len() >= target_len {
                break;
            }
        }
        events.reverse();
        Ok((handoff_json, events))
    }

    pub fn record_task_plan_decision(
        &self,
        assistant_id: &str,
        turn_id: &str,
        title: &str,
        items: Vec<ProposedTaskItem>,
    ) -> Result<AssistantDecisionItem> {
        if items.is_empty() || items.len() > 8 {
            bail!("单次任务计划必须包含 1 至 8 个子任务");
        }
        let trimmed_plan_title = title.trim();
        if trimmed_plan_title.is_empty() || trimmed_plan_title.len() > 240 {
            bail!("任务计划标题不能为空且不能超过 240 字节");
        }
        let (allow_general, default_agent, cur_status, cur_pause_reason, segment_id): (
            bool,
            String,
            String,
            Option<String>,
            String,
        ) = self.db.query_row(
            "SELECT allow_general_workspace, default_worker_agent, status, pause_reason, active_segment_id
             FROM assistants WHERE id = ?1",
            [assistant_id],
            |r| {
                Ok((
                    r.get::<_, i32>(0)? != 0,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, String>(4)?,
                ))
            },
        )?;
        let mut normalized_items = Vec::with_capacity(items.len());
        for mut item in items {
            item.item_id = item.item_id.trim().to_owned();
            if item.item_id.is_empty() || item.item_id.len() > 64 {
                bail!("计划子任务 item_id 不能为空且不能超过 64 字节");
            }
            if let Some(pid) = item.project_id.as_deref() {
                let (proj, _) = self.verify_assistant_project_access(assistant_id, pid)?;
                item.project_name = Some(proj.name);
            } else if !allow_general {
                bail!("该助理未开启通用工作区任务权限，每个子任务必须指定已授权的项目");
            }
            let item_agent = item.agent.trim();
            if !item_agent.is_empty() && item_agent != default_agent {
                bail!(
                    "当前助理绑定的默认托管执行器为「{default_agent}」，子任务不允许跨执行器指定「{item_agent}」"
                );
            }
            item.agent = default_agent.clone();
            item.title = item.title.trim().to_owned();
            item.goal_prompt = item.goal_prompt.trim().to_owned();
            item.done_when = item.done_when.trim().to_owned();
            if item.title.is_empty() || item.goal_prompt.is_empty() {
                bail!("任务计划标题与执行提示词不能为空");
            }
            if item.title.len() > 240
                || item.goal_prompt.len() > 16 * 1024
                || item.done_when.len() > 4 * 1024
            {
                bail!("子任务字段超出协议上限（标题 ≤ 240B，执行提示词 ≤ 16KiB，验收条件 ≤ 4KiB）");
            }
            item.depends_on_item_id = item
                .depends_on_item_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            normalized_items.push(item);
        }

        validate_task_plan_dag(&normalized_items)?;

        let decision_id = Uuid::new_v4().to_string();
        let decision = AssistantDecisionItem::TaskPlan {
            decision_id: decision_id.clone(),
            title: trimmed_plan_title.to_owned(),
            items: normalized_items,
        };
        let payload_json = serde_json::to_string(&decision)?;
        if payload_json.len() > MAX_SINGLE_DECISION_BYTES {
            bail!("单次任务计划体积超过 64 KiB 上限，请精简提示词后重试");
        }
        let next_status = if cur_status == "paused" || cur_pause_reason.is_some() {
            "paused"
        } else if cur_status == "waking" {
            "waking"
        } else {
            "waiting_decision"
        };
        let ts = now();
        let tx = self.db.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO assistant_decisions(id, assistant_id, kind, status, payload_json, resolution_json, created_at, resolved_at)
             VALUES (?1, ?2, 'task_plan', 'pending', ?3, NULL, ?4, NULL)",
            params![decision_id, assistant_id, payload_json, ts],
        )?;
        tx.execute(
            "UPDATE assistants
             SET status = ?2,
                 unread = 1,
                 state_seq = state_seq + 1,
                 updated_at = ?3
             WHERE id = ?1",
            params![assistant_id, next_status, ts],
        )?;
        tx.commit()?;
        self.append_assistant_event_raw(
            assistant_id,
            &segment_id,
            Some(turn_id),
            &AssistantEventKind::DecisionRequested {
                decision: Box::new(decision.clone()),
            },
        )?;
        Ok(decision)
    }

    /// Atomically resolve a `TaskPlan` decision and create the approved Worker `Session` + `assistant_managed_tasks` rows.
    pub fn decide_assistant_plan_atomic(
        &self,
        state_dir: &Path,
        assistant_id: &str,
        decision_id: &str,
        approved: bool,
        approved_launches: &[ApprovedPlanTaskLaunch],
    ) -> Result<Vec<ManagedTaskRecord>> {
        let (kind, status, payload_json): (String, String, String) = self
            .db
            .query_row(
                "SELECT kind, status, payload_json
                 FROM assistant_decisions
                 WHERE id = ?1 AND assistant_id = ?2",
                params![decision_id, assistant_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
            .context("待确认的计划不存在")?;
        if status != "pending" {
            bail!("该计划已处理，请勿重复提交");
        }
        if kind != "task_plan" {
            bail!("不支持的计划决策类型：{kind}");
        }
        let AssistantDecisionItem::TaskPlan { items, .. } =
            serde_json::from_str::<AssistantDecisionItem>(&payload_json)?
        else {
            bail!("计划数据结构无效");
        };

        let (cfg, segment_id) = self.get_assistant_config(state_dir, assistant_id)?;
        let ts = now();

        if !approved || approved_launches.is_empty() {
            let tx = self.db.unchecked_transaction()?;
            tx.execute(
                "UPDATE assistant_decisions
                 SET status = 'rejected',
                     resolution_json = ?2,
                     resolved_at = ?3
                 WHERE id = ?1",
                params![
                    decision_id,
                    serde_json::json!({"approved": false}).to_string(),
                    ts
                ],
            )?;
            let still_waiting: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM assistant_decisions WHERE assistant_id = ?1 AND status = 'pending')",
                [assistant_id],
                |r| r.get(0),
            )?;
            tx.execute(
                "UPDATE assistants
                 SET status = CASE
                         WHEN status = 'paused' OR pause_reason IS NOT NULL THEN 'paused'
                         WHEN status = 'waking' THEN 'waking'
                         WHEN ?2 = 1 THEN 'waiting_decision'
                         ELSE 'armed_idle'
                     END,
                     state_seq = state_seq + 1,
                     updated_at = ?3
                 WHERE id = ?1",
                params![assistant_id, i32::from(still_waiting), ts],
            )?;
            tx.commit()?;
            self.append_assistant_event_raw(
                assistant_id,
                &segment_id,
                None,
                &AssistantEventKind::DecisionResolved {
                    decision_id: decision_id.to_owned(),
                    approved: false,
                    resolution: "已取消该任务计划".into(),
                },
            )?;
            return Ok(Vec::new());
        }

        // Pre-verify dependency graph, selected item completeness, worker agent consistency,
        // and target project authorizations before opening the write tx.
        validate_task_plan_dag(&items)?;
        let known_item_ids: HashSet<&str> = items.iter().map(|i| i.item_id.as_str()).collect();
        let mut launch_by_item: HashMap<&str, Uuid> = HashMap::new();
        for launch in approved_launches {
            let item_key = launch.item_id.as_str();
            if !known_item_ids.contains(item_key) {
                bail!("批准列表中包含未知的计划子任务 ID：{item_key}");
            }
            let parsed = Uuid::parse_str(launch.session_id.trim())
                .context("批准任务的会话 ID 必须是有效的 UUID")?;
            if launch_by_item.insert(item_key, parsed).is_some() {
                bail!("计划子任务 ID 重复");
            }
        }

        for item in &items {
            if launch_by_item.contains_key(item.item_id.as_str()) {
                let item_agent = item.agent.trim();
                if !item_agent.is_empty() && item_agent != cfg.default_worker_agent {
                    bail!(
                        "助理的默认托管执行器已变更为「{}」，原计划子任务「{}」面向「{item_agent}」，请让助理重新生成计划",
                        cfg.default_worker_agent,
                        item.title
                    );
                }
                if let Some(dep_id) = item.depends_on_item_id.as_deref()
                    && !launch_by_item.contains_key(dep_id)
                {
                    bail!(
                        "所选子任务「{}」依赖前置任务「{dep_id}」，不能跳过前置依赖单独执行；请同时勾选前置任务或微调计划",
                        item.title
                    );
                }
            }
        }

        let mut selected_items = Vec::new();
        for item in &items {
            if let Some(session_uuid) = launch_by_item.get(item.item_id.as_str()).copied() {
                let (effective_project_id, fp_opt) = if let Some(pid) = item.project_id.as_deref() {
                    let (_, fp) = self.verify_assistant_project_access(assistant_id, pid)?;
                    (pid.to_owned(), Some(fp))
                } else {
                    if !cfg.allow_general_workspace {
                        bail!("该助理未开启通用工作区任务权限");
                    }
                    let sid_str = session_uuid.to_string();
                    let dir = workspaces::session_dir(state_dir, &sid_str)?;
                    let ws_pid = format!("ws-session:{sid_str}");
                    self.ensure_managed_project(&ws_pid, "通用", &dir, WorkspaceKind::General)?;
                    (ws_pid, None)
                };
                selected_items.push((item.clone(), session_uuid, effective_project_id, fp_opt));
            }
        }
        if selected_items.is_empty() {
            bail!("未匹配到任何已勾选的计划任务");
        }

        let session_id_by_item: HashMap<String, String> = selected_items
            .iter()
            .map(|(it, uuid, _, _)| (it.item_id.clone(), uuid.to_string()))
            .collect();

        let (provider_selection, provider_name) = match cfg.worker_credential_mode {
            AssistantWorkerCredentialMode::Cli => (Some(ProviderSelection::Cli), None),
            AssistantWorkerCredentialMode::SharedProvider => (
                Some(ProviderSelection::Provider {
                    provider_id: cfg.provider_id.clone(),
                }),
                Some(cfg.provider_name.clone()),
            ),
        };

        let tx = self.db.unchecked_transaction()?;
        tx.execute(
            "UPDATE assistant_decisions
             SET status = 'approved',
                 resolution_json = ?2,
                 resolved_at = ?3
             WHERE id = ?1",
            params![decision_id, serde_json::to_string(&approved_launches)?, ts],
        )?;

        let mut created_sids = Vec::with_capacity(selected_items.len());
        for (ordinal, (item, session_uuid, effective_project_id, fp_opt)) in
            selected_items.into_iter().enumerate()
        {
            let sid_str = session_uuid.to_string();
            let proj = self.project(&effective_project_id)?;
            let kind = self.project_kind(&effective_project_id)?;
            let workspace_kind = (kind != WorkspaceKind::Project).then_some(kind);
            let workspace_path = (kind != WorkspaceKind::Project).then_some(proj.path);
            let agent = cfg.default_worker_agent.clone();
            let session = continue_protocol::Session {
                id: sid_str.clone(),
                project_id: effective_project_id.clone(),
                title: item.title.trim().chars().take(80).collect(),
                agent,
                native_id: None,
                model: None,
                effort: cfg.effort,
                permission_mode: cfg.default_worker_permission_mode.clone(),
                provider_selection: provider_selection.clone(),
                provider_name: provider_name.clone(),
                status: continue_protocol::Status::Ready,
                created_at: ts + (ordinal as f64),
                custom_title: true,
                title_requested: true,
                pinned_at: None,
                unread: false,
                archived: false,
                parent_session_id: None,
                side_chat_status: None,
                agent_session_open: None,
                agent_session_busy: None,
                side_write_pending: None,
                agent_close_pending: None,
                agent_closed_by_confirmation: None,
                idle_ms: None,
                workspace_kind,
                workspace_path,
                scheduled_task_id: None,
                scheduled_run_id: None,
                assistant_id: None,
                stewardship_mode: None,
                acceptance_round: None,
            };
            tx.execute(
                "INSERT INTO sessions(id, project_id, data) VALUES (?1, ?2, ?3)",
                params![
                    session.id,
                    session.project_id,
                    serde_json::to_string(&session)?
                ],
            )?;

            let dep_sid = match item.depends_on_item_id.as_deref() {
                Some(dep_item) => Some(
                    session_id_by_item
                        .get(dep_item)
                        .cloned()
                        .with_context(|| format!("缺失前置依赖任务「{dep_item}」"))?,
                ),
                None => None,
            };
            let user_project_id = (kind == WorkspaceKind::Project).then_some(effective_project_id);
            tx.execute(
                "INSERT INTO assistant_managed_tasks(
                     session_id, assistant_id, project_id, canonical_path_fingerprint,
                     plan_id, ordinal, depends_on_session_id, title, goal_prompt, done_when,
                     status, stewardship_mode, stewardship_epoch, acceptance_round,
                     max_acceptance_rounds, attribution_state, concurrent_overlap,
                     last_verdict, created_at, updated_at
                 ) VALUES (
                     ?1, ?2, ?3, ?4,
                     ?5, ?6, ?7, ?8, ?9, ?10,
                     'queued', 'assistant_managed', 1, 0,
                     2, 'pending', 0,
                     NULL, ?11, ?11
                 )",
                params![
                    sid_str,
                    assistant_id,
                    user_project_id,
                    fp_opt,
                    decision_id,
                    i64::try_from(ordinal).unwrap_or(0),
                    dep_sid,
                    item.title.trim(),
                    item.goal_prompt.trim(),
                    item.done_when.trim(),
                    ts + (ordinal as f64),
                ],
            )?;
            created_sids.push(sid_str);
        }

        let still_waiting: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM assistant_decisions WHERE assistant_id = ?1 AND status = 'pending')",
            [assistant_id],
            |r| r.get(0),
        )?;
        tx.execute(
            "UPDATE assistants
             SET status = CASE
                     WHEN status = 'paused' OR pause_reason IS NOT NULL THEN 'paused'
                     WHEN status = 'waking' THEN 'waking'
                     WHEN ?2 = 1 THEN 'waiting_decision'
                     ELSE 'armed_idle'
                 END,
                 state_seq = state_seq + 1,
                 updated_at = ?3
             WHERE id = ?1",
            params![assistant_id, i32::from(still_waiting), ts],
        )?;
        tx.commit()?;

        self.append_assistant_event_raw(
            assistant_id,
            &segment_id,
            None,
            &AssistantEventKind::DecisionResolved {
                decision_id: decision_id.to_owned(),
                approved: true,
                resolution: format!("已批准并创建 {} 项托管任务", created_sids.len()),
            },
        )?;

        let mut records = Vec::with_capacity(created_sids.len());
        for sid in &created_sids {
            let rec = self.get_managed_task(sid)?;
            self.append_assistant_event_raw(
                assistant_id,
                &segment_id,
                None,
                &AssistantEventKind::ManagedTaskCard {
                    task: Box::new(rec.clone()),
                },
            )?;
            records.push(rec);
        }
        self.publish_state_seq();
        self.state_hub.bump_assistants();
        Ok(records)
    }

    /// Pre-evaluate a `Queued` managed task before resolving credentials so `Paused` assistants,
    /// revoked/rebound projects, failed upstream dependencies, and busy project locks are handled
    /// cleanly without false `AwaitingCredentials` transitions or tight DB write loops.
    pub(crate) fn evaluate_queued_managed_task_readiness(
        &self,
        session_id: &str,
    ) -> Result<QueuedTaskReadiness> {
        type Row = (
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            String,
            String,
            f64,
        );
        let row: Option<Row> = self
            .db
            .query_row(
                "SELECT assistant_id, project_id, canonical_path_fingerprint,
                        depends_on_session_id, status, stewardship_mode, created_at
                 FROM assistant_managed_tasks
                 WHERE session_id = ?1",
                [session_id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                    ))
                },
            )
            .optional()?;
        let Some((assistant_id, project_id, fp_opt, dep_opt, status, mode, created_at)) = row
        else {
            return Ok(QueuedTaskReadiness::NotRunnable);
        };
        if status != "queued" || mode != "assistant_managed" {
            return Ok(QueuedTaskReadiness::NotRunnable);
        }

        let (asst_status, pause_reason, allow_general, default_agent, cred_mode, prov_id): (
            String,
            Option<String>,
            bool,
            String,
            String,
            String,
        ) = self.db.query_row(
            "SELECT status, pause_reason, allow_general_workspace, default_worker_agent, worker_credential_mode, provider_id
             FROM assistants WHERE id = ?1",
            [&assistant_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get::<_, i32>(2)? != 0,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            },
        )?;
        if asst_status == "paused" || pause_reason.is_some() {
            return Ok(QueuedTaskReadiness::Blocked);
        }

        if let Some(dep_sid) = dep_opt.as_deref() {
            let dep_status: Option<String> = self
                .db
                .query_row(
                    "SELECT status FROM assistant_managed_tasks WHERE session_id = ?1",
                    [dep_sid],
                    |r| r.get(0),
                )
                .optional()?;
            match dep_status.as_deref() {
                Some("accepted") => {}
                Some("failed" | "stopped" | "escalated") | None => {
                    self.abort_queued_task_and_dependents(
                        session_id,
                        ManagedTaskStatus::Stopped,
                        "前置依赖任务未成功完成，已自动中止后续排队任务",
                    )?;
                    return Ok(QueuedTaskReadiness::Aborted);
                }
                _ => return Ok(QueuedTaskReadiness::Blocked),
            }
        }

        // Re-verify live workspace authorization, original plan path fingerprint, and locked session compatibility.
        if let Err(reason) = verify_task_workspace_authorization_in_conn(
            &self.db,
            &assistant_id,
            project_id.as_deref(),
            fp_opt.as_deref(),
            allow_general,
            None,
        )? {
            self.state_hub.bump_assistants();
            self.abort_queued_task_and_dependents(session_id, ManagedTaskStatus::Failed, &reason)?;
            return Ok(QueuedTaskReadiness::Aborted);
        }
        if let Err(reason) = verify_session_matches_assistant_worker_config_in_conn(
            &self.db,
            session_id,
            &default_agent,
            &cred_mode,
            &prov_id,
        )? {
            self.abort_queued_task_and_dependents(session_id, ManagedTaskStatus::Failed, &reason)?;
            return Ok(QueuedTaskReadiness::Aborted);
        }

        let active_for_assistant: u32 = self.db.query_row(
            "SELECT COUNT(*) FROM assistant_managed_tasks
             WHERE assistant_id = ?1
               AND stewardship_mode = 'assistant_managed'
               AND status IN ('running', 'waiting_approval', 'reviewing')",
            [&assistant_id],
            |r| r.get(0),
        )?;
        if active_for_assistant >= 4 {
            return Ok(QueuedTaskReadiness::Blocked);
        }

        if let Some(fp) = fp_opt.as_deref()
            && !self.is_project_fingerprint_available_for_queued_task(
                &self.db, fp, session_id, created_at,
            )?
        {
            return Ok(QueuedTaskReadiness::Blocked);
        }

        Ok(QueuedTaskReadiness::Ready { assistant_id })
    }

    fn is_project_fingerprint_available_for_queued_task(
        &self,
        conn: &Connection,
        fp: &str,
        session_id: &str,
        created_at: f64,
    ) -> Result<bool> {
        let mut proj_stmt = conn.prepare(
            "SELECT p.id, p.path
             FROM projects p
             WHERE p.kind = 'user'
               AND NOT EXISTS(SELECT 1 FROM hidden_projects hp WHERE hp.project_id = p.id)",
        )?;
        let matching_project_ids: Vec<String> = proj_stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .filter_map(|res| {
                let (pid, ppath) = res.ok()?;
                (canonical_path_fingerprint(Path::new(&ppath))
                    .ok()
                    .as_deref()
                    == Some(fp))
                .then_some(pid)
            })
            .collect();
        for pid in &matching_project_ids {
            let busy_in_proj: bool = conn.query_row(
                "SELECT EXISTS(
                     SELECT 1 FROM sessions
                     WHERE project_id = ?1
                       AND id <> ?2
                       AND json_extract(data, '$.status') IN ('running', 'waiting')
                 )",
                params![pid, session_id],
                |r| r.get(0),
            )?;
            if busy_in_proj {
                return Ok(false);
            }
        }
        let active_managed_on_path: bool = conn.query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM assistant_managed_tasks
                 WHERE canonical_path_fingerprint = ?1
                   AND session_id <> ?2
                   AND stewardship_mode = 'assistant_managed'
                   AND status IN ('running', 'waiting_approval', 'reviewing')
             )",
            params![fp, session_id],
            |r| r.get(0),
        )?;
        if active_managed_on_path {
            return Ok(false);
        }

        // Enforce FIFO ordering among eligible queued tasks on this canonical path.
        let earlier_queued: bool = conn.query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM assistant_managed_tasks t
                 JOIN assistants a ON a.id = t.assistant_id
                 WHERE t.canonical_path_fingerprint = ?1
                   AND t.status = 'queued'
                   AND t.stewardship_mode = 'assistant_managed'
                   AND a.status NOT IN ('paused', 'awaiting_credentials', 'lease_error')
                   AND a.pause_reason IS NULL
                   AND (
                       t.depends_on_session_id IS NULL
                       OR EXISTS(
                           SELECT 1 FROM assistant_managed_tasks dep
                           WHERE dep.session_id = t.depends_on_session_id AND dep.status = 'accepted'
                       )
                   )
                   AND (t.created_at < ?2 OR (t.created_at = ?2 AND t.session_id < ?3))
             )",
            params![fp, created_at, session_id],
            |r| r.get(0),
        )?;
        Ok(!earlier_queued)
    }

    /// Check whether a `Queued` managed task is eligible to start under host-wide FIFO project write
    /// serialization, live project authorization, and task dependency rules, and atomically transition
    /// it to `Running` if ready.
    pub fn try_claim_queued_managed_task_for_launch(
        &self,
        session_id: &str,
    ) -> Result<Option<(ManagedTaskRecord, String, u64)>> {
        type ClaimRow = (
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            String,
            String,
            String,
            i64,
            f64,
        );
        let tx = self.db.unchecked_transaction()?;
        let row: Option<ClaimRow> = tx
            .query_row(
                "SELECT assistant_id, project_id, canonical_path_fingerprint, depends_on_session_id,
                        goal_prompt, status, stewardship_mode, stewardship_epoch, created_at
                 FROM assistant_managed_tasks
                 WHERE session_id = ?1",
                [session_id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                        r.get(8)?,
                    ))
                },
            )
            .optional()?;
        let Some((
            assistant_id,
            project_id,
            fp_opt,
            dep_opt,
            goal_prompt,
            status,
            mode,
            epoch,
            created_at,
        )) = row
        else {
            return Ok(None);
        };
        if status != "queued" || mode != "assistant_managed" {
            return Ok(None);
        }

        // Check Assistant persistent pause latch, general workspace flag, and worker config atomically inside `tx`.
        let (asst_status, pause_reason, allow_general, default_agent, cred_mode, prov_id): (
            String,
            Option<String>,
            bool,
            String,
            String,
            String,
        ) = tx.query_row(
            "SELECT status, pause_reason, allow_general_workspace, default_worker_agent, worker_credential_mode, provider_id
             FROM assistants WHERE id = ?1",
            [&assistant_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get::<_, i32>(2)? != 0,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            },
        )?;
        if asst_status == "paused" || pause_reason.is_some() {
            return Ok(None);
        }

        // Re-verify dependency completion inside `tx`.
        if let Some(dep_sid) = dep_opt.as_deref() {
            let dep_status: Option<String> = tx
                .query_row(
                    "SELECT status FROM assistant_managed_tasks WHERE session_id = ?1",
                    [dep_sid],
                    |r| r.get(0),
                )
                .optional()?;
            if dep_status.as_deref() != Some("accepted") {
                drop(tx);
                if matches!(
                    dep_status.as_deref(),
                    Some("failed" | "stopped" | "escalated") | None
                ) {
                    self.abort_queued_task_and_dependents(
                        session_id,
                        ManagedTaskStatus::Stopped,
                        "前置依赖任务未成功完成，已自动中止后续排队任务",
                    )?;
                }
                return Ok(None);
            }
        }

        // Re-verify live project authorization, original path fingerprint, and locked session compatibility inside `tx`.
        if let Err(reason) = verify_task_workspace_authorization_in_conn(
            &tx,
            &assistant_id,
            project_id.as_deref(),
            fp_opt.as_deref(),
            allow_general,
            None,
        )? {
            tx.commit()?;
            self.abort_queued_task_and_dependents(session_id, ManagedTaskStatus::Failed, &reason)?;
            return Ok(None);
        }
        if let Err(reason) = verify_session_matches_assistant_worker_config_in_conn(
            &tx,
            session_id,
            &default_agent,
            &cred_mode,
            &prov_id,
        )? {
            drop(tx);
            self.abort_queued_task_and_dependents(session_id, ManagedTaskStatus::Failed, &reason)?;
            return Ok(None);
        }

        // Per-Assistant concurrency cap (`MAX_CONCURRENT_MANAGED_TASKS = 4`), excluding human-taken-over sessions.
        let active_for_assistant: u32 = tx.query_row(
            "SELECT COUNT(*) FROM assistant_managed_tasks
             WHERE assistant_id = ?1
               AND stewardship_mode = 'assistant_managed'
               AND status IN ('running', 'waiting_approval', 'reviewing')",
            [&assistant_id],
            |r| r.get(0),
        )?;
        if active_for_assistant >= 4 {
            return Ok(None);
        }

        // Host-wide same-project write coordination across ALL sessions (human, scheduled, or Assistant)
        // and strict FIFO ordering across all Assistants targeting the same canonical project path.
        if let Some(fp) = fp_opt.as_deref()
            && !self
                .is_project_fingerprint_available_for_queued_task(&tx, fp, session_id, created_at)?
        {
            return Ok(None);
        }

        let ts = now();
        tx.execute(
            "UPDATE assistant_managed_tasks
             SET status = 'running', updated_at = ?2
             WHERE session_id = ?1",
            params![session_id, ts],
        )?;
        tx.execute(
            "UPDATE assistants SET state_seq = state_seq + 1, updated_at = ?2 WHERE id = ?1",
            params![assistant_id, ts],
        )?;
        tx.commit()?;
        self.state_hub.bump_assistants();
        let rec = self.get_managed_task(session_id)?;
        Ok(Some((
            rec,
            goal_prompt,
            u64::try_from(epoch.max(1)).unwrap_or(1),
        )))
    }

    pub fn queued_managed_task_session_ids(&self) -> Result<Vec<String>> {
        Ok(self
            .db
            .prepare_cached(
                "SELECT session_id FROM assistant_managed_tasks
                 WHERE status = 'queued' AND stewardship_mode = 'assistant_managed'
                 ORDER BY created_at ASC, session_id ASC",
            )?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn revert_managed_task_to_queued_or_failed(
        &self,
        session_id: &str,
        status: ManagedTaskStatus,
        verdict: Option<&str>,
    ) -> Result<()> {
        let status_str = enum_to_snake(&status)?;
        let ts = now();
        let changed = self.db.execute(
            "UPDATE assistant_managed_tasks
             SET status = ?2, last_verdict = COALESCE(?3, last_verdict), updated_at = ?4
             WHERE session_id = ?1 AND status <> ?2",
            params![session_id, status_str, verdict, ts],
        )?;
        if changed == 0 {
            return Ok(());
        }
        let assistant_id: Option<String> = self
            .db
            .query_row(
                "SELECT assistant_id FROM assistant_managed_tasks WHERE session_id = ?1",
                [session_id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(aid) = &assistant_id {
            self.db.execute(
                "UPDATE assistants SET state_seq = state_seq + 1, updated_at = ?2 WHERE id = ?1",
                params![aid, ts],
            )?;
        }
        if matches!(
            status,
            ManagedTaskStatus::Failed | ManagedTaskStatus::Stopped | ManagedTaskStatus::Escalated
        ) {
            if let Ok(rec) = self.get_managed_task(session_id) {
                let aid = rec.assistant_id.clone();
                let _ = self.append_assistant_event(
                    &aid,
                    None,
                    &AssistantEventKind::ManagedTaskCard {
                        task: Box::new(rec),
                    },
                );
            }
            let _ = self.abort_queued_tasks_with_failed_dependencies()?;
        }
        self.state_hub.bump_assistants();
        Ok(())
    }

    pub fn settle_managed_task_from_worker(
        &self,
        session_id: &str,
        expected_epoch: u64,
        status: ManagedTaskStatus,
        attribution: ChangeAttributionState,
        verdict: Option<&str>,
    ) -> Result<Option<ManagedTaskRecord>> {
        let tx = self.db.unchecked_transaction()?;
        let row: Option<(String, String, i64, i32)> = tx
            .query_row(
                "SELECT assistant_id, stewardship_mode, stewardship_epoch, concurrent_overlap
                 FROM assistant_managed_tasks WHERE session_id = ?1",
                [session_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let Some((assistant_id, mode, epoch, overlap)) = row else {
            return Ok(None);
        };
        let epoch_u64 = u64::try_from(epoch.max(0)).unwrap_or(0);
        if mode != "assistant_managed" || (expected_epoch > 0 && epoch_u64 != expected_epoch) {
            return Ok(None);
        }
        let effective_attr = if overlap != 0 {
            ChangeAttributionState::SharedOrIncomplete
        } else {
            attribution
        };
        let status_str = enum_to_snake(&status)?;
        let attr_str = enum_to_snake(&effective_attr)?;
        let ts = now();
        tx.execute(
            "UPDATE assistant_managed_tasks
             SET status = ?2,
                 attribution_state = ?3,
                 last_verdict = COALESCE(?4, last_verdict),
                 updated_at = ?5
             WHERE session_id = ?1",
            params![session_id, status_str, attr_str, verdict, ts],
        )?;
        tx.execute(
            "UPDATE assistants SET state_seq = state_seq + 1, updated_at = ?2 WHERE id = ?1",
            params![assistant_id, ts],
        )?;
        tx.commit()?;
        if matches!(
            status,
            ManagedTaskStatus::Failed | ManagedTaskStatus::Stopped | ManagedTaskStatus::Escalated
        ) {
            let _ = self.abort_queued_tasks_with_failed_dependencies()?;
        }
        self.state_hub.bump_assistants();
        Ok(Some(self.get_managed_task(session_id)?))
    }

    pub fn settle_human_takeover_task(
        &self,
        session_id: &str,
        status: ManagedTaskStatus,
        verdict: Option<&str>,
    ) -> Result<Option<ManagedTaskRecord>> {
        let tx = self.db.unchecked_transaction()?;
        let row: Option<(String, String, String)> = tx
            .query_row(
                "SELECT assistant_id, stewardship_mode, status
                 FROM assistant_managed_tasks WHERE session_id = ?1",
                [session_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((assistant_id, mode, cur_status)) = row else {
            return Ok(None);
        };
        if mode != "human_takeover"
            || !matches!(
                cur_status.as_str(),
                "running" | "waiting_approval" | "reviewing"
            )
        {
            return Ok(None);
        }
        // A human conversation turn finishing under `human_takeover` never implies the original
        // planned task objective was verified/completed; never auto-promote to `Accepted`.
        let effective_status = match status {
            ManagedTaskStatus::Accepted => ManagedTaskStatus::Stopped,
            other => other,
        };
        let effective_verdict =
            verdict.or(Some("已由人工接管并结束当前会话轮次，助理自动推进已停止"));
        let status_str = enum_to_snake(&effective_status)?;
        let ts = now();
        tx.execute(
            "UPDATE assistant_managed_tasks
             SET status = ?2,
                 attribution_state = 'shared_or_incomplete',
                 last_verdict = COALESCE(?3, last_verdict),
                 updated_at = ?4
             WHERE session_id = ?1",
            params![session_id, status_str, effective_verdict, ts],
        )?;
        tx.execute(
            "UPDATE assistants SET state_seq = state_seq + 1, updated_at = ?2 WHERE id = ?1",
            params![assistant_id, ts],
        )?;
        tx.commit()?;
        if matches!(
            effective_status,
            ManagedTaskStatus::Failed | ManagedTaskStatus::Stopped | ManagedTaskStatus::Escalated
        ) {
            let _ = self.abort_queued_tasks_with_failed_dependencies()?;
        }
        self.state_hub.bump_assistants();
        Ok(Some(self.get_managed_task(session_id)?))
    }

    /// Reconciles an active `assistant_managed_tasks` row whose Worker `Session` is still `Ready`
    /// while no launch call is currently in-flight on `AssistantHub`.
    pub fn reconcile_ready_session_managed_task(
        &self,
        session_id: &str,
    ) -> Result<Option<ManagedTaskRecord>> {
        let row: Option<(String, String, String, i64)> = self
            .db
            .query_row(
                "SELECT assistant_id, status, stewardship_mode, stewardship_epoch
                 FROM assistant_managed_tasks WHERE session_id = ?1",
                [session_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let Some((assistant_id, status, mode, epoch_raw)) = row else {
            return Ok(None);
        };
        if !matches!(
            status.as_str(),
            "running" | "waiting_approval" | "reviewing"
        ) {
            return Ok(None);
        }
        let ts = now();
        if mode == "human_takeover" {
            return self.settle_human_takeover_task(
                session_id,
                ManagedTaskStatus::Stopped,
                Some("人工已接管未启动的任务会话"),
            );
        }
        let epoch = u64::try_from(epoch_raw.max(1)).unwrap_or(1);
        let launch_req_id = format!("asst-launch:{session_id}:{epoch}");
        let has_launch_req: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM requests WHERE id = ?1)",
            [&launch_req_id],
            |r| r.get(0),
        )?;
        let has_any_events: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM events WHERE session_id = ?1)",
            [session_id],
            |r| r.get(0),
        )?;
        if !has_launch_req && !has_any_events {
            self.db.execute(
                "UPDATE assistant_managed_tasks
                 SET status = 'queued', updated_at = ?2
                 WHERE session_id = ?1 AND status IN ('running', 'waiting_approval', 'reviewing')",
                params![session_id, ts],
            )?;
            self.db.execute(
                "UPDATE assistants SET state_seq = state_seq + 1, updated_at = ?2 WHERE id = ?1",
                params![assistant_id, ts],
            )?;
            self.state_hub.bump_assistants();
            return Ok(None);
        }
        self.settle_managed_task_from_worker(
            session_id,
            epoch,
            ManagedTaskStatus::Failed,
            ChangeAttributionState::SharedOrIncomplete,
            Some("Server 在任务启动期间中断，执行状态未知，已停止自动重放以防重复执行"),
        )
    }

    pub(crate) fn abort_queued_task_and_dependents(
        &self,
        session_id: &str,
        status: ManagedTaskStatus,
        reason: &str,
    ) -> Result<()> {
        let status_str = enum_to_snake(&status)?;
        let ts = now();
        let row: Option<String> = self
            .db
            .query_row(
                "SELECT assistant_id FROM assistant_managed_tasks
                 WHERE session_id = ?1 AND status = 'queued'",
                [session_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(assistant_id) = row else {
            return Ok(());
        };
        self.db.execute(
            "UPDATE assistant_managed_tasks
             SET status = ?2,
                 last_verdict = ?3,
                 updated_at = ?4
             WHERE session_id = ?1 AND status = 'queued'",
            params![session_id, status_str, reason, ts],
        )?;
        self.db.execute(
            "UPDATE assistants SET state_seq = state_seq + 1, updated_at = ?2 WHERE id = ?1",
            params![assistant_id, ts],
        )?;
        if let Ok(rec) = self.get_managed_task(session_id) {
            let _ = self.append_assistant_event(
                &assistant_id,
                None,
                &AssistantEventKind::ManagedTaskCard {
                    task: Box::new(rec),
                },
            );
        }
        let _ = self.abort_queued_tasks_with_failed_dependencies()?;
        self.state_hub.bump_assistants();
        Ok(())
    }

    /// Transitively aborts any `queued` managed tasks whose `depends_on_session_id` has terminated
    /// without `accepted` (`failed`, `stopped`, `escalated`, or deleted).
    pub(crate) fn abort_queued_tasks_with_failed_dependencies(
        &self,
    ) -> Result<Vec<ManagedTaskRecord>> {
        let mut aborted = Vec::new();
        loop {
            let blocked: Vec<(String, String)> = {
                let mut stmt = self.db.prepare(
                    "SELECT t.session_id, t.assistant_id
                     FROM assistant_managed_tasks t
                     LEFT JOIN assistant_managed_tasks dep ON dep.session_id = t.depends_on_session_id
                     WHERE t.status = 'queued'
                       AND t.depends_on_session_id IS NOT NULL
                       AND (dep.session_id IS NULL OR dep.status IN ('failed', 'stopped', 'escalated'))",
                )?;
                stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            };
            if blocked.is_empty() {
                break;
            }
            let ts = now();
            for (sid, aid) in blocked {
                self.db.execute(
                    "UPDATE assistant_managed_tasks
                     SET status = 'stopped',
                         last_verdict = '前置依赖任务未成功完成，已自动中止后续排队任务',
                         updated_at = ?2
                     WHERE session_id = ?1 AND status = 'queued'",
                    params![sid, ts],
                )?;
                self.db.execute(
                    "UPDATE assistants SET state_seq = state_seq + 1, updated_at = ?2 WHERE id = ?1",
                    params![aid, ts],
                )?;
                if let Ok(rec) = self.get_managed_task(&sid) {
                    let _ = self.append_assistant_event(
                        &aid,
                        None,
                        &AssistantEventKind::ManagedTaskCard {
                            task: Box::new(rec.clone()),
                        },
                    );
                    aborted.push(rec);
                }
            }
        }
        if !aborted.is_empty() {
            self.state_hub.bump_assistants();
        }
        Ok(aborted)
    }

    pub fn adopt_managed_session(
        &self,
        assistant_id: &str,
        session_id: &str,
        done_when: Option<&str>,
    ) -> Result<ManagedTaskRecord> {
        if self.side_parent(session_id)?.is_some() {
            bail!("侧边聊天不支持单独交由助理托管");
        }
        let session = self.session(session_id)?;
        if session.archived {
            bail!("已归档会话无法交由助理托管");
        }
        let kind = self.project_kind(&session.project_id)?;
        let (user_project_id, fp_opt) = match kind {
            WorkspaceKind::Project => {
                let (_, fp) =
                    self.verify_assistant_project_access(assistant_id, &session.project_id)?;
                (Some(session.project_id.clone()), Some(fp))
            }
            WorkspaceKind::General => {
                let allow_general: bool = self.db.query_row(
                    "SELECT allow_general_workspace FROM assistants WHERE id = ?1",
                    [assistant_id],
                    |r| Ok(r.get::<_, i32>(0)? != 0),
                )?;
                if !allow_general {
                    bail!("该助理未开启通用工作区任务权限");
                }
                (None, None)
            }
            WorkspaceKind::Schedule | WorkspaceKind::Assistant => {
                bail!("定时工作区或助理内部工作区会话不支持被收养托管");
            }
        };

        let existing: Option<(String, Option<String>)> = self
            .db
            .query_row(
                "SELECT assistant_id, plan_id FROM assistant_managed_tasks WHERE session_id = ?1",
                [session_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((other, existing_plan_id)) = existing {
            if other != assistant_id {
                bail!("该会话已由其他助理托管");
            }
            if existing_plan_id.is_some()
                && session.status == continue_protocol::Status::Ready
                && !has_assistant_steward_launch_in_conn(&self.db, session_id)?
            {
                bail!("该计划任务尚未开始执行任何轮次，不能直接确认为已完成");
            }
        }

        let initial_status = match session.status {
            continue_protocol::Status::Running => "running",
            continue_protocol::Status::Waiting => "waiting_approval",
            continue_protocol::Status::Failed | continue_protocol::Status::Unknown => "failed",
            continue_protocol::Status::Stopped => "stopped",
            continue_protocol::Status::Ready | continue_protocol::Status::Completed => "accepted",
        };
        let ts = now();
        let tx = self.db.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO assistant_managed_tasks(
                 session_id, assistant_id, project_id, canonical_path_fingerprint,
                 plan_id, ordinal, depends_on_session_id, title, goal_prompt, done_when,
                 status, stewardship_mode, stewardship_epoch, acceptance_round,
                 max_acceptance_rounds, attribution_state, concurrent_overlap,
                 last_verdict, created_at, updated_at
             ) VALUES (
                 ?1, ?2, ?3, ?4,
                 NULL, 0, NULL, ?5, ?5, ?6,
                 ?7, 'assistant_managed', 1, 0,
                 2, 'shared_or_incomplete', 1,
                 NULL, ?8, ?8
             )
             ON CONFLICT(session_id) DO UPDATE SET
                 plan_id = NULL,
                 stewardship_mode = 'assistant_managed',
                 stewardship_epoch = assistant_managed_tasks.stewardship_epoch + 1,
                 done_when = excluded.done_when,
                 status = excluded.status,
                 updated_at = excluded.updated_at",
            params![
                session_id,
                assistant_id,
                user_project_id,
                fp_opt,
                session.title,
                done_when
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("完成会话目标并通过检查"),
                initial_status,
                ts,
            ],
        )?;
        tx.execute(
            "UPDATE assistants SET state_seq = state_seq + 1, updated_at = ?2 WHERE id = ?1",
            params![assistant_id, ts],
        )?;
        tx.commit()?;
        let rec = self.get_managed_task(session_id)?;
        let _ = self.append_assistant_event(
            assistant_id,
            None,
            &AssistantEventKind::ManagedTaskCard {
                task: Box::new(rec.clone()),
            },
        );
        self.publish_state_seq();
        self.state_hub.bump_assistants();
        Ok(rec)
    }

    pub fn set_session_stewardship(
        &self,
        session_id: &str,
        mode: StewardshipMode,
    ) -> Result<continue_protocol::Session> {
        type Row = (
            String,
            Option<String>,
            Option<String>,
            String,
            Option<String>,
        );
        let row: Option<Row> = self
            .db
            .query_row(
                "SELECT assistant_id, project_id, canonical_path_fingerprint, status, plan_id
                 FROM assistant_managed_tasks WHERE session_id = ?1",
                [session_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?;
        let Some((assistant_id, task_project_id, task_fp, cur_task_status, plan_id)) = row else {
            bail!("当前会话未关联任何助理");
        };
        let cur_session = self.session(session_id)?;
        let has_steward_launch = has_assistant_steward_launch_in_conn(&self.db, session_id)?;
        if mode == StewardshipMode::AssistantManaged {
            let has_human_queued: bool = self.db.query_row(
                "SELECT EXISTS(
                     SELECT 1 FROM message_queue
                     WHERE session_id = ?1
                       AND origin_kind = 'human_interactive'
                       AND status IN ('pending', 'forwarded')
                 )",
                [session_id],
                |r| r.get(0),
            )?;
            if has_human_queued {
                bail!("队列中仍有待执行的人工消息，请等待执行完成或清空后再交回助理托管");
            }
            if plan_id.is_some() && !has_steward_launch {
                bail!(
                    "该计划任务在启动前已由人工接管，原计划目标尚未执行；若人工已完成该任务目标，请使用「交由助理托管」明确确认完成标准，或让助理重新生成计划"
                );
            }
            if cur_session.status == Status::Ready && !has_steward_launch {
                bail!("当前会话尚未执行任何任务轮次，无法直接恢复为已完成托管任务");
            }
            if let Some(pid) = task_project_id.as_deref() {
                let (_, live_fp) = self.verify_assistant_project_access(&assistant_id, pid)?;
                if task_fp.as_deref() != Some(live_fp.as_str()) {
                    bail!("项目目录已变更，无法将原目录会话恢复为助理托管");
                }
            } else {
                let allow_general: bool = self.db.query_row(
                    "SELECT allow_general_workspace FROM assistants WHERE id = ?1",
                    [&assistant_id],
                    |r| Ok(r.get::<_, i32>(0)? != 0),
                )?;
                if !allow_general {
                    bail!("该助理已关闭通用工作区任务权限，无法恢复托管");
                }
            }
        }
        let unstarted_planned = plan_id.is_some() && !has_steward_launch;
        let next_task_status = if mode == StewardshipMode::HumanTakeover
            && (cur_task_status == "queued" || unstarted_planned)
        {
            "stopped"
        } else if mode == StewardshipMode::AssistantManaged {
            match cur_session.status {
                Status::Running => "running",
                Status::Waiting => "waiting_approval",
                Status::Failed | Status::Unknown => "failed",
                Status::Stopped => "stopped",
                Status::Completed => "accepted",
                Status::Ready => "queued",
            }
        } else {
            cur_task_status.as_str()
        };
        let takeover_verdict = (mode == StewardshipMode::HumanTakeover
            && (cur_task_status == "queued" || unstarted_planned))
            .then_some("任务启动前已由人工接管会话，原计划目标未自动执行");
        let mode_str = enum_to_snake(&mode)?;
        let ts = now();
        let tx = self.db.unchecked_transaction()?;
        tx.execute(
            "UPDATE assistant_managed_tasks
             SET stewardship_mode = ?2,
                 stewardship_epoch = stewardship_epoch + 1,
                 status = ?3,
                 concurrent_overlap = CASE WHEN ?2 = 'human_takeover' THEN 1 ELSE concurrent_overlap END,
                 attribution_state = CASE WHEN ?2 = 'human_takeover' THEN 'shared_or_incomplete' ELSE attribution_state END,
                 last_verdict = COALESCE(?4, last_verdict),
                 updated_at = ?5
             WHERE session_id = ?1",
            params![session_id, mode_str, next_task_status, takeover_verdict, ts],
        )?;
        tx.execute(
            "UPDATE assistants SET state_seq = state_seq + 1, updated_at = ?2 WHERE id = ?1",
            params![assistant_id, ts],
        )?;
        tx.commit()?;
        if next_task_status == "stopped" {
            let _ = self.abort_queued_tasks_with_failed_dependencies()?;
        }
        self.publish_state_seq();
        self.state_hub.bump_assistants();
        let mut session = self.session(session_id)?;
        self.project_session_recovery(&mut session)?;
        Ok(session)
    }

    pub fn rotate_assistant_segment(
        &self,
        assistant_id: &str,
        summary: &str,
    ) -> Result<AssistantEvent> {
        let (old_seg, old_idx): (String, i64) = self
            .db
            .query_row(
                "SELECT a.active_segment_id, COALESCE(s.segment_index, 0)
                 FROM assistants a
                 LEFT JOIN assistant_segments s ON s.id = a.active_segment_id
                 WHERE a.id = ?1",
                [assistant_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .context("助理不存在")?;
        let new_seg = Uuid::new_v4().to_string();
        let ts = now();
        let handoff = serde_json::json!({
            "previous_segment_id": old_seg,
            "summary": summary,
            "rotated_at": ts,
        })
        .to_string();
        let tx = self.db.unchecked_transaction()?;
        tx.execute(
            "UPDATE assistant_segments SET status = 'closed', closed_at = ?2 WHERE id = ?1",
            params![old_seg, ts],
        )?;
        tx.execute(
            "INSERT INTO assistant_segments(id, assistant_id, segment_index, status, handoff_json, opened_at, closed_at)
             VALUES (?1, ?2, ?3, 'open', ?4, ?5, NULL)",
            params![new_seg, assistant_id, old_idx + 1, handoff, ts],
        )?;
        tx.execute(
            "UPDATE assistants SET active_segment_id = ?2, state_seq = state_seq + 1, updated_at = ?3 WHERE id = ?1",
            params![assistant_id, new_seg, ts],
        )?;
        tx.commit()?;
        self.append_assistant_event_raw(
            assistant_id,
            &new_seg,
            None,
            &AssistantEventKind::SegmentRotated {
                closed_segment_id: old_seg,
                new_segment_id: new_seg.clone(),
                summary: summary.to_owned(),
            },
        )
    }

    pub fn read_assistant_memory_file(
        &self,
        state_dir: &Path,
        assistant_id: &str,
        rel_path: &str,
        for_brain: bool,
    ) -> Result<continue_protocol::Response> {
        let _ = self.get_assistant_summary(assistant_id)?;
        let (normalized, read_only_for_brain) = validate_memory_rel_path(rel_path)?;
        let ws_dir = workspaces::assistant_dir(state_dir, assistant_id, None)?;
        let target = if ws_dir.join(&normalized).exists() {
            files::resolve(&ws_dir, &normalized)?
        } else {
            ws_dir.join(&normalized)
        };
        let content = if target.is_file() {
            std::fs::read_to_string(&target)?
        } else {
            String::new()
        };
        let sha256 = sha256_hex(content.as_bytes());
        Ok(continue_protocol::Response::AssistantMemoryFile {
            rel_path: normalized,
            content,
            sha256,
            read_only: for_brain && read_only_for_brain,
        })
    }

    pub fn write_assistant_memory_file(
        &self,
        state_dir: &Path,
        assistant_id: &str,
        rel_path: &str,
        content: &str,
        expected_sha256: Option<&str>,
        by_brain: bool,
    ) -> Result<continue_protocol::Response> {
        let _ = self.get_assistant_summary(assistant_id)?;
        let (normalized, read_only_for_brain) = validate_memory_rel_path(rel_path)?;
        if by_brain && read_only_for_brain {
            bail!("INSTRUCTIONS.md 由用户维护，助理无权自行修改该指令文件");
        }
        let max_bytes = if normalized == "MEMORY.md" {
            MAX_MEMORY_MD_BYTES
        } else if normalized == "INSTRUCTIONS.md" {
            MAX_INSTRUCTIONS_MD_BYTES
        } else {
            MAX_NOTE_MD_BYTES
        };
        if content.len() > max_bytes {
            bail!("记忆文件「{normalized}」超过大小上限（{max_bytes} 字节）");
        }
        let ws_dir = workspaces::assistant_dir(state_dir, assistant_id, None)?;
        let target = ws_dir.join(&normalized);
        if let Ok(meta) = std::fs::symlink_metadata(&target)
            && meta.file_type().is_symlink()
        {
            bail!("拒绝写入符号链接文件");
        }
        let current = if target.is_file() {
            std::fs::read_to_string(&target)?
        } else {
            String::new()
        };
        let current_sha = sha256_hex(current.as_bytes());
        if let Some(expected) = expected_sha256
            && expected != current_sha
        {
            bail!("记忆文件已被其他操作更新（SHA-256 不一致），请重新读取后再更新");
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        use std::os::unix::fs::PermissionsExt;
        let tmp = target.with_extension("md.tmp");
        std::fs::write(&tmp, content)?;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
        std::fs::rename(&tmp, &target)?;
        let sha256 = sha256_hex(content.as_bytes());
        self.state_hub.bump_assistants();
        Ok(continue_protocol::Response::AssistantMemoryFile {
            rel_path: normalized,
            content: content.to_owned(),
            sha256,
            read_only: by_brain && read_only_for_brain,
        })
    }

    pub fn list_assistant_note_files(
        &self,
        state_dir: &Path,
        assistant_id: &str,
    ) -> Result<Vec<String>> {
        let ws_dir = workspaces::assistant_dir(state_dir, assistant_id, None)?;
        let notes_dir = ws_dir.join("notes");
        let mut names = vec!["INSTRUCTIONS.md".to_owned(), "MEMORY.md".to_owned()];
        if let Ok(entries) = std::fs::read_dir(notes_dir) {
            let mut note_paths = Vec::new();
            for entry in entries.take(128).flatten() {
                if let Some(name) = entry.file_name().to_str()
                    && name.ends_with(".md")
                    && entry.file_type().is_ok_and(|ft| ft.is_file())
                {
                    note_paths.push(format!("notes/{name}"));
                }
            }
            note_paths.sort();
            names.extend(note_paths);
        }
        Ok(names)
    }

    #[allow(dead_code)]
    pub fn record_silent_wake_digest(
        &self,
        assistant_id: &str,
        turn_id: &str,
        source: AssistantWakeSource,
        duration_ms: f64,
        action_summary: String,
    ) -> Result<AssistantEvent> {
        self.append_assistant_event(
            assistant_id,
            Some(turn_id),
            &AssistantEventKind::SilentWakeEntry {
                digest: SilentWakeDigest {
                    turn_id: turn_id.to_owned(),
                    at: now(),
                    duration_ms,
                    source,
                    action_summary,
                },
            },
        )
    }

    /// Re-verifies current workspace authorization AND original path fingerprint before any Assistant
    /// Brain `task_inspect` call, including on sessions previously managed by this Assistant.
    pub fn verify_assistant_session_inspect_access(
        &self,
        assistant_id: &str,
        session: &continue_protocol::Session,
    ) -> Result<Option<ManagedTaskRecord>> {
        let managed_meta: Option<(String, Option<String>)> = self
            .db
            .query_row(
                "SELECT assistant_id, canonical_path_fingerprint
                 FROM assistant_managed_tasks WHERE session_id = ?1",
                [&session.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let kind = self.project_kind(&session.project_id)?;
        match kind {
            WorkspaceKind::Project => {
                let (_, live_fp) =
                    self.verify_assistant_project_access(assistant_id, &session.project_id)?;
                if let Some((_, Some(task_fp))) = &managed_meta
                    && task_fp != &live_fp
                {
                    bail!("该历史任务会话绑定于变更前的旧项目目录，拒绝跨目录读取");
                }
            }
            WorkspaceKind::General => {
                let allow_general: bool = self.db.query_row(
                    "SELECT allow_general_workspace FROM assistants WHERE id = ?1",
                    [assistant_id],
                    |r| Ok(r.get::<_, i32>(0)? != 0),
                )?;
                if !allow_general {
                    bail!("该助理未开启通用工作区任务权限，无权读取通用工作区会话");
                }
                if !managed_meta
                    .as_ref()
                    .is_some_and(|(owner_id, _)| owner_id == assistant_id)
                {
                    bail!("助理仅允许读取由自身托管的通用工作区任务会话");
                }
            }
            WorkspaceKind::Schedule | WorkspaceKind::Assistant => {
                bail!("助理无权读取定时工作区或内部工作区会话");
            }
        }
        Ok(self.get_managed_task(&session.id).ok())
    }

    /// Unified read-authorization gate for whether `assistant_id`'s Brain is currently permitted to
    /// extract summaries, dispatch automatic task wakes, or include `session_id` in LLM prompts.
    pub fn is_session_authorized_for_assistant_brain(
        &self,
        assistant_id: &str,
        session_id: &str,
    ) -> Result<bool> {
        let Ok(session) = self.session(session_id) else {
            return Ok(false);
        };
        Ok(self
            .verify_assistant_session_inspect_access(assistant_id, &session)
            .is_ok())
    }

    /// Lists up to `max_items` recently settled managed tasks whose underlying project/workspace
    /// authorization and original canonical path fingerprint are currently valid for `assistant_id`.
    pub fn list_authorized_settled_tasks_for_brain(
        &self,
        assistant_id: &str,
        max_items: usize,
    ) -> Result<Vec<ManagedTaskRecord>> {
        let mut out = Vec::with_capacity(max_items);
        let mut cursor: Option<ManagedTaskCursor> = None;
        for _ in 0..4 {
            let (page, next) = self.list_assistant_tasks(
                assistant_id,
                ManagedTaskFilter::Settled,
                Some(32),
                cursor.as_ref(),
            )?;
            for task in page {
                if self.is_session_authorized_for_assistant_brain(assistant_id, &task.session_id)? {
                    out.push(task);
                    if out.len() >= max_items {
                        return Ok(out);
                    }
                }
            }
            if next.is_none() {
                break;
            }
            cursor = next;
        }
        Ok(out)
    }

    /// Finds an authorized settled sibling task in the same `plan_id` when a newly settled task's
    /// own project authorization was revoked mid-run, so remaining authorized tasks in the batch
    /// can still be summarized without leaking anything from the revoked task.
    pub fn find_authorized_settled_sibling_in_plan(
        &self,
        assistant_id: &str,
        settled_session_id: &str,
    ) -> Result<Option<ManagedTaskRecord>> {
        let plan_id: Option<String> = self
            .db
            .query_row(
                "SELECT plan_id FROM assistant_managed_tasks
                 WHERE session_id = ?1 AND assistant_id = ?2",
                params![settled_session_id, assistant_id],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        let Some(pid) = plan_id else {
            return Ok(None);
        };
        let sibling_sids: Vec<String> = self
            .db
            .prepare(
                "SELECT session_id FROM assistant_managed_tasks
                 WHERE assistant_id = ?1
                   AND plan_id = ?2
                   AND session_id <> ?3
                   AND status IN ('accepted', 'failed', 'stopped')
                 ORDER BY updated_at DESC, session_id DESC",
            )?
            .query_map(params![assistant_id, pid, settled_session_id], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for sid in sibling_sids {
            if self.is_session_authorized_for_assistant_brain(assistant_id, &sid)?
                && let Ok(rec) = self.get_managed_task(&sid)
            {
                return Ok(Some(rec));
            }
        }
        Ok(None)
    }

    /// Reads the latest turn of a `Session` in reverse (`ORDER BY seq DESC`), coalescing streaming
    /// `EventKind::Text` fragments and matching `ApprovalResolved`, so long sessions (>200 events)
    /// always report their final turn's outcome rather than early turn-1 progress.
    pub fn latest_session_turn_digest(
        &self,
        session_id: &str,
        session_status: Status,
    ) -> Result<LatestSessionTurnDigest> {
        const MAX_SCAN_ROWS: i64 = 512;
        const MAX_ROW_BYTES: i64 = 256 * 1024;

        let latest_user_seq: i64 = self
            .db
            .query_row(
                "SELECT COALESCE(MAX(seq), 0)
                 FROM events
                 WHERE session_id = ?1 AND json_extract(data, '$.kind') = 'user'",
                [session_id],
                |r| r.get(0),
            )
            .unwrap_or(0);

        let mut stmt = self.db.prepare_cached(
            "SELECT CASE WHEN octet_length(data) > ?3 THEN NULL ELSE data END
             FROM events
             WHERE session_id = ?1 AND seq >= ?2
             ORDER BY seq DESC
             LIMIT ?4",
        )?;
        let raw_rows = stmt
            .query_map(
                params![session_id, latest_user_seq, MAX_ROW_BYTES, MAX_SCAN_ROWS],
                |r| r.get::<_, Option<String>>(0),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let mut resolved_approvals: HashSet<String> = HashSet::new();
        let mut pending_approval: Option<serde_json::Value> = None;
        let mut latest_terminal_error: Option<String> = None;
        let mut text_blocks_newest_first: Vec<String> = Vec::new();
        let mut current_text_fragments_rev: Vec<String> = Vec::new();

        let flush_fragments = |frags: &mut Vec<String>, blocks: &mut Vec<String>| {
            if frags.is_empty() {
                return;
            }
            let merged: String = frags.drain(..).rev().collect();
            let trimmed = merged.trim();
            if !trimmed.is_empty() && blocks.len() < 3 {
                blocks.push(continue_log::clip_utf8(trimmed, 1500));
            }
        };

        for raw_opt in raw_rows {
            let Some(raw) = raw_opt else {
                flush_fragments(
                    &mut current_text_fragments_rev,
                    &mut text_blocks_newest_first,
                );
                continue;
            };
            let Ok(ev_kind) = serde_json::from_str::<EventKind>(&raw) else {
                continue;
            };
            match ev_kind {
                EventKind::Text { text } => {
                    current_text_fragments_rev.push(text);
                }
                other => {
                    flush_fragments(
                        &mut current_text_fragments_rev,
                        &mut text_blocks_newest_first,
                    );
                    match other {
                        EventKind::ApprovalResolved { request_id, .. } => {
                            resolved_approvals.insert(request_id);
                        }
                        EventKind::Approval {
                            request_id,
                            tool,
                            reason,
                            ..
                        } if session_status == Status::Waiting
                            && pending_approval.is_none()
                            && !resolved_approvals.contains(&request_id) =>
                        {
                            pending_approval = Some(serde_json::json!({
                                "request_id": request_id,
                                "tool": tool,
                                "reason": reason,
                            }));
                        }
                        EventKind::State {
                            status: Status::Failed | Status::Stopped,
                            message: Some(msg),
                        } if latest_terminal_error.is_none() && !msg.trim().is_empty() => {
                            latest_terminal_error = Some(continue_log::clip_utf8(msg.trim(), 360));
                        }
                        EventKind::User { .. } => {
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }
        flush_fragments(
            &mut current_text_fragments_rev,
            &mut text_blocks_newest_first,
        );

        let summary_verdict = if matches!(session_status, Status::Failed | Status::Unknown)
            && let Some(err) = &latest_terminal_error
        {
            Some(err.clone())
        } else {
            text_blocks_newest_first
                .first()
                .map(|latest| continue_log::clip_utf8(latest, 360))
                .or(latest_terminal_error)
        };

        text_blocks_newest_first.reverse();
        Ok(LatestSessionTurnDigest {
            summary_verdict,
            recent_assistant_messages: text_blocks_newest_first,
            pending_approval,
        })
    }
}

fn validate_task_plan_dag(items: &[ProposedTaskItem]) -> Result<()> {
    let mut index_by_id: HashMap<&str, usize> = HashMap::with_capacity(items.len());
    for (idx, item) in items.iter().enumerate() {
        let id = item.item_id.as_str();
        if id.is_empty() {
            bail!("计划子任务 item_id 不能为空");
        }
        if index_by_id.insert(id, idx).is_some() {
            bail!("计划子任务 item_id「{id}」重复");
        }
    }
    for item in items {
        if let Some(dep) = item.depends_on_item_id.as_deref() {
            if dep == item.item_id {
                bail!("计划子任务「{}」不能依赖自身", item.item_id);
            }
            if !index_by_id.contains_key(dep) {
                bail!(
                    "计划子任务「{}」引用的前置依赖「{dep}」不存在于当前计划中",
                    item.item_id
                );
            }
        }
    }

    // 3-color DFS cycle check across `depends_on_item_id` edges (`0=unvisited, 1=visiting, 2=done`).
    let mut color = vec![0u8; items.len()];
    fn dfs(
        idx: usize,
        items: &[ProposedTaskItem],
        index_by_id: &HashMap<&str, usize>,
        color: &mut [u8],
    ) -> Result<()> {
        color[idx] = 1;
        if let Some(dep) = items[idx].depends_on_item_id.as_deref()
            && let Some(&dep_idx) = index_by_id.get(dep)
        {
            match color[dep_idx] {
                1 => bail!("任务计划存在循环依赖（涉及「{}」）", items[idx].item_id),
                0 => dfs(dep_idx, items, index_by_id, color)?,
                _ => {}
            }
        }
        color[idx] = 2;
        Ok(())
    }
    for idx in 0..items.len() {
        if color[idx] == 0 {
            dfs(idx, items, &index_by_id, &mut color)?;
        }
    }
    Ok(())
}

fn bounded_assistant_event_kind(mut event: AssistantEventKind) -> AssistantEventKind {
    if serde_json::to_vec(&event)
        .map(|b| b.len() <= MAX_SINGLE_ASSISTANT_EVENT_BYTES)
        .unwrap_or(false)
    {
        return event;
    }
    match &mut event {
        AssistantEventKind::UserMessage { text, .. }
        | AssistantEventKind::AssistantText { text, .. } => {
            *text = format!(
                "{}\n…（消息体积超过单事件上限，已截断）",
                continue_log::clip_utf8(text, 128 * 1024)
            );
        }
        AssistantEventKind::ControlTool { summary, .. } => {
            *summary = continue_log::clip_utf8(summary, 16 * 1024);
        }
        AssistantEventKind::SegmentRotated { summary, .. } => {
            *summary = continue_log::clip_utf8(summary, 16 * 1024);
        }
        AssistantEventKind::TurnState {
            message: Some(msg), ..
        } => {
            *msg = continue_log::clip_utf8(msg, 4096);
        }
        _ => {}
    }
    event
}

fn validate_memory_rel_path(rel_path: &str) -> Result<(String, bool)> {
    let trimmed = rel_path.trim().trim_start_matches("./");
    if trimmed == "INSTRUCTIONS.md" {
        return Ok(("INSTRUCTIONS.md".into(), true));
    }
    if trimmed == "MEMORY.md" {
        return Ok(("MEMORY.md".into(), false));
    }
    if let Some(note_name) = trimmed.strip_prefix("notes/")
        && !note_name.is_empty()
        && note_name.len() <= 96
        && note_name.ends_with(".md")
        && !note_name.contains('/')
        && !note_name.contains('\\')
        && !note_name.contains("..")
        && note_name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Ok((format!("notes/{note_name}"), false));
    }
    bail!("记忆文件路径仅允许 INSTRUCTIONS.md、MEMORY.md 或 notes/<topic>.md");
}
