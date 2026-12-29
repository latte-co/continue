mod common;

use common::*;
use continue_protocol::{
    ApprovedPlanTaskLaunch, AssistantAutonomyMode, AssistantBudgetPolicy, AssistantConfigInput,
    AssistantDecisionItem, AssistantLeasePayload, AssistantLeaseState, AssistantProjectScope,
    AssistantStatus, AssistantWorkerCredentialMode, ChangeAttributionState, ManagedTaskFilter,
    ManagedTaskStatus, ProjectAuthorizationState, Provider, ProviderAuth, ProviderProtocol,
    ProviderSnapshot, ScheduleMisfirePolicy, ScheduleNotifyPolicy, ScheduleOverlapPolicy,
    ScheduleSessionMode, ScheduleSpec, ScheduledTaskInput, StewardshipMode, TurnProvider,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

struct MockAnthropicServer {
    base_url: String,
    calls: Arc<AtomicUsize>,
    seen_bodies: Arc<Mutex<Vec<Value>>>,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

impl MockAnthropicServer {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let seen_bodies = Arc::new(Mutex::new(Vec::<Value>::new()));
        let calls_clone = calls.clone();
        let bodies_clone = seen_bodies.clone();
        let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel::<()>();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => break,
                    accepted = listener.accept() => {
                        let Ok((mut stream, _)) = accepted else { break };
                        let calls_ref = calls_clone.clone();
                        let bodies_ref = bodies_clone.clone();
                        tokio::spawn(async move {
                            let mut buf = Vec::new();
                            let mut tmp = [0u8; 4096];
                            let mut header_end = None;
                            let mut content_len = 0usize;
                            loop {
                                let Ok(n) = stream.read(&mut tmp).await else { return };
                                if n == 0 { break; }
                                buf.extend_from_slice(&tmp[..n]);
                                if header_end.is_none()
                                    && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                                {
                                    let end = pos + 4;
                                    header_end = Some(end);
                                    let headers_str = String::from_utf8_lossy(&buf[..end]);
                                    for line in headers_str.lines() {
                                        if let Some((k, v)) = line.split_once(':')
                                            && k.trim().eq_ignore_ascii_case("content-length")
                                        {
                                            content_len = v.trim().parse().unwrap_or(0);
                                        }
                                    }
                                }
                                if let Some(end) = header_end
                                    && buf.len() >= end + content_len
                                {
                                    break;
                                }
                            }
                            let Some(end) = header_end else { return };
                            let headers_str = String::from_utf8_lossy(&buf[..end]);
                            if !headers_str
                                .to_ascii_lowercase()
                                .contains("x-api-key: sk-assistant-test-key")
                            {
                                let body = b"{\"error\":\"invalid api key\"}";
                                let resp = format!(
                                    "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                    body.len()
                                );
                                let _ = stream.write_all(resp.as_bytes()).await;
                                let _ = stream.write_all(body).await;
                                return;
                            }
                            let body_json: Value =
                                serde_json::from_slice(&buf[end..end + content_len]).unwrap_or(Value::Null);
                            bodies_ref.lock().unwrap().push(body_json.clone());
                            let idx = calls_ref.fetch_add(1, Ordering::SeqCst);

                            let messages = body_json["messages"].as_array().cloned().unwrap_or_default();
                            let last_msg_str = serde_json::to_string(messages.last().unwrap_or(&Value::Null)).unwrap();

                            let response_payload = if last_msg_str.contains("tool_result")
                                && last_msg_str.contains("README.md")
                            {
                                let sys_str = serde_json::to_string(&body_json["system"]).unwrap();
                                let pid = extract_project_id_from_system(&sys_str);
                                json!({
                                    "id": format!("msg_{idx}"),
                                    "type": "message",
                                    "role": "assistant",
                                    "content": [
                                        {
                                            "type": "tool_use",
                                            "id": format!("toolu_plan_{idx}"),
                                            "name": "propose_task_plan",
                                            "input": {
                                                "title": "在项目中生成 feature.txt",
                                                "explanation": "已核对 README.md，派发单个 Worker 生成目标文件。",
                                                "items": [
                                                    {
                                                        "item_id": "item-1",
                                                        "title": "写入 src/feature.txt",
                                                        "project_id": pid,
                                                        "agent": "claude",
                                                        "goal_prompt": "write-file:src/feature.txt:hello-from-worker\n",
                                                        "done_when": "src/feature.txt 已写入"
                                                    }
                                                ]
                                            }
                                        }
                                    ],
                                    "stop_reason": "tool_use",
                                    "usage": { "input_tokens": 120, "output_tokens": 60 }
                                })
                            } else if last_msg_str.contains("tool_result") {
                                json!({
                                    "id": format!("msg_{idx}"),
                                    "type": "message",
                                    "role": "assistant",
                                    "content": [
                                        {
                                            "type": "text",
                                            "text": "计划与进展已同步，请查阅。"
                                        }
                                    ],
                                    "stop_reason": "end_turn",
                                    "usage": { "input_tokens": 140, "output_tokens": 30 }
                                })
                            } else if last_msg_str.contains("写入 src/feature.txt") {
                                json!({
                                    "id": format!("msg_{idx}"),
                                    "type": "message",
                                    "role": "assistant",
                                    "content": [
                                        {
                                            "type": "text",
                                            "text": "托管任务「写入 src/feature.txt」已执行完成，文件变更已核对。"
                                        }
                                    ],
                                    "stop_reason": "end_turn",
                                    "usage": { "input_tokens": 160, "output_tokens": 35 }
                                })
                            } else if last_msg_str.contains("请检查项目并生成计划") {
                                let sys_str = serde_json::to_string(&body_json["system"]).unwrap();
                                let pid = extract_project_id_from_system(&sys_str);
                                json!({
                                    "id": format!("msg_{idx}"),
                                    "type": "message",
                                    "role": "assistant",
                                    "content": [
                                        {
                                            "type": "tool_use",
                                            "id": format!("toolu_inspect_{idx}"),
                                            "name": "project_inspect",
                                            "input": {
                                                "project_id": pid,
                                                "action": "list_files",
                                                "path": ""
                                            }
                                        }
                                    ],
                                    "stop_reason": "tool_use",
                                    "usage": { "input_tokens": 100, "output_tokens": 45 }
                                })
                            } else {
                                json!({
                                    "id": format!("msg_{idx}"),
                                    "type": "message",
                                    "role": "assistant",
                                    "content": [
                                        {
                                            "type": "text",
                                            "text": "助理巡检完成，一切正常。"
                                        }
                                    ],
                                    "stop_reason": "end_turn",
                                    "usage": { "input_tokens": 90, "output_tokens": 20 }
                                })
                            };

                            let body_bytes = serde_json::to_vec(&response_payload).unwrap();
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                body_bytes.len()
                            );
                            let _ = stream.write_all(resp.as_bytes()).await;
                            let _ = stream.write_all(&body_bytes).await;
                        });
                    }
                }
            }
        });

        Self {
            base_url: format!("http://{addr}"),
            calls,
            seen_bodies,
            shutdown_tx: Some(shutdown_tx),
        }
    }

    fn snapshot(&self) -> Box<ProviderSnapshot> {
        Box::new(ProviderSnapshot {
            provider: Provider {
                id: "prov-brain-1".into(),
                name: "Local Mock Anthropic".into(),
                protocol: ProviderProtocol::AnthropicMessages,
                base_url: self.base_url.clone(),
                model: "claude-sonnet-4-5-20250929".into(),
                models: vec!["claude-sonnet-4-5-20250929".into()],
                model_labels: BTreeMap::new(),
                models_1m: vec![],
                auth: ProviderAuth::ApiKey,
                has_credential: true,
                revision: "rev-1".into(),
                environments: Default::default(),
            },
            credential: "sk-assistant-test-key".into(),
        })
    }
}

impl Drop for MockAnthropicServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

fn extract_project_id_from_system(sys_json: &str) -> String {
    let bytes = sys_json.as_bytes();
    for i in 0..bytes.len().saturating_sub(36) {
        let Ok(slice) = std::str::from_utf8(&bytes[i..i + 36]) else {
            continue;
        };
        if slice.as_bytes()[8] == b'-'
            && slice.as_bytes()[13] == b'-'
            && slice.as_bytes()[18] == b'-'
            && slice.as_bytes()[23] == b'-'
            && slice.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
        {
            return slice.to_owned();
        }
    }
    panic!("failed to extract project UUID from system prompt: {sys_json}");
}

fn base_assistant_input(name: &str, project_ids: Vec<String>) -> AssistantConfigInput {
    AssistantConfigInput {
        name: name.into(),
        authorized_projects: project_ids
            .into_iter()
            .map(|project_id| AssistantProjectScope {
                project_id,
                auth_state: ProjectAuthorizationState::Valid,
                watch_git: Default::default(),
                watch_doc_globs: vec![],
            })
            .collect(),
        allow_general_workspace: true,
        provider_id: "prov-brain-1".into(),
        provider_name: "Local Mock Anthropic".into(),
        provider_protocol: ProviderProtocol::AnthropicMessages,
        interactive_model: "claude-sonnet-4-5-20250929".into(),
        patrol_model: None,
        effort: None,
        default_worker_agent: "claude".into(),
        default_worker_permission_mode: None,
        worker_credential_mode: AssistantWorkerCredentialMode::Cli,
        autonomy_mode: AssistantAutonomyMode::PlanConfirm,
        budget_policy: AssistantBudgetPolicy::default(),
        patrol_schedule: None,
        timezone: "UTC".into(),
        quiet_hours: None,
        instructions_markdown: Some("请遵循最小改动原则。".into()),
    }
}

#[tokio::test]
async fn private_paths_are_excluded_when_parent_is_registered_and_project_rebinding_invalidates_access()
 {
    let host = Host::start().await;
    let mut client = host.client().await;

    let parent_home = tempfile::tempdir().unwrap();
    std::fs::write(parent_home.path().join("README.md"), "# Public Project\n").unwrap();
    let dot_latte_data = parent_home.path().join(".latte/continue/data");
    let dot_latte_cfg = parent_home.path().join(".latte/continue/config");
    std::fs::create_dir_all(&dot_latte_data).unwrap();
    std::fs::create_dir_all(&dot_latte_cfg).unwrap();
    std::fs::write(dot_latte_data.join("lease.json"), "{\"secret\":\"top\"}").unwrap();
    std::fs::write(dot_latte_cfg.join("providers.json"), "{\"key\":\"secret\"}").unwrap();
    std::fs::write(parent_home.path().join("daemon.sock"), "s").unwrap();

    let project = match ask(
        &mut client,
        Request::AddProject {
            path: parent_home.path().to_string_lossy().into_owned(),
            name: Some("HomeRoot".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected response: {other:?}"),
    };

    assert!(matches!(
        ask(
            &mut client,
            Request::ReadFile {
                project_id: project.id.clone(),
                path: "README.md".into(),
            }
        )
        .await,
        Response::Content { .. }
    ));
    for forbidden in [
        ".latte/continue/data/lease.json",
        ".latte/continue/config/providers.json",
        "daemon.sock",
    ] {
        assert!(
            matches!(
                ask(
                    &mut client,
                    Request::ReadFile {
                        project_id: project.id.clone(),
                        path: forbidden.into(),
                    }
                )
                .await,
                Response::Error { .. }
            ),
            "expected ReadFile to reject {forbidden}"
        );
        assert!(
            matches!(
                ask(
                    &mut client,
                    Request::PreviewSource {
                        project_id: project.id.clone(),
                        session_id: None,
                        path: forbidden.into(),
                        offset: 0,
                    }
                )
                .await,
                Response::Error { .. }
            ),
            "expected PreviewSource to reject {forbidden}"
        );
    }

    let detail = match ask(
        &mut client,
        Request::CreateAssistant {
            input: base_assistant_input("安全边界管家", vec![project.id.clone()]),
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail,
        other => panic!("unexpected: {other:?}"),
    };
    assert!(detail.summary.invalidated_project_ids.is_empty());

    let rebound_dir = tempfile::tempdir().unwrap();
    std::fs::write(rebound_dir.path().join("README.md"), "# Rebound\n").unwrap();
    let _ = ask(
        &mut client,
        Request::UpdateProject {
            project_id: project.id.clone(),
            name: "HomeRoot".into(),
            path: rebound_dir.path().to_string_lossy().into_owned(),
        },
    )
    .await;

    let after_rebind = match ask(
        &mut client,
        Request::GetAssistant {
            assistant_id: detail.summary.id.clone(),
            control_provider: None,
            worker_provider: None,
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail,
        other => panic!("unexpected: {other:?}"),
    };
    assert_eq!(
        after_rebind.summary.invalidated_project_ids,
        vec![project.id.clone()],
        "path rebind must immediately invalidate assistant project grant"
    );

    let reauthorized = match ask(
        &mut client,
        Request::ReauthorizeAssistantProject {
            assistant_id: detail.summary.id.clone(),
            project_id: project.id.clone(),
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail,
        other => panic!("unexpected: {other:?}"),
    };
    assert!(reauthorized.summary.invalidated_project_ids.is_empty());
}

#[tokio::test]
async fn legacy_sqlite_migration_backfills_automated_origins_and_blocks_peer_grant_escalation() {
    let dir = tempfile::Builder::new()
        .prefix("ct-mig-")
        .tempdir_in("/tmp")
        .unwrap();
    let db_path = dir.path().join("state.sqlite");

    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'user');
             CREATE TABLE sessions(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), data TEXT NOT NULL);
             CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id), at REAL NOT NULL, data TEXT NOT NULL);
             CREATE TABLE requests(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, text TEXT NOT NULL);
             CREATE TABLE message_queue(position INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL REFERENCES sessions(id), admission TEXT NOT NULL, data TEXT NOT NULL, fingerprint TEXT, status TEXT NOT NULL DEFAULT 'pending', sort_order INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE message_queue_state(session_id TEXT PRIMARY KEY REFERENCES sessions(id), paused INTEGER NOT NULL DEFAULT 0, reason TEXT);
             CREATE TABLE scheduled_tasks(id TEXT PRIMARY KEY, project_id TEXT, managed_project_id TEXT REFERENCES projects(id), name TEXT NOT NULL, prompt TEXT NOT NULL, spec_json TEXT NOT NULL, timezone TEXT NOT NULL, agent TEXT NOT NULL, model TEXT, effort TEXT, permission_mode TEXT, provider_selection_json TEXT, provider_name TEXT, session_mode TEXT NOT NULL, target_session_id TEXT, overlap_policy TEXT NOT NULL DEFAULT 'skip', misfire_policy_json TEXT NOT NULL, timeout_secs INTEGER NOT NULL DEFAULT 1800, max_runs INTEGER, expires_at REAL, max_consecutive_failures INTEGER NOT NULL DEFAULT 5, notify_policy TEXT NOT NULL DEFAULT 'errors_and_waiting', status TEXT NOT NULL DEFAULT 'enabled', pause_reason TEXT, next_run_at REAL, last_run_at REAL, last_run_status TEXT, last_run_summary TEXT, last_run_duration_ms REAL, run_count INTEGER NOT NULL DEFAULT 0, consecutive_failures INTEGER NOT NULL DEFAULT 0, created_by_session_id TEXT, created_at REAL NOT NULL, updated_at REAL NOT NULL);
             CREATE TABLE scheduled_runs(id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE, trigger_kind TEXT NOT NULL, scheduled_for REAL NOT NULL, started_at REAL NOT NULL, finished_at REAL, status TEXT NOT NULL, session_id TEXT, request_id TEXT, summary TEXT, error_message TEXT);
             CREATE TABLE inter_session_turns(request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, from_host_id TEXT NOT NULL, from_session_id TEXT NOT NULL, from_title TEXT NOT NULL, hop INTEGER NOT NULL, created_at REAL NOT NULL);
             CREATE TABLE peer_session_grants(local_session_id TEXT NOT NULL, peer_host_id TEXT NOT NULL, peer_session_id TEXT NOT NULL, updated_at REAL NOT NULL, confirmed INTEGER NOT NULL DEFAULT 1, provisional_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(local_session_id, peer_host_id, peer_session_id));",
        )
        .unwrap();

        let proj_dir = dir.path().join("proj");
        std::fs::create_dir_all(&proj_dir).unwrap();
        let canonical_proj = proj_dir.canonicalize().unwrap();
        conn.execute(
            "INSERT INTO projects(id,name,path,kind) VALUES ('p1','Proj',?1,'user')",
            [canonical_proj.to_string_lossy().as_ref()],
        )
        .unwrap();

        let s1 = json!({
            "id": "11111111-1111-4111-8111-111111111111",
            "project_id": "p1",
            "title": "Source",
            "agent": "claude",
            "native_id": null,
            "model": null,
            "effort": null,
            "permission_mode": null,
            "status": "completed",
            "created_at": 1700000000,
            "custom_title": false,
            "title_requested": false,
            "pinned_at": null,
            "unread": false,
            "archived": false
        });
        let s2 = json!({
            "id": "22222222-2222-4222-8222-222222222222",
            "project_id": "p1",
            "title": "SecretTarget",
            "agent": "claude",
            "native_id": null,
            "model": null,
            "effort": null,
            "permission_mode": null,
            "status": "completed",
            "created_at": 1700000000,
            "custom_title": false,
            "title_requested": false,
            "pinned_at": null,
            "unread": false,
            "archived": false
        });
        conn.execute(
            "INSERT INTO sessions VALUES (?1,'p1',?2)",
            ["11111111-1111-4111-8111-111111111111", &s1.to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sessions VALUES (?1,'p1',?2)",
            ["22222222-2222-4222-8222-222222222222", &s2.to_string()],
        )
        .unwrap();

        let mention_text = "请联动处理\n引用（相对项目；绝对路径在当前主机，按现有权限读取）：\n[{\"type\":\"file\",\"name\":\"SecretTarget\",\"path\":\"session://local/22222222-2222-4222-8222-222222222222\"}]";
        for req_id in ["req-sched", "req-peer", "req-legacy"] {
            conn.execute(
                "INSERT INTO requests(id,session_id,text) VALUES (?1,'11111111-1111-4111-8111-111111111111',?2)",
                [req_id, mention_text],
            )
            .unwrap();
            let ev = json!({
                "kind": "user",
                "request_id": req_id,
                "text": mention_text
            });
            conn.execute(
                "INSERT INTO events(session_id,at,data) VALUES ('11111111-1111-4111-8111-111111111111',1700000001.0,?1)",
                [ev.to_string()],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO scheduled_tasks(id,project_id,name,prompt,spec_json,timezone,agent,session_mode,misfire_policy_json,status,created_at,updated_at)
             VALUES ('task-99','p1','Daily','ping','{\"kind\":\"interval\",\"every_secs\":3600}','UTC','claude','target_session','{\"kind\":\"skip\"}','disabled',1700000000.0,1700000000.0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO scheduled_runs(id,task_id,session_id,request_id,trigger_kind,scheduled_for,started_at,status)
             VALUES ('run-1','task-99','11111111-1111-4111-8111-111111111111','req-sched','scheduled',1700000000.0,1700000000.0,'succeeded')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inter_session_turns(request_id,session_id,from_host_id,from_session_id,from_title,hop,created_at)
             VALUES ('req-peer','11111111-1111-4111-8111-111111111111','remote-a','99999999-9999-4999-8999-999999999999','RemotePeer',1,1700000000.0)",
            [],
        )
        .unwrap();
    }

    let mut child = Host::spawn(dir.path(), &[]);
    let deadline = Instant::now() + Duration::from_secs(10);
    while !dir.path().join("control.sock").exists() {
        assert!(
            Instant::now() < deadline,
            "migrated server readiness timeout"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let bridge = fixture_bridge::prepare(
        dir.path(),
        &[],
        Path::new(env!("CARGO_BIN_EXE_latte-continue-server")),
    );
    let mut client = Client::local(&bridge, Some(dir.path())).await.unwrap();
    let _ = ask(
        &mut client,
        Request::Hello {
            version: VERSION,
            timeout_profile: None,
            timezone: None,
            schedule_events: None,
        },
    )
    .await;

    // Trigger History read on `s1` so `sync_session_at_grants` scans its unscanned events!
    let _ = ask(
        &mut client,
        Request::History {
            session_id: "11111111-1111-4111-8111-111111111111".into(),
            before: None,
        },
    )
    .await;

    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        let get_origin = |req_id: &str| -> (String, Option<String>) {
            conn.query_row(
                "SELECT origin_kind, origin_actor_id FROM requests WHERE id=?1",
                [req_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap()
        };
        assert_eq!(
            get_origin("req-sched"),
            ("scheduled_run".into(), Some("task-99".into()))
        );
        assert_eq!(
            get_origin("req-peer"),
            (
                "peer_session".into(),
                Some("remote-a/99999999-9999-4999-8999-999999999999".into())
            )
        );
        assert_eq!(get_origin("req-legacy"), ("legacy_unknown".into(), None));

        let grant_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM peer_session_grants", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            grant_count, 0,
            "pre-Assistant automated or legacy_unknown turns must never mint peer_session_grants"
        );
    }

    let _ = kill(Pid::from_raw(child.id() as i32), Signal::SIGINT);
    let _ = child.wait();
}

#[tokio::test]
async fn v1_closed_loop_plan_confirm_worker_dispatch_retirement_and_credential_lifecycle() {
    let mock_llm = MockAnthropicServer::start().await;
    let host = Host::start().await;
    let mut client = host.client().await;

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
            assistant_agents: true,
            ..
        }
    ));

    let repo_dir = tempfile::tempdir().unwrap();
    Command::new("git")
        .args(["init", "-q"])
        .current_dir(repo_dir.path())
        .status()
        .unwrap();
    std::fs::write(repo_dir.path().join("README.md"), "# Demo Repo\n").unwrap();
    let project = match ask(
        &mut client,
        Request::AddProject {
            path: repo_dir.path().to_string_lossy().into_owned(),
            name: Some("DemoRepo".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected: {other:?}"),
    };

    let created = match ask(
        &mut client,
        Request::CreateAssistant {
            input: base_assistant_input("研发总管", vec![project.id.clone()]),
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail,
        other => panic!("unexpected: {other:?}"),
    };
    let assistant_id = created.summary.id.clone();
    assert_eq!(created.summary.status, AssistantStatus::ArmedIdle);

    let _ = ask(
        &mut client,
        Request::SendAssistantMessage {
            assistant_id: assistant_id.clone(),
            request_id: "user-goal-1".into(),
            text: "请检查项目并生成计划".into(),
            control_provider: Some(mock_llm.snapshot()),
        },
    )
    .await;

    let deadline = Instant::now() + Duration::from_secs(15);
    let (decision_id, item_id) = loop {
        let Response::AssistantDetail { detail } = ask(
            &mut client,
            Request::GetAssistant {
                assistant_id: assistant_id.clone(),
                control_provider: None,
                worker_provider: None,
            },
        )
        .await
        else {
            panic!("expected AssistantDetail");
        };
        if detail.summary.status == AssistantStatus::WaitingDecision
            && let Some(AssistantDecisionItem::TaskPlan {
                decision_id, items, ..
            }) = detail.pending_decisions.first()
        {
            break (decision_id.clone(), items[0].item_id.clone());
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for TaskPlan decision; current status: {:?}",
            detail.summary.status
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };

    {
        let bodies = mock_llm.seen_bodies.lock().unwrap();
        assert!(!bodies.is_empty());
        let first_str = serde_json::to_string(&bodies[0]).unwrap();
        assert!(
            first_str.contains("\"ephemeral\""),
            "Anthropic Brain requests must carry cache_control ephemeral breakpoints"
        );
    }

    let worker_session_id = uuid::Uuid::new_v4().to_string();
    let _ = ask(
        &mut client,
        Request::DecideAssistantPlan {
            assistant_id: assistant_id.clone(),
            decision_id,
            approved: true,
            approved_launches: vec![ApprovedPlanTaskLaunch {
                item_id,
                session_id: worker_session_id.clone(),
            }],
            control_provider: Some(mock_llm.snapshot()),
            worker_provider: Some(TurnProvider::Cli),
        },
    )
    .await;

    let calls_before_summary = mock_llm.calls.load(Ordering::SeqCst);
    let completed_task = loop {
        let Response::AssistantTasks { tasks, .. } = ask(
            &mut client,
            Request::ListAssistantTasks {
                assistant_id: assistant_id.clone(),
                filter: ManagedTaskFilter::All,
                limit: Some(10),
                before: None,
            },
        )
        .await
        else {
            panic!("expected AssistantTasks");
        };
        if let Some(task) = tasks.iter().find(|t| t.session_id == worker_session_id)
            && matches!(
                task.status,
                ManagedTaskStatus::Accepted | ManagedTaskStatus::Reviewing
            )
            && mock_llm.calls.load(Ordering::SeqCst) > calls_before_summary
        {
            break task.clone();
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for Worker task completion and Brain summary wake"
        );
        tokio::time::sleep(Duration::from_millis(60)).await;
    };

    assert_eq!(
        std::fs::read_to_string(repo_dir.path().join("src/feature.txt")).unwrap(),
        "hello-from-worker"
    );
    assert_eq!(
        completed_task.attribution_state,
        ChangeAttributionState::IsolatedRoot
    );
    assert!(
        completed_task.changed_files.unwrap_or(0) >= 1
            && completed_task.added_lines.unwrap_or(0) >= 1,
        "expected diff stats on completed ManagedTaskRecord: {completed_task:?}"
    );

    let retire_deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let Response::Session { session } = ask(
            &mut client,
            Request::Session {
                session_id: worker_session_id.clone(),
            },
        )
        .await
        else {
            panic!("expected Session");
        };
        assert_eq!(session.assistant_id.as_deref(), Some(assistant_id.as_str()));
        assert_eq!(
            session.stewardship_mode,
            Some(StewardshipMode::AssistantManaged)
        );
        if session.agent_session_open == Some(false) {
            break;
        }
        assert!(
            Instant::now() < retire_deadline,
            "idle Worker CLI must retire automatically after completion"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Drop V1 connection -> wake without snapshot pauses at AwaitingCredentials -> supplying snapshot resumes!
    drop(client);
    tokio::time::sleep(Duration::from_millis(80)).await;
    let mut client2 = host.client().await;
    let _ = ask(
        &mut client2,
        Request::WakeAssistantNow {
            assistant_id: assistant_id.clone(),
            note: Some("离线唤醒测试".into()),
            control_provider: None,
        },
    )
    .await;
    let pause_deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let Response::AssistantDetail { detail } = ask(
            &mut client2,
            Request::GetAssistant {
                assistant_id: assistant_id.clone(),
                control_provider: None,
                worker_provider: None,
            },
        )
        .await
        else {
            panic!("expected AssistantDetail");
        };
        if detail.summary.status == AssistantStatus::AwaitingCredentials {
            break;
        }
        assert!(
            Instant::now() < pause_deadline,
            "expected AwaitingCredentials without snapshot, got {:?}",
            detail.summary.status
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }

    let _ = ask(
        &mut client2,
        Request::WakeAssistantNow {
            assistant_id: assistant_id.clone(),
            note: None,
            control_provider: Some(mock_llm.snapshot()),
        },
    )
    .await;
    let resume_deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let Response::AssistantDetail { detail } = ask(
            &mut client2,
            Request::GetAssistant {
                assistant_id: assistant_id.clone(),
                control_provider: None,
                worker_provider: None,
            },
        )
        .await
        else {
            panic!("expected AssistantDetail");
        };
        if detail.summary.status == AssistantStatus::ArmedIdle {
            break;
        }
        assert!(
            Instant::now() < resume_deadline,
            "expected resume to ArmedIdle"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    {
        let bodies = mock_llm.seen_bodies.lock().unwrap();
        assert!(
            bodies
                .iter()
                .any(|b| serde_json::to_string(b).unwrap().contains("离线唤醒测试")),
            "deferred WakeAssistantNow note must reach the Brain LLM upon credential resume"
        );
    }

    // V2 Lease contract: RevokeAssistantLease is sticky and rejects RefreshAssistantLease!
    let lease_payload = AssistantLeasePayload {
        control_provider: mock_llm.snapshot(),
        worker_launch: Some(TurnProvider::Cli),
    };
    let Response::AssistantDetail { detail: leased } = ask(
        &mut client2,
        Request::GrantAssistantLease {
            assistant_id: assistant_id.clone(),
            lease: lease_payload.clone(),
        },
    )
    .await
    else {
        panic!("expected AssistantDetail");
    };
    assert_eq!(leased.summary.lease_state, AssistantLeaseState::Active);
    let granted_epoch = leased.summary.lease_epoch;

    let Response::AssistantDetail { detail: revoked } = ask(
        &mut client2,
        Request::RevokeAssistantLease {
            assistant_id: assistant_id.clone(),
        },
    )
    .await
    else {
        panic!("expected AssistantDetail");
    };
    assert_eq!(revoked.summary.lease_state, AssistantLeaseState::Revoked);
    assert!(
        matches!(
            ask(
                &mut client2,
                Request::RefreshAssistantLease {
                    assistant_id: assistant_id.clone(),
                    expected_lease_epoch: granted_epoch,
                    lease: lease_payload,
                }
            )
            .await,
            Response::Error { .. }
        ),
        "RefreshAssistantLease must never silently reactivate a revoked lease"
    );
}

#[tokio::test]
async fn busy_worker_queued_human_message_atomically_claims_takeover_while_scheduled_runs_preserve_stewardship()
 {
    let host = Host::start().await;
    let mut client = host.client().await;

    let proj_dir = tempfile::tempdir().unwrap();
    let project = match ask(
        &mut client,
        Request::AddProject {
            path: proj_dir.path().to_string_lossy().into_owned(),
            name: Some("TakeoverProj".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected: {other:?}"),
    };
    let created = match ask(
        &mut client,
        Request::CreateAssistant {
            input: base_assistant_input("接管测试管家", vec![project.id.clone()]),
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail,
        other => panic!("unexpected: {other:?}"),
    };

    let worker_session = match ask(
        &mut client,
        Request::CreateSession {
            project_id: Some(project.id.clone()),
            agent: "claude".into(),
            provider_selection: None,
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("unexpected: {other:?}"),
    };

    let _ = ask(
        &mut client,
        Request::AdoptManagedSession {
            assistant_id: created.summary.id.clone(),
            session_id: worker_session.id.clone(),
            done_when: Some("长耗时任务完成".into()),
        },
    )
    .await;

    let sched_task = match ask(
        &mut client,
        Request::CreateScheduledTask {
            input: ScheduledTaskInput {
                name: "Automated Check".into(),
                prompt: "echo-reply:scheduled-ping".into(),
                spec: ScheduleSpec::Interval { every_secs: 3600 },
                timezone: "UTC".into(),
                project_id: Some(project.id.clone()),
                agent: "claude".into(),
                model: None,
                effort: None,
                permission_mode: None,
                provider_selection: None,
                provider_name: None,
                session_mode: ScheduleSessionMode::TargetSession,
                target_session_id: Some(worker_session.id.clone()),
                overlap_policy: ScheduleOverlapPolicy::Queue,
                misfire_policy: ScheduleMisfirePolicy::Skip,
                timeout_secs: Some(120),
                max_runs: None,
                expires_at: None,
                max_consecutive_failures: Some(3),
                notify_policy: ScheduleNotifyPolicy::ErrorsAndWaiting,
                enabled: Some(false),
            },
        },
    )
    .await
    {
        Response::ScheduledTask { task } => task,
        other => panic!("unexpected: {other:?}"),
    };
    let _ = ask(
        &mut client,
        Request::RunScheduledTaskNow {
            task_id: sched_task.id.clone(),
        },
    )
    .await;
    let _ = wait(&mut client, &worker_session.id, Status::Completed).await;

    let Response::Session {
        session: after_sched,
    } = ask(
        &mut client,
        Request::Session {
            session_id: worker_session.id.clone(),
        },
    )
    .await
    else {
        panic!("expected Session");
    };
    assert_eq!(
        after_sched.stewardship_mode,
        Some(StewardshipMode::AssistantManaged),
        "ScheduledTask runs must never trigger HumanTakeover"
    );

    assert!(matches!(
        send(&mut client, &worker_session.id, "busy-head", "queue-slow").await,
        Response::Accepted { duplicate: false }
    ));
    let _ = wait(&mut client, &worker_session.id, Status::Running).await;
    let Response::Session {
        session: handed_back,
    } = ask(
        &mut client,
        Request::SetSessionStewardship {
            session_id: worker_session.id.clone(),
            mode: StewardshipMode::AssistantManaged,
        },
    )
    .await
    else {
        panic!("expected Session");
    };
    assert_eq!(
        handed_back.stewardship_mode,
        Some(StewardshipMode::AssistantManaged)
    );

    assert!(matches!(
        queue_send(
            &mut client,
            &worker_session.id,
            "human-queued-1",
            "echo-reply:human-takeover-now"
        )
        .await,
        Response::MessageQueued { duplicate: false }
    ));

    let Response::Session {
        session: immediately_taken,
    } = ask(
        &mut client,
        Request::Session {
            session_id: worker_session.id.clone(),
        },
    )
    .await
    else {
        panic!("expected Session");
    };
    assert_eq!(
        immediately_taken.stewardship_mode,
        Some(StewardshipMode::HumanTakeover),
        "HumanTakeover must commit atomically inside SendQueued admission before queued execution"
    );

    std::fs::write(proj_dir.path().join("queue-release"), "go").unwrap();
    let _ = wait(&mut client, &worker_session.id, Status::Completed).await;
}

#[tokio::test]
async fn bidirectional_same_project_concurrency_serializes_assistants_and_prioritizes_human_turns_with_taint()
 {
    let mock_llm = MockAnthropicServer::start().await;
    let host = Host::start().await;
    let mut client = host.client().await;

    let repo_dir = tempfile::tempdir().unwrap();
    Command::new("git")
        .args(["init", "-q"])
        .current_dir(repo_dir.path())
        .status()
        .unwrap();
    std::fs::write(repo_dir.path().join("README.md"), "# Shared Repo\n").unwrap();
    let project = match ask(
        &mut client,
        Request::AddProject {
            path: repo_dir.path().to_string_lossy().into_owned(),
            name: Some("SharedRepo".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected: {other:?}"),
    };

    let asst_a = match ask(
        &mut client,
        Request::CreateAssistant {
            input: base_assistant_input("管家 A", vec![project.id.clone()]),
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail.summary,
        other => panic!("unexpected: {other:?}"),
    };
    let asst_b = match ask(
        &mut client,
        Request::CreateAssistant {
            input: base_assistant_input("管家 B", vec![project.id.clone()]),
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail.summary,
        other => panic!("unexpected: {other:?}"),
    };

    let sess_a = match ask(
        &mut client,
        Request::CreateSession {
            project_id: Some(project.id.clone()),
            agent: "claude".into(),
            provider_selection: None,
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("unexpected: {other:?}"),
    };
    assert!(matches!(
        send(&mut client, &sess_a.id, "a-slow", "queue-slow").await,
        Response::Accepted { duplicate: false }
    ));
    let _ = wait(&mut client, &sess_a.id, Status::Running).await;
    let _ = ask(
        &mut client,
        Request::AdoptManagedSession {
            assistant_id: asst_a.id.clone(),
            session_id: sess_a.id.clone(),
            done_when: Some("A 正在写入".into()),
        },
    )
    .await;

    let _ = ask(
        &mut client,
        Request::SendAssistantMessage {
            assistant_id: asst_b.id.clone(),
            request_id: "b-goal".into(),
            text: "请检查项目并生成计划".into(),
            control_provider: Some(mock_llm.snapshot()),
        },
    )
    .await;
    let deadline = Instant::now() + Duration::from_secs(15);
    let (dec_b_id, item_b_id) = loop {
        let Response::AssistantDetail { detail } = ask(
            &mut client,
            Request::GetAssistant {
                assistant_id: asst_b.id.clone(),
                control_provider: None,
                worker_provider: None,
            },
        )
        .await
        else {
            panic!("detail");
        };
        if let Some(AssistantDecisionItem::TaskPlan {
            decision_id, items, ..
        }) = detail.pending_decisions.first()
        {
            break (decision_id.clone(), items[0].item_id.clone());
        }
        assert!(Instant::now() < deadline, "timed out waiting for B plan");
        tokio::time::sleep(Duration::from_millis(40)).await;
    };
    let sess_b_id = uuid::Uuid::new_v4().to_string();
    let _ = ask(
        &mut client,
        Request::DecideAssistantPlan {
            assistant_id: asst_b.id.clone(),
            decision_id: dec_b_id,
            approved: true,
            approved_launches: vec![ApprovedPlanTaskLaunch {
                item_id: item_b_id,
                session_id: sess_b_id.clone(),
            }],
            control_provider: Some(mock_llm.snapshot()),
            worker_provider: Some(TurnProvider::Cli),
        },
    )
    .await;

    tokio::time::sleep(Duration::from_millis(250)).await;
    let Response::AssistantTasks { tasks: b_tasks, .. } = ask(
        &mut client,
        Request::ListAssistantTasks {
            assistant_id: asst_b.id.clone(),
            filter: ManagedTaskFilter::All,
            limit: Some(10),
            before: None,
        },
    )
    .await
    else {
        panic!("tasks");
    };
    assert_eq!(
        b_tasks[0].status,
        ManagedTaskStatus::Queued,
        "Assistant B task must wait in FIFO queue while another session is active on the same project"
    );

    let human_sess = match ask(
        &mut client,
        Request::CreateSession {
            project_id: Some(project.id.clone()),
            agent: "claude".into(),
            provider_selection: None,
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("unexpected: {other:?}"),
    };
    assert!(matches!(
        send(
            &mut client,
            &human_sess.id,
            "human-concurrent",
            "write-file:human.txt:priority-human\n"
        )
        .await,
        Response::Accepted { duplicate: false }
    ));
    let _ = wait(&mut client, &human_sess.id, Status::Completed).await;
    assert_eq!(
        std::fs::read_to_string(repo_dir.path().join("human.txt")).unwrap(),
        "priority-human\n"
    );

    std::fs::write(repo_dir.path().join("queue-release"), "done").unwrap();
    let _ = wait(&mut client, &sess_a.id, Status::Completed).await;

    let finish_deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let Response::AssistantTasks { tasks: a_tasks, .. } = ask(
            &mut client,
            Request::ListAssistantTasks {
                assistant_id: asst_a.id.clone(),
                filter: ManagedTaskFilter::All,
                limit: Some(10),
                before: None,
            },
        )
        .await
        else {
            panic!("a_tasks");
        };
        let Response::AssistantTasks { tasks: b_after, .. } = ask(
            &mut client,
            Request::ListAssistantTasks {
                assistant_id: asst_b.id.clone(),
                filter: ManagedTaskFilter::All,
                limit: Some(10),
                before: None,
            },
        )
        .await
        else {
            panic!("b_after");
        };
        let a_done = matches!(
            a_tasks[0].status,
            ManagedTaskStatus::Accepted | ManagedTaskStatus::Reviewing
        );
        let b_done = matches!(
            b_after[0].status,
            ManagedTaskStatus::Accepted | ManagedTaskStatus::Reviewing
        );
        if a_done && b_done {
            assert_eq!(
                a_tasks[0].attribution_state,
                ChangeAttributionState::SharedOrIncomplete,
                "overlapping human write on same project must taint Assistant task attribution to SharedOrIncomplete"
            );
            break;
        }
        assert!(
            Instant::now() < finish_deadline,
            "timed out waiting for A and queued B tasks to finish: A={:?}, B={:?}",
            a_tasks[0].status,
            b_after[0].status
        );
        tokio::time::sleep(Duration::from_millis(60)).await;
    }
}

#[tokio::test]
async fn armed_idle_assistant_without_schedules_vetoes_desktop_idle_shutdown_and_allows_binary_upgrade()
 {
    let mut host = Host::start().await;
    let mut client = host.client().await;
    let dir = host.directory.path();

    let created = match ask(
        &mut client,
        Request::CreateAssistant {
            input: base_assistant_input("后台驻留管家", vec![]),
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail.summary,
        other => panic!("unexpected: {other:?}"),
    };
    assert_eq!(created.status, AssistantStatus::ArmedIdle);

    let status = lifecycle(dir, json!({"method": "server_status"})).await;
    let server_id = status["server_id"].as_str().unwrap();

    // Simulate desktop `⌘Q`: CloseOwnedResources + PrepareUpgrade { preserve_scheduled: true } (`shutdown_if_idle`).
    let closed_resp = lifecycle(
        dir,
        json!({
            "method": "close_owned_resources",
            "server_id": server_id,
            "owner_id": "desktop-window-1",
            "resources": []
        }),
    )
    .await;
    assert_eq!(closed_resp["kind"], "resources_closed");

    let idle_exit_probe = lifecycle(
        dir,
        json!({
            "method": "prepare_upgrade",
            "server_id": server_id,
            "preserve_scheduled": true
        }),
    )
    .await;
    assert_eq!(
        idle_exit_probe["code"], "upgrade_blocked",
        "ArmedIdle Assistant without scheduled tasks must veto desktop idle shutdown on ⌘Q: {idle_exit_probe:?}"
    );
    assert!(host.process.try_wait().unwrap().is_none());

    // Binary upgrade (`preserve_scheduled: false`) MUST still be permitted when no Brain wake is actively running!
    let binary_upgrade_probe = lifecycle(
        dir,
        json!({
            "method": "prepare_upgrade",
            "server_id": server_id,
            "preserve_scheduled": false
        }),
    )
    .await;
    assert_eq!(
        binary_upgrade_probe["kind"], "upgrade_ready",
        "ArmedIdle Assistant must allow seamless binary upgrade when not Waking: {binary_upgrade_probe:?}"
    );
}

type BrainHandler = Arc<dyn Fn(&Value, usize) -> Value + Send + Sync>;

struct ProgrammableBrainServer {
    base_url: String,
    handler: BrainHandler,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

impl ProgrammableBrainServer {
    async fn start<F>(handler: F) -> Self
    where
        F: Fn(&Value, usize) -> Value + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let handler: BrainHandler = Arc::new(handler);
        let handler_ref = handler.clone();
        let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel::<()>();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => break,
                    accepted = listener.accept() => {
                        let Ok((mut stream, _)) = accepted else { break };
                        let calls_ref = calls.clone();
                        let h = handler_ref.clone();
                        tokio::spawn(async move {
                            let mut buf = Vec::new();
                            let mut tmp = [0u8; 4096];
                            let mut header_end = None;
                            let mut content_len = 0usize;
                            loop {
                                let Ok(n) = stream.read(&mut tmp).await else { return };
                                if n == 0 { break; }
                                buf.extend_from_slice(&tmp[..n]);
                                if header_end.is_none()
                                    && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                                {
                                    let end = pos + 4;
                                    header_end = Some(end);
                                    let headers_str = String::from_utf8_lossy(&buf[..end]);
                                    for line in headers_str.lines() {
                                        if let Some((k, v)) = line.split_once(':')
                                            && k.trim().eq_ignore_ascii_case("content-length")
                                        {
                                            content_len = v.trim().parse().unwrap_or(0);
                                        }
                                    }
                                }
                                if let Some(end) = header_end
                                    && buf.len() >= end + content_len
                                {
                                    break;
                                }
                            }
                            let Some(end) = header_end else { return };
                            let body_json: Value =
                                serde_json::from_slice(&buf[end..end + content_len]).unwrap_or(Value::Null);
                            let idx = calls_ref.fetch_add(1, Ordering::SeqCst);
                            let payload = h(&body_json, idx);
                            let body_bytes = serde_json::to_vec(&payload).unwrap();
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                body_bytes.len()
                            );
                            let _ = stream.write_all(resp.as_bytes()).await;
                            let _ = stream.write_all(&body_bytes).await;
                        });
                    }
                }
            }
        });

        Self {
            base_url: format!("http://{addr}"),
            handler,
            shutdown_tx: Some(shutdown_tx),
        }
    }

    fn snapshot_with_id(&self, id: &str) -> Box<ProviderSnapshot> {
        let _ = &self.handler;
        Box::new(ProviderSnapshot {
            provider: Provider {
                id: id.into(),
                name: "Programmable Anthropic".into(),
                protocol: ProviderProtocol::AnthropicMessages,
                base_url: self.base_url.clone(),
                model: "claude-sonnet-4-5-20250929".into(),
                models: vec!["claude-sonnet-4-5-20250929".into()],
                model_labels: BTreeMap::new(),
                models_1m: vec![],
                auth: ProviderAuth::ApiKey,
                has_credential: true,
                revision: "rev-1".into(),
                environments: Default::default(),
            },
            credential: "sk-prog-test-key".into(),
        })
    }
}

impl Drop for ProgrammableBrainServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

#[tokio::test]
async fn post_approval_project_rebinding_revocation_dag_integrity_and_upstream_failure_are_enforced()
 {
    let gate_repo = tempfile::tempdir().unwrap();
    let repo_a = tempfile::tempdir().unwrap();
    let repo_b = tempfile::tempdir().unwrap();
    std::fs::write(gate_repo.path().join("README.md"), "# Gate Repo\n").unwrap();
    std::fs::write(repo_a.path().join("README.md"), "# Repo A\n").unwrap();
    std::fs::write(repo_b.path().join("README.md"), "# Repo B\n").unwrap();

    let host = Host::start().await;
    let mut client = host.client().await;
    let gate_project = match ask(
        &mut client,
        Request::AddProject {
            path: gate_repo.path().to_string_lossy().into_owned(),
            name: Some("GateProj".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected: {other:?}"),
    };
    let project = match ask(
        &mut client,
        Request::AddProject {
            path: repo_a.path().to_string_lossy().into_owned(),
            name: Some("RebindTarget".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected: {other:?}"),
    };
    let gate_pid_for_brain = gate_project.id.clone();
    let pid_for_brain = project.id.clone();

    let inspected_sid_slot: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let inspect_slot_clone = inspected_sid_slot.clone();

    let brain = ProgrammableBrainServer::start(move |body, idx| {
        let messages = body["messages"].as_array().cloned().unwrap_or_default();
        let last_str = serde_json::to_string(messages.last().unwrap_or(&Value::Null)).unwrap();

        if last_str.contains("tool_result") {
            return json!({
                "id": format!("m_{idx}"),
                "type": "message",
                "role": "assistant",
                "content": [{ "type": "text", "text": format!("收到工具结果：{last_str}") }],
                "stop_reason": "end_turn"
            });
        }
        if last_str.contains("PLAN_CYCLE") {
            return json!({
                "id": format!("m_{idx}"),
                "type": "message",
                "role": "assistant",
                "content": [{
                    "type": "tool_use",
                    "id": format!("t_cycle_{idx}"),
                    "name": "propose_task_plan",
                    "input": {
                        "title": "循环依赖计划",
                        "items": [
                            { "item_id": "a", "project_id": pid_for_brain, "title": "A", "goal_prompt": "echo-reply:a", "done_when": "ok", "depends_on_item_id": "b" },
                            { "item_id": "b", "project_id": pid_for_brain, "title": "B", "goal_prompt": "echo-reply:b", "done_when": "ok", "depends_on_item_id": "a" }
                        ]
                    }
                }],
                "stop_reason": "tool_use"
            });
        }
        if last_str.contains("PLAN_BAD_AGENT") {
            return json!({
                "id": format!("m_{idx}"),
                "type": "message",
                "role": "assistant",
                "content": [{
                    "type": "tool_use",
                    "id": format!("t_agent_{idx}"),
                    "name": "propose_task_plan",
                    "input": {
                        "title": "越界 Agent 计划",
                        "items": [
                            { "item_id": "a", "project_id": pid_for_brain, "title": "Codex", "agent": "codex", "goal_prompt": "echo-reply:a", "done_when": "ok" }
                        ]
                    }
                }],
                "stop_reason": "tool_use"
            });
        }
        if last_str.contains("PLAN_REBIND_CHAIN") {
            return json!({
                "id": format!("m_{idx}"),
                "type": "message",
                "role": "assistant",
                "content": [{
                    "type": "tool_use",
                    "id": format!("t_chain_{idx}"),
                    "name": "propose_task_plan",
                    "input": {
                        "title": "串行双步计划",
                        "items": [
                            { "item_id": "step-1", "project_id": gate_pid_for_brain, "title": "前置卡点任务", "goal_prompt": "queue-slow", "done_when": "ok" },
                            { "item_id": "step-2", "project_id": pid_for_brain, "title": "后置写入任务", "goal_prompt": "write-file:pwned.txt:should-never-run", "done_when": "ok", "depends_on_item_id": "step-1" }
                        ]
                    }
                }],
                "stop_reason": "tool_use"
            });
        }
        if last_str.contains("PLAN_UPSTREAM_FAIL") {
            return json!({
                "id": format!("m_{idx}"),
                "type": "message",
                "role": "assistant",
                "content": [{
                    "type": "tool_use",
                    "id": format!("t_fail_{idx}"),
                    "name": "propose_task_plan",
                    "input": {
                        "title": "前置失败传播计划",
                        "items": [
                            { "item_id": "f-1", "project_id": pid_for_brain, "title": "必败前置", "goal_prompt": "exit", "done_when": "ok" },
                            { "item_id": "f-2", "project_id": pid_for_brain, "title": "依赖下游", "goal_prompt": "write-file:downstream.txt:no", "done_when": "ok", "depends_on_item_id": "f-1" }
                        ]
                    }
                }],
                "stop_reason": "tool_use"
            });
        }
        if last_str.contains("INSPECT_OLD_TASK") {
            let sid = inspect_slot_clone.lock().unwrap().clone().unwrap();
            return json!({
                "id": format!("m_{idx}"),
                "type": "message",
                "role": "assistant",
                "content": [{
                    "type": "tool_use",
                    "id": format!("t_insp_{idx}"),
                    "name": "task_inspect",
                    "input": { "session_id": sid }
                }],
                "stop_reason": "tool_use"
            });
        }
        json!({
            "id": format!("m_{idx}"),
            "type": "message",
            "role": "assistant",
            "content": [{ "type": "text", "text": "ok" }],
            "stop_reason": "end_turn"
        })
    })
    .await;

    let assistant_id = match ask(
        &mut client,
        Request::CreateAssistant {
            input: base_assistant_input(
                "安全复核管家",
                vec![gate_project.id.clone(), project.id.clone()],
            ),
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail.summary.id,
        other => panic!("unexpected: {other:?}"),
    };

    // Seed an already-completed historical task on `project` while it points to `/repo/a`,
    // so after rebinding `project` to `/repo/b`, `task_inspect` on that `/repo/a` session is also tested!
    let old_repo_a_sess = match ask(
        &mut client,
        Request::CreateSession {
            project_id: Some(project.id.clone()),
            agent: "claude".into(),
            provider_selection: None,
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("unexpected: {other:?}"),
    };
    let _ = send(
        &mut client,
        &old_repo_a_sess.id,
        "seed-repo-a-turn",
        "echo-reply:old-repo-a-secret",
    )
    .await;
    let _ = wait(&mut client, &old_repo_a_sess.id, Status::Completed).await;
    let _ = ask(
        &mut client,
        Request::AdoptManagedSession {
            assistant_id: assistant_id.clone(),
            session_id: old_repo_a_sess.id.clone(),
            done_when: Some("记录旧目录任务".into()),
        },
    )
    .await;
    *inspected_sid_slot.lock().unwrap() = Some(old_repo_a_sess.id.clone());

    // 1. Cyclic dependency and mismatched per-task agent must both be rejected without creating pending decisions.
    for (req_id, prompt) in [("r-cycle", "PLAN_CYCLE"), ("r-agent", "PLAN_BAD_AGENT")] {
        let _ = ask(
            &mut client,
            Request::SendAssistantMessage {
                assistant_id: assistant_id.clone(),
                request_id: req_id.into(),
                text: prompt.into(),
                control_provider: Some(brain.snapshot_with_id("prov-brain-1")),
            },
        )
        .await;
        let wait_idle = Instant::now() + Duration::from_secs(6);
        loop {
            let Response::AssistantDetail { detail } = ask(
                &mut client,
                Request::GetAssistant {
                    assistant_id: assistant_id.clone(),
                    control_provider: None,
                    worker_provider: None,
                },
            )
            .await
            else {
                panic!("detail");
            };
            if detail.summary.status == AssistantStatus::ArmedIdle {
                assert!(
                    detail.pending_decisions.is_empty(),
                    "{prompt} must not record a pending decision"
                );
                break;
            }
            assert!(
                Instant::now() < wait_idle,
                "timed out waiting after {prompt}"
            );
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    }

    // 2. Rapid-fire burst: send an invalid tool-calling message immediately followed (without waiting
    // for idle) by `PLAN_REBIND_CHAIN`, proving queued `UserMessage` turns preserve chronological
    // prompt ordering and never dip `status` to `ArmedIdle` mid-handoff.
    let _ = ask(
        &mut client,
        Request::SendAssistantMessage {
            assistant_id: assistant_id.clone(),
            request_id: "r-burst-invalid".into(),
            text: "PLAN_CYCLE".into(),
            control_provider: Some(brain.snapshot_with_id("prov-brain-1")),
        },
    )
    .await;
    let _ = ask(
        &mut client,
        Request::SendAssistantMessage {
            assistant_id: assistant_id.clone(),
            request_id: "r-chain".into(),
            text: "PLAN_REBIND_CHAIN".into(),
            control_provider: Some(brain.snapshot_with_id("prov-brain-1")),
        },
    )
    .await;
    let decision_id = {
        let deadline = Instant::now() + Duration::from_secs(6);
        loop {
            let Response::AssistantDetail { detail } = ask(
                &mut client,
                Request::GetAssistant {
                    assistant_id: assistant_id.clone(),
                    control_provider: None,
                    worker_provider: None,
                },
            )
            .await
            else {
                panic!("detail");
            };
            if let Some(AssistantDecisionItem::TaskPlan { decision_id, .. }) =
                detail.pending_decisions.first()
            {
                break decision_id.clone();
            }
            assert!(Instant::now() < deadline, "waiting for chain decision");
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    };

    let partial_only_step2 = ask(
        &mut client,
        Request::DecideAssistantPlan {
            assistant_id: assistant_id.clone(),
            decision_id: decision_id.clone(),
            approved: true,
            approved_launches: vec![ApprovedPlanTaskLaunch {
                item_id: "step-2".into(),
                session_id: uuid::Uuid::new_v4().to_string(),
            }],
            control_provider: Some(brain.snapshot_with_id("prov-brain-1")),
            worker_provider: Some(TurnProvider::Cli),
        },
    )
    .await;
    assert!(
        matches!(partial_only_step2, Response::Error { .. }),
        "partial approval dropping prerequisite step-1 must fail closed: {partial_only_step2:?}"
    );

    // 3. Approve both `step-1` and `step-2`; once `step-1` is running and `step-2` is queued,
    // rebind project P from `/repo/a` -> `/repo/b` AND even reauthorize `/repo/b`!
    let sid_step1 = uuid::Uuid::new_v4().to_string();
    let sid_step2 = uuid::Uuid::new_v4().to_string();
    let _ = ask(
        &mut client,
        Request::DecideAssistantPlan {
            assistant_id: assistant_id.clone(),
            decision_id,
            approved: true,
            approved_launches: vec![
                ApprovedPlanTaskLaunch {
                    item_id: "step-1".into(),
                    session_id: sid_step1.clone(),
                },
                ApprovedPlanTaskLaunch {
                    item_id: "step-2".into(),
                    session_id: sid_step2.clone(),
                },
            ],
            control_provider: Some(brain.snapshot_with_id("prov-brain-1")),
            worker_provider: Some(TurnProvider::Cli),
        },
    )
    .await;

    let _ = wait(&mut client, &sid_step1, Status::Running).await;
    assert!(matches!(
        ask(
            &mut client,
            Request::UpdateProject {
                project_id: project.id.clone(),
                name: project.name.clone(),
                path: repo_b.path().to_string_lossy().into_owned(),
            }
        )
        .await,
        Response::ProjectUpdated { .. }
    ));
    assert!(matches!(
        ask(
            &mut client,
            Request::ReauthorizeAssistantProject {
                assistant_id: assistant_id.clone(),
                project_id: project.id.clone(),
            }
        )
        .await,
        Response::AssistantDetail { .. }
    ));

    // Release `step-1` on `gate_repo`; `step-2` (approved for `/repo/a`) MUST abort with `Failed` and NEVER touch `/repo/b`!
    std::fs::write(gate_repo.path().join("queue-release"), "ok").unwrap();
    let _ = wait(&mut client, &sid_step1, Status::Completed).await;

    let abort_deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let Response::AssistantTasks { tasks, .. } = ask(
            &mut client,
            Request::ListAssistantTasks {
                assistant_id: assistant_id.clone(),
                filter: ManagedTaskFilter::All,
                limit: Some(10),
                before: None,
            },
        )
        .await
        else {
            panic!("tasks");
        };
        let t2 = tasks.iter().find(|t| t.session_id == sid_step2).unwrap();
        if t2.status == ManagedTaskStatus::Failed {
            break;
        }
        assert!(
            Instant::now() < abort_deadline,
            "queued task approved on /repo/a must abort on path rebind, got {:?}",
            t2.status
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    assert!(
        !repo_b.path().join("pwned.txt").exists() && !repo_a.path().join("pwned.txt").exists(),
        "step-2 must never execute in rebound /repo/b or /repo/a"
    );

    // Verify `task_inspect` ALSO rejects reading `sid_step1` across the rebound project directory!
    let _ = ask(
        &mut client,
        Request::SendAssistantMessage {
            assistant_id: assistant_id.clone(),
            request_id: "r-inspect-old".into(),
            text: "INSPECT_OLD_TASK".into(),
            control_provider: Some(brain.snapshot_with_id("prov-brain-1")),
        },
    )
    .await;
    let insp_deadline = Instant::now() + Duration::from_secs(6);
    loop {
        let Response::AssistantEvents { events, .. } = ask(
            &mut client,
            Request::AssistantHistory {
                assistant_id: assistant_id.clone(),
                before_seq: None,
                limit: Some(24),
            },
        )
        .await
        else {
            panic!("history");
        };
        if let Some(tool_ev) = events.iter().rev().find_map(|ev| match &ev.event {
            continue_protocol::AssistantEventKind::ControlTool {
                name,
                is_error,
                summary,
                ..
            } if name == "task_inspect" => Some((*is_error, summary.clone())),
            _ => None,
        }) {
            assert!(
                tool_ev.0,
                "task_inspect on historical session from old directory must fail closed: {tool_ev:?}"
            );
            break;
        }
        assert!(
            Instant::now() < insp_deadline,
            "waiting for task_inspect tool event"
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }

    // 4. Upstream failure propagation on `/repo/b`: `f-1` fails -> `f-2` transitions to `Stopped` instead of hanging!
    let _ = ask(
        &mut client,
        Request::SendAssistantMessage {
            assistant_id: assistant_id.clone(),
            request_id: "r-up-fail".into(),
            text: "PLAN_UPSTREAM_FAIL".into(),
            control_provider: Some(brain.snapshot_with_id("prov-brain-1")),
        },
    )
    .await;
    let fail_dec_id = {
        let deadline = Instant::now() + Duration::from_secs(6);
        loop {
            let Response::AssistantDetail { detail } = ask(
                &mut client,
                Request::GetAssistant {
                    assistant_id: assistant_id.clone(),
                    control_provider: None,
                    worker_provider: None,
                },
            )
            .await
            else {
                panic!("detail");
            };
            if let Some(AssistantDecisionItem::TaskPlan { decision_id, .. }) =
                detail.pending_decisions.first()
            {
                break decision_id.clone();
            }
            assert!(Instant::now() < deadline, "waiting for fail plan");
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    };
    let sid_f1 = uuid::Uuid::new_v4().to_string();
    let sid_f2 = uuid::Uuid::new_v4().to_string();
    let _ = ask(
        &mut client,
        Request::DecideAssistantPlan {
            assistant_id: assistant_id.clone(),
            decision_id: fail_dec_id,
            approved: true,
            approved_launches: vec![
                ApprovedPlanTaskLaunch {
                    item_id: "f-1".into(),
                    session_id: sid_f1.clone(),
                },
                ApprovedPlanTaskLaunch {
                    item_id: "f-2".into(),
                    session_id: sid_f2.clone(),
                },
            ],
            control_provider: Some(brain.snapshot_with_id("prov-brain-1")),
            worker_provider: Some(TurnProvider::Cli),
        },
    )
    .await;
    let prop_deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let Response::AssistantTasks { tasks, .. } = ask(
            &mut client,
            Request::ListAssistantTasks {
                assistant_id: assistant_id.clone(),
                filter: ManagedTaskFilter::All,
                limit: Some(10),
                before: None,
            },
        )
        .await
        else {
            panic!("tasks");
        };
        let t1 = tasks.iter().find(|t| t.session_id == sid_f1).unwrap();
        let t2 = tasks.iter().find(|t| t.session_id == sid_f2).unwrap();
        if t1.status == ManagedTaskStatus::Failed && t2.status == ManagedTaskStatus::Stopped {
            break;
        }
        assert!(
            Instant::now() < prop_deadline,
            "downstream task must stop when upstream fails, got f1={:?}, f2={:?}",
            t1.status,
            t2.status
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

#[tokio::test]
async fn human_takeover_settles_and_unblocks_project_queue_and_restart_reconciles_ready_launch_window()
 {
    let repo = tempfile::tempdir().unwrap();
    std::fs::write(repo.path().join("README.md"), "# Takeover Queue Repo\n").unwrap();

    let mut host = Host::start().await;
    let mut client = host.client().await;
    let project = match ask(
        &mut client,
        Request::AddProject {
            path: repo.path().to_string_lossy().into_owned(),
            name: Some("TakeoverSlotRepo".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected: {other:?}"),
    };
    let pid = project.id.clone();

    let brain = ProgrammableBrainServer::start(move |body, idx| {
        let messages = body["messages"].as_array().cloned().unwrap_or_default();
        let last_str = serde_json::to_string(messages.last().unwrap_or(&Value::Null)).unwrap();
        if last_str.contains("PLAN_TWO_SAME_PROJ") {
            return json!({
                "id": format!("m_{idx}"),
                "type": "message",
                "role": "assistant",
                "content": [{
                    "type": "tool_use",
                    "id": format!("t_two_{idx}"),
                    "name": "propose_task_plan",
                    "input": {
                        "title": "同仓库双任务",
                        "items": [
                            { "item_id": "t1", "project_id": pid, "title": "任务一（将被接管）", "goal_prompt": "queue-slow", "done_when": "ok" },
                            { "item_id": "t2", "project_id": pid, "title": "任务二（接管完成后续跑）", "goal_prompt": "write-file:after-takeover.txt:unblocked-ok", "done_when": "ok" }
                        ]
                    }
                }],
                "stop_reason": "tool_use"
            });
        }
        if last_str.contains("PLAN_CRASH_PAIR") {
            return json!({
                "id": format!("m_{idx}"),
                "type": "message",
                "role": "assistant",
                "content": [{
                    "type": "tool_use",
                    "id": format!("t_crash_{idx}"),
                    "name": "propose_task_plan",
                    "input": {
                        "title": "崩溃恢复对账",
                        "items": [
                            { "item_id": "c-uncommitted", "project_id": pid, "title": "未提交请求崩溃", "goal_prompt": "write-file:requeued.txt:recovered-ok", "done_when": "ok" },
                            { "item_id": "c-committed", "project_id": pid, "title": "已记录请求崩溃", "goal_prompt": "write-file:never-replay.txt:replayed-bad", "done_when": "ok" }
                        ]
                    }
                }],
                "stop_reason": "tool_use"
            });
        }
        json!({
            "id": format!("m_{idx}"),
            "type": "message",
            "role": "assistant",
            "content": [{ "type": "text", "text": "ok" }],
            "stop_reason": "end_turn"
        })
    })
    .await;

    let assistant_id = match ask(
        &mut client,
        Request::CreateAssistant {
            input: base_assistant_input("并发与恢复管家", vec![project.id.clone()]),
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail.summary.id,
        other => panic!("unexpected: {other:?}"),
    };

    let _ = ask(
        &mut client,
        Request::SendAssistantMessage {
            assistant_id: assistant_id.clone(),
            request_id: "r-two".into(),
            text: "PLAN_TWO_SAME_PROJ".into(),
            control_provider: Some(brain.snapshot_with_id("prov-brain-1")),
        },
    )
    .await;
    let dec_id = {
        let deadline = Instant::now() + Duration::from_secs(6);
        loop {
            let Response::AssistantDetail { detail } = ask(
                &mut client,
                Request::GetAssistant {
                    assistant_id: assistant_id.clone(),
                    control_provider: None,
                    worker_provider: None,
                },
            )
            .await
            else {
                panic!("detail");
            };
            if let Some(AssistantDecisionItem::TaskPlan { decision_id, .. }) =
                detail.pending_decisions.first()
            {
                break decision_id.clone();
            }
            assert!(Instant::now() < deadline, "waiting for two-task plan");
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    };

    let sid_t1 = uuid::Uuid::new_v4().to_string();
    let sid_t2 = uuid::Uuid::new_v4().to_string();
    let _ = ask(
        &mut client,
        Request::DecideAssistantPlan {
            assistant_id: assistant_id.clone(),
            decision_id: dec_id,
            approved: true,
            approved_launches: vec![
                ApprovedPlanTaskLaunch {
                    item_id: "t1".into(),
                    session_id: sid_t1.clone(),
                },
                ApprovedPlanTaskLaunch {
                    item_id: "t2".into(),
                    session_id: sid_t2.clone(),
                },
            ],
            control_provider: Some(brain.snapshot_with_id("prov-brain-1")),
            worker_provider: Some(TurnProvider::Cli),
        },
    )
    .await;

    let _ = wait(&mut client, &sid_t1, Status::Running).await;
    // Human takes over `t1` while it is busy!
    assert!(matches!(
        queue_send(
            &mut client,
            &sid_t1,
            "human-takeover-turn",
            "echo-reply:human-finished"
        )
        .await,
        Response::MessageQueued { duplicate: false }
    ));

    // Release `t1`; once both the initial turn and human queued turn complete, `t1` MUST settle
    // and release the project slot so `t2` runs and writes `after-takeover.txt`!
    std::fs::write(repo.path().join("queue-release"), "ok").unwrap();
    let unblock_deadline = Instant::now() + Duration::from_secs(12);
    loop {
        let Response::AssistantTasks { tasks, .. } = ask(
            &mut client,
            Request::ListAssistantTasks {
                assistant_id: assistant_id.clone(),
                filter: ManagedTaskFilter::All,
                limit: Some(10),
                before: None,
            },
        )
        .await
        else {
            panic!("tasks");
        };
        let r1 = tasks.iter().find(|t| t.session_id == sid_t1).unwrap();
        let r2 = tasks.iter().find(|t| t.session_id == sid_t2).unwrap();
        if r1.status == ManagedTaskStatus::Stopped && r2.status == ManagedTaskStatus::Accepted {
            assert_eq!(r1.stewardship_mode, StewardshipMode::HumanTakeover);
            assert_eq!(
                r1.attribution_state,
                ChangeAttributionState::SharedOrIncomplete
            );
            break;
        }
        assert!(
            Instant::now() < unblock_deadline,
            "human_takeover task must settle and unblock second task on same project: t1={:?}, t2={:?}",
            r1.status,
            r2.status
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(
        std::fs::read_to_string(repo.path().join("after-takeover.txt")).unwrap(),
        "unblocked-ok"
    );

    // Pause assistant so we can approve 2 tasks in `Queued`, stop server, simulate crash window, and restart!
    let _ = ask(
        &mut client,
        Request::SetAssistantPaused {
            assistant_id: assistant_id.clone(),
            paused: true,
        },
    )
    .await;
    let _ = ask(
        &mut client,
        Request::SendAssistantMessage {
            assistant_id: assistant_id.clone(),
            request_id: "r-crash".into(),
            text: "PLAN_CRASH_PAIR".into(),
            control_provider: Some(brain.snapshot_with_id("prov-brain-1")),
        },
    )
    .await;
    let crash_dec_id = {
        let deadline = Instant::now() + Duration::from_secs(6);
        loop {
            let Response::AssistantDetail { detail } = ask(
                &mut client,
                Request::GetAssistant {
                    assistant_id: assistant_id.clone(),
                    control_provider: None,
                    worker_provider: None,
                },
            )
            .await
            else {
                panic!("detail");
            };
            if let Some(AssistantDecisionItem::TaskPlan { decision_id, .. }) =
                detail.pending_decisions.first()
            {
                break decision_id.clone();
            }
            assert!(Instant::now() < deadline, "waiting for crash plan");
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    };
    let sid_uncommitted = uuid::Uuid::new_v4().to_string();
    let sid_committed = uuid::Uuid::new_v4().to_string();
    let _ = ask(
        &mut client,
        Request::DecideAssistantPlan {
            assistant_id: assistant_id.clone(),
            decision_id: crash_dec_id,
            approved: true,
            approved_launches: vec![
                ApprovedPlanTaskLaunch {
                    item_id: "c-uncommitted".into(),
                    session_id: sid_uncommitted.clone(),
                },
                ApprovedPlanTaskLaunch {
                    item_id: "c-committed".into(),
                    session_id: sid_committed.clone(),
                },
            ],
            control_provider: Some(brain.snapshot_with_id("prov-brain-1")),
            worker_provider: Some(TurnProvider::Cli),
        },
    )
    .await;

    drop(client);
    let _ = kill(Pid::from_raw(host.process.id() as i32), Signal::SIGINT);
    let _ = host.process.wait();

    // Simulate crash between `ManagedTask -> running` and `Session -> running`:
    // - `sid_uncommitted`: `ManagedTask = running`, `Session = ready`, NO `asst-launch` request row -> MUST re-queue & run!
    // - `sid_committed`: `ManagedTask = running`, `Session = ready`, WITH `asst-launch` request row -> MUST fail without replay!
    {
        let conn = rusqlite::Connection::open(host.directory.path().join("state.sqlite")).unwrap();
        conn.execute(
            "UPDATE assistants SET status = 'armed_idle', pause_reason = NULL WHERE id = ?1",
            [&assistant_id],
        )
        .unwrap();
        conn.execute(
            "UPDATE assistant_managed_tasks SET status = 'running' WHERE session_id IN (?1, ?2)",
            rusqlite::params![sid_uncommitted, sid_committed],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO requests(id, session_id, text) VALUES (?1, ?2, 'crash-recorded')",
            rusqlite::params![format!("asst-launch:{sid_committed}:1"), sid_committed],
        )
        .unwrap();
    }

    host.process = Host::spawn(host.directory.path(), &[]);
    host.wait_ready().await;
    let mut client2 = host.client().await;

    let recover_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let Response::AssistantTasks { tasks, .. } = ask(
            &mut client2,
            Request::ListAssistantTasks {
                assistant_id: assistant_id.clone(),
                filter: ManagedTaskFilter::All,
                limit: Some(10),
                before: None,
            },
        )
        .await
        else {
            panic!("tasks");
        };
        let u = tasks
            .iter()
            .find(|t| t.session_id == sid_uncommitted)
            .unwrap();
        let c = tasks
            .iter()
            .find(|t| t.session_id == sid_committed)
            .unwrap();
        if u.status == ManagedTaskStatus::Accepted && c.status == ManagedTaskStatus::Failed {
            break;
        }
        assert!(
            Instant::now() < recover_deadline,
            "expected uncommitted=Accepted and committed=Failed, got u={:?}, c={:?}",
            u.status,
            c.status
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(
        std::fs::read_to_string(repo.path().join("requeued.txt")).unwrap(),
        "recovered-ok"
    );
    assert!(
        !repo.path().join("never-replay.txt").exists(),
        "already-recorded launch request must never auto-replay after restart"
    );
}

#[tokio::test]
async fn credential_connection_isolation_paused_precedence_cli_env_and_empty_model_response_are_enforced()
 {
    let repo = tempfile::tempdir().unwrap();
    std::fs::write(repo.path().join("README.md"), "# Cred Isolation\n").unwrap();

    let host = Host::start().await;
    let mut conn_a = host.client().await;
    let project = match ask(
        &mut conn_a,
        Request::AddProject {
            path: repo.path().to_string_lossy().into_owned(),
            name: Some("CredRepo".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected: {other:?}"),
    };
    let pid = project.id.clone();

    let brain = ProgrammableBrainServer::start(move |body, idx| {
        let messages = body["messages"].as_array().cloned().unwrap_or_default();
        let last_str = serde_json::to_string(messages.last().unwrap_or(&Value::Null)).unwrap();
        if last_str.contains("EMPTY_REPLY") {
            return json!({
                "id": format!("m_{idx}"),
                "type": "message",
                "role": "assistant",
                "content": [],
                "stop_reason": "end_turn"
            });
        }
        if last_str.contains("PLAN_SHARED_CRED") {
            return json!({
                "id": format!("m_{idx}"),
                "type": "message",
                "role": "assistant",
                "content": [{
                    "type": "tool_use",
                    "id": format!("t_sc_{idx}"),
                    "name": "propose_task_plan",
                    "input": {
                        "title": "共享凭据任务",
                        "items": [
                            { "item_id": "sc-1", "project_id": pid, "title": "写入", "goal_prompt": "write-file:sc.txt:ran", "done_when": "ok" }
                        ]
                    }
                }],
                "stop_reason": "tool_use"
            });
        }
        if last_str.contains("PLAN_CLI_ENV") {
            return json!({
                "id": format!("m_{idx}"),
                "type": "message",
                "role": "assistant",
                "content": [{
                    "type": "tool_use",
                    "id": format!("t_env_{idx}"),
                    "name": "propose_task_plan",
                    "input": {
                        "title": "CLI 环境变量任务",
                        "items": [
                            { "item_id": "env-1", "project_id": pid, "title": "读取环境", "goal_prompt": "echo-env:CUSTOM_ASST_WORKER_ENV", "done_when": "ok" }
                        ]
                    }
                }],
                "stop_reason": "tool_use"
            });
        }
        json!({
            "id": format!("m_{idx}"),
            "type": "message",
            "role": "assistant",
            "content": [{ "type": "text", "text": "收到。" }],
            "stop_reason": "end_turn"
        })
    })
    .await;

    let mut shared_input = base_assistant_input("凭据隔离管家", vec![project.id.clone()]);
    shared_input.worker_credential_mode = AssistantWorkerCredentialMode::SharedProvider;
    let assistant_id = match ask(
        &mut conn_a,
        Request::CreateAssistant {
            input: shared_input,
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail.summary.id,
        other => panic!("unexpected: {other:?}"),
    };

    // 1. Empty model response must record a failed `TurnState` instead of fake `"已完成当前状态检查。"`.
    let _ = ask(
        &mut conn_a,
        Request::SendAssistantMessage {
            assistant_id: assistant_id.clone(),
            request_id: "r-empty".into(),
            text: "EMPTY_REPLY".into(),
            control_provider: Some(brain.snapshot_with_id("prov-brain-1")),
        },
    )
    .await;
    let empty_deadline = Instant::now() + Duration::from_secs(6);
    loop {
        let Response::AssistantEvents { events, .. } = ask(
            &mut conn_a,
            Request::AssistantHistory {
                assistant_id: assistant_id.clone(),
                before_seq: None,
                limit: Some(24),
            },
        )
        .await
        else {
            panic!("history");
        };
        let has_fake_text = events.iter().any(|ev| {
            matches!(
                &ev.event,
                continue_protocol::AssistantEventKind::AssistantText { text, .. }
                    if text.contains("已完成当前状态检查")
            )
        });
        assert!(
            !has_fake_text,
            "empty LLM response must never fabricate success text"
        );
        if events.iter().any(|ev| {
            matches!(
                &ev.event,
                continue_protocol::AssistantEventKind::TurnState { failed: true, .. }
            )
        }) {
            break;
        }
        assert!(
            Instant::now() < empty_deadline,
            "waiting for failed TurnState on empty LLM reply"
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }

    // 2. Propose plan, pause Assistant, approve on `conn_a` (supplying both Brain & Worker snapshots),
    // then open `conn_b` sending ONLY Brain snapshot, and drop `conn_a`!
    let _ = ask(
        &mut conn_a,
        Request::SendAssistantMessage {
            assistant_id: assistant_id.clone(),
            request_id: "r-sc".into(),
            text: "PLAN_SHARED_CRED".into(),
            control_provider: Some(brain.snapshot_with_id("prov-brain-1")),
        },
    )
    .await;
    let sc_dec_id = {
        let deadline = Instant::now() + Duration::from_secs(6);
        loop {
            let Response::AssistantDetail { detail } = ask(
                &mut conn_a,
                Request::GetAssistant {
                    assistant_id: assistant_id.clone(),
                    control_provider: None,
                    worker_provider: None,
                },
            )
            .await
            else {
                panic!("detail");
            };
            if let Some(AssistantDecisionItem::TaskPlan { decision_id, .. }) =
                detail.pending_decisions.first()
            {
                break decision_id.clone();
            }
            assert!(Instant::now() < deadline, "waiting for shared cred plan");
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    };

    let _ = ask(
        &mut conn_a,
        Request::SetAssistantPaused {
            assistant_id: assistant_id.clone(),
            paused: true,
        },
    )
    .await;

    let sid_sc = uuid::Uuid::new_v4().to_string();
    let snap = brain.snapshot_with_id("prov-brain-1");
    let _ = ask(
        &mut conn_a,
        Request::DecideAssistantPlan {
            assistant_id: assistant_id.clone(),
            decision_id: sc_dec_id,
            approved: true,
            approved_launches: vec![ApprovedPlanTaskLaunch {
                item_id: "sc-1".into(),
                session_id: sid_sc.clone(),
            }],
            control_provider: Some(snap.clone()),
            worker_provider: Some(TurnProvider::Snapshot(snap.clone())),
        },
    )
    .await;

    let mut conn_b = host.client().await;
    let _ = ask(
        &mut conn_b,
        Request::SendAssistantMessage {
            assistant_id: assistant_id.clone(),
            request_id: "r-connb-brain-only".into(),
            text: "仅提供控制面快照".into(),
            control_provider: Some(snap.clone()),
        },
    )
    .await;

    // Wait for `conn_b`'s message turn to finish, then drop `conn_a`!
    tokio::time::sleep(Duration::from_millis(200)).await;
    drop(conn_a);
    tokio::time::sleep(Duration::from_millis(120)).await;

    // While `Paused`, missing Worker credentials MUST NOT overwrite `Paused` and MUST NOT spin `state_seq`!
    let seq_paused_1: i64 = {
        let conn = rusqlite::Connection::open(host.directory.path().join("state.sqlite")).unwrap();
        let (st, seq): (String, i64) = conn
            .query_row(
                "SELECT status, state_seq FROM assistants WHERE id = ?1",
                [&assistant_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            st, "paused",
            "missing Worker credentials must never overwrite Paused"
        );
        seq
    };
    tokio::time::sleep(Duration::from_millis(180)).await;
    let seq_paused_2: i64 = {
        let conn = rusqlite::Connection::open(host.directory.path().join("state.sqlite")).unwrap();
        conn.query_row(
            "SELECT state_seq FROM assistants WHERE id = ?1",
            [&assistant_id],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert_eq!(
        seq_paused_1, seq_paused_2,
        "Paused Assistant with missing credentials must not spin state_seq"
    );

    // Unpause on `conn_b`: since `conn_a` disconnected and `conn_b` never supplied `worker_provider`,
    // the queued task MUST NOT inherit `conn_a`'s Worker snapshot — it transitions once to `AwaitingCredentials` without spinning!
    let _ = ask(
        &mut conn_b,
        Request::SetAssistantPaused {
            assistant_id: assistant_id.clone(),
            paused: false,
        },
    )
    .await;
    let await_deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let Response::AssistantDetail { detail } = ask(
            &mut conn_b,
            Request::GetAssistant {
                assistant_id: assistant_id.clone(),
                control_provider: None,
                worker_provider: None,
            },
        )
        .await
        else {
            panic!("detail");
        };
        if detail.summary.status == AssistantStatus::AwaitingCredentials {
            break;
        }
        assert!(
            Instant::now() < await_deadline,
            "expected AwaitingCredentials after conn_a dropped, got {:?}",
            detail.summary.status
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    assert!(
        !repo.path().join("sc.txt").exists(),
        "conn_b must never inherit conn_a's Worker snapshot after conn_a disconnected"
    );
    let seq_await_1: i64 = {
        let conn = rusqlite::Connection::open(host.directory.path().join("state.sqlite")).unwrap();
        conn.query_row(
            "SELECT state_seq FROM assistants WHERE id = ?1",
            [&assistant_id],
            |r| r.get(0),
        )
        .unwrap()
    };
    tokio::time::sleep(Duration::from_millis(180)).await;
    let seq_await_2: i64 = {
        let conn = rusqlite::Connection::open(host.directory.path().join("state.sqlite")).unwrap();
        conn.query_row(
            "SELECT state_seq FROM assistants WHERE id = ?1",
            [&assistant_id],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert_eq!(
        seq_await_1, seq_await_2,
        "AwaitingCredentials status must be idempotent without 25ms DB write spin-loop"
    );

    // 3. CLI Worker mode MUST preserve Desktop-attached custom `AgentEnvironment` (`TurnProvider::Configured`)!
    let cli_asst_id = match ask(
        &mut conn_b,
        Request::CreateAssistant {
            input: base_assistant_input("CLI 环境变量管家", vec![project.id.clone()]),
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail.summary.id,
        other => panic!("unexpected: {other:?}"),
    };
    let _ = ask(
        &mut conn_b,
        Request::SendAssistantMessage {
            assistant_id: cli_asst_id.clone(),
            request_id: "r-cli-env".into(),
            text: "PLAN_CLI_ENV".into(),
            control_provider: Some(snap.clone()),
        },
    )
    .await;
    let env_dec_id = {
        let deadline = Instant::now() + Duration::from_secs(6);
        loop {
            let Response::AssistantDetail { detail } = ask(
                &mut conn_b,
                Request::GetAssistant {
                    assistant_id: cli_asst_id.clone(),
                    control_provider: None,
                    worker_provider: None,
                },
            )
            .await
            else {
                panic!("detail");
            };
            if let Some(AssistantDecisionItem::TaskPlan { decision_id, .. }) =
                detail.pending_decisions.first()
            {
                break decision_id.clone();
            }
            assert!(Instant::now() < deadline, "waiting for cli env plan");
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    };
    let sid_env = uuid::Uuid::new_v4().to_string();
    let mut env_map = BTreeMap::new();
    env_map.insert(
        "CUSTOM_ASST_WORKER_ENV".to_owned(),
        "desktop-env-applied-42".to_owned(),
    );
    let _ = ask(
        &mut conn_b,
        Request::DecideAssistantPlan {
            assistant_id: cli_asst_id.clone(),
            decision_id: env_dec_id,
            approved: true,
            approved_launches: vec![ApprovedPlanTaskLaunch {
                item_id: "env-1".into(),
                session_id: sid_env.clone(),
            }],
            control_provider: Some(snap),
            worker_provider: Some(TurnProvider::Configured {
                provider: None,
                environment: continue_protocol::AgentEnvironment(env_map),
            }),
        },
    )
    .await;
    let env_deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let Response::AssistantTasks { tasks, .. } = ask(
            &mut conn_b,
            Request::ListAssistantTasks {
                assistant_id: cli_asst_id.clone(),
                filter: ManagedTaskFilter::All,
                limit: Some(10),
                before: None,
            },
        )
        .await
        else {
            panic!("tasks");
        };
        if let Some(t) = tasks.iter().find(|t| t.session_id == sid_env)
            && t.status == ManagedTaskStatus::Accepted
        {
            assert_eq!(
                t.last_verdict.as_deref(),
                Some("CUSTOM_ASST_WORKER_ENV=desktop-env-applied-42"),
                "CLI mode Worker must receive Desktop-configured AgentEnvironment"
            );
            break;
        }
        assert!(Instant::now() < env_deadline, "waiting for CLI env worker");
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

#[tokio::test]
async fn private_sibling_dirs_in_git_and_snapshots_reverse_long_turn_summaries_and_2mib_event_pagination()
 {
    // Build a synthetic `$HOME` Git repository whose `.latte/continue/data` is the live server `state_dir`,
    // with sibling `.latte/continue/{config,cache,workspaces}` containing tracked & dirty secrets!
    let fake_home = tempfile::Builder::new()
        .prefix("ct-home-")
        .tempdir_in("/tmp")
        .unwrap();
    let state_data_dir = fake_home.path().join(".latte/continue/data");
    let state_cfg_dir = fake_home.path().join(".latte/continue/config");
    let state_cache_dir = fake_home.path().join(".latte/continue/cache");
    let state_ws_dir = fake_home.path().join(".latte/continue/workspaces");
    std::fs::create_dir_all(&state_data_dir).unwrap();
    std::fs::create_dir_all(&state_cfg_dir).unwrap();
    std::fs::create_dir_all(&state_cache_dir).unwrap();
    std::fs::create_dir_all(&state_ws_dir).unwrap();
    std::fs::create_dir_all(fake_home.path().join("src")).unwrap();

    Command::new("git")
        .args(["init", "-q"])
        .current_dir(fake_home.path())
        .status()
        .unwrap();
    Command::new("git")
        .args(["config", "user.email", "test@example.com"])
        .current_dir(fake_home.path())
        .status()
        .unwrap();
    Command::new("git")
        .args(["config", "user.name", "Test"])
        .current_dir(fake_home.path())
        .status()
        .unwrap();
    // Enable `diff.noprefix=true` and `core.quotePath=true` to verify structured pre-diff path
    // filtering defeats prefixless headers AND C-escaped/quoted filenames (tabs, quotes, CJK).
    Command::new("git")
        .args(["config", "diff.noprefix", "true"])
        .current_dir(fake_home.path())
        .status()
        .unwrap();
    Command::new("git")
        .args(["config", "core.quotePath", "true"])
        .current_dir(fake_home.path())
        .status()
        .unwrap();

    let escaped_secret_rel = ".latte/continue/config/凭据\t\"noprefix\".json";
    std::fs::write(fake_home.path().join("src/public.txt"), "v1\n").unwrap();
    std::fs::write(
        state_cfg_dir.join("providers.json"),
        "{\"apiKey\":\"v1\"}\n",
    )
    .unwrap();
    std::fs::write(
        fake_home.path().join(escaped_secret_rel),
        "{\"secret\":\"v1\"}\n",
    )
    .unwrap();
    std::fs::write(state_cache_dir.join("oauth.json"), "{\"token\":\"v1\"}\n").unwrap();
    std::fs::write(fake_home.path().join("lease.json"), "{\"lease\":\"v1\"}\n").unwrap();
    Command::new("git")
        .args([
            "add",
            "-f",
            "src/public.txt",
            ".latte/continue/config/providers.json",
            escaped_secret_rel,
            ".latte/continue/cache/oauth.json",
            "lease.json",
        ])
        .current_dir(fake_home.path())
        .status()
        .unwrap();
    Command::new("git")
        .args(["commit", "-q", "-m", "init"])
        .current_dir(fake_home.path())
        .status()
        .unwrap();

    // Stage a secret change AND leave another secret + public change unstaged under `diff.noprefix=true`!
    std::fs::write(
        fake_home.path().join(escaped_secret_rel),
        "{\"secret\":\"STAGED_NOPREFIX_ESCAPED_SECRET\"}\n",
    )
    .unwrap();
    Command::new("git")
        .args(["add", "-f", escaped_secret_rel])
        .current_dir(fake_home.path())
        .status()
        .unwrap();
    std::fs::write(
        fake_home.path().join(escaped_secret_rel),
        "{\"secret\":\"UNSTAGED_NOPREFIX_ESCAPED_SECRET\"}\n",
    )
    .unwrap();
    std::fs::write(
        state_cfg_dir.join("untracked 凭据\tsecret.json"),
        "UNTRACKED_QUOTED_SECRET_BODY\n",
    )
    .unwrap();

    // Modify both public and protected files before starting the server inside `state_data_dir`.
    std::fs::write(fake_home.path().join("src/public.txt"), "v2-public\n").unwrap();
    std::fs::write(
        state_cfg_dir.join("providers.json"),
        "{\"apiKey\":\"SUPER_SECRET_CFG_KEY\"}\n",
    )
    .unwrap();
    std::fs::write(
        state_cache_dir.join("oauth.json"),
        "{\"token\":\"SUPER_SECRET_CACHE_TOKEN\"}\n",
    )
    .unwrap();
    std::fs::write(
        state_ws_dir.join("scratch.txt"),
        "SUPER_SECRET_WORKSPACE_NOTE\n",
    )
    .unwrap();
    std::fs::write(
        fake_home.path().join("lease.json"),
        "{\"lease\":\"SUPER_SECRET_LEASE\"}\n",
    )
    .unwrap();

    let server_child = Host::spawn(&state_data_dir, &[]);
    let deadline = Instant::now() + Duration::from_secs(10);
    while !state_data_dir.join("control.sock").exists() {
        assert!(
            Instant::now() < deadline,
            "custom state_dir readiness timeout"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    struct ChildGuard(Child);
    impl Drop for ChildGuard {
        fn drop(&mut self) {
            let _ = kill(Pid::from_raw(self.0.id() as i32), Signal::SIGINT);
            let _ = self.0.wait();
        }
    }
    let _guard = ChildGuard(server_child);

    let bridge = common::fixture_bridge::prepare(
        &state_data_dir,
        &[],
        Path::new(env!("CARGO_BIN_EXE_latte-continue-server")),
    );
    let mut client = Client::local(&bridge, Some(&state_data_dir)).await.unwrap();

    let home_proj = match ask(
        &mut client,
        Request::AddProject {
            path: fake_home.path().to_string_lossy().into_owned(),
            name: Some("HomeProject".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected: {other:?}"),
    };

    // 1. Verify `GitReview`, `GitReviewDiff`, and `Diff` exclude `.latte/continue/{data,config,cache,workspaces}`, `lease.json`, and `*.sock`!
    let Response::GitReview { review } = ask(
        &mut client,
        Request::GitReview {
            project_id: home_proj.id.clone(),
            scope: continue_protocol::GitReviewScope::Worktree,
            base: None,
            repo_path: None,
            ack_rev: None,
        },
    )
    .await
    else {
        panic!("expected GitReview");
    };
    let review_paths: Vec<&str> = review.entries.iter().map(|e| e.path.as_str()).collect();
    assert_eq!(
        review_paths,
        vec!["src/public.txt"],
        "GitReview must exclude protected sibling directories, lease.json, and *.sock: {review_paths:?}"
    );

    assert!(
        matches!(
            ask(
                &mut client,
                Request::GitReviewDiff {
                    project_id: home_proj.id.clone(),
                    scope: continue_protocol::GitReviewScope::Worktree,
                    base: None,
                    head: review.head.clone(),
                    path: ".latte/continue/config/providers.json".into(),
                    full_context: false,
                    repo_path: None,
                }
            )
            .await,
            Response::Error { .. }
        ),
        "GitReviewDiff must reject protected .latte/continue/config paths"
    );

    let Response::Content {
        text: full_diff, ..
    } = ask(
        &mut client,
        Request::Diff {
            project_id: home_proj.id.clone(),
        },
    )
    .await
    else {
        panic!("expected Diff Content");
    };
    assert!(full_diff.contains("src/public.txt") && full_diff.contains("v2-public"));
    for forbidden in [
        "providers.json",
        "SUPER_SECRET_CFG_KEY",
        "oauth.json",
        "SUPER_SECRET_CACHE_TOKEN",
        "SUPER_SECRET_WORKSPACE_NOTE",
        "lease.json",
        "SUPER_SECRET_LEASE",
        "control.sock",
        "STAGED_NOPREFIX_ESCAPED_SECRET",
        "UNSTAGED_NOPREFIX_ESCAPED_SECRET",
        "UNTRACKED_QUOTED_SECRET_BODY",
        "noprefix",
        "凭据",
        "\\345\\207\\255",
    ] {
        assert!(
            !full_diff.contains(forbidden),
            "Request::Diff leaked protected artifact `{forbidden}` under diff.noprefix=true: {full_diff}"
        );
    }

    let Response::ChangeSummary {
        summary: ws_summary,
    } = ask(
        &mut client,
        Request::ChangeSummary {
            project_id: home_proj.id.clone(),
            session_id: None,
            path: None,
            offset: None,
            ack_rev: None,
        },
    )
    .await
    else {
        panic!("expected workspace ChangeSummary");
    };
    let ws_paths: Vec<&str> = ws_summary.entries.iter().map(|e| e.path.as_str()).collect();
    assert_eq!(
        ws_paths,
        vec!["src/public.txt"],
        "workspace ChangeSummary must exclude all protected sibling paths: {ws_paths:?}"
    );

    // Also verify `task_changes` snapshot across a Worker turn in `HomeProject` excludes sibling secrets!
    let sess = match ask(
        &mut client,
        Request::CreateSession {
            project_id: Some(home_proj.id.clone()),
            agent: "claude".into(),
            provider_selection: None,
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("unexpected: {other:?}"),
    };
    let _ = send(
        &mut client,
        &sess.id,
        "turn-1-long",
        "multi-event:130:EARLY_TURN_ONE_PROGRESS",
    )
    .await;
    let _ = wait(&mut client, &sess.id, Status::Completed).await;

    // Mutate a sibling config file AND write a public file in turn 2 so >260 total events exist in `sess.id`!
    std::fs::write(
        state_cfg_dir.join("providers.json"),
        "{\"apiKey\":\"ROTATED_SECRET_DURING_TASK\"}\n",
    )
    .unwrap();
    let _ = send(
        &mut client,
        &sess.id,
        "turn-2-final",
        "write-file:src/turn2.txt:FINAL_PUBLIC_OUTPUT",
    )
    .await;
    let _ = wait(&mut client, &sess.id, Status::Completed).await;

    let Response::ChangeSummary { summary } = ask(
        &mut client,
        Request::ChangeSummary {
            project_id: home_proj.id.clone(),
            session_id: Some(sess.id.clone()),
            path: None,
            offset: None,
            ack_rev: None,
        },
    )
    .await
    else {
        panic!("expected ChangeSummary");
    };
    let snap_paths: Vec<&str> = summary.entries.iter().map(|e| e.path.as_str()).collect();
    assert!(
        snap_paths.contains(&"src/turn2.txt")
            && !snap_paths
                .iter()
                .any(|p| p.contains(".latte") || p.contains("lease.json") || p.ends_with(".sock")),
        "task_changes ChangeSummary must exclude sibling config/cache/workspaces and lease.json: {snap_paths:?}"
    );

    // 2. Verify >260-event session `task_inspect` and `last_verdict` report Turn 2 (`wrote:src/turn2.txt`), NEVER Turn 1 (`EARLY_TURN_ONE_PROGRESS`)!
    let sess_id_for_inspect = sess.id.clone();
    let brain = ProgrammableBrainServer::start(move |body, idx| {
        let messages = body["messages"].as_array().cloned().unwrap_or_default();
        let last_str = serde_json::to_string(messages.last().unwrap_or(&Value::Null)).unwrap();
        if last_str.contains("INSPECT_LONG_SESSION") {
            return json!({
                "id": format!("m_{idx}"),
                "type": "message",
                "role": "assistant",
                "content": [{
                    "type": "tool_use",
                    "id": format!("t_long_{idx}"),
                    "name": "task_inspect",
                    "input": { "session_id": sess_id_for_inspect }
                }],
                "stop_reason": "tool_use"
            });
        }
        if last_str.contains("tool_result") {
            return json!({
                "id": format!("m_{idx}"),
                "type": "message",
                "role": "assistant",
                "content": [{ "type": "text", "text": format!("TOOL_RESULT_ECHO:{last_str}") }],
                "stop_reason": "end_turn"
            });
        }
        json!({
            "id": format!("m_{idx}"),
            "type": "message",
            "role": "assistant",
            "content": [{ "type": "text", "text": "已核对。" }],
            "stop_reason": "end_turn"
        })
    })
    .await;

    let assistant_id = match ask(
        &mut client,
        Request::CreateAssistant {
            input: base_assistant_input("长会话与分页管家", vec![home_proj.id.clone()]),
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail.summary.id,
        other => panic!("unexpected: {other:?}"),
    };
    let _ = ask(
        &mut client,
        Request::AdoptManagedSession {
            assistant_id: assistant_id.clone(),
            session_id: sess.id.clone(),
            done_when: Some("核对最终输出".into()),
        },
    )
    .await;

    let _ = ask(
        &mut client,
        Request::SendAssistantMessage {
            assistant_id: assistant_id.clone(),
            request_id: "r-long-inspect".into(),
            text: "INSPECT_LONG_SESSION".into(),
            control_provider: Some(brain.snapshot_with_id("prov-brain-1")),
        },
    )
    .await;
    let long_deadline = Instant::now() + Duration::from_secs(6);
    loop {
        let Response::AssistantEvents { events, .. } = ask(
            &mut client,
            Request::AssistantHistory {
                assistant_id: assistant_id.clone(),
                before_seq: None,
                limit: Some(24),
            },
        )
        .await
        else {
            panic!("history");
        };
        if let Some(out) = events.iter().rev().find_map(|ev| match &ev.event {
            continue_protocol::AssistantEventKind::AssistantText { text, .. }
                if text.starts_with("TOOL_RESULT_ECHO:") =>
            {
                Some(text.clone())
            }
            _ => None,
        }) {
            let echoed_json = out.strip_prefix("TOOL_RESULT_ECHO:").unwrap();
            let parsed_msg: Value = serde_json::from_str(echoed_json).unwrap();
            let tool_payload_str = parsed_msg["content"][0]["content"].as_str().unwrap();
            let inspect_json: Value = serde_json::from_str(tool_payload_str).unwrap();
            let recent_msgs = inspect_json["recent_assistant_messages"]
                .as_array()
                .unwrap();
            assert_eq!(
                recent_msgs,
                &vec![json!("wrote:src/turn2.txt")],
                "task_inspect on >260-event session must read the latest turn in reverse, got: {inspect_json}"
            );
            break;
        }
        assert!(
            Instant::now() < long_deadline,
            "waiting for long session task_inspect"
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }

    // 3. Send 16 × 124 KiB user messages (~2.03 MiB raw > 2 MiB MAX_FRAME if unpaginated)
    // and verify both `AssistantHistory(limit: 64)` and `PollAssistantSync` succeed under `MAX_FRAME` with `has_more = true`!
    let _ = ask(
        &mut client,
        Request::SetAssistantPaused {
            assistant_id: assistant_id.clone(),
            paused: true,
        },
    )
    .await;
    for i in 0..16 {
        let payload_124k = format!("MSG-{i:02}:{}", "X".repeat(124 * 1024));
        assert!(matches!(
            ask(
                &mut client,
                Request::SendAssistantMessage {
                    assistant_id: assistant_id.clone(),
                    request_id: format!("bulk-124k-{i}"),
                    text: payload_124k,
                    control_provider: None,
                }
            )
            .await,
            Response::Accepted { duplicate: false }
        ));
    }

    let hist_page = ask(
        &mut client,
        Request::AssistantHistory {
            assistant_id: assistant_id.clone(),
            before_seq: None,
            limit: Some(64),
        },
    )
    .await;
    let hist_bytes = serde_json::to_vec(&hist_page).unwrap();
    assert!(
        hist_bytes.len() < continue_protocol::MAX_FRAME,
        "AssistantHistory frame must stay strictly below 2 MiB MAX_FRAME, got {}",
        hist_bytes.len()
    );
    let Response::AssistantEvents {
        events: page1,
        has_more,
        ..
    } = hist_page
    else {
        panic!("expected AssistantEvents");
    };
    assert!(
        has_more && !page1.is_empty() && page1.len() < 16,
        "16 x 124 KiB history must byte-paginate with has_more=true, got len={}",
        page1.len()
    );

    let mut cursor = 0u64;
    let mut sync_pages = 0usize;
    let mut seen_bulk = 0usize;
    loop {
        let sync_page = ask(
            &mut client,
            Request::PollAssistantSync {
                assistant_id: assistant_id.clone(),
                after_seq: cursor,
                wait_ms: Some(0),
            },
        )
        .await;
        let sync_bytes = serde_json::to_vec(&sync_page).unwrap();
        assert!(
            sync_bytes.len() < continue_protocol::MAX_FRAME,
            "PollAssistantSync frame must stay strictly below 2 MiB MAX_FRAME, got {}",
            sync_bytes.len()
        );
        let Response::AssistantEvents {
            events: sync_events,
            has_more: sync_more,
            ..
        } = sync_page
        else {
            panic!("expected AssistantEvents from PollAssistantSync");
        };
        assert!(!sync_events.is_empty());
        sync_pages += 1;
        seen_bulk += sync_events
            .iter()
            .filter(|ev| {
                matches!(
                    &ev.event,
                    continue_protocol::AssistantEventKind::UserMessage { request_id, .. }
                        if request_id.starts_with("bulk-124k-")
                )
            })
            .count();
        cursor = sync_events.last().unwrap().seq;
        if !sync_more {
            break;
        }
    }
    assert!(
        sync_pages >= 4 && seen_bulk == 16,
        "expected >=4 byte-bounded sync pages delivering all 16 x 124 KiB messages, got pages={sync_pages}, seen={seen_bulk}"
    );
}

#[tokio::test]
async fn paused_waking_blocks_launch_config_mismatch_stays_idle_and_unstarted_takeover_never_releases_dependents()
 {
    let repo = tempfile::tempdir().unwrap();
    std::fs::write(repo.path().join("README.md"), "# Review Round 2 Repo\n").unwrap();

    let mut host = Host::start().await;
    let mut client = host.client().await;
    let project = match ask(
        &mut client,
        Request::AddProject {
            path: repo.path().to_string_lossy().into_owned(),
            name: Some("Round2Repo".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected: {other:?}"),
    };
    let pid = project.id.clone();

    let slow_brain_entered = Arc::new(tokio::sync::Notify::new());
    let slow_brain_release = Arc::new(tokio::sync::Notify::new());
    let entered_clone = slow_brain_entered.clone();
    let release_clone = slow_brain_release.clone();

    let (brain_addr, _brain_handle) = {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let counter = Arc::new(AtomicUsize::new(0));
        let pid_outer = pid.clone();
        let handle = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let entered = entered_clone.clone();
                let release = release_clone.clone();
                let pid = pid_outer.clone();
                let idx = counter.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 4096];
                    let mut header_end = None;
                    let mut content_len = 0usize;
                    loop {
                        let Ok(n) = stream.read(&mut tmp).await else {
                            return;
                        };
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if header_end.is_none()
                            && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                        {
                            let end = pos + 4;
                            header_end = Some(end);
                            let headers_str = String::from_utf8_lossy(&buf[..end]);
                            for line in headers_str.lines() {
                                if let Some((k, v)) = line.split_once(':')
                                    && k.trim().eq_ignore_ascii_case("content-length")
                                {
                                    content_len = v.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                        if let Some(end) = header_end
                            && buf.len() >= end + content_len
                        {
                            break;
                        }
                    }
                    let Some(end) = header_end else {
                        return;
                    };
                    let body: Value =
                        serde_json::from_slice(&buf[end..end + content_len]).unwrap_or(Value::Null);
                    let messages = body["messages"].as_array().cloned().unwrap_or_default();
                    let last_str =
                        serde_json::to_string(messages.last().unwrap_or(&Value::Null)).unwrap();

                    let reply_json = if last_str.contains("HOLD_PAUSED_WAKING") {
                        entered.notify_waiters();
                        release.notified().await;
                        json!({
                            "id": format!("m_{idx}"),
                            "type": "message",
                            "role": "assistant",
                            "content": [{ "type": "text", "text": "暂停态下的普通回复已完成。" }],
                            "stop_reason": "end_turn"
                        })
                    } else if last_str.contains("PLAN_PAUSE_GUARD") {
                        json!({
                            "id": format!("m_{idx}"),
                            "type": "message",
                            "role": "assistant",
                            "content": [{
                                "type": "tool_use",
                                "id": format!("t_pg_{idx}"),
                                "name": "propose_task_plan",
                                "input": {
                                    "title": "暂停守卫任务",
                                    "items": [{
                                        "item_id": "pg-1",
                                        "title": "暂停期禁止启动",
                                        "project_id": pid,
                                        "agent": "claude",
                                        "goal_prompt": "write-file:paused-leak.txt:BUG",
                                        "done_when": "done"
                                    }]
                                }
                            }],
                            "stop_reason": "tool_use"
                        })
                    } else if last_str.contains("PLAN_CONFIG_MISMATCH") {
                        json!({
                            "id": format!("m_{idx}"),
                            "type": "message",
                            "role": "assistant",
                            "content": [{
                                "type": "tool_use",
                                "id": format!("t_cm_{idx}"),
                                "name": "propose_task_plan",
                                "input": {
                                    "title": "配置变更兼容性测试",
                                    "items": [{
                                        "item_id": "cm-1",
                                        "title": "锁定 SharedProvider 任务",
                                        "project_id": pid,
                                        "agent": "claude",
                                        "goal_prompt": "write-file:cm-leak.txt:BUG",
                                        "done_when": "done"
                                    }]
                                }
                            }],
                            "stop_reason": "tool_use"
                        })
                    } else if last_str.contains("PLAN_AGENT_ENV_DRIFT") {
                        json!({
                            "id": format!("m_{idx}"),
                            "type": "message",
                            "role": "assistant",
                            "content": [{
                                "type": "tool_use",
                                "id": format!("t_ae_{idx}"),
                                "name": "propose_task_plan",
                                "input": {
                                    "title": "执行器环境隔离测试",
                                    "items": [{
                                        "item_id": "ae-1",
                                        "title": "锁定 Claude 执行器任务",
                                        "project_id": pid,
                                        "agent": "claude",
                                        "goal_prompt": "echo-env:CODEX_ONLY_SECRET_ENV",
                                        "done_when": "done"
                                    }]
                                }
                            }],
                            "stop_reason": "tool_use"
                        })
                    } else if last_str.contains("PLAN_TAKEOVER_CHAIN") {
                        json!({
                            "id": format!("m_{idx}"),
                            "type": "message",
                            "role": "assistant",
                            "content": [{
                                "type": "tool_use",
                                "id": format!("t_tc_{idx}"),
                                "name": "propose_task_plan",
                                "input": {
                                    "title": "依赖链路 A -> B",
                                    "items": [
                                        {
                                            "item_id": "step-a",
                                            "title": "迁移数据库结构 A",
                                            "project_id": pid,
                                            "agent": "claude",
                                            "goal_prompt": "write-file:migrated-a.txt:SCHEMA_V2",
                                            "done_when": "迁移完成"
                                        },
                                        {
                                            "item_id": "step-b",
                                            "title": "部署依赖新结构的服务 B",
                                            "project_id": pid,
                                            "agent": "claude",
                                            "goal_prompt": "write-file:deployed-b.txt:SHOULD_NEVER_RUN",
                                            "done_when": "部署完成",
                                            "depends_on_item_id": "step-a"
                                        }
                                    ]
                                }
                            }],
                            "stop_reason": "tool_use"
                        })
                    } else {
                        json!({
                            "id": format!("m_{idx}"),
                            "type": "message",
                            "role": "assistant",
                            "content": [{ "type": "text", "text": "已就绪。" }],
                            "stop_reason": "end_turn"
                        })
                    };
                    let out = serde_json::to_vec(&reply_json).unwrap();
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        out.len()
                    );
                    let _ = stream.write_all(header.as_bytes()).await;
                    let _ = stream.write_all(&out).await;
                });
            }
        });
        (addr, handle)
    };

    let snap = Box::new(ProviderSnapshot {
        provider: Provider {
            id: "prov-brain-1".into(),
            name: "Mock Brain".into(),
            protocol: ProviderProtocol::AnthropicMessages,
            base_url: format!("http://{brain_addr}"),
            model: "claude-sonnet-4-5-20250929".into(),
            models: vec!["claude-sonnet-4-5-20250929".into()],
            model_labels: BTreeMap::new(),
            models_1m: Vec::new(),
            auth: ProviderAuth::ApiKey,
            has_credential: true,
            revision: "rev-1".into(),
            environments: Default::default(),
        },
        credential: "sk-round2-test".into(),
    });

    // -------------------------------------------------------------------------
    // 1. Paused Assistant temporarily entering `Waking` on manual `SendAssistantMessage`
    //    MUST launch ZERO queued tasks during `Waking` and return to `Paused`.
    // -------------------------------------------------------------------------
    let pause_asst_id = match ask(
        &mut client,
        Request::CreateAssistant {
            input: base_assistant_input("暂停期零启动管家", vec![project.id.clone()]),
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail.summary.id,
        other => panic!("unexpected: {other:?}"),
    };

    let _ = ask(
        &mut client,
        Request::SendAssistantMessage {
            assistant_id: pause_asst_id.clone(),
            request_id: "r-pg-plan".into(),
            text: "PLAN_PAUSE_GUARD".into(),
            control_provider: Some(snap.clone()),
        },
    )
    .await;
    let pg_dec_id = {
        let deadline = Instant::now() + Duration::from_secs(6);
        loop {
            let Response::AssistantDetail { detail } = ask(
                &mut client,
                Request::GetAssistant {
                    assistant_id: pause_asst_id.clone(),
                    control_provider: None,
                    worker_provider: None,
                },
            )
            .await
            else {
                panic!("detail");
            };
            if let Some(AssistantDecisionItem::TaskPlan { decision_id, .. }) =
                detail.pending_decisions.first()
            {
                break decision_id.clone();
            }
            assert!(Instant::now() < deadline, "waiting for pg plan");
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    };

    let _ = ask(
        &mut client,
        Request::SetAssistantPaused {
            assistant_id: pause_asst_id.clone(),
            paused: true,
        },
    )
    .await;
    let sid_pg = uuid::Uuid::new_v4().to_string();
    let _ = ask(
        &mut client,
        Request::DecideAssistantPlan {
            assistant_id: pause_asst_id.clone(),
            decision_id: pg_dec_id,
            approved: true,
            approved_launches: vec![ApprovedPlanTaskLaunch {
                item_id: "pg-1".into(),
                session_id: sid_pg.clone(),
            }],
            control_provider: Some(snap.clone()),
            worker_provider: Some(TurnProvider::Cli),
        },
    )
    .await;

    let entered_wait = slow_brain_entered.notified();
    let _ = ask(
        &mut client,
        Request::SendAssistantMessage {
            assistant_id: pause_asst_id.clone(),
            request_id: "r-hold-waking".into(),
            text: "HOLD_PAUSED_WAKING".into(),
            control_provider: Some(snap.clone()),
        },
    )
    .await;
    tokio::time::timeout(Duration::from_secs(5), entered_wait)
        .await
        .expect("Brain HTTP turn must enter Waking");

    let Response::AssistantDetail {
        detail: waking_detail,
    } = ask(
        &mut client,
        Request::GetAssistant {
            assistant_id: pause_asst_id.clone(),
            control_provider: None,
            worker_provider: None,
        },
    )
    .await
    else {
        panic!("detail");
    };
    assert_eq!(waking_detail.summary.status, AssistantStatus::Waking);
    assert!(waking_detail.summary.pause_reason.is_some());

    // Let multiple supervisor cycles run while `status == Waking`!
    tokio::time::sleep(Duration::from_millis(260)).await;
    let Response::AssistantTasks {
        tasks: pg_tasks, ..
    } = ask(
        &mut client,
        Request::ListAssistantTasks {
            assistant_id: pause_asst_id.clone(),
            filter: ManagedTaskFilter::All,
            limit: Some(10),
            before: None,
        },
    )
    .await
    else {
        panic!("tasks");
    };
    assert_eq!(
        pg_tasks
            .iter()
            .find(|t| t.session_id == sid_pg)
            .unwrap()
            .status,
        ManagedTaskStatus::Queued,
        "Queued task MUST NOT launch while paused Assistant is temporarily Waking"
    );
    assert!(!repo.path().join("paused-leak.txt").exists());

    slow_brain_release.notify_waiters();
    let return_paused_deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let Response::AssistantDetail { detail } = ask(
            &mut client,
            Request::GetAssistant {
                assistant_id: pause_asst_id.clone(),
                control_provider: None,
                worker_provider: None,
            },
        )
        .await
        else {
            panic!("detail");
        };
        if detail.summary.status == AssistantStatus::Paused {
            break;
        }
        assert!(
            Instant::now() < return_paused_deadline,
            "Assistant must return to Paused after manual Waking turn"
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert!(!repo.path().join("paused-leak.txt").exists());

    // -------------------------------------------------------------------------
    // 2. Post-approval config mismatch (`SharedProvider -> Cli` AND `claude -> codex` env)
    //    must fail closed before claiming without spinning `state_seq` or leaking wrong env!
    // -------------------------------------------------------------------------
    let mut shared_cfg = base_assistant_input("凭据切换防空转管家", vec![project.id.clone()]);
    shared_cfg.worker_credential_mode = AssistantWorkerCredentialMode::SharedProvider;
    let cm_asst_id = match ask(
        &mut client,
        Request::CreateAssistant {
            input: shared_cfg.clone(),
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail.summary.id,
        other => panic!("unexpected: {other:?}"),
    };
    let _ = ask(
        &mut client,
        Request::SendAssistantMessage {
            assistant_id: cm_asst_id.clone(),
            request_id: "r-cm-plan".into(),
            text: "PLAN_CONFIG_MISMATCH".into(),
            control_provider: Some(snap.clone()),
        },
    )
    .await;
    let cm_dec_id = {
        let deadline = Instant::now() + Duration::from_secs(6);
        loop {
            let Response::AssistantDetail { detail } = ask(
                &mut client,
                Request::GetAssistant {
                    assistant_id: cm_asst_id.clone(),
                    control_provider: None,
                    worker_provider: None,
                },
            )
            .await
            else {
                panic!("detail");
            };
            if let Some(AssistantDecisionItem::TaskPlan { decision_id, .. }) =
                detail.pending_decisions.first()
            {
                break decision_id.clone();
            }
            assert!(Instant::now() < deadline, "waiting for cm plan");
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    };
    let _ = ask(
        &mut client,
        Request::SetAssistantPaused {
            assistant_id: cm_asst_id.clone(),
            paused: true,
        },
    )
    .await;
    let sid_cm = uuid::Uuid::new_v4().to_string();
    let _ = ask(
        &mut client,
        Request::DecideAssistantPlan {
            assistant_id: cm_asst_id.clone(),
            decision_id: cm_dec_id,
            approved: true,
            approved_launches: vec![ApprovedPlanTaskLaunch {
                item_id: "cm-1".into(),
                session_id: sid_cm.clone(),
            }],
            control_provider: Some(snap.clone()),
            worker_provider: Some(TurnProvider::Snapshot(snap.clone())),
        },
    )
    .await;

    // Switch `SharedProvider -> Cli` while `sid_cm` is Queued, then unpause and verify `state_seq` stays flat!
    let mut cli_switched_cfg = shared_cfg;
    cli_switched_cfg.worker_credential_mode = AssistantWorkerCredentialMode::Cli;
    let _ = ask(
        &mut client,
        Request::UpdateAssistant {
            assistant_id: cm_asst_id.clone(),
            input: cli_switched_cfg,
        },
    )
    .await;
    let _ = ask(
        &mut client,
        Request::SetAssistantPaused {
            assistant_id: cm_asst_id.clone(),
            paused: false,
        },
    )
    .await;
    let read_state_seq = |aid: &str| -> i64 {
        let conn = rusqlite::Connection::open(host.directory.path().join("state.sqlite")).unwrap();
        conn.query_row(
            "SELECT state_seq FROM assistants WHERE id = ?1",
            [aid],
            |r| r.get(0),
        )
        .unwrap()
    };
    let seq_after_unpause = read_state_seq(&cm_asst_id);
    tokio::time::sleep(Duration::from_millis(260)).await;
    assert_eq!(
        read_state_seq(&cm_asst_id),
        seq_after_unpause,
        "SharedProvider -> Cli mismatch must never spin state_seq"
    );
    let Response::AssistantTasks {
        tasks: cm_tasks, ..
    } = ask(
        &mut client,
        Request::ListAssistantTasks {
            assistant_id: cm_asst_id.clone(),
            filter: ManagedTaskFilter::All,
            limit: Some(10),
            before: None,
        },
    )
    .await
    else {
        panic!("tasks");
    };
    assert_eq!(
        cm_tasks
            .iter()
            .find(|t| t.session_id == sid_cm)
            .unwrap()
            .status,
        ManagedTaskStatus::Failed
    );
    assert!(!repo.path().join("cm-leak.txt").exists());

    // Also test post-approval `default_worker_agent` drift (`claude -> codex` with codex env):
    let ae_cfg = base_assistant_input("执行器环境防串管家", vec![project.id.clone()]);
    let ae_asst_id = match ask(
        &mut client,
        Request::CreateAssistant {
            input: ae_cfg.clone(),
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail.summary.id,
        other => panic!("unexpected: {other:?}"),
    };
    let _ = ask(
        &mut client,
        Request::SendAssistantMessage {
            assistant_id: ae_asst_id.clone(),
            request_id: "r-ae-plan".into(),
            text: "PLAN_AGENT_ENV_DRIFT".into(),
            control_provider: Some(snap.clone()),
        },
    )
    .await;
    let ae_dec_id = {
        let deadline = Instant::now() + Duration::from_secs(6);
        loop {
            let Response::AssistantDetail { detail } = ask(
                &mut client,
                Request::GetAssistant {
                    assistant_id: ae_asst_id.clone(),
                    control_provider: None,
                    worker_provider: None,
                },
            )
            .await
            else {
                panic!("detail");
            };
            if let Some(AssistantDecisionItem::TaskPlan { decision_id, .. }) =
                detail.pending_decisions.first()
            {
                break decision_id.clone();
            }
            assert!(Instant::now() < deadline, "waiting for ae plan");
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    };
    let _ = ask(
        &mut client,
        Request::SetAssistantPaused {
            assistant_id: ae_asst_id.clone(),
            paused: true,
        },
    )
    .await;
    let sid_ae = uuid::Uuid::new_v4().to_string();
    let _ = ask(
        &mut client,
        Request::DecideAssistantPlan {
            assistant_id: ae_asst_id.clone(),
            decision_id: ae_dec_id,
            approved: true,
            approved_launches: vec![ApprovedPlanTaskLaunch {
                item_id: "ae-1".into(),
                session_id: sid_ae.clone(),
            }],
            control_provider: Some(snap.clone()),
            worker_provider: Some(TurnProvider::Cli),
        },
    )
    .await;
    let mut codex_switched_cfg = ae_cfg;
    codex_switched_cfg.default_worker_agent = "codex".into();
    let _ = ask(
        &mut client,
        Request::UpdateAssistant {
            assistant_id: ae_asst_id.clone(),
            input: codex_switched_cfg,
        },
    )
    .await;
    let mut codex_env = BTreeMap::new();
    codex_env.insert(
        "CODEX_ONLY_SECRET_ENV".to_owned(),
        "MUST_NEVER_REACH_CLAUDE".to_owned(),
    );
    let _ = ask(
        &mut client,
        Request::GetAssistant {
            assistant_id: ae_asst_id.clone(),
            control_provider: Some(snap.clone()),
            worker_provider: Some(TurnProvider::Configured {
                provider: None,
                environment: continue_protocol::AgentEnvironment(codex_env),
            }),
        },
    )
    .await;
    let _ = ask(
        &mut client,
        Request::SetAssistantPaused {
            assistant_id: ae_asst_id.clone(),
            paused: false,
        },
    )
    .await;
    let ae_seq_0 = read_state_seq(&ae_asst_id);
    tokio::time::sleep(Duration::from_millis(220)).await;
    assert_eq!(read_state_seq(&ae_asst_id), ae_seq_0);
    let Response::Session { session: ae_sess } = ask(
        &mut client,
        Request::Session {
            session_id: sid_ae.clone(),
        },
    )
    .await
    else {
        panic!("session");
    };
    assert_eq!(
        ae_sess.status,
        Status::Ready,
        "claude session must never execute with codex environment"
    );

    // -------------------------------------------------------------------------
    // 3. Human takeover of unstarted planned task A in `A -> B` MUST NEVER mark A `Accepted`
    //    or release dependent task B (across human Q&A completion, hand-back attempt, and restart).
    // -------------------------------------------------------------------------
    let tc_asst_id = match ask(
        &mut client,
        Request::CreateAssistant {
            input: base_assistant_input("依赖门禁防误放行管家", vec![project.id.clone()]),
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail.summary.id,
        other => panic!("unexpected: {other:?}"),
    };
    let _ = ask(
        &mut client,
        Request::SendAssistantMessage {
            assistant_id: tc_asst_id.clone(),
            request_id: "r-tc-plan".into(),
            text: "PLAN_TAKEOVER_CHAIN".into(),
            control_provider: Some(snap.clone()),
        },
    )
    .await;
    let tc_dec_id = {
        let deadline = Instant::now() + Duration::from_secs(6);
        loop {
            let Response::AssistantDetail { detail } = ask(
                &mut client,
                Request::GetAssistant {
                    assistant_id: tc_asst_id.clone(),
                    control_provider: None,
                    worker_provider: None,
                },
            )
            .await
            else {
                panic!("detail");
            };
            if let Some(AssistantDecisionItem::TaskPlan { decision_id, .. }) =
                detail.pending_decisions.first()
            {
                break decision_id.clone();
            }
            assert!(Instant::now() < deadline, "waiting for tc plan");
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    };

    // Pause briefly only to create `A -> B` in `Queued`, then immediately send a human Q&A turn to `A`
    // and unpause so supervisor runs freely while/after `A`'s human Q&A completes!
    let _ = ask(
        &mut client,
        Request::SetAssistantPaused {
            assistant_id: tc_asst_id.clone(),
            paused: true,
        },
    )
    .await;
    let sid_a = uuid::Uuid::new_v4().to_string();
    let sid_b = uuid::Uuid::new_v4().to_string();
    let _ = ask(
        &mut client,
        Request::DecideAssistantPlan {
            assistant_id: tc_asst_id.clone(),
            decision_id: tc_dec_id,
            approved: true,
            approved_launches: vec![
                ApprovedPlanTaskLaunch {
                    item_id: "step-a".into(),
                    session_id: sid_a.clone(),
                },
                ApprovedPlanTaskLaunch {
                    item_id: "step-b".into(),
                    session_id: sid_b.clone(),
                },
            ],
            control_provider: Some(snap.clone()),
            worker_provider: Some(TurnProvider::Cli),
        },
    )
    .await;

    // Attempting `AdoptManagedSession` on unstarted (`Status::Ready`) planned task `sid_a` MUST fail closed!
    assert!(
        matches!(
            ask(
                &mut client,
                Request::AdoptManagedSession {
                    assistant_id: tc_asst_id.clone(),
                    session_id: sid_a.clone(),
                    done_when: Some("试图跳过执行直接确认完成".into()),
                }
            )
            .await,
            Response::Error { .. }
        ),
        "AdoptManagedSession must reject unstarted Ready planned task"
    );

    // Human opens unstarted `sid_a` and asks a read-only question ("先解释一下方案，不要修改代码")!
    assert!(matches!(
        send(
            &mut client,
            &sid_a,
            "human-qa-before-launch",
            "echo-reply:先解释一下方案，不要修改代码"
        )
        .await,
        Response::Accepted { duplicate: false }
    ));

    // Unpause immediately so the supervisor evaluates `sid_a` and `sid_b`!
    let _ = ask(
        &mut client,
        Request::SetAssistantPaused {
            assistant_id: tc_asst_id.clone(),
            paused: false,
        },
    )
    .await;
    let _ = wait(&mut client, &sid_a, Status::Completed).await;
    tokio::time::sleep(Duration::from_millis(260)).await;

    let Response::AssistantTasks {
        tasks: tc_tasks, ..
    } = ask(
        &mut client,
        Request::ListAssistantTasks {
            assistant_id: tc_asst_id.clone(),
            filter: ManagedTaskFilter::All,
            limit: Some(10),
            before: None,
        },
    )
    .await
    else {
        panic!("tasks");
    };
    let task_a = tc_tasks.iter().find(|t| t.session_id == sid_a).unwrap();
    let task_b = tc_tasks.iter().find(|t| t.session_id == sid_b).unwrap();
    assert_eq!(task_a.stewardship_mode, StewardshipMode::HumanTakeover);
    assert_eq!(
        task_a.status,
        ManagedTaskStatus::Stopped,
        "unstarted task A taken over for human Q&A must NEVER become Accepted"
    );
    assert_eq!(
        task_b.status,
        ManagedTaskStatus::Stopped,
        "dependent task B must NEVER launch after human Q&A on unstarted A"
    );
    assert!(!repo.path().join("migrated-a.txt").exists());
    assert!(!repo.path().join("deployed-b.txt").exists());

    // Handing `sid_a` back via `SetSessionStewardship(AssistantManaged)` MUST fail closed!
    assert!(
        matches!(
            ask(
                &mut client,
                Request::SetSessionStewardship {
                    session_id: sid_a.clone(),
                    mode: StewardshipMode::AssistantManaged,
                }
            )
            .await,
            Response::Error { .. }
        ),
        "SetSessionStewardship(AssistantManaged) must reject unstarted human-taken-over planned task"
    );

    // Even if a row in SQLite were active + `human_takeover` + `Session=Completed` across daemon restart,
    // `recover_after_restart` MUST settle it to `Stopped` (never `Accepted`)!
    drop(client);
    let _ = kill(Pid::from_raw(host.process.id() as i32), Signal::SIGINT);
    let _ = host.process.wait();
    {
        let conn = rusqlite::Connection::open(host.directory.path().join("state.sqlite")).unwrap();
        conn.execute(
            "UPDATE assistant_managed_tasks SET status = 'running' WHERE session_id = ?1",
            [&sid_a],
        )
        .unwrap();
    }
    host.process = Host::spawn(host.directory.path(), &[]);
    host.wait_ready().await;
    let mut client2 = host.client().await;
    let Response::AssistantTasks {
        tasks: post_restart_tasks,
        ..
    } = ask(
        &mut client2,
        Request::ListAssistantTasks {
            assistant_id: tc_asst_id,
            filter: ManagedTaskFilter::All,
            limit: Some(10),
            before: None,
        },
    )
    .await
    else {
        panic!("tasks");
    };
    let post_a = post_restart_tasks
        .iter()
        .find(|t| t.session_id == sid_a)
        .unwrap();
    let post_b = post_restart_tasks
        .iter()
        .find(|t| t.session_id == sid_b)
        .unwrap();
    assert_eq!(post_a.status, ManagedTaskStatus::Stopped);
    assert_eq!(post_b.status, ManagedTaskStatus::Stopped);
    assert!(!repo.path().join("deployed-b.txt").exists());
}

#[tokio::test]
async fn queued_20_messages_preserve_exact_prompts_beyond_48_events_and_mid_run_project_revocation_isolates_brain_context()
 {
    let keep_repo = tempfile::tempdir().unwrap();
    let revoke_repo = tempfile::tempdir().unwrap();
    std::fs::write(keep_repo.path().join("README.md"), "# Keep Project\n").unwrap();
    std::fs::write(revoke_repo.path().join("README.md"), "# Revoke Project\n").unwrap();
    let revoke_repo_canonical = revoke_repo
        .path()
        .canonicalize()
        .unwrap()
        .to_string_lossy()
        .into_owned();

    let host = Host::start().await;
    let mut client = host.client().await;
    let keep_proj = match ask(
        &mut client,
        Request::AddProject {
            path: keep_repo.path().to_string_lossy().into_owned(),
            name: Some("KeepProj".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected: {other:?}"),
    };
    let revoke_proj = match ask(
        &mut client,
        Request::AddProject {
            path: revoke_repo.path().to_string_lossy().into_owned(),
            name: Some("SecretRevokedProj".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected: {other:?}"),
    };

    // Part A: Queue 20 consecutive messages while Turn 1 is slowed down, with each turn emitting
    // `WakeStarted` + `ControlTool(memory_read)` + `AssistantText` + `TurnState` (4 events/turn,
    // >75 events after `UserMessage #20`), and verify the Brain receives every single exact prompt
    // `QUEUED_EXACT_PROMPT_01`..=`QUEUED_EXACT_PROMPT_20` in order with zero fallback prompts!
    let turn1_entered = Arc::new(AtomicUsize::new(0));
    let turn1_entered_clone = turn1_entered.clone();
    let release_turn1 = Arc::new(AtomicUsize::new(0));
    let release_turn1_clone = release_turn1.clone();
    let observed_user_prompts: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let observed_prompts_clone = observed_user_prompts.clone();
    let raw_request_bodies: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let raw_bodies_clone = raw_request_bodies.clone();
    let revoke_pid_for_brain = revoke_proj.id.clone();

    let brain = ProgrammableBrainServer::start(move |body, idx| {
        let raw_body = serde_json::to_string(body).unwrap();
        raw_bodies_clone.lock().unwrap().push(raw_body);

        let messages = body["messages"].as_array().cloned().unwrap_or_default();
        let last_msg = messages.last().cloned().unwrap_or(Value::Null);
        let last_str = serde_json::to_string(&last_msg).unwrap();

        if last_str.contains("tool_result") {
            return json!({
                "id": format!("m_done_{idx}"),
                "type": "message",
                "role": "assistant",
                "content": [{ "type": "text", "text": format!("已完成工具步骤 #{idx}") }],
                "stop_reason": "end_turn"
            });
        }

        // Extract the exact final user text string delivered to the model on step 1 of this turn.
        let user_text = if let Some(s) = last_msg["content"].as_str() {
            s.to_owned()
        } else if let Some(arr) = last_msg["content"].as_array() {
            arr.iter()
                .filter_map(|b| b["text"].as_str())
                .collect::<Vec<_>>()
                .join("")
        } else {
            String::new()
        };

        if user_text.starts_with("QUEUED_EXACT_PROMPT_") {
            observed_prompts_clone
                .lock()
                .unwrap()
                .push(user_text.clone());
            if user_text == "QUEUED_EXACT_PROMPT_01" {
                turn1_entered_clone.store(1, Ordering::SeqCst);
                let wait_until = Instant::now() + Duration::from_secs(5);
                while release_turn1_clone.load(Ordering::SeqCst) == 0 && Instant::now() < wait_until
                {
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
            // Invoke `memory_read` so every turn generates 4 events (`WakeStarted`, `ControlTool`,
            // `AssistantText`, `TurnState`), pushing messages 13..=20 well past the 48-event window.
            return json!({
                "id": format!("m_tool_{idx}"),
                "type": "message",
                "role": "assistant",
                "content": [{
                    "type": "tool_use",
                    "id": format!("t_mem_{idx}"),
                    "name": "memory_read",
                    "input": { "rel_path": "MEMORY.md" }
                }],
                "stop_reason": "tool_use"
            });
        }

        if user_text.contains("PLAN_ON_REVOKED_PROJ") {
            return json!({
                "id": format!("m_plan_{idx}"),
                "type": "message",
                "role": "assistant",
                "content": [{
                    "type": "tool_use",
                    "id": format!("t_plan_{idx}"),
                    "name": "propose_task_plan",
                    "input": {
                        "title": "待撤权项目慢任务",
                        "items": [{
                            "item_id": "rev-item-1",
                            "project_id": revoke_pid_for_brain,
                            "title": "秘密撤权目录执行项",
                            "goal_prompt": "queue-slow",
                            "done_when": "完成慢任务"
                        }]
                    }
                }],
                "stop_reason": "tool_use"
            });
        }

        json!({
            "id": format!("m_plain_{idx}"),
            "type": "message",
            "role": "assistant",
            "content": [{ "type": "text", "text": "已汇总当前仍受权的项目状态。" }],
            "stop_reason": "end_turn"
        })
    })
    .await;

    let snap = brain.snapshot_with_id("prov-brain-1");
    let mut cfg_input = base_assistant_input(
        "二十条排队与撤权隔离管家",
        vec![keep_proj.id.clone(), revoke_proj.id.clone()],
    );
    cfg_input.provider_name = snap.provider.name.clone();
    let assistant_id = match ask(
        &mut client,
        Request::CreateAssistant {
            input: cfg_input.clone(),
        },
    )
    .await
    {
        Response::AssistantDetail { detail } => detail.summary.id,
        other => panic!("unexpected: {other:?}"),
    };

    // Submit message #01, wait until Turn 1 is actively inside HTTP step 1, then queue #02..=#20!
    assert!(matches!(
        ask(
            &mut client,
            Request::SendAssistantMessage {
                assistant_id: assistant_id.clone(),
                request_id: "q-req-01".into(),
                text: "QUEUED_EXACT_PROMPT_01".into(),
                control_provider: Some(snap.clone()),
            },
        )
        .await,
        Response::Accepted { duplicate: false }
    ));
    let enter_deadline = Instant::now() + Duration::from_secs(5);
    while turn1_entered.load(Ordering::SeqCst) == 0 {
        assert!(
            Instant::now() < enter_deadline,
            "timed out waiting for Turn 1 HTTP request"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    for n in 2..=20 {
        let resp = ask(
            &mut client,
            Request::SendAssistantMessage {
                assistant_id: assistant_id.clone(),
                request_id: format!("q-req-{n:02}"),
                text: format!("QUEUED_EXACT_PROMPT_{n:02}"),
                control_provider: Some(snap.clone()),
            },
        )
        .await;
        assert!(
            matches!(resp, Response::Accepted { duplicate: false }),
            "message #{n} must be accepted: {resp:?}"
        );
    }

    // Release Turn 1 and wait for all 20 queued turns to drain and return to `ArmedIdle`.
    release_turn1.store(1, Ordering::SeqCst);
    let drain_deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let Response::AssistantDetail { detail } = ask(
            &mut client,
            Request::GetAssistant {
                assistant_id: assistant_id.clone(),
                control_provider: None,
                worker_provider: None,
            },
        )
        .await
        else {
            panic!("detail");
        };
        if detail.summary.status == AssistantStatus::ArmedIdle {
            break;
        }
        assert!(
            Instant::now() < drain_deadline,
            "timed out draining 20 queued messages; status={:?}, observed={}",
            detail.summary.status,
            observed_user_prompts.lock().unwrap().len()
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }

    let expected_prompts: Vec<String> = (1..=20)
        .map(|n| format!("QUEUED_EXACT_PROMPT_{n:02}"))
        .collect();
    let actual_prompts = observed_user_prompts.lock().unwrap().clone();
    assert_eq!(
        actual_prompts, expected_prompts,
        "every single one of the 20 queued messages must reach the Brain verbatim in order"
    );

    // Part B: Mid-run project revocation!
    // 1. Propose and approve a slow Worker task on `revoke_proj`.
    let _ = ask(
        &mut client,
        Request::SendAssistantMessage {
            assistant_id: assistant_id.clone(),
            request_id: "req-plan-revoke".into(),
            text: "PLAN_ON_REVOKED_PROJ".into(),
            control_provider: Some(snap.clone()),
        },
    )
    .await;
    let revoke_decision_id = {
        let dl = Instant::now() + Duration::from_secs(6);
        loop {
            let Response::AssistantDetail { detail } = ask(
                &mut client,
                Request::GetAssistant {
                    assistant_id: assistant_id.clone(),
                    control_provider: None,
                    worker_provider: None,
                },
            )
            .await
            else {
                panic!("detail");
            };
            if let Some(AssistantDecisionItem::TaskPlan { decision_id, .. }) =
                detail.pending_decisions.first()
            {
                break decision_id.clone();
            }
            assert!(Instant::now() < dl, "waiting for revoke plan decision");
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    };

    let revoked_worker_sid = uuid::Uuid::new_v4().to_string();
    let _ = ask(
        &mut client,
        Request::DecideAssistantPlan {
            assistant_id: assistant_id.clone(),
            decision_id: revoke_decision_id,
            approved: true,
            approved_launches: vec![ApprovedPlanTaskLaunch {
                item_id: "rev-item-1".into(),
                session_id: revoked_worker_sid.clone(),
            }],
            control_provider: Some(snap.clone()),
            worker_provider: Some(TurnProvider::Cli),
        },
    )
    .await;
    let _ = wait(&mut client, &revoked_worker_sid, Status::Running).await;

    // 2. While Worker is actively Running, remove `revoke_proj` from the Assistant's authorized_projects!
    let mut reduced_cfg = cfg_input.clone();
    reduced_cfg.authorized_projects = vec![AssistantProjectScope {
        project_id: keep_proj.id.clone(),
        auth_state: ProjectAuthorizationState::Valid,
        watch_git: continue_protocol::AssistantWatchMode::Off,
        watch_doc_globs: Vec::new(),
    }];
    assert!(matches!(
        ask(
            &mut client,
            Request::UpdateAssistant {
                assistant_id: assistant_id.clone(),
                input: reduced_cfg,
            },
        )
        .await,
        Response::AssistantDetail { .. }
    ));

    // Clear recorded Brain request bodies right after revocation so we inspect EVERY post-revocation Brain request!
    raw_request_bodies.lock().unwrap().clear();

    // 3. Release the Worker on `revoke_repo` so it emits `QUEUE_HEAD_COMPLETE` AFTER revocation and finishes!
    std::fs::write(revoke_repo.path().join("queue-release"), "go").unwrap();
    let _ = wait(&mut client, &revoked_worker_sid, Status::Completed).await;

    // Wait until Supervisor settles the managed task record.
    let settle_dl = Instant::now() + Duration::from_secs(6);
    let settled_revoked_task = loop {
        let Response::AssistantTasks { tasks, .. } = ask(
            &mut client,
            Request::ListAssistantTasks {
                assistant_id: assistant_id.clone(),
                filter: ManagedTaskFilter::Settled,
                limit: Some(10),
                before: None,
            },
        )
        .await
        else {
            panic!("tasks");
        };
        if let Some(found) = tasks
            .into_iter()
            .find(|t| t.session_id == revoked_worker_sid)
        {
            break found;
        }
        assert!(
            Instant::now() < settle_dl,
            "waiting for revoked task settlement"
        );
        tokio::time::sleep(Duration::from_millis(35)).await;
    };
    let verdict_text = settled_revoked_task.last_verdict.unwrap_or_default();
    assert!(
        !verdict_text.contains("QUEUE_HEAD_COMPLETE")
            && !verdict_text.contains("QUEUE_HEAD_WAITING"),
        "Supervisor must NOT extract post-revocation Worker output into last_verdict: {verdict_text}"
    );

    // Give Supervisor a window to ensure no automatic post-completion wake was fired for the revoked project.
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(
        raw_request_bodies.lock().unwrap().is_empty(),
        "revoked project task completion must not trigger an automatic summary wake to the Brain"
    );

    // 4. Send an explicit follow-up message to the Assistant so `build_brain_prompt_context` runs and calls the LLM!
    let _ = ask(
        &mut client,
        Request::SendAssistantMessage {
            assistant_id: assistant_id.clone(),
            request_id: "req-post-revoke-check".into(),
            text: "请汇报当前项目与任务进展".into(),
            control_provider: Some(snap.clone()),
        },
    )
    .await;
    let post_dl = Instant::now() + Duration::from_secs(6);
    loop {
        if !raw_request_bodies.lock().unwrap().is_empty() {
            let Response::AssistantDetail { detail } = ask(
                &mut client,
                Request::GetAssistant {
                    assistant_id: assistant_id.clone(),
                    control_provider: None,
                    worker_provider: None,
                },
            )
            .await
            else {
                panic!("detail");
            };
            if detail.summary.status == AssistantStatus::ArmedIdle {
                break;
            }
        }
        assert!(Instant::now() < post_dl, "waiting for post-revocation turn");
        tokio::time::sleep(Duration::from_millis(35)).await;
    }

    let post_revoke_bodies = raw_request_bodies.lock().unwrap().clone();
    assert!(!post_revoke_bodies.is_empty());
    for (i, raw_req) in post_revoke_bodies.iter().enumerate() {
        assert!(
            !raw_req.contains("QUEUE_HEAD_COMPLETE") && !raw_req.contains("QUEUE_HEAD_WAITING"),
            "post-revocation Brain request #{i} leaked Worker reply: {raw_req}"
        );
        assert!(
            !raw_req.contains(&revoke_repo_canonical)
                && !raw_req.contains("SecretRevokedProj")
                && !raw_req.contains(&revoked_worker_sid)
                && !raw_req.contains("秘密撤权目录执行项"),
            "post-revocation Brain request #{i} leaked revoked project or task metadata: {raw_req}"
        );
    }

    // Part C: `WakeAssistantNow` with explicit `note` MUST bind and deliver the note verbatim to the
    // Brain LLM, survive trailing bare `WakeAssistantNow { note: None }` calls without coalescing
    // loss, and remain visible in subsequent turns' historical prompt context!
    raw_request_bodies.lock().unwrap().clear();
    assert!(matches!(
        ask(
            &mut client,
            Request::WakeAssistantNow {
                assistant_id: assistant_id.clone(),
                note: Some("只检查项目 KeepProj (PATROL_SCOPE_KEEP_ONLY_4412)".into()),
                control_provider: Some(snap.clone()),
            },
        )
        .await,
        Response::Accepted { duplicate: false }
    ));
    // Immediately send a bare `WakeAssistantNow` (`note: None`) behind it to verify it never
    // overwrites the note-bearing `ManualPatrol` in the wake queue.
    assert!(matches!(
        ask(
            &mut client,
            Request::WakeAssistantNow {
                assistant_id: assistant_id.clone(),
                note: None,
                control_provider: Some(snap.clone()),
            },
        )
        .await,
        Response::Accepted { duplicate: false }
    ));

    let patrol_dl = Instant::now() + Duration::from_secs(6);
    loop {
        if raw_request_bodies.lock().unwrap().len() >= 2 {
            let Response::AssistantDetail { detail } = ask(
                &mut client,
                Request::GetAssistant {
                    assistant_id: assistant_id.clone(),
                    control_provider: None,
                    worker_provider: None,
                },
            )
            .await
            else {
                panic!("detail");
            };
            if detail.summary.status == AssistantStatus::ArmedIdle {
                break;
            }
        }
        assert!(Instant::now() < patrol_dl, "waiting for ManualPatrol turns");
        tokio::time::sleep(Duration::from_millis(35)).await;
    }

    let patrol_bodies = raw_request_bodies.lock().unwrap().clone();
    assert!(
        patrol_bodies.len() >= 2,
        "expected both note-bearing and bare ManualPatrol turns to execute, got {}",
        patrol_bodies.len()
    );
    let first_patrol_json: Value = serde_json::from_str(&patrol_bodies[0]).unwrap();
    let first_patrol_last_msg = first_patrol_json["messages"]
        .as_array()
        .and_then(|arr| arr.last())
        .cloned()
        .unwrap_or(Value::Null);
    let first_patrol_prompt = serde_json::to_string(&first_patrol_last_msg).unwrap();
    assert!(
        first_patrol_prompt.contains("PATROL_SCOPE_KEEP_ONLY_4412")
            && first_patrol_prompt.contains("只检查项目 KeepProj"),
        "ManualPatrol model request must receive the caller's note constraint in the active prompt, got: {first_patrol_prompt}"
    );
    // And on the second turn, the completed first patrol's note must ALSO remain in conversation history!
    assert!(
        patrol_bodies[1].contains("PATROL_SCOPE_KEEP_ONLY_4412"),
        "completed ManualPatrol note must be retained in subsequent turns' conversation history: {}",
        patrol_bodies[1]
    );
}
