//! Assistant Supervisor: sleep-wake HTTP Brain control loop, connection-scoped V1 credentials,
//! V2 `0600` lease management, and host-wide FIFO Worker task supervision.
pub(crate) mod http_llm;
pub(crate) mod tools;

use crate::{
    DispatchFrameContext, Service, admission, agent_workdir, assistant_store::SubmissionOrigin,
    peer_sessions, redaction::Redactor, runtime, runtime::db, upgrade, workspaces,
};
use anyhow::{Context, Result, bail};
use continue_config::reqwest;
use continue_protocol::{
    AssistantDecisionItem, AssistantEventKind, AssistantLeasePayload, AssistantLeaseState,
    AssistantStatus, AssistantWakeSource, AssistantWorkerCredentialMode, ChangeAttributionState,
    ManagedTaskFilter, ManagedTaskStatus, ProviderSelection, ProviderSnapshot, Request, Response,
    Status, TurnProvider,
};
use http_llm::{BrainTurnMessage, HttpAuthFailed, complete_control_step};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    os::unix::fs::PermissionsExt,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{Notify, watch};
use tools::{execute_brain_tool, v1_tool_specs};
use uuid::Uuid;

pub(crate) const MAX_CONTROL_STEPS: usize = 12;
const BRAIN_TURN_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_LEASE_BYTES: usize = 64 * 1024;

#[derive(Clone)]
struct CachedAssistantCredentials {
    connection_id: u64,
    control_provider: Box<ProviderSnapshot>,
    worker_provider: Option<TurnProvider>,
}

#[derive(Serialize, Deserialize)]
struct PersistedLeaseDisk {
    lease_epoch: u64,
    control_provider: Box<ProviderSnapshot>,
    #[serde(default)]
    worker_launch: Option<TurnProvider>,
}

#[derive(Clone)]
pub(crate) struct AssistantHub {
    http_client: reqwest::Client,
    next_conn_id: Arc<AtomicU64>,
    ephemeral_creds: Arc<Mutex<HashMap<String, CachedAssistantCredentials>>>,
    active_wakes: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
    pending_wakes: Arc<Mutex<HashMap<String, AssistantWakeSource>>>,
    pub(crate) supervisor_notify: Arc<Notify>,
}

pub(crate) struct AssistantConnectionGuard {
    hub: AssistantHub,
    pub(crate) connection_id: u64,
}

impl Drop for AssistantConnectionGuard {
    fn drop(&mut self) {
        self.hub.clear_connection_credentials(self.connection_id);
    }
}

impl AssistantHub {
    pub(crate) fn new() -> Result<Self> {
        let http_client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .build()
            .context("无法初始化助理 HTTP 客户端")?;
        Ok(Self {
            http_client,
            next_conn_id: Arc::new(AtomicU64::new(1)),
            ephemeral_creds: Arc::default(),
            active_wakes: Arc::default(),
            pending_wakes: Arc::default(),
            supervisor_notify: Arc::new(Notify::new()),
        })
    }

    pub(crate) fn register_connection(&self) -> AssistantConnectionGuard {
        let id = self.next_conn_id.fetch_add(1, Ordering::Relaxed);
        AssistantConnectionGuard {
            hub: self.clone(),
            connection_id: id,
        }
    }

    pub(crate) fn clear_connection_credentials(&self, connection_id: u64) {
        if let Ok(mut guard) = self.ephemeral_creds.lock() {
            guard.retain(|_, entry| entry.connection_id != connection_id);
        }
    }

    pub(crate) fn cache_connection_credentials(
        &self,
        connection_id: u64,
        assistant_id: &str,
        control_provider: Option<Box<ProviderSnapshot>>,
        worker_provider: Option<TurnProvider>,
    ) {
        let Some(control) = control_provider else {
            return;
        };
        if let Ok(mut guard) = self.ephemeral_creds.lock() {
            let merged_worker = worker_provider.or_else(|| {
                guard
                    .get(assistant_id)
                    .and_then(|prev| prev.worker_provider.clone())
            });
            guard.insert(
                assistant_id.to_owned(),
                CachedAssistantCredentials {
                    connection_id,
                    control_provider: control,
                    worker_provider: merged_worker,
                },
            );
        }
    }

    pub(crate) fn cancel_turn(&self, assistant_id: &str) -> bool {
        if let Ok(guard) = self.active_wakes.lock()
            && let Some(tx) = guard.get(assistant_id)
        {
            let _ = tx.send(true);
            return true;
        }
        false
    }

    pub(crate) fn cancel_all_turns(&self) {
        if let Ok(guard) = self.active_wakes.lock() {
            for tx in guard.values() {
                let _ = tx.send(true);
            }
        }
    }

    fn write_lease_file(
        state_dir: &Path,
        assistant_id: &str,
        lease_epoch: u64,
        payload: &AssistantLeasePayload,
    ) -> Result<()> {
        let dir = workspaces::assistant_private_state_dir(state_dir, assistant_id)?;
        let disk = PersistedLeaseDisk {
            lease_epoch,
            control_provider: payload.control_provider.clone(),
            worker_launch: payload.worker_launch.clone(),
        };
        let bytes = serde_json::to_vec(&disk)?;
        if bytes.len() > MAX_LEASE_BYTES {
            bail!("离线值守凭据超过 64 KiB 上限");
        }
        let target = dir.join("lease.json");
        let tmp = dir.join("lease.json.tmp");
        std::fs::write(&tmp, &bytes)?;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
        if let Ok(file) = std::fs::File::open(&tmp) {
            let _ = file.sync_all();
        }
        std::fs::rename(&tmp, &target)?;
        Ok(())
    }

    fn read_lease_file(
        state_dir: &Path,
        assistant_id: &str,
        expected_epoch: u64,
        expected_provider_id: &str,
    ) -> Result<PersistedLeaseDisk> {
        let dir = workspaces::assistant_private_state_dir(state_dir, assistant_id)?;
        let path = dir.join("lease.json");
        let meta = std::fs::symlink_metadata(&path).context("离线凭据文件不存在")?;
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_LEASE_BYTES as u64 {
            bail!("离线凭据文件状态异常");
        }
        let raw = std::fs::read(&path)?;
        let parsed: PersistedLeaseDisk =
            serde_json::from_slice(&raw).context("离线凭据文件格式损坏")?;
        if parsed.lease_epoch != expected_epoch
            || parsed.control_provider.provider.id != expected_provider_id
        {
            bail!("离线凭据代数或关联提供商不匹配");
        }
        Ok(parsed)
    }

    fn resolve_brain_snapshot(
        &self,
        service: &Service,
        assistant_id: &str,
    ) -> Result<Option<(Box<ProviderSnapshot>, bool)>> {
        let (summary, (cfg, _)) = db(&service.database, |d| {
            Ok((
                d.get_assistant_summary(assistant_id)?,
                d.get_assistant_config(&service.state_dir, assistant_id)?,
            ))
        })?;
        if let Ok(guard) = self.ephemeral_creds.lock()
            && let Some(cached) = guard.get(assistant_id)
            && cached.control_provider.provider.id == cfg.provider_id
        {
            return Ok(Some((cached.control_provider.clone(), false)));
        }
        if summary.lease_state == AssistantLeaseState::Active {
            match Self::read_lease_file(
                &service.state_dir,
                assistant_id,
                summary.lease_epoch,
                &cfg.provider_id,
            ) {
                Ok(disk) => return Ok(Some((disk.control_provider, true))),
                Err(err) => {
                    let _ = db(&service.database, |d| {
                        d.db.execute(
                            "UPDATE assistants SET lease_state = 'auth_failed', status = 'lease_error', state_seq = state_seq + 1 WHERE id = ?1",
                            [assistant_id],
                        )?;
                        d.state_hub().bump_assistants();
                        Ok(())
                    });
                    return Err(err);
                }
            }
        }
        Ok(None)
    }

    fn resolve_worker_provider(
        &self,
        service: &Service,
        assistant_id: &str,
    ) -> Result<Option<TurnProvider>> {
        let (summary, (cfg, _)) = db(&service.database, |d| {
            Ok((
                d.get_assistant_summary(assistant_id)?,
                d.get_assistant_config(&service.state_dir, assistant_id)?,
            ))
        })?;
        if cfg.worker_credential_mode == AssistantWorkerCredentialMode::Cli {
            return Ok(Some(TurnProvider::Cli));
        }
        if let Ok(guard) = self.ephemeral_creds.lock()
            && let Some(cached) = guard.get(assistant_id)
        {
            if let Some(wp) = &cached.worker_provider {
                return Ok(Some(wp.clone()));
            }
            if cached.control_provider.provider.id == cfg.provider_id {
                return Ok(Some(TurnProvider::Snapshot(
                    cached.control_provider.clone(),
                )));
            }
        }
        if summary.lease_state == AssistantLeaseState::Active
            && let Ok(disk) = Self::read_lease_file(
                &service.state_dir,
                assistant_id,
                summary.lease_epoch,
                &cfg.provider_id,
            )
        {
            if let Some(wp) = disk.worker_launch {
                return Ok(Some(wp));
            }
            return Ok(Some(TurnProvider::Snapshot(disk.control_provider)));
        }
        Ok(None)
    }

    pub(crate) fn trigger_wake(
        &self,
        service: &Service,
        assistant_id: String,
        source: AssistantWakeSource,
    ) -> Result<()> {
        let summary = db(&service.database, |d| {
            d.get_assistant_summary(&assistant_id)
        })?;
        if summary.status == AssistantStatus::Paused
            && !matches!(source, AssistantWakeSource::UserMessage { .. })
        {
            return Ok(());
        }

        // Coalesce if a wake is already running for this Assistant.
        if let Ok(active) = self.active_wakes.lock()
            && active.contains_key(&assistant_id)
        {
            if let Ok(mut pending) = self.pending_wakes.lock() {
                pending.insert(assistant_id, source);
            }
            return Ok(());
        }

        let (snapshot, from_lease) = match self.resolve_brain_snapshot(service, &assistant_id)? {
            Some(pair) => pair,
            None => {
                if let Ok(mut pending) = self.pending_wakes.lock() {
                    pending.insert(assistant_id.clone(), source);
                }
                let _ = db(&service.database, |d| {
                    d.set_assistant_status(
                        &assistant_id,
                        AssistantStatus::AwaitingCredentials,
                        None,
                        true,
                    )
                });
                return Ok(());
            }
        };

        let (cancel_tx, cancel_rx) = watch::channel(false);
        if let Ok(mut active) = self.active_wakes.lock() {
            if active.contains_key(&assistant_id) {
                if let Ok(mut pending) = self.pending_wakes.lock() {
                    pending.insert(assistant_id, source);
                }
                return Ok(());
            }
            active.insert(assistant_id.clone(), cancel_tx);
        }

        let srv = service.clone();
        tokio::spawn(async move {
            run_brain_wake_turn(srv, assistant_id, source, snapshot, from_lease, cancel_rx).await;
        });
        Ok(())
    }

    pub(crate) fn resume_if_awaiting_credentials(&self, service: &Service, assistant_id: &str) {
        let pending = self
            .pending_wakes
            .lock()
            .ok()
            .and_then(|mut map| map.remove(assistant_id));
        let needs_status_heal = db(&service.database, |d| {
            Ok(d.get_assistant_summary(assistant_id)
                .is_ok_and(|s| s.status == AssistantStatus::AwaitingCredentials))
        })
        .unwrap_or(false);
        if let Some(source) = pending {
            let _ = self.trigger_wake(service, assistant_id.to_owned(), source);
        } else if needs_status_heal {
            let _ = db(&service.database, |d| {
                let open_decisions = !d.list_open_assistant_decisions(assistant_id, 1)?.is_empty();
                d.set_assistant_status(
                    assistant_id,
                    if open_decisions {
                        AssistantStatus::WaitingDecision
                    } else {
                        AssistantStatus::ArmedIdle
                    },
                    None,
                    false,
                )
            });
        }
        self.supervisor_notify.notify_one();
    }
}

async fn run_brain_wake_turn(
    service: Service,
    assistant_id: String,
    source: AssistantWakeSource,
    snapshot: Box<ProviderSnapshot>,
    from_lease: bool,
    mut cancel_rx: watch::Receiver<bool>,
) {
    let turn_id = Uuid::new_v4().to_string();
    let redactor = Redactor::new([snapshot.credential.clone()]);
    let mark_unread = !matches!(source, AssistantWakeSource::UserMessage { .. });

    let setup = db(&service.database, |d| {
        let (cfg, _) = d.get_assistant_config(&service.state_dir, &assistant_id)?;
        d.set_assistant_status(&assistant_id, AssistantStatus::Waking, None, mark_unread)?;
        d.append_assistant_event(
            &assistant_id,
            Some(&turn_id),
            &AssistantEventKind::WakeStarted {
                turn_id: turn_id.clone(),
                source: source.clone(),
                model: cfg.interactive_model.clone(),
            },
        )?;
        Ok(cfg)
    });

    let outcome: Result<()> = async {
        let cfg = setup?;
        let (static_system, dynamic_system, mut messages) =
            build_brain_prompt_context(&service, &assistant_id, &source)?;
        let tools = v1_tool_specs();
        let deadline = Instant::now() + BRAIN_TURN_TIMEOUT;
        let mut concluded = false;

        for _step in 0..MAX_CONTROL_STEPS {
            if *cancel_rx.borrow() {
                bail!("已取消当前助理推理轮次");
            }
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .context("助理单轮推理超时（180s）")?;

            let step_fut = complete_control_step(
                &service.assistants.http_client,
                &snapshot,
                &cfg.interactive_model,
                cfg.effort,
                &static_system,
                &dynamic_system,
                &tools,
                &messages,
                remaining,
            );
            let step_resp = tokio::select! {
                res = step_fut => res?,
                _ = cancel_rx.changed() => {
                    bail!("已取消当前助理推理轮次");
                }
            };

            if step_resp.tool_calls.is_empty() {
                let text = redactor.text(step_resp.text.trim());
                let final_text = if text.is_empty() {
                    "已完成当前状态检查。".to_owned()
                } else {
                    text
                };
                db(&service.database, |d| {
                    d.append_assistant_event(
                        &assistant_id,
                        Some(&turn_id),
                        &AssistantEventKind::AssistantText {
                            turn_id: turn_id.clone(),
                            text: final_text,
                        },
                    )
                })?;
                concluded = true;
                break;
            }

            let mut results = Vec::with_capacity(step_resp.tool_calls.len());
            let mut turn_done = false;
            for call in &step_resp.tool_calls {
                let exec =
                    execute_brain_tool(&service, &assistant_id, &turn_id, call, &redactor).await;
                let _ = db(&service.database, |d| {
                    d.append_assistant_event(
                        &assistant_id,
                        Some(&turn_id),
                        &AssistantEventKind::ControlTool {
                            turn_id: turn_id.clone(),
                            tool_call_id: call.id.clone(),
                            name: call.name.clone(),
                            summary: exec.ui_summary.clone(),
                            is_error: exec.is_error,
                        },
                    )
                });
                results.push((call.id.clone(), exec.tool_output, exec.is_error));
                if exec.concludes_turn {
                    turn_done = true;
                    break;
                }
            }

            messages.push(BrainTurnMessage::Assistant {
                text: redactor.text(&step_resp.text),
                tool_calls: step_resp.tool_calls,
            });
            messages.push(BrainTurnMessage::ToolResults { results });

            if turn_done {
                concluded = true;
                break;
            }
        }

        if !concluded {
            db(&service.database, |d| {
                d.append_assistant_event(
                    &assistant_id,
                    Some(&turn_id),
                    &AssistantEventKind::AssistantText {
                        turn_id: turn_id.clone(),
                        text: format!(
                            "已达到单轮控制步数上限（{MAX_CONTROL_STEPS} 步），已暂停进一步探查；如需继续请发送指令。"
                        ),
                    },
                )
            })?;
        }
        Ok(())
    }
    .await;

    match outcome {
        Ok(()) => {
            let _ = db(&service.database, |d| {
                let has_open_decision = !d
                    .list_open_assistant_decisions(&assistant_id, 1)?
                    .is_empty();
                let next_status = if has_open_decision {
                    AssistantStatus::WaitingDecision
                } else {
                    AssistantStatus::ArmedIdle
                };
                d.db.execute(
                    "UPDATE assistants SET consecutive_failures = 0 WHERE id = ?1",
                    [&assistant_id],
                )?;
                d.set_assistant_status(&assistant_id, next_status, None, has_open_decision)?;
                d.append_assistant_event(
                    &assistant_id,
                    Some(&turn_id),
                    &AssistantEventKind::TurnState {
                        turn_id: turn_id.clone(),
                        failed: false,
                        message: None,
                    },
                )
            });
        }
        Err(err) => {
            let is_auth = err.is::<HttpAuthFailed>();
            let clean_msg = redactor.text(&err.to_string());
            let _ = db(&service.database, |d| {
                if is_auth && from_lease {
                    d.db.execute(
                        "UPDATE assistants
                         SET lease_state = 'auth_failed',
                             status = 'lease_error',
                             unread = 1,
                             state_seq = state_seq + 1
                         WHERE id = ?1",
                        [&assistant_id],
                    )?;
                } else {
                    let has_open_decision = !d
                        .list_open_assistant_decisions(&assistant_id, 1)?
                        .is_empty();
                    let next_status = if has_open_decision {
                        AssistantStatus::WaitingDecision
                    } else {
                        AssistantStatus::ArmedIdle
                    };
                    d.set_assistant_status(&assistant_id, next_status, None, true)?;
                }
                d.append_assistant_event(
                    &assistant_id,
                    Some(&turn_id),
                    &AssistantEventKind::TurnState {
                        turn_id: turn_id.clone(),
                        failed: true,
                        message: Some(clean_msg),
                    },
                )
            });
        }
    }

    if let Ok(mut active) = service.assistants.active_wakes.lock() {
        active.remove(&assistant_id);
    }

    // Drain any coalesced wake that arrived while `Waking` was active.
    let next_pending = service
        .assistants
        .pending_wakes
        .lock()
        .ok()
        .and_then(|mut map| map.remove(&assistant_id));
    if let Some(next_source) = next_pending {
        let _ = service
            .assistants
            .trigger_wake(&service, assistant_id, next_source);
    }
}

fn build_brain_prompt_context(
    service: &Service,
    assistant_id: &str,
    source: &AssistantWakeSource,
) -> Result<(String, String, Vec<BrainTurnMessage>)> {
    db(&service.database, |d| {
        let detail = d.get_assistant_detail(&service.state_dir, assistant_id)?;
        let instructions = match d.read_assistant_memory_file(
            &service.state_dir,
            assistant_id,
            "INSTRUCTIONS.md",
            true,
        )? {
            Response::AssistantMemoryFile { content, .. } => content,
            _ => String::new(),
        };
        let memory = match d.read_assistant_memory_file(
            &service.state_dir,
            assistant_id,
            "MEMORY.md",
            true,
        )? {
            Response::AssistantMemoryFile { content, .. } => content,
            _ => String::new(),
        };

        let mut projects_desc = Vec::new();
        for scope in &detail.config.authorized_projects {
            if let Ok(p) = d.project(&scope.project_id) {
                projects_desc.push(format!(
                    "- `{}` (project_id: `{}`, path: `{}`, auth_state: `{:?}`)",
                    p.name, p.id, p.path, scope.auth_state
                ));
            }
        }

        let static_system = format!(
            "你是 Continue 环境助理「{}」（Control-Plane Steward）。\n\
             你负责理解用户目标、只读探查已授权项目（`project_inspect` / `task_inspect`）、维护长期项目记忆（`memory_read` / `memory_update`），\n\
             并将具体编码、构建与测试工作拆解为可核对的执行任务计划（`propose_task_plan`），或用 `post_to_user` 向用户汇报清晰结论。\n\
             重要边界：\n\
             1. 你自身不直接修改代码或运行任意 Shell；所有代码改动必须通过 `propose_task_plan` 交由原生执行 Agent（默认 `{}`）完成。\n\
             2. 当前自治级别为 `{:?}`：涉及执行新任务时请调用 `propose_task_plan` 提交结构化计划等待用户确认；纯问答、进度汇总或记忆查询请直接调用 `post_to_user`。\n\
             3. 评估任务变更时务必结合 `attribution_state`（当为 `ExternalWorkdir` 或 `SharedOrIncomplete` 时，不得仅凭根目录 `changed_files` 推断任务成功）。\n\n\
             ## 用户指令（INSTRUCTIONS.md，只读）\n{}\n\n\
             ## 持久项目记忆（MEMORY.md）\n{}",
            detail.summary.name,
            detail.config.default_worker_agent,
            detail.summary.autonomy_mode,
            instructions.trim(),
            memory.trim(),
        );

        let mut active_lines = Vec::new();
        for t in &detail.active_tasks {
            active_lines.push(format!(
                "- [{:?}] `{}` (session_id: `{}`, agent: `{}`, stewardship: `{:?}`, attribution: `{:?}`)",
                t.status,
                t.title,
                t.session_id,
                t.agent,
                t.stewardship_mode,
                t.attribution_state
            ));
        }
        let (recent_settled, _) =
            d.list_assistant_tasks(assistant_id, ManagedTaskFilter::Settled, Some(8), None)?;
        for t in &recent_settled {
            active_lines.push(format!(
                "- [已结束 {:?}] `{}` (session_id: `{}`, files: {:?}, +{:0}/-{:0}, attribution: `{:?}`, verdict: {})",
                t.status,
                t.title,
                t.session_id,
                t.changed_files.unwrap_or(0),
                t.added_lines.unwrap_or(0),
                t.removed_lines.unwrap_or(0),
                t.attribution_state,
                t.last_verdict.as_deref().unwrap_or("无")
            ));
        }

        let dynamic_system = format!(
            "## 已授权项目列表\n{}\n\n## 当前与最近托管任务\n{}",
            if projects_desc.is_empty() {
                "（未绑定特定项目，允许通用工作区：true）".to_owned()
            } else {
                projects_desc.join("\n")
            },
            if active_lines.is_empty() {
                "（暂无托管任务）".to_owned()
            } else {
                active_lines.join("\n")
            }
        );

        let (handoff_opt, seg_events) = d.active_segment_events_for_prompt(assistant_id, 48)?;
        let mut messages = Vec::new();
        if let Some(handoff) = handoff_opt {
            messages.push(BrainTurnMessage::User {
                text: format!("【前序上下文摘要】\n{handoff}"),
            });
            messages.push(BrainTurnMessage::Assistant {
                text: "已加载前序上下文摘要。".into(),
                tool_calls: Vec::new(),
            });
        }

        for ev in seg_events {
            match ev.event {
                AssistantEventKind::UserMessage { text, .. } => {
                    messages.push(BrainTurnMessage::User { text });
                }
                AssistantEventKind::AssistantText { text, .. } => {
                    messages.push(BrainTurnMessage::Assistant {
                        text,
                        tool_calls: Vec::new(),
                    });
                }
                AssistantEventKind::DecisionRequested { decision } => {
                    if let AssistantDecisionItem::TaskPlan { title, items, .. } = *decision {
                        messages.push(BrainTurnMessage::Assistant {
                            text: format!(
                                "已提交任务计划「{title}」（共 {} 项子任务）。",
                                items.len()
                            ),
                            tool_calls: Vec::new(),
                        });
                    }
                }
                AssistantEventKind::DecisionResolved { resolution, .. } => {
                    messages.push(BrainTurnMessage::User {
                        text: format!("【用户计划确认结果】{resolution}"),
                    });
                }
                _ => {}
            }
        }

        // Ensure the turn ends with a concrete user-role prompt describing the wake trigger.
        let wake_prompt = match source {
            AssistantWakeSource::UserMessage { .. } => None,
            AssistantWakeSource::ManagedTaskEvent {
                session_id,
                task_title,
                detail,
            } => Some(format!(
                "【托管任务状态更新】任务「{task_title}」（session_id: `{session_id}`）已结束：{detail}\n\
                 请调用 `task_inspect` 核对结果（注意检查 `attribution_state`），并调用 `post_to_user` 向用户汇总进展与下一步建议。"
            )),
            AssistantWakeSource::ManualPatrol => Some(
                "【手动巡检触发】请检查当前已授权项目与托管任务状态，并用 `post_to_user` 汇报简明进展。".into(),
            ),
            other => Some(format!("【后台事件唤醒】触发源：{other:?}，请检查状态并处理。")),
        };
        if let Some(prompt) = wake_prompt {
            messages.push(BrainTurnMessage::User { text: prompt });
        } else if !matches!(messages.last(), Some(BrainTurnMessage::User { .. })) {
            messages.push(BrainTurnMessage::User {
                text: "请处理当前请求。".into(),
            });
        }

        Ok((static_system, dynamic_system, messages))
    })
}

/// Handle Assistant RPCs dispatched from `main.rs`.
pub(crate) async fn handle_request(
    service: &Service,
    connection_id: u64,
    request: Request,
) -> Result<Response> {
    match request {
        Request::ListAssistants => {
            let assistants = service.read_pool.read(|d| d.list_assistants()).await?;
            Ok(Response::Assistants { assistants })
        }
        Request::GetAssistant {
            assistant_id,
            control_provider,
            worker_provider,
        } => {
            service.assistants.cache_connection_credentials(
                connection_id,
                &assistant_id,
                control_provider,
                worker_provider,
            );
            service
                .assistants
                .resume_if_awaiting_credentials(service, &assistant_id);
            let state_dir = service.state_dir.clone();
            let detail = service
                .read_pool
                .read(move |d| d.get_assistant_detail(&state_dir, &assistant_id))
                .await?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::ListAssistantTasks {
            assistant_id,
            filter,
            limit,
            before,
        } => {
            let (tasks, next) = service
                .read_pool
                .read(move |d| {
                    d.list_assistant_tasks(&assistant_id, filter, limit, before.as_ref())
                })
                .await?;
            Ok(Response::AssistantTasks { tasks, next })
        }
        Request::CreateAssistant { input } => {
            let state_dir = service.state_dir.clone();
            let detail = db(&service.database, |d| {
                d.create_assistant(&state_dir, &input)
            })?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::UpdateAssistant {
            assistant_id,
            input,
        } => {
            let state_dir = service.state_dir.clone();
            let detail = db(&service.database, |d| {
                d.update_assistant(&state_dir, &assistant_id, &input)
            })?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::GrantAssistantLease {
            assistant_id,
            lease,
        } => {
            let (epoch, _) = db(&service.database, |d| {
                d.grant_assistant_lease_meta(&assistant_id)
            })?;
            AssistantHub::write_lease_file(&service.state_dir, &assistant_id, epoch, &lease)?;
            service
                .assistants
                .resume_if_awaiting_credentials(service, &assistant_id);
            let detail = db(&service.database, |d| {
                d.get_assistant_detail(&service.state_dir, &assistant_id)
            })?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::RefreshAssistantLease {
            assistant_id,
            expected_lease_epoch,
            lease,
        } => {
            let summary = db(&service.database, |d| {
                d.refresh_assistant_lease_meta(&assistant_id, expected_lease_epoch)
            })?;
            AssistantHub::write_lease_file(
                &service.state_dir,
                &assistant_id,
                summary.lease_epoch,
                &lease,
            )?;
            let detail = db(&service.database, |d| {
                d.get_assistant_detail(&service.state_dir, &assistant_id)
            })?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::RevokeAssistantLease { assistant_id } => {
            let _ = db(&service.database, |d| {
                d.revoke_assistant_lease_meta(&service.state_dir, &assistant_id)
            })?;
            let detail = db(&service.database, |d| {
                d.get_assistant_detail(&service.state_dir, &assistant_id)
            })?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::ReauthorizeAssistantProject {
            assistant_id,
            project_id,
        } => {
            let detail = db(&service.database, |d| {
                d.reauthorize_assistant_project(&service.state_dir, &assistant_id, &project_id)
            })?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::SetAssistantPaused {
            assistant_id,
            paused,
        } => {
            let _ = db(&service.database, |d| {
                d.set_assistant_paused(&assistant_id, paused, None)
            })?;
            if !paused {
                service.assistants.supervisor_notify.notify_one();
            }
            let detail = db(&service.database, |d| {
                d.get_assistant_detail(&service.state_dir, &assistant_id)
            })?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::WakeAssistantNow {
            assistant_id,
            note,
            control_provider,
        } => {
            service.assistants.cache_connection_credentials(
                connection_id,
                &assistant_id,
                control_provider,
                None,
            );
            if let Some(text) = note.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let req_id = format!("patrol:{}", Uuid::new_v4());
                db(&service.database, |d| {
                    d.append_assistant_event(
                        &assistant_id,
                        None,
                        &AssistantEventKind::UserMessage {
                            request_id: req_id,
                            text: format!("【手动巡检备注】{text}"),
                        },
                    )
                })?;
            }
            service.assistants.trigger_wake(
                service,
                assistant_id,
                AssistantWakeSource::ManualPatrol,
            )?;
            Ok(Response::Accepted { duplicate: false })
        }
        Request::DeleteAssistant { assistant_id } => {
            let _ = service.assistants.cancel_turn(&assistant_id);
            let managed_sessions = db(&service.database, |d| {
                d.delete_assistant(&service.state_dir, &assistant_id)
            })?;
            for sid in managed_sessions {
                let _ = service.lifecycle.release_assistant_owner(&sid);
            }
            if let Ok(mut creds) = service.assistants.ephemeral_creds.lock() {
                creds.remove(&assistant_id);
            }
            Ok(Response::Ok)
        }
        Request::SendAssistantMessage {
            assistant_id,
            request_id,
            text,
            control_provider,
        } => {
            let trimmed = text.trim();
            if trimmed.is_empty() || trimmed.len() > 128 * 1024 {
                bail!("消息内容不能为空且不能超过 128 KiB");
            }
            if request_id.trim().is_empty() || request_id.len() > 128 {
                bail!("无效的请求 ID");
            }
            service.assistants.cache_connection_credentials(
                connection_id,
                &assistant_id,
                control_provider,
                None,
            );
            let duplicate = db(&service.database, |d| {
                if d.assistant_user_message_already_accepted(&assistant_id, &request_id)? {
                    return Ok(true);
                }
                d.append_assistant_event(
                    &assistant_id,
                    None,
                    &AssistantEventKind::UserMessage {
                        request_id: request_id.clone(),
                        text: trimmed.to_owned(),
                    },
                )?;
                Ok(false)
            })?;
            if duplicate {
                return Ok(Response::Accepted { duplicate: true });
            }
            service.assistants.trigger_wake(
                service,
                assistant_id,
                AssistantWakeSource::UserMessage { request_id },
            )?;
            Ok(Response::Accepted { duplicate: false })
        }
        Request::CancelAssistantTurn { assistant_id } => {
            let _ = service.assistants.cancel_turn(&assistant_id);
            Ok(Response::Ok)
        }
        Request::MarkAssistantUnread {
            assistant_id,
            unread,
            expected_last_event_seq,
        } => {
            let _ = db(&service.database, |d| {
                d.mark_assistant_unread(&assistant_id, unread, expected_last_event_seq)
            })?;
            Ok(Response::Ok)
        }
        Request::AssistantHistory {
            assistant_id,
            before_seq,
            limit,
        } => {
            let (summary, events, has_more) = service
                .read_pool
                .read(move |d| d.assistant_history(&assistant_id, before_seq, limit))
                .await?;
            Ok(Response::AssistantEvents {
                summary: Box::new(summary),
                events,
                has_more,
            })
        }
        Request::PollAssistantSync {
            assistant_id,
            after_seq,
            wait_ms,
        } => {
            let wait = Duration::from_millis(wait_ms.unwrap_or(0).min(10_000));
            let deadline = tokio::time::Instant::now() + wait;
            loop {
                let notified = service.state_hub.notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();

                let aid = assistant_id.clone();
                let (summary, events, has_more) = service
                    .read_pool
                    .read(move |d| d.assistant_events_after(&aid, after_seq, 64))
                    .await?;
                if !events.is_empty() || wait.is_zero() || tokio::time::Instant::now() >= deadline {
                    return Ok(Response::AssistantEvents {
                        summary: Box::new(summary),
                        events,
                        has_more,
                    });
                }
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                if remaining.is_zero() {
                    return Ok(Response::AssistantEvents {
                        summary: Box::new(summary),
                        events,
                        has_more,
                    });
                }
                let _ = tokio::time::timeout(remaining, notified).await;
            }
        }
        Request::DecideAssistantPlan {
            assistant_id,
            decision_id,
            approved,
            approved_launches,
            control_provider,
            worker_provider,
        } => {
            service.assistants.cache_connection_credentials(
                connection_id,
                &assistant_id,
                control_provider,
                worker_provider,
            );
            let created = db(&service.database, |d| {
                d.decide_assistant_plan_atomic(
                    &service.state_dir,
                    &assistant_id,
                    &decision_id,
                    approved,
                    &approved_launches,
                )
            })?;
            for task in &created {
                let _ = service
                    .lifecycle
                    .bind_assistant_owner(&task.session_id, &assistant_id);
            }
            if !created.is_empty() {
                service.assistants.supervisor_notify.notify_one();
            }
            let detail = db(&service.database, |d| {
                d.get_assistant_detail(&service.state_dir, &assistant_id)
            })?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::AdoptManagedSession {
            assistant_id,
            session_id,
            done_when,
        } => {
            let _ = db(&service.database, |d| {
                d.adopt_managed_session(&assistant_id, &session_id, done_when.as_deref())
            })?;
            let _ = service
                .lifecycle
                .bind_assistant_owner(&session_id, &assistant_id);
            let session = db(&service.database, |d| {
                let mut s = d.session(&session_id)?;
                d.project_session_recovery(&mut s)?;
                Ok(s)
            })?;
            Ok(Response::Session { session })
        }
        Request::SetSessionStewardship { session_id, mode } => {
            let session = db(&service.database, |d| {
                d.set_session_stewardship(&session_id, mode)
            })?;
            match (session.assistant_id.as_deref(), session.stewardship_mode) {
                (Some(aid), Some(continue_protocol::StewardshipMode::AssistantManaged)) => {
                    let _ = service.lifecycle.bind_assistant_owner(&session_id, aid);
                }
                _ => {
                    let _ = service.lifecycle.release_assistant_owner(&session_id);
                }
            }
            Ok(Response::Session { session })
        }
        Request::CompactAssistantSegment {
            assistant_id,
            control_provider,
        } => {
            service.assistants.cache_connection_credentials(
                connection_id,
                &assistant_id,
                control_provider,
                None,
            );
            let summary_text = summarize_segment_for_compaction(service, &assistant_id).await?;
            let _ = db(&service.database, |d| {
                d.rotate_assistant_segment(&assistant_id, &summary_text)
            })?;
            let (summary, events, has_more) = db(&service.database, |d| {
                d.assistant_history(&assistant_id, None, Some(24))
            })?;
            Ok(Response::AssistantEvents {
                summary: Box::new(summary),
                events,
                has_more,
            })
        }
        Request::ReadAssistantMemory {
            assistant_id,
            rel_path,
        } => {
            let state_dir = service.state_dir.clone();
            service
                .read_pool
                .read(move |d| {
                    d.read_assistant_memory_file(&state_dir, &assistant_id, &rel_path, false)
                })
                .await
        }
        Request::WriteAssistantMemory {
            assistant_id,
            rel_path,
            content,
            expected_sha256,
        } => db(&service.database, |d| {
            d.write_assistant_memory_file(
                &service.state_dir,
                &assistant_id,
                &rel_path,
                &content,
                expected_sha256.as_deref(),
                false,
            )
        }),
        _ => bail!("未知的助理请求"),
    }
}

async fn summarize_segment_for_compaction(service: &Service, assistant_id: &str) -> Result<String> {
    let (_, events) = db(&service.database, |d| {
        d.active_segment_events_for_prompt(assistant_id, 64)
    })?;
    if events.is_empty() {
        return Ok("当前上下文分段为空，已开启新分段。".into());
    }
    if let Ok(Some((snapshot, _))) = service
        .assistants
        .resolve_brain_snapshot(service, assistant_id)
    {
        let cfg = db(&service.database, |d| {
            Ok(d.get_assistant_config(&service.state_dir, assistant_id)?.0)
        })?;
        let mut transcript = String::new();
        for ev in &events {
            match &ev.event {
                AssistantEventKind::UserMessage { text, .. } => {
                    transcript.push_str(&format!("用户：{}\n", continue_log::clip_utf8(text, 600)));
                }
                AssistantEventKind::AssistantText { text, .. } => {
                    transcript.push_str(&format!("助理：{}\n", continue_log::clip_utf8(text, 600)));
                }
                AssistantEventKind::DecisionResolved { resolution, .. } => {
                    transcript.push_str(&format!("决策：{resolution}\n"));
                }
                _ => {}
            }
        }
        if let Ok(resp) = complete_control_step(
            &service.assistants.http_client,
            &snapshot,
            &cfg.interactive_model,
            None,
            "请将以下助理会话历史压缩为 200 字以内的结构化交接摘要，保留用户核心目标、已完成任务、未决事项与关键约束。",
            "",
            &[],
            &[BrainTurnMessage::User { text: transcript }],
            Duration::from_secs(30),
        )
        .await
            && !resp.text.trim().is_empty()
        {
            return Ok(continue_log::clip_utf8(resp.text.trim(), 4096));
        }
    }
    Ok(format!(
        "已归档前序分段（共 {} 条助理事件），托管任务与 MEMORY.md 状态已完整保留。",
        events.len()
    ))
}

/// Background task supervisor loop: settles completed Worker sessions, retires idle CLI processes,
/// promotes FIFO `Queued` tasks across projects, and wakes the Assistant Brain for summaries.
pub(crate) async fn run_supervisor_loop(service: Service) {
    loop {
        let state_notified = service.state_hub.notify.notified();
        let sup_notified = service.assistants.supervisor_notify.notified();
        let drain_notified = service.lifecycle.drain_wake.notified();
        tokio::pin!(state_notified);
        tokio::pin!(sup_notified);
        tokio::pin!(drain_notified);
        state_notified.as_mut().enable();
        sup_notified.as_mut().enable();
        drain_notified.as_mut().enable();

        if *service.lifecycle.draining.read().await {
            return;
        }

        let _ = reconcile_active_managed_tasks(&service).await;
        let _ = pump_queued_managed_tasks(&service).await;

        tokio::select! {
            _ = state_notified => {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            _ = sup_notified => {}
            _ = tokio::time::sleep(Duration::from_secs(2)) => {}
            _ = drain_notified => {
                if *service.lifecycle.draining.read().await {
                    return;
                }
            }
        }
    }
}

async fn reconcile_active_managed_tasks(service: &Service) -> Result<()> {
    let active_rows: Vec<(String, String, Option<String>, String, u64)> =
        db(&service.database, |d| {
            let mut stmt = d.db.prepare_cached(
                "SELECT session_id, assistant_id, project_id, status, stewardship_epoch
                 FROM assistant_managed_tasks
                 WHERE stewardship_mode = 'assistant_managed'
                   AND status IN ('running', 'waiting_approval', 'reviewing')",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, String>(3)?,
                        u64::try_from(r.get::<_, i64>(4)?.max(0)).unwrap_or(1),
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })?;

    for (sid, assistant_id, user_project_id, cur_task_status, epoch) in active_rows {
        let Ok(session) = db(&service.database, |d| d.session(&sid)) else {
            continue;
        };
        match session.status {
            Status::Waiting => {
                if cur_task_status != "waiting_approval" {
                    let _ = db(&service.database, |d| {
                        d.revert_managed_task_to_queued_or_failed(
                            &sid,
                            ManagedTaskStatus::WaitingApproval,
                            None,
                        )
                    });
                }
            }
            Status::Running => {
                if cur_task_status == "waiting_approval" {
                    let _ = db(&service.database, |d| {
                        d.revert_managed_task_to_queued_or_failed(
                            &sid,
                            ManagedTaskStatus::Running,
                            None,
                        )
                    });
                }
            }
            Status::Ready => {
                // Newly claimed task still launching its initial turn; leave as `running`.
            }
            Status::Completed | Status::Failed | Status::Stopped | Status::Unknown => {
                let target_status = match session.status {
                    Status::Completed => ManagedTaskStatus::Accepted,
                    Status::Stopped => ManagedTaskStatus::Stopped,
                    Status::Failed | Status::Unknown => ManagedTaskStatus::Failed,
                    _ => unreachable!(),
                };
                let attribution =
                    compute_task_attribution(service, &sid, user_project_id.as_deref()).await;
                let verdict = extract_latest_session_summary(service, &sid);
                let settled = db(&service.database, |d| {
                    d.settle_managed_task_from_worker(
                        &sid,
                        epoch,
                        target_status,
                        attribution,
                        verdict.as_deref(),
                    )
                })?;
                let Some(record) = settled else {
                    continue;
                };

                let _ = db(&service.database, |d| {
                    d.append_assistant_event(
                        &assistant_id,
                        None,
                        &AssistantEventKind::ManagedTaskCard {
                            task: Box::new(record.clone()),
                        },
                    )
                });

                // Retire idle Worker CLI process under the 64-session host cap unless actively focused.
                let _ = service.lifecycle.release_assistant_owner(&sid);
                if !service.state_hub.is_session_focused(&sid) {
                    let _ = runtime::close(&service.database, &service.runs, &sid, true).await;
                }

                let remaining_active: u32 = db(&service.database, |d| {
                    Ok(d.db.query_row(
                        "SELECT COUNT(*) FROM assistant_managed_tasks
                         WHERE assistant_id = ?1
                           AND stewardship_mode = 'assistant_managed'
                           AND status IN ('queued', 'running', 'waiting_approval', 'reviewing')",
                        [&assistant_id],
                        |r| r.get(0),
                    )?)
                })
                .unwrap_or(0);

                if remaining_active == 0 || target_status == ManagedTaskStatus::Failed {
                    let detail = format!(
                        "状态={:?}, 归属={:?}, 摘要={}",
                        record.status,
                        record.attribution_state,
                        record.last_verdict.as_deref().unwrap_or("无")
                    );
                    let _ = service.assistants.trigger_wake(
                        service,
                        assistant_id,
                        AssistantWakeSource::ManagedTaskEvent {
                            session_id: sid,
                            task_title: record.title,
                            detail,
                        },
                    );
                }
            }
        }
    }
    Ok(())
}

async fn compute_task_attribution(
    service: &Service,
    session_id: &str,
    user_project_id: Option<&str>,
) -> ChangeAttributionState {
    if let Some(pid) = user_project_id
        && let Ok(project) = db(&service.database, |d| d.project(pid))
        && let Ok(canonical_proj) = tokio::fs::canonicalize(&project.path).await
        && let Some(resolved_cwd) =
            agent_workdir::resolve_terminal_cwd(service, &project, Some(session_id), None).await
    {
        let canonical_cwd = tokio::fs::canonicalize(&resolved_cwd)
            .await
            .unwrap_or(resolved_cwd);
        if !canonical_cwd.starts_with(&canonical_proj) {
            return ChangeAttributionState::ExternalWorkdir;
        }
    }

    let snapshot_clean = db(&service.database, |d| {
        use rusqlite::OptionalExtension;
        let raw: Option<String> =
            d.db.query_row(
                "SELECT data FROM turn_changes
                 WHERE session_id = ?1 AND data IS NOT NULL
                 ORDER BY rowid DESC LIMIT 1",
                [session_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(json_str) = raw else {
            return Ok(false);
        };
        let v: serde_json::Value = serde_json::from_str(&json_str)?;
        let summary = v
            .get("changes")
            .and_then(|c| c.get("summary"))
            .unwrap_or(&v);
        let unavailable = summary.get("unavailable").is_some_and(|u| !u.is_null());
        let truncated = summary
            .get("truncated")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        Ok(!unavailable && !truncated)
    })
    .unwrap_or(false);

    if snapshot_clean {
        ChangeAttributionState::IsolatedRoot
    } else {
        ChangeAttributionState::SharedOrIncomplete
    }
}

fn extract_latest_session_summary(service: &Service, session_id: &str) -> Option<String> {
    db(&service.database, |d| {
        let (events, _) = d.events(session_id, 0.0)?;
        for ev in events.iter().rev() {
            match &ev.event {
                continue_protocol::EventKind::Text { text } if !text.trim().is_empty() => {
                    return Ok(Some(continue_log::clip_utf8(text.trim(), 360)));
                }
                continue_protocol::EventKind::State {
                    status: Status::Failed,
                    message: Some(msg),
                } if !msg.trim().is_empty() => {
                    return Ok(Some(continue_log::clip_utf8(msg.trim(), 360)));
                }
                _ => {}
            }
        }
        Ok(None)
    })
    .ok()
    .flatten()
}

async fn pump_queued_managed_tasks(service: &Service) -> Result<()> {
    let queued_sids = db(&service.database, |d| d.queued_managed_task_session_ids())?;
    for sid in queued_sids {
        let Some(assistant_id) = db(&service.database, |d| {
            Ok(d.assistant_owner_for_session(&sid)?.map(|(aid, _)| aid))
        })?
        else {
            continue;
        };

        let Some(worker_provider) = service
            .assistants
            .resolve_worker_provider(service, &assistant_id)?
        else {
            let _ = db(&service.database, |d| {
                d.set_assistant_status(
                    &assistant_id,
                    AssistantStatus::AwaitingCredentials,
                    None,
                    true,
                )
            });
            continue;
        };

        let claimed = db(&service.database, |d| {
            d.try_claim_queued_managed_task_for_launch(&sid)
        })?;
        let Some((record, goal_prompt, epoch)) = claimed else {
            continue;
        };

        let _ = service
            .lifecycle
            .bind_assistant_owner(&sid, &record.assistant_id);

        let session = match db(&service.database, |d| d.session(&sid)) {
            Ok(s) => s,
            Err(err) => {
                let _ = db(&service.database, |d| {
                    d.revert_managed_task_to_queued_or_failed(
                        &sid,
                        ManagedTaskStatus::Failed,
                        Some(&err.to_string()),
                    )
                });
                continue;
            }
        };

        // Sanity-check locked session provider matches resolved worker_provider.
        if matches!(
            session.provider_selection,
            Some(ProviderSelection::Provider { .. })
        ) && matches!(worker_provider, TurnProvider::Cli)
        {
            let _ = db(&service.database, |d| {
                d.revert_managed_task_to_queued_or_failed(&sid, ManagedTaskStatus::Queued, None)?;
                d.set_assistant_status(
                    &assistant_id,
                    AssistantStatus::AwaitingCredentials,
                    None,
                    true,
                )
            });
            continue;
        }

        let req_id = format!("asst-launch:{sid}:{epoch}");
        let guard = match admission::Guard::reserve(&service.database, &req_id) {
            Ok(g) => g,
            Err(_) => continue,
        };
        let send_req = Request::Send {
            provider: Some(worker_provider),
            session_id: sid.clone(),
            request_id: req_id,
            text: goal_prompt,
            model: session.model.clone(),
            effort: session.effort,
            permission_mode: session.permission_mode.clone(),
        };
        let claims = Mutex::new(upgrade::ConnectionClaims::default());
        let liveness = peer_sessions::CallerLiveness::none();
        let origin = SubmissionOrigin::AssistantSteward {
            assistant_id: record.assistant_id.clone(),
            expected_epoch: epoch,
        };
        let dispatch_res = crate::dispatch_reserved_at(
            service,
            send_req,
            &claims,
            Some(guard),
            DispatchFrameContext {
                allow_queue: false,
                received_at: tokio::time::Instant::now(),
                hello_anchor: None,
                send_start_deadline: None,
                caller_liveness: &liveness,
                origin: &origin,
                connection_id: 0,
            },
        )
        .await;

        match dispatch_res {
            Ok(Response::Accepted { .. }) => {}
            Ok(Response::Error { message, .. }) => {
                let _ = service.lifecycle.release_assistant_owner(&sid);
                let _ = db(&service.database, |d| {
                    d.revert_managed_task_to_queued_or_failed(
                        &sid,
                        ManagedTaskStatus::Failed,
                        Some(&message),
                    )
                });
            }
            Err(error) => {
                let _ = service.lifecycle.release_assistant_owner(&sid);
                let msg = error.to_string();
                let _ = db(&service.database, |d| {
                    d.revert_managed_task_to_queued_or_failed(
                        &sid,
                        ManagedTaskStatus::Failed,
                        Some(&msg),
                    )
                });
            }
            _ => {}
        }
    }
    Ok(())
}
