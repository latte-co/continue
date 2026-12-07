//! Standalone `continue-client` transport E2E: capability gating, batch recovery, and broken-pipe fencing.
#[cfg(unix)]
mod unix_e2e {
    use continue_client::{Client, CloseReceipt, request_with_app_agent_config};
    use continue_protocol::{
        AgentEnvironment, ProviderAuth, ProviderProtocol, ProviderSnapshot, Request, Response,
        TurnProvider,
        lifecycle::{RESOURCE_BATCH_LIMIT, Resource},
    };
    use std::{
        collections::BTreeMap,
        os::unix::fs::PermissionsExt,
        path::{Path, PathBuf},
        sync::atomic::{AtomicUsize, Ordering},
    };
    use tokio::sync::Mutex;

    static COUNTER: AtomicUsize = AtomicUsize::new(0);
    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let p = std::env::temp_dir()
                .join(format!("continue-client-e2e-{}-{n}", std::process::id()));
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_script(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, body).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        path
    }

    #[tokio::test]
    async fn app_agent_config_resolves_session_agent_and_fences_broken_connections() {
        let dir = TempDir::new();
        let bridge = write_script(
            dir.path(),
            "fake-bridge",
            r#"#!/usr/bin/env python3
import json, sys

args = sys.argv[1:]
assert args and args[0] == "connect", f"unexpected args: {args}"
for raw in sys.stdin:
    req = json.loads(raw)
    method = req.get("method")
    if method == "hello":
        out = {
            "kind": "hello",
            "version": 1,
            "server_id": "srv-e2e",
            "permission_settings": True,
            "custom_agent_environment": True,
            "side_chat_inherit_permission": True,
            "agents": [],
        }
    elif method == "session":
        out = {
            "kind": "session",
            "session": {
                "id": req["session_id"],
                "project_id": "p1",
                "title": "Demo",
                "agent": "claude",
                "native_id": None,
                "status": "ready",
                "created_at": 1,
            },
        }
    elif method == "send":
        prov = req["provider"]
        assert prov["kind"] == "configured"
        assert prov["snapshot"]["provider"]["credential"] == "ephemeral-secret"
        assert prov["snapshot"]["environment"]["REGION"] == "sg"
        if req["request_id"] == "drop-after-read":
            sys.exit(1)
        out = {"kind": "accepted", "duplicate": False}
    else:
        raise AssertionError(f"unexpected request: {req}")
    print(json.dumps(out), flush=True)
"#,
        );

        let client = Mutex::new(
            Client::local_cleanup(&bridge, Some(dir.path()))
                .await
                .unwrap(),
        );
        assert_eq!(client.lock().await.server_id(), "srv-e2e");

        let resolve = |agent: String| async move {
            assert_eq!(agent, "claude");
            let mut env_map = BTreeMap::new();
            env_map.insert("REGION".into(), "sg".into());
            Ok(TurnProvider::Configured {
                provider: Some(Box::new(ProviderSnapshot {
                    provider: serde_json::from_value(serde_json::json!({
                        "id": "p1",
                        "name": "Gateway",
                        "protocol": ProviderProtocol::AnthropicMessages,
                        "base_url": "https://api.example.test",
                        "model": "claude-sonnet",
                        "auth": ProviderAuth::ApiKey,
                        "has_credential": true
                    }))
                    .unwrap(),
                    credential: "ephemeral-secret".into(),
                })),
                environment: AgentEnvironment(env_map),
            })
        };

        let ok = request_with_app_agent_config(
            &client,
            Request::Send {
                session_id: "s1".into(),
                request_id: "r1".into(),
                text: "hello".into(),
                provider: None,
                model: None,
                effort: None,
                permission_mode: Some("default".into()),
            },
            resolve,
        )
        .await
        .unwrap();
        assert!(matches!(ok, Response::Accepted { duplicate: false }));

        // EOF mid-turn marks the transport permanently broken and never auto-replays.
        let err = request_with_app_agent_config(
            &client,
            Request::Send {
                session_id: "s1".into(),
                request_id: "drop-after-read".into(),
                text: "hello".into(),
                provider: None,
                model: None,
                effort: None,
                permission_mode: None,
            },
            resolve,
        )
        .await
        .unwrap_err();
        assert!(!err.to_string().is_empty());
        assert!(client.lock().await.is_broken());
        let fenced = client
            .lock()
            .await
            .request(Request::Projects)
            .await
            .unwrap_err();
        assert!(fenced.to_string().contains("连接已失效"));
    }

    #[tokio::test]
    async fn lifecycle_close_batches_split_at_128_and_isolate_single_blocked_resource() {
        let dir = TempDir::new();
        let log_path = dir.path().join("closed.json");
        let bridge = write_script(
            dir.path(),
            "lifecycle-bridge",
            &format!(
                r#"#!/usr/bin/env python3
import json, pathlib, sys

log = pathlib.Path({:?})
closed = json.loads(log.read_text()) if log.exists() else []
first = sys.stdin.readline()
req = json.loads(first)
if req.get("method") == "hello":
    print(json.dumps({{"kind": "hello", "version": 1, "server_id": "srv-batch", "agents": []}}), flush=True)
    for raw in sys.stdin:
        r = json.loads(raw)
        if r.get("method") == "close_owned_resources":
            ids = [item["id"] for item in r["resources"]]
            assert len(ids) <= {limit}
            if "busy-3" in ids and len(ids) > 1:
                print(json.dumps({{"kind": "error", "code": "upgrade_blocked", "message": "busy-3 still closing"}}), flush=True)
            elif ids == ["busy-3"]:
                print(json.dumps({{"kind": "error", "code": "upgrade_blocked", "message": "busy-3 still closing"}}), flush=True)
            else:
                closed.extend(ids)
                log.write_text(json.dumps(closed))
                print(json.dumps({{"kind": "resources_closed"}}), flush=True)
"#,
                log_path.to_str().unwrap(),
                limit = RESOURCE_BATCH_LIMIT,
            ),
        );

        let mut client = Client::local_cleanup(&bridge, Some(dir.path()))
            .await
            .unwrap();
        let mut resources: Vec<Resource> = (0..135)
            .map(|n| {
                Resource::AgentSession(if n == 3 {
                    "busy-3".into()
                } else {
                    format!("s-{n}")
                })
            })
            .collect();
        resources.push(Resource::Terminal("term-1".into()));

        let mut blocked = Vec::new();
        let mut closed_count = 0usize;
        let mut inventory = client.close_owned_inventory("srv-batch", "owner-1", &resources);
        while let Some(receipt) = inventory.next_receipt().await.unwrap() {
            match receipt {
                CloseReceipt::Closed(slice) => closed_count += slice.len(),
                CloseReceipt::Blocked(resource, _) => blocked.push(resource.clone()),
            }
        }
        assert_eq!(closed_count, 135);
        assert_eq!(blocked, vec![Resource::AgentSession("busy-3".into())]);
        let closed: Vec<String> =
            serde_json::from_slice(&std::fs::read(&log_path).unwrap()).unwrap();
        assert_eq!(closed.len(), 135);
        assert!(!closed.contains(&"busy-3".to_owned()));
        assert!(closed.contains(&"term-1".to_owned()));
    }
}

#[test]
fn version_constant_and_batch_bounds_stay_portable() {
    assert_eq!(continue_protocol::VERSION, 1);
    assert_eq!(continue_protocol::lifecycle::RESOURCE_BATCH_LIMIT, 128);
}
