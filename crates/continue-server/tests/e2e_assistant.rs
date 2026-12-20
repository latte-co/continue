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
