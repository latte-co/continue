//! Protocol contract E2E: exported TypeScript types, v1 wire compatibility, and lifecycle envelopes.
use continue_protocol::{
    AgentEnvironment, Effort, EventKind, MAX_FRAME, ProviderAuth, ProviderProtocol,
    ProviderSnapshot, Request, Response, Session, Status, TurnProvider, VERSION, lifecycle,
};
use std::{path::PathBuf, process::Command};

#[test]
fn exported_typescript_protocol_matches_checked_in_ui_contract_without_leaking_lifecycle() {
    let binary = env!("CARGO_BIN_EXE_export-types");
    let output = Command::new(binary)
        .output()
        .expect("run export-types binary");
    assert!(output.status.success(), "export-types exited nonzero");
    let generated = String::from_utf8(output.stdout).expect("utf-8 protocol.ts");

    let checked_in = std::fs::read_to_string(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../apps/desktop/src/protocol.ts"),
    )
    .expect("read apps/desktop/src/protocol.ts");
    let extract_exports = |source: &str| -> Vec<String> {
        let mut names: Vec<String> = source
            .lines()
            .filter_map(|line| {
                line.strip_prefix("export type ")?
                    .split([' ', '=', '<'])
                    .next()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
            .collect();
        names.sort();
        names
    };
    let generated_exports = extract_exports(&generated);
    let checked_in_exports = extract_exports(&checked_in);
    assert!(!generated_exports.is_empty());
    assert_eq!(
        generated_exports, checked_in_exports,
        "exported TypeScript type declarations drifted; run `make types && make fmt`"
    );
    for text in [&generated, &checked_in] {
        for forbidden in [
            "PrepareUpgrade",
            "CloseOwnedResources",
            "AdoptResources",
            "ClaimResources",
            "ServerStatus",
        ] {
            assert!(
                !text.contains(forbidden),
                "private pre-Hello lifecycle message `{forbidden}` must never enter WebView protocol.ts"
            );
        }
    }
}

#[test]
fn v1_wire_envelopes_preserve_backward_compatible_defaults_and_secret_debug_redaction() {
    assert_eq!(VERSION, 1);
    assert_eq!(MAX_FRAME, 2 * 1024 * 1024);

    // Older v1 servers omit newer capability flags and optional session fields.
    let legacy_hello: Response =
        serde_json::from_str(r#"{"kind":"hello","version":1,"server_id":"srv-1","agents":[]}"#)
            .expect("parse minimal v1 hello");
    match legacy_hello {
        Response::Hello {
            version,
            permission_settings,
            custom_agent_environment,
            side_chat_inherit_permission,
            change_preview,
            ..
        } => {
            assert_eq!(version, 1);
            assert!(!permission_settings);
            assert!(!custom_agent_environment);
            assert!(!side_chat_inherit_permission);
            assert!(!change_preview);
        }
        other => panic!("unexpected response: {other:?}"),
    }

    let legacy_session: Session = serde_json::from_str(
        r#"{"id":"s1","project_id":"p1","title":"Chat","agent":"claude","native_id":null,"status":"completed","created_at":1000}"#,
    )
    .expect("parse legacy session JSON");
    assert_eq!(legacy_session.status, Status::Completed);
    assert!(!legacy_session.status.active());
    assert!(!legacy_session.archived);
    assert!(!legacy_session.unread);
    assert!(legacy_session.effort.is_none());
    assert!(legacy_session.parent_session_id.is_none());

    // Ephemeral ProviderSnapshot and AgentEnvironment must redact values in Debug output.
    let mut env_map = std::collections::BTreeMap::new();
    env_map.insert("API_SECRET".to_owned(), "super-secret-env-val".to_owned());
    let send = Request::Send {
        session_id: "s1".into(),
        request_id: "r1".into(),
        text: "ping".into(),
        provider: Some(TurnProvider::Configured {
            provider: Some(Box::new(ProviderSnapshot {
                provider: serde_json::from_value(serde_json::json!({
                    "id": "p1",
                    "name": "Custom",
                    "protocol": ProviderProtocol::AnthropicMessages,
                    "base_url": "https://api.example.test",
                    "model": "claude-sonnet",
                    "auth": ProviderAuth::Bearer,
                    "has_credential": true
                }))
                .unwrap(),
                credential: "top-secret-bearer-token".into(),
            })),
            environment: AgentEnvironment(env_map),
        }),
        model: Some("claude-sonnet".into()),
        effort: Some(Effort::High),
        permission_mode: Some("default".into()),
    };
    let debug_repr = format!("{send:?}");
    assert!(!debug_repr.contains("top-secret-bearer-token"));
    assert!(!debug_repr.contains("super-secret-env-val"));

    let wire = serde_json::to_string(&send).expect("serialize send");
    assert!(
        !wire.contains('\n'),
        "line-framed protocol must not embed raw newlines"
    );
    let decoded: Request = serde_json::from_str(&wire).expect("deserialize send");
    assert!(matches!(
        decoded,
        Request::Send {
            effort: Some(Effort::High),
            ..
        }
    ));

    // Lifecycle pre-Hello framing roundtrip.
    let claim = lifecycle::Request::CloseOwnedResources {
        server_id: "srv-1".into(),
        owner_id: "owner-1".into(),
        resources: vec![
            lifecycle::Resource::AgentSession("s1".into()),
            lifecycle::Resource::Terminal("t1".into()),
        ],
    };
    let claim_json = serde_json::to_string(&claim).unwrap();
    let claim_back: lifecycle::Request = serde_json::from_str(&claim_json).unwrap();
    match claim_back {
        lifecycle::Request::CloseOwnedResources { resources, .. } => {
            assert_eq!(resources.len(), 2);
            assert_eq!(resources[0].id(), "s1");
            assert_eq!(resources[1].id(), "t1");
        }
        _ => panic!("expected CloseOwnedResources"),
    }

    let event = EventKind::Text { text: "ok".into() };
    let event_back: EventKind =
        serde_json::from_str(&serde_json::to_string(&event).unwrap()).unwrap();
    assert!(matches!(event_back, EventKind::Text { text } if text == "ok"));
}
