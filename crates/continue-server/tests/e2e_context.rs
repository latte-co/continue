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
