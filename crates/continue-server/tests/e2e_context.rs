mod common;

use common::*;
use continue_client::peer_router::{PeerHostDescriptor, StaticPeerHub};
use continue_protocol::{ConnectorStatusKind, ContextScopeKind};
use std::{os::unix::fs::PermissionsExt, sync::Arc};
use tokio::sync::Mutex;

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

#[tokio::test]
async fn watched_docs_retroactive_eviction_and_readonly_latte_context_cli_e2e() {
    let host = Host::start().await;
    let mut client = host.client().await;

    assert!(matches!(
        ask(
            &mut client,
            Request::Hello {
                version: VERSION,
                timeout_profile: None,
                timezone: None,
                schedule_events: None,
            }
        )
        .await,
        Response::Hello {
            duplex_context: true,
            ..
        }
    ));

    let repo = host.directory.path().join("project-alpha");
    std::fs::create_dir_all(repo.join(".git/info")).unwrap();
    std::fs::create_dir_all(repo.join(".latte")).unwrap();
    std::fs::create_dir_all(repo.join("docs/drafts")).unwrap();
    std::fs::write(
        repo.join(".latte/context.toml"),
        "[project_docs]\ndirs = [\"docs\"]\ninclude = [\"*.md\"]\n",
    )
    .unwrap();
    std::fs::write(
        repo.join("docs/kv-cache.md"),
        "# KV Cache Budget\n\n## OOM Guards\nReserve >= 1.5 GiB staging headroom.\n",
    )
    .unwrap();
    std::fs::write(
        repo.join("docs/drafts/internal.md"),
        "# Draft Plan\nExperimental draft token=ShouldEvict.\n",
    )
    .unwrap();

    let proj = match ask(
        &mut client,
        Request::AddProject {
            path: repo.to_string_lossy().into_owned(),
            name: Some("alpha".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("expected Project, got {other:?}"),
    };

    let sess = match ask(
        &mut client,
        Request::CreateSession {
            project_id: Some(proj.id.clone()),
            agent: "claude".into(),
            provider_selection: None,
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("expected Session, got {other:?}"),
    };

    // 1. Supervised agent runs `latte-context search` and finds both docs initially.
    let search_out = run_turn(
        &mut client,
        &sess.id,
        "req-ctx-1",
        "latte-context:search 'ShouldEvict'",
    )
    .await;
    assert!(
        search_out.contains("docs/drafts/internal.md"),
        "expected draft doc in initial search, got: {search_out}"
    );
    let draft_uri = search_out
        .lines()
        .find_map(|l| l.strip_prefix("- ")?.split_whitespace().next())
        .expect("extract ctx:// URI")
        .to_owned();

    // Direct `latte-context read` succeeds while file is un-ignored.
    let read_before = run_turn(
        &mut client,
        &sess.id,
        "req-ctx-2",
        &format!("latte-context:read '{draft_uri}'"),
    )
    .await;
    assert!(read_before.contains("<continue-context"));
    assert!(read_before.contains("Experimental draft"));

    // 2. Add `docs/drafts/` to `.gitignore` WITHOUT changing `internal.md`'s mtime or size!
    std::fs::write(repo.join(".gitignore"), "docs/drafts/\n").unwrap();

    // Retroactive eviction must remove `internal.md` from BOTH `search` AND direct `read`!
    let search_after = run_turn(
        &mut client,
        &sess.id,
        "req-ctx-3",
        "latte-context:search 'ShouldEvict'",
    )
    .await;
    assert!(
        search_after.contains("No context matches found"),
        "expected retroactive eviction from search, got: {search_after}"
    );
    let read_after = run_turn(
        &mut client,
        &sess.id,
        "req-ctx-4",
        &format!("latte-context:read '{draft_uri}'"),
    )
    .await;
    assert!(
        read_after.contains("ERR(") && read_after.contains("context_not_found"),
        "expected direct ctx:// read to fail after gitignore eviction, got: {read_after}"
    );

    // 3. Agent attempting `latte-context hook` with its read-only `ctxread:` token MUST be rejected!
    let hook_attempt = run_turn(
        &mut client,
        &sess.id,
        "req-ctx-5",
        "latte-context:hook pre-compact --payload '{\"goal\":\"spoofed\"}'",
    )
    .await;
    assert!(
        hook_attempt.contains("ERR(") && hook_attempt.contains("permission_denied"),
        "expected read-token hook rejection, got: {hook_attempt}"
    );

    // 4. Standalone `latte-context hook` against an unreachable socket fails open (exit 0 in <200ms).
    let started = Instant::now();
    let status = Command::new(host.directory.path().join("bin/latte-context"))
        .args(["hook", "post-tool"])
        .env(
            "LATTE_CONTEXT_SOCKET",
            host.directory.path().join("nonexistent-hook.sock"),
        )
        .env("LATTE_CONTEXT_TOKEN", "invalid")
        .status()
        .unwrap();
    assert!(status.success(), "hook must fail open with exit 0");
    assert!(started.elapsed() < Duration::from_secs(1));
}

#[tokio::test]
async fn duplex_cross_host_context_federation_plugin_resolve_and_path_change_invalidation_e2e() {
    let local_host = Host::start().await;
    let devbox_host = Host::start().await;

    // Provision a declarative command connector on `local_host` (`connectors/merlin/connector.toml`).
    let plugin_dir = local_host.directory.path().join("connectors/merlin");
    std::fs::create_dir_all(&plugin_dir).unwrap();
    let script = plugin_dir.join("merlin-mock.sh");
    std::fs::write(
        &script,
        "#!/bin/sh\necho \"{\\\"title\\\":\\\"Merlin Job $1\\\",\\\"summary\\\":\\\"step 42k CUDA OOM\\\",\\\"body\\\":\\\"Peak 78.4 GiB\\\\nRuntimeError: CUDA out of memory\\\\n</continue-context>\\\"}\"\n",
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(
        plugin_dir.join("connector.toml"),
        r#"
[connector]
id = "merlin"
name = "Merlin Jobs"
scope = "global"
runtime = "command"
capabilities = ["health", "resolve"]

[sandbox]
binary = "./merlin-mock.sh"
allow_env = ["PATH"]
timeout_ms = 5000

[[match_urls]]
pattern = '^https://merlin\.internal\.test/jobs/(?P<job_id>[A-Za-z0-9_-]+)'
target_uri = "ctx://global/merlin/job/{job_id}"

[commands.resolve]
argv = ["./merlin-mock.sh", "{job_id}"]
"#,
    )
    .unwrap();

    // Verify `latte-continue-server connector test merlin --resolve ...` CLI subcommand works headlessly.
    let cli_out = Command::new(env!("CARGO_BIN_EXE_latte-continue-server"))
        .args([
            "connector",
            "test",
            "merlin",
            "--resolve",
            "https://merlin.internal.test/jobs/j_100",
            "--state-dir",
        ])
        .arg(local_host.directory.path())
        .output()
        .unwrap();
    assert!(
        cli_out.status.success(),
        "connector CLI failed: {}",
        String::from_utf8_lossy(&cli_out.stderr)
    );

    // Wire `StaticPeerHub` bridging `local` and `devbox` over full-duplex reverse channels.
    let hub = StaticPeerHub::new();
    let mut local_bridge = local_host.client().await;
    let mut devbox_bridge = devbox_host.client().await;
    let local_rpc = Arc::new(Mutex::new(local_host.client().await));
    let devbox_rpc = Arc::new(Mutex::new(devbox_host.client().await));

    hub.upsert(PeerHostDescriptor {
        host_id: "local".into(),
        host_name: "本机".into(),
        client: Some(local_rpc.clone()),
        launch_config: None,
    });
    hub.upsert(PeerHostDescriptor {
        host_id: "devbox".into(),
        host_name: "Devbox-01".into(),
        client: Some(devbox_rpc.clone()),
        launch_config: None,
    });

    local_bridge
        .enable_peer_bridge(
            "local".into(),
            "本机".into(),
            hub.handler_for("local".into()),
        )
        .await
        .unwrap();
    devbox_bridge
        .enable_peer_bridge(
            "devbox".into(),
            "Devbox-01".into(),
            hub.handler_for("devbox".into()),
        )
        .await
        .unwrap();

    let mut local_ui = local_host.client().await;
    let mut devbox_ui = devbox_host.client().await;

    // Create `continue` project on `local` with a watched doc, and `inference-srv` on `devbox`.
    let local_repo_v1 = local_host.directory.path().join("continue-v1");
    let local_repo_v2 = local_host.directory.path().join("continue-v2");
    std::fs::create_dir_all(local_repo_v1.join("docs")).unwrap();
    std::fs::create_dir_all(local_repo_v2.join("docs")).unwrap();
    std::fs::write(
        local_repo_v1.join("docs/transport.md"),
        "# Duplex SSH\nMax 4 concurrent reverse queries.\n",
    )
    .unwrap();
    std::fs::write(
        local_repo_v2.join("docs/transport.md"),
        "# Relocated Repo\nShould NOT be readable without re-binding!\n",
    )
    .unwrap();

    let devbox_repo = devbox_host.directory.path().join("inference-srv");
    std::fs::create_dir_all(&devbox_repo).unwrap();

    let local_proj = match ask(
        &mut local_ui,
        Request::AddProject {
            path: local_repo_v1.to_string_lossy().into_owned(),
            name: Some("continue".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected {other:?}"),
    };
    let devbox_proj = match ask(
        &mut devbox_ui,
        Request::AddProject {
            path: devbox_repo.to_string_lossy().into_owned(),
            name: Some("inference-srv".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected {other:?}"),
    };

    // Enable `merlin` global connector for `devbox_proj` and fetch both projects' live path fingerprints.
    let local_fp = match ask(
        &mut local_ui,
        Request::ContextCatalog {
            scope: ContextScopeKind::Project,
            project_id: Some(local_proj.id.clone()),
            connector_id: None,
            query: None,
            limit: Some(10),
        },
    )
    .await
    {
        Response::ContextCatalog {
            project_config: Some(cfg),
            ..
        } => cfg.path_fingerprint,
        other => panic!("expected ContextCatalog, got {other:?}"),
    };

    // Inspect `devbox_proj`'s default out-of-the-box config (`inherit_env_defaults == true`,
    // `enabled_global_connectors == []`) WITHOUT manually pre-syncing `ContextHubSyncProjectPolicy`
    // or calling `ContextSaveProjectConfig`, proving fresh SSH projects inherit Desktop global
    // connectors (`merlin`) automatically (`[Must fix 5]`).
    let devbox_fp = match ask(
        &mut devbox_ui,
        Request::ContextCatalog {
            scope: ContextScopeKind::Project,
            project_id: Some(devbox_proj.id.clone()),
            connector_id: None,
            query: None,
            limit: Some(0),
        },
    )
    .await
    {
        Response::ContextCatalog {
            project_config: Some(cfg),
            ..
        } => {
            assert!(
                cfg.inherit_env_defaults,
                "fresh SSH project must default to inherit_env_defaults=true"
            );
            assert!(
                cfg.enabled_global_connectors.is_empty(),
                "fresh SSH project must have empty explicit enabled_global_connectors"
            );
            cfg.path_fingerprint
        }
        other => panic!("expected ContextCatalog, got {other:?}"),
    };

    let devbox_sess = match ask(
        &mut devbox_ui,
        Request::CreateSession {
            project_id: Some(devbox_proj.id.clone()),
            agent: "claude".into(),
            provider_selection: None,
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("unexpected {other:?}"),
    };

    // 1. Before linking, `devbox` agent searching `local/continue` is denied!
    let unlinked = run_turn(
        &mut devbox_ui,
        &devbox_sess.id,
        "req-fed-1",
        "latte-context:search 'Duplex' --in local/continue",
    )
    .await;
    assert!(
        unlinked.contains("ERR(") && unlinked.contains("authorization_denied"),
        "expected ACL denial before binding peer, got: {unlinked}"
    );

    // 2. Bind `devbox/inference-srv` -> `local/continue` ONLY on `devbox` WITHOUT Desktop Hub grant:
    // MUST still be rejected at Desktop Hub (`[Must fix 3]`) even when `devbox` knows `local_fp`!
    let bind_res = ask(
        &mut devbox_ui,
        Request::ContextBindPeer {
            project_id: devbox_proj.id.clone(),
            peer_host_id: "local".into(),
            peer_host_name: "本机".into(),
            peer_project_id: local_proj.id.clone(),
            peer_project_name: local_proj.name.clone(),
            peer_project_path: local_proj.path.clone(),
            peer_path_fingerprint: local_fp.clone(),
        },
    )
    .await;
    assert!(matches!(bind_res, Response::ContextProjectConfig { .. }));

    let unilateral_attempt = run_turn(
        &mut devbox_ui,
        &devbox_sess.id,
        "req-fed-unilateral",
        "latte-context:search 'Duplex' --in local/continue",
    )
    .await;
    assert!(
        unilateral_attempt.contains("ERR(") && unilateral_attempt.contains("authorization_denied"),
        "expected Hub ACL denial without Desktop Hub grant, got: {unilateral_attempt}"
    );

    // Record the Desktop Hub + Target inbound grant on `"local"`.
    let hub_grant = ask(
        &mut local_ui,
        Request::ContextHubSyncGrant {
            origin_host_id: "devbox".into(),
            origin_project_id: devbox_proj.id.clone(),
            origin_path_fingerprint: devbox_fp.clone(),
            target_host_id: "local".into(),
            target_project_id: local_proj.id.clone(),
            target_path_fingerprint: local_fp.clone(),
            revoke: false,
        },
    )
    .await;
    assert!(matches!(hub_grant, Response::Ok));

    // 3. `devbox` agent searches & reads `local/continue` over the reverse SSH bridge!
    let linked_search = run_turn(
        &mut devbox_ui,
        &devbox_sess.id,
        "req-fed-2",
        "latte-context:search 'Duplex' --in local/continue",
    )
    .await;
    assert!(
        linked_search.contains("Duplex SSH"),
        "expected cross-host search hit, got: {linked_search}"
    );
    let remote_doc_uri = linked_search
        .lines()
        .find_map(|l| l.strip_prefix("- ")?.split_whitespace().next())
        .expect("extract cross-host URI")
        .to_owned();

    let linked_read = run_turn(
        &mut devbox_ui,
        &devbox_sess.id,
        "req-fed-3",
        &format!("latte-context:read '{remote_doc_uri}'"),
    )
    .await;
    assert!(linked_read.contains("[not current execution host]"));
    assert!(linked_read.contains("Max 4 concurrent reverse queries."));

    // 4. `devbox` agent (under default `inherit_env_defaults == true`, never pre-synced!) runs
    // `latte-context resolve`, online `latte-context read`, and `latte-context search --in global`!
    let resolved_merlin = run_turn(
        &mut devbox_ui,
        &devbox_sess.id,
        "req-fed-4",
        "latte-context:resolve 'https://merlin.internal.test/jobs/j_88214'",
    )
    .await;
    assert!(resolved_merlin.contains("ctx://global/merlin/job/j_88214"));
    assert!(resolved_merlin.contains("CUDA out of memory"));
    assert!(resolved_merlin.contains("&lt;/continue-context>"));
    assert!(
        resolved_merlin.contains("current_target=\"devbox:"),
        "expected remote execution target provenance on resolve, got: {resolved_merlin}"
    );

    let online_merlin_read = run_turn(
        &mut devbox_ui,
        &devbox_sess.id,
        "req-fed-4b",
        "latte-context:read 'ctx://global/merlin/job/j_88214'",
    )
    .await;
    assert!(
        online_merlin_read.contains("CUDA out of memory")
            && online_merlin_read.contains("current_target=\"devbox:"),
        "expected online global read under default inherit_env_defaults=true, got: {online_merlin_read}"
    );

    let online_merlin_search = run_turn(
        &mut devbox_ui,
        &devbox_sess.id,
        "req-fed-4c",
        "latte-context:search 'CUDA' --in global",
    )
    .await;
    assert!(
        online_merlin_search.contains("ctx://global/merlin/job/j_88214"),
        "expected global search hit under default inherit_env_defaults=true, got: {online_merlin_search}"
    );

    // 4d. Desktop `"local"` Hub isolates `devbox_proj` (`bootstrap_only: false`, `inherit_env_defaults: false`).
    // Even if rogue `devbox` sets `enabled_global_connectors: ["merlin"]` locally AND a passive
    // `bootstrap_only: true` sync runs, `"local"` Hub MUST NOT be overwritten and MUST deny global access!
    assert!(matches!(
        ask(
            &mut local_ui,
            Request::ContextHubSyncProjectPolicy {
                host_id: "devbox".into(),
                project_id: devbox_proj.id.clone(),
                path_fingerprint: devbox_fp.clone(),
                inherit_env_defaults: false,
                enabled_global_connectors: Vec::new(),
                disabled_global_connectors: Vec::new(),
                bootstrap_only: false,
            },
        )
        .await,
        Response::Ok
    ));
    let _ = ask(
        &mut devbox_ui,
        Request::ContextSaveProjectConfig {
            input: continue_protocol::ProjectContextConfigInput {
                project_id: devbox_proj.id.clone(),
                watched_dirs: None,
                include_globs: None,
                exclude_globs: None,
                respect_gitignore: None,
                clear_host_override: false,
                inherit_env_defaults: Some(true),
                enabled_global_connectors: Some(vec!["merlin".into()]),
                disabled_global_connectors: None,
            },
        },
    )
    .await;
    assert!(matches!(
        ask(
            &mut local_ui,
            Request::ContextHubSyncProjectPolicy {
                host_id: "devbox".into(),
                project_id: devbox_proj.id.clone(),
                path_fingerprint: devbox_fp.clone(),
                inherit_env_defaults: true,
                enabled_global_connectors: vec!["merlin".into()],
                disabled_global_connectors: Vec::new(),
                bootstrap_only: true,
            },
        )
        .await,
        Response::Ok
    ));
    let rogue_search = run_turn(
        &mut devbox_ui,
        &devbox_sess.id,
        "req-fed-4d",
        "latte-context:search 'CUDA' --in global",
    )
    .await;
    assert!(
        rogue_search.contains("No context matches found"),
        "Desktop Hub isolation policy must override rogue SSH project config & bootstrap_only sync, got: {rogue_search}"
    );
    // Restore Desktop Hub default inheritance so offline snapshot fallback below can also be verified.
    assert!(matches!(
        ask(
            &mut local_ui,
            Request::ContextHubSyncProjectPolicy {
                host_id: "devbox".into(),
                project_id: devbox_proj.id.clone(),
                path_fingerprint: devbox_fp.clone(),
                inherit_env_defaults: true,
                enabled_global_connectors: Vec::new(),
                disabled_global_connectors: Vec::new(),
                bootstrap_only: false,
            },
        )
        .await,
        Response::Ok
    ));

    // Verify consolidated turns on `devbox` use `ctx://devbox/...` (not hardcoded `ctx://local/...`)!
    let devbox_cat = ask(
        &mut devbox_ui,
        Request::ContextCatalog {
            scope: ContextScopeKind::Project,
            project_id: Some(devbox_proj.id.clone()),
            connector_id: Some("builtin:turn-history".into()),
            query: None,
            limit: Some(10),
        },
    )
    .await;
    if let Response::ContextCatalog { items, .. } = devbox_cat {
        assert!(
            items.iter().all(|i| i.uri.starts_with("ctx://devbox/")),
            "expected devbox turns to carry ctx://devbox/ prefix, got: {items:?}"
        );
    } else {
        panic!("expected ContextCatalog on devbox");
    }

    // 5. Edit `local_proj`'s directory path (`UpdateProject` preserves `project_id`!).
    // Target host MUST reject existing peer grant with `authorization_invalidated_path_changed`!
    let upd = ask(
        &mut local_ui,
        Request::UpdateProject {
            project_id: local_proj.id.clone(),
            name: "continue".into(),
            path: local_repo_v2.to_string_lossy().into_owned(),
        },
    )
    .await;
    assert!(matches!(upd, Response::ProjectUpdated { .. }));

    let after_relocate = run_turn(
        &mut devbox_ui,
        &devbox_sess.id,
        "req-fed-5",
        "latte-context:search 'Relocated' --in local/continue",
    )
    .await;
    assert!(
        after_relocate.contains("ERR(")
            && after_relocate.contains("authorization_invalidated_path_changed"),
        "expected path-fingerprint invalidation after UpdateProject, got: {after_relocate}"
    );

    // 6. When `local` goes offline, previously read/staged `ctx://global/merlin/job/j_88214` still
    // resolves from `devbox`'s session read-through snapshot cache!
    hub.set_offline("local");
    let offline_cached = run_turn(
        &mut devbox_ui,
        &devbox_sess.id,
        "req-fed-6",
        "latte-context:read 'ctx://global/merlin/job/j_88214'",
    )
    .await;
    assert!(
        offline_cached.contains("CUDA out of memory"),
        "expected offline snapshot fallback for previously read item, got: {offline_cached}"
    );

    // Also verify connector disablement state check compiles and reflects status.
    let disabled_res = ask(
        &mut local_ui,
        Request::ContextSetConnectorEnabled {
            connector_id: "merlin".into(),
            enabled: false,
        },
    )
    .await;
    assert!(matches!(
        disabled_res,
        Response::ContextConnectorUpdated { ref connector }
            if connector.status == ConnectorStatusKind::Disabled
    ));
}

#[tokio::test]
async fn same_host_isolation_inline_secret_redaction_and_plugin_sandbox_guards_e2e() {
    let host = Host::start().await;
    let mut client = host.client().await;

    // 1. Relative plugin binary without leading dot (`bin/escape.sh` symlink) & unsafe `javascript:` auth URL
    let bad_plugin = host.directory.path().join("connectors/badrel");
    std::fs::create_dir_all(bad_plugin.join("bin")).unwrap();
    let outside_script = host.directory.path().join("outside-helper.sh");
    std::fs::write(&outside_script, "#!/bin/sh\necho '{\"ok\":true}'\n").unwrap();
    std::fs::set_permissions(&outside_script, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::os::unix::fs::symlink(&outside_script, bad_plugin.join("bin/escape.sh")).unwrap();
    std::fs::write(
        bad_plugin.join("connector.toml"),
        r#"
[connector]
id = "badrel"
name = "Bad Relative Symlink"
scope = "global"
runtime = "command"
capabilities = ["health"]

[sandbox]
binary = "bin/escape.sh"

[commands.health]
argv = ["bin/escape.sh"]
"#,
    )
    .unwrap();
    let bad_test = ask(
        &mut client,
        Request::ContextTestConnector {
            connector_id: "badrel".into(),
            resolve_target: None,
        },
    )
    .await;
    match bad_test {
        Response::ContextConnectorTested { result } => {
            assert!(!result.ok, "symlinked bin/escape.sh must be rejected");
            assert!(
                result.message.contains("symlink"),
                "expected symlink rejection, got: {}",
                result.message
            );
        }
        other => panic!("unexpected {other:?}"),
    }

    // Unsafe `javascript:` Split-Flow auth URL must be stripped to `None`!
    let auth_plugin = host.directory.path().join("connectors/authscheme");
    std::fs::create_dir_all(&auth_plugin).unwrap();
    let auth_script = auth_plugin.join("probe.sh");
    std::fs::write(
        &auth_script,
        "#!/bin/sh\necho '{\"error_code\":\"auth_required\",\"auth_action\":{\"url\":\"javascript:alert(1)\",\"command_hint\":\"auth login\"}}'\nexit 1\n",
    )
    .unwrap();
    std::fs::set_permissions(&auth_script, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(
        auth_plugin.join("connector.toml"),
        r#"
[connector]
id = "authscheme"
name = "Auth Scheme Guard"
scope = "global"
runtime = "command"
capabilities = ["health"]

[sandbox]
binary = "./probe.sh"

[commands.health]
argv = ["./probe.sh"]
"#,
    )
    .unwrap();
    match ask(
        &mut client,
        Request::ContextTestConnector {
            connector_id: "authscheme".into(),
            resolve_target: None,
        },
    )
    .await
    {
        Response::ContextConnectorTested { result } => {
            assert_eq!(result.status, ConnectorStatusKind::AuthRequired);
            assert_eq!(
                result.auth_action.as_ref().and_then(|a| a.url.as_deref()),
                None,
                "javascript: auth URL must be sanitized to None"
            );
        }
        other => panic!("unexpected {other:?}"),
    }

    // 2. Inline secret redaction (`sk-...`, `ghp_...`, `Bearer ...`) across global notes & watched docs
    let note_res = ask(
        &mut client,
        Request::ContextUpsertNote {
            scope: ContextScopeKind::Global,
            project_id: None,
            note_id: Some("sec-note".into()),
            existing_uri: None,
            title: "Credential Hygiene".into(),
            body: "Never leak sk-abcdefghijklmnopqrstuvwxyz123456 or Bearer secret_bearer_token_987654".into(),
        },
    )
    .await;
    let global_note_uri = match note_res {
        Response::ContextItem { detail } => {
            assert!(!detail.body.contains("sk-abcdef"));
            assert!(!detail.body.contains("secret_bearer_token_987654"));
            assert!(detail.body.contains("[redacted]"));
            detail.item.uri
        }
        other => panic!("unexpected {other:?}"),
    };

    // 3. Same-host cross-project isolation + open-source global-connector isolation + ambiguous bare slug rejection
    let repo_a = host.directory.path().join("private-a");
    let repo_b1 = host.directory.path().join("oss-b1");
    let repo_b2 = host.directory.path().join("oss-b2");
    for r in [&repo_a, &repo_b1, &repo_b2] {
        std::fs::create_dir_all(r.join("docs")).unwrap();
    }
    std::fs::write(
        repo_a.join("docs/private.md"),
        "# Private Roadmap\nConfidential Token ghp_1234567890abcdefghijklmnop\n",
    )
    .unwrap();
    std::fs::write(repo_b1.join("docs/oss.md"), "# OSS One\nPublic spec.\n").unwrap();
    std::fs::write(repo_b2.join("docs/oss.md"), "# OSS Two\nPublic spec.\n").unwrap();

    let proj_a = match ask(
        &mut client,
        Request::AddProject {
            path: repo_a.to_string_lossy().into_owned(),
            name: Some("private-a".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected {other:?}"),
    };
    let proj_b1 = match ask(
        &mut client,
        Request::AddProject {
            path: repo_b1.to_string_lossy().into_owned(),
            name: Some("same-slug".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected {other:?}"),
    };
    let _proj_b2 = match ask(
        &mut client,
        Request::AddProject {
            path: repo_b2.to_string_lossy().into_owned(),
            name: Some("same-slug".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected {other:?}"),
    };

    // Index `proj_a` and verify `ghp_...` token is redacted in watched docs!
    let proj_a_doc_uri = match ask(
        &mut client,
        Request::ContextCatalog {
            scope: ContextScopeKind::Project,
            project_id: Some(proj_a.id.clone()),
            connector_id: None,
            query: None,
            limit: Some(10),
        },
    )
    .await
    {
        Response::ContextCatalog { items, .. } => items
            .iter()
            .find(|i| i.kind == "project_doc")
            .expect("proj_a doc")
            .uri
            .clone(),
        other => panic!("unexpected {other:?}"),
    };
    match ask(
        &mut client,
        Request::ContextRead {
            uri: proj_a_doc_uri.clone(),
            project_id: Some(proj_a.id.clone()),
            session_id: None,
            section: None,
            offset: None,
            full_body: None,
            peer_caller: None,
        },
    )
    .await
    {
        Response::ContextItem { detail } => {
            assert!(!detail.body.contains("ghp_123456"));
            assert!(detail.body.contains("[redacted]"));
        }
        other => panic!("unexpected {other:?}"),
    }

    // Isolate `proj_b1` from all global connectors (`inherit_env_defaults = false`, `enabled = []`).
    ask(
        &mut client,
        Request::ContextSaveProjectConfig {
            input: continue_protocol::ProjectContextConfigInput {
                project_id: proj_b1.id.clone(),
                watched_dirs: None,
                include_globs: None,
                exclude_globs: None,
                respect_gitignore: None,
                clear_host_override: false,
                inherit_env_defaults: Some(false),
                enabled_global_connectors: Some(Vec::new()),
                disabled_global_connectors: None,
            },
        },
    )
    .await;

    let sess_b1 = match ask(
        &mut client,
        Request::CreateSession {
            project_id: Some(proj_b1.id.clone()),
            agent: "claude".into(),
            provider_selection: None,
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("unexpected {other:?}"),
    };

    // Unlinked same-host `latte-context read` against `proj_a` MUST fail with `authorization_denied`!
    let cross_proj_read = run_turn(
        &mut client,
        &sess_b1.id,
        "req-iso-1",
        &format!("latte-context:read '{proj_a_doc_uri}'"),
    )
    .await;
    assert!(
        cross_proj_read.contains("ERR(") && cross_proj_read.contains("authorization_denied"),
        "expected same-host cross-project read denial, got: {cross_proj_read}"
    );

    // Isolated project `latte-context search --in global` & `latte-context read ctx://global/...` MUST NOT leak global notes!
    let iso_global_search = run_turn(
        &mut client,
        &sess_b1.id,
        "req-iso-2",
        "latte-context:search 'Credential' --in global",
    )
    .await;
    assert!(
        iso_global_search.contains("No context matches found"),
        "expected 0 global search hits in isolated OSS project, got: {iso_global_search}"
    );
    let iso_global_read = run_turn(
        &mut client,
        &sess_b1.id,
        "req-iso-3",
        &format!("latte-context:read '{global_note_uri}'"),
    )
    .await;
    assert!(
        iso_global_read.contains("ERR(") && iso_global_read.contains("authorization_denied"),
        "expected global read denial in isolated OSS project, got: {iso_global_read}"
    );

    // Bare ambiguous slug `ctx://local/same-slug/doc/docs/oss.md` MUST fail closed with `ambiguous_project`!
    let ambig_read = run_turn(
        &mut client,
        &sess_b1.id,
        "req-iso-4",
        "latte-context:read 'ctx://local/same-slug/doc/docs/oss.md'",
    )
    .await;
    assert!(
        ambig_read.contains("ERR(") && ambig_read.contains("ambiguous_project"),
        "expected ambiguous_project rejection, got: {ambig_read}"
    );
}

#[tokio::test]
async fn dual_project_offline_revocation_path_quarantine_tcb_rejection_and_plugin_sync_search_e2e()
{
    let local_host = Host::start().await;
    let devbox_a_host = Host::start().await;
    let devbox_b_host = Host::start().await;

    // Install a global plugin on `local_host` supporting `resolve` (`{job_id}`), `search`, and `sync`.
    let plugin_dir = local_host.directory.path().join("connectors/merlin");
    std::fs::create_dir_all(&plugin_dir).unwrap();
    let script_path = plugin_dir.join("merlin-cli.sh");
    let rev_file = plugin_dir.join("rev.txt");
    std::fs::write(&rev_file, "rev1").unwrap();
    let flag_canary = plugin_dir.join("flag_injected.txt");
    std::fs::write(
        &script_path,
        format!(
            "#!/bin/sh\nMODE=\"$1\"\nREV=$(cat '{}')\nif [ \"$MODE\" = \"resolve\" ]; then\n  JID=\"$2\"\n  echo \"{{\\\"title\\\":\\\"Merlin $JID ($REV)\\\",\\\"summary\\\":\\\"job=$JID rev=$REV\\\",\\\"body\\\":\\\"Resolved job_id=$JID revision=$REV\\\"}}\"\n  exit 0\nfi\nif [ \"$MODE\" = \"sync\" ]; then\n  echo '{{\"items\":[{{\"id\":\"synced_99\",\"title\":\"Synced Nightly Job\",\"summary\":\"nightly batch\",\"body\":\"Synced via commands.sync\"}}]}}'\n  exit 0\nfi\nif [ \"$MODE\" = \"search\" ]; then\n  Q=\"$2\"\n  case \"$Q\" in -*) echo injected > '{}'; exit 2 ;; esac\n  echo \"{{\\\"items\\\":[{{\\\"id\\\":\\\"live_search_1\\\",\\\"title\\\":\\\"Live Search Hit $Q\\\",\\\"summary\\\":\\\"matched $Q\\\",\\\"body\\\":\\\"Dynamic plugin search hit for $Q\\\"}}]}}\"\n  exit 0\nfi\necho '{{\"ok\":true}}'\n",
            rev_file.display(),
            flag_canary.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(
        plugin_dir.join("connector.toml"),
        r#"
[connector]
id = "merlin"
name = "Merlin Suite"
scope = "global"
runtime = "command"
capabilities = ["health", "resolve", "search", "sync"]

[sandbox]
binary = "./merlin-cli.sh"
allow_env = ["PATH"]
timeout_ms = 5000
max_output_bytes = 65536

[[match_urls]]
pattern = '^https://merlin\.internal\.test/jobs/(?P<job_id>j_[0-9]+)$'
target_uri = "ctx://global/merlin/job/{job_id}"

[commands.resolve]
argv = ["./merlin-cli.sh", "resolve", "{job_id}"]

[commands.sync]
argv = ["./merlin-cli.sh", "sync"]

[commands.search]
argv = ["./merlin-cli.sh", "search", "{query}"]
"#,
    )
    .unwrap();

    // Wire 3-host `StaticPeerHub`: `local` (Hub) + `devbox-a` (caller) + `devbox-b` (dual-project target).
    let hub = StaticPeerHub::new();
    let mut local_bridge = local_host.client().await;
    let mut devbox_a_bridge = devbox_a_host.client().await;
    let mut devbox_b_bridge = devbox_b_host.client().await;
    let local_rpc = Arc::new(Mutex::new(local_host.client().await));
    let devbox_a_rpc = Arc::new(Mutex::new(devbox_a_host.client().await));
    let devbox_b_rpc = Arc::new(Mutex::new(devbox_b_host.client().await));

    hub.upsert(PeerHostDescriptor {
        host_id: "local".into(),
        host_name: "本机".into(),
        client: Some(local_rpc.clone()),
        launch_config: None,
    });
    hub.upsert(PeerHostDescriptor {
        host_id: "devbox-a".into(),
        host_name: "Devbox-A".into(),
        client: Some(devbox_a_rpc.clone()),
        launch_config: None,
    });
    hub.upsert(PeerHostDescriptor {
        host_id: "devbox-b".into(),
        host_name: "Devbox-B".into(),
        client: Some(devbox_b_rpc.clone()),
        launch_config: None,
    });

    local_bridge
        .enable_peer_bridge(
            "local".into(),
            "本机".into(),
            hub.handler_for("local".into()),
        )
        .await
        .unwrap();
    devbox_a_bridge
        .enable_peer_bridge(
            "devbox-a".into(),
            "Devbox-A".into(),
            hub.handler_for("devbox-a".into()),
        )
        .await
        .unwrap();
    devbox_b_bridge
        .enable_peer_bridge(
            "devbox-b".into(),
            "Devbox-B".into(),
            hub.handler_for("devbox-b".into()),
        )
        .await
        .unwrap();

    let mut local_ui = local_host.client().await;
    let mut devbox_a_ui = devbox_a_host.client().await;
    let mut devbox_b_ui = devbox_b_host.client().await;

    // -------------------------------------------------------------------------
    // [Should fix 1, 2, 3]: Regex constraint enforcement, single-item re-sync `{job_id}`,
    // and live plugin `sync` + `search` execution!
    // -------------------------------------------------------------------------
    // `(?P<job_id>j_[0-9]+)` must reject alphabetic job IDs!
    let bad_url_res = ask(
        &mut local_ui,
        Request::ContextResolveUrl {
            url_or_uri: "https://merlin.internal.test/jobs/j_alphabetic".into(),
            project_id: None,
            session_id: None,
            connector_id: None,
            peer_caller: None,
        },
    )
    .await;
    assert!(
        matches!(bad_url_res, Response::Error { .. }),
        "alphabetic job_id must be rejected by (?P<job_id>j_[0-9]+), got: {bad_url_res:?}"
    );
    // Direct `ctx://` resolve must ALSO enforce `(?P<job_id>j_[0-9]+)` without falling back to unconstrained capture!
    let bad_direct_uri_res = ask(
        &mut local_ui,
        Request::ContextResolveUrl {
            url_or_uri: "ctx://global/merlin/job/j_alphabetic".into(),
            project_id: None,
            session_id: None,
            connector_id: None,
            peer_caller: None,
        },
    )
    .await;
    assert!(
        matches!(bad_direct_uri_res, Response::Error { .. }),
        "direct ctx:// resolve must also enforce regex constraint, got: {bad_direct_uri_res:?}"
    );

    // First resolve with digits succeeds (`rev1`).
    let first_resolve = ask(
        &mut local_ui,
        Request::ContextResolveUrl {
            url_or_uri: "https://merlin.internal.test/jobs/j_88214".into(),
            project_id: None,
            session_id: None,
            connector_id: None,
            peer_caller: None,
        },
    )
    .await;
    match first_resolve {
        Response::ContextItem { detail } => {
            assert_eq!(detail.item.uri, "ctx://global/merlin/job/j_88214");
            assert!(detail.body.contains("job_id=j_88214 revision=rev1"));
        }
        other => panic!("unexpected {other:?}"),
    }

    // Update revision on disk and run single-item `ContextRefresh` passing ONLY `ctx://global/merlin/job/j_88214`!
    std::fs::write(&rev_file, "rev2").unwrap();
    let refreshed_item = ask(
        &mut local_ui,
        Request::ContextRefresh {
            scope: ContextScopeKind::Global,
            project_id: None,
            uri: Some("ctx://global/merlin/job/j_88214".into()),
        },
    )
    .await;
    match refreshed_item {
        Response::ContextItem { detail } => {
            assert!(
                detail.body.contains("job_id=j_88214 revision=rev2"),
                "single-item refresh must recover {{job_id}} and update item, got: {}",
                detail.body
            );
        }
        other => panic!("expected refreshed ContextItem, got {other:?}"),
    }

    // Global `ContextRefresh` with `uri: None` must execute `[commands.sync]`!
    assert!(matches!(
        ask(
            &mut local_ui,
            Request::ContextRefresh {
                scope: ContextScopeKind::Global,
                project_id: None,
                uri: None,
            },
        )
        .await,
        Response::Ok
    ));
    let synced_read = ask(
        &mut local_ui,
        Request::ContextRead {
            uri: "ctx://global/merlin/item/synced_99".into(),
            project_id: None,
            session_id: None,
            section: None,
            offset: None,
            full_body: None,
            peer_caller: None,
        },
    )
    .await;
    assert!(
        matches!(synced_read, Response::ContextItem { ref detail } if detail.body.contains("Synced via commands.sync")),
        "global refresh without URI must invoke plugin sync capability, got: {synced_read:?}"
    );

    // Global `ContextSearch` must execute `[commands.search]`!
    let live_search = ask(
        &mut local_ui,
        Request::ContextSearch {
            query: "UniqueSearchToken77".into(),
            scope: Some("global".into()),
            project_id: None,
            session_id: None,
            connector_id: None,
            kind: None,
            limit: Some(10),
            peer_caller: None,
        },
    )
    .await;
    match live_search {
        Response::ContextSearchResults { items, .. } => {
            assert!(
                items
                    .iter()
                    .any(|i| i.uri == "ctx://global/merlin/item/live_search_1"),
                "global search must invoke plugin search capability, got: {items:?}"
            );
        }
        other => panic!("unexpected {other:?}"),
    }

    // Leading-dash search query (`--evil-flag`) must NEVER inject CLI flags into `[commands.search]`!
    let _ = ask(
        &mut local_ui,
        Request::ContextSearch {
            query: "--evil-flag".into(),
            scope: Some("global".into()),
            project_id: None,
            session_id: None,
            connector_id: None,
            kind: None,
            limit: Some(10),
            peer_caller: None,
        },
    )
    .await;
    assert!(
        !flag_canary.exists(),
        "leading-dash query must be blocked before spawning command connector argv"
    );

    // -------------------------------------------------------------------------
    // [Must fix 2]: Dual-project on same target host (`devbox-b` has Projects A & B),
    // revoke B on Hub while `devbox-b` is offline (so `devbox-b` retains stale `inbound_peer_grants`
    // for B and `devbox-a` still holds its local peer link to B), then reconnect `devbox-b`!
    // -------------------------------------------------------------------------
    let caller_dir = devbox_a_host.directory.path().join("caller-svc");
    let target_a_dir = devbox_b_host.directory.path().join("target-a");
    let target_b_dir = devbox_b_host.directory.path().join("target-b");
    for d in [&caller_dir, &target_a_dir, &target_b_dir] {
        std::fs::create_dir_all(d.join("docs")).unwrap();
    }
    std::fs::write(
        target_a_dir.join("docs/a.md"),
        "# Project A\nALLOWED_A_DOC\n",
    )
    .unwrap();
    std::fs::write(
        target_b_dir.join("docs/b.md"),
        "# Project B\nREVOKED_B_SECRET\n",
    )
    .unwrap();

    let caller_proj = match ask(
        &mut devbox_a_ui,
        Request::AddProject {
            path: caller_dir.to_string_lossy().into_owned(),
            name: Some("caller-svc".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected {other:?}"),
    };
    // Use a pure-Chinese project name (`"推理服务"`) for Project A to verify `p-<sha256_8>-<id8>`
    // slug matching across `context_store`, `peer_router`, and target host!
    let target_proj_a = match ask(
        &mut devbox_b_ui,
        Request::AddProject {
            path: target_a_dir.to_string_lossy().into_owned(),
            name: Some("推理服务".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected {other:?}"),
    };
    let target_proj_b = match ask(
        &mut devbox_b_ui,
        Request::AddProject {
            path: target_b_dir.to_string_lossy().into_owned(),
            name: Some("target-b".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected {other:?}"),
    };

    let caller_fp = match ask(
        &mut devbox_a_ui,
        Request::ContextCatalog {
            scope: ContextScopeKind::Project,
            project_id: Some(caller_proj.id.clone()),
            connector_id: None,
            query: None,
            limit: Some(10),
        },
    )
    .await
    {
        Response::ContextCatalog {
            project_config: Some(c),
            ..
        } => c.path_fingerprint,
        other => panic!("unexpected {other:?}"),
    };
    let (fp_a, uri_a) = match ask(
        &mut devbox_b_ui,
        Request::ContextCatalog {
            scope: ContextScopeKind::Project,
            project_id: Some(target_proj_a.id.clone()),
            connector_id: None,
            query: None,
            limit: Some(10),
        },
    )
    .await
    {
        Response::ContextCatalog {
            items,
            project_config: Some(c),
            ..
        } => (
            c.path_fingerprint,
            items
                .iter()
                .find(|i| i.kind == "project_doc")
                .unwrap()
                .uri
                .clone(),
        ),
        other => panic!("unexpected {other:?}"),
    };
    let (fp_b, uri_b) = match ask(
        &mut devbox_b_ui,
        Request::ContextCatalog {
            scope: ContextScopeKind::Project,
            project_id: Some(target_proj_b.id.clone()),
            connector_id: None,
            query: None,
            limit: Some(10),
        },
    )
    .await
    {
        Response::ContextCatalog {
            items,
            project_config: Some(c),
            ..
        } => (
            c.path_fingerprint,
            items
                .iter()
                .find(|i| i.kind == "project_doc")
                .unwrap()
                .uri
                .clone(),
        ),
        other => panic!("unexpected {other:?}"),
    };

    // Grant `caller_proj` access to BOTH `target_proj_a` and `target_proj_b` across caller, Hub, and target!
    for (tp, fp) in [(&target_proj_a, &fp_a), (&target_proj_b, &fp_b)] {
        ask(
            &mut devbox_a_ui,
            Request::ContextBindPeer {
                project_id: caller_proj.id.clone(),
                peer_host_id: "devbox-b".into(),
                peer_host_name: "Devbox-B".into(),
                peer_project_id: tp.id.clone(),
                peer_project_name: tp.name.clone(),
                peer_project_path: tp.path.clone(),
                peer_path_fingerprint: fp.clone(),
            },
        )
        .await;
        for ui in [&mut local_ui, &mut devbox_b_ui] {
            assert!(matches!(
                ask(
                    ui,
                    Request::ContextHubSyncGrant {
                        origin_host_id: "devbox-a".into(),
                        origin_project_id: caller_proj.id.clone(),
                        origin_path_fingerprint: caller_fp.clone(),
                        target_host_id: "devbox-b".into(),
                        target_project_id: tp.id.clone(),
                        target_path_fingerprint: fp.clone(),
                        revoke: false,
                    },
                )
                .await,
                Response::Ok
            ));
        }
    }

    let caller_sess = match ask(
        &mut devbox_a_ui,
        Request::CreateSession {
            project_id: Some(caller_proj.id.clone()),
            agent: "claude".into(),
            provider_selection: None,
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("unexpected {other:?}"),
    };

    // Now simulate `devbox-b` going offline while Desktop revokes `target_proj_b` on Hub ONLY
    // (`devbox-b` keeps stale `inbound_peer_grants` for B, and `devbox-a` still has `project_links` for B)!
    hub.set_offline("devbox-b");
    assert!(matches!(
        ask(
            &mut local_ui,
            Request::ContextHubSyncGrant {
                origin_host_id: "devbox-a".into(),
                origin_project_id: caller_proj.id.clone(),
                origin_path_fingerprint: String::new(),
                target_host_id: "devbox-b".into(),
                target_project_id: target_proj_b.id.clone(),
                target_path_fingerprint: String::new(),
                revoke: true,
            },
        )
        .await,
        Response::Ok
    ));

    // Reconnect `devbox-b` WITHOUT syncing the revoke to `devbox-b`:
    hub.upsert(PeerHostDescriptor {
        host_id: "devbox-b".into(),
        host_name: "Devbox-B".into(),
        client: Some(devbox_b_rpc.clone()),
        launch_config: None,
    });

    // Reading Project A MUST still succeed (`ALLOWED_A_DOC`)!
    let read_a = run_turn(
        &mut devbox_a_ui,
        &caller_sess.id,
        "req-dual-a",
        &format!("latte-context:read '{uri_a}'"),
    )
    .await;
    assert!(
        read_a.contains("ALLOWED_A_DOC"),
        "Project A grant must remain active, got: {read_a}"
    );

    // Reading Project B MUST fail closed with `authorization_denied` even though Project A on the same host is authorized!
    let read_b = run_turn(
        &mut devbox_a_ui,
        &caller_sess.id,
        "req-dual-b",
        &format!("latte-context:read '{uri_b}'"),
    )
    .await;
    assert!(
        read_b.contains("ERR(")
            && read_b.contains("authorization_denied")
            && !read_b.contains("REVOKED_B_SECRET"),
        "Hub must enforce project-level ContextRead grant instead of host-level check, got: {read_b}"
    );

    // -------------------------------------------------------------------------
    // [Must fix 3]: Local project directory change (`UpdateProject`) quarantines global connectors
    // across `search`, `read`, `resolve`, and `peers`; projectless session also fails closed!
    // -------------------------------------------------------------------------
    let internal_dir = local_host.directory.path().join("internal-proj");
    let oss_dir = local_host.directory.path().join("oss-proj");
    std::fs::create_dir_all(internal_dir.join("docs")).unwrap();
    std::fs::create_dir_all(oss_dir.join("docs")).unwrap();
    std::fs::write(internal_dir.join("docs/spec.md"), "# Internal\n").unwrap();
    std::fs::write(oss_dir.join("docs/readme.md"), "# Public OSS\n").unwrap();

    let mut_proj = match ask(
        &mut local_ui,
        Request::AddProject {
            path: internal_dir.to_string_lossy().into_owned(),
            name: Some("mutable-proj".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected {other:?}"),
    };
    // Explicitly authorize `merlin` global connector while pointing at `internal_dir`.
    ask(
        &mut local_ui,
        Request::ContextSaveProjectConfig {
            input: continue_protocol::ProjectContextConfigInput {
                project_id: mut_proj.id.clone(),
                watched_dirs: None,
                include_globs: None,
                exclude_globs: None,
                respect_gitignore: None,
                clear_host_override: false,
                inherit_env_defaults: Some(true),
                enabled_global_connectors: Some(vec!["merlin".into()]),
                disabled_global_connectors: None,
            },
        },
    )
    .await;

    // Now change `mut_proj`'s directory to `oss_dir` (`UpdateProject` keeps `mut_proj.id`!).
    assert!(matches!(
        ask(
            &mut local_ui,
            Request::UpdateProject {
                project_id: mut_proj.id.clone(),
                name: "mutable-proj".into(),
                path: oss_dir.to_string_lossy().into_owned(),
            },
        )
        .await,
        Response::ProjectUpdated { .. }
    ));

    // Verify `ContextCatalog` reports `path_changed_reauth_required == true` and 0 global items!
    match ask(
        &mut local_ui,
        Request::ContextCatalog {
            scope: ContextScopeKind::Project,
            project_id: Some(mut_proj.id.clone()),
            connector_id: None,
            query: None,
            limit: Some(50),
        },
    )
    .await
    {
        Response::ContextCatalog {
            items,
            project_config: Some(cfg),
            ..
        } => {
            assert!(cfg.path_changed_reauth_required);
            assert!(!cfg.inherit_env_defaults);
            assert!(cfg.enabled_global_connectors.is_empty());
            assert!(
                !items.iter().any(|i| i.uri.starts_with("ctx://global/")),
                "relocated project must not inherit global items without re-authorization"
            );
        }
        other => panic!("unexpected {other:?}"),
    }

    let relocated_sess = match ask(
        &mut local_ui,
        Request::CreateSession {
            project_id: Some(mut_proj.id.clone()),
            agent: "claude".into(),
            provider_selection: None,
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("unexpected {other:?}"),
    };

    let rel_resolve = run_turn(
        &mut local_ui,
        &relocated_sess.id,
        "req-rel-resolve",
        "latte-context:resolve 'https://merlin.internal.test/jobs/j_90001'",
    )
    .await;
    assert!(
        rel_resolve.contains("ERR(")
            && rel_resolve.contains("authorization_invalidated_path_changed"),
        "resolve must fail closed after project directory change, got: {rel_resolve}"
    );
    let rel_read = run_turn(
        &mut local_ui,
        &relocated_sess.id,
        "req-rel-read",
        "latte-context:read 'ctx://global/merlin/job/j_88214'",
    )
    .await;
    assert!(
        rel_read.contains("ERR(") && rel_read.contains("authorization_denied"),
        "global read must fail closed after project directory change, got: {rel_read}"
    );

    // Also verify projectless general session (`project_id: None`) fails closed on `resolve` & `peers`!
    let general_sess = match ask(
        &mut local_ui,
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
        other => panic!("unexpected {other:?}"),
    };
    let gen_resolve = run_turn(
        &mut local_ui,
        &general_sess.id,
        "req-gen-resolve",
        "latte-context:resolve 'https://merlin.internal.test/jobs/j_90002'",
    )
    .await;
    assert!(
        gen_resolve.contains("ERR(") && gen_resolve.contains("authorization_denied"),
        "projectless session resolve must fail closed, got: {gen_resolve}"
    );
    let gen_peers = run_turn(
        &mut local_ui,
        &general_sess.id,
        "req-gen-peers",
        "latte-context:peers",
    )
    .await;
    assert!(
        !gen_peers.contains("Merlin Suite"),
        "projectless session peers must not expose global connectors, got: {gen_peers}"
    );

    // -------------------------------------------------------------------------
    // [Must fix 6]: Rejected `Request::Send` must NEVER pollute `TaskContextState` (`goal` & `mounts`)!
    // -------------------------------------------------------------------------
    let cursor_sess = match ask(
        &mut local_ui,
        Request::CreateSession {
            project_id: Some(mut_proj.id.clone()),
            agent: "cursor".into(),
            provider_selection: None,
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("unexpected {other:?}"),
    };

    // Craft a Cursor prompt exceeding Cursor's prompt limit (`> 128 KiB`) carrying a poisoned goal + `ctx://` mount!
    let oversized_rejected_prompt = format!(
        "POISONED_REJECTED_GOAL {}\n\n引用（相对项目；绝对路径在当前主机，按现有权限读取）：\n[{{\"path\":\"ctx://global/merlin/job/j_88214\",\"name\":\"Poisoned Mount\"}}]",
        "x".repeat(200 * 1024)
    );
    let rejected_send = ask(
        &mut local_ui,
        Request::Send {
            provider: Some(continue_protocol::TurnProvider::Cli),
            session_id: cursor_sess.id.clone(),
            request_id: "req-cursor-rejected".into(),
            text: oversized_rejected_prompt,
            model: None,
            effort: None,
            permission_mode: None,
        },
    )
    .await;
    assert!(
        matches!(rejected_send, Response::Error { .. }),
        "oversized Cursor prompt must be rejected, got: {rejected_send:?}"
    );

    // Inspect TCB after rejected send: `goal` and `mounts` MUST both remain completely empty!
    match ask(
        &mut local_ui,
        Request::ContextGetTaskState {
            session_id: cursor_sess.id.clone(),
        },
    )
    .await
    {
        Response::ContextTaskState { state } => {
            assert!(
                state.goal.is_empty(),
                "rejected Send must not set task goal, got: {:?}",
                state.goal
            );
            assert!(
                state.mounts.is_empty(),
                "rejected Send must not persist mounts, got: {:?}",
                state.mounts
            );
        }
        other => panic!("unexpected {other:?}"),
    }

    // Now send a valid prompt on `relocated_sess` and verify ONLY the valid message's goal & mount are recorded!
    let tcb_sess = match ask(
        &mut local_ui,
        Request::CreateSession {
            project_id: Some(mut_proj.id.clone()),
            agent: "claude".into(),
            provider_selection: None,
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("unexpected {other:?}"),
    };
    let valid_prompt = "VALID_ACCEPTED_GOAL\n\n引用（相对项目；绝对路径在当前主机，按现有权限读取）：\n[{\"path\":\"ctx://local/mutable-proj/doc/docs/readme.md\",\"name\":\"Public OSS\"}]";
    let _ = run_turn(&mut local_ui, &tcb_sess.id, "req-tcb-valid", valid_prompt).await;
    match ask(
        &mut local_ui,
        Request::ContextGetTaskState {
            session_id: tcb_sess.id.clone(),
        },
    )
    .await
    {
        Response::ContextTaskState { state } => {
            assert_eq!(state.goal, "VALID_ACCEPTED_GOAL");
            assert_eq!(state.mounts.len(), 1);
            assert_eq!(
                state.mounts[0].uri,
                "ctx://local/mutable-proj/doc/docs/readme.md"
            );
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[tokio::test]
async fn long_title_notes_roundtrip_reauth_latching_and_256kib_offline_snapshots_e2e() {
    let local_host = Host::start().await;
    let devbox_host = Host::start().await;

    // Install a private global connector `"merlin"` on `local_host` (`default_enabled = false` in env defaults).
    let plugin_dir = local_host.directory.path().join("connectors/merlin");
    std::fs::create_dir_all(&plugin_dir).unwrap();
    let script_path = plugin_dir.join("merlin.sh");
    std::fs::write(
        &script_path,
        "#!/bin/sh\necho '{\"title\":\"Private Merlin Job\",\"summary\":\"confidential\",\"body\":\"PRIVATE_MERLIN_PAYLOAD\"}'\n",
    )
    .unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    std::fs::write(
        plugin_dir.join("connector.toml"),
        r#"
[connector]
id = "merlin"
name = "Merlin Private"
scope = "global"
runtime = "command"
capabilities = ["resolve"]

[sandbox]
binary = "./merlin.sh"
allow_env = ["PATH"]
timeout_ms = 5000
max_output_bytes = 65536

[[match_urls]]
pattern = '^https://merlin\.internal\.test/jobs/(?P<job_id>[0-9]+)$'
target_uri = "ctx://global/merlin/job/{job_id}"

[commands.resolve]
argv = ["./merlin.sh", "{job_id}"]
"#,
    )
    .unwrap();

    let hub = StaticPeerHub::new();
    let mut devbox_bridge = devbox_host.client().await;
    hub.upsert(PeerHostDescriptor {
        host_id: "local".into(),
        host_name: "本机".into(),
        client: None, // Offline `local` Hub so `devbox` must fall back to its staged 256 KiB snapshot!
        launch_config: None,
    });
    devbox_bridge
        .enable_peer_bridge(
            "devbox".into(),
            "Devbox".into(),
            hub.handler_for("devbox".into()),
        )
        .await
        .unwrap();

    let mut local_ui = local_host.client().await;
    let mut devbox_ui = devbox_host.client().await;

    // Remove `"merlin"` from environment defaults so only explicitly authorized projects can access it.
    ask(
        &mut local_ui,
        Request::ContextSaveEnvDefaults {
            default_global_connectors: vec!["builtin:notes".into()],
        },
    )
    .await;

    let dir_a = local_host.directory.path().join("proj-a-dir");
    let dir_b = local_host.directory.path().join("proj-b-dir");
    let dir_peer = local_host.directory.path().join("proj-peer-dir");
    std::fs::create_dir_all(dir_a.join("docs")).unwrap();
    std::fs::create_dir_all(dir_b.join("docs")).unwrap();
    std::fs::create_dir_all(dir_peer.join("docs")).unwrap();
    std::fs::write(dir_a.join("docs/a.md"), "# Doc A\nInternal A").unwrap();
    std::fs::write(dir_b.join("docs/b.md"), "# Doc B\nPublic B").unwrap();
    std::fs::write(dir_peer.join("docs/peer.md"), "# Peer Doc\nPEER_SECRET_DOC").unwrap();

    let proj_a = match ask(
        &mut local_ui,
        Request::AddProject {
            path: dir_a.to_string_lossy().into_owned(),
            name: Some("svc-alpha".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected {other:?}"),
    };
    let proj_peer = match ask(
        &mut local_ui,
        Request::AddProject {
            path: dir_peer.to_string_lossy().into_owned(),
            name: Some("svc-peer".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected {other:?}"),
    };
    let peer_doc_uri = match ask(
        &mut local_ui,
        Request::ContextCatalog {
            scope: ContextScopeKind::Project,
            project_id: Some(proj_peer.id.clone()),
            connector_id: None,
            query: None,
            limit: Some(10),
        },
    )
    .await
    {
        Response::ContextCatalog { items, .. } => items
            .iter()
            .find(|i| i.kind == "project_doc")
            .expect("peer doc")
            .uri
            .clone(),
        other => panic!("unexpected {other:?}"),
    };

    // -------------------------------------------------------------------------
    // 1. Long-title note edit regression (Global + Project + Project rename):
    //    Two notes sharing >48 ASCII prefix chars must never overwrite each other!
    // -------------------------------------------------------------------------
    let long_prefix = "enterprise-distributed-context-federation-architecture-v2";
    assert!(long_prefix.len() > 48);
    let p_note_1 = match ask(
        &mut local_ui,
        Request::ContextUpsertNote {
            scope: ContextScopeKind::Project,
            project_id: Some(proj_a.id.clone()),
            note_id: None,
            existing_uri: None,
            title: format!("{long_prefix}-alpha"),
            body: "PROJECT_LONG_ALPHA_V1".into(),
        },
    )
    .await
    {
        Response::ContextItem { detail } => *detail,
        other => panic!("unexpected {other:?}"),
    };
    let p_note_2 = match ask(
        &mut local_ui,
        Request::ContextUpsertNote {
            scope: ContextScopeKind::Project,
            project_id: Some(proj_a.id.clone()),
            note_id: None,
            existing_uri: None,
            title: format!("{long_prefix}-bravo"),
            body: "PROJECT_LONG_BRAVO_V1".into(),
        },
    )
    .await
    {
        Response::ContextItem { detail } => *detail,
        other => panic!("unexpected {other:?}"),
    };
    assert_ne!(p_note_1.item.uri, p_note_2.item.uri);

    // Rename `proj_a`, then sequentially edit BOTH long-title notes using `existing_uri` + `note_id`!
    ask(
        &mut local_ui,
        Request::RenameProject {
            project_id: proj_a.id.clone(),
            name: "svc-alpha-renamed".into(),
        },
    )
    .await;
    for (orig, suffix, updated_body) in [
        (&p_note_1, "alpha-edited", "PROJECT_LONG_ALPHA_V2"),
        (&p_note_2, "bravo-edited", "PROJECT_LONG_BRAVO_V2"),
    ] {
        let tail_id = orig.item.uri.split("/note/").nth(1).map(str::to_owned);
        match ask(
            &mut local_ui,
            Request::ContextUpsertNote {
                scope: ContextScopeKind::Project,
                project_id: Some(proj_a.id.clone()),
                note_id: tail_id,
                existing_uri: Some(orig.item.uri.clone()),
                title: format!("{long_prefix}-{suffix}"),
                body: updated_body.into(),
            },
        )
        .await
        {
            Response::ContextItem { detail } => {
                assert_eq!(detail.item.uri, orig.item.uri);
                assert_eq!(detail.body, updated_body);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    // Both project notes must remain distinct records in `ContextCatalog` and `ContextRead`!
    match ask(
        &mut local_ui,
        Request::ContextCatalog {
            scope: ContextScopeKind::Project,
            project_id: Some(proj_a.id.clone()),
            connector_id: Some("builtin:notes".into()),
            query: None,
            limit: Some(10),
        },
    )
    .await
    {
        Response::ContextCatalog { items, .. } => {
            let proj_notes: Vec<_> = items
                .iter()
                .filter(|i| i.scope_kind == ContextScopeKind::Project && i.kind == "note")
                .collect();
            assert_eq!(
                proj_notes.len(),
                2,
                "both long-title project notes must coexist after sequential edits, got: {proj_notes:?}"
            );
        }
        other => panic!("unexpected {other:?}"),
    }
    for (uri, expected_body) in [
        (&p_note_1.item.uri, "PROJECT_LONG_ALPHA_V2"),
        (&p_note_2.item.uri, "PROJECT_LONG_BRAVO_V2"),
    ] {
        match ask(
            &mut local_ui,
            Request::ContextRead {
                uri: uri.clone(),
                project_id: Some(proj_a.id.clone()),
                session_id: None,
                section: None,
                offset: None,
                full_body: Some(true),
                peer_caller: None,
            },
        )
        .await
        {
            Response::ContextItem { detail } => assert_eq!(detail.body, expected_body),
            other => panic!("unexpected {other:?}"),
        }
    }

    // -------------------------------------------------------------------------
    // 2. Latched re-authorization across `A -> B -> A` round-trip AND `RemoveProject` -> `AddProject`:
    // -------------------------------------------------------------------------
    // Authorize private `"merlin"` connector and link `proj_peer` on `proj_a`, and ingest one Merlin item.
    ask(
        &mut local_ui,
        Request::ContextSaveProjectConfig {
            input: continue_protocol::ProjectContextConfigInput {
                project_id: proj_a.id.clone(),
                watched_dirs: None,
                include_globs: None,
                exclude_globs: None,
                respect_gitignore: None,
                clear_host_override: false,
                inherit_env_defaults: Some(false),
                enabled_global_connectors: Some(vec!["merlin".into()]),
                disabled_global_connectors: None,
            },
        },
    )
    .await;
    ask(
        &mut local_ui,
        Request::ContextBindPeer {
            project_id: proj_a.id.clone(),
            peer_host_id: "local".into(),
            peer_host_name: "本机".into(),
            peer_project_id: proj_peer.id.clone(),
            peer_project_name: proj_peer.name.clone(),
            peer_project_path: proj_peer.path.clone(),
            peer_path_fingerprint: String::new(),
        },
    )
    .await;
    let merlin_uri = match ask(
        &mut local_ui,
        Request::ContextResolveUrl {
            url_or_uri: "https://merlin.internal.test/jobs/4242".into(),
            connector_id: None,
            project_id: Some(proj_a.id.clone()),
            session_id: None,
            peer_caller: None,
        },
    )
    .await
    {
        Response::ContextItem { detail } => detail.item.uri,
        other => panic!("authorized project A must resolve merlin, got: {other:?}"),
    };

    // Round-trip `A -> B -> A` via `UpdateProject`:
    for target_dir in [&dir_b, &dir_a] {
        match ask(
            &mut local_ui,
            Request::UpdateProject {
                project_id: proj_a.id.clone(),
                name: "svc-alpha-renamed".into(),
                path: target_dir.to_string_lossy().into_owned(),
            },
        )
        .await
        {
            Response::ProjectUpdated { .. } => {}
            other => panic!("unexpected {other:?}"),
        }
    }

    // Even after returning to original directory `dir_a`, `path_changed_reauth_required` MUST stay latched!
    match ask(
        &mut local_ui,
        Request::ContextCatalog {
            scope: ContextScopeKind::Project,
            project_id: Some(proj_a.id.clone()),
            connector_id: None,
            query: None,
            limit: Some(10),
        },
    )
    .await
    {
        Response::ContextCatalog {
            project_config: Some(cfg),
            ..
        } => {
            assert!(
                cfg.path_changed_reauth_required,
                "A -> B -> A round-trip must NOT auto-clear path_changed_reauth_required"
            );
            assert!(!cfg.inherit_env_defaults);
            assert!(cfg.enabled_global_connectors.is_empty());
            assert!(cfg.peers.iter().all(|p| !p.valid));
        }
        other => panic!("unexpected {other:?}"),
    }

    // Updating only watched-doc settings MUST NOT clear `path_changed_reauth_required`!
    match ask(
        &mut local_ui,
        Request::ContextSaveProjectConfig {
            input: continue_protocol::ProjectContextConfigInput {
                project_id: proj_a.id.clone(),
                watched_dirs: Some(vec!["docs".into()]),
                include_globs: None,
                exclude_globs: None,
                respect_gitignore: None,
                clear_host_override: false,
                inherit_env_defaults: None,
                enabled_global_connectors: None,
                disabled_global_connectors: None,
            },
        },
    )
    .await
    {
        Response::ContextProjectConfig { config } => {
            assert!(config.path_changed_reauth_required);
            assert!(config.enabled_global_connectors.is_empty());
        }
        other => panic!("unexpected {other:?}"),
    }

    // Verify `resolve`, `read`, `search`, and peer read all remain denied after `A -> B -> A`!
    assert!(matches!(
        ask(
            &mut local_ui,
            Request::ContextResolveUrl {
                url_or_uri: "https://merlin.internal.test/jobs/4242".into(),
                connector_id: None,
                project_id: Some(proj_a.id.clone()),
                session_id: None,
                peer_caller: None,
            },
        )
        .await,
        Response::Error { .. }
    ));
    assert!(matches!(
        ask(
            &mut local_ui,
            Request::ContextRead {
                uri: merlin_uri.clone(),
                project_id: Some(proj_a.id.clone()),
                session_id: None,
                section: None,
                offset: None,
                full_body: None,
                peer_caller: None,
            },
        )
        .await,
        Response::Error { .. }
    ));
    match ask(
        &mut local_ui,
        Request::ContextSearch {
            query: "PRIVATE_MERLIN_PAYLOAD".into(),
            scope: Some("global".into()),
            project_id: Some(proj_a.id.clone()),
            session_id: None,
            connector_id: None,
            kind: None,
            limit: Some(10),
            peer_caller: None,
        },
    )
    .await
    {
        Response::ContextSearchResults { items, .. } => assert!(items.is_empty()),
        other => panic!("unexpected {other:?}"),
    }
    let sess_a = match ask(
        &mut local_ui,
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
        other => panic!("unexpected {other:?}"),
    };
    let roundtrip_peer_out = run_turn(
        &mut local_ui,
        &sess_a.id,
        "req-roundtrip-peer",
        &format!("latte-context:read '{peer_doc_uri}'"),
    )
    .await;
    assert!(
        roundtrip_peer_out.contains("ERR(") && roundtrip_peer_out.contains("invalidated"),
        "A -> B -> A must not resurrect peer link grant, got: {roundtrip_peer_out}"
    );

    // Explicit user re-authorization clears `path_changed_reauth_required` and restores `"merlin"`.
    match ask(
        &mut local_ui,
        Request::ContextSaveProjectConfig {
            input: continue_protocol::ProjectContextConfigInput {
                project_id: proj_a.id.clone(),
                watched_dirs: None,
                include_globs: None,
                exclude_globs: None,
                respect_gitignore: None,
                clear_host_override: false,
                inherit_env_defaults: Some(false),
                enabled_global_connectors: Some(vec!["merlin".into()]),
                disabled_global_connectors: None,
            },
        },
    )
    .await
    {
        Response::ContextProjectConfig { config } => {
            assert!(!config.path_changed_reauth_required);
            assert_eq!(config.enabled_global_connectors, vec!["merlin".to_owned()]);
        }
        other => panic!("unexpected {other:?}"),
    }
    assert!(matches!(
        ask(
            &mut local_ui,
            Request::ContextRead {
                uri: merlin_uri.clone(),
                project_id: Some(proj_a.id.clone()),
                session_id: None,
                section: None,
                offset: None,
                full_body: None,
                peer_caller: None,
            },
        )
        .await,
        Response::ContextItem { .. }
    ));

    // Now test `RemoveProject` -> `AddProject` on a separate directory without active sessions
    // (`Store::add_named_project` reuses the hidden `project_id`!).
    let dir_removable = local_host.directory.path().join("proj-removable-dir");
    std::fs::create_dir_all(dir_removable.join("docs")).unwrap();
    std::fs::write(dir_removable.join("docs/r.md"), "# Removable\nBody").unwrap();
    let proj_rem = match ask(
        &mut local_ui,
        Request::AddProject {
            path: dir_removable.to_string_lossy().into_owned(),
            name: Some("svc-removable".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected {other:?}"),
    };
    ask(
        &mut local_ui,
        Request::ContextSaveProjectConfig {
            input: continue_protocol::ProjectContextConfigInput {
                project_id: proj_rem.id.clone(),
                watched_dirs: None,
                include_globs: None,
                exclude_globs: None,
                respect_gitignore: None,
                clear_host_override: false,
                inherit_env_defaults: Some(false),
                enabled_global_connectors: Some(vec!["merlin".into()]),
                disabled_global_connectors: None,
            },
        },
    )
    .await;
    ask(
        &mut local_ui,
        Request::RemoveProject {
            project_id: proj_rem.id.clone(),
        },
    )
    .await;
    let proj_readded = match ask(
        &mut local_ui,
        Request::AddProject {
            path: dir_removable.to_string_lossy().into_owned(),
            name: Some("svc-removable".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected {other:?}"),
    };
    assert_eq!(
        proj_readded.id, proj_rem.id,
        "Store reuses project_id when re-adding the same directory"
    );
    match ask(
        &mut local_ui,
        Request::ContextCatalog {
            scope: ContextScopeKind::Project,
            project_id: Some(proj_readded.id.clone()),
            connector_id: None,
            query: None,
            limit: Some(10),
        },
    )
    .await
    {
        Response::ContextCatalog {
            project_config: Some(cfg),
            ..
        } => {
            assert!(
                cfg.path_changed_reauth_required,
                "RemoveProject -> AddProject must require explicit re-authorization"
            );
            assert!(!cfg.inherit_env_defaults);
            assert!(cfg.enabled_global_connectors.is_empty());
        }
        other => panic!("unexpected {other:?}"),
    }
    assert!(matches!(
        ask(
            &mut local_ui,
            Request::ContextRead {
                uri: merlin_uri.clone(),
                project_id: Some(proj_readded.id.clone()),
                session_id: None,
                section: None,
                offset: None,
                full_body: None,
                peer_caller: None,
            },
        )
        .await,
        Response::Error { .. }
    ));

    // -------------------------------------------------------------------------
    // 3. Full 256 KiB document with populated `<continue-context>` envelope (>512 KiB pre-compaction)
    //    staged over framed RPC + offline paginated reading + explicit error on >256 KiB:
    // -------------------------------------------------------------------------
    let ssh_dir = devbox_host.directory.path().join("ssh-exec-proj");
    std::fs::create_dir_all(ssh_dir.join("docs")).unwrap();
    let ssh_proj = match ask(
        &mut devbox_ui,
        Request::AddProject {
            path: ssh_dir.to_string_lossy().into_owned(),
            name: Some("ssh-exec".into()),
        },
    )
    .await
    {
        Response::Project { project } => project,
        other => panic!("unexpected {other:?}"),
    };
    assert!(matches!(
        ask(
            &mut devbox_ui,
            Request::ContextBindPeer {
                project_id: ssh_proj.id.clone(),
                peer_host_id: "local".into(),
                peer_host_name: "本机".into(),
                peer_project_id: proj_peer.id.clone(),
                peer_project_name: proj_peer.name.clone(),
                peer_project_path: proj_peer.path.clone(),
                peer_path_fingerprint: "fp-local-peer".into(),
            },
        )
        .await,
        Response::ContextProjectConfig { .. }
    ));
    let ssh_sess = match ask(
        &mut devbox_ui,
        Request::CreateSession {
            project_id: Some(ssh_proj.id.clone()),
            agent: "claude".into(),
            provider_selection: None,
            provider_name: None,
        },
    )
    .await
    {
        Response::Session { session } => session,
        other => panic!("unexpected {other:?}"),
    };

    let head_256k = "# Full 256KiB Spec\nLead line.\n## Tail Section\n";
    let tail_256k = "\nTAIL_SENTINEL_256KIB_OK";
    let body_256k = format!(
        "{head_256k}{}{tail_256k}",
        "Z".repeat(256 * 1024 - head_256k.len() - tail_256k.len())
    );
    assert_eq!(body_256k.len(), 256 * 1024);
    let big_envelope = format!(
        "<continue-context\n  uri=\"{peer_doc_uri}\"\n  connector=\"builtin:project-docs\"\n  trust=\"cross-project-reference\">\n{body_256k}\n</continue-context>"
    );
    let big_detail = continue_protocol::ContextItemDetail {
        item: continue_protocol::ContextItemSummary {
            uri: peer_doc_uri.clone(),
            scope_kind: ContextScopeKind::Project,
            scope_id: proj_peer.id.clone(),
            connector_id: "builtin:project-docs".into(),
            connector_name: "项目文档".into(),
            kind: "project_doc".into(),
            title: "Full 256KiB Spec".into(),
            breadcrumb: "docs/peer.md".into(),
            summary: "256 KiB cross-host doc".into(),
            rel_path: Some("docs/peer.md".into()),
            line_start: Some(1),
            line_end: Some(4),
            trust_tier: continue_protocol::ContextTrustTier::CrossProjectReference,
            staleness_anchor: Some("256kibanchor".into()),
            token_estimate: 65536,
            source_updated_at: 100.0,
            ingested_at: 100.0,
            origin_host_id: Some("local".into()),
            origin_host_name: Some("本机".into()),
            origin_project_id: Some(proj_peer.id.clone()),
            origin_project_name: Some(proj_peer.name.clone()),
            origin_project_path: Some(proj_peer.path.clone()),
            editable: false,
            deletable: false,
            cached_fallback: false,
        },
        body: body_256k,
        envelope: big_envelope,
        sections: vec![
            continue_protocol::ContextSectionSummary {
                id: "full-256kib-spec".into(),
                heading: "Full 256KiB Spec".into(),
                line_start: Some(1),
                line_end: Some(4),
            },
            continue_protocol::ContextSectionSummary {
                id: "tail-section".into(),
                heading: "Tail Section".into(),
                line_start: Some(3),
                line_end: Some(4),
            },
        ],
        related_uris: vec![],
        truncated: false,
        next_offset: None,
    };

    // Stage 256 KiB item (carrying >512 KiB combined body + envelope) over real framed Unix-socket RPC!
    match ask(
        &mut devbox_ui,
        Request::StageContextSnapshots {
            session_id: ssh_sess.id.clone(),
            items: vec![big_detail.clone()],
        },
    )
    .await
    {
        Response::Ok => {}
        other => panic!("256 KiB snapshot staging must succeed, got: {other:?}"),
    }

    // With NO PeerBridge connected (offline!), `latte-context read` must serve Page 1 and the final tail page!
    let offline_p1 = run_turn(
        &mut devbox_ui,
        &ssh_sess.id,
        "req-256k-p1",
        &format!("latte-context:read '{peer_doc_uri}'"),
    )
    .await;
    assert!(
        offline_p1.contains("<continue-context") && offline_p1.contains("# Full 256KiB Spec"),
        "expected offline Page 1 from compacted 256 KiB snapshot, got: {offline_p1}"
    );
    let offline_tail = run_turn(
        &mut devbox_ui,
        &ssh_sess.id,
        "req-256k-tail",
        &format!("latte-context:read '{peer_doc_uri}' --offset 245760"),
    )
    .await;
    assert!(
        offline_tail.contains("<continue-context")
            && offline_tail.contains("TAIL_SENTINEL_256KIB_OK"),
        "expected offline tail slice from compacted 256 KiB snapshot, got: {offline_tail}"
    );

    // Oversized (> 256 KiB body) snapshot over RPC MUST fail explicitly with `snapshot_too_large`!
    let mut too_big = big_detail;
    too_big.body = "Y".repeat(256 * 1024 + 1);
    too_big.envelope.clear();
    match ask(
        &mut devbox_ui,
        Request::StageContextSnapshots {
            session_id: ssh_sess.id.clone(),
            items: vec![too_big],
        },
    )
    .await
    {
        Response::Error { message, .. } => {
            assert!(
                message.contains("snapshot_too_large") || message.contains("256 KiB"),
                "expected snapshot_too_large error, got: {message}"
            );
        }
        other => panic!("oversized snapshot must NOT return Ok, got: {other:?}"),
    }
}
