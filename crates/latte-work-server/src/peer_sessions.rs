//! Cross-host and local conversation discovery, tiered reading, redaction, and snapshot caching.
use crate::{
    providers::ProviderStore,
    redaction::Redactor,
    runtime::{Database, db},
    store::{Store, now},
};
use anyhow::{Context, Result, bail};
use latte_work_protocol::{
    CachedSessionSnapshot, EventKind, MAX_FRAME, PeerHostInfo, Project, Session, SessionOverview,
    SessionSearchHit, SessionSummaryItem, SessionToolDigest, SessionTurnDetail, SessionTurnDigest,
    Status, Subagent, TaskChange,
    peer::{Query, QueryResult, WireReply, WireRequest},
};
use rusqlite::{OptionalExtension, params};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

const EVENT_SCAN_LIMIT: i64 = 16_384;
const EVENT_ROW_CAP: i64 = 512 * 1024;
const OVERVIEW_TURN_DEFAULT: u32 = 12;
const OVERVIEW_TURN_MAX: u32 = 50;
const OVERVIEW_USER_CHARS: usize = 2_000;
const OVERVIEW_REPLY_CHARS: usize = 4_000;
const DETAIL_USER_CHARS: usize = 12_000;
const DETAIL_REPLY_CHARS: usize = 24_000;
const TOOL_LIMIT_PER_TURN: usize = 40;
const TOOL_INPUT_CHARS: usize = 400;
const TOOL_OUTPUT_CHARS: usize = 800;
const SUBAGENT_LIMIT: usize = 20;
const SNAPSHOT_MAX_TURNS: usize = 24;
const SNAPSHOT_WIRE_LIMIT: usize = 480 * 1024;
const SNAPSHOT_RETENTION_LIMIT: i64 = 256;

const REF_MARKERS: [&str; 3] = [
    "\n\n引用（相对项目；绝对路径在当前主机，按现有权限读取）：\n",
    "\n引用（相对项目；绝对路径在当前主机，按现有权限读取）：\n",
    "\n文件引用（相对路径基于当前项目根目录；绝对路径位于当前执行主机。仅引用路径，按当前权限读取）：\n",
];
const ANNOTATION_MARKER: &str = "\n\n会话注释（所选原文与用户评论）：\n";

struct ActiveBridge {
    id: u64,
    host_id: String,
    host_name: String,
    writer: mpsc::Sender<Vec<u8>>,
}

#[derive(Default)]
struct HubState {
    next_link_id: u64,
    links: Vec<ActiveBridge>,
    last_identity: Option<(String, String)>,
    pending: HashMap<String, (u64, oneshot::Sender<QueryResult>)>,
}

/// Manages reverse query links from this host daemon back to connected Desktop Hub bridges.
#[derive(Clone, Default)]
pub struct PeerHub {
    inner: Arc<Mutex<HubState>>,
}

/// Unregisters the bridge when its socket connection closes.
pub struct BridgeRegistration {
    hub: PeerHub,
    id: u64,
}

impl Drop for BridgeRegistration {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.hub.inner.lock() {
            guard.links.retain(|link| link.id != self.id);
            let cancelled: Vec<String> = guard
                .pending
                .iter()
                .filter(|(_, (link_id, _))| *link_id == self.id)
                .map(|(req_id, _)| req_id.clone())
                .collect();
            for req_id in cancelled {
                if let Some((_, waiter)) = guard.pending.remove(&req_id) {
                    let _ = waiter.send(QueryResult::Error {
                        code: "bridge_disconnected".into(),
                        message: "跨设备桥接已断开".into(),
                    });
                }
            }
        }
    }
}

impl PeerHub {
    pub fn register_bridge(
        &self,
        host_id: String,
        host_name: String,
        writer: mpsc::Sender<Vec<u8>>,
    ) -> Result<BridgeRegistration> {
        let host_id = host_id.trim();
        if host_id.is_empty() || host_id.len() > 128 {
            bail!("主机标识无效");
        }
        let clean_name = {
            let trimmed = host_name.trim();
            if trimmed.is_empty() {
                host_id.to_owned()
            } else {
                trimmed.chars().take(128).collect()
            }
        };
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| anyhow::anyhow!("跨设备桥接状态锁异常"))?;
        guard.next_link_id = guard.next_link_id.saturating_add(1);
        let id = guard.next_link_id;
        guard.last_identity = Some((host_id.to_owned(), clean_name.clone()));
        guard.links.push(ActiveBridge {
            id,
            host_id: host_id.to_owned(),
            host_name: clean_name,
            writer,
        });
        Ok(BridgeRegistration {
            hub: self.clone(),
            id,
        })
    }

    pub fn self_identity(&self) -> (String, String) {
        if let Ok(guard) = self.inner.lock() {
            if let Some(link) = guard.links.last() {
                return (link.host_id.clone(), link.host_name.clone());
            }
            if let Some(saved) = &guard.last_identity {
                return saved.clone();
            }
        }
        ("local".into(), "当前主机".into())
    }

    pub fn has_bridge(&self) -> bool {
        self.inner
            .lock()
            .ok()
            .is_some_and(|guard| !guard.links.is_empty())
    }

    pub fn complete_reply(&self, reply: WireReply) {
        if let Ok(mut guard) = self.inner.lock()
            && let Some((_, waiter)) = guard.pending.remove(&reply.peer_reply_id)
        {
            let _ = waiter.send(reply.result);
        }
    }

    pub async fn query(&self, query: Query) -> Result<QueryResult> {
        let (link_id, writer, peer_request_id, rx) = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| anyhow::anyhow!("跨设备桥接状态锁异常"))?;
            let link = guard
                .links
                .last()
                .context("当前无活跃的桌面端 SSH 桥接连接")?;
            let req_id = Uuid::new_v4().to_string();
            let (tx, rx) = oneshot::channel();
            let link_id = link.id;
            let writer = link.writer.clone();
            guard.pending.insert(req_id.clone(), (link_id, tx));
            (link_id, writer, req_id, rx)
        };
        let mut frame = serde_json::to_vec(&WireRequest {
            peer_request_id: peer_request_id.clone(),
            query,
        })?;
        if frame.len() > MAX_FRAME {
            self.remove_pending(&peer_request_id, link_id);
            bail!("跨设备查询请求过大");
        }
        frame.push(b'\n');
        if writer.send(frame).await.is_err() {
            self.remove_pending(&peer_request_id, link_id);
            bail!("跨设备桥接通道已关闭");
        }
        match tokio::time::timeout(Duration::from_secs(8), rx).await {
            Ok(Ok(result)) => Ok(result),
            Ok(Err(_)) => bail!("跨设备桥接连接在响应前断开"),
            Err(_) => {
                self.remove_pending(&peer_request_id, link_id);
                bail!("跨设备会话读取超时");
            }
        }
    }

    fn remove_pending(&self, req_id: &str, link_id: u64) {
        if let Ok(mut guard) = self.inner.lock()
            && guard
                .pending
                .get(req_id)
                .is_some_and(|(owner, _)| *owner == link_id)
        {
            guard.pending.remove(req_id);
        }
    }
}

fn looks_like_env_credential(name: &str, value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.contains("://") && trimmed.contains('@') {
        return true;
    }
    if trimmed.len() < 8 || trimmed.chars().all(|c| c.is_ascii_digit()) {
        return false;
    }
    if matches!(
        trimmed.to_ascii_lowercase().as_str(),
        "true" | "false" | "enabled" | "disabled" | "inherit" | "default"
    ) {
        return false;
    }
    let upper = name.to_ascii_uppercase();
    ["TOKEN", "KEY", "SECRET", "PASSWORD", "CREDENTIAL", "AUTH"]
        .iter()
        .any(|part| upper.contains(part))
}

pub fn host_redactor(providers: &Arc<Mutex<ProviderStore>>) -> Redactor {
    let mut secrets = providers
        .lock()
        .map(|store| store.secret_values())
        .unwrap_or_default();
    let command = crate::agent_environment::command("unused");
    for (k, v) in std::env::vars_os() {
        let name = k.to_string_lossy();
        let value = v.to_string_lossy();
        if looks_like_env_credential(&name, &value) {
            secrets.push(value.into_owned());
        }
    }
    for (k, v) in command.as_std().get_envs() {
        if let Some(v) = v {
            let name = k.to_string_lossy();
            let value = v.to_string_lossy();
            if looks_like_env_credential(&name, &value) {
                secrets.push(value.into_owned());
            }
        }
    }
    Redactor::new(secrets)
}

fn scrub_inline_tokens(input: &str) -> String {
    // Mask common inline token prefixes (Bearer tokens, sk-*, ghp_*, and URL user:pass@)
    // in addition to exact host/provider secret redaction.
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    'outer: while !rest.is_empty() {
        if let Some(after_bearer) = rest
            .strip_prefix("Bearer ")
            .or_else(|| rest.strip_prefix("bearer "))
        {
            let token_len = after_bearer
                .bytes()
                .take_while(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'=' | b'/')
                })
                .count();
            if token_len >= 12 {
                out.push_str("Bearer [redacted]");
                rest = &after_bearer[token_len..];
                continue 'outer;
            }
        }
        for prefix in ["sk-", "ghp_", "gho_", "github_pat_", "xoxb-", "xoxp-"] {
            if let Some(after_prefix) = rest.strip_prefix(prefix) {
                let token_len = after_prefix
                    .bytes()
                    .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                    .count();
                if token_len >= 16 {
                    out.push_str("[redacted]");
                    rest = &after_prefix[token_len..];
                    continue 'outer;
                }
            }
        }
        if let Some(ch) = rest.chars().next() {
            out.push(ch);
            rest = &rest[ch.len_utf8()..];
        }
    }
    out
}

fn clean_text(redactor: &Redactor, text: &str, max_chars: usize) -> String {
    let redacted = redactor.text(&scrub_inline_tokens(text));
    let end = redacted
        .char_indices()
        .nth(max_chars)
        .map_or(redacted.len(), |(idx, _)| idx);
    if end < redacted.len() {
        let mut s = redacted[..end].to_owned();
        s.push_str("…（已截断）");
        s
    } else {
        redacted
    }
}

fn strip_user_manifests(raw: &str) -> &str {
    let mut body = raw;
    for marker in REF_MARKERS {
        if let Some(idx) = body.rfind(marker) {
            let tail = &body[idx + marker.len()..];
            if serde_json::from_str::<Value>(tail)
                .ok()
                .is_some_and(|v| v.is_array())
            {
                body = &body[..idx];
                break;
            }
        }
    }
    if let Some(idx) = body.rfind(ANNOTATION_MARKER) {
        let tail = &body[idx + ANNOTATION_MARKER.len()..];
        if serde_json::from_str::<Value>(tail)
            .ok()
            .is_some_and(|v| v.get("version").is_some())
        {
            body = &body[..idx];
        }
    }
    body.trim()
}

fn summarize_tool_input(redactor: &Redactor, input: &Value) -> String {
    if let Some(obj) = input.as_object() {
        for key in [
            "command",
            "cmd",
            "file_path",
            "path",
            "pattern",
            "query",
            "url",
            "description",
            "prompt",
        ] {
            if let Some(val) = obj.get(key).and_then(Value::as_str)
                && !val.trim().is_empty()
            {
                return clean_text(
                    redactor,
                    &format!("{key}: {}", val.trim()),
                    TOOL_INPUT_CHARS,
                );
            }
        }
    }
    let serialized = match input {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        other => serde_json::to_string(other).unwrap_or_default(),
    };
    clean_text(redactor, serialized.trim(), TOOL_INPUT_CHARS)
}

fn summarize_tool_output(redactor: &Redactor, content: &Value) -> Option<String> {
    let raw = match content {
        Value::Null => return None,
        Value::String(s) => s.clone(),
        Value::Array(items) => {
            let mut parts = Vec::new();
            for item in items {
                if item.get("type").and_then(Value::as_str) == Some("image") {
                    parts.push("[image]".to_owned());
                } else if let Some(text) = item.get("text").and_then(Value::as_str)
                    && !text.trim().is_empty()
                {
                    parts.push(text.trim().to_owned());
                }
            }
            parts.join("\n")
        }
        other => serde_json::to_string(other).unwrap_or_default(),
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(clean_text(redactor, trimmed, TOOL_OUTPUT_CHARS))
    }
}

struct ParsedTurn {
    request_id: String,
    at: f64,
    user_text: String,
    assistant_text: String,
    tools: Vec<SessionToolDigest>,
    changed_files: Vec<TaskChange>,
    changed_total: u32,
    subagent_count: u32,
    status: Option<Status>,
}

fn verify_visible_session(store: &Store, session_id: &str) -> Result<(Session, Project, f64)> {
    let session = store.session(session_id)?;
    let hidden: bool = store.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM hidden_projects WHERE project_id=?1)",
        [&session.project_id],
        |row| row.get(0),
    )?;
    if hidden {
        bail!("会话所属项目已隐藏或不可访问");
    }
    let project = store.project(&session.project_id)?;
    let updated_at: f64 = store
        .db
        .query_row(
            "SELECT COALESCE((SELECT e.at FROM events e WHERE e.session_id=?1
                AND json_extract(e.data,'$.kind') IN ('user','queued_message_sent','text','tool','tool_result','approval','approval_resolved','subagent')
                ORDER BY e.seq DESC LIMIT 1), ?2)",
            params![session_id, session.created_at],
            |row| row.get(0),
        )
        .unwrap_or(session.created_at);
    Ok((session, project, updated_at))
}

fn build_meta(
    host_id: &str,
    host_name: &str,
    session: &Session,
    project: &Project,
    updated_at: f64,
    redactor: &Redactor,
) -> SessionSummaryItem {
    SessionSummaryItem {
        host_id: host_id.to_owned(),
        host_name: host_name.to_owned(),
        project_id: project.id.clone(),
        project_name: clean_text(redactor, &project.name, 256),
        project_path: project.path.clone(),
        session_id: session.id.clone(),
        title: clean_text(redactor, &session.title, 256),
        agent: session.agent.clone(),
        status: session.status.clone(),
        updated_at,
        created_at: session.created_at,
        archived: session.archived,
    }
}

fn load_subagents(store: &Store, session_id: &str, redactor: &Redactor) -> Vec<Subagent> {
    let Ok((mut items, _, _)) = store.subagents_page(session_id, 0) else {
        return Vec::new();
    };
    items.truncate(SUBAGENT_LIMIT);
    for item in &mut items {
        item.title = clean_text(redactor, &item.title, 256);
        if let Some(summary) = &item.summary {
            item.summary = Some(clean_text(redactor, summary, 1_200));
        }
    }
    items
}

fn parse_session_turns(
    store: &Store,
    session_id: &str,
    redactor: &Redactor,
) -> Result<(Vec<ParsedTurn>, HashMap<String, String>)> {
    let mut stmt = store.db.prepare(
        "SELECT at, CASE WHEN length(data) <= ?2 THEN data ELSE NULL END, length(data)
         FROM events WHERE session_id = ?1 ORDER BY seq ASC LIMIT ?3",
    )?;
    let rows = stmt
        .query_map(
            params![session_id, EVENT_ROW_CAP, EVENT_SCAN_LIMIT],
            |row| {
                Ok((
                    row.get::<_, f64>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut turns: Vec<ParsedTurn> = Vec::new();
    let mut tool_index: HashMap<String, (usize, usize)> = HashMap::new();
    let mut raw_tools: HashMap<String, EventKind> = HashMap::new();
    let mut child_reports: HashMap<String, String> = HashMap::new();

    for (at, raw_json, byte_len) in rows {
        let Some(raw_json) = raw_json else {
            if let Some(current) = turns.last_mut()
                && current.assistant_text.is_empty()
            {
                current.assistant_text =
                    format!("[包含超大事件记录（{byte_len} 字节），已省略原始负载]");
            }
            continue;
        };
        let Ok(event) = serde_json::from_str::<EventKind>(&raw_json) else {
            continue;
        };
        match event {
            EventKind::User { text, request_id } => {
                let stripped = strip_user_manifests(&text);
                turns.push(ParsedTurn {
                    request_id,
                    at,
                    user_text: clean_text(redactor, stripped, DETAIL_USER_CHARS),
                    assistant_text: String::new(),
                    tools: Vec::new(),
                    changed_files: Vec::new(),
                    changed_total: 0,
                    subagent_count: 0,
                    status: None,
                });
            }
            EventKind::Text { text } => {
                if let Some(current) = turns.last_mut() {
                    current.assistant_text.push_str(&text);
                }
            }
            EventKind::Tool { id, name, input } => {
                raw_tools.insert(
                    id.clone(),
                    EventKind::Tool {
                        id: id.clone(),
                        name: name.clone(),
                        input: input.clone(),
                    },
                );
                let turn_pos = turns.len().saturating_sub(1);
                if let Some(current) = turns.last_mut()
                    && current.tools.len() < TOOL_LIMIT_PER_TURN
                {
                    let tool_pos = current.tools.len();
                    current.tools.push(SessionToolDigest {
                        id: id.clone(),
                        name: clean_text(redactor, &name, 128),
                        input_summary: summarize_tool_input(redactor, &input),
                        output_summary: None,
                        is_error: false,
                    });
                    tool_index.insert(id, (turn_pos, tool_pos));
                }
            }
            EventKind::ToolResult {
                id,
                content,
                is_error,
            } => {
                if let Some(tool_ev) = raw_tools.get(&id) {
                    let res_ev = EventKind::ToolResult {
                        id: id.clone(),
                        content: content.clone(),
                        is_error,
                    };
                    if let Some(report) = crate::agents::confirmed_child_report(tool_ev, &res_ev) {
                        child_reports.insert(id.clone(), clean_text(redactor, &report, 1_200));
                    }
                }
                if let Some(&(turn_pos, tool_pos)) = tool_index.get(&id)
                    && let Some(turn) = turns.get_mut(turn_pos)
                    && let Some(tool) = turn.tools.get_mut(tool_pos)
                {
                    tool.is_error = is_error;
                    tool.output_summary = summarize_tool_output(redactor, &content);
                }
            }
            EventKind::TurnChanges { changes } => {
                let target_pos = turns
                    .iter()
                    .rposition(|t| t.request_id == changes.request_id)
                    .or_else(|| turns.len().checked_sub(1));
                if let Some(pos) = target_pos {
                    let current = &mut turns[pos];
                    current.changed_total = changes
                        .summary
                        .total_files
                        .unwrap_or(changes.summary.entries.len() as u32);
                    current.changed_files = changes.summary.entries;
                }
            }
            EventKind::Subagent { update } => {
                if update.title.is_some()
                    && let Some(current) = turns.last_mut()
                {
                    current.subagent_count = current.subagent_count.saturating_add(1);
                }
            }
            EventKind::State { status, .. } => {
                if let Some(current) = turns.last_mut() {
                    current.status = Some(status);
                }
            }
            _ => {}
        }
    }

    for turn in &mut turns {
        turn.assistant_text = clean_text(redactor, turn.assistant_text.trim(), DETAIL_REPLY_CHARS);
        if turn.changed_files.is_empty()
            && !turn.request_id.is_empty()
            && let Ok(frozen) = store.turn_changes(session_id, &turn.request_id)
        {
            let summary = frozen.changes.summary;
            turn.changed_total = summary.total_files.unwrap_or(summary.entries.len() as u32);
            turn.changed_files = summary.entries;
        }
    }

    Ok((turns, child_reports))
}

fn enrich_subagents(
    mut subagents: Vec<Subagent>,
    child_reports: &HashMap<String, String>,
) -> Vec<Subagent> {
    for sub in &mut subagents {
        if sub.summary.as_deref().is_none_or(|s| s.trim().is_empty())
            && let Some(tool_id) = &sub.tool_use_id
            && let Some(report) = child_reports.get(tool_id)
        {
            sub.summary = Some(report.clone());
        }
    }
    subagents
}

pub fn local_catalog(
    store: &Store,
    redactor: &Redactor,
    host_id: &str,
    host_name: &str,
    query: Option<&str>,
    limit: Option<u32>,
    include_archived: bool,
) -> Result<Vec<SessionSummaryItem>> {
    let cap = limit.unwrap_or(50).clamp(1, 200) as usize;
    let needle = query
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(str::to_lowercase);
    let scan_cap = if needle.is_some() { 500i64 } else { cap as i64 };
    let mut stmt = store.db.prepare(
        "WITH catalog AS (
            SELECT s.id, s.data, p.id AS pid, p.name AS pname, p.path AS ppath,
                COALESCE((SELECT e.at FROM events e WHERE e.session_id = s.id
                    AND json_extract(e.data,'$.kind') IN ('user','queued_message_sent','text','tool','tool_result','approval','approval_resolved','subagent')
                    ORDER BY e.seq DESC LIMIT 1), json_extract(s.data,'$.created_at')) AS updated_at
            FROM sessions s
            JOIN projects p ON p.id = s.project_id
            WHERE (?1 != 0 OR COALESCE(json_extract(s.data,'$.archived'), 0) = 0)
              AND s.id NOT IN (SELECT session_id FROM side_chats)
              AND s.project_id NOT IN (SELECT project_id FROM hidden_projects)
        )
        SELECT data, pid, pname, ppath, updated_at FROM catalog
        ORDER BY updated_at DESC, id DESC LIMIT ?2",
    )?;
    let rows = stmt
        .query_map(params![i32::from(include_archived), scan_cap], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, f64>(4)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut out = Vec::new();
    for (data, pid, pname, ppath, updated_at) in rows {
        let Ok(session) = serde_json::from_str::<Session>(&data) else {
            continue;
        };
        if let Some(ref q) = needle {
            let matched = session.title.to_lowercase().contains(q)
                || pname.to_lowercase().contains(q)
                || ppath.to_lowercase().contains(q);
            if !matched {
                continue;
            }
        }
        let project = Project {
            id: pid,
            name: pname,
            path: ppath,
        };
        out.push(build_meta(
            host_id, host_name, &session, &project, updated_at, redactor,
        ));
        if out.len() >= cap {
            break;
        }
    }
    Ok(out)
}

pub fn local_overview(
    store: &Store,
    redactor: &Redactor,
    host_id: &str,
    host_name: &str,
    session_id: &str,
    turn_offset: Option<u32>,
    turn_limit: Option<u32>,
) -> Result<SessionOverview> {
    let (session, project, updated_at) = verify_visible_session(store, session_id)?;
    let meta = build_meta(host_id, host_name, &session, &project, updated_at, redactor);
    let (parsed, child_reports) = parse_session_turns(store, session_id, redactor)?;
    let total_turns = parsed.len() as u32;
    let limit = turn_limit
        .unwrap_or(OVERVIEW_TURN_DEFAULT)
        .clamp(1, OVERVIEW_TURN_MAX) as usize;
    let start = match turn_offset {
        Some(off) if off > 0 => (off.saturating_sub(1) as usize).min(parsed.len()),
        _ => parsed.len().saturating_sub(limit),
    };
    let end = (start + limit).min(parsed.len());
    let turns = parsed[start..end]
        .iter()
        .enumerate()
        .map(|(idx, turn)| SessionTurnDigest {
            turn_index: (start + idx + 1) as u32,
            request_id: turn.request_id.clone(),
            at: turn.at,
            user_text: clean_text(redactor, &turn.user_text, OVERVIEW_USER_CHARS),
            assistant_text: clean_text(redactor, &turn.assistant_text, OVERVIEW_REPLY_CHARS),
            tool_count: turn.tools.len() as u32,
            changed_files: turn.changed_total.max(turn.changed_files.len() as u32),
            subagent_count: turn.subagent_count,
            status: turn.status.clone(),
        })
        .collect();
    let subagents = enrich_subagents(load_subagents(store, session_id, redactor), &child_reports);
    Ok(SessionOverview {
        meta,
        total_turns,
        turns,
        subagents,
        cached_fallback: false,
        snapshot_at: None,
    })
}

pub fn local_turn_detail(
    store: &Store,
    redactor: &Redactor,
    host_id: &str,
    host_name: &str,
    session_id: &str,
    turn_index: u32,
) -> Result<SessionTurnDetail> {
    if turn_index == 0 {
        bail!("轮次编号从 1 开始");
    }
    let (session, project, updated_at) = verify_visible_session(store, session_id)?;
    let meta = build_meta(host_id, host_name, &session, &project, updated_at, redactor);
    let (mut parsed, child_reports) = parse_session_turns(store, session_id, redactor)?;
    let total_turns = parsed.len() as u32;
    let pos = (turn_index - 1) as usize;
    if pos >= parsed.len() {
        bail!("会话共有 {total_turns} 轮，未找到第 {turn_index} 轮");
    }
    let turn = parsed.swap_remove(pos);
    let subagents = enrich_subagents(load_subagents(store, session_id, redactor), &child_reports);
    Ok(SessionTurnDetail {
        meta,
        turn_index,
        total_turns,
        request_id: turn.request_id,
        at: turn.at,
        user_text: turn.user_text,
        assistant_text: turn.assistant_text,
        tools: turn.tools,
        changed_files: turn.changed_files,
        subagents,
        status: turn.status,
        cached_fallback: false,
        snapshot_at: None,
    })
}

fn excerpt_around(text: &str, needle_lower: &str, radius_chars: usize) -> Option<String> {
    let lower = text.to_lowercase();
    let byte_pos = lower.find(needle_lower)?;
    // Map character window safely over original redacted text by char count approximation.
    let prefix_chars = lower[..byte_pos].chars().count();
    let start_char = prefix_chars.saturating_sub(radius_chars / 2);
    let snippet: String = text
        .chars()
        .skip(start_char)
        .take(radius_chars)
        .collect::<String>()
        .replace('\n', " ");
    Some(if start_char > 0 {
        format!("…{}…", snippet.trim())
    } else {
        snippet.trim().to_owned()
    })
}

pub fn local_search(
    store: &Store,
    redactor: &Redactor,
    host_id: &str,
    host_name: &str,
    query: &str,
    session_id: Option<&str>,
    limit: Option<u32>,
) -> Result<Vec<SessionSearchHit>> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        bail!("搜索关键词不能为空");
    }
    let needle = trimmed.to_lowercase();
    let cap = limit.unwrap_or(20).clamp(1, 100) as usize;
    let candidates: Vec<SessionSummaryItem> = if let Some(sid) = session_id {
        let (session, project, updated_at) = verify_visible_session(store, sid)?;
        vec![build_meta(
            host_id, host_name, &session, &project, updated_at, redactor,
        )]
    } else {
        local_catalog(store, redactor, host_id, host_name, None, Some(100), false)?
    };

    let mut hits = Vec::new();
    for meta in candidates {
        if hits.len() >= cap {
            break;
        }
        if session_id.is_none() && meta.title.to_lowercase().contains(&needle) {
            hits.push(SessionSearchHit {
                snippet: meta.title.clone(),
                meta: meta.clone(),
                turn_index: None,
                match_kind: "title".into(),
                cached_fallback: false,
            });
            if hits.len() >= cap {
                break;
            }
        }
        let Ok((turns, child_reports)) = parse_session_turns(store, &meta.session_id, redactor)
        else {
            continue;
        };
        for (idx, turn) in turns.iter().enumerate() {
            let turn_no = (idx + 1) as u32;
            if let Some(snippet) = excerpt_around(&turn.user_text, &needle, 220) {
                hits.push(SessionSearchHit {
                    meta: meta.clone(),
                    turn_index: Some(turn_no),
                    match_kind: "user".into(),
                    snippet,
                    cached_fallback: false,
                });
            } else if let Some(snippet) = excerpt_around(&turn.assistant_text, &needle, 220) {
                hits.push(SessionSearchHit {
                    meta: meta.clone(),
                    turn_index: Some(turn_no),
                    match_kind: "assistant".into(),
                    snippet,
                    cached_fallback: false,
                });
            } else if let Some(file) = turn
                .changed_files
                .iter()
                .find(|f| f.path.to_lowercase().contains(&needle))
            {
                hits.push(SessionSearchHit {
                    meta: meta.clone(),
                    turn_index: Some(turn_no),
                    match_kind: "change".into(),
                    snippet: format!("{} ({})", file.path, file.status),
                    cached_fallback: false,
                });
            } else if let Some(tool) = turn.tools.iter().find(|t| {
                t.name.to_lowercase().contains(&needle)
                    || t.input_summary.to_lowercase().contains(&needle)
                    || t.output_summary
                        .as_deref()
                        .is_some_and(|o| o.to_lowercase().contains(&needle))
            }) {
                hits.push(SessionSearchHit {
                    meta: meta.clone(),
                    turn_index: Some(turn_no),
                    match_kind: "tool".into(),
                    snippet: format!("{} · {}", tool.name, tool.input_summary),
                    cached_fallback: false,
                });
            }
            if hits.len() >= cap {
                break;
            }
        }
        if hits.len() < cap {
            let subs = enrich_subagents(
                load_subagents(store, &meta.session_id, redactor),
                &child_reports,
            );
            for sub in subs {
                let text = format!(
                    "{} {}",
                    sub.title,
                    sub.summary.as_deref().unwrap_or_default()
                );
                if let Some(snippet) = excerpt_around(&text, &needle, 220) {
                    hits.push(SessionSearchHit {
                        meta: meta.clone(),
                        turn_index: None,
                        match_kind: "subagent".into(),
                        snippet,
                        cached_fallback: false,
                    });
                    if hits.len() >= cap {
                        break;
                    }
                }
            }
        }
    }
    Ok(hits)
}

pub fn local_snapshot(
    store: &Store,
    redactor: &Redactor,
    host_id: &str,
    host_name: &str,
    session_id: &str,
) -> Result<CachedSessionSnapshot> {
    let (session, project, updated_at) = verify_visible_session(store, session_id)?;
    let meta = build_meta(host_id, host_name, &session, &project, updated_at, redactor);
    let (parsed, child_reports) = parse_session_turns(store, session_id, redactor)?;
    let total_turns = parsed.len() as u32;
    let subagents = enrich_subagents(load_subagents(store, session_id, redactor), &child_reports);
    let start = parsed.len().saturating_sub(SNAPSHOT_MAX_TURNS);
    let mut turns: Vec<SessionTurnDetail> = parsed
        .into_iter()
        .enumerate()
        .skip(start)
        .map(|(idx, turn)| SessionTurnDetail {
            meta: meta.clone(),
            turn_index: (idx + 1) as u32,
            total_turns,
            request_id: turn.request_id,
            at: turn.at,
            user_text: clean_text(redactor, &turn.user_text, 4_000),
            assistant_text: clean_text(redactor, &turn.assistant_text, 8_000),
            tools: turn.tools,
            changed_files: turn.changed_files,
            subagents: Vec::new(),
            status: turn.status,
            cached_fallback: false,
            snapshot_at: None,
        })
        .collect();
    let captured_at = now();
    loop {
        let candidate = CachedSessionSnapshot {
            meta: meta.clone(),
            turns: turns.clone(),
            subagents: subagents.clone(),
            captured_at,
        };
        if serde_json::to_vec(&candidate)?.len() <= SNAPSHOT_WIRE_LIMIT || turns.is_empty() {
            return Ok(candidate);
        }
        turns.remove(0);
    }
}

pub fn stage_snapshots(
    store: &Store,
    redactor: &Redactor,
    snapshots: &[CachedSessionSnapshot],
) -> Result<()> {
    if snapshots.len() > 20 {
        bail!("单次最多预置 20 个跨设备对话快照");
    }
    let captured_at = now();
    let tx =
        rusqlite::Transaction::new_unchecked(&store.db, rusqlite::TransactionBehavior::Immediate)?;
    for raw in snapshots {
        let host_id = raw.meta.host_id.trim();
        let session_id = raw.meta.session_id.trim();
        if host_id.is_empty()
            || host_id.len() > 128
            || session_id.is_empty()
            || session_id.len() > 128
        {
            bail!("快照主机或会话标识无效");
        }
        let mut sanitized = raw.clone();
        sanitized.captured_at = captured_at;
        sanitized.meta.title = clean_text(redactor, &sanitized.meta.title, 256);
        for turn in &mut sanitized.turns {
            turn.user_text = clean_text(redactor, &turn.user_text, DETAIL_USER_CHARS);
            turn.assistant_text = clean_text(redactor, &turn.assistant_text, DETAIL_REPLY_CHARS);
        }
        let encoded = serde_json::to_string(&sanitized)?;
        if encoded.len() > 512 * 1024 {
            bail!("跨设备对话快照超过 512 KiB 上限");
        }
        tx.execute(
            "INSERT INTO peer_session_snapshots(host_id, session_id, host_name, updated_at, captured_at, data)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(host_id, session_id) DO UPDATE SET
               host_name = excluded.host_name,
               updated_at = excluded.updated_at,
               captured_at = excluded.captured_at,
               data = excluded.data",
            params![
                host_id,
                session_id,
                sanitized.meta.host_name,
                sanitized.meta.updated_at,
                captured_at,
                encoded
            ],
        )?;
    }
    tx.execute(
        "DELETE FROM peer_session_snapshots
         WHERE rowid NOT IN (
             SELECT rowid FROM peer_session_snapshots
             ORDER BY captured_at DESC LIMIT ?1
         )",
        [SNAPSHOT_RETENTION_LIMIT],
    )?;
    tx.commit()?;
    Ok(())
}

pub fn load_cached_snapshot(
    store: &Store,
    host_selector: Option<&str>,
    session_id: &str,
) -> Result<Option<CachedSessionSnapshot>> {
    if let Some(sel) = host_selector.map(str::trim).filter(|s| !s.is_empty()) {
        let normalized = if sel.eq_ignore_ascii_case("local") || sel == "本机" {
            "local"
        } else {
            sel
        };
        let exact: Option<String> = store
            .db
            .query_row(
                "SELECT data FROM peer_session_snapshots WHERE host_id = ?1 AND session_id = ?2",
                params![normalized, session_id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(raw) = exact {
            return Ok(Some(serde_json::from_str(&raw)?));
        }
        let by_name: Option<String> = store
            .db
            .query_row(
                "SELECT data FROM peer_session_snapshots
                 WHERE lower(host_name) = lower(?1) AND session_id = ?2
                 ORDER BY captured_at DESC LIMIT 1",
                params![normalized, session_id],
                |row| row.get(0),
            )
            .optional()?;
        return by_name
            .map(|raw| Ok(serde_json::from_str(&raw)?))
            .transpose();
    }
    let rows = store
        .db
        .prepare(
            "SELECT data FROM peer_session_snapshots WHERE session_id = ?1
             ORDER BY captured_at DESC LIMIT 2",
        )?
        .query_map([session_id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    match rows.as_slice() {
        [single] => Ok(Some(serde_json::from_str(single)?)),
        [] => Ok(None),
        _ => {
            bail!("会话 `{session_id}` 在多个主机缓存中存在，请使用 `<host>/{session_id}` 指定主机")
        }
    }
}

pub fn cached_overview_from_snapshot(
    snapshot: CachedSessionSnapshot,
    turn_offset: Option<u32>,
    turn_limit: Option<u32>,
) -> SessionOverview {
    let total_turns = snapshot
        .turns
        .last()
        .map_or(snapshot.turns.len() as u32, |t| t.total_turns);
    let limit = turn_limit
        .unwrap_or(OVERVIEW_TURN_DEFAULT)
        .clamp(1, OVERVIEW_TURN_MAX) as usize;
    let filtered: Vec<&SessionTurnDetail> = match turn_offset {
        Some(off) if off > 0 => snapshot
            .turns
            .iter()
            .filter(|t| t.turn_index >= off)
            .take(limit)
            .collect(),
        _ => {
            let skip = snapshot.turns.len().saturating_sub(limit);
            snapshot.turns.iter().skip(skip).collect()
        }
    };
    let turns = filtered
        .into_iter()
        .map(|turn| SessionTurnDigest {
            turn_index: turn.turn_index,
            request_id: turn.request_id.clone(),
            at: turn.at,
            user_text: turn
                .user_text
                .chars()
                .take(OVERVIEW_USER_CHARS)
                .collect::<String>(),
            assistant_text: turn
                .assistant_text
                .chars()
                .take(OVERVIEW_REPLY_CHARS)
                .collect::<String>(),
            tool_count: turn.tools.len() as u32,
            changed_files: turn.changed_files.len() as u32,
            subagent_count: turn.subagents.len() as u32,
            status: turn.status.clone(),
        })
        .collect();
    SessionOverview {
        meta: snapshot.meta,
        total_turns,
        turns,
        subagents: snapshot.subagents,
        cached_fallback: true,
        snapshot_at: Some(snapshot.captured_at),
    }
}

pub fn cached_turn_from_snapshot(
    snapshot: CachedSessionSnapshot,
    turn_index: u32,
) -> Result<SessionTurnDetail> {
    let subagents = snapshot.subagents;
    let captured_at = snapshot.captured_at;
    let mut turn = snapshot
        .turns
        .into_iter()
        .find(|item| item.turn_index == turn_index)
        .with_context(|| format!("离线快照中未包含第 {turn_index} 轮记录"))?;
    if turn.subagents.is_empty() {
        turn.subagents = subagents;
    }
    turn.cached_fallback = true;
    turn.snapshot_at = Some(captured_at);
    Ok(turn)
}

pub fn list_cached_snapshots(
    store: &Store,
    exclude_host_id: Option<&str>,
    host_selector: Option<&str>,
    query: Option<&str>,
    limit: usize,
) -> Result<Vec<SessionSummaryItem>> {
    let needle = query
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(str::to_lowercase);
    let rows = store
        .db
        .prepare("SELECT data FROM peer_session_snapshots ORDER BY updated_at DESC LIMIT 256")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut out = Vec::new();
    for raw in rows {
        let Ok(snap) = serde_json::from_str::<CachedSessionSnapshot>(&raw) else {
            continue;
        };
        if exclude_host_id.is_some_and(|self_id| snap.meta.host_id == self_id) {
            continue;
        }
        if let Some(sel) = host_selector.map(str::trim).filter(|s| !s.is_empty()) {
            let normalized = if sel.eq_ignore_ascii_case("local") || sel == "本机" {
                "local"
            } else {
                sel
            };
            if snap.meta.host_id != normalized
                && !snap.meta.host_name.eq_ignore_ascii_case(normalized)
            {
                continue;
            }
        }
        if let Some(ref q) = needle {
            let matched = snap.meta.title.to_lowercase().contains(q)
                || snap.meta.project_name.to_lowercase().contains(q)
                || snap.meta.project_path.to_lowercase().contains(q);
            if !matched {
                continue;
            }
        }
        out.push(snap.meta);
        if out.len() >= limit {
            break;
        }
    }
    Ok(out)
}

pub fn search_cached_snapshots(
    store: &Store,
    exclude_host_id: Option<&str>,
    host_selector: Option<&str>,
    session_id: Option<&str>,
    query: &str,
    limit: usize,
) -> Result<Vec<SessionSearchHit>> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let rows = store
        .db
        .prepare("SELECT data FROM peer_session_snapshots ORDER BY updated_at DESC LIMIT 256")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut hits = Vec::new();
    for raw in rows {
        if hits.len() >= limit {
            break;
        }
        let Ok(snap) = serde_json::from_str::<CachedSessionSnapshot>(&raw) else {
            continue;
        };
        if exclude_host_id.is_some_and(|self_id| snap.meta.host_id == self_id) {
            continue;
        }
        if let Some(sid) = session_id
            && snap.meta.session_id != sid
        {
            continue;
        }
        if let Some(sel) = host_selector.map(str::trim).filter(|s| !s.is_empty()) {
            let normalized = if sel.eq_ignore_ascii_case("local") || sel == "本机" {
                "local"
            } else {
                sel
            };
            if snap.meta.host_id != normalized
                && !snap.meta.host_name.eq_ignore_ascii_case(normalized)
            {
                continue;
            }
        }
        if session_id.is_none() && snap.meta.title.to_lowercase().contains(&needle) {
            hits.push(SessionSearchHit {
                snippet: snap.meta.title.clone(),
                meta: snap.meta.clone(),
                turn_index: None,
                match_kind: "title".into(),
                cached_fallback: true,
            });
            if hits.len() >= limit {
                break;
            }
        }
        for turn in &snap.turns {
            if let Some(snippet) = excerpt_around(&turn.user_text, &needle, 220) {
                hits.push(SessionSearchHit {
                    meta: snap.meta.clone(),
                    turn_index: Some(turn.turn_index),
                    match_kind: "user".into(),
                    snippet,
                    cached_fallback: true,
                });
            } else if let Some(snippet) = excerpt_around(&turn.assistant_text, &needle, 220) {
                hits.push(SessionSearchHit {
                    meta: snap.meta.clone(),
                    turn_index: Some(turn.turn_index),
                    match_kind: "assistant".into(),
                    snippet,
                    cached_fallback: true,
                });
            }
            if hits.len() >= limit {
                break;
            }
        }
    }
    Ok(hits)
}

pub fn cached_peer_hosts(store: &Store, self_host_id: &str) -> Result<Vec<PeerHostInfo>> {
    let rows = store
        .db
        .prepare("SELECT DISTINCT host_id, host_name FROM peer_session_snapshots")?
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut by_id: BTreeMap<String, String> = BTreeMap::new();
    for (id, name) in rows {
        if id != self_host_id {
            by_id.entry(id).or_insert(name);
        }
    }
    Ok(by_id
        .into_iter()
        .map(|(host_id, host_name)| PeerHostInfo {
            host_id,
            host_name,
            connected: false,
            is_self: false,
        })
        .collect())
}

/// Parse `<session_id>`, `<host>/<session_id>`, or `session://<host>/<session_id>`.
pub fn parse_session_ref(raw: &str) -> Result<(Option<String>, String)> {
    let trimmed = raw.trim();
    let stripped = trimmed.strip_prefix("session://").unwrap_or(trimmed);
    if let Some((host, session)) = stripped.split_once('/') {
        let host = host.trim();
        let session = session.trim();
        if host.is_empty() || session.is_empty() || session.contains('/') {
            bail!("对话引用格式无效：`{trimmed}`（应为 `<host>/<session_id>` 或 `<session_id>`）");
        }
        return Ok((Some(host.to_owned()), session.to_owned()));
    }
    if stripped.is_empty() {
        bail!("对话 ID 不能为空");
    }
    Ok((None, stripped.to_owned()))
}

fn is_self_selector(selector: &str, self_id: &str, self_name: &str) -> bool {
    selector.eq_ignore_ascii_case("self")
        || selector == self_id
        || (!self_name.is_empty() && selector.eq_ignore_ascii_case(self_name))
        || (self_id == "local" && (selector.eq_ignore_ascii_case("local") || selector == "本机"))
}

pub async fn federated_hosts(database: &Database, peer_hub: &PeerHub) -> Result<Vec<PeerHostInfo>> {
    if peer_hub.has_bridge()
        && let Ok(QueryResult::Hosts { hosts }) = peer_hub.query(Query::Hosts).await
    {
        return Ok(hosts);
    }
    let (self_id, self_name) = peer_hub.self_identity();
    db(database, |store| {
        let mut hosts = vec![PeerHostInfo {
            host_id: self_id.clone(),
            host_name: self_name.clone(),
            connected: true,
            is_self: true,
        }];
        hosts.extend(cached_peer_hosts(store, &self_id)?);
        Ok(hosts)
    })
}

pub async fn federated_list(
    database: &Database,
    providers: &Arc<Mutex<ProviderStore>>,
    peer_hub: &PeerHub,
    host_selector: Option<String>,
    query: Option<String>,
    limit: u32,
    include_archived: bool,
) -> Result<(Vec<SessionSummaryItem>, Vec<String>)> {
    let cap = limit.clamp(1, 200);
    let (self_id, self_name) = peer_hub.self_identity();
    let redactor = host_redactor(providers);

    if let Some(ref sel) = host_selector
        && is_self_selector(sel, &self_id, &self_name)
    {
        let items = db(database, |store| {
            local_catalog(
                store,
                &redactor,
                &self_id,
                &self_name,
                query.as_deref(),
                Some(cap),
                include_archived,
            )
        })?;
        return Ok((items, Vec::new()));
    }

    if peer_hub.has_bridge() {
        match peer_hub
            .query(Query::List {
                host_id: host_selector.clone(),
                query: query.clone(),
                limit: cap,
                include_archived,
            })
            .await
        {
            Ok(QueryResult::Sessions { sessions, warnings }) => return Ok((sessions, warnings)),
            Ok(QueryResult::Error { code, message }) if code == "host_offline" => {
                let cached = db(database, |store| {
                    list_cached_snapshots(
                        store,
                        Some(&self_id),
                        host_selector.as_deref(),
                        query.as_deref(),
                        cap as usize,
                    )
                })?;
                if !cached.is_empty() {
                    return Ok((cached, vec![format!("{message}；以下结果来自本机缓存快照")]));
                }
                bail!("{message}");
            }
            Ok(QueryResult::Error { message, .. }) => bail!("{message}"),
            Ok(_) => bail!("跨设备列表响应格式不匹配"),
            Err(_) => {}
        }
    }

    let (mut items, cached_count) = db(database, |store| {
        let mut merged = if host_selector.is_none()
            || host_selector
                .as_deref()
                .is_some_and(|s| s.eq_ignore_ascii_case("all") || s == "*")
        {
            local_catalog(
                store,
                &redactor,
                &self_id,
                &self_name,
                query.as_deref(),
                Some(cap),
                include_archived,
            )?
        } else {
            Vec::new()
        };
        let cached = list_cached_snapshots(
            store,
            Some(&self_id),
            host_selector.as_deref(),
            query.as_deref(),
            cap as usize,
        )?;
        let count = cached.len();
        merged.extend(cached);
        merged.sort_by(|a, b| {
            b.updated_at
                .total_cmp(&a.updated_at)
                .then_with(|| b.session_id.cmp(&a.session_id))
        });
        merged.truncate(cap as usize);
        Ok((merged, count))
    })?;
    let mut warnings = Vec::new();
    if host_selector.is_some() && items.is_empty() {
        bail!("当前未建立桌面端 SSH 桥接，且未找到目标主机的本地缓存对话");
    }
    if cached_count > 0 {
        warnings.push("桌面端 SSH 实时通道未连接，远端设备对话仅展示已预置的快照记录".into());
    }
    items.truncate(cap as usize);
    Ok((items, warnings))
}

pub async fn federated_search(
    database: &Database,
    providers: &Arc<Mutex<ProviderStore>>,
    peer_hub: &PeerHub,
    host_selector: Option<String>,
    session_id: Option<String>,
    query: String,
    limit: u32,
) -> Result<(Vec<SessionSearchHit>, Vec<String>)> {
    let cap = limit.clamp(1, 100);
    let (self_id, self_name) = peer_hub.self_identity();
    let redactor = host_redactor(providers);

    if let Some(ref sel) = host_selector
        && is_self_selector(sel, &self_id, &self_name)
    {
        let hits = db(database, |store| {
            local_search(
                store,
                &redactor,
                &self_id,
                &self_name,
                &query,
                session_id.as_deref(),
                Some(cap),
            )
        })?;
        return Ok((hits, Vec::new()));
    }

    if peer_hub.has_bridge() {
        match peer_hub
            .query(Query::Search {
                host_id: host_selector.clone(),
                session_id: session_id.clone(),
                query: query.clone(),
                limit: cap,
            })
            .await
        {
            Ok(QueryResult::Search { hits, warnings }) => return Ok((hits, warnings)),
            Ok(QueryResult::Error { code, message }) if code == "host_offline" => {
                let cached = db(database, |store| {
                    search_cached_snapshots(
                        store,
                        Some(&self_id),
                        host_selector.as_deref(),
                        session_id.as_deref(),
                        &query,
                        cap as usize,
                    )
                })?;
                if !cached.is_empty() {
                    return Ok((cached, vec![format!("{message}；以下结果来自缓存快照")]));
                }
                bail!("{message}");
            }
            Ok(QueryResult::Error { message, .. }) => bail!("{message}"),
            Ok(_) => bail!("跨设备搜索响应格式不匹配"),
            Err(_) => {}
        }
    }

    let (hits, had_cached) = db(database, |store| {
        let mut merged = if host_selector.is_none()
            || host_selector
                .as_deref()
                .is_some_and(|s| s.eq_ignore_ascii_case("all") || s == "*")
        {
            local_search(
                store,
                &redactor,
                &self_id,
                &self_name,
                &query,
                session_id.as_deref(),
                Some(cap),
            )?
        } else {
            Vec::new()
        };
        let cached = search_cached_snapshots(
            store,
            Some(&self_id),
            host_selector.as_deref(),
            session_id.as_deref(),
            &query,
            cap as usize,
        )?;
        let had = !cached.is_empty();
        merged.extend(cached);
        merged.truncate(cap as usize);
        Ok((merged, had))
    })?;
    let mut warnings = Vec::new();
    if had_cached {
        warnings.push("桌面端 SSH 实时通道未连接，远端设备搜索结果来自缓存快照".into());
    }
    Ok((hits, warnings))
}

pub async fn federated_overview(
    database: &Database,
    providers: &Arc<Mutex<ProviderStore>>,
    peer_hub: &PeerHub,
    reference: &str,
    turn_offset: Option<u32>,
    turn_limit: Option<u32>,
) -> Result<SessionOverview> {
    let (host_sel, session_id) = parse_session_ref(reference)?;
    let (self_id, self_name) = peer_hub.self_identity();
    let redactor = host_redactor(providers);

    if host_sel
        .as_deref()
        .is_none_or(|sel| is_self_selector(sel, &self_id, &self_name))
    {
        let local_try = db(database, |store| {
            local_overview(
                store,
                &redactor,
                &self_id,
                &self_name,
                &session_id,
                turn_offset,
                turn_limit,
            )
        });
        if let Ok(overview) = local_try {
            return Ok(overview);
        }
        if host_sel.is_some() {
            return local_try;
        }
    }

    if let Some(ref target_host) = host_sel
        && peer_hub.has_bridge()
    {
        match peer_hub
            .query(Query::Overview {
                host_id: target_host.clone(),
                session_id: session_id.clone(),
                turn_offset,
                turn_limit,
            })
            .await
        {
            Ok(QueryResult::Overview { overview }) => {
                // Opportunistically refresh read-through snapshot in background when reading live.
                if let Ok(QueryResult::Snapshot { snapshot }) = peer_hub
                    .query(Query::Snapshot {
                        host_id: target_host.clone(),
                        session_id: session_id.clone(),
                    })
                    .await
                {
                    let _ = db(database, |store| {
                        stage_snapshots(store, &redactor, &[*snapshot])
                    });
                }
                return Ok(*overview);
            }
            Ok(QueryResult::Error { code, message }) if code != "host_offline" => {
                bail!("{message}");
            }
            _ => {}
        }
    }

    if let Some(snapshot) = db(database, |store| {
        load_cached_snapshot(store, host_sel.as_deref(), &session_id)
    })? {
        return Ok(cached_overview_from_snapshot(
            snapshot,
            turn_offset,
            turn_limit,
        ));
    }

    match host_sel {
        Some(host) => {
            bail!("无法连接主机 `{host}` 读取对话 `{session_id}`，且当前主机无可用预置快照")
        }
        None => {
            bail!("当前主机未找到对话 `{session_id}`；若为跨设备对话，请使用 `<host>/{session_id}`")
        }
    }
}

pub async fn federated_turn(
    database: &Database,
    providers: &Arc<Mutex<ProviderStore>>,
    peer_hub: &PeerHub,
    reference: &str,
    turn_index: u32,
) -> Result<SessionTurnDetail> {
    let (host_sel, session_id) = parse_session_ref(reference)?;
    let (self_id, self_name) = peer_hub.self_identity();
    let redactor = host_redactor(providers);

    if host_sel
        .as_deref()
        .is_none_or(|sel| is_self_selector(sel, &self_id, &self_name))
    {
        let local_try = db(database, |store| {
            local_turn_detail(
                store,
                &redactor,
                &self_id,
                &self_name,
                &session_id,
                turn_index,
            )
        });
        if let Ok(turn) = local_try {
            return Ok(turn);
        }
        if host_sel.is_some() {
            return local_try;
        }
    }

    if let Some(ref target_host) = host_sel
        && peer_hub.has_bridge()
    {
        match peer_hub
            .query(Query::Turn {
                host_id: target_host.clone(),
                session_id: session_id.clone(),
                turn_index,
            })
            .await
        {
            Ok(QueryResult::Turn { turn }) => return Ok(*turn),
            Ok(QueryResult::Error { code, message }) if code != "host_offline" => {
                bail!("{message}");
            }
            _ => {}
        }
    }

    if let Some(snapshot) = db(database, |store| {
        load_cached_snapshot(store, host_sel.as_deref(), &session_id)
    })? {
        return cached_turn_from_snapshot(snapshot, turn_index);
    }

    match host_sel {
        Some(host) => bail!(
            "无法连接主机 `{host}` 读取对话 `{session_id}` 第 {turn_index} 轮，且当前主机无可用预置快照"
        ),
        None => {
            bail!("当前主机未找到对话 `{session_id}`；若为跨设备对话，请使用 `<host>/{session_id}`")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use latte_work_protocol::{SubagentStatus, SubagentUpdate, TurnChanges, TurnUndoStatus};

    #[tokio::test]
    async fn tiered_reads_redact_secrets_strip_manifests_and_fall_back_to_staged_snapshots() {
        let dir = tempfile::tempdir().unwrap();
        let proj_dir = dir.path().join("repo");
        std::fs::create_dir_all(&proj_dir).unwrap();
        let store = Store::open(&dir.path().join("state.sqlite")).unwrap();
        let project = store.add_named_project(&proj_dir, Some("Alpha")).unwrap();
        let session = store
            .create_session(project.id.clone(), "claude".into())
            .unwrap();
        let prompt_with_manifest = format!(
            "Investigate Bearer secret_bearer_token_123456 and provider_secret_xyz{}\n[{{\"path\":\"src/lib.rs\",\"type\":\"file\"}}]",
            REF_MARKERS[1]
        );
        store
            .event(
                &session.id,
                EventKind::User {
                    text: prompt_with_manifest,
                    request_id: "req-1".into(),
                },
            )
            .unwrap();
        store
            .event(
                &session.id,
                EventKind::Tool {
                    id: "t1".into(),
                    name: "Bash".into(),
                    input: serde_json::json!({"command": "curl -H 'Authorization: Bearer secret_bearer_token_123456'"}),
                },
            )
            .unwrap();
        store
            .event(
                &session.id,
                EventKind::ToolResult {
                    id: "t1".into(),
                    content: serde_json::json!("ok sk-abcdefghijklmnopqrstuvwxyz123456"),
                    is_error: false,
                },
            )
            .unwrap();
        store
            .event(
                &session.id,
                EventKind::TurnChanges {
                    changes: TurnChanges {
                        request_id: "req-1".into(),
                        summary: latte_work_protocol::ChangeSummary {
                            entries: vec![TaskChange {
                                path: "src/lib.rs".into(),
                                status: "modified".into(),
                                added: Some(10),
                                removed: Some(2),
                            }],
                            total_files: Some(1),
                            next_offset: None,
                            offset: None,
                            added: 10,
                            removed: 2,
                            binary_files: 0,
                            truncated: false,
                            baseline_at: Some(1.0),
                            unavailable: None,
                        },
                        interrupted: false,
                        background_pending: false,
                        undo: TurnUndoStatus::Ready,
                    },
                },
            )
            .unwrap();
        store
            .event(
                &session.id,
                EventKind::Subagent {
                    update: SubagentUpdate {
                        id: "sub-1".into(),
                        tool_use_id: Some("t-sub".into()),
                        title: Some("Audit auth".into()),
                        agent_type: Some("research".into()),
                        status: Some(SubagentStatus::Completed),
                        summary: Some("Verified fix without provider_secret_xyz".into()),
                        last_tool: None,
                    },
                },
            )
            .unwrap();
        store
            .event(
                &session.id,
                EventKind::Text {
                    text: "Root cause fixed; rotated provider_secret_xyz.".into(),
                },
            )
            .unwrap();
        store
            .event(
                &session.id,
                EventKind::State {
                    status: Status::Completed,
                    message: None,
                },
            )
            .unwrap();

        let redactor = Redactor::new(["provider_secret_xyz".to_owned()]);
        let overview = local_overview(
            &store,
            &redactor,
            "devbox",
            "Devbox",
            &session.id,
            None,
            None,
        )
        .unwrap();
        assert_eq!(overview.total_turns, 1);
        assert!(!overview.turns[0].user_text.contains("src/lib.rs"));
        assert!(!overview.turns[0].user_text.contains("secret_bearer_token"));
        assert!(!overview.turns[0].user_text.contains("provider_secret_xyz"));
        assert!(
            !overview.turns[0]
                .assistant_text
                .contains("provider_secret_xyz")
        );
        assert_eq!(overview.turns[0].changed_files, 1);
        assert_eq!(overview.subagents.len(), 1);
        assert!(
            !overview.subagents[0]
                .summary
                .as_deref()
                .unwrap()
                .contains("provider_secret_xyz")
        );

        let detail =
            local_turn_detail(&store, &redactor, "devbox", "Devbox", &session.id, 1).unwrap();
        assert_eq!(detail.tools.len(), 1);
        assert!(
            !detail.tools[0]
                .input_summary
                .contains("secret_bearer_token")
        );
        assert!(
            !detail.tools[0]
                .output_summary
                .as_deref()
                .unwrap()
                .contains("sk-abcdef")
        );
        assert_eq!(detail.changed_files[0].path, "src/lib.rs");

        // Stage snapshot onto a second host's store and verify offline fallback
        let snap = local_snapshot(&store, &redactor, "devbox", "Devbox", &session.id).unwrap();
        let remote_dir = tempfile::tempdir().unwrap();
        let remote_db: Database = Arc::new(Mutex::new(
            Store::open(&remote_dir.path().join("state.sqlite")).unwrap(),
        ));
        let providers = Arc::new(Mutex::new(ProviderStore::open(remote_dir.path()).unwrap()));
        db(&remote_db, |s| stage_snapshots(s, &redactor, &[snap])).unwrap();

        let offline_hub = PeerHub::default();
        let fallback_overview = federated_overview(
            &remote_db,
            &providers,
            &offline_hub,
            &format!("devbox/{}", session.id),
            None,
            None,
        )
        .await
        .unwrap();
        assert!(fallback_overview.cached_fallback);
        assert_eq!(fallback_overview.meta.host_id, "devbox");
        assert_eq!(fallback_overview.turns.len(), 1);

        let fallback_turn = federated_turn(
            &remote_db,
            &providers,
            &offline_hub,
            &format!("Devbox/{}", session.id),
            1,
        )
        .await
        .unwrap();
        assert!(fallback_turn.cached_fallback);
        assert_eq!(fallback_turn.changed_files[0].path, "src/lib.rs");
    }
}
