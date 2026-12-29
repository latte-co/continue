//! Host-owned scheduled task execution engine.
//!
//! Runs inside `latte-continue-server` on both local and SSH hosts, evaluating due tasks against
//! wall-clock time (`SystemTime`) so macOS sleep/wake clock jumps are caught promptly.
use crate::{
    Service, admission, cron, dispatch_reserved_at, peer_sessions,
    runtime::{self, Database, RequestInterruptOutcome, Runs},
    schedule_store::{ClaimedTrigger, RequestTurnState, RunSlotReservation, providers_equivalent},
    store::StateHub,
    upgrade,
};
use anyhow::{Result, bail};
use chrono::{DateTime, Utc};
use continue_protocol::{
    EventKind, ProviderSelection, Request, Response, ScheduleOverlapPolicy, ScheduleSessionMode,
    ScheduledRun, ScheduledRunStatus, TurnProvider, peer,
};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use uuid::Uuid;

/// Wall-clock re-check interval so OS sleep/wake jumps are detected promptly.
const MAX_SLEEP_SLICE: Duration = Duration::from_secs(15);

/// Shared handle owned by `Service` to wake the scheduler loop and track client timezone defaults.
#[derive(Clone)]
pub(crate) struct SchedulerHandle {
    wake: Arc<tokio::sync::Notify>,
    default_timezone: Arc<Mutex<String>>,
}

impl SchedulerHandle {
    pub(crate) fn new() -> Self {
        Self {
            wake: Arc::new(tokio::sync::Notify::new()),
            default_timezone: Arc::new(Mutex::new(cron::default_host_timezone())),
        }
    }

    pub(crate) fn notify(&self) {
        self.wake.notify_one();
    }

    pub(crate) fn record_client_timezone(&self, tz: &str) {
        if cron::parse_timezone(tz).is_ok()
            && let Ok(mut guard) = self.default_timezone.lock()
        {
            *guard = tz.trim().to_owned();
        }
    }

    pub(crate) fn default_timezone(&self) -> String {
        self.default_timezone
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "UTC".to_owned())
    }
}

/// Long-running background scheduler loop bound to one `latte-continue-server` daemon.
pub(crate) async fn run_scheduler_loop(service: Service) {
    loop {
        let now_ts = cron::now_secs();
        let claimed = match runtime::db(&service.database, |d| d.claim_due_scheduled_tasks(now_ts))
        {
            Ok(items) => items,
            Err(error) => {
                tracing::warn!(
                    target: "continue_server::scheduler",
                    "failed to scan due scheduled tasks: {error:#}"
                );
                Vec::new()
            }
        };

        for item in claimed {
            let srv = service.clone();
            tokio::spawn(async move {
                if let Err(error) = execute_claimed_trigger(srv, item).await {
                    tracing::warn!(
                        target: "continue_server::scheduler",
                        "scheduled trigger execution failed: {error:#}"
                    );
                }
            });
        }

        let sleep_dur = match runtime::db(&service.database, |d| d.next_scheduled_wake_at()) {
            Ok(Some(next_at)) => {
                let delta = (next_at - cron::now_secs()).max(0.0);
                if delta <= 0.05 {
                    Duration::from_millis(50)
                } else {
                    Duration::from_secs_f64(delta).min(MAX_SLEEP_SLICE)
                }
            }
            _ => MAX_SLEEP_SLICE,
        };

        tokio::select! {
            _ = service.scheduler.wake.notified() => {},
            _ = tokio::time::sleep(sleep_dur) => {},
        }
    }
}

/// Execute one claimed trigger (scheduled, misfire catch-up, or manual run).
pub(crate) fn execute_claimed_trigger(
    service: Service,
    claimed: ClaimedTrigger,
) -> futures_util::future::BoxFuture<'static, Result<ScheduledRun>> {
    Box::pin(execute_claimed_trigger_inner(service, claimed))
}

async fn execute_claimed_trigger_inner(
    service: Service,
    claimed: ClaimedTrigger,
) -> Result<ScheduledRun> {
    let task = claimed.task;
    let run_id = Uuid::new_v4().to_string();
    let request_id = format!("sched:{}:{run_id}", task.id);

    // Atomically enforce overlap limits and reserve a running slot inside one SQLite
    // BEGIN IMMEDIATE transaction before any async work begins.
    let mut run = match runtime::db(&service.database, |d| {
        d.reserve_scheduled_run_slot(
            &task,
            claimed.trigger,
            claimed.scheduled_for,
            &run_id,
            &request_id,
        )
    })? {
        RunSlotReservation::Skipped(skipped) => return Ok(skipped),
        RunSlotReservation::Reserved(reserved) => reserved,
    };
    let started_at = run.started_at;

    // Validate & plan the target session before resolving App Provider credentials so
    // `ResolveLaunchConfig` is always bound to a concrete `session_id` and records SSH grants.
    enum SessionPlan {
        Existing(String),
        CreateNew {
            id: Uuid,
            title: String,
            bind_dedicated: bool,
        },
    }

    let plan_result: Result<SessionPlan> =
        runtime::db(&service.database, |d| match task.session_mode {
            ScheduleSessionMode::NewSession => Ok(SessionPlan::CreateNew {
                id: Uuid::new_v4(),
                title: format_run_session_title(&task.name, started_at, &task.timezone),
                bind_dedicated: false,
            }),
            ScheduleSessionMode::DedicatedSession => {
                if let Some(existing_id) = task.target_session_id.as_deref()
                    && let Ok(sess) = d.session(existing_id)
                {
                    let env_matches = sess.project_id == claimed.effective_project_id
                        && sess.agent == task.agent
                        && providers_equivalent(
                            sess.provider_selection.as_ref(),
                            task.provider_selection.as_ref(),
                        );
                    if env_matches {
                        if sess.archived {
                            bail!("专属对话已归档，请取消归档后再执行");
                        }
                        return Ok(SessionPlan::Existing(sess.id));
                    }
                }
                Ok(SessionPlan::CreateNew {
                    id: Uuid::new_v4(),
                    title: task.name.clone(),
                    bind_dedicated: true,
                })
            }
            ScheduleSessionMode::TargetSession => {
                let target_id = task
                    .target_session_id
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("未绑定目标对话"))?;
                let sess = d.session(target_id)?;
                if sess.archived {
                    bail!("绑定的目标对话已归档");
                }
                if d.side_parent(target_id)?.is_some() {
                    bail!("侧边聊天不支持定时触发");
                }
                if sess.agent != task.agent {
                    bail!(
                        "目标对话使用的 Agent（{}）与任务配置（{}）不一致",
                        sess.agent,
                        task.agent
                    );
                }
                if !providers_equivalent(
                    sess.provider_selection.as_ref(),
                    task.provider_selection.as_ref(),
                ) {
                    bail!("目标对话锁定的 Provider 与任务配置不一致");
                }
                if let Some(pid) = task.project_id.as_deref()
                    && sess.project_id != pid
                {
                    bail!("目标对话所属项目与任务配置不一致");
                }
                Ok(SessionPlan::Existing(sess.id))
            }
        });

    let session_plan = match plan_result {
        Ok(plan) => plan,
        Err(err) => {
            let reason = err.to_string();
            return Ok(fail_run(&service.database, run, reason).await);
        }
    };

    let (planned_session_id, is_new_session) = match &session_plan {
        SessionPlan::Existing(sid) => (sid.clone(), false),
        SessionPlan::CreateNew { id, .. } => (id.to_string(), true),
    };

    // Resolve TurnProvider without ever falling back from an App Provider to CLI defaults.
    // When Desktop is online, prefer live resolution over the SSH bridge so Desktop remains
    // authoritative (including revocations); when offline or bridge transport fails, resolve
    // from the host's synced offline App Provider & Agent ENV cache.
    let resolved_provider = match &task.provider_selection {
        None | Some(ProviderSelection::Cli) => service
            .offline_providers
            .lock()
            .ok()
            .and_then(|store| {
                store
                    .resolve_turn_provider(&task.agent, Some(&ProviderSelection::Cli))
                    .ok()
                    .flatten()
            })
            .unwrap_or(TurnProvider::Cli),
        Some(selection @ ProviderSelection::Provider { .. }) => {
            let offline_fallback = |bridge_err: &str| -> Result<TurnProvider, String> {
                let resolved = service
                    .offline_providers
                    .lock()
                    .map_err(|_| "离线 Provider 缓存锁异常".to_owned())?
                    .resolve_turn_provider(&task.agent, Some(selection))
                    .map_err(|e| format!("读取离线 Provider 缓存失败：{e}"))?;
                match resolved {
                    Some(provider) => Ok(provider),
                    None => Err(format!(
                        "桌面端未连接，且当前主机未同步 App Provider「{}」的离线凭证（请在桌面端「设置 → 模型提供商」中为当前环境启用并重新连接一次；未回退 CLI 默认）：{bridge_err}",
                        task.provider_name.as_deref().unwrap_or("已选提供商")
                    )),
                }
            };
            if service.peer_hub.has_bridge() {
                let (self_host_id, _) = service.peer_hub.self_identity();
                let res = service
                    .peer_hub
                    .query(peer::Query::ResolveLaunchConfig {
                        host_id: self_host_id,
                        agent: task.agent.clone(),
                        provider_selection: selection.clone(),
                        session_id: Some(planned_session_id.clone()),
                        provider_name: task.provider_name.clone(),
                        is_new_session,
                    })
                    .await;
                match res {
                    Ok(peer::QueryResult::LaunchConfig { provider }) => provider,
                    Ok(peer::QueryResult::Error { message, .. }) => {
                        let reason = format!(
                            "无法获取 App Provider「{}」凭证（未回退 CLI 默认）：{message}",
                            task.provider_name.as_deref().unwrap_or("已选提供商")
                        );
                        return runtime::db(&service.database, |d| {
                            d.settle_reserved_run_skipped(&run_id, &reason)
                        });
                    }
                    Ok(_) => {
                        return runtime::db(&service.database, |d| {
                            d.settle_reserved_run_skipped(
                                &run_id,
                                "桌面端返回了未知的 Provider 快照响应，未回退 CLI 默认执行",
                            )
                        });
                    }
                    Err(err) => match offline_fallback(&err.to_string()) {
                        Ok(provider) => provider,
                        Err(reason) => {
                            return runtime::db(&service.database, |d| {
                                d.settle_reserved_run_skipped(&run_id, &reason)
                            });
                        }
                    },
                }
            } else {
                match offline_fallback("当前无活跃的桌面端 SSH 桥接连接") {
                    Ok(provider) => provider,
                    Err(reason) => {
                        return runtime::db(&service.database, |d| {
                            d.settle_reserved_run_skipped(&run_id, &reason)
                        });
                    }
                }
            }
        }
    };

    // Materialize session & attach to the already-reserved run record.
    let session_result: Result<String> = runtime::db(&service.database, |d| {
        let sid = match session_plan {
            SessionPlan::Existing(existing_id) => existing_id,
            SessionPlan::CreateNew {
                id,
                title,
                bind_dedicated,
            } => {
                let run_tag = (!bind_dedicated).then(|| run_id.clone());
                let session = d.create_scheduled_session_with_id(
                    id,
                    claimed.effective_project_id.clone(),
                    title,
                    task.id.clone(),
                    run_tag,
                    task.agent.clone(),
                    task.model.clone(),
                    task.effort,
                    task.permission_mode.clone(),
                    task.provider_selection.clone(),
                    task.provider_name.clone(),
                )?;
                if bind_dedicated {
                    d.set_task_dedicated_session(&task.id, &session.id)?;
                }
                session.id
            }
        };
        d.attach_scheduled_run_session(&run_id, &sid)?;
        d.event(
            &sid,
            EventKind::ScheduledTrigger {
                request_id: request_id.clone(),
                task_id: task.id.clone(),
                task_name: task.name.clone(),
                run_id: run_id.clone(),
                trigger: claimed.trigger,
            },
        )?;
        Ok(sid)
    });

    let session_id = match session_result {
        Ok(sid) => {
            run.session_id = Some(sid.clone());
            sid
        }
        Err(err) => {
            let reason = err.to_string();
            return Ok(fail_run(&service.database, run, reason).await);
        }
    };

    let guard = match admission::Guard::reserve(&service.database, &request_id) {
        Ok(guard) => guard,
        Err(error) => return Ok(fail_run(&service.database, run, error.to_string()).await),
    };
    let send_request = if task.overlap_policy == ScheduleOverlapPolicy::Queue
        && task.session_mode != ScheduleSessionMode::NewSession
    {
        Request::SendQueued {
            provider: Some(resolved_provider),
            session_id: session_id.clone(),
            request_id: request_id.clone(),
            text: task.prompt.clone(),
            model: task.model.clone(),
            effort: task.effort,
            permission_mode: task.permission_mode.clone(),
        }
    } else {
        Request::Send {
            provider: Some(resolved_provider),
            session_id: session_id.clone(),
            request_id: request_id.clone(),
            text: task.prompt.clone(),
            model: task.model.clone(),
            effort: task.effort,
            permission_mode: task.permission_mode.clone(),
        }
    };

    let dispatch_service = service.clone();
    let sched_task_id = task.id.clone();
    let sched_run_id = run_id.clone();
    let dispatch_res = tokio::spawn(async move {
        let claims = Mutex::new(upgrade::ConnectionClaims::default());
        let liveness = peer_sessions::CallerLiveness::none();
        let origin = crate::assistant_store::SubmissionOrigin::ScheduledRun {
            task_id: sched_task_id,
            run_id: sched_run_id,
        };
        dispatch_reserved_at(
            &dispatch_service,
            send_request,
            &claims,
            Some(guard),
            crate::DispatchFrameContext {
                allow_queue: false,
                received_at: tokio::time::Instant::now(),
                hello_anchor: None,
                send_start_deadline: None,
                caller_liveness: &liveness,
                origin: &origin,
                connection_id: 0,
            },
        )
        .await
    })
    .await
    .map_err(|e| anyhow::anyhow!("定时任务派发任务异常：{e}"))?;

    let auto_release_runtime = task.session_mode == ScheduleSessionMode::NewSession;
    let message = match dispatch_res {
        Ok(Response::Accepted { .. }) | Ok(Response::MessageQueued { .. }) => {
            let monitor_db = service.database.clone();
            let monitor_runs = service.runs.clone();
            let monitor_hub = Arc::clone(&service.state_hub);
            let monitor_run_id = run_id.clone();
            let monitor_session_id = session_id.clone();
            let monitor_request_id = request_id.clone();
            let timeout = Duration::from_secs(task.timeout_secs);
            tokio::spawn(async move {
                monitor_scheduled_run(
                    monitor_db,
                    monitor_runs,
                    monitor_hub,
                    monitor_run_id,
                    monitor_session_id,
                    monitor_request_id,
                    timeout,
                    auto_release_runtime,
                )
                .await;
            });
            return Ok(run);
        }
        Ok(Response::Error { message, .. }) => message,
        Ok(_) => "定时任务提交返回了非预期响应".to_owned(),
        Err(error) => error.to_string(),
    };
    let run = fail_run(&service.database, run, message).await;
    if auto_release_runtime {
        release_idle_scheduled_session(
            &service.database,
            &service.runs,
            &service.state_hub,
            &session_id,
            &request_id,
        )
        .await;
    }
    Ok(run)
}

// A rolled-back settlement cannot wake the monitor. Retry just the idempotent
// write, never the dispatch or interrupt, and release the writer before sleeping.
async fn persist_settlement<T: Send + 'static>(
    database: &Database,
    run_id: &str,
    write: impl FnOnce(&crate::store::Store, &str) -> Result<T> + Clone + Send + 'static,
) -> T {
    let mut delay = Duration::from_secs(1);
    loop {
        let id = run_id.to_owned();
        let attempt = write.clone();
        match runtime::db_async(database, move |d| attempt(d, &id)).await {
            Ok(value) => return value,
            Err(error) => {
                tracing::warn!(%error, %run_id, "retrying scheduled run settlement");
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(Duration::from_secs(30));
            }
        }
    }
}

async fn settle_run(
    database: &Database,
    run_id: &str,
    status: ScheduledRunStatus,
    summary: Option<String>,
    error: Option<String>,
) {
    persist_settlement(database, run_id, move |d, id| {
        d.settle_scheduled_run(id, status, summary, error)
    })
    .await;
}

async fn fail_run(database: &Database, run: ScheduledRun, message: String) -> ScheduledRun {
    settle_run(
        database,
        &run.id,
        ScheduledRunStatus::Failed,
        None,
        Some(message.clone()),
    )
    .await;
    ScheduledRun {
        status: ScheduledRunStatus::Failed,
        finished_at: Some(cron::now_secs()),
        error_message: Some(message.clone()),
        summary: Some(message),
        ..run
    }
}

async fn release_idle_scheduled_session(
    database: &Database,
    runs: &Runs,
    state_hub: &StateHub,
    session_id: &str,
    request_id: &str,
) {
    if state_hub.is_session_focused(session_id) {
        return;
    }
    let can_release = runtime::db(database, |d| {
        let has_followup = d.has_subsequent_user_turn(session_id, request_id)?;
        let has_queued = d.has_pending_queue(session_id)?;
        Ok(!has_followup && !has_queued)
    })
    .unwrap_or(false);
    if !can_release {
        return;
    }
    // `only_if_idle: true` atomically verifies inside the runtime actor that no active turn,
    // pending approval, forwarded input, or background job exists before closing.
    let _ = runtime::close(database, runs, session_id, true).await;
}

#[allow(clippy::too_many_arguments)]
async fn settle_observed_run(
    database: &Database,
    runs: &Runs,
    state_hub: &StateHub,
    run_id: &str,
    session_id: &str,
    request_id: &str,
    status: ScheduledRunStatus,
    error: Option<String>,
    unrecallable_after_timeout: bool,
    timeout_mins: u64,
    auto_release_runtime: bool,
) {
    let summary = runtime::db(database, |d| {
        d.latest_assistant_summary_for_request(session_id, request_id)
    })
    .ok()
    .flatten();
    let err_msg = error.or_else(|| {
        if status == ScheduledRunStatus::Failed {
            Some("执行失败，请打开对话查看详情".to_owned())
        } else if unrecallable_after_timeout && status == ScheduledRunStatus::Completed {
            Some(format!(
                "已超过超时上限（{timeout_mins} 分钟），因消息已转发给 Agent 无法撤回，原生 Agent 已完成执行"
            ))
        } else {
            None
        }
    });
    settle_run(database, run_id, status, summary, err_msg).await;
    if auto_release_runtime {
        release_idle_scheduled_session(database, runs, state_hub, session_id, request_id).await;
    }
}

#[allow(clippy::too_many_arguments)]
async fn monitor_scheduled_run(
    database: Database,
    runs: Runs,
    state_hub: Arc<StateHub>,
    run_id: String,
    session_id: String,
    request_id: String,
    timeout: Duration,
    auto_release_runtime: bool,
) {
    let deadline = tokio::time::Instant::now() + timeout;
    let mins = (timeout.as_secs() / 60).max(1);
    let mut unrecallable_after_timeout = false;
    let Ok(mut changes) = runtime::db(&database, |d| Ok(d.subscribe_execution(&session_id))) else {
        tracing::error!("failed to subscribe to scheduled session");
        return;
    };
    let settle_timeout = async |interrupted: bool, after_reject: bool| {
        let note = if after_reject {
            format!("执行超过超时上限（{mins} 分钟），消息退回队列后已自动取消")
        } else {
            format!("执行超过超时上限（{mins} 分钟）已自动停止")
        };
        let (session, request) = (session_id.clone(), request_id.clone());
        let cancelled = persist_settlement(&database, &run_id, move |d, id| {
            d.settle_scheduled_timeout(id, &session, &request, interrupted, note)
        })
        .await;
        if cancelled {
            runtime::queue_cancelled(&runs, &session_id, &request_id).await;
        }
        if (interrupted || cancelled) && auto_release_runtime {
            release_idle_scheduled_session(&database, &runs, &state_hub, &session_id, &request_id)
                .await;
        }
        interrupted || cancelled
    };
    let unknown = async |message: String| {
        settle_run(
            &database,
            &run_id,
            ScheduledRunStatus::Unknown,
            None,
            Some(message),
        )
        .await;
    };
    let mut last_waiting = None;
    loop {
        let check = runtime::db(&database, |d| {
            d.request_turn_status(&session_id, &request_id)
        });

        let queued = matches!(check, Ok(RequestTurnState::Queued));
        match check {
            Ok(RequestTurnState::Queued) => {
                // Still waiting in FIFO queue (`pending` or `forwarded`) for an earlier turn.
            }
            Ok(state @ (RequestTurnState::Waiting | RequestTurnState::Running)) => {
                let waiting = matches!(state, RequestTurnState::Waiting);
                if last_waiting != Some(waiting)
                    && runtime::db(&database, |d| {
                        d.update_scheduled_run_waiting(&run_id, waiting)
                    })
                    .is_ok()
                {
                    last_waiting = Some(waiting);
                }
            }
            Ok(RequestTurnState::Settled { status, error }) => {
                settle_observed_run(
                    &database,
                    &runs,
                    &state_hub,
                    &run_id,
                    &session_id,
                    &request_id,
                    status,
                    error,
                    unrecallable_after_timeout,
                    mins,
                    auto_release_runtime,
                )
                .await;
                return;
            }
            Err(error) => {
                unknown(format!("监控任务状态失败：{error}")).await;
                return;
            }
        }

        let now_inst = tokio::time::Instant::now();
        if now_inst >= deadline {
            if !unrecallable_after_timeout {
                // Re-check terminal state right before cancelling so a turn that finished right
                // at the deadline settles accurately and never cancels a subsequent user turn.
                if let Ok(RequestTurnState::Settled { status, error }) =
                    runtime::db(&database, |d| {
                        d.request_turn_status(&session_id, &request_id)
                    })
                {
                    settle_observed_run(
                        &database,
                        &runs,
                        &state_hub,
                        &run_id,
                        &session_id,
                        &request_id,
                        status,
                        error,
                        false,
                        mins,
                        auto_release_runtime,
                    )
                    .await;
                    return;
                }

                if queued && settle_timeout(false, false).await {
                    return;
                }

                // Otherwise atomically interrupt ONLY if runtime owns `request_id`, and
                // inspect the explicit outcome before settling.
                match runtime::interrupt_if_request(&runs, &session_id, &request_id).await {
                    Ok(RequestInterruptOutcome::Interrupted) => {
                        settle_timeout(true, false).await;
                        return;
                    }
                    Ok(RequestInterruptOutcome::ForwardedUnrecallable) => {
                        // Already handed off to the native Agent while another turn is active.
                        // Do NOT interrupt the active user turn, do NOT claim "已自动停止", and
                        // do NOT release the active run slot while the Agent may still run it.
                        unrecallable_after_timeout = true;
                        let note = format!(
                            "已超过超时上限（{mins} 分钟），但消息已转发给 Agent 无法撤回，执行状态待确认，将继续跟踪直至结束"
                        );
                        let _ = runtime::db(&database, |d| {
                            d.mark_scheduled_run_unrecallable_timeout(&run_id, &note)
                        });
                    }
                    Ok(RequestInterruptOutcome::NotActive) => {
                        if let Ok(RequestTurnState::Settled { status, error }) =
                            runtime::db(&database, |d| {
                                d.request_turn_status(&session_id, &request_id)
                            })
                        {
                            settle_observed_run(
                                &database,
                                &runs,
                                &state_hub,
                                &run_id,
                                &session_id,
                                &request_id,
                                status,
                                error,
                                false,
                                mins,
                                auto_release_runtime,
                            )
                            .await;
                            return;
                        }
                        if runtime::has_live_actor(&runs, &session_id) {
                            // E.g. steered into another active turn (`InputsConsumed` already
                            // cleared `forwarded`, while the session turn is still running).
                            unrecallable_after_timeout = true;
                            let note = format!(
                                "已超过超时上限（{mins} 分钟），但消息已由 Agent 接收无法在不中断当前任务的情况下撤回，执行状态待确认，将继续跟踪直至结束"
                            );
                            let _ = runtime::db(&database, |d| {
                                d.mark_scheduled_run_unrecallable_timeout(&run_id, &note)
                            });
                        } else {
                            unknown(format!(
                                "执行超过超时上限（{mins} 分钟），未检测到活跃执行，执行状态待确认"
                            ))
                            .await;
                            return;
                        }
                    }
                    Err(error) => {
                        if let Ok(RequestTurnState::Settled { status, error }) =
                            runtime::db(&database, |d| {
                                d.request_turn_status(&session_id, &request_id)
                            })
                        {
                            settle_observed_run(
                                &database,
                                &runs,
                                &state_hub,
                                &run_id,
                                &session_id,
                                &request_id,
                                status,
                                error,
                                false,
                                mins,
                                auto_release_runtime,
                            )
                            .await;
                            return;
                        }
                        unknown(format!(
                                    "执行超过超时上限（{mins} 分钟），尝试停止失败（{error}），执行状态待确认"
                                )).await;
                        return;
                    }
                }
            } else {
                // Past timeout and tracking an unrecallable forwarded/steered request.
                // If the native Agent rejects it back to `pending`, we can now cancel cleanly.
                if queued && settle_timeout(false, true).await {
                    return;
                }
                if !runtime::has_live_actor(&runs, &session_id) {
                    if let Ok(RequestTurnState::Settled { status, error }) =
                        runtime::db(&database, |d| {
                            d.request_turn_status(&session_id, &request_id)
                        })
                    {
                        settle_observed_run(
                            &database,
                            &runs,
                            &state_hub,
                            &run_id,
                            &session_id,
                            &request_id,
                            status,
                            error,
                            true,
                            mins,
                            auto_release_runtime,
                        )
                        .await;
                        return;
                    }
                    unknown(format!(
                        "执行超过超时上限（{mins} 分钟），Agent 进程已退出，执行状态待确认"
                    ))
                    .await;
                    return;
                }
            }
        }

        tokio::select! {
            result = changes.changed() => if result.is_err() { return; },
            _ = tokio::time::sleep_until(deadline), if !unrecallable_after_timeout => {},
        }
    }
}

fn format_run_session_title(task_name: &str, epoch_secs: f64, tz_raw: &str) -> String {
    let dt = DateTime::<Utc>::from_timestamp(epoch_secs.floor() as i64, 0).unwrap_or_else(Utc::now);
    let stamp = match cron::parse_timezone(tz_raw) {
        Ok(tz) => dt.with_timezone(&tz).format("%m/%d %H:%M").to_string(),
        Err(_) => dt.format("%m/%d %H:%M").to_string(),
    };
    let clean: String = task_name.trim().chars().take(36).collect();
    format!("{clean} · {stamp}")
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::{
        providers::LaunchConfig,
        runtime::{Control, QueueAction, SendTurn, close, db, submit},
        store::Store,
    };
    use continue_protocol::{
        ScheduleMisfirePolicy, ScheduleNotifyPolicy, ScheduleSpec, ScheduledRunTrigger,
        ScheduledTaskInput, Status,
    };
    use tokio::sync::oneshot;

    pub(crate) fn scheduled_fixture(
        dir: &std::path::Path,
        root: &std::path::Path,
    ) -> (
        Store,
        continue_protocol::Session,
        continue_protocol::ScheduledTask,
        String,
        String,
    ) {
        let store = Store::open(&dir.join("state.sqlite3")).unwrap();
        let project = store.add_project(root).unwrap();
        let mut session = store
            .create_session(project.id.clone(), "claude".into())
            .unwrap();
        session.custom_title = true;
        store.save(&session).unwrap();

        let task = store
            .create_scheduled_task(
                dir,
                ScheduledTaskInput {
                    name: "Forwarded timeout tracking".into(),
                    prompt: "native-message-scheduled".into(),
                    spec: ScheduleSpec::Interval { every_secs: 300 },
                    timezone: "UTC".into(),
                    project_id: Some(project.id.clone()),
                    agent: "claude".into(),
                    model: None,
                    effort: None,
                    permission_mode: None,
                    provider_selection: None,
                    provider_name: None,
                    session_mode: ScheduleSessionMode::DedicatedSession,
                    target_session_id: Some(session.id.clone()),
                    overlap_policy: ScheduleOverlapPolicy::Skip,
                    misfire_policy: ScheduleMisfirePolicy::Skip,
                    timeout_secs: Some(60),
                    max_runs: None,
                    expires_at: None,
                    max_consecutive_failures: Some(3),
                    notify_policy: ScheduleNotifyPolicy::default(),
                    enabled: Some(true),
                },
                None,
            )
            .unwrap();

        let run_id = "run-forwarded-timeout".to_owned();
        let request_id = format!("sched:{}:{run_id}", task.id);
        let reserved = store
            .reserve_scheduled_run_slot(
                &task,
                ScheduledRunTrigger::Manual,
                cron::now_secs(),
                &run_id,
                &request_id,
            )
            .unwrap();
        assert!(matches!(reserved, RunSlotReservation::Reserved(_)));
        store
            .attach_scheduled_run_session(&run_id, &session.id)
            .unwrap();

        (store, session, task, run_id, request_id)
    }

    #[tokio::test]
    async fn concurrent_terminal_settlement_retries_without_another_session_event() {
        let dir = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let (mut store, session, task, run_id, request_id) =
            scheduled_fixture(dir.path(), root.path());
        store
            .begin(&session.id, &request_id, "task", None, None, None, None)
            .unwrap();
        store.state(&session.id, Status::Completed, None).unwrap();
        let hub = store.state_hub();
        static BUSY: tokio::sync::Notify = tokio::sync::Notify::const_new();
        store
            .db
            .busy_handler(Some(|_| {
                BUSY.notify_one();
                false
            }))
            .unwrap();
        let writer = rusqlite::Connection::open(dir.path().join("state.sqlite3")).unwrap();
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        let database = Arc::new(Mutex::new(store));
        let monitor = tokio::spawn(monitor_scheduled_run(
            database.clone(),
            Runs::default(),
            hub,
            run_id,
            session.id,
            request_id,
            Duration::from_secs(60),
            false,
        ));
        tokio::time::timeout(Duration::from_secs(3), BUSY.notified())
            .await
            .expect("monitor never attempted terminal settlement");
        let current = || db(&database, |s| s.get_scheduled_task(&task.id)).unwrap();
        assert_eq!(current().active_runs, 1);
        writer.execute_batch("ROLLBACK").unwrap();
        tokio::time::timeout(Duration::from_secs(4), monitor)
            .await
            .expect("settlement needed an unrelated session change")
            .unwrap();
        let done = current();
        assert_eq!(done.active_runs, 0);
        assert_eq!(done.last_run_status, Some(ScheduledRunStatus::Completed));
        assert_eq!(done.run_count, 1);
    }

    #[tokio::test]
    async fn concurrent_settlement_after_partial_write_failure_counts_once() {
        let dir = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let (store, _, task, run_id, _) = scheduled_fixture(dir.path(), root.path());
        let hub = store.state_hub();
        let seq = hub.schedules_seq();
        store.db.execute_batch(
            "CREATE TEMP TRIGGER fail_task_stats BEFORE UPDATE OF last_run_status ON scheduled_tasks
             BEGIN SELECT RAISE(ABORT, 'injected task failure'); END;"
        ).unwrap();
        assert!(
            store
                .settle_scheduled_run(&run_id, ScheduledRunStatus::Failed, None, None)
                .is_err()
        );
        assert_eq!(store.get_scheduled_task(&task.id).unwrap().active_runs, 1);
        assert_eq!(hub.schedules_seq(), seq);
        store
            .db
            .execute_batch("DROP TRIGGER fail_task_stats")
            .unwrap();

        let database = Arc::new(Mutex::new(store));
        let finish = || settle_run(&database, &run_id, ScheduledRunStatus::Failed, None, None);
        tokio::join!(finish(), finish());
        let done = db(&database, |s| s.get_scheduled_task(&task.id)).unwrap();
        assert_eq!(done.active_runs, 0);
        assert_eq!(done.last_run_status, Some(ScheduledRunStatus::Failed));
        assert_eq!(done.consecutive_failures, 1);
        assert_eq!(hub.schedules_seq(), seq + 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn forwarded_timeout_keeps_run_active_and_tracks_native_agent_completion() {
        forwarded_timeout(false).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn concurrent_late_rejection_retries_cancellation_after_sqlite_busy() {
        forwarded_timeout(true).await;
    }

    #[cfg(unix)]
    async fn forwarded_timeout(reject: bool) {
        let dir = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let cli_path =
            std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude.py");

        let (store, session, task, run_id, request_id) = scheduled_fixture(dir.path(), root.path());
        let state_hub = store.state_hub();
        let database = Arc::new(Mutex::new(store));
        let runs: Runs = Arc::default();

        let mut env_map = std::collections::BTreeMap::new();
        env_map.insert(
            "CLAUDE_CONFIG_DIR".to_owned(),
            dir.path()
                .join("claude-config")
                .to_string_lossy()
                .into_owned(),
        );
        let launch_cfg = LaunchConfig {
            environment: continue_protocol::AgentEnvironment(env_map),
            traex_model: None,
            provider: None,
            model: None,
            effort: None,
            permission_mode: None,
            settings_dir: dir.path().into(),
        };

        // 1. Start active user turn blocked on `native-release`.
        submit(
            database.clone(),
            runs.clone(),
            cli_path.to_string_lossy().into_owned(),
            session.clone(),
            root.path().to_string_lossy().into_owned(),
            SendTurn {
                request_id: "user-active".into(),
                text: "native-queue-head".into(),
                model: None,
                fingerprint: None,
                config: launch_cfg.clone(),
            },
            true,
        )
        .await
        .unwrap();

        let wait_head = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let (cur, (evs, _)) = db(&database, |s| {
                Ok((s.session(&session.id)?, s.events(&session.id, 0.0)?))
            })
            .unwrap();
            let waiting = evs.iter().any(|e| {
                matches!(&e.event, EventKind::Text { text } if text.contains("NATIVE_HEAD_WAITING"))
            });
            if cur.status == Status::Running && cur.native_id.is_some() && waiting {
                break;
            }
            assert!(tokio::time::Instant::now() < wait_head);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        // 2. Enqueue scheduled message and forward it without interrupting the user turn.
        submit(
            database.clone(),
            runs.clone(),
            cli_path.to_string_lossy().into_owned(),
            session.clone(),
            root.path().to_string_lossy().into_owned(),
            SendTurn {
                request_id: request_id.clone(),
                text: "native-message-scheduled".into(),
                model: None,
                fingerprint: None,
                config: launch_cfg.clone(),
            },
            true,
        )
        .await
        .unwrap();

        let queued_rev = db(&database, |s| s.queued(&session.id))
            .unwrap()
            .into_iter()
            .find(|(e, _)| e.request_id == request_id)
            .expect("queued scheduled message")
            .0
            .revision;
        let control = runs
            .lock()
            .unwrap()
            .get(&session.id)
            .unwrap()
            .control
            .clone();
        let (reply, rx) = oneshot::channel();
        control
            .send(Control::Queue {
                action: QueueAction::Dispatch {
                    interrupt: false,
                    request_id: request_id.clone(),
                    revision: queued_rev,
                    config: Box::new(launch_cfg),
                },
                reply,
            })
            .await
            .unwrap();
        rx.await.unwrap().unwrap();

        // 3. Start `monitor_scheduled_run` with a short timeout (250ms).
        let monitor_handle = tokio::spawn(monitor_scheduled_run(
            database.clone(),
            runs.clone(),
            Arc::clone(&state_hub),
            run_id.clone(),
            session.id.clone(),
            request_id.clone(),
            Duration::from_millis(250),
            false,
        ));

        // 4. Wait until timeout fires and the unrecallable warning is persisted.
        let warn_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            let (runs_list, _) =
                db(&database, |s| s.list_scheduled_runs(&task.id, 10, None)).unwrap();
            let current_run = runs_list.iter().find(|r| r.id == run_id).unwrap();
            if current_run
                .error_message
                .as_deref()
                .is_some_and(|m| m.contains("无法撤回"))
            {
                break;
            }
            assert!(
                tokio::time::Instant::now() < warn_deadline,
                "timed out waiting for unrecallable timeout note, got: {current_run:?}"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }

        // Verify post-timeout invariants BEFORE `native-release`:
        // - Active user turn is untouched (`Running`, queue NOT paused).
        // - Scheduled run is NOT marked `TimedOut`, NOT marked "已自动停止", and `finished_at` is still None.
        // - Concurrency slot remains held (`active_runs == 1`, overlap=Skip rejects a duplicate run).
        let (sess_mid, q_state_mid, task_mid, run_mid) = db(&database, |s| {
            let (runs_list, _) = s.list_scheduled_runs(&task.id, 10, None)?;
            let run = runs_list
                .into_iter()
                .find(|r| r.id == run_id)
                .expect("scheduled run");
            Ok((
                s.session(&session.id)?,
                s.queue_state(&session.id)?,
                s.get_scheduled_task(&task.id)?,
                run,
            ))
        })
        .unwrap();
        assert_eq!(sess_mid.status, Status::Running);
        assert!(!q_state_mid.0, "queue must remain unpaused");
        assert_eq!(run_mid.status, ScheduledRunStatus::Running);
        assert!(run_mid.finished_at.is_none());
        assert_eq!(task_mid.active_runs, 1);
        let msg = run_mid.error_message.as_deref().unwrap_or("");
        assert!(
            !msg.contains("已自动停止"),
            "must never claim 已自动停止 while forwarded message can still run: {msg}"
        );
        assert!(msg.contains("待确认"), "expected 待确认 in note: {msg}");

        let dup_attempt = db(&database, |s| {
            s.reserve_scheduled_run_slot(
                &task_mid,
                ScheduledRunTrigger::Manual,
                cron::now_secs(),
                "run-duplicate-should-skip",
                "sched:dup",
            )
        })
        .unwrap();
        assert!(
            matches!(dup_attempt, RunSlotReservation::Skipped(_)),
            "overlap_policy=skip must block concurrent rerun while unrecallable run is active"
        );

        if reject {
            // Hold a competing write lock before the monitor can see the rejection.
            static BUSY: tokio::sync::Notify = tokio::sync::Notify::const_new();
            let writer = rusqlite::Connection::open(dir.path().join("state.sqlite3")).unwrap();
            db(&database, |s| {
                s.reject_forwarded(&session.id, &request_id, "native rejection")?;
                s.db.busy_handler(Some(|_| {
                    BUSY.notify_one();
                    false
                }))?;
                writer.execute_batch("BEGIN IMMEDIATE")?;
                Ok(())
            })
            .unwrap();
            tokio::time::timeout(Duration::from_secs(3), BUSY.notified())
                .await
                .expect("monitor never attempted to cancel the rejected request");
            assert_eq!(
                db(&database, |s| s.get_scheduled_task(&task.id))
                    .unwrap()
                    .active_runs,
                1
            );
            writer.execute_batch("ROLLBACK").unwrap();
            // No further session change will wake the monitor.
            tokio::time::timeout(Duration::from_secs(4), monitor_handle)
                .await
                .expect("timeout settlement lost its wakeup")
                .unwrap();
            db(&database, |s| {
                assert_eq!(s.session(&session.id)?.status, Status::Running);
                assert!(s.queued(&session.id)?.is_empty());
                assert_eq!(s.get_scheduled_task(&task.id)?.active_runs, 0);
                let (list, _) = s.list_scheduled_runs(&task.id, 10, None)?;
                assert_eq!(
                    list.iter().find(|r| r.id == run_id).unwrap().status,
                    ScheduledRunStatus::TimedOut
                );
                Ok(())
            })
            .unwrap();
            let _ = close(&database, &runs, &session.id, false).await;
            return;
        }

        // 5. Release the user turn -> native Agent finishes user turn AND processes the
        //    already-forwarded scheduled message -> monitor settles the run accurately.
        std::fs::write(root.path().join("native-release"), "go").unwrap();
        tokio::time::timeout(Duration::from_secs(5), monitor_handle)
            .await
            .expect("monitor must settle once native Agent consumes forwarded message")
            .unwrap();

        let (task_after, run_after, (evs, _)) = db(&database, |s| {
            let (runs_list, _) = s.list_scheduled_runs(&task.id, 10, None)?;
            let run = runs_list
                .into_iter()
                .find(|r| r.id == run_id)
                .expect("scheduled run");
            Ok((
                s.get_scheduled_task(&task.id)?,
                run,
                s.events(&session.id, 0.0)?,
            ))
        })
        .unwrap();
        let combined: String = evs
            .iter()
            .filter_map(|e| match &e.event {
                EventKind::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert!(combined.contains("NATIVE_HEAD_COMPLETE"));
        assert!(combined.contains("NATIVE_PROCESSED:native-message-scheduled"));
        assert_eq!(run_after.status, ScheduledRunStatus::Completed);
        assert!(run_after.finished_at.is_some());
        assert_eq!(task_after.active_runs, 0);
        assert!(
            run_after
                .error_message
                .as_deref()
                .is_some_and(|m| m.contains("无法撤回") && m.contains("已完成")),
            "expected honest post-timeout completion note, got: {:?}",
            run_after.error_message
        );

        let _ = close(&database, &runs, &session.id, false).await;
    }
}
