//! Cursor model discovery. ACP supplies canonical parameterized IDs; the text
//! catalog remains a compatibility fallback and validates legacy display IDs.
use anyhow::{Context, Result, bail};
use continue_protocol::{AgentEnvironment, Effort, Response};
use futures_util::StreamExt;
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::PathBuf, time::Duration};
use tokio::io::AsyncWriteExt;
use tokio_util::codec::{FramedRead, LinesCodec};

use super::{output, spawn_output};

const MAX_MODELS: usize = 256;
const ACP_TIMEOUT: Duration = Duration::from_secs(12);
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);
const ACP_OUTPUT_LIMIT: u64 = 512 * 1024;

pub(crate) async fn models(
    binary: &str,
    path: Option<&str>,
    selected: Option<&str>,
    environment: &AgentEnvironment,
) -> Result<Response> {
    match acp_models(binary, path, environment).await {
        Ok(mut catalog) => {
            if selected.is_some_and(|selected| !response_contains(&catalog, selected)) {
                // Existing sessions persist display IDs from `cursor-agent models`.
                // They remain valid launch aliases, but only retain one when the
                // current text catalog still lists it.
                match output(binary, &["models"], path, environment).await {
                    Ok(text) => {
                        let legacy = catalog_text(&text)
                            .context("无法核对 Cursor 旧模型目录，请稍后重试")?;
                        catalog = include_legacy_selection(catalog, selected, legacy);
                    }
                    Err(error) => {
                        return Err(error).context("无法核对 Cursor 旧模型目录，请稍后重试");
                    }
                }
            }
            Ok(catalog)
        }
        Err(error) => {
            tracing::debug!(%error, "Cursor ACP catalog unavailable; using text models");
            catalog_text(&output(binary, &["models"], path, environment).await?)
        }
    }
}

pub(crate) async fn validate_selection(
    binary: &str,
    path: Option<&str>,
    selected: Option<&str>,
    effort: Option<Effort>,
    environment: &AgentEnvironment,
) -> Result<()> {
    if effort.is_some() {
        bail!("Cursor Agent 不支持独立 effort");
    }
    if let Some(selected) = selected {
        let Response::Models { models, .. } =
            models(binary, path, Some(selected), environment).await?
        else {
            unreachable!("Cursor catalog always returns Models")
        };
        if !models.iter().any(|model| model == selected) {
            bail!("Cursor 原生模型不支持所选 ID");
        }
    }
    Ok(())
}

fn response_contains(response: &Response, selected: &str) -> bool {
    match response {
        Response::Models { models, .. } => models.iter().any(|model| model == selected),
        _ => false,
    }
}

pub(crate) fn include_legacy_selection(
    mut canonical: Response,
    selected: Option<&str>,
    legacy: Response,
) -> Response {
    let Some(selected) = selected else {
        return canonical;
    };
    let Response::Models {
        models,
        model_labels,
        ..
    } = &mut canonical
    else {
        return canonical;
    };
    if models.iter().any(|model| model == selected) {
        return canonical;
    }
    let Response::Models {
        models: legacy_models,
        model_labels: legacy_labels,
        ..
    } = legacy
    else {
        return canonical;
    };
    if !legacy_models.iter().any(|model| model == selected) {
        return canonical;
    }
    models.push(selected.to_owned());
    model_labels.insert(
        selected.to_owned(),
        legacy_labels
            .get(selected)
            .cloned()
            .unwrap_or_else(|| selected.to_owned()),
    );
    canonical
}

#[cfg(test)]
pub(crate) fn catalog(output: &str, _selected: Option<&str>) -> Result<Response> {
    catalog_text(output)
}

fn catalog_text(output: &str) -> Result<Response> {
    let mut lines = output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty());
    if lines.next() != Some("Available models") {
        bail!("Cursor 未返回有效模型目录");
    }
    let mut models = Vec::new();
    let mut labels = BTreeMap::new();
    let mut default_model = None;
    for line in lines {
        if line.starts_with("Tip:") {
            break;
        }
        let (id, label) = line.split_once(" - ").context("Cursor 模型目录行无效")?;
        if !valid_model_id(id) || label.is_empty() {
            bail!("Cursor 模型 ID/label 无效");
        }
        if labels.contains_key(id) || models.len() >= MAX_MODELS {
            bail!("Cursor 模型目录重复或超出限制");
        }
        let (label, default) = parse_text_label(label);
        if label.is_empty() {
            bail!("Cursor 模型 label 为空");
        }
        if default {
            if default_model.is_some() {
                bail!("Cursor 模型目录包含多个 default");
            }
            default_model = Some(id.to_owned());
        }
        models.push(id.to_owned());
        labels.insert(id.to_owned(), label.to_owned());
    }
    if models.is_empty() {
        bail!("Cursor 模型目录为空");
    }
    Ok(Response::Models {
        models,
        provider: None,
        default_model,
        effort_levels: vec![],
        model_labels: labels,
        model_variants: None,
    })
}

fn parse_text_label(label: &str) -> (&str, bool) {
    let Some((base, suffix)) = label.rsplit_once(" (") else {
        return (label, false);
    };
    let Some(markers) = suffix.strip_suffix(')') else {
        return (label, false);
    };
    let markers: Vec<_> = markers.split(',').map(str::trim).collect();
    if markers.is_empty()
        || !markers
            .iter()
            .all(|marker| matches!(*marker, "current" | "default"))
    {
        return (label, false);
    }
    let default = markers.contains(&"default");
    (base.trim_end(), default)
}

fn valid_model_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 512 && !id.chars().any(|c| c.is_control() || c.is_whitespace())
}

pub(crate) fn acp_catalog(result: &Value) -> Result<Response> {
    let model_option = result["configOptions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|option| option["id"] == "model" && option["type"] == "select");
    let current = model_option
        .and_then(|option| option["currentValue"].as_str())
        .or_else(|| result["models"]["currentModelId"].as_str());
    let empty = Vec::new();
    let choices = model_option
        .and_then(|option| option["options"].as_array())
        .unwrap_or(&empty);
    let mut references = Vec::new();
    for choice in choices {
        if choice.get("value").is_none()
            && let Some(group) = choice["options"].as_array()
        {
            references.extend(group.iter());
            continue;
        }
        references.push(choice);
    }
    if references.is_empty()
        && let Some(models) = result["models"]["availableModels"].as_array()
    {
        references.extend(models.iter());
    }
    if references.is_empty() {
        bail!("Cursor ACP 未返回模型列表");
    }

    let mut models = Vec::new();
    let mut labels = BTreeMap::new();
    for choice in references {
        let id = choice["value"]
            .as_str()
            .or_else(|| choice["modelId"].as_str())
            .context("Cursor ACP 模型 ID 缺失")?;
        if !valid_model_id(id) || labels.contains_key(id) || models.len() >= MAX_MODELS {
            bail!("Cursor ACP 模型目录重复、无效或超出限制");
        }
        let label = choice["name"]
            .as_str()
            .filter(|name| !name.is_empty() && name.len() <= 256)
            .unwrap_or(id);
        models.push(id.to_owned());
        labels.insert(id.to_owned(), label.to_owned());
    }
    let default_model = current
        .filter(|id| labels.contains_key(*id))
        .map(str::to_owned);
    Ok(Response::Models {
        models,
        provider: None,
        default_model,
        effort_levels: vec![],
        model_labels: labels,
        model_variants: None,
    })
}

async fn acp_models(
    binary: &str,
    path: Option<&str>,
    environment: &AgentEnvironment,
) -> Result<Response> {
    let cwd = absolute_cwd(path)?;
    let (mut group, redactor) =
        spawn_output(binary, &["acp"], path, environment, None, true).await?;
    let pid = group.pid;
    let mut input = group
        .child
        .stdin
        .take()
        .context("Cursor ACP stdin missing")?;
    let mut output = FramedRead::new(
        group
            .child
            .stdout
            .take()
            .context("Cursor ACP stdout missing")?,
        LinesCodec::new_with_max_length(ACP_OUTPUT_LIMIT as usize),
    );
    let mut stderr = group
        .child
        .stderr
        .take()
        .context("Cursor ACP stderr missing")?;
    let stderr_task = tokio::spawn(async move {
        crate::agents::process_io::drain_bounded(&mut stderr, ACP_OUTPUT_LIMIT as usize).await
    });
    let mut created_session_id = None;
    let outcome = tokio::time::timeout(ACP_TIMEOUT, async {
        send_json(
            &mut input,
            json!({
                "jsonrpc": "2.0", "id": 1, "method": "initialize",
                "params": {
                    "protocolVersion": 1,
                    "clientInfo": {"name": "continue", "version": "0.1.0"},
                    "clientCapabilities": {}
                }
            }),
        )
        .await?;
        let mut expected = 1u64;
        let mut bytes = 0usize;
        for _ in 0..128 {
            let line = output
                .next()
                .await
                .context("Cursor ACP 在返回模型列表前退出")??;
            bytes += line.len();
            if bytes > ACP_OUTPUT_LIMIT as usize {
                bail!("Cursor ACP 模型列表超出限制");
            }
            let line = redactor.text(&line);
            let message: Value = serde_json::from_str(&line)?;
            if message.get("method").is_some() && message.get("id").is_some() {
                send_json(
                    &mut input,
                    json!({"jsonrpc":"2.0","id":message["id"],"error":{
                        "code":-32601,"message":"Continue metadata probe does not implement this client method"
                    }}),
                )
                .await?;
                continue;
            }
            if message.get("id").and_then(Value::as_u64) != Some(expected) {
                continue;
            }
            if message.get("error").is_some() {
                bail!("Cursor ACP 模型读取失败，请检查 CLI 版本和登录状态");
            }
            if expected == 1 {
                send_json(
                    &mut input,
                    json!({
                        "jsonrpc":"2.0", "id":2, "method":"session/new",
                        "params": {"cwd":cwd, "mcpServers":[]}
                    }),
                )
                .await?;
                expected = 2;
                continue;
            }
            created_session_id = message["result"]["sessionId"]
                .as_str()
                .map(str::to_owned);
            return acp_catalog(&message["result"]);
        }
        bail!("Cursor ACP 元数据消息超出限制")
    })
    .await;

    let stderr_bytes = reap_acp_probe(pid, &mut group, stderr_task).await?;
    if let Some(session_id) = created_session_id {
        let config = cursor_config_dir(environment, path)?;
        remove_created_session(&config, &session_id).await?;
    }
    let stderr = redactor.text(&String::from_utf8_lossy(&stderr_bytes));
    let result = outcome.context("Cursor ACP 模型读取超时")?;
    if let Err(error) = &result
        && !stderr.trim().is_empty()
    {
        let summary: String = stderr.chars().take(4096).collect();
        tracing::debug!(error = %error, stderr = %summary.trim(), "Cursor ACP catalog probe failed");
    }
    result
}

async fn reap_acp_probe(
    pid: i32,
    group: &mut crate::runtime::Group,
    mut stderr_task: tokio::task::JoinHandle<Vec<u8>>,
) -> Result<Vec<u8>> {
    let deadline = tokio::time::Instant::now() + CLEANUP_TIMEOUT;
    let mut reaped = false;
    let mut wait_error = None;
    while !reaped {
        // Keep the child unreaped while signalling: its PID/PGID cannot be
        // reused until try_wait returns Some. Repeated signals also catch a
        // descendant forked just before the previous SIGKILL was delivered.
        let _ = nix::sys::signal::killpg(
            nix::unistd::Pid::from_raw(pid),
            nix::sys::signal::Signal::SIGKILL,
        );
        match group.child.try_wait() {
            Ok(Some(_)) => reaped = true,
            Ok(None) => {}
            Err(error) => {
                wait_error = Some(error);
                break;
            }
        }
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    if !reaped {
        let _ = group.child.start_kill();
        stderr_task.abort();
        let _ = stderr_task.await;
        if let Some(error) = wait_error {
            return Err(error).context("Cursor ACP 进程回收失败");
        }
        bail!("Cursor ACP 进程回收超时");
    }
    match tokio::time::timeout(CLEANUP_TIMEOUT, &mut stderr_task).await {
        Ok(Ok(bytes)) => Ok(bytes),
        Ok(Err(error)) => Err(error).context("Cursor ACP stderr 读取任务失败"),
        Err(_) => {
            stderr_task.abort();
            let _ = stderr_task.await;
            bail!("Cursor ACP stderr 读取回收超时");
        }
    }
}

fn cursor_config_dir(environment: &AgentEnvironment, path: Option<&str>) -> Result<PathBuf> {
    let configured =
        crate::agent_environment::configured_variable("CURSOR_CONFIG_DIR", environment)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                crate::agent_environment::configured_variable("XDG_CONFIG_HOME", environment)
                    .filter(|value| !value.is_empty())
                    .map(|home| PathBuf::from(home).join("cursor"))
            })
            .or_else(|| {
                crate::agent_environment::configured_variable("HOME", environment)
                    .filter(|value| !value.is_empty())
                    .map(|home| PathBuf::from(home).join(".cursor"))
            })
            .context("无法定位 Cursor 配置目录，不能清理 ACP 探针会话")?;
    if configured.is_absolute() {
        return Ok(configured);
    }
    Ok(PathBuf::from(absolute_cwd(path)?).join(configured))
}

/// Cursor ACP has no session-delete method in current CLI builds. Remove only
/// the exact directory returned by this probe's `session/new` after reaping.
async fn remove_created_session(config_dir: &std::path::Path, session_id: &str) -> Result<()> {
    if session_id.is_empty()
        || session_id.len() > 64
        || !session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        bail!("Cursor ACP 返回的会话 ID 无效，拒绝清理");
    }
    let directory = config_dir.join("acp-sessions").join(session_id);
    match tokio::fs::symlink_metadata(&directory).await {
        Ok(metadata) if metadata.file_type().is_dir() => {}
        Ok(_) => bail!("Cursor ACP 会话清理目标不是普通目录"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(error).with_context(|| {
                format!("无法读取 Cursor ACP 探针会话目录：{}", directory.display())
            });
        }
    }
    tokio::fs::remove_dir_all(&directory)
        .await
        .with_context(|| format!("无法清理 Cursor ACP 探针会话：{}", directory.display()))
}

fn absolute_cwd(path: Option<&str>) -> Result<String> {
    let cwd = match path {
        Some(path) if PathBuf::from(path).is_absolute() => PathBuf::from(path),
        Some(path) => std::env::current_dir()?.join(path),
        None => std::env::current_dir()?,
    };
    Ok(cwd.to_string_lossy().into_owned())
}

async fn send_json(input: &mut tokio::process::ChildStdin, value: Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(&value)?;
    bytes.push(b'\n');
    input.write_all(&bytes).await?;
    input.flush().await?;
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn fixture(body: &str) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cursor-agent-fixture");
        std::fs::write(&path, body).unwrap();
        let mut permissions = std::fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&path, permissions).unwrap();
        (dir, path)
    }

    fn environment(config: &std::path::Path) -> AgentEnvironment {
        AgentEnvironment(BTreeMap::from([(
            "CURSOR_CONFIG_DIR".to_owned(),
            config.to_string_lossy().into_owned(),
        )]))
    }

    #[tokio::test]
    async fn acp_probe_reads_canonical_catalog_and_reaps_its_process_group() {
        let (dir, binary) = fixture(
            r#"#!/bin/sh
set -eu
IFS= read -r init
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
IFS= read -r new
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"configOptions":[{"id":"model","type":"select","currentValue":"canonical[effort=high]","options":[{"value":"canonical[effort=high]","name":"Canonical High"}]}]}}'
sleep 30
"#,
        );
        let response = acp_models(
            binary.to_str().unwrap(),
            Some(dir.path().to_str().unwrap()),
            &AgentEnvironment::default(),
        )
        .await
        .unwrap();
        let Response::Models {
            models,
            default_model,
            model_labels,
            ..
        } = response
        else {
            panic!()
        };
        assert_eq!(models, ["canonical[effort=high]"]);
        assert_eq!(default_model.as_deref(), Some("canonical[effort=high]"));
        assert_eq!(model_labels["canonical[effort=high]"], "Canonical High");
    }

    #[tokio::test]
    async fn unavailable_acp_catalog_falls_back_to_bounded_text_discovery() {
        let (dir, binary) = fixture(
            r#"#!/bin/sh
if [ "$1" = "acp" ]; then
    printf 'ACP unavailable\n' >&2
    exit 1
fi
printf 'Available models\nlegacy - Legacy (default)\n'
"#,
        );
        let response = models(
            binary.to_str().unwrap(),
            Some(dir.path().to_str().unwrap()),
            None,
            &AgentEnvironment::default(),
        )
        .await
        .unwrap();
        let Response::Models {
            models,
            default_model,
            ..
        } = response
        else {
            panic!()
        };
        assert_eq!(models, ["legacy"]);
        assert_eq!(default_model.as_deref(), Some("legacy"));
    }

    #[tokio::test]
    async fn acp_catalog_values_are_redacted_before_protocol_parsing() {
        let secret = "fixture-cursor-token";
        let body = r#"#!/bin/sh
set -eu
IFS= read -r init
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
IFS= read -r new
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"redaction-probe","configOptions":[{"id":"model","type":"select","currentValue":"model-__SECRET__","options":[{"value":"model-__SECRET__","name":"Label __SECRET__"}]}]}}'
sleep 30
"#
        .replace("__SECRET__", secret);
        let (dir, binary) = fixture(&body);
        let config = dir.path().join("cursor-config");
        let mut environment = environment(&config);
        environment
            .0
            .insert("CURSOR_FIXTURE_TOKEN".to_owned(), secret.to_owned());
        let response = acp_models(
            binary.to_str().unwrap(),
            Some(dir.path().to_str().unwrap()),
            &environment,
        )
        .await
        .unwrap();
        let rendered = format!("{response:?}");
        assert!(!rendered.contains(secret), "{rendered}");
        assert!(rendered.contains("[redacted]"), "{rendered}");
    }

    #[tokio::test]
    async fn acp_probe_removes_only_its_created_session_directory() {
        let (dir, binary) = fixture(
            r#"#!/bin/sh
set -eu
IFS= read -r init
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
IFS= read -r new
session_dir="$CURSOR_CONFIG_DIR/acp-sessions/probe-session"
mkdir -p "$session_dir"
printf 'probe' > "$session_dir/store.db"
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"probe-session","configOptions":[{"id":"model","type":"select","options":[{"value":"canonical","name":"Canonical"}]}]}}'
sleep 30
"#,
        );
        let config = dir.path().join("cursor-config");
        let unrelated = config.join("acp-sessions/unrelated-session");
        std::fs::create_dir_all(&unrelated).unwrap();
        let response = acp_models(
            binary.to_str().unwrap(),
            Some(dir.path().to_str().unwrap()),
            &environment(&config),
        )
        .await
        .unwrap();
        assert!(matches!(response, Response::Models { .. }));
        assert!(!config.join("acp-sessions/probe-session").exists());
        assert!(unrelated.exists());
    }

    #[tokio::test]
    async fn escaped_stderr_descendant_cannot_delay_probe_cleanup_indefinitely() {
        let (dir, binary) = fixture(
            r#"#!/usr/bin/env python3
import json
import os
import subprocess
import sys

sys.stdin.readline()
print(json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"protocolVersion": 1}}), flush=True)
sys.stdin.readline()
child = subprocess.Popen(["sleep", "30"], start_new_session=True)
with open("escaped-stderr-pid", "w", encoding="ascii") as pid_file:
    pid_file.write(str(child.pid))
print(json.dumps({"jsonrpc": "2.0", "id": 2, "result": {
    "configOptions": [{"id": "model", "type": "select", "options": [
        {"value": "canonical", "name": "Canonical"}
    ]}]
}}), flush=True)
"#,
        );
        let config = dir.path().join("cursor-config");
        let result = acp_models(
            binary.to_str().unwrap(),
            Some(dir.path().to_str().unwrap()),
            &environment(&config),
        )
        .await;
        let descendant_pid: i32 = std::fs::read_to_string(dir.path().join("escaped-stderr-pid"))
            .unwrap()
            .parse()
            .unwrap();
        let _ = nix::sys::signal::kill(
            nix::unistd::Pid::from_raw(descendant_pid),
            nix::sys::signal::Signal::SIGKILL,
        );
        let error = result.unwrap_err().to_string();
        assert!(error.contains("stderr 读取回收超时"), "{error}");
    }

    #[tokio::test]
    async fn failed_legacy_probe_does_not_confirm_delisting_and_can_retry() {
        let (dir, binary) = fixture(
            r#"#!/bin/sh
set -eu
if [ "$1" = "models" ]; then
    if [ -f cursor-text-fails ]; then
        exit 1
    fi
    printf 'Available models\nlegacy-selected - Legacy Selected\n'
    exit 0
fi
IFS= read -r init
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
IFS= read -r new
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"legacy-probe","configOptions":[{"id":"model","type":"select","options":[{"value":"canonical","name":"Canonical"}]}]}}'
sleep 30
"#,
        );
        let config = dir.path().join("cursor-config");
        let environment = environment(&config);
        std::fs::write(dir.path().join("cursor-text-fails"), []).unwrap();
        let error = models(
            binary.to_str().unwrap(),
            Some(dir.path().to_str().unwrap()),
            Some("legacy-selected"),
            &environment,
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(error.contains("无法核对 Cursor 旧模型目录"), "{error}");

        std::fs::remove_file(dir.path().join("cursor-text-fails")).unwrap();
        let response = models(
            binary.to_str().unwrap(),
            Some(dir.path().to_str().unwrap()),
            Some("legacy-selected"),
            &environment,
        )
        .await
        .unwrap();
        let Response::Models { models, .. } = response else {
            panic!()
        };
        assert_eq!(models, ["canonical", "legacy-selected"]);
    }
}
