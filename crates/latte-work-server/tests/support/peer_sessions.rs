use super::*;
use latte_work_client::peer_router::{PeerHostDescriptor, StaticPeerHub};
use std::sync::Arc;
use tokio::sync::Mutex;

fn assistant_text(events: &[latte_work_protocol::Event]) -> String {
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
    let delta: Vec<_> = all_events.into_iter().filter(|e| e.seq > cursor).collect();
    assistant_text(&delta)
}

#[tokio::test]
async fn cross_host_peer_bridge_cli_redaction_and_offline_snapshot_fallback() {
    let local_host = Host::start().await;
    let devbox_host = Host::start().await;

    let mut local_ctl = local_host.client().await;
    let mut devbox_ctl = devbox_host.client().await;

    // 1. Verify Hello advertises `peer_sessions: true` and internal skill is hidden from user inventory.
    assert!(matches!(
        ask(&mut devbox_ctl, Request::Hello { version: VERSION }).await,
        Response::Hello {
            peer_sessions: true,
            ..
        }
    ));
    match ask(&mut devbox_ctl, Request::Skills { project_id: None }).await {
        Response::Skills { skills, .. } => {
            assert!(
                skills.iter().all(|s| !s.name.contains("latte-continue")),
                "internal CLI skill must not appear in user-facing Skills inventory"
            );
        }
        other => panic!("expected Skills response, got {other:?}"),
    }

    // 2. Wire up the duplex peer hub between `local` and `devbox`.
    let hub = StaticPeerHub::new();
    let local_meta = Arc::new(Mutex::new(local_host.client().await));
    let devbox_meta = Arc::new(Mutex::new(devbox_host.client().await));
    hub.upsert(PeerHostDescriptor {
        host_id: "local".into(),
        host_name: "本机".into(),
        client: Some(local_meta.clone()),
    });
    hub.upsert(PeerHostDescriptor {
        host_id: "devbox".into(),
        host_name: "devbox".into(),
        client: Some(devbox_meta.clone()),
    });

    let mut local_bridge = local_host.client().await;
    local_bridge
        .enable_peer_bridge(
            "local".into(),
            "本机".into(),
            hub.handler_for("local".into()),
        )
        .await
        .expect("register local peer bridge");

    let mut devbox_bridge = devbox_host.client().await;
    devbox_bridge
        .enable_peer_bridge(
            "devbox".into(),
            "devbox".into(),
            hub.handler_for("devbox".into()),
        )
        .await
        .expect("register devbox peer bridge");

    // 3. Populate visible and hidden projects/sessions on `local` and `devbox`.
    let local_proj_dir = tempfile::tempdir().unwrap();
    let local_sess = session(&mut local_ctl, local_proj_dir.path()).await;
    run_turn(
        &mut local_ctl,
        &local_sess,
        "local-turn-1",
        "echo-reply:MR 1 评审结论：双工通道正常，切勿泄露 Authorization: Bearer super-secret-jwt-token 或 sk-1234567890abcdefghijklmnop。",
    )
    .await;
    assert!(matches!(
        ask(
            &mut local_ctl,
            Request::RenameSession {
                session_id: local_sess.clone(),
                title: "深度评审 dot-bench MR 1".into(),
                provider: None,
            }
        )
        .await,
        Response::Session { .. }
    ));

    // Hidden project on `local` must never leak across federated list/show.
    let hidden_dir = tempfile::tempdir().unwrap();
    let hidden_proj_id = match ask(
        &mut local_ctl,
        Request::AddProject {
            path: hidden_dir.path().to_string_lossy().into_owned(),
            name: Some("secret-proj".into()),
        },
    )
    .await
    {
        Response::Project { project } => project.id,
        other => panic!("{other:?}"),
    };
    let hidden_sess = match ask(
        &mut local_ctl,
        Request::CreateSession {
            project_id: hidden_proj_id.clone(),
            agent: "claude".into(),
        },
    )
    .await
    {
        Response::Session { session } => session.id,
        other => panic!("{other:?}"),
    };
    run_turn(
        &mut local_ctl,
        &hidden_sess,
        "hidden-turn-1",
        "echo-reply:机密隐藏内容",
    )
    .await;
    assert!(matches!(
        ask(
            &mut local_ctl,
            Request::CloseAgentSession {
                session_id: hidden_sess.clone(),
                only_if_idle: None,
            }
        )
        .await,
        Response::Ok
    ));
    assert!(matches!(
        ask(
            &mut local_ctl,
            Request::RemoveProject {
                project_id: hidden_proj_id,
            }
        )
        .await,
        Response::Projects { .. }
    ));

    let devbox_proj_dir = tempfile::tempdir().unwrap();
    let devbox_sess = session(&mut devbox_ctl, devbox_proj_dir.path()).await;
    run_turn(
        &mut devbox_ctl,
        &devbox_sess,
        "dev-turn-1",
        "echo-reply:Always-On Agents 架构要点已整理完成。",
    )
    .await;
    assert!(matches!(
        ask(
            &mut devbox_ctl,
            Request::RenameSession {
                session_id: devbox_sess.clone(),
                title: "深度研究 Always-On Agents".into(),
                provider: None,
            }
        )
        .await,
        Response::Session { .. }
    ));

    // 4. From `devbox` Agent session, invoke `latte-continue` CLI over the reverse bridge to read `local`.
    let hosts_json: serde_json::Value = serde_json::from_str(
        &run_turn(
            &mut devbox_ctl,
            &devbox_sess,
            "cli-hosts",
            "latte-continue:hosts --json",
        )
        .await,
    )
    .expect("valid hosts json");
    let host_ids: Vec<&str> = hosts_json["hosts"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|h| h["host_id"].as_str())
        .collect();
    assert!(host_ids.contains(&"devbox") && host_ids.contains(&"local"));

    let list_json: serde_json::Value = serde_json::from_str(
        &run_turn(
            &mut devbox_ctl,
            &devbox_sess,
            "cli-list",
            "latte-continue:list --query 深度 --json",
        )
        .await,
    )
    .expect("valid list json");
    let listed_ids: Vec<&str> = list_json["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|s| s["session_id"].as_str())
        .collect();
    assert!(listed_ids.contains(&local_sess.as_str()));
    assert!(listed_ids.contains(&devbox_sess.as_str()));
    assert!(!listed_ids.contains(&hidden_sess.as_str()));

    let search_json: serde_json::Value = serde_json::from_str(
        &run_turn(
            &mut devbox_ctl,
            &devbox_sess,
            "cli-search",
            "latte-continue:search 双工通道 --json",
        )
        .await,
    )
    .expect("valid search json");
    assert!(
        search_json["hits"]
            .as_array()
            .unwrap()
            .iter()
            .any(|hit| hit["meta"]["host_id"] == "local" && hit["meta"]["session_id"] == local_sess)
    );

    let show_out = run_turn(
        &mut devbox_ctl,
        &devbox_sess,
        "cli-show-live",
        &format!("latte-continue:show local/{local_sess}"),
    )
    .await;
    assert!(show_out.contains("<continue-session-reference"));
    assert!(show_out.contains("source=\"live\""));
    assert!(
        show_out.contains("MR 1 评审结论：双工通道正常"),
        "unexpected show_out:\n{show_out}"
    );
    assert!(show_out.contains("[redacted]"));
    assert!(!show_out.contains("super-secret-jwt-token"));
    assert!(!show_out.contains("sk-1234567890abcdefghijklmnop"));

    let hidden_attempt = run_turn(
        &mut devbox_ctl,
        &devbox_sess,
        "cli-show-hidden",
        &format!("latte-continue:show local/{hidden_sess}"),
    )
    .await;
    assert!(hidden_attempt.starts_with("ERR("));

    // 5. Verify reverse direction (`local` Agent session reading `devbox/<devbox_sess>`).
    let reverse_show = run_turn(
        &mut local_ctl,
        &local_sess,
        "cli-reverse-show",
        &format!("latte-continue:show devbox/{devbox_sess}"),
    )
    .await;
    assert!(reverse_show.contains("ref=\"session://devbox/"));
    assert!(reverse_show.contains("origin_host=\"devbox (devbox)"));
    assert!(reverse_show.contains("Always-On Agents 架构要点已整理完成"));

    // 6. Stage a snapshot of a brand-new `local` session onto `devbox`, take `local` completely offline,
    //    and verify `devbox` still reads overview + turn detail from `cached-snapshot`.
    let visible_proj_id = match ask(&mut local_ctl, Request::Projects).await {
        Response::Projects { projects } => projects.into_iter().next().unwrap().id,
        other => panic!("{other:?}"),
    };
    let offline_sess = match ask(
        &mut local_ctl,
        Request::CreateSession {
            project_id: visible_proj_id,
            agent: "claude".into(),
        },
    )
    .await
    {
        Response::Session { session } => session.id,
        other => panic!("{other:?}"),
    };
    run_turn(
        &mut local_ctl,
        &offline_sess,
        "offline-turn-1",
        "echo-reply:离线快照回退验证通过：即使笔记本休眠也能读取。",
    )
    .await;
    let mut snapshot = match ask(
        &mut local_ctl,
        Request::LocalSessionSnapshot {
            session_id: offline_sess.clone(),
        },
    )
    .await
    {
        Response::SessionSnapshot { snapshot } => *snapshot,
        other => panic!("expected SessionSnapshot, got {other:?}"),
    };
    snapshot.meta.host_id = "local".into();
    snapshot.meta.host_name = "本机".into();
    assert!(matches!(
        ask(
            &mut devbox_ctl,
            Request::StagePeerSessionSnapshots {
                snapshots: vec![snapshot],
            }
        )
        .await,
        Response::Ok
    ));

    hub.set_offline("local");
    drop(local_bridge);
    drop(local_meta);
    drop(local_ctl);
    drop(local_host);

    let cached_overview = run_turn(
        &mut devbox_ctl,
        &devbox_sess,
        "cli-show-cached",
        &format!("latte-continue:show local/{offline_sess}"),
    )
    .await;
    assert!(cached_overview.contains("source=\"cached-snapshot\""));
    assert!(cached_overview.contains("离线快照回退验证通过"));

    let cached_turn = run_turn(
        &mut devbox_ctl,
        &devbox_sess,
        "cli-turn-cached",
        &format!("latte-continue:turn local/{offline_sess} 1"),
    )
    .await;
    assert!(cached_turn.contains("source=\"cached-snapshot\""));
    assert!(cached_turn.contains("即使笔记本休眠也能读取"));
}
