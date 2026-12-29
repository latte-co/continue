//! Bounded, visible conversation context for optional title generation.
const PROMPT_CHARS: usize = 2048;
const REPLY_CHARS: usize = 4096;

#[derive(Default)]
pub(super) struct Context {
    prompt: String,
    reply: String,
}

impl Context {
    #[cfg(test)]
    pub(super) fn new(prompt: &str) -> Self {
        Self::with_mode(prompt, false)
    }

    pub(super) fn with_mode(prompt: &str, side_chat: bool) -> Self {
        Self {
            prompt: clean_prompt(prompt, side_chat),
            reply: String::new(),
        }
    }

    pub(super) fn reply(&mut self, text: &str) {
        // Retain the latest visible prose, including the delivered result rather
        // than filling the budget with the initial acknowledgement.
        let tail: Vec<_> = text.chars().rev().take(REPLY_CHARS).collect();
        self.reply.extend(tail.into_iter().rev());
        let excess = self.reply.chars().count().saturating_sub(REPLY_CHARS);
        if excess > 0 {
            let offset = self.reply.char_indices().nth(excess).map_or(0, |(i, _)| i);
            self.reply.drain(..offset);
        }
    }

    pub(super) fn description(&self) -> String {
        format!("{}\n\nAssistant reply:\n{}", self.prompt, self.reply)
    }
}

fn clean_prompt(prompt: &str, side_chat: bool) -> String {
    let visible = crate::predictions::visible_prompt(prompt).trim();
    if !side_chat {
        let base = if visible.is_empty() { prompt } else { visible };
        return base.chars().take(PROMPT_CHARS).collect();
    }
    let non_quote: Vec<&str> = visible
        .lines()
        .filter(|line| !line.trim_start().starts_with('>'))
        .collect();
    let joined = non_quote.join("\n");
    let trimmed = joined.trim();
    let chosen = if !trimmed.is_empty() {
        trimmed
    } else if !visible.is_empty() {
        visible
    } else {
        prompt.trim()
    };
    chosen.chars().take(PROMPT_CHARS).collect()
}

pub(super) fn valid(title: &str) -> Option<&str> {
    let title = title.trim();
    (!title.is_empty() && title.chars().count() <= 100 && !title.chars().any(char::is_control))
        .then_some(title)
}

/// Extract a clean single-line title from raw JSON or plain-text model output.
pub(super) fn extract_title(raw: &str) -> Option<String> {
    let mut text = raw.trim();
    if text.is_empty() {
        return None;
    }
    // Strip leading inline reasoning blocks if a relay model emits them in text.
    while let Some(rest) = text.strip_prefix("<think>") {
        let (_, after) = rest.split_once("</think>")?;
        text = after.trim();
    }
    // Unwrap a single outer markdown code fence if present.
    if let Some(rest) = text.strip_prefix("```")
        && let Some((_, body)) = rest.split_once('\n')
        && let Some((inner, _)) = body.rsplit_once("```")
    {
        text = inner.trim();
    }
    // Unwrap JSON responses strictly: `{"title": "..."}` or a JSON string literal.
    // Never accept arbitrary JSON objects/arrays/null/booleans as raw title text.
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(text) {
        return match value {
            serde_json::Value::Object(map) => map
                .get("title")
                .and_then(serde_json::Value::as_str)
                .and_then(sanitize_title_line),
            serde_json::Value::String(s) => sanitize_title_line(&s),
            serde_json::Value::Null | serde_json::Value::Bool(_) | serde_json::Value::Array(_) => {
                None
            }
            serde_json::Value::Number(_) => sanitize_title_line(text),
        };
    }
    let first_line = text.lines().map(str::trim).find(|line| !line.is_empty())?;
    sanitize_title_line(first_line)
}

fn sanitize_title_line(line: &str) -> Option<String> {
    let mut candidate = line.trim();
    if let Some(after_hashes) = candidate.strip_prefix('#') {
        let rest = after_hashes.trim_start_matches('#');
        if rest.starts_with(char::is_whitespace) {
            candidate = rest.trim();
        }
    }
    for prefix in ["Title:", "title:", "标题：", "标题:"] {
        if let Some(rest) = candidate.strip_prefix(prefix) {
            candidate = rest.trim();
            break;
        }
    }
    loop {
        let next = strip_matching_pair(candidate);
        if next.len() == candidate.len() {
            break;
        }
        candidate = next.trim();
    }
    candidate = candidate.trim_end_matches(['.', '。']).trim();
    let normalized = candidate.split_whitespace().collect::<Vec<_>>().join(" ");
    valid(&normalized).map(str::to_owned)
}

fn strip_matching_pair(text: &str) -> &str {
    const PAIRS: [(&str, &str); 5] = [
        ("\"", "\""),
        ("'", "'"),
        ("`", "`"),
        ("\u{201c}", "\u{201d}"),
        ("\u{300c}", "\u{300d}"),
    ];
    for (open, close) in PAIRS {
        if let Some(inner) = text.strip_prefix(open).and_then(|s| s.strip_suffix(close)) {
            return inner;
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_context_keeps_the_request_and_latest_visible_reply() {
        let mut context = Context::new(&"中🙂".repeat(2000));
        context.reply(&"旧".repeat(5000));
        context.reply("完成：修复拖入附件失败");
        assert_eq!(context.prompt.chars().count(), PROMPT_CHARS);
        assert_eq!(context.reply.chars().count(), REPLY_CHARS);
        assert!(context.description().ends_with("完成：修复拖入附件失败"));
        assert!(valid("  修复附件拖入  ").is_some());
        for invalid in ["", "a\nb", &"中".repeat(101)] {
            assert!(valid(invalid).is_none());
        }
    }

    #[test]
    fn extract_title_handles_json_fences_quotes_and_plain_text() {
        assert_eq!(
            extract_title(r#"{"title":"修复审批门禁误拦截"}"#).as_deref(),
            Some("修复审批门禁误拦截")
        );
        assert_eq!(
            extract_title("```json\n{\"title\": \"Fix PR #42 retry\"}\n```").as_deref(),
            Some("Fix PR #42 retry")
        );
        assert_eq!(
            extract_title("<think>reasoning</think>\n「修复自动命名失败。」").as_deref(),
            Some("修复自动命名失败")
        );
        assert_eq!(
            extract_title("标题：  排查   审批超时  \n第二行忽略").as_deref(),
            Some("排查 审批超时")
        );
        assert_eq!(
            extract_title(r#""Fix login""#).as_deref(),
            Some("Fix login")
        );
        assert_eq!(
            extract_title(r#""Fix \"quoted\" login""#).as_deref(),
            Some(r#"Fix "quoted" login"#)
        );
        assert_eq!(extract_title("   "), None);
        assert_eq!(extract_title(r#"{"title":""}"#), None);
        assert_eq!(extract_title(r#"{"title":null}"#), None);
        assert_eq!(extract_title(r#"{"error":"bad"}"#), None);
        assert_eq!(extract_title(r#"["Fix login"]"#), None);
        assert_eq!(extract_title("null"), None);
    }

    #[test]
    fn side_chat_context_strips_parent_quotes_and_trailing_manifests() {
        let prompt = "> 主会话里的旧结论\n> 第二行引用\n\n排查侧聊重连超时\n\n会话注释（所选原文与用户评论）：\n{\"version\":1,\"entries\":[]}\n\n引用（相对项目；绝对路径在当前主机，按现有权限读取）：\n[{\"path\":\"src/lib.rs\",\"type\":\"file\"}]";
        let mut side = Context::with_mode(prompt, true);
        side.reply("已定位为超时阈值过短");
        assert_eq!(
            side.description(),
            "排查侧聊重连超时\n\nAssistant reply:\n已定位为超时阈值过短"
        );

        let quote_only = "> 仅引用这一段解释原因";
        let fallback = Context::with_mode(quote_only, true);
        assert_eq!(fallback.prompt, "> 仅引用这一段解释原因");
    }
}
