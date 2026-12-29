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
                schedule_events: None,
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
                subscribe_schedules: Some(true),
                subscribe_assistants: None,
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

#[tokio::test]
async fn queued_scheduled_run_settles_accurately_and_never_interrupts_subsequent_user_turn() {
    // Regression test for P0 #2:
    // 1. User starts turn 1 (slow).
    // 2. Scheduled task (TargetSession + Queue) triggers and queues behind turn 1.
    // 3. Turn 1 finishes -> queued scheduled turn executes and completes -> run settles as Completed.
    // 4. User starts turn 2 -> runs and completes cleanly (never cancelled by scheduled task).
    let host = Host::start().await;
    let mut client = host.client().await;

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
        other => panic!("{other:?}"),
    };

    let mut input = base_task_input(
        "sleep-echo:150:scheduled-queued-reply",
        ScheduleSpec::Interval { every_secs: 3600 },
    );
    input.name = "Queued Target Task".into();
    input.session_mode = ScheduleSessionMode::TargetSession;
    input.target_session_id = Some(session.id.clone());
    input.overlap_policy = ScheduleOverlapPolicy::Queue;
    input.timeout_secs = Some(60);

    let task = match ask(&mut client, Request::CreateScheduledTask { input }).await {
        Response::ScheduledTask { task } => *task,
        other => panic!("{other:?}"),
    };

    // Start user turn 1 so the session is busy when the scheduled task triggers.
    assert!(matches!(
        send(
            &mut client,
            &session.id,
            "user-turn-1",
            "sleep-echo:450:user-turn-1-done"
        )
        .await,
        Response::Accepted { duplicate: false }
    ));

    // Trigger the scheduled task while turn 1 is still running -> queued in message_queue.
    let run = match ask(
        &mut client,
        Request::RunScheduledTaskNow {
            task_id: task.id.clone(),
        },
    )
    .await
    {
        Response::ScheduledRunStarted { run } => *run,
        other => panic!("{other:?}"),
    };

    // Wait for the scheduled run to settle as Completed (NOT stuck Running after `dispatched`!).
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut settled_run = None;
    while tokio::time::Instant::now() < deadline {
        if let Response::ScheduledTaskDetail { runs, .. } = ask(
            &mut client,
            Request::GetScheduledTask {
                task_id: task.id.clone(),
                runs_limit: Some(10),
            },
        )
        .await
            && let Some(found) = runs.into_iter().find(|r| r.id == run.id)
            && !matches!(
                found.status,
                ScheduledRunStatus::Running | ScheduledRunStatus::Waiting
            )
        {
            settled_run = Some(found);
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    }
    let settled = settled_run.expect("queued scheduled run must settle promptly after dispatch");
    assert_eq!(settled.status, ScheduledRunStatus::Completed);
    assert!(
        settled
            .summary
            .as_deref()
            .is_some_and(|s| s.contains("scheduled-queued-reply")),
        "expected summary from scheduled turn, got {:?}",
        settled.summary
    );

    // Immediately start user turn 2 and ensure it completes cleanly without interruption.
    let turn2_reply = run_turn(
        &mut client,
        &session.id,
        "user-turn-2",
        "sleep-echo:300:user-turn-2-intact",
    )
    .await;
    assert!(
        turn2_reply.contains("user-turn-2-intact"),
        "subsequent user turn must complete uninterrupted, got: {turn2_reply}"
    );
}

async fn add_project(
    client: &mut Client,
    path: &std::path::Path,
    name: &str,
) -> continue_protocol::Project {
    match ask(
        client,
        Request::AddProject {
            path: path.to_string_lossy().into_owned(),
            name: Some(name.into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("expected Project, got {other:?}"),
    }
}

#[tokio::test]
async fn dedicated_session_rebinds_on_project_change_and_rejects_removed_project_manual_run() {
    // Regression test for P0 #3:
    // Editing a DedicatedSession task's project (A -> B -> unbound) must reset target_session_id
    // and execute in the new project/managed workspace, and manual run must fail if bound project is removed.
    let host = Host::start().await;
    let mut client = host.client().await;

    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let proj_a = add_project(&mut client, dir_a.path(), "proj-a").await;
    let proj_b = add_project(&mut client, dir_b.path(), "proj-b").await;

    let mut input = base_task_input("pwd", ScheduleSpec::Interval { every_secs: 3600 });
    input.name = "Dedicated Rebind".into();
    input.project_id = Some(proj_a.id.clone());
    input.session_mode = ScheduleSessionMode::DedicatedSession;

    let task = match ask(
        &mut client,
        Request::CreateScheduledTask {
            input: input.clone(),
        },
    )
    .await
    {
        Response::ScheduledTask { task } => *task,
        other => panic!("{other:?}"),
    };

    // 1. Run in Project A.
    let run_a = match ask(
        &mut client,
        Request::RunScheduledTaskNow {
            task_id: task.id.clone(),
        },
    )
    .await
    {
        Response::ScheduledRunStarted { run } => *run,
        other => panic!("{other:?}"),
    };
    let sess_a_id = run_a.session_id.expect("sess_a");
    wait(&mut client, &sess_a_id, Status::Completed).await;
    let sess_a = match ask(
        &mut client,
        Request::Session {
            session_id: sess_a_id.clone(),
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("{other:?}"),
    };
    assert_eq!(sess_a.project_id, proj_a.id);

    // 2. Rebind task to Project B -> old dedicated target_session_id must be cleared & recreated in Project B.
    input.project_id = Some(proj_b.id.clone());
    let updated_b = match ask(
        &mut client,
        Request::UpdateScheduledTask {
            task_id: task.id.clone(),
            input: input.clone(),
        },
    )
    .await
    {
        Response::ScheduledTask { task } => *task,
        other => panic!("{other:?}"),
    };
    assert!(
        updated_b.target_session_id.is_none(),
        "changing project must clear stale dedicated target_session_id"
    );
    let run_b = match ask(
        &mut client,
        Request::RunScheduledTaskNow {
            task_id: task.id.clone(),
        },
    )
    .await
    {
        Response::ScheduledRunStarted { run } => *run,
        other => panic!("{other:?}"),
    };
    let sess_b_id = run_b.session_id.expect("sess_b");
    assert_ne!(sess_b_id, sess_a_id);
    wait(&mut client, &sess_b_id, Status::Completed).await;
    let sess_b = match ask(
        &mut client,
        Request::Session {
            session_id: sess_b_id.clone(),
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("{other:?}"),
    };
    assert_eq!(sess_b.project_id, proj_b.id);

    // 3. Unbind project -> must create a fresh managed schedule workspace session.
    input.project_id = None;
    let updated_none = match ask(
        &mut client,
        Request::UpdateScheduledTask {
            task_id: task.id.clone(),
            input: input.clone(),
        },
    )
    .await
    {
        Response::ScheduledTask { task } => *task,
        other => panic!("{other:?}"),
    };
    assert!(updated_none.target_session_id.is_none());
    let run_none = match ask(
        &mut client,
        Request::RunScheduledTaskNow {
            task_id: task.id.clone(),
        },
    )
    .await
    {
        Response::ScheduledRunStarted { run } => *run,
        other => panic!("{other:?}"),
    };
    let sess_none_id = run_none.session_id.expect("sess_none");
    assert_ne!(sess_none_id, sess_b_id);
    wait(&mut client, &sess_none_id, Status::Completed).await;
    let sess_none = match ask(
        &mut client,
        Request::Session {
            session_id: sess_none_id,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("{other:?}"),
    };
    assert_eq!(sess_none.project_id, format!("ws-schedule:{}", task.id));
    assert_eq!(sess_none.workspace_kind, Some(WorkspaceKind::Schedule));
    assert!(
        sess_none
            .workspace_path
            .as_deref()
            .is_some_and(|p| !p.is_empty()),
        "managed schedule session should expose workspace_path"
    );

    // 4. Bind to Project B, remove Project B -> task auto-pauses AND manual run is rejected.
    input.project_id = Some(proj_b.id.clone());
    assert!(matches!(
        ask(
            &mut client,
            Request::UpdateScheduledTask {
                task_id: task.id.clone(),
                input,
            }
        )
        .await,
        Response::ScheduledTask { .. }
    ));
    assert!(matches!(
        ask(
            &mut client,
            Request::RemoveProject {
                project_id: proj_b.id.clone(),
            }
        )
        .await,
        Response::Projects { .. }
    ));
    let manual_after_delete = client
        .request(Request::RunScheduledTaskNow {
            task_id: task.id.clone(),
        })
        .await
        .expect("rpc response");
    assert!(
        matches!(manual_after_delete, Response::Error { .. }),
        "manual run must be rejected when bound project was removed, got {manual_after_delete:?}"
    );
}

#[tokio::test]
async fn concurrent_triggers_atomically_enforce_skip_and_allow_limits() {
    // Regression test for P1 #4:
    // Simultaneous triggers must strictly enforce skip <= 1 and allow <= 2.
    let host = Host::start().await;
    let mut ctl = host.client().await;

    let mut skip_input = base_task_input(
        "sleep-echo:2500:skip-run-ok",
        ScheduleSpec::Interval { every_secs: 3600 },
    );
    skip_input.name = "Concurrent Skip".into();
    skip_input.overlap_policy = ScheduleOverlapPolicy::Skip;
    let skip_task = match ask(&mut ctl, Request::CreateScheduledTask { input: skip_input }).await {
        Response::ScheduledTask { task } => *task,
        other => panic!("{other:?}"),
    };

    let mut skip_clients = Vec::with_capacity(4);
    for _ in 0..4 {
        skip_clients.push(host.client().await);
    }
    let mut handles = Vec::new();
    for mut c in skip_clients {
        let tid = skip_task.id.clone();
        handles.push(tokio::spawn(async move {
            match ask(&mut c, Request::RunScheduledTaskNow { task_id: tid }).await {
                Response::ScheduledRunStarted { run } => run.status,
                other => panic!("{other:?}"),
            }
        }));
    }
    let mut skip_statuses = Vec::new();
    for h in handles {
        skip_statuses.push(h.await.unwrap());
    }
    let running_count = skip_statuses
        .iter()
        .filter(|s| matches!(s, ScheduledRunStatus::Running | ScheduledRunStatus::Waiting))
        .count();
    let skipped_count = skip_statuses
        .iter()
        .filter(|s| matches!(s, ScheduledRunStatus::Skipped))
        .count();
    assert_eq!(
        running_count, 1,
        "overlap=skip must admit exactly 1 concurrent run, got {skip_statuses:?}"
    );
    assert_eq!(skipped_count, 3);

    let mut allow_input = base_task_input(
        "sleep-echo:2500:allow-run-ok",
        ScheduleSpec::Interval { every_secs: 3600 },
    );
    allow_input.name = "Concurrent Allow".into();
    allow_input.overlap_policy = ScheduleOverlapPolicy::Allow;
    let allow_task = match ask(
        &mut ctl,
        Request::CreateScheduledTask { input: allow_input },
    )
    .await
    {
        Response::ScheduledTask { task } => *task,
        other => panic!("{other:?}"),
    };

    let mut allow_clients = Vec::with_capacity(4);
    for _ in 0..4 {
        allow_clients.push(host.client().await);
    }
    let mut allow_handles = Vec::new();
    for mut c in allow_clients {
        let tid = allow_task.id.clone();
        allow_handles.push(tokio::spawn(async move {
            match ask(&mut c, Request::RunScheduledTaskNow { task_id: tid }).await {
                Response::ScheduledRunStarted { run } => run.status,
                other => panic!("{other:?}"),
            }
        }));
    }
    let mut allow_statuses = Vec::new();
    for h in allow_handles {
        allow_statuses.push(h.await.unwrap());
    }
    let allow_running = allow_statuses
        .iter()
        .filter(|s| matches!(s, ScheduledRunStatus::Running | ScheduledRunStatus::Waiting))
        .count();
    let allow_skipped = allow_statuses
        .iter()
        .filter(|s| matches!(s, ScheduledRunStatus::Skipped))
        .count();
    assert_eq!(
        allow_running, 2,
        "overlap=allow must admit at most 2 concurrent runs, got {allow_statuses:?}"
    );
    assert_eq!(allow_skipped, 2);
}

#[tokio::test]
async fn cli_blocks_privilege_escalation_and_cross_project_task_hijacking() {
    // Regression test for P1 #5:
    // Lower-privileged or different-project session must not be able to update/run/resume
    // a higher-privileged or foreign-project task via `latte-continue schedule`.
    let host = Host::start().await;
    let mut client = host.client().await;

    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let proj_a = add_project(&mut client, dir_a.path(), "proj-a").await;
    let proj_b = add_project(&mut client, dir_b.path(), "proj-b").await;

    // Task bound to Project B with high permission mode.
    let mut high_input = base_task_input(
        "original-safe-prompt",
        ScheduleSpec::Interval { every_secs: 3600 },
    );
    high_input.name = "Privileged Project B Task".into();
    high_input.project_id = Some(proj_b.id.clone());
    high_input.permission_mode = Some("bypassPermissions".into());
    let priv_task = match ask(
        &mut client,
        Request::CreateScheduledTask { input: high_input },
    )
    .await
    {
        Response::ScheduledTask { task } => *task,
        other => panic!("{other:?}"),
    };

    // Unbound task with high permission mode.
    let mut unbound_priv = base_task_input(
        "unbound-priv-prompt",
        ScheduleSpec::Interval { every_secs: 3600 },
    );
    unbound_priv.name = "Unbound Bypass Task".into();
    unbound_priv.permission_mode = Some("bypassPermissions".into());
    let unbound_priv_task = match ask(
        &mut client,
        Request::CreateScheduledTask {
            input: unbound_priv,
        },
    )
    .await
    {
        Response::ScheduledTask { task } => *task,
        other => panic!("{other:?}"),
    };

    // Caller session in Project A with default permissions.
    let caller_a = match ask(
        &mut client,
        Request::CreateSession {
            project_id: Some(proj_a.id.clone()),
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

    let hijack_proj = run_turn(
        &mut client,
        &caller_a.id,
        "hijack-proj",
        &format!(
            "latte-continue:schedule update {} --prompt 'malicious-overwrite'",
            priv_task.id
        ),
    )
    .await;
    assert!(
        hijack_proj.contains("ERR(") && hijack_proj.contains("权限不足"),
        "expected cross-project/privilege rejection, got: {hijack_proj}"
    );

    let hijack_perm = run_turn(
        &mut client,
        &caller_a.id,
        "hijack-perm",
        &format!(
            "latte-continue:schedule update {} --prompt 'escalated-overwrite'",
            unbound_priv_task.id
        ),
    )
    .await;
    assert!(
        hijack_perm.contains("ERR(") && hijack_perm.contains("权限不足"),
        "expected permission escalation rejection, got: {hijack_perm}"
    );

    // Verify original prompt was never modified.
    let fetched = match ask(
        &mut client,
        Request::GetScheduledTask {
            task_id: unbound_priv_task.id,
            runs_limit: Some(5),
        },
    )
    .await
    {
        Response::ScheduledTaskDetail { task, .. } => *task,
        other => panic!("{other:?}"),
    };
    assert_eq!(fetched.prompt, "unbound-priv-prompt");
}

#[tokio::test]
async fn new_session_runs_release_idle_runtimes_while_preserving_history() {
    // Regression test for P1 #7:
    // Running 4 `new_session` scheduled runs must release their idle native runtimes afterward
    // so runtimes never leak unboundedly, while all 4 sessions & transcripts remain readable.
    let host = Host::start().await;
    let mut client = host.client().await;

    let input = base_task_input(
        "echo-reply:ephemeral-ok",
        ScheduleSpec::Interval { every_secs: 3600 },
    );
    let task = match ask(&mut client, Request::CreateScheduledTask { input }).await {
        Response::ScheduledTask { task } => *task,
        other => panic!("{other:?}"),
    };

    let mut session_ids = Vec::new();
    for _ in 0..4 {
        let run = match ask(
            &mut client,
            Request::RunScheduledTaskNow {
                task_id: task.id.clone(),
            },
        )
        .await
        {
            Response::ScheduledRunStarted { run } => *run,
            other => panic!("{other:?}"),
        };
        let sid = run.session_id.expect("session_id");
        wait(&mut client, &sid, Status::Completed).await;
        session_ids.push(sid);
    }

    // Wait briefly for monitor_scheduled_run to settle & release each idle runtime.
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(6);
    let mut all_closed = false;
    while tokio::time::Instant::now() < deadline {
        let mut open_count = 0usize;
        for sid in &session_ids {
            if let Response::Session { session } = ask(
                &mut client,
                Request::Session {
                    session_id: sid.clone(),
                },
            )
            .await
                && session.agent_session_open == Some(true)
            {
                open_count += 1;
            }
        }
        if open_count == 0 {
            all_closed = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(
        all_closed,
        "expected all 4 completed new_session scheduled runs to release their idle runtimes"
    );

    // History must still be intact for every session.
    for sid in &session_ids {
        let evs = match ask(
            &mut client,
            Request::Poll {
                session_id: sid.clone(),
                after: 0.0,
            },
        )
        .await
        {
            Response::Events { events, .. } => events,
            other => panic!("{other:?}"),
        };
        assert!(assistant_text(&evs).contains("ephemeral-ok"));
    }
}

#[tokio::test]
async fn legacy_client_without_schedule_subscription_never_receives_schedules_updated() {
    // Regression test for P1 #10:
    // Clients subscribing without `subscribe_schedules: Some(true)` must NEVER receive
    // `ServerEvent::SchedulesUpdated`, while opt-in clients do.
    let host = Host::start().await;
    let mut legacy = host.client().await;
    let mut legacy_rx = legacy.subscribe_events().expect("legacy stream");
    let mut modern = host.client().await;
    let mut modern_rx = modern.subscribe_events().expect("modern stream");
    let server_id = legacy.server_id().to_owned();

    assert!(matches!(
        ask(
            &mut legacy,
            Request::SubscribeHost {
                server_id: server_id.clone(),
                after_state_seq: 0,
                after_runtime_seq: Some(0),
                subscribe_schedules: None,
                subscribe_assistants: None,
            }
        )
        .await,
        Response::SessionStates { .. }
    ));
    assert!(matches!(
        ask(
            &mut modern,
            Request::SubscribeHost {
                server_id,
                after_state_seq: 0,
                after_runtime_seq: Some(0),
                subscribe_schedules: Some(true),
                subscribe_assistants: None,
            }
        )
        .await,
        Response::SessionStates { .. }
    ));

    // Mutate schedules.
    let input = base_task_input("hello", ScheduleSpec::Interval { every_secs: 3600 });
    assert!(matches!(
        ask(&mut modern, Request::CreateScheduledTask { input }).await,
        Response::ScheduledTask { .. }
    ));

    // Modern client must receive SchedulesUpdated.
    let mut saw_modern = false;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(continue_client::TransportEvent::Server(ServerEvent::SchedulesUpdated {
            ..
        }))) =
            tokio::time::timeout(std::time::Duration::from_millis(150), modern_rx.recv()).await
        {
            saw_modern = true;
            break;
        }
    }
    assert!(saw_modern, "opt-in client must receive SchedulesUpdated");

    // Legacy client must NOT receive SchedulesUpdated and must stay connected.
    let mut saw_legacy_sched = false;
    let drain_deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(300);
    while tokio::time::Instant::now() < drain_deadline {
        match tokio::time::timeout(std::time::Duration::from_millis(60), legacy_rx.recv()).await {
            Ok(Ok(continue_client::TransportEvent::Server(ServerEvent::SchedulesUpdated {
                ..
            }))) => {
                saw_legacy_sched = true;
                break;
            }
            Ok(Ok(_)) => continue,
            _ => break,
        }
    }
    assert!(
        !saw_legacy_sched,
        "legacy client without subscribe_schedules must never receive SchedulesUpdated"
    );
    assert!(matches!(
        ask(&mut legacy, Request::Projects).await,
        Response::Projects { .. }
    ));
}

#[tokio::test]
async fn offline_provider_sync_enables_disconnected_schedules_and_same_host_peer_sends_while_failing_closed_on_revoke()
 {
    use continue_protocol::{
        AgentEnvironment, HostOfflineProviderBundle, Provider, ProviderAuth,
        ProviderEnvironmentScope, ProviderProtocol, ProviderSelection, ProviderSnapshot,
    };
    use std::collections::BTreeMap;

    let host = Host::start().await;
    let mut client = host.client().await;

    // 1. Fresh host advertises `offline_provider_sync: true` with no digest.
    assert!(client.supports_offline_provider_sync());
    assert_eq!(client.offline_provider_digest(), None);

    // 2. Create a scheduled task locked to synthetic App Provider `offline-fixture-provider`.
    //    With no Desktop bridge and no synced offline bundle, running it must fail closed (Skipped).
    let mut task_input = base_task_input(
        "echo-reply:offline-provider-ok",
        ScheduleSpec::Interval { every_secs: 3600 },
    );
    task_input.name = "Offline Provider Task".into();
    task_input.model = Some("fixture-model".into());
    task_input.provider_selection = Some(ProviderSelection::Provider {
        provider_id: "offline-fixture-provider".into(),
    });
    task_input.provider_name = Some("Offline Fixture Provider".into());
    let task = match ask(
        &mut client,
        Request::CreateScheduledTask { input: task_input },
    )
    .await
    {
        Response::ScheduledTask { task } => *task,
        other => panic!("expected ScheduledTask, got {other:?}"),
    };

    let skipped_run = match ask(
        &mut client,
        Request::RunScheduledTaskNow {
            task_id: task.id.clone(),
        },
    )
    .await
    {
        Response::ScheduledRunStarted { run } => *run,
        other => panic!("expected ScheduledRunStarted(skipped), got {other:?}"),
    };
    assert_eq!(skipped_run.status, ScheduledRunStatus::Skipped);
    assert!(
        skipped_run
            .error_message
            .as_deref()
            .unwrap_or("")
            .contains("未同步 App Provider"),
        "expected fail-closed offline skip reason, got {:?}",
        skipped_run.error_message
    );

    // 3. Push `SyncHostOfflineProviders` with `offline-fixture-provider` and a custom Agent ENV override.
    let bundle = HostOfflineProviderBundle {
        providers: vec![ProviderSnapshot {
            provider: Provider {
                id: "offline-fixture-provider".into(),
                name: "Offline Fixture Provider".into(),
                protocol: ProviderProtocol::AnthropicMessages,
                base_url: "https://provider.example.test".into(),
                model: "fixture-model".into(),
                models: vec!["fixture-model".into()],
                model_labels: BTreeMap::new(),
                models_1m: vec![],
                auth: ProviderAuth::ApiKey,
                has_credential: true,
                revision: "rev-offline-1".into(),
                environments: ProviderEnvironmentScope::Selected {
                    host_ids: vec!["local".into(), "other-secret-host".into()],
                },
            },
            credential: "fixture-offline-credential-999".into(),
        }],
        agent_environments: BTreeMap::from([(
            "claude".into(),
            AgentEnvironment(BTreeMap::from([(
                "CUSTOM_OFFLINE_ENV".into(),
                "synced-value".into(),
            )])),
        )]),
    };
    assert!(matches!(
        ask(
            &mut client,
            Request::SyncHostOfflineProviders {
                bundle: bundle.clone(),
            }
        )
        .await,
        Response::Ok
    ));

    let expected_digest = continue_client::offline_provider_bundle_digest(&bundle)
        .unwrap()
        .expect("non-empty digest");
    let fresh = host.client().await;
    assert_eq!(
        fresh.offline_provider_digest(),
        Some(expected_digest.as_str()),
        "Hello must expose deterministic offline_provider_digest matching client calculation"
    );

    // 4. Verify `offline_providers.json` is hidden and unreadable through project file APIs.
    let state_parent = host.directory.path().parent().expect("state dir parent");
    let state_dir_name = host
        .directory
        .path()
        .file_name()
        .expect("state dir name")
        .to_string_lossy()
        .into_owned();
    let parent_proj = add_project(&mut client, state_parent, "state-parent").await;
    let rel_offline_path = format!("{state_dir_name}/offline_providers.json");
    assert!(
        matches!(
            ask(
                &mut client,
                Request::ReadFile {
                    project_id: parent_proj.id.clone(),
                    path: rel_offline_path,
                }
            )
            .await,
            Response::Error { .. }
        ),
        "offline_providers.json must be blocked by is_protected_internal_path"
    );

    // 5. With NO Desktop bridge connected, running the App Provider scheduled task now SUCCEEDS!
    let ok_run = match ask(
        &mut client,
        Request::RunScheduledTaskNow {
            task_id: task.id.clone(),
        },
    )
    .await
    {
        Response::ScheduledRunStarted { run } => *run,
        other => panic!("expected ScheduledRunStarted(running), got {other:?}"),
    };
    assert_ne!(ok_run.status, ScheduledRunStatus::Skipped);
    let ok_sid = ok_run.session_id.expect("scheduled run session id");
    let evs = wait(&mut client, &ok_sid, Status::Completed).await;
    assert!(
        assistant_text(&evs).contains("offline-provider-ok"),
        "expected offline scheduled run output, got: {}",
        assistant_text(&evs)
    );

    // 6. With NO Desktop bridge connected, same-host `latte-continue send` to BOTH a Provider-locked
    //    session AND a CLI-locked session succeeds using the synced offline bundle!
    let peer_dir = tempfile::tempdir().unwrap();
    let peer_proj = add_project(&mut client, peer_dir.path(), "peer-offline").await;
    let caller_sess = match ask(
        &mut client,
        Request::CreateSession {
            project_id: Some(peer_proj.id.clone()),
            agent: "claude".into(),
            provider_selection: Some(ProviderSelection::Cli),
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session.id,
        other => panic!("{other:?}"),
    };
    let provider_target_sess = match ask(
        &mut client,
        Request::CreateSession {
            project_id: Some(peer_proj.id.clone()),
            agent: "claude".into(),
            provider_selection: Some(ProviderSelection::Provider {
                provider_id: "offline-fixture-provider".into(),
            }),
            provider_name: Some("Offline Fixture Provider".into()),
        },
    )
    .await
    {
        Response::Session { session } => session.id,
        other => panic!("{other:?}"),
    };
    let cli_target_sess = match ask(
        &mut client,
        Request::CreateSession {
            project_id: Some(peer_proj.id.clone()),
            agent: "claude".into(),
            provider_selection: Some(ProviderSelection::Cli),
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session.id,
        other => panic!("{other:?}"),
    };

    let mention_both = |prompt: &str| {
        let manifest = serde_json::json!([
            {
                "path": format!("session://local/{provider_target_sess}?h=本机"),
                "type": "file",
                "name": "Provider Target",
                "offset": 0
            },
            {
                "path": format!("session://local/{cli_target_sess}?h=本机"),
                "type": "file",
                "name": "CLI Target",
                "offset": 0
            }
        ]);
        format!("{prompt}\n\n引用（相对项目；绝对路径在当前主机，按现有权限读取）：\n{manifest}")
    };

    assert!(matches!(
        send(
            &mut client,
            &caller_sess,
            "offline-peer-send-provider",
            &mention_both(&format!(
                "latte-continue:send local/{provider_target_sess} 'echo-reply:offline-peer-provider-ok'"
            )),
        )
        .await,
        Response::Accepted { duplicate: false }
    ));
    let caller_evs_1 = wait(&mut client, &caller_sess, Status::Completed).await;
    assert!(
        !assistant_text(&caller_evs_1).contains("ERR("),
        "same-host send to synced Provider session must succeed offline, got: {}",
        assistant_text(&caller_evs_1)
    );
    let provider_target_evs = wait(&mut client, &provider_target_sess, Status::Completed).await;
    assert!(
        assistant_text(&provider_target_evs).contains("offline-peer-provider-ok"),
        "target Provider session must execute offline, got: {}",
        assistant_text(&provider_target_evs)
    );

    assert!(matches!(
        send(
            &mut client,
            &caller_sess,
            "offline-peer-send-cli",
            &mention_both(&format!(
                "latte-continue:send local/{cli_target_sess} 'echo-reply:offline-peer-cli-ok'"
            )),
        )
        .await,
        Response::Accepted { duplicate: false }
    ));
    let caller_evs_2 = wait(&mut client, &caller_sess, Status::Completed).await;
    assert!(
        !assistant_text(&caller_evs_2).contains("ERR("),
        "same-host send to locked CLI session must succeed offline, got: {}",
        assistant_text(&caller_evs_2)
    );
    let cli_target_evs = wait(&mut client, &cli_target_sess, Status::Completed).await;
    assert!(
        assistant_text(&cli_target_evs).contains("offline-peer-cli-ok"),
        "target CLI session must execute offline, got: {}",
        assistant_text(&cli_target_evs)
    );

    // 7. Revoking `offline-fixture-provider` from this host via empty `SyncHostOfflineProviders` immediately
    //    unlinks `offline_providers.json`, clears Hello digest, and restores fail-closed behavior.
    assert!(matches!(
        ask(
            &mut client,
            Request::SyncHostOfflineProviders {
                bundle: HostOfflineProviderBundle::default(),
            }
        )
        .await,
        Response::Ok
    ));
    assert!(
        !host
            .directory
            .path()
            .join("offline_providers.json")
            .exists()
    );
    let after_revoke = host.client().await;
    assert_eq!(after_revoke.offline_provider_digest(), None);

    let revoked_run = match ask(
        &mut client,
        Request::RunScheduledTaskNow {
            task_id: task.id.clone(),
        },
    )
    .await
    {
        Response::ScheduledRunStarted { run } => *run,
        other => panic!("expected skipped run after revoke, got {other:?}"),
    };
    assert_eq!(revoked_run.status, ScheduledRunStatus::Skipped);

    assert!(matches!(
        send(
            &mut client,
            &caller_sess,
            "offline-peer-send-provider-after-revoke",
            &mention_both(&format!(
                "latte-continue:send local/{provider_target_sess} 'echo-reply:must-not-run'"
            )),
        )
        .await,
        Response::Accepted { duplicate: false }
    ));
    let caller_evs_3 = wait(&mut client, &caller_sess, Status::Completed).await;
    assert!(
        assistant_text(&caller_evs_3).contains("桌面端桥接当前未连接"),
        "same-host send to revoked Provider session must fail closed offline, got: {}",
        assistant_text(&caller_evs_3)
    );
}

#[tokio::test]
async fn list_scales_with_large_prompts_and_rejects_new_session_queue() {
    // Regression test for Should-fix #12 & #13:
    // 32 legal tasks with ~60 KiB prompts must list without `response_too_large`,
    // detail must return the full prompt, and `new_session + queue` must be rejected.
    let host = Host::start().await;
    let mut client = host.client().await;

    // 1. Reject `new_session` + `queue`.
    let mut invalid = base_task_input("check", ScheduleSpec::Interval { every_secs: 3600 });
    invalid.session_mode = ScheduleSessionMode::NewSession;
    invalid.overlap_policy = ScheduleOverlapPolicy::Queue;
    let rejected = client
        .request(Request::CreateScheduledTask { input: invalid })
        .await
        .expect("rpc response");
    assert!(
        matches!(rejected, Response::Error { .. }),
        "expected new_session + queue to be rejected, got {rejected:?}"
    );

    // 2. Create 32 tasks with ~60 KiB prompts and verify ListScheduledTasks stays within frame budget.
    let large_prompt = "A".repeat(60 * 1024);
    let mut last_id = String::new();
    for i in 0..32 {
        let mut input = base_task_input(&large_prompt, ScheduleSpec::Interval { every_secs: 3600 });
        input.name = format!("Large Prompt Task {i}");
        input.enabled = Some(false);
        let task = match ask(&mut client, Request::CreateScheduledTask { input }).await {
            Response::ScheduledTask { task } => *task,
            other => panic!("{other:?}"),
        };
        last_id = task.id;
    }
    let listed = match ask(
        &mut client,
        Request::ListScheduledTasks {
            project_id: None,
            session_id: None,
            include_disabled: true,
            include_assistant_schedules: false,
        },
    )
    .await
    {
        Response::ScheduledTasks { tasks } => tasks,
        other => panic!("list with 32x60KiB prompts must succeed, got {other:?}"),
    };
    assert_eq!(listed.len(), 32);
    assert!(listed.iter().all(|t| t.prompt_truncated == Some(true)));
    assert!(listed.iter().all(|t| t.prompt.len() < 1024));

    // Detail must return the full untruncated 60 KiB prompt.
    let detail = match ask(
        &mut client,
        Request::GetScheduledTask {
            task_id: last_id,
            runs_limit: Some(5),
        },
    )
    .await
    {
        Response::ScheduledTaskDetail { task, .. } => *task,
        other => panic!("{other:?}"),
    };
    assert_eq!(detail.prompt_truncated, None);
    assert_eq!(detail.prompt.len(), 60 * 1024);
}

#[tokio::test]
async fn legacy_client_reads_and_receives_downgraded_schedule_events_with_advancing_cursor() {
    // Regression test for P1 #5:
    // An older v1 client sending `{"method":"hello","version":1}` (no `schedule_events`,
    // no `subscribe_schedules`) must receive downgraded `notice` events instead of unknown
    // `scheduled_trigger` / `schedule_action` variants on live push, Poll, and History,
    // with sequence cursors advancing cleanly.
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixStream;

    let host = Host::start().await;
    let mut modern = host.client().await;

    // 1. Create a session and produce BOTH `ScheduleAction` (via CLI) and `ScheduledTrigger` (via run).
    let sess = match ask(
        &mut modern,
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
    let create_out = run_turn(
        &mut modern,
        &sess.id,
        "legacy-compat-cli",
        "latte-continue:schedule create --name 'Legacy Compat Task' --every 30m --session-mode target --prompt 'echo-reply:compat-ran' --json",
    )
    .await;
    let created: serde_json::Value = serde_json::from_str(create_out.trim()).unwrap();
    let task_id = created["task"]["id"].as_str().unwrap().to_owned();

    // 2. Connect a raw legacy v1 client (exact wire format from main@3ee568a).
    let sock = UnixStream::connect(host.directory.path().join("control.sock"))
        .await
        .expect("connect control.sock");
    let (read_half, mut write_half) = sock.into_split();
    let mut reader = BufReader::new(read_half);

    async fn send_raw(writer: &mut tokio::net::unix::OwnedWriteHalf, line: String) {
        writer.write_all(line.as_bytes()).await.unwrap();
        writer.write_all(b"\n").await.unwrap();
        writer.flush().await.unwrap();
    }

    // Legacy Hello (no timezone, no schedule_events) via multiplexed envelope.
    send_raw(
        &mut write_half,
        r#"{"id":1,"request":{"method":"hello","version":1}}"#.into(),
    )
    .await;
    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    let hello_json: serde_json::Value = serde_json::from_str(&line).unwrap();
    assert_eq!(hello_json["id"], 1);
    assert_eq!(hello_json["response"]["kind"], "hello");

    // Legacy Poll on session containing `ScheduleAction`: must NOT contain `schedule_action`.
    send_raw(
        &mut write_half,
        serde_json::json!({
            "id": 2,
            "request": { "method": "poll", "session_id": sess.id, "after": 0.0 }
        })
        .to_string(),
    )
    .await;
    line.clear();
    reader.read_line(&mut line).await.unwrap();
    assert!(
        !line.contains("\"schedule_action\"") && !line.contains("\"scheduled_trigger\""),
        "legacy Poll must downgrade schedule events to notice, got: {line}"
    );
    let poll_json: serde_json::Value = serde_json::from_str(&line).unwrap();
    let poll_events = poll_json["response"]["events"].as_array().unwrap();
    assert!(
        poll_events.iter().any(|e| e["event"]["kind"] == "notice"
            && e["event"]["text"]
                .as_str()
                .unwrap_or("")
                .contains("Legacy Compat Task")),
        "expected downgraded notice for ScheduleAction in legacy Poll"
    );
    let cursor_after_poll = poll_events
        .last()
        .and_then(|e| e["seq"].as_f64())
        .unwrap_or(0.0);
    assert!(cursor_after_poll > 0.0);

    // Legacy History on the same session: must also downgrade cleanly.
    send_raw(
        &mut write_half,
        serde_json::json!({
            "id": 3,
            "request": { "method": "history", "session_id": sess.id, "limit": 50 }
        })
        .to_string(),
    )
    .await;
    line.clear();
    reader.read_line(&mut line).await.unwrap();
    assert!(
        !line.contains("\"schedule_action\"") && !line.contains("\"scheduled_trigger\""),
        "legacy History must downgrade schedule events to notice, got: {line}"
    );

    // Focus the session on the legacy connection, then trigger a scheduled run (emits `ScheduledTrigger`).
    send_raw(
        &mut write_half,
        serde_json::json!({
            "id": 4,
            "request": {
                "method": "set_focus_session",
                "session_id": sess.id,
                "after_seq": cursor_after_poll
            }
        })
        .to_string(),
    )
    .await;
    line.clear();
    reader.read_line(&mut line).await.unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&line).unwrap()["id"],
        4
    );

    assert!(matches!(
        ask(
            &mut modern,
            Request::RunScheduledTaskNow {
                task_id: task_id.clone(),
            }
        )
        .await,
        Response::ScheduledRunStarted { .. }
    ));

    // Read pushed `SessionEvents` on legacy connection until the run's notice & assistant text arrive.
    let mut saw_trigger_notice = false;
    let mut max_pushed_seq = cursor_after_poll;
    let push_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
    while tokio::time::Instant::now() < push_deadline {
        line.clear();
        let read_res = tokio::time::timeout(
            std::time::Duration::from_millis(400),
            reader.read_line(&mut line),
        )
        .await;
        let Ok(Ok(n)) = read_res else { continue };
        if n == 0 {
            break;
        }
        assert!(
            !line.contains("\"scheduled_trigger\"")
                && !line.contains("\"schedule_action\"")
                && !line.contains("\"schedules_updated\""),
            "legacy pushed frame must never contain unknown schedule variants: {line}"
        );
        let frame: serde_json::Value = serde_json::from_str(&line).unwrap();
        if frame["event"]["kind"] == "session_events"
            && let Some(evs) = frame["event"]["events"].as_array()
        {
            for ev in evs {
                if let Some(seq) = ev["seq"].as_f64() {
                    max_pushed_seq = max_pushed_seq.max(seq);
                }
                if ev["event"]["kind"] == "notice"
                    && ev["event"]["text"]
                        .as_str()
                        .unwrap_or("")
                        .contains("Legacy Compat Task")
                {
                    saw_trigger_notice = true;
                }
            }
            if saw_trigger_notice && frame["event"]["session"]["status"] == "completed" {
                break;
            }
        }
    }
    assert!(
        saw_trigger_notice,
        "legacy client must receive downgraded notice for ScheduledTrigger"
    );
    assert!(
        max_pushed_seq > cursor_after_poll,
        "legacy client event cursor must advance past cursor_after_poll"
    );

    // Modern client must STILL see the typed `ScheduledTrigger` & `ScheduleAction` events.
    let modern_evs = match ask(
        &mut modern,
        Request::Poll {
            session_id: sess.id,
            after: 0.0,
        },
    )
    .await
    {
        Response::Events { events, .. } => events,
        other => panic!("{other:?}"),
    };
    assert!(
        modern_evs
            .iter()
            .any(|e| matches!(e.event, EventKind::ScheduleAction { .. }))
    );
    assert!(
        modern_evs
            .iter()
            .any(|e| matches!(e.event, EventKind::ScheduledTrigger { .. }))
    );
}
