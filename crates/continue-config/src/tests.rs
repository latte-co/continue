use super::*;
use continue_protocol::{ProviderAuth, ProviderProtocol};
#[test]
fn agent_environment_is_private_persistent_and_isolated_by_host_and_agent() {
    let dir = tempfile::tempdir().unwrap();
    let environment = AgentEnvironment(BTreeMap::from([
        ("HTTPS_PROXY".into(), "http://proxy.test:7890".into()),
        ("TEST_SECRET".into(), "fixture-environment-secret".into()),
        ("EMPTY".into(), String::new()),
    ]));
    let mut store = ProviderStore::open(dir.path(), None).unwrap();
    assert!(matches!(
        store.launch_for_host("devbox", "codex").unwrap(),
        TurnProvider::Cli
    ));
    store
        .save_environment("devbox", "codex", environment.clone())
        .unwrap();
    let id = save(&mut store, draft("Preserved"));
    store.bind("devbox", "codex", Some(id.clone())).unwrap();
    assert!(
        !serde_json::to_string(&store.list())
            .unwrap()
            .contains("proxy.test")
    );
    assert!(
        !format!("{:?}", store.launch_for_host("devbox", "codex").unwrap())
            .contains("fixture-environment-secret")
    );
    drop(store);
    let mut store = ProviderStore::open(dir.path(), None).unwrap();
    assert_eq!(
        store.environments_for_host("devbox").unwrap()["codex"],
        environment
    );
    assert!(store.environments_for_host("local").unwrap().is_empty());
    assert!(matches!(
        store.launch_for_host("devbox", "claude").unwrap(),
        TurnProvider::Cli
    ));
    assert!(matches!(
        store.launch_for_host("other", "codex").unwrap(),
        TurnProvider::Cli
    ));
    assert!(matches!(
        store.launch_for_host("devbox", "codex").unwrap(),
        TurnProvider::Configured {
            provider: Some(_),
            ..
        }
    ));
    let before = std::fs::read(dir.path().join("providers.json")).unwrap();
    for invalid in [
        AgentEnvironment(BTreeMap::from([("BAD-NAME".into(), "hidden".into())])),
        AgentEnvironment(BTreeMap::from([("HOME".into(), "/other".into())])),
        AgentEnvironment(BTreeMap::from([("CONTINUE_CODEX".into(), "other".into())])),
        AgentEnvironment(BTreeMap::from([("TOKEN".into(), "nul\0value".into())])),
        AgentEnvironment(BTreeMap::from([("TOKEN".into(), "x".repeat(8193))])),
        AgentEnvironment((0..65).map(|i| (format!("V_{i}"), String::new())).collect()),
        AgentEnvironment(
            (0..5)
                .map(|i| (format!("V_{i}"), "x".repeat(8192)))
                .collect(),
        ),
    ] {
        assert!(store.save_environment("devbox", "codex", invalid).is_err());
        assert_eq!(
            before,
            std::fs::read(dir.path().join("providers.json")).unwrap()
        );
    }
    store
        .save_environment("devbox", "codex", AgentEnvironment::default())
        .unwrap();
    assert!(matches!(
        store.launch_for_host("devbox", "codex").unwrap(),
        TurnProvider::Snapshot(_)
    ));
    assert_eq!(
        store
            .snapshot_for_host("devbox", "codex")
            .unwrap()
            .unwrap()
            .provider
            .id,
        id
    );
    store
        .save_environment("devbox", "codex", environment)
        .unwrap();
    store.forget_host("devbox").unwrap();
    assert!(store.environments_for_host("devbox").unwrap().is_empty());
}
fn draft(name: &str) -> ProviderDraft {
    ProviderDraft {
        models_1m: Default::default(),
        id: None,
        name: name.into(),
        protocol: ProviderProtocol::AnthropicMessages,
        base_url: "https://example.test".into(),
        model: "first".into(),
        models: vec![],
        model_labels: Default::default(),
        auth: ProviderAuth::ApiKey,
        credential: Some("fixture-private-key".into()),
        environments: Default::default(),
    }
}
fn save(store: &mut ProviderStore, draft: ProviderDraft) -> String {
    let Response::Providers { providers, .. } = store.save(draft).unwrap() else {
        panic!()
    };
    providers.last().unwrap().id.clone()
}
#[test]
fn per_model_1m_capabilities_survive_restart_and_remote_snapshots_without_enabling_by_default() {
    let directory = tempfile::tempdir().unwrap();
    let mut store = ProviderStore::open(directory.path(), None).unwrap();
    let mut value = draft("Context modes");
    value.models = vec!["other".into()];
    let id = save(&mut store, value.clone());
    store.bind("devbox", "claude", Some(id.clone())).unwrap();
    let old = store
        .snapshot_for_host("devbox", "claude")
        .unwrap()
        .unwrap();
    assert!(old.provider.models_1m.is_empty());
    assert!(
        !serde_json::to_string(&old.provider)
            .unwrap()
            .contains("models_1m")
    );
    value.id = Some(id.clone());
    value.credential = None;
    value.models_1m = vec!["first".into()];
    store.save(value.clone()).unwrap();
    drop(store);
    let mut store = ProviderStore::open(directory.path(), None).unwrap();
    let snapshot = store
        .snapshot_for_host("devbox", "claude")
        .unwrap()
        .unwrap();
    assert_eq!(snapshot.provider.models_1m, ["first"]);
    assert_eq!(snapshot.provider.models, ["other"]);
    assert_eq!(snapshot.provider.model, "first");
    assert_eq!(snapshot.credential, old.credential);
    assert_ne!(snapshot.provider.revision, old.provider.revision);
    let before = std::fs::read(directory.path().join("providers.json")).unwrap();
    for invalid in [vec!["missing".into()], vec!["first[1m]".into()]] {
        value.models_1m = invalid;
        assert!(store.save(value.clone()).is_err());
        assert_eq!(
            before,
            std::fs::read(directory.path().join("providers.json")).unwrap()
        );
    }
    value.models_1m = vec!["first".into()];
    value.protocol = ProviderProtocol::OpenaiChat;
    assert!(store.save(value.clone()).is_err());
    value.protocol = ProviderProtocol::AnthropicMessages;
    value.models_1m.clear();
    store.save(value).unwrap();
    assert!(
        store
            .snapshot_for_host("devbox", "claude")
            .unwrap()
            .unwrap()
            .provider
            .models_1m
            .is_empty()
    );
}
#[test]
fn offline_catalog_and_host_choices_survive_restart_without_credentials_in_responses() {
    let directory = tempfile::tempdir().unwrap();
    let id;
    {
        let mut store = ProviderStore::open(directory.path(), None).unwrap();
        id = save(&mut store, draft("Team"));
        // App configuration is independent even of future/unknown Agent registries.
        store
            .bind("devbox", "future-agent", Some(id.clone()))
            .unwrap();
        store.bind("local", "claude", Some(id.clone())).unwrap();
        assert!(
            store
                .snapshot_for_host("other", "claude")
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .snapshot_for_host("devbox", "claude")
                .unwrap()
                .is_none()
        );
        assert!(
            !serde_json::to_string(&store.list())
                .unwrap()
                .contains("fixture-private-key")
        );
        let before = std::fs::read(directory.path().join("providers.json")).unwrap();
        let mut edit = draft("Changed");
        edit.id = Some(id.clone());
        edit.protocol = ProviderProtocol::OpenaiChat;
        assert!(store.save(edit).is_err());
        assert_eq!(
            before,
            std::fs::read(directory.path().join("providers.json")).unwrap()
        );
    }
    let mut store = ProviderStore::open(directory.path(), None).unwrap();
    let mut edit = draft("Changed");
    edit.id = Some(id.clone());
    edit.model = "second".into();
    edit.credential = None;
    store.save(edit).unwrap();
    let remote = store
        .snapshot_for_host("devbox", "future-agent")
        .unwrap()
        .unwrap();
    assert_eq!(remote.credential, "fixture-private-key");
    assert_eq!(remote.provider.model, "second");
    store.bind("local", "claude", None).unwrap();
    assert!(
        store
            .snapshot_for_host("local", "claude")
            .unwrap()
            .is_none()
    );
    assert!(
        store
            .snapshot_for_host("devbox", "future-agent")
            .unwrap()
            .is_some()
    );
    store.forget_host("devbox").unwrap();
    store.delete(&id).unwrap();
    // CRUD supports all protocols with no installed/running Agent.
    for protocol in [
        ProviderProtocol::AnthropicMessages,
        ProviderProtocol::OpenaiChat,
        ProviderProtocol::OpenaiResponses,
    ] {
        let mut value = draft("Unbound");
        value.protocol = protocol;
        save(&mut store, value);
    }
    #[cfg(unix)]
    assert_eq!(
        std::fs::metadata(directory.path().join("providers.json"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
}
#[test]
fn migration_is_read_only_once_and_preserves_local_remote_associations() {
    for schema in [1, 2] {
        let legacy = tempfile::tempdir().unwrap();
        let app = tempfile::tempdir().unwrap();
        let id;
        {
            let mut old = ProviderStore::open(legacy.path(), None).unwrap();
            id = save(&mut old, draft("Legacy"));
            old.bind("local", "claude", Some(id.clone())).unwrap();
            old.bind("devbox", "claude", Some(id.clone())).unwrap();
        }
        let path = legacy.path().join("providers.json");
        if schema == 1 {
            let mut value: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            value["schema"] = 1.into();
            value["active_id"] = id.clone().into();
            value["bindings"] = serde_json::json!({});
            value["providers"][0]["metadata"]["revision"] = "".into();
            std::fs::write(&path, serde_json::to_vec(&value).unwrap()).unwrap();
        }
        let before = std::fs::read(&path).unwrap();
        {
            let store = ProviderStore::open(app.path(), Some(&path)).unwrap();
            for host in ["local", "devbox"] {
                let snapshot = store.snapshot_for_host(host, "claude").unwrap().unwrap();
                assert_eq!(snapshot.provider.id, id);
                assert_eq!(snapshot.credential, "fixture-private-key");
                assert!(!snapshot.provider.revision.is_empty());
            }
        }
        assert_eq!(before, std::fs::read(&path).unwrap());
        std::fs::write(&path, "invalid now").unwrap();
        let store = ProviderStore::open(app.path(), Some(&path)).unwrap();
        assert!(
            store
                .snapshot_for_host("devbox", "claude")
                .unwrap()
                .is_some()
        );
    }
}
#[test]
fn schema_one_incompatible_or_missing_selection_keeps_native_defaults() {
    for protocol in [
        ProviderProtocol::OpenaiChat,
        ProviderProtocol::OpenaiResponses,
    ] {
        for missing in [false, true] {
            let legacy = tempfile::tempdir().unwrap();
            let app = tempfile::tempdir().unwrap();
            let id = {
                let mut old = ProviderStore::open(legacy.path(), None).unwrap();
                let mut provider = draft("Legacy OpenAI");
                provider.protocol = protocol.clone();
                save(&mut old, provider)
            };
            let path = legacy.path().join("providers.json");
            let mut value: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            value["schema"] = 1.into();
            value["active_id"] = if missing { "missing" } else { &id }.into();
            let before = serde_json::to_vec(&value).unwrap();
            std::fs::write(&path, &before).unwrap();
            for _ in 0..2 {
                let store = ProviderStore::open(app.path(), Some(&path)).unwrap();
                for host in ["local", "devbox"] {
                    assert!(store.snapshot_for_host(host, "claude").unwrap().is_none());
                }
                assert!(
                    matches!(store.list(), Response::Providers { providers, bindings }
                    if providers.len() == 1 && providers[0].id == id && bindings.is_empty())
                );
                assert_eq!(store.config.providers[0].credential, "fixture-private-key");
            }
            assert_eq!(std::fs::read(&path).unwrap(), before);
        }
    }
}
#[test]
fn invalid_or_oversized_migration_cannot_replace_configuration() {
    let legacy = tempfile::tempdir().unwrap();
    let app = tempfile::tempdir().unwrap();
    let path = legacy.path().join("providers.json");
    for bytes in [
        b"{secret-invalid-json".to_vec(),
        vec![b' '; MAX_CONFIG as usize + 1],
    ] {
        std::fs::write(&path, &bytes).unwrap();
        let error = ProviderStore::open(app.path(), Some(&path))
            .err()
            .unwrap()
            .to_string();
        assert!(!error.contains("secret"));
        assert!(!app.path().join("providers.json").exists());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }
}
#[test]
fn concurrent_app_transactions_reload_before_writing() {
    let directory = tempfile::tempdir().unwrap();
    let threads: Vec<_> = (0..8)
        .map(|i| {
            let path = directory.path().to_owned();
            std::thread::spawn(move || {
                let mut store = ProviderStore::open(&path, None).unwrap();
                save(&mut store, draft(&format!("Provider {i}")));
            })
        })
        .collect();
    for thread in threads {
        thread.join().unwrap();
    }
    let store = ProviderStore::open(directory.path(), None).unwrap();
    assert!(matches!(store.list(), Response::Providers { providers, .. } if providers.len() == 8));
}
#[cfg(unix)]
#[test]
fn symlinked_app_or_legacy_config_is_rejected() {
    let target = tempfile::tempdir().unwrap();
    let app = tempfile::tempdir().unwrap();
    let private = target.path().join("private");
    std::fs::write(&private, "unchanged").unwrap();
    let link = app.path().join("providers.json");
    std::os::unix::fs::symlink(&private, &link).unwrap();
    assert!(ProviderStore::open(app.path(), None).is_err());
    assert_eq!(std::fs::read_to_string(private).unwrap(), "unchanged");
}

#[test]
fn no_auth_clears_credentials_and_survives_reload() {
    let directory = tempfile::tempdir().unwrap();
    let mut store = ProviderStore::open(directory.path(), None).unwrap();
    let id = save(&mut store, draft("Team"));
    let mut edit = draft("Team");
    edit.id = Some(id);
    edit.auth = ProviderAuth::None;
    edit.credential = None;
    let response = store.save(edit).unwrap();
    let Response::Providers { providers, .. } = response else {
        panic!()
    };
    assert!(!providers[0].has_credential);
    assert_eq!(providers[0].auth, ProviderAuth::None);
    let contents = std::fs::read_to_string(directory.path().join("providers.json")).unwrap();
    assert!(!contents.contains("fixture-private-key"));
    drop(store);
    assert!(ProviderStore::open(directory.path(), None).is_ok());
}

#[test]
fn model_labels_survive_reload_and_discovery_cannot_reuse_secret_at_new_url() {
    let directory = tempfile::tempdir().unwrap();
    let mut store = ProviderStore::open(directory.path(), None).unwrap();
    let mut value = draft("Named");
    value.model_labels.insert("first".into(), "Friendly".into());
    let id = save(&mut store, value.clone());
    drop(store);
    let store = ProviderStore::open(directory.path(), None).unwrap();
    let Response::Providers { providers, .. } = store.list() else {
        panic!()
    };
    assert_eq!(providers[0].model_labels["first"], "Friendly");
    value.id = Some(id);
    value.credential = None;
    assert!(store.model_endpoint(value.clone()).is_ok());
    value.base_url = "https://other.test".into();
    assert!(store.model_endpoint(value).is_err());
}

#[test]
fn deleting_provider_removes_only_its_bindings_and_persists() {
    let directory = tempfile::tempdir().unwrap();
    let mut store = ProviderStore::open(directory.path(), None).unwrap();
    let removed = save(&mut store, draft("Remove"));
    let kept = save(&mut store, draft("Keep"));
    store
        .bind("local", "claude", Some(removed.clone()))
        .unwrap();
    store
        .bind("devbox", "claude", Some(removed.clone()))
        .unwrap();
    store.bind("devbox", "other", Some(kept.clone())).unwrap();
    store.delete(&removed).unwrap();
    drop(store);
    let store = ProviderStore::open(directory.path(), None).unwrap();
    assert!(
        store
            .snapshot_for_host("local", "claude")
            .unwrap()
            .is_none()
    );
    assert!(
        store
            .snapshot_for_host("devbox", "claude")
            .unwrap()
            .is_none()
    );
    assert_eq!(
        store
            .snapshot_for_host("devbox", "other")
            .unwrap()
            .unwrap()
            .provider
            .id,
        kept
    );
    assert!(
        !std::fs::read_to_string(directory.path().join("providers.json"))
            .unwrap()
            .contains(&removed)
    );
}

#[test]
fn provider_view_releases_os_lock_immediately_for_subsequent_opens_and_writes() {
    let directory = tempfile::tempdir().unwrap();
    let mut initial = ProviderStore::open(directory.path(), None).unwrap();
    let id = save(&mut initial, draft("Cached"));
    initial.bind("local", "claude", Some(id.clone())).unwrap();
    let view = initial.into_view();

    // Holding `ProviderView` in memory must not hold `providers.lock`: another
    // `ProviderStore::open` in the same process (or another window) succeeds immediately.
    let mut second = ProviderStore::open(directory.path(), None).unwrap();
    let second_id = save(&mut second, draft("Second"));
    drop(second);

    assert_eq!(
        view.snapshot_for_host("local", "claude")
            .unwrap()
            .unwrap()
            .provider
            .id,
        id
    );
    let refreshed = crate::ProviderView::open(directory.path(), None).unwrap();
    let Response::Providers { providers, .. } = refreshed.list() else {
        panic!()
    };
    assert!(providers.iter().any(|p| p.id == second_id));
}

#[test]
fn launch_for_host_selection_decouples_explicit_provider_and_cli_from_default_binding() {
    let directory = tempfile::tempdir().unwrap();
    let mut store = ProviderStore::open(directory.path(), None).unwrap();
    let mut default_draft = draft("Default Relay");
    default_draft.environments = ProviderEnvironmentScope::Selected {
        host_ids: vec!["local".into(), "devbox".into()],
    };
    let default_id = save(&mut store, default_draft);
    let mut alt_draft = draft("Alt Gateway");
    alt_draft.environments = ProviderEnvironmentScope::Selected {
        host_ids: vec!["local".into()],
    };
    let alt_id = save(&mut store, alt_draft);
    store
        .bind("devbox", "claude", Some(default_id.clone()))
        .unwrap();

    // Omitted selection uses the Environment's Default Provider.
    match store
        .launch_for_host_selection("devbox", "claude", None, None)
        .unwrap()
    {
        TurnProvider::Snapshot(s) => assert_eq!(s.provider.id, default_id),
        other => panic!("expected default provider snapshot, got {other:?}"),
    }

    // Explicit CLI selection bypasses the Default Provider while keeping custom ENV.
    assert!(matches!(
        store
            .launch_for_host_selection("devbox", "claude", Some(&ProviderSelection::Cli), None,)
            .unwrap(),
        TurnProvider::Cli
    ));
    store
        .save_environment(
            "devbox",
            "claude",
            AgentEnvironment(BTreeMap::from([(
                "HTTP_PROXY".into(),
                "http://127.0.0.1:7890".into(),
            )])),
        )
        .unwrap();
    match store
        .launch_for_host_selection("devbox", "claude", Some(&ProviderSelection::Cli), None)
        .unwrap()
    {
        TurnProvider::Configured {
            provider,
            environment,
        } => {
            assert!(provider.is_none());
            assert_eq!(environment.0["HTTP_PROXY"], "http://127.0.0.1:7890");
        }
        other => panic!("expected configured CLI with env, got {other:?}"),
    }

    // Remote hosts cannot receive `alt_id`'s credentials while `devbox` is outside its environment scope.
    let unauthorized_err = store
        .launch_for_host_selection(
            "devbox",
            "claude",
            Some(&ProviderSelection::Provider {
                provider_id: alt_id.clone(),
            }),
            Some("Alt Gateway"),
        )
        .unwrap_err()
        .to_string();
    assert!(unauthorized_err.contains("未获授权"));
    assert!(store.authorize_host_provider("devbox", &alt_id).is_err());

    // Enabling `devbox` in `alt_id`'s environment scope authorizes `devbox` while still isolating other SSH hosts.
    let mut alt_enabled = draft("Alt Gateway");
    alt_enabled.id = Some(alt_id.clone());
    alt_enabled.environments = ProviderEnvironmentScope::Selected {
        host_ids: vec!["local".into(), "devbox".into()],
    };
    store.save(alt_enabled).unwrap();
    store.authorize_host_provider("devbox", &alt_id).unwrap();

    // Explicit Provider selection chooses `alt_id` without mutating the Default Provider.
    match store
        .launch_for_host_selection(
            "devbox",
            "claude",
            Some(&ProviderSelection::Provider {
                provider_id: alt_id.clone(),
            }),
            Some("Alt Gateway"),
        )
        .unwrap()
    {
        TurnProvider::Configured {
            provider: Some(s),
            environment,
        } => {
            assert_eq!(s.provider.id, alt_id);
            assert_eq!(s.provider.environments, ProviderEnvironmentScope::All);
            assert_eq!(environment.0["HTTP_PROXY"], "http://127.0.0.1:7890");
        }
        other => panic!("expected configured alt provider, got {other:?}"),
    }

    // Sessions created offline on an authorized host (no local `session_grants` entry yet) can
    // still be resumed once Desktop reconnects, while unauthorized hosts stay fail-closed.
    match store
        .launch_for_host_session(
            "devbox",
            Some("s-offline-scheduled"),
            "claude",
            Some(&ProviderSelection::Provider {
                provider_id: alt_id.clone(),
            }),
            Some("Alt Gateway"),
        )
        .unwrap()
    {
        TurnProvider::Configured {
            provider: Some(s), ..
        } => assert_eq!(s.provider.id, alt_id),
        other => panic!("expected offline-created session to launch, got {other:?}"),
    }

    store
        .record_host_session_provider(
            "devbox",
            "s-alt",
            ProviderSelection::Provider {
                provider_id: alt_id.clone(),
            },
        )
        .unwrap();
    store
        .record_host_session_provider("devbox", "s-cli", ProviderSelection::Cli)
        .unwrap();

    // Attempting to hijack a CLI-locked session by echoing `alt_id`, `default_id`, or `None` fails closed.
    for spoofed in [
        Some(ProviderSelection::Provider {
            provider_id: alt_id.clone(),
        }),
        Some(ProviderSelection::Provider {
            provider_id: default_id.clone(),
        }),
        None,
    ] {
        let spoof_err = store
            .launch_for_host_session("devbox", Some("s-cli"), "claude", spoofed.as_ref(), None)
            .unwrap_err()
            .to_string();
        assert!(spoof_err.contains("不一致"));
    }

    // Another SSH host that was never authorized for `default_id` or `alt_id` gets zero credentials.
    assert!(
        store
            .launch_for_host_session(
                "untrusted-ssh",
                Some("s-alt"),
                "claude",
                Some(&ProviderSelection::Provider {
                    provider_id: default_id.clone(),
                }),
                None,
            )
            .is_err()
    );

    // Deleting a session-locked Provider fails closed instead of silently falling back to default/CLI.
    store.delete(&alt_id).unwrap();
    drop(store);
    let store = ProviderStore::open(directory.path(), None).unwrap();
    let err = store
        .launch_for_host_session(
            "devbox",
            Some("s-alt"),
            "claude",
            Some(&ProviderSelection::Provider {
                provider_id: alt_id,
            }),
            Some("Alt Gateway"),
        )
        .unwrap_err()
        .to_string();
    assert!(err.contains("Alt Gateway"));
}

#[test]
fn ssh_session_grants_persist_beyond_1024_sessions_without_eviction_and_migrate_legacy_inline_map()
{
    let directory = tempfile::tempdir().unwrap();
    let mut store = ProviderStore::open(directory.path(), None).unwrap();
    let relay_id = save(&mut store, draft("Relay Persistent"));
    store
        .authorize_host_provider("devbox", &relay_id)
        .expect("authorize devbox for Relay Persistent");

    // Record 1,100 SSH sessions on the same host (exceeding the former 1,024 cap) and verify
    // neither the earliest session (`s-0`) nor later sessions are ever evicted.
    for idx in 0..1_100 {
        let selection = if idx % 5 == 1 {
            ProviderSelection::Cli
        } else {
            ProviderSelection::Provider {
                provider_id: relay_id.clone(),
            }
        };
        store
            .record_host_session_provider("devbox", &format!("s-{idx}"), selection)
            .unwrap();
    }
    drop(store);

    let providers_raw = std::fs::read_to_string(directory.path().join("providers.json")).unwrap();
    assert!(
        !providers_raw.contains("host_session_providers"),
        "session grants must live in dedicated host-session-providers.json rather than bloating providers.json"
    );
    let grants_path = directory.path().join("host-session-providers.json");
    assert!(grants_path.is_file());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&grants_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }

    let reopened = ProviderStore::open(directory.path(), None).unwrap();
    for idx in [0usize, 2, 512, 1_024, 1_099] {
        let sid = format!("s-{idx}");
        let resolved = reopened
            .launch_for_host_session(
                "devbox",
                Some(&sid),
                "claude",
                Some(&ProviderSelection::Provider {
                    provider_id: relay_id.clone(),
                }),
                Some("Relay Persistent"),
            )
            .unwrap_or_else(|e| panic!("expected session {sid} to retain grant, got {e}"));
        match resolved {
            TurnProvider::Snapshot(snap) => assert_eq!(snap.provider.id, relay_id),
            other => panic!("expected Relay Persistent snapshot for {sid}, got {other:?}"),
        }
    }
    // `s-1` (CLI-locked) also survived past 1,100 sessions and rejects spoofing `relay_id`.
    let cli_spoof_err = reopened
        .launch_for_host_session(
            "devbox",
            Some("s-1"),
            "claude",
            Some(&ProviderSelection::Provider {
                provider_id: relay_id.clone(),
            }),
            None,
        )
        .unwrap_err()
        .to_string();
    assert!(cli_spoof_err.contains("不一致"));
    drop(reopened);

    // Verify legacy inline `host_session_providers` inside `providers.json` — even when exceeding
    // the 128 KiB `MAX_CONFIG` limit from intermediate builds — migrates cleanly into
    // `host-session-providers.json` and shrinks `providers.json` back within `MAX_CONFIG`.
    std::fs::remove_file(&grants_path).unwrap();
    let mut legacy_json: serde_json::Value = serde_json::from_str(&providers_raw).unwrap();
    let legacy_entries: Vec<serde_json::Value> = (0..1_500)
        .map(|idx| {
            serde_json::json!({
                "session_id": format!("s-legacy-oversized-session-{idx:04}"),
                "selection": { "mode": "provider", "provider_id": relay_id }
            })
        })
        .collect();
    legacy_json["host_session_providers"] = serde_json::json!({
        "devbox": legacy_entries
    });
    let oversized_legacy_bytes = serde_json::to_vec_pretty(&legacy_json).unwrap();
    assert!(
        oversized_legacy_bytes.len() as u64 > MAX_CONFIG,
        "fixture must exceed 128 KiB MAX_CONFIG, got {} bytes",
        oversized_legacy_bytes.len()
    );
    let providers_path = directory.path().join("providers.json");
    std::fs::write(&providers_path, &oversized_legacy_bytes).unwrap();

    let migrated_view = ProviderView::open(directory.path(), None).unwrap();
    assert!(grants_path.is_file());
    assert!(
        std::fs::metadata(&providers_path).unwrap().len() <= MAX_CONFIG,
        "migrated providers.json must shrink back under MAX_CONFIG"
    );
    assert!(
        !std::fs::read_to_string(&providers_path)
            .unwrap()
            .contains("host_session_providers")
    );
    for idx in [0usize, 750, 1_499] {
        assert_eq!(
            migrated_view
                .session_provider("devbox", &format!("s-legacy-oversized-session-{idx:04}")),
            Some(&ProviderSelection::Provider {
                provider_id: relay_id.clone(),
            })
        );
    }

    // Plain `providers.json` > 128 KiB without legacy inline session grants must still fail closed.
    let mut padded = std::fs::read(&providers_path).unwrap();
    padded.resize(MAX_CONFIG as usize + 128, b' ');
    std::fs::write(&providers_path, &padded).unwrap();
    let oversized_err = ProviderStore::open(directory.path(), None)
        .err()
        .expect("oversized plain providers.json must be rejected")
        .to_string();
    assert!(oversized_err.contains("超出大小限制"));
}

#[test]
fn assistant_provider_grants_persist_per_host_fail_closed_when_ungranted_and_clean_up_on_forget() {
    use continue_protocol::{
        AssistantAutonomyMode, AssistantBudgetPolicy, AssistantConfigInput, AssistantProjectScope,
        AssistantWorkerCredentialMode,
    };

    let directory = tempfile::tempdir().unwrap();
    let mut store = ProviderStore::open(directory.path(), None).unwrap();
    let mut d = draft("Anthropic Brain");
    d.model = "claude-sonnet-4-6".into();
    d.credential = Some("sk-brain-secret".into());
    let provider_id = save(&mut store, d);

    let mut input = AssistantConfigInput {
        name: "Devbox Steward".into(),
        authorized_projects: vec![AssistantProjectScope {
            project_id: "proj-1".into(),
            auth_state: Default::default(),
            watch_git: Default::default(),
            watch_doc_globs: vec![],
        }],
        allow_general_workspace: false,
        provider_id: provider_id.clone(),
        provider_name: String::new(),
        provider_protocol: ProviderProtocol::OpenaiChat,
        interactive_model: "claude-sonnet-4-6".into(),
        patrol_model: None,
        effort: None,
        default_worker_agent: "claude".into(),
        default_worker_permission_mode: None,
        worker_credential_mode: AssistantWorkerCredentialMode::SharedProvider,
        autonomy_mode: AssistantAutonomyMode::PlanConfirm,
        budget_policy: AssistantBudgetPolicy::default(),
        patrol_schedule: None,
        timezone: "Asia/Shanghai".into(),
        quiet_hours: None,
        instructions_markdown: Some("Follow AGENTS.md".into()),
    };

    // Unknown model must be rejected before persisting any grant.
    let mut bad_model = input.clone();
    bad_model.interactive_model = "nonexistent-model".into();
    assert!(
        store
            .prepare_assistant_config("ssh-dev", &mut bad_model)
            .is_err()
    );

    let grant = store
        .prepare_assistant_config("ssh-dev", &mut input)
        .unwrap();
    assert_eq!(input.provider_name, "Anthropic Brain");
    assert_eq!(input.provider_protocol, ProviderProtocol::AnthropicMessages);
    assert_eq!(
        grant.worker_provider_id.as_deref(),
        Some(provider_id.as_str())
    );

    // Without recording the grant, `assistant_snapshots` must fail closed.
    assert!(store.assistant_snapshots("ssh-dev", "asst-1").is_err());

    store
        .record_assistant_grant("ssh-dev", "asst-1", grant.clone())
        .unwrap();
    // SharedProvider grant also authorizes pre-granted Worker sessions on that host.
    store
        .record_host_session_provider(
            "ssh-dev",
            "sess-worker-1",
            ProviderSelection::Provider {
                provider_id: provider_id.clone(),
            },
        )
        .unwrap();
    drop(store);

    // Reopen via read-only view: grant survives in `host-session-providers.json`, never in `providers.json`,
    // and never leaks to another SSH host (`ssh-other`) or ungranted remote `launch_for_host_session`.
    let view = ProviderView::open(directory.path(), None).unwrap();
    assert!(
        !std::fs::read_to_string(directory.path().join("providers.json"))
            .unwrap()
            .contains("asst-1")
    );
    let (brain_snap, worker_turn) = view.assistant_snapshots("ssh-dev", "asst-1").unwrap();
    assert_eq!(brain_snap.provider.id, provider_id);
    assert_eq!(brain_snap.credential, "sk-brain-secret");
    assert!(worker_turn.is_some());
    assert!(view.assistant_snapshots("ssh-other", "asst-1").is_err());
    // Recording a CLI session on `ssh-dev` still blocks hijacking it to `provider_id`.
    drop(view);
    {
        let mut lock_store = ProviderStore::open(directory.path(), None).unwrap();
        lock_store
            .record_host_session_provider("ssh-dev", "sess-cli-locked", ProviderSelection::Cli)
            .unwrap();
    }
    let view = ProviderView::open(directory.path(), None).unwrap();
    assert!(
        view.launch_for_host_session(
            "ssh-dev",
            Some("sess-cli-locked"),
            "claude",
            Some(&ProviderSelection::Provider {
                provider_id: provider_id.clone(),
            }),
            None,
        )
        .is_err(),
        "recorded remote Session lock must remain fail-closed"
    );
    drop(view);

    // Forgetting `ssh-dev` removes its assistant grants cleanly.
    let mut reopened = ProviderStore::open(directory.path(), None).unwrap();
    reopened.forget_host("ssh-dev").unwrap();
    assert!(reopened.assistant_grant("ssh-dev", "asst-1").is_none());
    assert!(reopened.assistant_snapshots("ssh-dev", "asst-1").is_err());
}

#[test]
fn provider_environment_scope_filters_hosts_auto_unbinds_on_narrow_and_builds_offline_bundles() {
    let directory = tempfile::tempdir().unwrap();
    let mut store = ProviderStore::open(directory.path(), None).unwrap();

    let all_id = save(&mut store, draft("All Envs"));
    let mut selected_draft = draft("Scoped Relay");
    selected_draft.environments = ProviderEnvironmentScope::Selected {
        host_ids: vec!["local".into(), "ssh-a".into()],
    };
    let scoped_id = save(&mut store, selected_draft);

    // `list_for_host` exposes only providers active on that environment.
    let Response::Providers {
        providers: ssh_a_providers,
        ..
    } = store.list_for_host("ssh-a").unwrap()
    else {
        panic!()
    };
    assert_eq!(ssh_a_providers.len(), 2);

    let Response::Providers {
        providers: ssh_b_providers,
        ..
    } = store.list_for_host("ssh-b").unwrap()
    else {
        panic!()
    };
    assert_eq!(ssh_b_providers.len(), 1);
    assert_eq!(ssh_b_providers[0].id, all_id);

    // Binding an out-of-scope provider is rejected.
    assert!(
        store
            .bind("ssh-b", "claude", Some(scoped_id.clone()))
            .is_err()
    );
    store
        .bind("ssh-a", "claude", Some(scoped_id.clone()))
        .unwrap();
    store
        .bind("local", "claude", Some(scoped_id.clone()))
        .unwrap();

    // Offline bundle for `ssh-a` includes both providers (with scope stripped) + host ENV.
    store
        .save_environment(
            "ssh-a",
            "claude",
            AgentEnvironment(BTreeMap::from([(
                "HTTPS_PROXY".into(),
                "http://127.0.0.1:7890".into(),
            )])),
        )
        .unwrap();
    let bundle_a = store.offline_bundle_for_host("ssh-a").unwrap();
    assert_eq!(bundle_a.providers.len(), 2);
    assert!(
        bundle_a
            .providers
            .iter()
            .all(|s| s.provider.environments == ProviderEnvironmentScope::All)
    );
    assert_eq!(
        bundle_a.agent_environments["claude"].0["HTTPS_PROXY"],
        "http://127.0.0.1:7890"
    );

    // Narrowing `scoped_id` to `["local"]` automatically unbinds `ssh-a` while keeping `local`.
    let mut narrowed = draft("Scoped Relay");
    narrowed.id = Some(scoped_id.clone());
    narrowed.environments = ProviderEnvironmentScope::Selected {
        host_ids: vec!["local".into()],
    };
    store.save(narrowed).unwrap();

    let Response::Providers {
        providers: ssh_a_after,
        bindings: ssh_a_bindings,
    } = store.list_for_host("ssh-a").unwrap()
    else {
        panic!()
    };
    assert_eq!(ssh_a_after.len(), 1);
    assert_eq!(ssh_a_after[0].id, all_id);
    assert!(ssh_a_bindings.is_empty());

    let Response::Providers {
        bindings: local_bindings,
        ..
    } = store.list_for_host("local").unwrap()
    else {
        panic!()
    };
    assert_eq!(local_bindings.len(), 1);
    assert_eq!(local_bindings[0].provider_id, scoped_id);

    // Re-enabling `ssh-a` and then forgetting `ssh-a` prunes the deleted host ID from `Selected`.
    let mut reenabled = draft("Scoped Relay");
    reenabled.id = Some(scoped_id.clone());
    reenabled.environments = ProviderEnvironmentScope::Selected {
        host_ids: vec!["local".into(), "ssh-a".into()],
    };
    store.save(reenabled).unwrap();
    store.forget_host("ssh-a").unwrap();
    let Response::Providers { providers, .. } = store.list() else {
        panic!()
    };
    let scoped = providers.iter().find(|p| p.id == scoped_id).unwrap();
    assert_eq!(
        scoped.environments,
        ProviderEnvironmentScope::Selected {
            host_ids: vec!["local".into()]
        }
    );
}
