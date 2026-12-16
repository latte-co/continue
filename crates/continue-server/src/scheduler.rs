//! Host-owned scheduled task execution engine.
//!
//! Runs inside `latte-continue-server` on both local and SSH hosts, evaluating due tasks against
//! wall-clock time (`SystemTime`) so macOS sleep/wake clock jumps are caught promptly.
use crate::{
    Service, admission, cron, dispatch_reserved_at, peer_sessions, runtime,
    schedule_store::{ClaimedTrigger, RequestTurnState, RunSlotReservation, providers_equivalent},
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
            let _ = runtime::db(&service.database, |d| {
                d.settle_scheduled_run(
                    &run_id,
                    ScheduledRunStatus::Failed,
                    None,
                    Some(reason.clone()),
                )
            });
            return Ok(ScheduledRun {
                status: ScheduledRunStatus::Failed,
                finished_at: Some(cron::now_secs()),
                error_message: Some(reason.clone()),
                summary: Some(reason),
                ..run
            });
        }
    };

    let (planned_session_id, is_new_session) = match &session_plan {
        SessionPlan::Existing(sid) => (sid.clone(), false),
        SessionPlan::CreateNew { id, .. } => (id.to_string(), true),
    };

    // Resolve TurnProvider without ever falling back from an App Provider to CLI defaults.
    let resolved_provider = match &task.provider_selection {
        None | Some(ProviderSelection::Cli) => TurnProvider::Cli,
        Some(selection @ ProviderSelection::Provider { .. }) => {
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
                Err(err) => {
                    let reason = format!(
                        "桌面端未连接，无法安全获取 App Provider「{}」凭证（未回退 CLI 默认）：{err}",
                        task.provider_name.as_deref().unwrap_or("已选提供商")
                    );
                    return runtime::db(&service.database, |d| {
                        d.settle_reserved_run_skipped(&run_id, &reason)
                    });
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
            let _ = runtime::db(&service.database, |d| {
                d.settle_scheduled_run(
                    &run_id,
                    ScheduledRunStatus::Failed,
                    None,
                    Some(reason.clone()),
                )
            });
            return Ok(ScheduledRun {
                status: ScheduledRunStatus::Failed,
                finished_at: Some(cron::now_secs()),
                error_message: Some(reason.clone()),
                summary: Some(reason),
                ..run
            });
        }
    };

    let guard = admission::Guard::reserve(&service.database, &request_id)?;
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
    let dispatch_res = tokio::spawn(async move {
        let claims = Mutex::new(upgrade::ConnectionClaims::default());
        let liveness = peer_sessions::CallerLiveness::none();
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
            },
        )
        .await
    })
    .await
    .map_err(|e| anyhow::anyhow!("定时任务派发任务异常：{e}"))?;

    let auto_release_runtime = task.session_mode == ScheduleSessionMode::NewSession;
    match dispatch_res {
        Ok(Response::Accepted { .. }) | Ok(Response::MessageQueued { .. }) => {
            let monitor_service = service.clone();
            let monitor_run_id = run_id.clone();
            let monitor_session_id = session_id.clone();
            let monitor_request_id = request_id.clone();
            let timeout = Duration::from_secs(task.timeout_secs);
            tokio::spawn(async move {
                monitor_scheduled_run(
                    monitor_service,
                    monitor_run_id,
                    monitor_session_id,
                    monitor_request_id,
                    timeout,
                    auto_release_runtime,
                )
                .await;
            });
            Ok(run)
        }
        Ok(Response::Error { message, .. }) => {
            let _ = runtime::db(&service.database, |d| {
                d.settle_scheduled_run(
                    &run_id,
                    ScheduledRunStatus::Failed,
                    None,
                    Some(message.clone()),
                )
            });
            if auto_release_runtime {
                release_idle_scheduled_session(&service, &session_id, &request_id).await;
            }
            Ok(ScheduledRun {
                status: ScheduledRunStatus::Failed,
                finished_at: Some(cron::now_secs()),
                error_message: Some(message.clone()),
                summary: Some(message),
                ..run
            })
        }
        Ok(_) => {
            let msg = "定时任务提交返回了非预期响应".to_owned();
            let _ = runtime::db(&service.database, |d| {
                d.settle_scheduled_run(&run_id, ScheduledRunStatus::Failed, None, Some(msg.clone()))
            });
            if auto_release_runtime {
                release_idle_scheduled_session(&service, &session_id, &request_id).await;
            }
            Ok(ScheduledRun {
                status: ScheduledRunStatus::Failed,
                finished_at: Some(cron::now_secs()),
                error_message: Some(msg.clone()),
                summary: Some(msg),
                ..run
            })
        }
        Err(error) => {
            let msg = error.to_string();
            let _ = runtime::db(&service.database, |d| {
                d.settle_scheduled_run(&run_id, ScheduledRunStatus::Failed, None, Some(msg.clone()))
            });
            if auto_release_runtime {
                release_idle_scheduled_session(&service, &session_id, &request_id).await;
            }
            Ok(ScheduledRun {
                status: ScheduledRunStatus::Failed,
                finished_at: Some(cron::now_secs()),
                error_message: Some(msg.clone()),
                summary: Some(msg),
                ..run
            })
        }
    }
}

async fn release_idle_scheduled_session(service: &Service, session_id: &str, request_id: &str) {
    if service.state_hub.is_session_focused(session_id) {
        return;
    }
    let can_release = runtime::db(&service.database, |d| {
        let has_followup = d.has_subsequent_user_turn(session_id, request_id)?;
        let has_queued = !d.queued(session_id)?.is_empty();
        Ok(!has_followup && !has_queued)
    })
    .unwrap_or(false);
    if !can_release {
        return;
    }
    // `only_if_idle: true` atomically verifies inside the runtime actor that no active turn,
    // pending approval, forwarded input, or background job exists before closing.
    let _ = runtime::close(&service.database, &service.runs, session_id, true).await;
}

async fn monitor_scheduled_run(
    service: Service,
    run_id: String,
    session_id: String,
    request_id: String,
    timeout: Duration,
    auto_release_runtime: bool,
) {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let check = runtime::db(&service.database, |d| {
            d.request_turn_status(&session_id, &request_id)
        });

        match check {
            Ok(RequestTurnState::Queued) => {
                // Still waiting in FIFO queue (`pending` or `forwarded`) for an earlier turn.
            }
            Ok(RequestTurnState::Waiting) => {
                let _ = runtime::db(&service.database, |d| {
                    d.update_scheduled_run_waiting(&run_id, true)
                });
            }
            Ok(RequestTurnState::Running) => {
                let _ = runtime::db(&service.database, |d| {
                    d.update_scheduled_run_waiting(&run_id, false)
                });
            }
            Ok(RequestTurnState::Settled { status, error }) => {
                let summary = runtime::db(&service.database, |d| {
                    d.latest_assistant_summary_for_request(&session_id, &request_id)
                })
                .ok()
                .flatten();
                let err_msg = error.or_else(|| {
                    (status == ScheduledRunStatus::Failed)
                        .then(|| "执行失败，请打开对话查看详情".to_owned())
                });
                let _ = runtime::db(&service.database, |d| {
                    d.settle_scheduled_run(&run_id, status, summary, err_msg)
                });
                if auto_release_runtime {
                    release_idle_scheduled_session(&service, &session_id, &request_id).await;
                }
                return;
            }
            Err(error) => {
                let _ = runtime::db(&service.database, |d| {
                    d.settle_scheduled_run(
                        &run_id,
                        ScheduledRunStatus::Unknown,
                        None,
                        Some(format!("监控任务状态失败：{error}")),
                    )
                });
                return;
            }
        }

        let now_inst = tokio::time::Instant::now();
        if now_inst >= deadline {
            // Re-check terminal state right before cancelling so a turn that finished right
            // at the deadline settles accurately and never cancels a subsequent user turn.
            if let Ok(RequestTurnState::Settled { status, error }) =
                runtime::db(&service.database, |d| {
                    d.request_turn_status(&session_id, &request_id)
                })
            {
                let summary = runtime::db(&service.database, |d| {
                    d.latest_assistant_summary_for_request(&session_id, &request_id)
                })
                .ok()
                .flatten();
                let err_msg = error.or_else(|| {
                    (status == ScheduledRunStatus::Failed)
                        .then(|| "执行失败，请打开对话查看详情".to_owned())
                });
                let _ = runtime::db(&service.database, |d| {
                    d.settle_scheduled_run(&run_id, status, summary, err_msg)
                });
                if auto_release_runtime {
                    release_idle_scheduled_session(&service, &session_id, &request_id).await;
                }
                return;
            }

            // If still pending in queue, cancel ONLY our queued message without disturbing any
            // active user turn; otherwise atomically interrupt ONLY if runtime owns `request_id`.
            let cancelled_from_queue = runtime::db(&service.database, |d| {
                d.cancel_pending_queued_request(&session_id, &request_id)
            })
            .unwrap_or(false);
            if !cancelled_from_queue {
                let _ =
                    runtime::interrupt_if_request(&service.runs, &session_id, &request_id).await;
            }

            let mins = (timeout.as_secs() / 60).max(1);
            let _ = runtime::db(&service.database, |d| {
                d.settle_scheduled_run(
                    &run_id,
                    ScheduledRunStatus::TimedOut,
                    None,
                    Some(format!("执行超过超时上限（{mins} 分钟）已自动停止")),
                )
            });
            if auto_release_runtime {
                release_idle_scheduled_session(&service, &session_id, &request_id).await;
            }
            return;
        }

        let wait_step = (deadline - now_inst).min(Duration::from_millis(500));
        tokio::select! {
            _ = service.state_hub.notify.notified() => {},
            _ = tokio::time::sleep(wait_step) => {},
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
