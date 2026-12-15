mod common;

use common::*;
use continue_protocol::{
    ScheduleActionKind, ScheduleMisfirePolicy, ScheduleNotifyPolicy, ScheduleOverlapPolicy,
    ScheduleSessionMode, ScheduleSpec, ScheduledRunStatus, ScheduledRunTrigger, ScheduledTaskInput,
    ScheduledTaskStatus, ServerEvent, WorkspaceKind,
};
use std::time::{SystemTime, UNIX_EPOCH};

fn assistant_text(events: &[continue_protocol::Event]) -> String {
    events
        .iter()
        .filter_map(|e| match &e.event {
            EventKind::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

async fn run_turn(client: &mut Client, session_id: &str, req_id: &str, prompt: &str) -> String {
    let cursor = match ask(
        client,
        Request::Poll {
            session_id: session_id.into(),
            after: 0.0,
        },
    )
    .await
    {
        Response::Events { events, .. } => events.last().map_or(0.0, |e| e.seq),
        other => panic!("unexpected poll response: {other:?}"),
    };
    assert!(matches!(
        send(client, session_id, req_id, prompt).await,
        Response::Accepted { duplicate: false }
    ));
    let all_events = wait(client, session_id, Status::Completed).await;
    let mut turn_events = Vec::new();
    let mut seen_own_user = false;
    for ev in all_events.into_iter().filter(|e| e.seq > cursor) {
        match &ev.event {
            EventKind::User { request_id, .. }
            | EventKind::QueuedMessageSent { request_id, .. } => {
                if request_id == req_id {
                    seen_own_user = true;
                } else if seen_own_user {
                    break;
                }
            }
            _ if seen_own_user => turn_events.push(ev),
            _ => {}
        }
    }
    assistant_text(&turn_events)
}

fn base_task_input(prompt: &str, spec: ScheduleSpec) -> ScheduledTaskInput {
    ScheduledTaskInput {
        name: "Scheduled Check".into(),
        prompt: prompt.into(),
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
        max_consecutive_failures: Some(3),
        notify_policy: ScheduleNotifyPolicy::ErrorsAndWaiting,
        enabled: Some(true),
    }
}

#[tokio::test]
async fn general_session_uses_isolated_managed_workspace_and_is_excluded_from_projects() {
    let host = Host::start().await;
    let mut client = host.client().await;

    // Hello advertises managed_workspaces & scheduled_tasks.
    assert!(matches!(
        ask(
            &mut client,
            Request::Hello {
                version: VERSION,
                timeout_profile: None,
                timezone: Some("Asia/Shanghai".into()),
            }
        )
        .await,
        Response::Hello {
            managed_workspaces: true,
            scheduled_tasks: true,
            ..
        }
    ));

    // AgentCommands works without a project_id (uses _probe workspace).
    assert!(matches!(
        ask(
            &mut client,
            Request::AgentCommands {
                agent: "claude".into(),
                project_id: None,
                provider: None,
                provider_selection: None,
            }
        )
        .await,
        Response::AgentCommands { .. }
    ));

    // Create a project-less general session.
    let session = match ask(
        &mut client,
        Request::CreateSession {
            project_id: None,
            agent: "claude".into(),
            provider_selection: None,
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("expected general session, got: {other:?}"),
    };
    assert_eq!(session.workspace_kind, Some(WorkspaceKind::General));
    assert!(session.scheduled_task_id.is_none());

    // Backing managed workspace exists under <state_dir>/workspaces/sessions/<id>.
    let expected_ws = host
        .directory
        .path()
        .join("workspaces")
        .join("sessions")
        .join(&session.id);
    assert!(
        expected_ws.is_dir(),
        "missing workspace dir {expected_ws:?}"
    );

    // General workspaces must never leak into user `Request::Projects`.
    match ask(&mut client, Request::Projects).await {
        Response::Projects { projects } => {
            assert!(
                projects.is_empty(),
                "managed workspace leaked into Projects: {projects:?}"
            );
        }
        other => panic!("expected Projects, got: {other:?}"),
    }

    // Attempting to remove or rename the internal backing project is rejected.
    assert!(matches!(
        ask(
            &mut client,
            Request::RemoveProject {
                project_id: session.project_id.clone(),
            }
        )
        .await,
        Response::Error { .. }
    ));
    assert!(matches!(
        ask(
            &mut client,
            Request::RenameProject {
                project_id: session.project_id.clone(),
                name: "hack".into(),
            }
        )
        .await,
        Response::Error { .. }
    ));

    // Running a turn in the general session succeeds and shows up in RecentSessions.
    let reply = run_turn(&mut client, &session.id, "gen-turn-1", "echo-reply:ok-gen").await;
    assert!(reply.contains("ok-gen"), "reply={reply}");

    match ask(&mut client, Request::RecentSessions { before: None }).await {
        Response::RecentSessions { sessions, .. } => {
            assert!(
                sessions.iter().any(|s| s.session.id == session.id
                    && s.session.workspace_kind == Some(WorkspaceKind::General)),
                "general session missing from RecentSessions"
            );
        }
        other => panic!("expected RecentSessions, got: {other:?}"),
    }

    // Pinning and archiving general sessions work cleanly.
    assert!(matches!(
        ask(
            &mut client,
            Request::PinSession {
                session_id: session.id.clone(),
                pinned: true,
            }
        )
        .await,
        Response::Session { session } if session.pinned_at.is_some()
    ));
    match ask(&mut client, Request::PinnedSessions).await {
        Response::Sessions { sessions } => {
            assert!(sessions.iter().any(|s| s.id == session.id));
        }
        other => panic!("expected PinnedSessions, got: {other:?}"),
    }
}

#[tokio::test]
async fn scheduled_task_manual_once_dedicated_session_and_claude_cron_disable() {
    let host = Host::start_with_environment(&[]).await;
    let mut client = host.client().await;
    let mut events_rx = client
        .subscribe_events()
        .expect("multiplexed host event stream");
    let server_id = client.server_id().to_owned();
    assert!(matches!(
        ask(
            &mut client,
            Request::SubscribeHost {
                server_id,
                after_state_seq: 0,
                after_runtime_seq: Some(0),
            }
        )
        .await,
        Response::SessionStates { .. }
    ));

    // 1. Default enabled `platform:latte-continue-schedules` disables Claude native ephemeral cron.
    let general = match ask(
        &mut client,
        Request::CreateSession {
            project_id: None,
            agent: "claude".into(),
            provider_selection: None,
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("{other:?}"),
    };
    let cron_on = run_turn(&mut client, &general.id, "cron-check-on", "cron-status").await;
    assert!(
        cron_on.contains("cron:1:1"),
        "expected CLAUDE_CODE_DISABLE_CRON=1 when schedule skill is enabled, got: {cron_on}"
    );

    // 2. PreviewSchedule returns normalized summary and 3 upcoming fire times.
    match ask(
        &mut client,
        Request::PreviewSchedule {
            spec: ScheduleSpec::Cron {
                expression: "0 9 * * 1-5".into(),
            },
            timezone: "Asia/Shanghai".into(),
            count: Some(3),
        },
    )
    .await
    {
        Response::SchedulePreview { preview } => {
            assert_eq!(preview.next_runs.len(), 3);
            assert_eq!(preview.timezone, "Asia/Shanghai");
            assert!(!preview.summary.is_empty());
        }
        other => panic!("expected SchedulePreview, got: {other:?}"),
    }

    // 3. Create a DedicatedSession task with no project bound, run manually twice -> same session reused.
    let mut dedicated_in = base_task_input(
        "echo-reply:dedicated-digest",
        ScheduleSpec::Interval { every_secs: 3600 },
    );
    dedicated_in.session_mode = ScheduleSessionMode::DedicatedSession;
    let task = match ask(
        &mut client,
        Request::CreateScheduledTask {
            input: dedicated_in,
        },
    )
    .await
    {
        Response::ScheduledTask { task } => *task,
        other => panic!("expected ScheduledTask, got: {other:?}"),
    };
    assert_eq!(task.status, ScheduledTaskStatus::Enabled);
    assert!(task.project_id.is_none());

    let run1 = match ask(
        &mut client,
        Request::RunScheduledTaskNow {
            task_id: task.id.clone(),
        },
    )
    .await
    {
        Response::ScheduledRunStarted { run } => *run,
        other => panic!("expected ScheduledRunStarted, got: {other:?}"),
    };
    assert_eq!(run1.trigger, ScheduledRunTrigger::Manual);
    let sess_id_1 = run1.session_id.clone().expect("session_id");
    let evs = wait(&mut client, &sess_id_1, Status::Completed).await;
    assert!(
        evs.iter().any(|e| matches!(
            &e.event,
            EventKind::ScheduledTrigger {
                task_id,
                run_id,
                trigger: ScheduledRunTrigger::Manual,
                ..
            } if task_id == &task.id && run_id == &run1.id
        )),
        "expected ScheduledTrigger event in transcript"
    );

    // Wait for monitor to settle run1 to Succeeded.
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Response::ScheduledTaskDetail { task: t, runs } = ask(
            &mut client,
            Request::GetScheduledTask {
                task_id: task.id.clone(),
                runs_limit: Some(10),
            },
        )
        .await
            && let Some(r) = runs.iter().find(|r| r.id == run1.id)
            && r.status == ScheduledRunStatus::Completed
        {
            assert_eq!(t.run_count, 1);
            assert_eq!(t.target_session_id.as_deref(), Some(sess_id_1.as_str()));
            assert!(
                r.summary
                    .as_deref()
                    .unwrap_or("")
                    .contains("dedicated-digest")
            );
            break;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for run1 to settle"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Second manual run reuses the exact same dedicated session.
    let run2 = match ask(
        &mut client,
        Request::RunScheduledTaskNow {
            task_id: task.id.clone(),
        },
    )
    .await
    {
        Response::ScheduledRunStarted { run } => *run,
        other => panic!("expected second ScheduledRunStarted, got: {other:?}"),
    };
    assert_eq!(run2.session_id.as_deref(), Some(sess_id_1.as_str()));

    // 4. Create a Once task firing in 2 seconds and verify scheduler triggers it automatically and marks Completed.
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs_f64();
    let once_task = match ask(
        &mut client,
        Request::CreateScheduledTask {
            input: base_task_input(
                "echo-reply:once-fired",
                ScheduleSpec::Once {
                    run_at: now_secs + 2.0,
                },
            ),
        },
    )
    .await
    {
        Response::ScheduledTask { task } => *task,
        other => panic!("expected Once ScheduledTask, got: {other:?}"),
    };

    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if let Response::ScheduledTaskDetail { task: t, runs } = ask(
            &mut client,
            Request::GetScheduledTask {
                task_id: once_task.id.clone(),
                runs_limit: Some(5),
            },
        )
        .await
            && t.status == ScheduledTaskStatus::Completed
            && runs
                .first()
                .is_some_and(|r| r.status == ScheduledRunStatus::Completed)
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for Once auto trigger"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // Verify at least one ServerEvent::SchedulesUpdated was broadcast.
    let mut saw_push = false;
    while let Ok(ev) = events_rx.try_recv() {
        if matches!(
            ev,
            continue_client::TransportEvent::Server(ServerEvent::SchedulesUpdated { .. })
        ) {
            saw_push = true;
            break;
        }
    }
    assert!(saw_push, "expected ServerEvent::SchedulesUpdated push");
}

#[tokio::test]
async fn prepare_upgrade_preserves_daemon_when_enabled_scheduled_tasks_exist() {
    let host = Host::start().await;
    let mut client = host.client().await;

    let task = match ask(
        &mut client,
        Request::CreateScheduledTask {
            input: base_task_input("echo-reply:bg", ScheduleSpec::Interval { every_secs: 3600 }),
        },
    )
    .await
    {
        Response::ScheduledTask { task } => *task,
        other => panic!("{other:?}"),
    };

    // With an enabled scheduled task, `shutdown_if_idle` (preserve_scheduled=true) keeps daemon alive.
    assert!(
        !client.shutdown_if_idle().await.unwrap(),
        "expected daemon to stay running while enabled scheduled tasks exist"
    );

    // Pausing the task allows `shutdown_if_idle` to accept idle shutdown.
    assert!(matches!(
        ask(
            &mut client,
            Request::SetScheduledTaskEnabled {
                task_id: task.id.clone(),
                enabled: false,
            }
        )
        .await,
        Response::ScheduledTask { .. }
    ));

    assert!(
        client.shutdown_if_idle().await.unwrap(),
        "expected UpgradeReady once no enabled scheduled tasks remain"
    );
}

#[tokio::test]
async fn cli_schedule_tool_creates_task_emits_action_card_and_blocks_recursion() {
    let host = Host::start().await;
    let mut client = host.client().await;

    let caller = match ask(
        &mut client,
        Request::CreateSession {
            project_id: None,
            agent: "claude".into(),
            provider_selection: None,
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("{other:?}"),
    };

    // 1. Agent calls `latte-continue schedule create` from inside caller session.
    let create_out = run_turn(
        &mut client,
        &caller.id,
        "cli-sched-create",
        "latte-continue:schedule create --name 'Agent Cron' --every 30m --prompt 'latte-continue:schedule create --every 10m --prompt nested' --json",
    )
    .await;
    assert!(
        !create_out.starts_with("ERR("),
        "expected schedule create to succeed, got: {create_out}"
    );
    let created: serde_json::Value =
        serde_json::from_str(create_out.trim()).expect("valid JSON schedule create response");
    let task_id = created["task"]["id"].as_str().expect("task id").to_owned();
    assert_eq!(created["task"]["name"], "Agent Cron");
    assert!(created["task"]["project_id"].is_null());

    // 2. Caller's transcript must contain an inline `EventKind::ScheduleAction` card event!
    let evs = match ask(
        &mut client,
        Request::Poll {
            session_id: caller.id.clone(),
            after: 0.0,
        },
    )
    .await
    {
        Response::Events { events, .. } => events,
        other => panic!("{other:?}"),
    };
    assert!(
        evs.iter().any(|e| matches!(
            &e.event,
            EventKind::ScheduleAction {
                action: ScheduleActionKind::Created,
                task_id: tid,
                ..
            } if tid == &task_id
        )),
        "expected EventKind::ScheduleAction(Created) in caller transcript"
    );

    // 3. Running that scheduled task must block recursive `schedule create` inside the scheduled run!
    let run = match client
        .request(Request::RunScheduledTaskNow {
            task_id: task_id.clone(),
        })
        .await
    {
        Ok(Response::ScheduledRunStarted { run }) => *run,
        other => {
            let log = std::fs::read_to_string(host.directory.path().join("logs/server.log"))
                .unwrap_or_default();
            panic!("expected ScheduledRunStarted, got: {other:?}\n--- server.log ---\n{log}");
        }
    };
    let run_sess = run.session_id.expect("run session id");
    let run_evs = wait(&mut client, &run_sess, Status::Completed).await;
    let run_text = assistant_text(&run_evs);
    assert!(
        run_text.contains("ERR(") && run_text.contains("定时任务执行期间"),
        "expected anti-recursion block inside scheduled run, got: {run_text}"
    );

    // 4. Reject arbitrary project IDs via CLI (`--project` only accepts none|current).
    let bad_proj = run_turn(
        &mut client,
        &caller.id,
        "cli-sched-bad-proj",
        "latte-continue:schedule create --every 10m --project /etc/passwd --prompt 'nope'",
    )
    .await;
    assert!(
        bad_proj.starts_with("ERR("),
        "expected --project arbitrary path rejection, got: {bad_proj}"
    );
}
