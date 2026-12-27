//! Detached standalone Task and Side-Tab windows.
//!
//! Security boundary: Only first-party workbench webviews (`"main"` and `"detached-<uuid>"`)
//! match `capabilities/default.json` and pass [`is_workbench_webview_label`]. Child `"browser-*"`
//! webviews remain completely unprivileged.

use crate::Connections;
use continue_protocol::Request;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    sync::{Mutex, atomic::Ordering},
    time::Duration,
};
use tauri::{
    AppHandle, Emitter, EventTarget, Manager, State, Webview, WebviewUrl, WebviewWindowBuilder,
};
use tokio::sync::oneshot;

pub const DETACHED_PREFIX: &str = "detached-";
pub const MAX_DETACHED_WINDOWS: usize = 32;
const MAX_PENDING_DOCKS: usize = 64;
const MAX_PENDING_PARENT_ACTIONS: usize = 64;
const MAX_JSON_META_BYTES: usize = 64 * 1024;
const MAX_DRAFT_JSON_BYTES: usize = 512 * 1024;
const MAX_TAB_JSON_BYTES: usize = 1024 * 1024;

pub const DETACHED_WINDOWS_CHANGED_EVENT: &str = "continue:detached-windows-changed";
pub const DETACHED_HANDOFF_ACKED_EVENT: &str = "continue:detached-handoff-acked";
pub const DETACHED_WORKSPACE_REBOUND_EVENT: &str = "continue:detached-workspace-rebound";
pub const DETACHED_WORKSPACE_CONTEXT_UPDATED_EVENT: &str =
    "continue:detached-workspace-context-updated";
pub const DETACHED_TAB_UPDATED_EVENT: &str = "continue:detached-tab-updated";
pub const DETACHED_TAB_CLOSE_REQUESTED_EVENT: &str = "continue:detached-tab-close-requested";
pub const DOCK_TASK_EVENT: &str = "continue:dock-task";
pub const DOCK_TAB_EVENT: &str = "continue:dock-tab";
pub const PARENT_ACTION_EVENT: &str = "continue:detached-parent-action";

pub fn is_detached_window_label(label: &str) -> bool {
    label
        .strip_prefix(DETACHED_PREFIX)
        .is_some_and(|rest| uuid::Uuid::parse_str(rest).is_ok())
}

pub fn is_workbench_webview_label(label: &str) -> bool {
    label == "main" || is_detached_window_label(label)
}

pub fn check_workbench_caller(view: &Webview) -> Result<(), String> {
    if !is_workbench_webview_label(view.label()) {
        return Err("窗口操作仅允许由工作台界面发起".into());
    }
    Ok(())
}

/// Checks native `Window` + workbench `Webview` existence directly rather than
/// `app.get_webview_window(label)`, because mounting a `"browser-*"` child WebView via
/// `window.add_child(...)` makes `Window::is_webview_window()` return `false` in Tauri 2.
pub fn is_workbench_window_alive(app: &AppHandle, label: &str) -> bool {
    is_workbench_webview_label(label)
        && app.get_window(label).is_some()
        && app.get_webview(label).is_some()
}

pub fn active_workbench_window_labels(app: &AppHandle) -> Vec<String> {
    app.windows()
        .keys()
        .filter(|label| is_workbench_window_alive(app, label))
        .cloned()
        .collect()
}

pub fn emit_to_workbench_webview<S: Serialize + Clone>(
    app: &AppHandle,
    label: &str,
    event: &str,
    payload: S,
) {
    if is_workbench_webview_label(label) {
        let _ = app.emit_to(EventTarget::webview(label), event, payload);
    }
}

pub fn emit_to_workbench_webviews<S: Serialize + Clone>(app: &AppHandle, event: &str, payload: S) {
    let _ = app.emit_filter(event, payload, |target| match target {
        EventTarget::Webview { label }
        | EventTarget::WebviewWindow { label }
        | EventTarget::Window { label }
        | EventTarget::AnyLabel { label } => is_workbench_webview_label(label),
        _ => false,
    });
}

pub fn focused_workbench_webview_label(app: &AppHandle) -> String {
    for (label, window) in app.windows() {
        if is_workbench_window_alive(app, &label) && window.is_focused().unwrap_or(false) {
            return label;
        }
    }
    "main".to_owned()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DetachedKind {
    Task,
    Tab,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DetachedWindowPayload {
    #[serde(rename_all = "camelCase")]
    Task {
        #[serde(default)]
        handoff_id: Option<String>,
        host_id: String,
        host_name: String,
        #[serde(default)]
        host: Option<serde_json::Value>,
        project_id: String,
        #[serde(default)]
        project: Option<serde_json::Value>,
        session_id: String,
        #[serde(default)]
        session: Option<serde_json::Value>,
        title: String,
        #[serde(default)]
        initial_draft: Option<serde_json::Value>,
        #[serde(default)]
        side_drafts: Option<serde_json::Value>,
        #[serde(default)]
        pending_send: Option<serde_json::Value>,
        #[serde(default)]
        side_admissions: Option<serde_json::Value>,
    },
    #[serde(rename_all = "camelCase")]
    Tab {
        #[serde(default)]
        handoff_id: Option<String>,
        workspace_id: String,
        host_id: String,
        host_name: String,
        #[serde(default)]
        host: Option<serde_json::Value>,
        #[serde(default)]
        tab_host: Option<serde_json::Value>,
        #[serde(default)]
        parent_project_id: Option<String>,
        #[serde(default)]
        project: Option<serde_json::Value>,
        #[serde(default)]
        session_id: Option<String>,
        #[serde(default)]
        session: Option<serde_json::Value>,
        tab_id: String,
        tab_kind: String,
        tab_title: String,
        tab: serde_json::Value,
        #[serde(default)]
        initial_side_draft: Option<serde_json::Value>,
        #[serde(default)]
        initial_side_admission: Option<serde_json::Value>,
    },
}

fn check_bounded_id(value: &str, name: &str) -> Result<(), String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return Err(format!("{name}无效"));
    }
    Ok(())
}

fn check_json_size(
    value: &Option<serde_json::Value>,
    limit: usize,
    label: &str,
) -> Result<(), String> {
    if let Some(v) = value {
        let len = serde_json::to_vec(v).map_err(|e| e.to_string())?.len();
        if len > limit {
            return Err(format!("{label}超出大小限制"));
        }
    }
    Ok(())
}

impl DetachedWindowPayload {
    pub fn validate(&self) -> Result<(), String> {
        match self {
            Self::Task {
                handoff_id,
                host_id,
                host_name,
                host,
                project_id,
                project,
                session_id,
                session,
                title,
                initial_draft,
                side_drafts,
                pending_send,
                side_admissions,
            } => {
                if let Some(hid) = handoff_id
                    && hid.len() > 128
                {
                    return Err("交接标识无效".into());
                }
                check_bounded_id(host_id, "主机 ID")?;
                if host_name.len() > 256 || title.len() > 512 {
                    return Err("窗口标题过长".into());
                }
                if project_id.len() > 256 {
                    return Err("项目 ID 无效".into());
                }
                check_bounded_id(session_id, "会话 ID")?;
                check_json_size(host, MAX_JSON_META_BYTES, "主机配置")?;
                check_json_size(project, MAX_JSON_META_BYTES, "项目信息")?;
                check_json_size(session, MAX_JSON_META_BYTES, "会话信息")?;
                check_json_size(initial_draft, MAX_DRAFT_JSON_BYTES, "草稿内容")?;
                check_json_size(side_drafts, MAX_DRAFT_JSON_BYTES, "任务分支草稿")?;
                check_json_size(pending_send, MAX_DRAFT_JSON_BYTES, "待确认发送状态")?;
                check_json_size(side_admissions, MAX_DRAFT_JSON_BYTES, "任务分支待确认状态")?;
            }
            Self::Tab {
                handoff_id,
                workspace_id,
                host_id,
                host_name,
                host,
                tab_host,
                parent_project_id,
                project,
                session_id,
                session,
                tab_id,
                tab_kind,
                tab_title,
                tab,
                initial_side_draft,
                initial_side_admission,
            } => {
                if let Some(hid) = handoff_id
                    && hid.len() > 128
                {
                    return Err("交接标识无效".into());
                }
                check_bounded_id(workspace_id, "工作区 ID")?;
                check_bounded_id(host_id, "主机 ID")?;
                check_bounded_id(tab_id, "标签 ID")?;
                check_bounded_id(tab_kind, "标签类型")?;
                if host_name.len() > 256 || tab_title.len() > 512 {
                    return Err("标签标题过长".into());
                }
                if let Some(pid) = parent_project_id
                    && pid.len() > 256
                {
                    return Err("项目 ID 无效".into());
                }
                if let Some(sid) = session_id
                    && !sid.is_empty()
                {
                    check_bounded_id(sid, "会话 ID")?;
                }
                check_json_size(host, MAX_JSON_META_BYTES, "主机配置")?;
                check_json_size(tab_host, MAX_JSON_META_BYTES, "标签主机配置")?;
                check_json_size(project, MAX_JSON_META_BYTES, "项目信息")?;
                check_json_size(session, MAX_JSON_META_BYTES, "会话信息")?;
                check_json_size(initial_side_draft, MAX_DRAFT_JSON_BYTES, "任务分支草稿")?;
                check_json_size(
                    initial_side_admission,
                    MAX_DRAFT_JSON_BYTES,
                    "任务分支待确认状态",
                )?;
                let tab_bytes = serde_json::to_vec(tab).map_err(|e| e.to_string())?.len();
                if tab_bytes > MAX_TAB_JSON_BYTES {
                    return Err("标签内容超出独立窗口承载限制".into());
                }
            }
        }
        Ok(())
    }

    fn set_handoff_id(&mut self, next: Option<String>) {
        match self {
            Self::Task { handoff_id, .. } | Self::Tab { handoff_id, .. } => {
                *handoff_id = next;
            }
        }
    }

    pub fn window_title(&self) -> String {
        match self {
            Self::Task { title, .. } => {
                let clean = title.trim();
                if clean.is_empty() {
                    "Continue · 任务".into()
                } else {
                    format!("{clean} — Continue")
                }
            }
            Self::Tab { tab_title, .. } => {
                let clean = tab_title.trim();
                if clean.is_empty() {
                    "Continue · 工作区标签".into()
                } else {
                    format!("{clean} — Continue")
                }
            }
        }
    }

    pub fn summary(&self, label: &str) -> DetachedWindowSummary {
        match self {
            Self::Task {
                host_id,
                project_id,
                session_id,
                title,
                ..
            } => DetachedWindowSummary {
                label: label.to_owned(),
                kind: DetachedKind::Task,
                host_id: host_id.clone(),
                project_id: (!project_id.is_empty()).then(|| project_id.clone()),
                session_id: Some(session_id.clone()),
                workspace_id: Some(session_id.clone()),
                tab_id: None,
                tab_kind: None,
                title: title.clone(),
            },
            Self::Tab {
                workspace_id,
                host_id,
                parent_project_id,
                project,
                session_id,
                tab_id,
                tab_kind,
                tab_title,
                ..
            } => {
                let project_id = parent_project_id
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .or_else(|| {
                        project
                            .as_ref()
                            .and_then(|value| value.get("id"))
                            .and_then(serde_json::Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                    });
                DetachedWindowSummary {
                    label: label.to_owned(),
                    kind: DetachedKind::Tab,
                    host_id: host_id.clone(),
                    project_id,
                    session_id: session_id.clone().filter(|s| !s.is_empty()),
                    workspace_id: Some(workspace_id.clone()),
                    tab_id: Some(tab_id.clone()),
                    tab_kind: Some(tab_kind.clone()),
                    title: tab_title.clone(),
                }
            }
        }
    }

    fn strip_transient_drafts(&mut self) {
        match self {
            Self::Task {
                handoff_id,
                initial_draft,
                side_drafts,
                pending_send,
                side_admissions,
                ..
            } => {
                *handoff_id = None;
                *initial_draft = None;
                *side_drafts = None;
                *pending_send = None;
                *side_admissions = None;
            }
            Self::Tab {
                handoff_id,
                initial_side_draft,
                initial_side_admission,
                ..
            } => {
                *handoff_id = None;
                *initial_side_draft = None;
                *initial_side_admission = None;
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachedWindowSummary {
    pub label: String,
    pub kind: DetachedKind,
    pub host_id: String,
    pub project_id: Option<String>,
    pub session_id: Option<String>,
    pub workspace_id: Option<String>,
    pub tab_id: Option<String>,
    pub tab_kind: Option<String>,
    pub title: String,
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachedWindowBoundsHint {
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub width: Option<f64>,
    pub height: Option<f64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenDetachedWindowResult {
    pub label: String,
    pub reused: bool,
    pub handoff_id: Option<String>,
    pub windows: Vec<DetachedWindowSummary>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachedHandoffAckPayload {
    pub handoff_id: String,
    pub label: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachedWorkspaceReboundPayload {
    pub old_workspace_id: String,
    pub workspace_id: String,
    pub host_id: String,
    pub parent_project_id: Option<String>,
    pub project: Option<serde_json::Value>,
    pub session_id: String,
    pub session: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachedWorkspaceContextPayload {
    pub workspace_id: String,
    pub host_id: String,
    pub host_name: String,
    #[serde(default)]
    pub host: Option<serde_json::Value>,
    #[serde(default)]
    pub parent_project_id: Option<String>,
    #[serde(default)]
    pub project: Option<serde_json::Value>,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachedCloseRequestPayload {
    pub seq: u64,
}

struct DetachedRecord {
    payload: DetachedWindowPayload,
    source_label: String,
    handoff_id: Option<String>,
    building: bool,
    closing_requested: bool,
    close_approved: bool,
    close_seq: u64,
    close_js_handled_seq: u64,
}

#[derive(Default)]
pub struct DetachedWindowStore {
    records: Mutex<BTreeMap<String, DetachedRecord>>,
    pending_docks: Mutex<BTreeMap<String, oneshot::Sender<Result<(), String>>>>,
    pending_parent_actions: Mutex<BTreeMap<String, oneshot::Sender<Result<(), String>>>>,
}

pub enum ReserveOutcome {
    Existing {
        label: String,
        updated_tab: Option<serde_json::Value>,
    },
    Reserved {
        label: String,
        handoff_id: String,
    },
}

#[derive(Clone, Debug)]
pub enum CloseGate {
    AllowImmediate {
        broadcast: Option<Vec<DetachedWindowSummary>>,
    },
    AwaitTabCleanup {
        already_requested: bool,
        seq: u64,
        terminal_fallback: Option<(String, String)>,
    },
}

impl DetachedWindowStore {
    pub fn reserve(
        &self,
        mut payload: DetachedWindowPayload,
        source_label: &str,
        is_alive: impl Fn(&str) -> bool,
    ) -> Result<ReserveOutcome, String> {
        payload.validate()?;
        let mut records = self
            .records
            .lock()
            .map_err(|_| "独立窗口状态锁异常".to_string())?;
        records.retain(|label, rec| rec.building || is_alive(label));

        // Deduplicate by `(hostId, sessionId)` for tasks and `(workspaceId, tabId)` for tabs.
        let existing_label = records
            .iter()
            .find(|(_, rec)| {
                if rec.closing_requested || rec.close_approved {
                    return false;
                }
                match (&rec.payload, &payload) {
                    (
                        DetachedWindowPayload::Task {
                            host_id: a_host,
                            session_id: a_sid,
                            ..
                        },
                        DetachedWindowPayload::Task {
                            host_id: b_host,
                            session_id: b_sid,
                            ..
                        },
                    ) => a_host == b_host && a_sid == b_sid,
                    (
                        DetachedWindowPayload::Tab {
                            workspace_id: a_ws,
                            tab_id: a_tid,
                            ..
                        },
                        DetachedWindowPayload::Tab {
                            workspace_id: b_ws,
                            tab_id: b_tid,
                            ..
                        },
                    ) => a_ws == b_ws && a_tid == b_tid,
                    _ => false,
                }
            })
            .map(|(label, _)| label.clone());

        if let Some(existing) = existing_label {
            let mut updated_tab = None;
            if let (
                Some(rec),
                DetachedWindowPayload::Tab {
                    tab: next_tab,
                    tab_title: next_title,
                    ..
                },
            ) = (records.get_mut(&existing), &payload)
                && let DetachedWindowPayload::Tab { tab, tab_title, .. } = &mut rec.payload
            {
                *tab = next_tab.clone();
                if !next_title.trim().is_empty() {
                    *tab_title = next_title.clone();
                }
                updated_tab = Some(next_tab.clone());
            }
            return Ok(ReserveOutcome::Existing {
                label: existing,
                updated_tab,
            });
        }

        if records.len() >= MAX_DETACHED_WINDOWS {
            return Err(format!("最多同时打开 {MAX_DETACHED_WINDOWS} 个独立窗口"));
        }

        let label = format!("{DETACHED_PREFIX}{}", uuid::Uuid::new_v4());
        let handoff_id = uuid::Uuid::new_v4().to_string();
        payload.set_handoff_id(Some(handoff_id.clone()));
        records.insert(
            label.clone(),
            DetachedRecord {
                payload,
                source_label: source_label.to_owned(),
                handoff_id: Some(handoff_id.clone()),
                building: true,
                closing_requested: false,
                close_approved: false,
                close_seq: 0,
                close_js_handled_seq: 0,
            },
        );
        Ok(ReserveOutcome::Reserved { label, handoff_id })
    }

    pub fn finish_build(&self, label: &str, succeeded: bool) -> Vec<DetachedWindowSummary> {
        let Ok(mut records) = self.records.lock() else {
            return Vec::new();
        };
        if succeeded {
            if let Some(rec) = records.get_mut(label) {
                rec.building = false;
            }
        } else {
            records.remove(label);
        }
        Self::collect_summaries(&records)
    }

    /// Reads the window's initialization payload without discarding transient drafts until
    /// [`Self::ack_init`] confirms the destination React root actually adopted them.
    pub fn read_init_payload(&self, label: &str) -> Option<DetachedWindowPayload> {
        let records = self.records.lock().ok()?;
        let rec = records.get(label)?;
        Some(rec.payload.clone())
    }

    /// Strips transient drafts from Rust memory and returns `(source_label, handoff_id)` once
    /// when the destination window confirms adoption.
    pub fn ack_init(
        &self,
        label: &str,
        expected_handoff_id: Option<&str>,
    ) -> Option<(String, String)> {
        let mut records = self.records.lock().ok()?;
        let rec = records.get_mut(label)?;
        rec.payload.strip_transient_drafts();
        let current_hid = rec.handoff_id.as_deref()?;
        if let Some(expected) = expected_handoff_id
            && expected != current_hid
        {
            return None;
        }
        let hid = rec.handoff_id.take()?;
        Some((rec.source_label.clone(), hid))
    }

    pub fn summaries(&self, is_alive: impl Fn(&str) -> bool) -> Vec<DetachedWindowSummary> {
        let Ok(mut records) = self.records.lock() else {
            return Vec::new();
        };
        records.retain(|label, rec| rec.building || is_alive(label));
        Self::collect_summaries(&records)
    }

    pub fn find_task_window(
        &self,
        host_id: &str,
        session_id: &str,
        is_alive: impl Fn(&str) -> bool,
    ) -> Option<String> {
        let mut records = self.records.lock().ok()?;
        records.retain(|label, rec| rec.building || is_alive(label));
        records.iter().find_map(|(label, rec)| {
            if rec.closing_requested || rec.close_approved {
                return None;
            }
            match &rec.payload {
                DetachedWindowPayload::Task {
                    host_id: h,
                    session_id: s,
                    ..
                } if h == host_id && s == session_id => Some(label.clone()),
                _ => None,
            }
        })
    }

    pub fn find_tab_window(
        &self,
        workspace_id: &str,
        tab_id: &str,
        is_alive: impl Fn(&str) -> bool,
    ) -> Option<String> {
        let mut records = self.records.lock().ok()?;
        records.retain(|label, rec| rec.building || is_alive(label));
        records.iter().find_map(|(label, rec)| {
            if rec.closing_requested || rec.close_approved {
                return None;
            }
            match &rec.payload {
                DetachedWindowPayload::Tab {
                    workspace_id: ws,
                    tab_id: tid,
                    ..
                } if ws == workspace_id && tid == tab_id => Some(label.clone()),
                _ => None,
            }
        })
    }

    pub fn rebind_workspace(
        &self,
        rebound: &DetachedWorkspaceReboundPayload,
        is_alive: impl Fn(&str) -> bool,
    ) -> Result<(Vec<String>, Vec<DetachedWindowSummary>), String> {
        check_bounded_id(&rebound.old_workspace_id, "原工作区 ID")?;
        check_bounded_id(&rebound.workspace_id, "新工作区 ID")?;
        check_bounded_id(&rebound.host_id, "主机 ID")?;
        check_bounded_id(&rebound.session_id, "会话 ID")?;
        if let Some(ref pid) = rebound.parent_project_id
            && pid.len() > 256
        {
            return Err("项目 ID 无效".into());
        }
        check_json_size(&rebound.project, MAX_JSON_META_BYTES, "项目信息")?;
        let session_len = serde_json::to_vec(&rebound.session)
            .map_err(|e| e.to_string())?
            .len();
        if session_len > MAX_JSON_META_BYTES {
            return Err("会话信息超出大小限制".into());
        }

        let mut records = self
            .records
            .lock()
            .map_err(|_| "独立窗口状态锁异常".to_string())?;
        records.retain(|label, rec| rec.building || is_alive(label));
        let mut affected = Vec::new();
        for (label, rec) in records.iter_mut() {
            if let DetachedWindowPayload::Tab {
                workspace_id,
                host_id,
                parent_project_id,
                project,
                session_id,
                session,
                ..
            } = &mut rec.payload
                && *workspace_id == rebound.old_workspace_id
                && *host_id == rebound.host_id
            {
                *workspace_id = rebound.workspace_id.clone();
                *parent_project_id = rebound.parent_project_id.clone();
                if rebound.project.is_some() {
                    *project = rebound.project.clone();
                }
                *session_id = Some(rebound.session_id.clone());
                *session = Some(rebound.session.clone());
                affected.push(label.clone());
            }
        }
        let summaries = Self::collect_summaries(&records);
        Ok((affected, summaries))
    }

    pub fn update_workspace_context(
        &self,
        ctx: &DetachedWorkspaceContextPayload,
        is_alive: impl Fn(&str) -> bool,
    ) -> Result<(Vec<String>, Vec<DetachedWindowSummary>), String> {
        check_bounded_id(&ctx.workspace_id, "工作区 ID")?;
        check_bounded_id(&ctx.host_id, "主机 ID")?;
        if ctx.host_name.len() > 256 {
            return Err("主机名称过长".into());
        }
        if let Some(ref pid) = ctx.parent_project_id
            && pid.len() > 256
        {
            return Err("项目 ID 无效".into());
        }
        check_json_size(&ctx.host, MAX_JSON_META_BYTES, "主机配置")?;
        check_json_size(&ctx.project, MAX_JSON_META_BYTES, "项目信息")?;

        let mut records = self
            .records
            .lock()
            .map_err(|_| "独立窗口状态锁异常".to_string())?;
        records.retain(|label, rec| rec.building || is_alive(label));
        let mut affected = Vec::new();
        for (label, rec) in records.iter_mut() {
            if let DetachedWindowPayload::Tab {
                workspace_id,
                host_id,
                host_name,
                host,
                parent_project_id,
                project,
                session_id,
                ..
            } = &mut rec.payload
                && *workspace_id == ctx.workspace_id
                && session_id.as_deref().unwrap_or("").is_empty()
            {
                *host_id = ctx.host_id.clone();
                *host_name = ctx.host_name.clone();
                *host = ctx.host.clone();
                *parent_project_id = ctx.parent_project_id.clone();
                *project = ctx.project.clone();
                affected.push(label.clone());
            }
        }
        let summaries = Self::collect_summaries(&records);
        Ok((affected, summaries))
    }

    pub fn update_meta(
        &self,
        label: &str,
        next_title: Option<String>,
        next_tab_id: Option<String>,
        next_tab: Option<serde_json::Value>,
    ) -> Result<Option<(String, Vec<DetachedWindowSummary>)>, String> {
        if let Some(ref title) = next_title
            && title.len() > 512
        {
            return Err("窗口标题过长".into());
        }
        if let Some(ref tid) = next_tab_id {
            check_bounded_id(tid, "标签 ID")?;
        }
        if let Some(ref tab_val) = next_tab {
            let len = serde_json::to_vec(tab_val)
                .map_err(|e| e.to_string())?
                .len();
            if len > MAX_TAB_JSON_BYTES {
                return Err("标签内容超出限制".into());
            }
        }
        let mut records = self
            .records
            .lock()
            .map_err(|_| "独立窗口状态锁异常".to_string())?;
        let Some(rec) = records.get_mut(label) else {
            return Ok(None);
        };
        match &mut rec.payload {
            DetachedWindowPayload::Task { title, .. } => {
                if let Some(t) = next_title
                    && !t.trim().is_empty()
                {
                    *title = t;
                }
            }
            DetachedWindowPayload::Tab {
                tab_id,
                tab_title,
                tab,
                ..
            } => {
                // Enforce fixed tab identity on detached tab windows.
                if let Some(ref tid) = next_tab_id
                    && tid != tab_id
                {
                    return Err("独立标签窗口不允许切换为其他标签身份".into());
                }
                if let Some(ref tval) = next_tab
                    && let Some(val_id) = tval.get("id").and_then(serde_json::Value::as_str)
                    && val_id != tab_id
                {
                    return Err("独立标签窗口不允许切换为其他标签身份".into());
                }
                if let Some(t) = next_title
                    && !t.trim().is_empty()
                {
                    *tab_title = t;
                }
                if let Some(tval) = next_tab {
                    *tab = tval;
                }
            }
        }
        let win_title = rec.payload.window_title();
        let summaries = Self::collect_summaries(&records);
        Ok(Some((win_title, summaries)))
    }

    pub fn register_pending_dock(
        &self,
    ) -> Result<(String, oneshot::Receiver<Result<(), String>>), String> {
        let mut pending = self
            .pending_docks
            .lock()
            .map_err(|_| "独立窗口归位确认锁异常".to_string())?;
        if pending.len() >= MAX_PENDING_DOCKS {
            return Err("同时进行的窗口归位请求过多，请稍后重试".into());
        }
        let dock_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        pending.insert(dock_id.clone(), tx);
        Ok((dock_id, rx))
    }

    pub fn complete_pending_dock(&self, dock_id: &str, error: Option<String>) -> bool {
        let Ok(mut pending) = self.pending_docks.lock() else {
            return false;
        };
        let Some(tx) = pending.remove(dock_id) else {
            return false;
        };
        let outcome = match error.filter(|msg| !msg.trim().is_empty()) {
            Some(msg) => Err(msg),
            None => Ok(()),
        };
        tx.send(outcome).is_ok()
    }

    pub fn cancel_pending_dock(&self, dock_id: &str) {
        if let Ok(mut pending) = self.pending_docks.lock() {
            pending.remove(dock_id);
        }
    }

    pub fn register_pending_parent_action(
        &self,
    ) -> Result<(String, oneshot::Receiver<Result<(), String>>), String> {
        let mut pending = self
            .pending_parent_actions
            .lock()
            .map_err(|_| "跨窗口操作确认锁异常".to_string())?;
        if pending.len() >= MAX_PENDING_PARENT_ACTIONS {
            return Err("同时进行的跨窗口操作过多，请稍后重试".into());
        }
        let ack_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        pending.insert(ack_id.clone(), tx);
        Ok((ack_id, rx))
    }

    pub fn complete_pending_parent_action(&self, ack_id: &str, error: Option<String>) -> bool {
        let Ok(mut pending) = self.pending_parent_actions.lock() else {
            return false;
        };
        let Some(tx) = pending.remove(ack_id) else {
            return false;
        };
        let outcome = match error.filter(|msg| !msg.trim().is_empty()) {
            Some(msg) => Err(msg),
            None => Ok(()),
        };
        tx.send(outcome).is_ok()
    }

    pub fn cancel_pending_parent_action(&self, ack_id: &str) {
        if let Ok(mut pending) = self.pending_parent_actions.lock() {
            pending.remove(ack_id);
        }
    }

    pub fn approve_and_remove(&self, label: &str) -> Option<Vec<DetachedWindowSummary>> {
        let mut records = self.records.lock().ok()?;
        records
            .remove(label)
            .map(|_| Self::collect_summaries(&records))
    }

    pub fn note_close_js_handling(&self, label: &str, seq: u64) {
        if let Ok(mut records) = self.records.lock()
            && let Some(rec) = records.get_mut(label)
        {
            rec.close_js_handled_seq = rec.close_js_handled_seq.max(seq);
        }
    }

    pub fn cancel_close_request(&self, label: &str) {
        if let Ok(mut records) = self.records.lock()
            && let Some(rec) = records.get_mut(label)
        {
            rec.closing_requested = false;
        }
    }

    pub fn should_run_crashed_close_fallback(&self, label: &str, seq: u64) -> bool {
        let Ok(records) = self.records.lock() else {
            return false;
        };
        let Some(rec) = records.get(label) else {
            return false;
        };
        rec.closing_requested
            && !rec.close_approved
            && rec.close_seq == seq
            && rec.close_js_handled_seq < seq
    }

    pub fn on_close_requested(&self, label: &str) -> CloseGate {
        let Ok(mut records) = self.records.lock() else {
            return CloseGate::AllowImmediate { broadcast: None };
        };
        let Some(rec) = records.get_mut(label) else {
            return CloseGate::AllowImmediate { broadcast: None };
        };
        if rec.close_approved {
            records.remove(label);
            return CloseGate::AllowImmediate {
                broadcast: Some(Self::collect_summaries(&records)),
            };
        }
        match &rec.payload {
            DetachedWindowPayload::Task { .. } => {
                records.remove(label);
                CloseGate::AllowImmediate {
                    broadcast: Some(Self::collect_summaries(&records)),
                }
            }
            DetachedWindowPayload::Tab {
                host_id,
                tab_id,
                tab_kind,
                tab,
                ..
            } => {
                let already_requested = rec.closing_requested;
                if !already_requested {
                    rec.close_seq = rec.close_seq.saturating_add(1);
                    rec.closing_requested = true;
                }
                let seq = rec.close_seq;
                let term_host = tab
                    .get("hostId")
                    .and_then(serde_json::Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(host_id);
                let terminal_fallback =
                    (tab_kind == "terminal").then(|| (term_host.to_owned(), tab_id.clone()));
                CloseGate::AwaitTabCleanup {
                    already_requested,
                    seq,
                    terminal_fallback,
                }
            }
        }
    }

    fn collect_summaries(records: &BTreeMap<String, DetachedRecord>) -> Vec<DetachedWindowSummary> {
        records
            .iter()
            .filter(|(_, rec)| !rec.building && !rec.close_approved)
            .map(|(label, rec)| rec.payload.summary(label))
            .collect()
    }
}

fn focus_window_by_label(app: &AppHandle, label: &str) -> bool {
    if !is_workbench_window_alive(app, label) {
        return false;
    }
    if let Some(window) = app.get_window(label) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        true
    } else {
        false
    }
}

#[tauri::command]
pub async fn open_detached_window(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
    connections: State<'_, Connections>,
    payload: DetachedWindowPayload,
    bounds: Option<DetachedWindowBoundsHint>,
) -> Result<OpenDetachedWindowResult, String> {
    check_workbench_caller(&view)?;
    if connections.quitting.load(Ordering::SeqCst) {
        return Err("正在退出，无法打开独立窗口".into());
    }
    let app = view.app_handle();
    let source_label = view.label().to_owned();
    let is_task = matches!(payload, DetachedWindowPayload::Task { .. });
    let window_title = payload.window_title();

    match store.reserve(payload, &source_label, |label| {
        is_workbench_window_alive(app, label)
    })? {
        ReserveOutcome::Existing { label, updated_tab } => {
            if let Some(tab) = updated_tab {
                emit_to_workbench_webview(app, &label, DETACHED_TAB_UPDATED_EVENT, tab);
            }
            focus_window_by_label(app, &label);
            let windows = store.summaries(|l| is_workbench_window_alive(app, l));
            emit_to_workbench_webviews(app, DETACHED_WINDOWS_CHANGED_EVENT, &windows);
            Ok(OpenDetachedWindowResult {
                label,
                reused: true,
                handoff_id: None,
                windows,
            })
        }
        ReserveOutcome::Reserved { label, handoff_id } => {
            let (default_w, default_h, min_w, min_h) = if is_task {
                (1120.0, 820.0, 680.0, 520.0)
            } else {
                (920.0, 720.0, 480.0, 380.0)
            };
            let width = bounds
                .and_then(|b| b.width)
                .filter(|v| v.is_finite())
                .map(|v| v.clamp(min_w, 3840.0))
                .unwrap_or(default_w);
            let height = bounds
                .and_then(|b| b.height)
                .filter(|v| v.is_finite())
                .map(|v| v.clamp(min_h, 2400.0))
                .unwrap_or(default_h);
            let url = WebviewUrl::App(format!("index.html?detached={label}").into());
            let mut builder = WebviewWindowBuilder::new(app, &label, url)
                .title(&window_title)
                .inner_size(width, height)
                .min_inner_size(min_w, min_h)
                .disable_drag_drop_handler()
                .background_color(tauri::window::Color(0x0D, 0x0D, 0x0D, 0xFF));
            #[cfg(target_os = "macos")]
            {
                builder = builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true)
                    .traffic_light_position(tauri::LogicalPosition::new(16.0, 27.0));
            }
            if let Some(hint) = bounds
                && let (Some(x), Some(y)) = (hint.x, hint.y)
                && x.is_finite()
                && y.is_finite()
                && (-16384.0..=32768.0).contains(&x)
                && (-16384.0..=32768.0).contains(&y)
            {
                builder = builder.position(x, y);
            }
            match builder.build() {
                Ok(window) => {
                    let _ = window.set_focus();
                    let windows = store.finish_build(&label, true);
                    emit_to_workbench_webviews(app, DETACHED_WINDOWS_CHANGED_EVENT, &windows);
                    Ok(OpenDetachedWindowResult {
                        label,
                        reused: false,
                        handoff_id: Some(handoff_id),
                        windows,
                    })
                }
                Err(error) => {
                    store.finish_build(&label, false);
                    Err(format!("无法创建独立窗口：{error}"))
                }
            }
        }
    }
}

#[tauri::command]
pub fn detached_window_init(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
    label: String,
) -> Result<Option<DetachedWindowPayload>, String> {
    if !is_detached_window_label(&label) || view.label() != label {
        return Err("仅允许独立窗口读取自身初始化上下文".into());
    }
    Ok(store.read_init_payload(&label))
}

#[tauri::command]
pub fn ack_detached_window_init(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
    handoff_id: Option<String>,
) -> Result<(), String> {
    let label = view.label().to_owned();
    if !is_detached_window_label(&label) {
        return Err("仅允许独立窗口确认自身初始化完成".into());
    }
    if let Some((source_label, hid)) = store.ack_init(&label, handoff_id.as_deref()) {
        emit_to_workbench_webview(
            view.app_handle(),
            &source_label,
            DETACHED_HANDOFF_ACKED_EVENT,
            DetachedHandoffAckPayload {
                handoff_id: hid,
                label,
            },
        );
    }
    Ok(())
}

#[tauri::command]
pub fn list_detached_windows(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
) -> Result<Vec<DetachedWindowSummary>, String> {
    check_workbench_caller(&view)?;
    let app = view.app_handle();
    Ok(store.summaries(|label| is_workbench_window_alive(app, label)))
}

#[tauri::command]
pub fn focus_detached_window(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
    label: String,
) -> Result<bool, String> {
    check_workbench_caller(&view)?;
    if label != "main" && !is_detached_window_label(&label) {
        return Err("目标窗口标识无效".into());
    }
    let app = view.app_handle();
    let focused = focus_window_by_label(app, &label);
    if !focused && label != "main" {
        let windows = store.summaries(|l| is_workbench_window_alive(app, l));
        emit_to_workbench_webviews(app, DETACHED_WINDOWS_CHANGED_EVENT, &windows);
    }
    Ok(focused)
}

#[tauri::command]
pub fn update_detached_window_meta(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
    title: Option<String>,
    tab_id: Option<String>,
    tab: Option<serde_json::Value>,
) -> Result<(), String> {
    let label = view.label().to_owned();
    if !is_detached_window_label(&label) {
        return Err("仅允许独立窗口更新自身元数据".into());
    }
    let app = view.app_handle();
    if let Some((win_title, windows)) = store.update_meta(&label, title, tab_id, tab)? {
        if let Some(window) = app.get_window(&label) {
            let _ = window.set_title(&win_title);
        }
        emit_to_workbench_webviews(app, DETACHED_WINDOWS_CHANGED_EVENT, &windows);
    }
    Ok(())
}

#[tauri::command]
pub fn rebind_detached_workspace(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
    payload: DetachedWorkspaceReboundPayload,
) -> Result<(), String> {
    check_workbench_caller(&view)?;
    let app = view.app_handle();
    let (affected, windows) =
        store.rebind_workspace(&payload, |l| is_workbench_window_alive(app, l))?;
    if !affected.is_empty() {
        for target_label in affected {
            emit_to_workbench_webview(
                app,
                &target_label,
                DETACHED_WORKSPACE_REBOUND_EVENT,
                &payload,
            );
        }
        emit_to_workbench_webviews(app, DETACHED_WINDOWS_CHANGED_EVENT, &windows);
    }
    Ok(())
}

#[tauri::command]
pub fn update_detached_workspace_context(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
    payload: DetachedWorkspaceContextPayload,
) -> Result<(), String> {
    check_workbench_caller(&view)?;
    let app = view.app_handle();
    let (affected, windows) =
        store.update_workspace_context(&payload, |l| is_workbench_window_alive(app, l))?;
    if !affected.is_empty() {
        for target_label in affected {
            emit_to_workbench_webview(
                app,
                &target_label,
                DETACHED_WORKSPACE_CONTEXT_UPDATED_EVENT,
                &payload,
            );
        }
        emit_to_workbench_webviews(app, DETACHED_WINDOWS_CHANGED_EVENT, &windows);
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DockBackRequest {
    #[serde(rename_all = "camelCase")]
    Task {
        host_id: String,
        project_id: String,
        session_id: String,
        #[serde(default)]
        draft: Option<serde_json::Value>,
        #[serde(default)]
        side_drafts: Option<serde_json::Value>,
        #[serde(default)]
        pending_send: Option<serde_json::Value>,
        #[serde(default)]
        side_admissions: Option<serde_json::Value>,
    },
    #[serde(rename_all = "camelCase")]
    Tab {
        workspace_id: String,
        host_id: String,
        #[serde(default)]
        project_id: Option<String>,
        #[serde(default)]
        session_id: Option<String>,
        tab: serde_json::Value,
        #[serde(default)]
        side_draft: Option<serde_json::Value>,
        #[serde(default)]
        side_admission: Option<serde_json::Value>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockEventEnvelope {
    pub dock_id: String,
    pub request: DockBackRequest,
}

#[tauri::command]
pub async fn dock_detached_window(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
    request: DockBackRequest,
) -> Result<(), String> {
    let label = view.label().to_owned();
    if !is_detached_window_label(&label) {
        return Err("仅允许独立窗口执行归位操作".into());
    }
    let app = view.app_handle().clone();
    match &request {
        DockBackRequest::Task {
            host_id,
            project_id,
            session_id,
            draft,
            side_drafts,
            pending_send,
            side_admissions,
        } => {
            check_bounded_id(host_id, "主机 ID")?;
            if project_id.len() > 256 {
                return Err("项目 ID 无效".into());
            }
            check_bounded_id(session_id, "会话 ID")?;
            check_json_size(draft, MAX_DRAFT_JSON_BYTES, "草稿内容")?;
            check_json_size(side_drafts, MAX_DRAFT_JSON_BYTES, "任务分支草稿")?;
            check_json_size(pending_send, MAX_DRAFT_JSON_BYTES, "待确认发送状态")?;
            check_json_size(side_admissions, MAX_DRAFT_JSON_BYTES, "任务分支待确认状态")?;
        }
        DockBackRequest::Tab {
            workspace_id,
            host_id,
            project_id,
            tab,
            side_draft,
            side_admission,
            ..
        } => {
            check_bounded_id(workspace_id, "工作区 ID")?;
            check_bounded_id(host_id, "主机 ID")?;
            if let Some(pid) = project_id
                && pid.len() > 256
            {
                return Err("项目 ID 无效".into());
            }
            check_json_size(side_draft, MAX_DRAFT_JSON_BYTES, "任务分支草稿")?;
            check_json_size(
                side_admission,
                MAX_DRAFT_JSON_BYTES,
                "任务分支待确认发送状态",
            )?;
            let len = serde_json::to_vec(tab).map_err(|e| e.to_string())?.len();
            if len > MAX_TAB_JSON_BYTES {
                return Err("标签内容超出限制".into());
            }
        }
    }

    let (target_label, event_name) = match &request {
        DockBackRequest::Task { .. } => ("main".to_owned(), DOCK_TASK_EVENT),
        DockBackRequest::Tab {
            host_id,
            session_id,
            ..
        } => {
            let target = session_id
                .as_deref()
                .filter(|s| !s.is_empty())
                .and_then(|sid| {
                    store.find_task_window(host_id, sid, |l| is_workbench_window_alive(&app, l))
                })
                .unwrap_or_else(|| "main".to_owned());
            (target, DOCK_TAB_EVENT)
        }
    };

    if !is_workbench_window_alive(&app, &target_label) {
        return Err("目标主窗口当前不可用，请稍后重试".into());
    }

    let (dock_id, rx) = store.register_pending_dock()?;
    let envelope = DockEventEnvelope {
        dock_id: dock_id.clone(),
        request,
    };
    emit_to_workbench_webview(&app, &target_label, event_name, &envelope);

    match tokio::time::timeout(Duration::from_secs(3), rx).await {
        Ok(Ok(Ok(()))) => {
            let windows = store
                .approve_and_remove(&label)
                .unwrap_or_else(|| store.summaries(|l| is_workbench_window_alive(&app, l)));
            focus_window_by_label(&app, &target_label);
            crate::browser::close_for_owner(&app, &label);
            emit_to_workbench_webviews(&app, DETACHED_WINDOWS_CHANGED_EVENT, &windows);
            if let Some(window) = app.get_window(&label) {
                let _ = window.destroy();
            }
            Ok(())
        }
        Ok(Ok(Err(error))) => Err(error),
        Ok(Err(_)) | Err(_) => {
            store.cancel_pending_dock(&dock_id);
            Err("主窗口尚未就绪，未能确认接收草稿与状态，请稍后重试".into())
        }
    }
}

#[tauri::command]
pub fn ack_dock_detached_window(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
    dock_id: String,
    error: Option<String>,
) -> Result<(), String> {
    check_workbench_caller(&view)?;
    check_bounded_id(&dock_id, "归位确认 ID")?;
    store.complete_pending_dock(&dock_id, error);
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachedParentAction {
    pub workspace_id: String,
    pub host_id: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub tab_host_id: Option<String>,
    #[serde(default)]
    pub tab_project_id: Option<String>,
    pub action: serde_json::Value,
    #[serde(default)]
    pub focus_parent: bool,
    #[serde(default)]
    pub await_ack: bool,
    #[serde(default)]
    pub ack_id: Option<String>,
}

#[tauri::command]
pub async fn dispatch_detached_parent_action(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
    mut payload: DetachedParentAction,
) -> Result<(), String> {
    check_workbench_caller(&view)?;
    check_bounded_id(&payload.workspace_id, "工作区 ID")?;
    check_bounded_id(&payload.host_id, "主机 ID")?;
    let action_len = serde_json::to_vec(&payload.action)
        .map_err(|e| e.to_string())?
        .len();
    if action_len > MAX_DRAFT_JSON_BYTES {
        return Err("跨窗口操作负载过大".into());
    }
    let app = view.app_handle().clone();
    let action_type = payload
        .action
        .get("type")
        .and_then(serde_json::Value::as_str);

    if action_type == Some("openSession") {
        let target_host = payload
            .action
            .get("hostId")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(&payload.host_id);
        let target_sid = payload
            .action
            .get("sessionId")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .or(payload.session_id.as_deref().filter(|s| !s.is_empty()));
        if let Some(sid) = target_sid
            && let Some(existing_task_win) =
                store.find_task_window(target_host, sid, |l| is_workbench_window_alive(&app, l))
        {
            focus_window_by_label(&app, &existing_task_win);
            return Ok(());
        }
        emit_to_workbench_webview(&app, "main", PARENT_ACTION_EVENT, &payload);
        focus_window_by_label(&app, "main");
        return Ok(());
    }

    if action_type == Some("openScheduleDetail") {
        emit_to_workbench_webview(&app, "main", PARENT_ACTION_EVENT, &payload);
        focus_window_by_label(&app, "main");
        return Ok(());
    }

    if action_type == Some("openSideChat")
        && let Some(side_id) = payload
            .action
            .get("sideId")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
    {
        let side_tab_id = format!("sideChat:{side_id}");
        if let Some(existing_tab_win) =
            store.find_tab_window(&payload.workspace_id, &side_tab_id, |l| {
                is_workbench_window_alive(&app, l)
            })
        {
            focus_window_by_label(&app, &existing_tab_win);
            return Ok(());
        }
    }

    let target_label = payload
        .session_id
        .as_deref()
        .filter(|s| !s.is_empty())
        .and_then(|sid| {
            store.find_task_window(&payload.host_id, sid, |l| {
                is_workbench_window_alive(&app, l)
            })
        })
        .unwrap_or_else(|| "main".to_owned());

    if payload.await_ack {
        if !is_workbench_window_alive(&app, &target_label) {
            return Err("目标主窗口当前不可用，请稍后重试".into());
        }
        let (ack_id, rx) = store.register_pending_parent_action()?;
        payload.ack_id = Some(ack_id.clone());
        emit_to_workbench_webview(&app, &target_label, PARENT_ACTION_EVENT, &payload);
        return match tokio::time::timeout(Duration::from_secs(3), rx).await {
            Ok(Ok(Ok(()))) => {
                if payload.focus_parent {
                    focus_window_by_label(&app, &target_label);
                }
                Ok(())
            }
            Ok(Ok(Err(error))) => Err(error),
            Ok(Err(_)) | Err(_) => {
                store.cancel_pending_parent_action(&ack_id);
                Err("主窗口尚未就绪，未能确认接收画布标注，请稍后重试".into())
            }
        };
    }

    payload.ack_id = None;
    emit_to_workbench_webview(&app, &target_label, PARENT_ACTION_EVENT, &payload);
    if payload.focus_parent {
        focus_window_by_label(&app, &target_label);
    }
    Ok(())
}

#[tauri::command]
pub fn ack_detached_parent_action(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
    ack_id: String,
    error: Option<String>,
) -> Result<(), String> {
    check_workbench_caller(&view)?;
    check_bounded_id(&ack_id, "跨窗口操作确认 ID")?;
    store.complete_pending_parent_action(&ack_id, error);
    Ok(())
}

#[tauri::command]
pub fn ack_detached_close_handling(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
    seq: u64,
) -> Result<(), String> {
    let label = view.label().to_owned();
    if !is_detached_window_label(&label) {
        return Err("仅允许独立窗口确认正在处理关闭请求".into());
    }
    store.note_close_js_handling(&label, seq);
    Ok(())
}

#[tauri::command]
pub fn cancel_detached_window_close(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
) -> Result<(), String> {
    let label = view.label().to_owned();
    if !is_detached_window_label(&label) {
        return Err("仅允许独立窗口取消自身关闭流程".into());
    }
    store.cancel_close_request(&label);
    Ok(())
}

#[tauri::command]
pub fn confirm_detached_window_close(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
) -> Result<(), String> {
    let label = view.label().to_owned();
    if !is_detached_window_label(&label) {
        return Err("仅允许独立窗口确认自身关闭".into());
    }
    let app = view.app_handle();
    finalize_detached_window_close(app, &store, &label);
    Ok(())
}

pub fn finalize_detached_window_close(app: &AppHandle, store: &DetachedWindowStore, label: &str) {
    crate::browser::close_for_owner(app, label);
    let windows = store
        .approve_and_remove(label)
        .unwrap_or_else(|| store.summaries(|l| is_workbench_window_alive(app, l)));
    emit_to_workbench_webviews(app, DETACHED_WINDOWS_CHANGED_EVENT, &windows);
    if let Some(window) = app.get_window(label) {
        let _ = window.destroy();
    }
}

pub fn handle_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    let label = window.label().to_owned();
    if label == "main" {
        #[cfg(target_os = "macos")]
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            // Closing the main window preserves its WebView and in-memory drafts.
            if window.hide().is_ok() {
                api.prevent_close();
            }
        }
        return;
    }
    if !is_detached_window_label(&label) {
        return;
    }
    let app = window.app_handle();
    if app.state::<Connections>().quitting.load(Ordering::SeqCst) {
        return;
    }
    let store = app.state::<DetachedWindowStore>();
    match event {
        tauri::WindowEvent::CloseRequested { api, .. } => match store.on_close_requested(&label) {
            CloseGate::AllowImmediate { broadcast } => {
                crate::browser::close_for_owner(app, &label);
                if let Some(windows) = broadcast {
                    emit_to_workbench_webviews(app, DETACHED_WINDOWS_CHANGED_EVENT, &windows);
                }
            }
            CloseGate::AwaitTabCleanup {
                already_requested,
                seq,
                terminal_fallback,
            } => {
                api.prevent_close();
                if already_requested {
                    return;
                }
                emit_to_workbench_webview(
                    app,
                    &label,
                    DETACHED_TAB_CLOSE_REQUESTED_EVENT,
                    DetachedCloseRequestPayload { seq },
                );
                let app_clone = app.clone();
                let label_clone = label.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(3)).await;
                    if app_clone
                        .state::<Connections>()
                        .quitting
                        .load(Ordering::SeqCst)
                    {
                        return;
                    }
                    if app_clone.get_window(&label_clone).is_none() {
                        return;
                    }
                    let store = app_clone.state::<DetachedWindowStore>();
                    // Only run the Rust fallback if the WebView never acknowledged the close
                    // event (hung/crashed WebView). Live JS close handling manages its own
                    // retries and never force-closes on failed cleanup.
                    if !store.should_run_crashed_close_fallback(&label_clone, seq) {
                        return;
                    }
                    if let Some((host_id, terminal_id)) = terminal_fallback {
                        let state = app_clone.state::<Connections>();
                        let closed =
                            tokio::time::timeout(
                                Duration::from_secs(2),
                                crate::lifecycle::close_resource(
                                    &state,
                                    &host_id,
                                    Request::CloseTerminal {
                                        terminal_id: terminal_id.clone(),
                                    },
                                    &|host| {
                                        let app = app_clone.clone();
                                        let state = &*state;
                                        async move {
                                            crate::reconnect_for_cleanup(&app, state, &host).await
                                        }
                                    },
                                ),
                            )
                            .await;
                        match closed {
                            Ok(Ok(())) => {
                                state
                                    .terminals
                                    .lock()
                                    .await
                                    .remove(&(host_id.clone(), terminal_id.clone()));
                                state.owned_instances.lock().await.remove(&(
                                    host_id,
                                    continue_protocol::lifecycle::Resource::Terminal(terminal_id),
                                ));
                            }
                            Ok(Err(error)) => {
                                tracing::warn!(
                                    target: "continue_desktop::windows",
                                    label = %label_clone,
                                    host_id = %host_id,
                                    terminal_id = %terminal_id,
                                    "preserving terminal ownership after unconfirmed close fallback: {error}"
                                );
                                store.cancel_close_request(&label_clone);
                                return;
                            }
                            Err(_) => {
                                tracing::warn!(
                                    target: "continue_desktop::windows",
                                    label = %label_clone,
                                    host_id = %host_id,
                                    terminal_id = %terminal_id,
                                    "preserving terminal ownership after timed-out close fallback"
                                );
                                store.cancel_close_request(&label_clone);
                                return;
                            }
                        }
                    }
                    finalize_detached_window_close(&app_clone, &store, &label_clone);
                });
            }
        },
        tauri::WindowEvent::Destroyed => {
            crate::browser::close_for_owner(app, &label);
            if let Some(windows) = store.approve_and_remove(&label) {
                emit_to_workbench_webviews(app, DETACHED_WINDOWS_CHANGED_EVENT, &windows);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_task(host_id: &str, session_id: &str, title: &str) -> DetachedWindowPayload {
        DetachedWindowPayload::Task {
            handoff_id: None,
            host_id: host_id.into(),
            host_name: "本机".into(),
            host: None,
            project_id: "proj-1".into(),
            project: Some(serde_json::json!({"id": "proj-1", "name": "Demo", "path": "/tmp/demo"})),
            session_id: session_id.into(),
            session: None,
            title: title.into(),
            initial_draft: Some(serde_json::json!({"text": "unsent draft"})),
            side_drafts: None,
            pending_send: Some(serde_json::json!({"id": "req-1", "text": "unsent draft"})),
            side_admissions: None,
        }
    }

    fn sample_tab(workspace_id: &str, tab_id: &str, tab_kind: &str) -> DetachedWindowPayload {
        DetachedWindowPayload::Tab {
            handoff_id: None,
            workspace_id: workspace_id.into(),
            host_id: "local".into(),
            host_name: "本机".into(),
            host: None,
            tab_host: None,
            parent_project_id: Some("proj-1".into()),
            project: Some(serde_json::json!({"id": "proj-1", "name": "Demo", "path": "/tmp/demo"})),
            session_id: None,
            session: None,
            tab_id: tab_id.into(),
            tab_kind: tab_kind.into(),
            tab_title: "终端 · 本机".into(),
            tab: serde_json::json!({"id": tab_id, "kind": tab_kind}),
            initial_side_draft: None,
            initial_side_admission: None,
        }
    }

    #[test]
    fn workbench_label_allowlist_excludes_browser_child_webviews() {
        let valid = format!("detached-{}", uuid::Uuid::new_v4());
        assert!(is_workbench_webview_label("main"));
        assert!(is_workbench_webview_label(&valid));
        assert!(!is_workbench_webview_label(
            "browser-550e8400-e29b-41d4-a716-446655440000"
        ));
        assert!(!is_workbench_webview_label("detached-not-a-uuid"));
        assert!(!is_workbench_webview_label(""));
    }

    #[test]
    fn two_phase_handoff_preserves_drafts_until_explicit_init_ack() {
        let store = DetachedWindowStore::default();
        let (task_label, handoff_id) = match store
            .reserve(sample_task("local", "sess-1", "Task 1"), "main", |_| true)
            .unwrap()
        {
            ReserveOutcome::Reserved { label, handoff_id } => (label, handoff_id),
            ReserveOutcome::Existing { .. } => panic!("expected fresh reservation"),
        };
        let summaries = store.finish_build(&task_label, true);
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].kind, DetachedKind::Task);
        assert_eq!(summaries[0].session_id.as_deref(), Some("sess-1"));

        // Duplicate task reservation reuses the existing window label without issuing a new handoff.
        match store
            .reserve(sample_task("local", "sess-1", "Task 1"), "main", |_| true)
            .unwrap()
        {
            ReserveOutcome::Existing { label, .. } => assert_eq!(label, task_label),
            ReserveOutcome::Reserved { .. } => panic!("expected deduplicated reuse"),
        }

        // Multiple reads prior to explicit `ack_init` keep transient drafts & pending_send intact.
        for _ in 0..2 {
            let init = store.read_init_payload(&task_label).unwrap();
            match init {
                DetachedWindowPayload::Task {
                    initial_draft,
                    pending_send,
                    handoff_id: hid,
                    ..
                } => {
                    assert!(initial_draft.is_some());
                    assert!(pending_send.is_some());
                    assert_eq!(hid.as_deref(), Some(handoff_id.as_str()));
                }
                DetachedWindowPayload::Tab { .. } => panic!("expected task payload"),
            }
        }

        // Explicit ack strips transient drafts once and returns `(source_label, handoff_id)`.
        assert_eq!(
            store.ack_init(&task_label, Some(&handoff_id)),
            Some(("main".to_owned(), handoff_id.clone()))
        );
        assert_eq!(store.ack_init(&task_label, Some(&handoff_id)), None);

        let after_ack = store.read_init_payload(&task_label).unwrap();
        match after_ack {
            DetachedWindowPayload::Task {
                initial_draft,
                pending_send,
                handoff_id: hid,
                ..
            } => {
                assert!(initial_draft.is_none());
                assert!(pending_send.is_none());
                assert!(hid.is_none());
            }
            DetachedWindowPayload::Tab { .. } => panic!("expected task payload"),
        }
    }

    #[tokio::test]
    async fn pending_dock_requires_receiver_ack_and_rebinds_draft_workspaces() {
        let store = DetachedWindowStore::default();
        let tab_label = match store
            .reserve(
                sample_tab("draft:abc", "term-1", "terminal"),
                "main",
                |_| true,
            )
            .unwrap()
        {
            ReserveOutcome::Reserved { label, .. } => label,
            ReserveOutcome::Existing { .. } => panic!("expected fresh tab reservation"),
        };
        store.finish_build(&tab_label, true);

        // Update draft workspace context when user switches project in New Task.
        let (ctx_affected, ctx_summaries) = store
            .update_workspace_context(
                &DetachedWorkspaceContextPayload {
                    workspace_id: "draft:abc".into(),
                    host_id: "local".into(),
                    host_name: "本机".into(),
                    host: None,
                    parent_project_id: Some("proj-2".into()),
                    project: Some(
                        serde_json::json!({"id": "proj-2", "name": "Other", "path": "/tmp/other"}),
                    ),
                },
                |_| true,
            )
            .unwrap();
        assert_eq!(ctx_affected, vec![tab_label.clone()]);
        assert_eq!(ctx_summaries[0].project_id.as_deref(), Some("proj-2"));

        // Persist first message: rebind `draft:abc` -> `sess-persisted`.
        let (rebound_affected, rebound_summaries) = store
            .rebind_workspace(
                &DetachedWorkspaceReboundPayload {
                    old_workspace_id: "draft:abc".into(),
                    workspace_id: "sess-persisted".into(),
                    host_id: "local".into(),
                    parent_project_id: Some("proj-2".into()),
                    project: None,
                    session_id: "sess-persisted".into(),
                    session: serde_json::json!({"id": "sess-persisted", "project_id": "proj-2"}),
                },
                |_| true,
            )
            .unwrap();
        assert_eq!(rebound_affected, vec![tab_label.clone()]);
        assert_eq!(
            rebound_summaries[0].workspace_id.as_deref(),
            Some("sess-persisted")
        );
        assert_eq!(
            rebound_summaries[0].session_id.as_deref(),
            Some("sess-persisted")
        );

        // Tab identity cannot be switched to a different tab ID via `update_meta`.
        assert!(
            store
                .update_meta(&tab_label, None, Some("term-other".into()), None)
                .is_err()
        );

        // Two-phase dock handshake succeeds only when receiver acknowledges `dock_id`.
        let (dock_id, rx) = store.register_pending_dock().unwrap();
        assert!(store.complete_pending_dock(&dock_id, None));
        assert_eq!(rx.await.unwrap(), Ok(()));

        // Parent-action ack handshake propagates both success and rejection errors.
        let (ack_ok, rx_ok) = store.register_pending_parent_action().unwrap();
        assert!(store.complete_pending_parent_action(&ack_ok, None));
        assert_eq!(rx_ok.await.unwrap(), Ok(()));

        let (ack_err, rx_err) = store.register_pending_parent_action().unwrap();
        assert!(store.complete_pending_parent_action(
            &ack_err,
            Some("输入框中已有其他画布的待发送标注任务".into()),
        ));
        assert_eq!(
            rx_err.await.unwrap(),
            Err("输入框中已有其他画布的待发送标注任务".into()),
        );
    }

    #[test]
    fn close_gate_tracks_js_ack_cancellation_and_crashed_fallback() {
        let store = DetachedWindowStore::default();
        let tab_label = match store
            .reserve(sample_tab("sess-1", "term-1", "terminal"), "main", |_| true)
            .unwrap()
        {
            ReserveOutcome::Reserved { label, .. } => label,
            ReserveOutcome::Existing { .. } => panic!("expected fresh tab reservation"),
        };
        store.finish_build(&tab_label, true);

        let seq1 = match store.on_close_requested(&tab_label) {
            CloseGate::AwaitTabCleanup {
                already_requested,
                seq,
                terminal_fallback,
            } => {
                assert!(!already_requested);
                assert_eq!(seq, 1);
                assert_eq!(
                    terminal_fallback,
                    Some(("local".to_owned(), "term-1".to_owned()))
                );
                seq
            }
            CloseGate::AllowImmediate { .. } => panic!("expected tab cleanup gate"),
        };

        // Without JS ack, crashed fallback is eligible.
        assert!(store.should_run_crashed_close_fallback(&tab_label, seq1));

        // Once JS acknowledges handling, crashed fallback does not interfere.
        store.note_close_js_handling(&tab_label, seq1);
        assert!(!store.should_run_crashed_close_fallback(&tab_label, seq1));

        // If `close_terminal` fails, JS cancels the close request so a retry increments `seq`.
        store.cancel_close_request(&tab_label);
        match store.on_close_requested(&tab_label) {
            CloseGate::AwaitTabCleanup {
                already_requested,
                seq,
                ..
            } => {
                assert!(!already_requested);
                assert_eq!(seq, 2);
                assert!(store.should_run_crashed_close_fallback(&tab_label, seq));
            }
            CloseGate::AllowImmediate { .. } => panic!("expected retry cleanup gate"),
        }
        assert!(store.approve_and_remove(&tab_label).is_some());
    }
}
