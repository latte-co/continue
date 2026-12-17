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
use tauri::{AppHandle, Emitter, Manager, State, Webview, WebviewUrl, WebviewWindowBuilder};

pub const DETACHED_PREFIX: &str = "detached-";
pub const MAX_DETACHED_WINDOWS: usize = 32;
const MAX_JSON_META_BYTES: usize = 64 * 1024;
const MAX_DRAFT_JSON_BYTES: usize = 512 * 1024;
const MAX_TAB_JSON_BYTES: usize = 1024 * 1024;

pub const DETACHED_WINDOWS_CHANGED_EVENT: &str = "continue:detached-windows-changed";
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

pub fn emit_to_workbench_webviews<S: Serialize + Clone>(app: &AppHandle, event: &str, payload: S) {
    let labels: Vec<String> = app
        .webviews()
        .keys()
        .filter(|label| is_workbench_webview_label(label))
        .cloned()
        .collect();
    for label in labels {
        let _ = app.emit_to(label.as_str(), event, payload.clone());
    }
}

pub fn focused_workbench_webview_label(app: &AppHandle) -> String {
    for (label, window) in app.webview_windows() {
        if is_workbench_webview_label(&label) && window.is_focused().unwrap_or(false) {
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
        host_id: String,
        host_name: String,
        project_id: String,
        #[serde(default)]
        project: Option<serde_json::Value>,
        session_id: String,
        title: String,
        #[serde(default)]
        initial_draft: Option<serde_json::Value>,
        #[serde(default)]
        side_drafts: Option<serde_json::Value>,
    },
    #[serde(rename_all = "camelCase")]
    Tab {
        workspace_id: String,
        host_id: String,
        host_name: String,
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
                host_id,
                host_name,
                project_id,
                project,
                session_id,
                title,
                initial_draft,
                side_drafts,
            } => {
                check_bounded_id(host_id, "主机 ID")?;
                if host_name.len() > 256 || title.len() > 512 {
                    return Err("窗口标题过长".into());
                }
                if project_id.len() > 256 {
                    return Err("项目 ID 无效".into());
                }
                check_bounded_id(session_id, "会话 ID")?;
                check_json_size(project, MAX_JSON_META_BYTES, "项目信息")?;
                check_json_size(initial_draft, MAX_DRAFT_JSON_BYTES, "草稿内容")?;
                check_json_size(side_drafts, MAX_DRAFT_JSON_BYTES, "任务分支草稿")?;
            }
            Self::Tab {
                workspace_id,
                host_id,
                host_name,
                project,
                session_id,
                session,
                tab_id,
                tab_kind,
                tab_title,
                tab,
                initial_side_draft,
            } => {
                check_bounded_id(workspace_id, "工作区 ID")?;
                check_bounded_id(host_id, "主机 ID")?;
                check_bounded_id(tab_id, "标签 ID")?;
                check_bounded_id(tab_kind, "标签类型")?;
                if host_name.len() > 256 || tab_title.len() > 512 {
                    return Err("标签标题过长".into());
                }
                if let Some(sid) = session_id
                    && !sid.is_empty()
                {
                    check_bounded_id(sid, "会话 ID")?;
                }
                check_json_size(project, MAX_JSON_META_BYTES, "项目信息")?;
                check_json_size(session, MAX_JSON_META_BYTES, "会话信息")?;
                check_json_size(initial_side_draft, MAX_DRAFT_JSON_BYTES, "任务分支草稿")?;
                let tab_bytes = serde_json::to_vec(tab).map_err(|e| e.to_string())?.len();
                if tab_bytes > MAX_TAB_JSON_BYTES {
                    return Err("标签内容超出独立窗口承载限制".into());
                }
            }
        }
        Ok(())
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
                project,
                session_id,
                tab_id,
                tab_kind,
                tab_title,
                ..
            } => {
                let project_id = project
                    .as_ref()
                    .and_then(|value| value.get("id"))
                    .and_then(serde_json::Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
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
                initial_draft,
                side_drafts,
                ..
            } => {
                *initial_draft = None;
                *side_drafts = None;
            }
            Self::Tab {
                initial_side_draft, ..
            } => {
                *initial_side_draft = None;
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
    pub windows: Vec<DetachedWindowSummary>,
}

struct DetachedRecord {
    payload: DetachedWindowPayload,
    building: bool,
    closing_requested: bool,
    close_approved: bool,
}

#[derive(Default)]
pub struct DetachedWindowStore {
    records: Mutex<BTreeMap<String, DetachedRecord>>,
}

pub enum ReserveOutcome {
    Existing {
        label: String,
        updated_tab: Option<serde_json::Value>,
    },
    Reserved {
        label: String,
    },
}

#[derive(Clone, Debug)]
pub enum CloseGate {
    AllowImmediate {
        broadcast: Option<Vec<DetachedWindowSummary>>,
    },
    AwaitTabCleanup {
        already_requested: bool,
        terminal_fallback: Option<(String, String)>,
    },
}

impl DetachedWindowStore {
    pub fn reserve(
        &self,
        payload: DetachedWindowPayload,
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
        records.insert(
            label.clone(),
            DetachedRecord {
                payload,
                building: true,
                closing_requested: false,
                close_approved: false,
            },
        );
        Ok(ReserveOutcome::Reserved { label })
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

    pub fn take_init_payload(&self, label: &str) -> Option<DetachedWindowPayload> {
        let mut records = self.records.lock().ok()?;
        let rec = records.get_mut(label)?;
        let snapshot = rec.payload.clone();
        rec.payload.strip_transient_drafts();
        Some(snapshot)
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
                if let Some(t) = next_title
                    && !t.trim().is_empty()
                {
                    *tab_title = t;
                }
                if let Some(tid) = next_tab_id {
                    *tab_id = tid;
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

    pub fn approve_and_remove(&self, label: &str) -> Option<Vec<DetachedWindowSummary>> {
        let mut records = self.records.lock().ok()?;
        records
            .remove(label)
            .map(|_| Self::collect_summaries(&records))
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
                ..
            } => {
                let already_requested = rec.closing_requested;
                rec.closing_requested = true;
                let terminal_fallback =
                    (tab_kind == "terminal").then(|| (host_id.clone(), tab_id.clone()));
                CloseGate::AwaitTabCleanup {
                    already_requested,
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
    if let Some(window) = app.get_webview_window(label) {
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
    let is_task = matches!(payload, DetachedWindowPayload::Task { .. });
    let window_title = payload.window_title();

    match store.reserve(payload, |label| app.get_webview_window(label).is_some())? {
        ReserveOutcome::Existing { label, updated_tab } => {
            if let Some(tab) = updated_tab {
                let _ = app.emit_to(label.as_str(), DETACHED_TAB_UPDATED_EVENT, tab);
            }
            focus_window_by_label(app, &label);
            let windows = store.summaries(|l| app.get_webview_window(l).is_some());
            emit_to_workbench_webviews(app, DETACHED_WINDOWS_CHANGED_EVENT, &windows);
            Ok(OpenDetachedWindowResult {
                label,
                reused: true,
                windows,
            })
        }
        ReserveOutcome::Reserved { label } => {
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
    Ok(store.take_init_payload(&label))
}

#[tauri::command]
pub fn list_detached_windows(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
) -> Result<Vec<DetachedWindowSummary>, String> {
    check_workbench_caller(&view)?;
    let app = view.app_handle();
    Ok(store.summaries(|label| app.get_webview_window(label).is_some()))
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
        let windows = store.summaries(|l| app.get_webview_window(l).is_some());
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
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.set_title(&win_title);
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
    },
}

#[tauri::command]
pub fn dock_detached_window(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
    request: DockBackRequest,
) -> Result<(), String> {
    let label = view.label().to_owned();
    if !is_detached_window_label(&label) {
        return Err("仅允许独立窗口执行归位操作".into());
    }
    let app = view.app_handle();
    match &request {
        DockBackRequest::Task {
            host_id,
            session_id,
            draft,
            side_drafts,
            ..
        } => {
            check_bounded_id(host_id, "主机 ID")?;
            check_bounded_id(session_id, "会话 ID")?;
            check_json_size(draft, MAX_DRAFT_JSON_BYTES, "草稿内容")?;
            check_json_size(side_drafts, MAX_DRAFT_JSON_BYTES, "任务分支草稿")?;
        }
        DockBackRequest::Tab {
            workspace_id,
            host_id,
            tab,
            side_draft,
            ..
        } => {
            check_bounded_id(workspace_id, "工作区 ID")?;
            check_bounded_id(host_id, "主机 ID")?;
            check_json_size(side_draft, MAX_DRAFT_JSON_BYTES, "任务分支草稿")?;
            let len = serde_json::to_vec(tab).map_err(|e| e.to_string())?.len();
            if len > MAX_TAB_JSON_BYTES {
                return Err("标签内容超出限制".into());
            }
        }
    }

    let windows = store
        .approve_and_remove(&label)
        .unwrap_or_else(|| store.summaries(|l| app.get_webview_window(l).is_some()));

    match request {
        DockBackRequest::Task { .. } => {
            let _ = app.emit_to("main", DOCK_TASK_EVENT, &request);
            focus_window_by_label(app, "main");
        }
        DockBackRequest::Tab {
            ref host_id,
            ref session_id,
            ..
        } => {
            let target_label = session_id
                .as_deref()
                .filter(|s| !s.is_empty())
                .and_then(|sid| {
                    store.find_task_window(host_id, sid, |l| app.get_webview_window(l).is_some())
                })
                .unwrap_or_else(|| "main".to_owned());
            let _ = app.emit_to(target_label.as_str(), DOCK_TAB_EVENT, &request);
            focus_window_by_label(app, &target_label);
        }
    }

    crate::browser::close_for_owner(app, &label);
    emit_to_workbench_webviews(app, DETACHED_WINDOWS_CHANGED_EVENT, &windows);
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.destroy();
    }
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
    pub action: serde_json::Value,
    #[serde(default)]
    pub focus_parent: bool,
}

#[tauri::command]
pub fn dispatch_detached_parent_action(
    view: Webview,
    store: State<'_, DetachedWindowStore>,
    payload: DetachedParentAction,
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
    let app = view.app_handle();
    let target_label = payload
        .session_id
        .as_deref()
        .filter(|s| !s.is_empty())
        .and_then(|sid| {
            store.find_task_window(&payload.host_id, sid, |l| {
                app.get_webview_window(l).is_some()
            })
        })
        .unwrap_or_else(|| "main".to_owned());
    let _ = app.emit_to(target_label.as_str(), PARENT_ACTION_EVENT, &payload);
    if payload.focus_parent {
        focus_window_by_label(app, &target_label);
    }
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
        .unwrap_or_else(|| store.summaries(|l| app.get_webview_window(l).is_some()));
    emit_to_workbench_webviews(app, DETACHED_WINDOWS_CHANGED_EVENT, &windows);
    if let Some(window) = app.get_webview_window(label) {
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
                terminal_fallback,
            } => {
                api.prevent_close();
                if already_requested {
                    return;
                }
                let _ = app.emit_to(label.as_str(), DETACHED_TAB_CLOSE_REQUESTED_EVENT, ());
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
                    if app_clone.get_webview_window(&label_clone).is_none() {
                        return;
                    }
                    if let Some((host_id, terminal_id)) = terminal_fallback {
                        let state = app_clone.state::<Connections>();
                        let _ =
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
                    let store = app_clone.state::<DetachedWindowStore>();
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
            host_id: host_id.into(),
            host_name: "本机".into(),
            project_id: "proj-1".into(),
            project: Some(serde_json::json!({"id": "proj-1", "name": "Demo", "path": "/tmp/demo"})),
            session_id: session_id.into(),
            title: title.into(),
            initial_draft: Some(serde_json::json!({"text": "unsent draft"})),
            side_drafts: None,
        }
    }

    fn sample_tab(workspace_id: &str, tab_id: &str, tab_kind: &str) -> DetachedWindowPayload {
        DetachedWindowPayload::Tab {
            workspace_id: workspace_id.into(),
            host_id: "local".into(),
            host_name: "本机".into(),
            project: Some(serde_json::json!({"id": "proj-1", "name": "Demo", "path": "/tmp/demo"})),
            session_id: Some("sess-1".into()),
            session: None,
            tab_id: tab_id.into(),
            tab_kind: tab_kind.into(),
            tab_title: "终端 · 本机".into(),
            tab: serde_json::json!({"id": tab_id, "kind": tab_kind}),
            initial_side_draft: None,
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
    fn deduplicates_tasks_and_tabs_strips_transient_drafts_and_tracks_close_gates() {
        let store = DetachedWindowStore::default();
        let task_label = match store
            .reserve(sample_task("local", "sess-1", "Task 1"), |_| true)
            .unwrap()
        {
            ReserveOutcome::Reserved { label } => label,
            ReserveOutcome::Existing { .. } => panic!("expected fresh reservation"),
        };
        let summaries = store.finish_build(&task_label, true);
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].kind, DetachedKind::Task);
        assert_eq!(summaries[0].session_id.as_deref(), Some("sess-1"));

        // Duplicate task reservation reuses the existing window label.
        match store
            .reserve(sample_task("local", "sess-1", "Task 1"), |_| true)
            .unwrap()
        {
            ReserveOutcome::Existing { label, .. } => assert_eq!(label, task_label),
            ReserveOutcome::Reserved { .. } => panic!("expected deduplicated reuse"),
        }

        // Initial read returns the transient draft once, then clears it from Rust memory.
        let first_init = store.take_init_payload(&task_label).unwrap();
        match first_init {
            DetachedWindowPayload::Task { initial_draft, .. } => {
                assert!(initial_draft.is_some());
            }
            DetachedWindowPayload::Tab { .. } => panic!("expected task payload"),
        }
        let second_init = store.take_init_payload(&task_label).unwrap();
        match second_init {
            DetachedWindowPayload::Task { initial_draft, .. } => {
                assert!(initial_draft.is_none());
            }
            DetachedWindowPayload::Tab { .. } => panic!("expected task payload"),
        }

        // Tab window requires async tab cleanup (and exposes terminal fallback), while task closes immediately.
        let tab_label = match store
            .reserve(sample_tab("sess-1", "term-1", "terminal"), |_| true)
            .unwrap()
        {
            ReserveOutcome::Reserved { label } => label,
            ReserveOutcome::Existing { .. } => panic!("expected fresh tab reservation"),
        };
        store.finish_build(&tab_label, true);
        assert_eq!(
            store.find_task_window("local", "sess-1", |_| true),
            Some(task_label.clone())
        );

        match store.on_close_requested(&tab_label) {
            CloseGate::AwaitTabCleanup {
                already_requested,
                terminal_fallback,
            } => {
                assert!(!already_requested);
                assert_eq!(
                    terminal_fallback,
                    Some(("local".to_owned(), "term-1".to_owned()))
                );
            }
            CloseGate::AllowImmediate { .. } => panic!("expected tab cleanup gate"),
        }
        assert!(store.approve_and_remove(&tab_label).is_some());

        match store.on_close_requested(&task_label) {
            CloseGate::AllowImmediate { broadcast } => {
                assert!(broadcast.unwrap().is_empty());
            }
            CloseGate::AwaitTabCleanup { .. } => panic!("task window should close immediately"),
        }
    }
}
