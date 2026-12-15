//! Host-owned scheduled task execution engine.
//!
//! Runs inside `latte-continue-server` on both local and SSH hosts, evaluating due tasks against
//! wall-clock time (`SystemTime`) so macOS sleep/wake clock jumps are caught promptly.
use crate::{
    Service, admission, cron, dispatch_reserved_at, peer_sessions, runtime,
    schedule_store::ClaimedTrigger, upgrade,
};
use anyhow::{Result, bail};
use chrono::{DateTime, Utc};
use continue_protocol::{
    EventKind, ProviderSelection, Request, Response, ScheduleOverlapPolicy, ScheduleSessionMode,
    ScheduledRun, ScheduledRunStatus, Status, TurnProvider, peer,
};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use uuid::Uuid;

/// Wall-clock re-check interval so OS sleep/wake jumps are detected promptly.
const MAX_SLEEP_SLICE: Duration = Duration::from_secs(15);
const MAX_CONCURRENT_RUNS_PER_TASK: u32 = 2;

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
    let active_runs = runtime::db(&service.database, |d| d.active_run_count(&task.id))?;
    if active_runs > 0 {
        match task.overlap_policy {
            ScheduleOverlapPolicy::Skip => {
                return runtime::db(&service.database, |d| {
                    d.record_scheduled_run_skipped(
                        &task.id,
                        claimed.trigger,
                        claimed.scheduled_for,
                        "上一次运行尚未完成，已按重叠策略跳过本次触发",
                    )
                });
            }
            ScheduleOverlapPolicy::Queue
                if task.session_mode == ScheduleSessionMode::NewSession =>
            {
                return runtime::db(&service.database, |d| {
                    d.record_scheduled_run_skipped(
                        &task.id,
                        claimed.trigger,
                        claimed.scheduled_for,
                        "每次新建对话模式不支持排队，已跳过本次重叠触发",
                    )
                });
            }
            ScheduleOverlapPolicy::Allow if active_runs >= MAX_CONCURRENT_RUNS_PER_TASK => {
                return runtime::db(&service.database, |d| {
                    d.record_scheduled_run_skipped(
                        &task.id,
                        claimed.trigger,
                        claimed.scheduled_for,
                        "已达到单任务最大并发运行数（2），已跳过本次触发",
                    )
                });
            }
            _ => {}
        }
    }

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
                        d.record_scheduled_run_skipped(
                            &task.id,
                            claimed.trigger,
                            claimed.scheduled_for,
                            &reason,
                        )
                    });
                }
                Ok(_) => {
                    return runtime::db(&service.database, |d| {
                        d.record_scheduled_run_skipped(
                            &task.id,
                            claimed.trigger,
                            claimed.scheduled_for,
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
                        d.record_scheduled_run_skipped(
                            &task.id,
                            claimed.trigger,
                            claimed.scheduled_for,
                            &reason,
                        )
                    });
                }
            }
        }
    };

    let run_id = Uuid::new_v4().to_string();
    let request_id = format!("sched:{}:{run_id}", task.id);
    let started_at = cron::now_secs();

    // Prepare target session according to `session_mode`.
    let session_result: Result<String> =
        runtime::db(&service.database, |d| match task.session_mode {
            ScheduleSessionMode::NewSession => {
                let title = format_run_session_title(&task.name, started_at, &task.timezone);
                let session = d.create_scheduled_session(
                    claimed.effective_project_id.clone(),
                    title,
                    task.id.clone(),
                    Some(run_id.clone()),
                    task.agent.clone(),
                    task.model.clone(),
                    task.effort,
                    task.permission_mode.clone(),
                    task.provider_selection.clone(),
                    task.provider_name.clone(),
                )?;
                Ok(session.id)
            }
            ScheduleSessionMode::DedicatedSession => {
                if let Some(existing_id) = task.target_session_id.as_deref()
                    && let Ok(sess) = d.session(existing_id)
                {
                    if sess.archived {
                        bail!("专属对话已归档，请取消归档后再执行");
                    }
                    return Ok(sess.id);
                }
                let session = d.create_scheduled_session(
                    claimed.effective_project_id.clone(),
                    task.name.clone(),
                    task.id.clone(),
                    None,
                    task.agent.clone(),
                    task.model.clone(),
                    task.effort,
                    task.permission_mode.clone(),
                    task.provider_selection.clone(),
                    task.provider_name.clone(),
                )?;
                d.set_task_dedicated_session(&task.id, &session.id)?;
                Ok(session.id)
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
                Ok(sess.id)
            }
        });

    let session_id = match session_result {
        Ok(sid) => sid,
        Err(err) => {
            let reason = err.to_string();
            let run = ScheduledRun {
                id: run_id.clone(),
                task_id: task.id.clone(),
                trigger: claimed.trigger,
                scheduled_for: claimed.scheduled_for,
                started_at,
                finished_at: None,
                status: ScheduledRunStatus::Running,
                session_id: None,
                request_id: Some(request_id),
                summary: Some(reason.clone()),
                error_message: Some(reason.clone()),
            };
            runtime::db(&service.database, |d| {
                d.record_scheduled_run_start(&run)?;
                d.settle_scheduled_run(&run.id, ScheduledRunStatus::Failed, None, Some(reason))
            })?;
            return Ok(ScheduledRun {
                status: ScheduledRunStatus::Failed,
                finished_at: Some(cron::now_secs()),
                ..run
            });
        }
    };

    let run = ScheduledRun {
        id: run_id.clone(),
        task_id: task.id.clone(),
        trigger: claimed.trigger,
        scheduled_for: claimed.scheduled_for,
        started_at,
        finished_at: None,
        status: ScheduledRunStatus::Running,
        session_id: Some(session_id.clone()),
        request_id: Some(request_id.clone()),
        summary: Some("正在执行定时任务…".to_owned()),
        error_message: None,
    };
    runtime::db(&service.database, |d| {
        d.record_scheduled_run_start(&run)?;
        d.event(
            &session_id,
            EventKind::ScheduledTrigger {
                request_id: request_id.clone(),
                task_id: task.id.clone(),
                task_name: task.name.clone(),
                run_id: run_id.clone(),
                trigger: claimed.trigger,
            },
        )?;
        Ok(())
    })?;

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

async fn monitor_scheduled_run(
    service: Service,
    run_id: String,
    session_id: String,
    request_id: String,
    timeout: Duration,
) {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let check = runtime::db(&service.database, |d| {
            let session = d.session(&session_id)?;
            let still_queued: bool = d
                .db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM message_queue WHERE session_id=?1 AND request_id=?2)",
                    rusqlite::params![&session_id, &request_id],
                    |r| r.get(0),
                )
                .unwrap_or(false);
            Ok((session.status, still_queued))
        });

        match check {
            Ok((status, still_queued)) => {
                if still_queued {
                    // Still waiting in FIFO queue for an earlier turn to settle.
                } else if status == Status::Waiting {
                    let _ = runtime::db(&service.database, |d| {
                        d.update_scheduled_run_waiting(&run_id, true)
                    });
                } else if status == Status::Running {
                    let _ = runtime::db(&service.database, |d| {
                        d.update_scheduled_run_waiting(&run_id, false)
                    });
                } else {
                    let mapped = match status {
                        Status::Completed | Status::Ready => ScheduledRunStatus::Completed,
                        Status::Failed => ScheduledRunStatus::Failed,
                        Status::Stopped => ScheduledRunStatus::Stopped,
                        _ => ScheduledRunStatus::Unknown,
                    };
                    let summary = runtime::db(&service.database, |d| {
                        d.latest_assistant_summary_for_request(&session_id, &request_id)
                    })
                    .ok()
                    .flatten();
                    let err_msg = (mapped == ScheduledRunStatus::Failed)
                        .then(|| "执行失败，请打开对话查看详情".to_owned());
                    let _ = runtime::db(&service.database, |d| {
                        d.settle_scheduled_run(&run_id, mapped, summary, err_msg)
                    });
                    return;
                }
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
            let cancel_claims = Mutex::new(upgrade::ConnectionClaims::default());
            let cancel_liveness = peer_sessions::CallerLiveness::none();
            let _ = Box::pin(dispatch_reserved_at(
                &service,
                Request::Cancel {
                    session_id: session_id.clone(),
                },
                &cancel_claims,
                None,
                crate::DispatchFrameContext {
                    allow_queue: false,
                    received_at: tokio::time::Instant::now(),
                    hello_anchor: None,
                    send_start_deadline: None,
                    caller_liveness: &cancel_liveness,
                },
            ))
            .await;
            let mins = (timeout.as_secs() / 60).max(1);
            let _ = runtime::db(&service.database, |d| {
                d.settle_scheduled_run(
                    &run_id,
                    ScheduledRunStatus::TimedOut,
                    None,
                    Some(format!("执行超过超时上限（{mins} 分钟）已自动停止")),
                )
            });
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
