//! Direct HTTP model client (`AnthropicMessages`, `OpenaiResponses`, `OpenaiChat`) for Assistant Brains.
use anyhow::{Context, Result, bail};
use continue_config::reqwest;
use continue_protocol::{Effort, ProviderAuth, ProviderProtocol, ProviderSnapshot};
use serde_json::{Value, json};
use std::time::Duration;

const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug)]
pub(crate) struct HttpAuthFailed(pub u16);

impl std::fmt::Display for HttpAuthFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "上游模型提供商鉴权失败（HTTP {}），请检查 API Key 或凭据状态",
            self.0
        )
    }
}

impl std::error::Error for HttpAuthFailed {}

#[derive(Clone, Debug)]
pub(crate) struct BrainToolSpec {
    pub name: &'static str,
    pub description: &'static str,
    pub input_schema: Value,
}

#[derive(Clone, Debug)]
pub(crate) struct BrainToolCall {
    pub id: String,
    pub name: String,
    pub input: Value,
}

#[derive(Clone, Debug)]
pub(crate) enum BrainTurnMessage {
    User {
        text: String,
    },
    Assistant {
        text: String,
        tool_calls: Vec<BrainToolCall>,
    },
    ToolResults {
        /// `(tool_call_id, output_text, is_error)`
        results: Vec<(String, String, bool)>,
    },
}

#[derive(Clone, Debug, Default)]
pub(crate) struct BrainStepResponse {
    pub text: String,
    pub tool_calls: Vec<BrainToolCall>,
    pub input_tokens: u64,
    pub output_tokens: u64,
}

fn build_endpoint_url(base_url: &str, protocol: &ProviderProtocol) -> Result<String> {
    let mut url = reqwest::Url::parse(base_url.trim()).context("无效的模型提供商 Base URL")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        bail!("模型提供商 Base URL 必须是无内嵌凭据的 HTTP(S) 地址");
    }
    let base_path = url.path().trim_end_matches('/');
    let next_path = match protocol {
        ProviderProtocol::AnthropicMessages => {
            if base_path.is_empty() {
                "/v1/messages".to_owned()
            } else if base_path.ends_with("/v1") {
                format!("{base_path}/messages")
            } else {
                format!("{base_path}/v1/messages")
            }
        }
        ProviderProtocol::OpenaiResponses => {
            if base_path.is_empty() {
                "/v1/responses".to_owned()
            } else {
                format!("{base_path}/responses")
            }
        }
        ProviderProtocol::OpenaiChat => {
            if base_path.is_empty() {
                "/v1/chat/completions".to_owned()
            } else {
                format!("{base_path}/chat/completions")
            }
        }
    };
    url.set_path(&next_path);
    Ok(url.into())
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn complete_control_step(
    client: &reqwest::Client,
    snapshot: &ProviderSnapshot,
    model: &str,
    effort: Option<Effort>,
    static_system_prompt: &str,
    dynamic_system_context: &str,
    tools: &[BrainToolSpec],
    messages: &[BrainTurnMessage],
    step_timeout: Duration,
) -> Result<BrainStepResponse> {
    let url = build_endpoint_url(&snapshot.provider.base_url, &snapshot.provider.protocol)?;
    let body = match snapshot.provider.protocol {
        ProviderProtocol::AnthropicMessages => build_anthropic_body(
            model,
            effort,
            static_system_prompt,
            dynamic_system_context,
            tools,
            messages,
        ),
        ProviderProtocol::OpenaiResponses => build_openai_responses_body(
            model,
            effort,
            static_system_prompt,
            dynamic_system_context,
            tools,
            messages,
        ),
        ProviderProtocol::OpenaiChat => build_openai_chat_body(
            model,
            static_system_prompt,
            dynamic_system_context,
            tools,
            messages,
        ),
    };

    let mut req = client
        .post(&url)
        .timeout(step_timeout)
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&body)?);
    req = match snapshot.provider.auth {
        ProviderAuth::None => req,
        ProviderAuth::Bearer => req.bearer_auth(&snapshot.credential),
        ProviderAuth::ApiKey => req.header("x-api-key", &snapshot.credential),
    };
    if snapshot.provider.protocol == ProviderProtocol::AnthropicMessages {
        req = req.header("anthropic-version", "2023-06-01");
    }

    let mut resp = req.send().await.map_err(|err| {
        anyhow::anyhow!(
            "请求助理推理模型失败：{}",
            continue_log::redact_secrets(&err.to_string())
        )
    })?;

    let status = resp.status();
    if matches!(status.as_u16(), 401 | 403) {
        return Err(HttpAuthFailed(status.as_u16()).into());
    }

    let mut raw = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|err| {
        anyhow::anyhow!(
            "读取模型响应中断：{}",
            continue_log::redact_secrets(&err.to_string())
        )
    })? {
        if raw.len() + chunk.len() > MAX_RESPONSE_BYTES {
            bail!("助理推理模型单步响应超过 4 MiB 上限");
        }
        raw.extend_from_slice(&chunk);
    }

    if !status.is_success() {
        let preview = continue_log::clip_utf8(
            &continue_log::redact_secrets(&String::from_utf8_lossy(&raw)),
            512,
        );
        bail!(
            "助理推理模型返回错误（HTTP {}）：{}",
            status.as_u16(),
            preview
        );
    }

    let parsed: Value = serde_json::from_slice(&raw)
        .map_err(|_| anyhow::anyhow!("助理推理模型返回了非 JSON 格式响应"))?;

    match snapshot.provider.protocol {
        ProviderProtocol::AnthropicMessages => parse_anthropic_response(&parsed),
        ProviderProtocol::OpenaiResponses => parse_openai_responses(&parsed),
        ProviderProtocol::OpenaiChat => parse_openai_chat(&parsed),
    }
}

fn build_anthropic_body(
    model: &str,
    _effort: Option<Effort>,
    static_system: &str,
    dynamic_system: &str,
    tools: &[BrainToolSpec],
    messages: &[BrainTurnMessage],
) -> Value {
    let mut tool_defs = Vec::with_capacity(tools.len());
    for (idx, tool) in tools.iter().enumerate() {
        let mut entry = json!({
            "name": tool.name,
            "description": tool.description,
            "input_schema": tool.input_schema,
        });
        if idx + 1 == tools.len() {
            entry["cache_control"] = json!({ "type": "ephemeral" });
        }
        tool_defs.push(entry);
    }

    let mut system_blocks = vec![json!({
        "type": "text",
        "text": static_system,
        "cache_control": { "type": "ephemeral" }
    })];
    if !dynamic_system.trim().is_empty() {
        system_blocks.push(json!({
            "type": "text",
            "text": dynamic_system,
        }));
    }

    let mut wire_messages = Vec::with_capacity(messages.len());
    for msg in messages {
        match msg {
            BrainTurnMessage::User { text } => {
                wire_messages.push(json!({
                    "role": "user",
                    "content": text,
                }));
            }
            BrainTurnMessage::Assistant { text, tool_calls } => {
                let mut blocks = Vec::new();
                if !text.trim().is_empty() {
                    blocks.push(json!({
                        "type": "text",
                        "text": text,
                    }));
                }
                for call in tool_calls {
                    blocks.push(json!({
                        "type": "tool_use",
                        "id": call.id,
                        "name": call.name,
                        "input": call.input,
                    }));
                }
                if !blocks.is_empty() {
                    wire_messages.push(json!({
                        "role": "assistant",
                        "content": blocks,
                    }));
                }
            }
            BrainTurnMessage::ToolResults { results } => {
                let blocks: Vec<Value> = results
                    .iter()
                    .map(|(id, content, is_error)| {
                        json!({
                            "type": "tool_result",
                            "tool_use_id": id,
                            "content": content,
                            "is_error": is_error,
                        })
                    })
                    .collect();
                wire_messages.push(json!({
                    "role": "user",
                    "content": blocks,
                }));
            }
        }
    }

    json!({
        "model": model,
        "max_tokens": 4096,
        "system": system_blocks,
        "tools": tool_defs,
        "messages": wire_messages,
    })
}

fn parse_anthropic_response(v: &Value) -> Result<BrainStepResponse> {
    let mut out = BrainStepResponse::default();
    if let Some(usage) = v.get("usage") {
        out.input_tokens = usage
            .get("input_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            .saturating_add(
                usage
                    .get("cache_read_input_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
            );
        out.output_tokens = usage
            .get("output_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0);
    }
    if let Some(blocks) = v.get("content").and_then(Value::as_array) {
        for block in blocks {
            match block.get("type").and_then(Value::as_str) {
                Some("text") => {
                    if let Some(t) = block.get("text").and_then(Value::as_str) {
                        if !out.text.is_empty() && !t.is_empty() {
                            out.text.push('\n');
                        }
                        out.text.push_str(t);
                    }
                }
                Some("tool_use") => {
                    let id = block
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("call_0")
                        .to_owned();
                    let name = block
                        .get("name")
                        .and_then(Value::as_str)
                        .context("Anthropic tool_use 缺少 name")?
                        .to_owned();
                    let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
                    out.tool_calls.push(BrainToolCall { id, name, input });
                }
                _ => {}
            }
        }
    }
    Ok(out)
}

fn build_openai_responses_body(
    model: &str,
    effort: Option<Effort>,
    static_system: &str,
    dynamic_system: &str,
    tools: &[BrainToolSpec],
    messages: &[BrainTurnMessage],
) -> Value {
    let instructions = if dynamic_system.trim().is_empty() {
        static_system.to_owned()
    } else {
        format!("{static_system}\n\n{dynamic_system}")
    };
    let tool_defs: Vec<Value> = tools
        .iter()
        .map(|t| {
            json!({
                "type": "function",
                "name": t.name,
                "description": t.description,
                "parameters": t.input_schema,
            })
        })
        .collect();

    let mut input_items = Vec::new();
    for msg in messages {
        match msg {
            BrainTurnMessage::User { text } => {
                input_items.push(json!({
                    "role": "user",
                    "content": text,
                }));
            }
            BrainTurnMessage::Assistant { text, tool_calls } => {
                if !text.trim().is_empty() {
                    input_items.push(json!({
                        "role": "assistant",
                        "content": text,
                    }));
                }
                for call in tool_calls {
                    input_items.push(json!({
                        "type": "function_call",
                        "call_id": call.id,
                        "name": call.name,
                        "arguments": serde_json::to_string(&call.input).unwrap_or_else(|_| "{}".into()),
                    }));
                }
            }
            BrainTurnMessage::ToolResults { results } => {
                for (id, output, _) in results {
                    input_items.push(json!({
                        "type": "function_call_output",
                        "call_id": id,
                        "output": output,
                    }));
                }
            }
        }
    }

    let mut body = json!({
        "model": model,
        "instructions": instructions,
        "input": input_items,
        "tools": tool_defs,
    });
    if let Some(eff) = effort {
        let mapped = match eff {
            Effort::Low => "low",
            Effort::Medium => "medium",
            Effort::High | Effort::Xhigh | Effort::Max => "high",
        };
        body["reasoning"] = json!({ "effort": mapped });
    }
    body
}

fn parse_openai_responses(v: &Value) -> Result<BrainStepResponse> {
    let mut out = BrainStepResponse::default();
    if let Some(usage) = v.get("usage") {
        out.input_tokens = usage
            .get("input_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        out.output_tokens = usage
            .get("output_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0);
    }
    if let Some(items) = v.get("output").and_then(Value::as_array) {
        for item in items {
            match item.get("type").and_then(Value::as_str) {
                Some("message") => {
                    if let Some(contents) = item.get("content").and_then(Value::as_array) {
                        for part in contents {
                            if let Some(t) = part
                                .get("text")
                                .or_else(|| part.get("output_text"))
                                .and_then(Value::as_str)
                            {
                                if !out.text.is_empty() && !t.is_empty() {
                                    out.text.push('\n');
                                }
                                out.text.push_str(t);
                            }
                        }
                    }
                }
                Some("function_call") => {
                    let id = item
                        .get("call_id")
                        .or_else(|| item.get("id"))
                        .and_then(Value::as_str)
                        .unwrap_or("call_0")
                        .to_owned();
                    let name = item
                        .get("name")
                        .and_then(Value::as_str)
                        .context("OpenAI Responses function_call 缺少 name")?
                        .to_owned();
                    let args_raw = item
                        .get("arguments")
                        .and_then(Value::as_str)
                        .unwrap_or("{}");
                    let input: Value = serde_json::from_str(args_raw).unwrap_or_else(|_| json!({}));
                    out.tool_calls.push(BrainToolCall { id, name, input });
                }
                _ => {}
            }
        }
    } else if let Some(t) = v.get("output_text").and_then(Value::as_str) {
        out.text = t.to_owned();
    }
    Ok(out)
}

fn build_openai_chat_body(
    model: &str,
    static_system: &str,
    dynamic_system: &str,
    tools: &[BrainToolSpec],
    messages: &[BrainTurnMessage],
) -> Value {
    let system_text = if dynamic_system.trim().is_empty() {
        static_system.to_owned()
    } else {
        format!("{static_system}\n\n{dynamic_system}")
    };
    let tool_defs: Vec<Value> = tools
        .iter()
        .map(|t| {
            json!({
                "type": "function",
                "function": {
                    "name": t.name,
                    "description": t.description,
                    "parameters": t.input_schema,
                }
            })
        })
        .collect();

    let mut wire_messages = vec![json!({
        "role": "system",
        "content": system_text,
    })];
    for msg in messages {
        match msg {
            BrainTurnMessage::User { text } => {
                wire_messages.push(json!({
                    "role": "user",
                    "content": text,
                }));
            }
            BrainTurnMessage::Assistant { text, tool_calls } => {
                let mut entry = json!({ "role": "assistant" });
                if !text.trim().is_empty() {
                    entry["content"] = Value::String(text.clone());
                } else {
                    entry["content"] = Value::Null;
                }
                if !tool_calls.is_empty() {
                    entry["tool_calls"] = Value::Array(
                        tool_calls
                            .iter()
                            .map(|c| {
                                json!({
                                    "id": c.id,
                                    "type": "function",
                                    "function": {
                                        "name": c.name,
                                        "arguments": serde_json::to_string(&c.input).unwrap_or_else(|_| "{}".into()),
                                    }
                                })
                            })
                            .collect(),
                    );
                }
                wire_messages.push(entry);
            }
            BrainTurnMessage::ToolResults { results } => {
                for (id, output, _) in results {
                    wire_messages.push(json!({
                        "role": "tool",
                        "tool_call_id": id,
                        "content": output,
                    }));
                }
            }
        }
    }

    json!({
        "model": model,
        "messages": wire_messages,
        "tools": tool_defs,
    })
}

fn parse_openai_chat(v: &Value) -> Result<BrainStepResponse> {
    let mut out = BrainStepResponse::default();
    if let Some(usage) = v.get("usage") {
        out.input_tokens = usage
            .get("prompt_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        out.output_tokens = usage
            .get("completion_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0);
    }
    if let Some(message) = v
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|choice| choice.get("message"))
    {
        if let Some(content) = message.get("content").and_then(Value::as_str) {
            out.text = content.to_owned();
        }
        if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                let id = call
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("call_0")
                    .to_owned();
                let Some(func) = call.get("function") else {
                    continue;
                };
                let name = func
                    .get("name")
                    .and_then(Value::as_str)
                    .context("OpenAI Chat tool_call 缺少 function.name")?
                    .to_owned();
                let args_raw = func
                    .get("arguments")
                    .and_then(Value::as_str)
                    .unwrap_or("{}");
                let input: Value = serde_json::from_str(args_raw).unwrap_or_else(|_| json!({}));
                out.tool_calls.push(BrainToolCall { id, name, input });
            }
        }
    }
    Ok(out)
}
