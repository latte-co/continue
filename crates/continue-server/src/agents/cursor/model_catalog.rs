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
                    Ok(text) => match catalog_text(&text) {
                        Ok(legacy) => {
                            catalog = include_legacy_selection(catalog, selected, legacy);
                        }
                        Err(error) => tracing::debug!(%error, "Cursor legacy catalog parse failed"),
                    },
                    Err(error) => tracing::debug!(%error, "Cursor legacy catalog probe failed"),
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
            return acp_catalog(&message["result"]);
        }
        bail!("Cursor ACP 元数据消息超出限制")
    })
    .await;

    let _ = nix::sys::signal::killpg(
        nix::unistd::Pid::from_raw(pid),
        nix::sys::signal::Signal::SIGKILL,
    );
    let _ = group.child.wait().await;
    let stderr_bytes = stderr_task.await.unwrap_or_default();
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
}
