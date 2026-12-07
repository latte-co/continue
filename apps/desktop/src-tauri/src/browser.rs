//! App-owned browser surfaces. Remote pages never receive main-WebView capabilities.
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, Webview, WebviewUrl, webview::WebviewBuilder};

fn caller(view: &Webview) -> Result<(), String> {
    if view.label() != "main" {
        return Err("浏览器操作只能由工作台发起".into());
    }
    Ok(())
}
pub(crate) fn check_caller(view: &Webview) -> Result<(), String> {
    caller(view)
}
pub(crate) fn validate_link(value: &str, dev: Option<&tauri::Url>) -> Result<tauri::Url, String> {
    parse_url(value, dev)
}
fn label(id: &str) -> Result<String, String> {
    let id = uuid::Uuid::parse_str(id).map_err(|_| "浏览器标签无效")?;
    Ok(format!("browser-{id}"))
}
fn allowed(url: &tauri::Url, dev: Option<&tauri::Url>) -> bool {
    url.as_str().len() <= 8192
        && matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && !matches!(url.host_str(), Some("tauri.localhost" | "ipc.localhost"))
        && !dev.is_some_and(|dev| dev.origin() == url.origin())
}
const BLOCKED_EXTERNAL_SCHEMES: &[&str] = &[
    "http",
    "https",
    "ws",
    "wss",
    "about",
    "javascript",
    "vbscript",
    "data",
    "blob",
    "view-source",
    "wyciwyg",
    "tauri",
    "ipc",
    "wry",
    "chrome",
    "chrome-extension",
    "devtools",
    "edge",
    "moz-extension",
    "safari-extension",
    "safari-web-extension",
    "webkit",
    "resource",
    "file",
    "smb",
    "cifs",
    "afp",
    "nfs",
    "ftp",
    "ftps",
    "sftp",
    "webdav",
    "dav",
    "davs",
    "jar",
    "applescript",
    "ssh",
    "telnet",
    "rlogin",
    "search",
    "search-ms",
];
fn external_app_allowed(url: &tauri::Url) -> bool {
    let raw = url.as_str();
    if raw.len() > 8192 || raw.starts_with('-') || raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return false;
    }
    let scheme = url.scheme();
    if scheme.is_empty() || scheme.len() > 64 {
        return false;
    }
    let mut bytes = scheme.bytes();
    if !bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        || !bytes.all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'+' | b'-' | b'.')
        })
    {
        return false;
    }
    !BLOCKED_EXTERNAL_SCHEMES.contains(&scheme)
        && url.username().is_empty()
        && url.password().is_none()
        && (url.has_authority() || !url.path().is_empty() || url.query().is_some())
}
fn page_scope(url: &tauri::Url) -> Option<String> {
    if url.as_str() == "about:blank" {
        return Some("about:blank".into());
    }
    if matches!(url.scheme(), "http" | "https") && url.host_str().is_some() {
        return Some(url.origin().ascii_serialization());
    }
    None
}
fn site_host(url: &tauri::Url) -> Option<String> {
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let host = url.host_str()?;
    match url.port() {
        Some(port) => Some(format!("{host}:{port}")),
        None => Some(host.to_string()),
    }
}
fn parse_url(value: &str, dev: Option<&tauri::Url>) -> Result<tauri::Url, String> {
    if value.len() > 8192 {
        return Err("链接过长".into());
    }
    let url = tauri::Url::parse(value).map_err(|_| "请输入完整的 HTTP 或 HTTPS 链接")?;
    if !allowed(&url, dev) {
        return Err("仅支持打开普通 HTTP 或 HTTPS 网页".into());
    }
    Ok(url)
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserEvent {
    id: String,
    url: String,
    title: Option<String>,
    record: bool,
}
fn notify(view: &Webview, id: String, url: String, title: Option<String>, record: bool) {
    let _ = view.app_handle().emit_to(
        "main",
        "browser-location",
        BrowserEvent {
            id,
            url,
            title,
            record,
        },
    );
}
#[derive(Deserialize)]
pub struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}
impl Bounds {
    fn validate(&self) -> Result<(), String> {
        if [self.x, self.y, self.width, self.height]
            .iter()
            .any(|v| !v.is_finite() || *v < 0.0 || *v > 32768.0)
            || self.width < 1.0
            || self.height < 1.0
        {
            return Err("浏览器区域无效".into());
        }
        Ok(())
    }
}
#[tauri::command]
pub async fn browser_create(
    view: Webview,
    id: String,
    url: String,
    bounds: Bounds,
) -> Result<(), String> {
    caller(&view)?;
    bounds.validate()?;
    let name = label(&id)?;
    let app = view.app_handle();
    if app
        .webviews()
        .keys()
        .filter(|key| key.starts_with("browser-"))
        .count()
        >= 16
    {
        return Err("最多同时激活 16 个浏览器标签".into());
    }
    let dev = app.config().build.dev_url.clone();
    let initial = if url.is_empty() {
        tauri::Url::parse("about:blank").map_err(|e| e.to_string())?
    } else {
        parse_url(&url, dev.as_ref())?
    };
    let page_id = id.clone();
    let title_id = id.clone();
    let popup_id = id.clone();
    let popup_app = app.clone();
    let popup_dev = dev.clone();
    let navigation_app = app.clone();
    let builder = WebviewBuilder::new(name, WebviewUrl::External(initial))
        // macos_browser.m replaces this nonpersistent store with a shared,
        // isolated browser profile (persistent on macOS 14+).
        .incognito(true)
        .on_navigation(move |url| {
            let name = format!("browser-{page_id}");
            if url.as_str() == "about:blank" || allowed(url, dev.as_ref()) {
                // A genuine navigation supersedes a data-clear refresh that failed.
                let tools = navigation_app.state::<Tools>();
                if let Ok(mut ignored) = tools.suppressed.lock()
                    && ignored.get(&name).is_some_and(|old| old != url.as_str())
                {
                    ignored.remove(&name);
                }
                return true;
            }
            if external_app_allowed(url) {
                request_external_app(&navigation_app, &page_id, url.clone());
            }
            false
        })
        .on_page_load(move |view, payload| {
            if let Some(scope) = page_scope(payload.url())
                && let Ok(mut external) = view.app_handle().state::<Tools>().external.lock()
            {
                external.invalidate_on_scope_change(view.label(), &scope);
            }
            let finished = matches!(payload.event(), tauri::webview::PageLoadEvent::Finished);
            let ignored = finished
                && view
                    .app_handle()
                    .state::<Tools>()
                    .suppressed
                    .lock()
                    .map(|mut ignored| ignored.remove(view.label()).is_some())
                    .unwrap_or(true);
            notify(
                &view,
                id.clone(),
                payload.url().to_string(),
                None,
                finished && !ignored,
            );
        })
        .on_document_title_changed(move |view, title| {
            if let Ok(url) = view.url() {
                notify(
                    &view,
                    title_id.clone(),
                    url.to_string(),
                    Some(title.chars().take(256).collect()),
                    false,
                );
            }
        })
        .on_new_window(move |url, _| {
            if allowed(&url, popup_dev.as_ref()) {
                let _ = popup_app.emit_to(
                    "main",
                    "browser-new-tab",
                    BrowserEvent {
                        id: popup_id.clone(),
                        url: url.to_string(),
                        title: None,
                        record: false,
                    },
                );
            } else if external_app_allowed(&url) {
                request_external_app(&popup_app, &popup_id, url);
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .on_download(super::browser_downloads::handle);
    let browser = view
        .window()
        .add_child(
            builder,
            tauri::LogicalPosition::new(bounds.x, bounds.y),
            tauri::LogicalSize::new(bounds.width, bounds.height),
        )
        .map_err(|e| e.to_string())?;
    browser.hide().map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn browser_sync(view: Webview, id: String, bounds: Option<Bounds>) -> Result<(), String> {
    caller(&view)?;
    let browser = view
        .app_handle()
        .get_webview(&label(&id)?)
        .ok_or("浏览器标签已关闭")?;
    if let Some(bounds) = bounds {
        bounds.validate()?;
        browser
            .set_bounds(tauri::Rect {
                position: tauri::LogicalPosition::new(bounds.x, bounds.y).into(),
                size: tauri::LogicalSize::new(bounds.width, bounds.height).into(),
            })
            .map_err(|e| e.to_string())?;
        browser.show().map_err(|e| e.to_string())
    } else {
        browser.hide().map_err(|e| e.to_string())
    }
}
#[tauri::command]
pub async fn browser_site_data(
    view: Webview,
    id: String,
    url: String,
    token: Option<String>,
) -> Result<serde_json::Value, String> {
    caller(&view)?;
    let expected = parse_url(&url, view.app_handle().config().build.dev_url.as_ref())?;
    let state = view.app_handle().state::<Tools>();
    let _guard = state
        .operation
        .try_lock()
        .map_err(|_| "浏览器操作进行中，请稍后再试")?;
    let browser = view
        .app_handle()
        .get_webview(&label(&id)?)
        .ok_or("浏览器标签已关闭")?;
    if browser.url().map_err(|e| e.to_string())? != expected {
        return Err("页面已变化，请重新查看网站数据".into());
    }
    let mut query = serde_json::json!({"host": expected.host_str().ok_or("站点地址无效")?});
    if let Some(token) = token {
        uuid::Uuid::parse_str(&token).map_err(|_| "网站数据确认已失效")?;
        query["token"] = token.into();
    }
    let (result, _) =
        super::browser_native::run(&browser, "site-data", &query.to_string(), false).await?;
    // Clearing only removes the records bound to this view's one-shot token.
    // Reload this page; other site tabs retain their normal navigation state.
    if result.get("cleared").and_then(serde_json::Value::as_bool) == Some(true)
        && browser.url().ok().as_ref() == Some(&expected)
    {
        state
            .suppressed
            .lock()
            .map_err(|e| e.to_string())?
            .insert(browser.label().to_string(), expected.to_string());
        if browser.reload().is_err() {
            return Ok(serde_json::json!({"cleared":true,"reloadFailed":true}));
        }
    }
    Ok(result)
}
#[tauri::command]
pub async fn browser_site_info(
    view: Webview,
    id: String,
    icon: bool,
) -> Result<serde_json::Value, String> {
    caller(&view)?;
    let browser = view
        .app_handle()
        .get_webview(&label(&id)?)
        .ok_or("浏览器标签已关闭")?;
    let (info, _) =
        super::browser_native::run(&browser, "site-info", if icon { "icon" } else { "" }, false)
            .await?;
    let url = info
        .get("url")
        .and_then(serde_json::Value::as_str)
        .ok_or("网页地址不可用")?;
    parse_url(url, view.app_handle().config().build.dev_url.as_ref())?;
    Ok(info)
}
#[tauri::command]
pub async fn browser_action(
    view: Webview,
    id: String,
    action: String,
    url: Option<String>,
    zoom: Option<f64>,
) -> Result<(), String> {
    caller(&view)?;
    let browser = view
        .app_handle()
        .get_webview(&label(&id)?)
        .ok_or("浏览器标签已关闭")?;
    let result = match action.as_str() {
        "navigate" => browser.navigate(parse_url(
            url.as_deref().unwrap_or(""),
            view.app_handle().config().build.dev_url.as_ref(),
        )?),
        "back" => browser.eval("history.back()"),
        "forward" => browser.eval("history.forward()"),
        "reload" => browser.reload(),
        "print" => browser.print(),
        "zoom" => {
            let scale = zoom.ok_or("缺少缩放比例")?;
            if !scale.is_finite() || !(0.25..=3.0).contains(&scale) {
                return Err("缩放比例无效".into());
            }
            browser.set_zoom(scale)
        }
        _ => return Err("浏览器操作无效".into()),
    };
    result.map_err(|e| e.to_string())
}
const EXTERNAL_RESOLVE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
const EXTERNAL_APP_GRANT_TTL: std::time::Duration = std::time::Duration::from_secs(120);

#[derive(Clone, Debug)]
struct ExternalAppGrant {
    token: String,
    page_scope: String,
    target_url: tauri::Url,
    expires_at: std::time::Instant,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExternalAppEvent {
    id: String,
    token: String,
    url: String,
    scheme: String,
    app_name: Option<String>,
    site: Option<String>,
}

enum ExternalSlot {
    Resolving {
        reservation: u64,
        started_at: std::time::Instant,
    },
    Pending(ExternalAppGrant),
}

#[derive(Default)]
struct ExternalAppStore {
    next_reservation: u64,
    slots: std::collections::HashMap<String, ExternalSlot>,
}

impl ExternalAppStore {
    fn begin_resolve(&mut self, label: &str, now: std::time::Instant) -> Option<u64> {
        match self.slots.get(label) {
            Some(ExternalSlot::Resolving { started_at, .. })
                if now.saturating_duration_since(*started_at) < EXTERNAL_RESOLVE_TIMEOUT =>
            {
                return None;
            }
            Some(ExternalSlot::Pending(grant)) if now < grant.expires_at => {
                return None;
            }
            _ => {}
        }
        self.next_reservation = self.next_reservation.wrapping_add(1).max(1);
        let reservation = self.next_reservation;
        self.slots.insert(
            label.to_string(),
            ExternalSlot::Resolving {
                reservation,
                started_at: now,
            },
        );
        Some(reservation)
    }

    fn finish_resolve(&mut self, label: &str, reservation: u64, grant: ExternalAppGrant) -> bool {
        if !matches!(
            self.slots.get(label),
            Some(ExternalSlot::Resolving { reservation: active, .. }) if *active == reservation
        ) {
            return false;
        }
        self.slots
            .insert(label.to_string(), ExternalSlot::Pending(grant));
        true
    }

    fn cancel_resolve(&mut self, label: &str, reservation: u64) {
        if matches!(
            self.slots.get(label),
            Some(ExternalSlot::Resolving { reservation: active, .. }) if *active == reservation
        ) {
            self.slots.remove(label);
        }
    }

    fn dismiss(&mut self, label: &str, token: &str) {
        if matches!(
            self.slots.get(label),
            Some(ExternalSlot::Pending(grant)) if grant.token == token
        ) {
            self.slots.remove(label);
        }
    }

    fn consume(
        &mut self,
        label: &str,
        token: &str,
        current_scope: Option<&str>,
        now: std::time::Instant,
    ) -> Result<tauri::Url, String> {
        let Some(ExternalSlot::Pending(grant)) = self.slots.get(label) else {
            return Err("外部应用请求已过期，请在页面中重新点击".into());
        };
        if grant.token != token {
            return Err("外部应用确认已失效，请在页面中重新点击".into());
        }
        let grant = grant.clone();
        // Single-use: consume immediately before checking expiry or launching.
        self.slots.remove(label);
        if now >= grant.expires_at {
            return Err("外部应用确认已过期，请在页面中重新点击".into());
        }
        if current_scope != Some(grant.page_scope.as_str()) {
            return Err("页面已变化，请在页面中重新操作".into());
        }
        if !external_app_allowed(&grant.target_url) {
            return Err("不支持打开此类型的外部链接".into());
        }
        Ok(grant.target_url)
    }

    fn invalidate_on_scope_change(&mut self, label: &str, scope: &str) {
        if matches!(
            self.slots.get(label),
            Some(ExternalSlot::Pending(grant)) if grant.page_scope != scope
        ) {
            self.slots.remove(label);
        }
    }

    fn remove(&mut self, label: &str) {
        self.slots.remove(label);
    }

    fn clear(&mut self) {
        self.slots.clear();
    }
}

async fn prepare_external_app(
    app: &tauri::AppHandle,
    name: &str,
    id: &str,
    target: tauri::Url,
) -> Option<(ExternalAppGrant, ExternalAppEvent)> {
    let browser = app.get_webview(name)?;
    let initial_page = browser.url().ok()?;
    let scope = page_scope(&initial_page)?;
    let site = site_host(&initial_page);
    #[cfg(target_os = "macos")]
    let app_name = {
        let (result, _) =
            super::browser_native::run(&browser, "resolve-app", target.as_str(), false)
                .await
                .ok()?;
        if result.get("installed").and_then(serde_json::Value::as_bool) != Some(true) {
            return None;
        }
        result
            .get("appName")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    #[cfg(not(target_os = "macos"))]
    let app_name: Option<String> = None;

    let browser = app.get_webview(name)?;
    let latest_page = browser.url().ok()?;
    if page_scope(&latest_page).as_deref() != Some(scope.as_str()) {
        return None;
    }
    let token = uuid::Uuid::new_v4().to_string();
    let scheme = target.scheme().to_string();
    let url = target.to_string();
    let grant = ExternalAppGrant {
        token: token.clone(),
        page_scope: scope,
        target_url: target,
        expires_at: std::time::Instant::now() + EXTERNAL_APP_GRANT_TTL,
    };
    let event = ExternalAppEvent {
        id: id.to_string(),
        token,
        url,
        scheme,
        app_name,
        site,
    };
    Some((grant, event))
}

fn request_external_app(app: &tauri::AppHandle, id: &str, target: tauri::Url) {
    let name = format!("browser-{id}");
    let reservation = {
        let tools = app.state::<Tools>();
        let Ok(mut external) = tools.external.lock() else {
            return;
        };
        external.begin_resolve(&name, std::time::Instant::now())
    };
    let Some(reservation) = reservation else {
        return;
    };
    let app = app.clone();
    let id = id.to_string();
    tauri::async_runtime::spawn(async move {
        let outcome = prepare_external_app(&app, &name, &id, target).await;
        let event = {
            let tools = app.state::<Tools>();
            let Ok(mut external) = tools.external.lock() else {
                return;
            };
            match outcome {
                Some((grant, event)) => {
                    if external.finish_resolve(&name, reservation, grant) {
                        Some(event)
                    } else {
                        None
                    }
                }
                None => {
                    external.cancel_resolve(&name, reservation);
                    None
                }
            }
        };
        if let Some(event) = event {
            if let Some(main) = app.get_webview("main")
                && main.window().is_focused().unwrap_or(false)
            {
                let _ = main.set_focus();
            }
            let _ = app.emit_to("main", "browser-external-app", event);
        }
    });
}

#[derive(Default)]
pub struct Tools {
    operation: tokio::sync::Mutex<()>,
    suppressed: std::sync::Mutex<std::collections::HashMap<String, String>>,
    external: std::sync::Mutex<ExternalAppStore>,
}
#[tauri::command]
pub async fn browser_find(
    view: Webview,
    id: String,
    query: String,
    backwards: bool,
) -> Result<bool, String> {
    caller(&view)?;
    if query.chars().count() > 512 {
        return Err("查找内容过长".into());
    }
    let state = view.app_handle().state::<Tools>();
    let _guard = state
        .operation
        .try_lock()
        .map_err(|_| "浏览器操作进行中，请稍后再试")?;
    let browser = view
        .app_handle()
        .get_webview(&label(&id)?)
        .ok_or("浏览器标签已关闭")?;
    let (result, _) = super::browser_native::run(&browser, "find", &query, backwards).await?;
    Ok(result
        .get("found")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false))
}
#[tauri::command]
pub async fn browser_preview(view: Webview, id: String) -> Result<tauri::ipc::Response, String> {
    caller(&view)?;
    let browser = view
        .app_handle()
        .get_webview(&label(&id)?)
        .ok_or("浏览器标签已关闭")?;
    let (_, bytes) = super::browser_native::run(&browser, "preview", "", false).await?;
    Ok(tauri::ipc::Response::new(bytes.ok_or("网页画面暂不可用")?))
}
#[tauri::command]
pub async fn browser_capture(view: Webview, id: String) -> Result<Option<String>, String> {
    caller(&view)?;
    let state = view.app_handle().state::<Tools>();
    let _guard = state
        .operation
        .try_lock()
        .map_err(|_| "浏览器操作进行中，请稍后再试")?;
    let browser = view
        .app_handle()
        .get_webview(&label(&id)?)
        .ok_or("浏览器标签已关闭")?;
    let (_, bytes) = super::browser_native::run(&browser, "capture", "", false).await?;
    let bytes = bytes.ok_or("网页截图失败")?;
    if let Some(path) =
        super::browser_downloads::choose_save(view.app_handle(), "网页截图.png", Some("png"))
            .await?
    {
        std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
        Ok(Some(path.to_string_lossy().into_owned()))
    } else {
        Ok(None)
    }
}
#[tauri::command]
pub async fn browser_clear_data(view: Webview, id: String) -> Result<(), String> {
    caller(&view)?;
    let state = view.app_handle().state::<Tools>();
    let _guard = state
        .operation
        .try_lock()
        .map_err(|_| "浏览器操作进行中，请稍后再试")?;
    let browser = view
        .app_handle()
        .get_webview(&label(&id)?)
        .ok_or("浏览器标签已关闭")?;
    super::browser_native::run(&browser, "clear", "", false).await?;
    for (name, browser) in view.app_handle().webviews() {
        if name.starts_with("browser-") {
            state
                .suppressed
                .lock()
                .map_err(|e| e.to_string())?
                .insert(name, browser.url().map_err(|e| e.to_string())?.to_string());
            browser.reload().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}
pub(crate) fn close_all(app: &tauri::AppHandle) {
    if let Ok(mut ignored) = app.state::<Tools>().suppressed.lock() {
        ignored.clear();
    }
    if let Ok(mut external) = app.state::<Tools>().external.lock() {
        external.clear();
    }
    for (name, browser) in app.webviews() {
        if name.starts_with("browser-") {
            let _ = browser.close();
        }
    }
}
#[tauri::command]
pub async fn browser_close(view: Webview, id: String) -> Result<(), String> {
    caller(&view)?;
    let name = label(&id)?;
    view.app_handle()
        .state::<Tools>()
        .suppressed
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&name);
    view.app_handle()
        .state::<Tools>()
        .external
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&name);
    if let Some(browser) = view.app_handle().get_webview(&name) {
        browser.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}
#[tauri::command]
pub async fn browser_dismiss_external_app(
    view: Webview,
    id: String,
    token: String,
) -> Result<(), String> {
    caller(&view)?;
    let name = label(&id)?;
    uuid::Uuid::parse_str(&token).map_err(|_| "外部应用确认已失效")?;
    view.app_handle()
        .state::<Tools>()
        .external
        .lock()
        .map_err(|e| e.to_string())?
        .dismiss(&name, &token);
    Ok(())
}
#[tauri::command]
pub async fn browser_open_external_app(
    view: Webview,
    id: String,
    token: String,
) -> Result<(), String> {
    caller(&view)?;
    let name = label(&id)?;
    uuid::Uuid::parse_str(&token).map_err(|_| "外部应用确认已失效")?;
    let browser = view
        .app_handle()
        .get_webview(&name)
        .ok_or("浏览器标签已关闭")?;
    let current_scope = browser.url().ok().and_then(|url| page_scope(&url));
    let target = view
        .app_handle()
        .state::<Tools>()
        .external
        .lock()
        .map_err(|e| e.to_string())?
        .consume(
            &name,
            &token,
            current_scope.as_deref(),
            std::time::Instant::now(),
        )?;
    #[cfg(target_os = "macos")]
    {
        super::browser_native::run(&browser, "open-app", target.as_str(), false).await?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let status = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            tokio::process::Command::new("xdg-open")
                .arg(target.as_str())
                .kill_on_drop(true)
                .status(),
        )
        .await
        .map_err(|_| "打开外部应用超时")?
        .map_err(|e| e.to_string())?;
        if status.success() {
            Ok(())
        } else {
            Err("无法打开外部应用".into())
        }
    }
}
#[tauri::command]
pub async fn open_external_url(view: Webview, url: String) -> Result<(), String> {
    caller(&view)?;
    let url = parse_url(&url, view.app_handle().config().build.dev_url.as_ref())?;
    #[cfg(target_os = "macos")]
    let mut command = tokio::process::Command::new("open");
    #[cfg(not(target_os = "macos"))]
    let mut command = tokio::process::Command::new("xdg-open");
    let status = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        command.arg(url.as_str()).kill_on_drop(true).status(),
    )
    .await
    .map_err(|_| "打开系统浏览器超时")?
    .map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err("无法打开系统默认浏览器".into())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_web_urls_without_app_access_or_credentials_are_allowed() {
        let dev = tauri::Url::parse("http://127.0.0.1:1420").unwrap();
        for value in [
            "javascript:alert(1)",
            "file:///tmp/a",
            "tauri://localhost",
            "https://tauri.localhost",
            "http://ipc.localhost",
            "http://127.0.0.1:1420/settings",
            "https://user:pass@example.com",
            "data:text/html,x",
        ] {
            assert!(parse_url(value, Some(&dev)).is_err(), "{value}");
        }
        for value in ["https://example.com/a?q=b#c", "http://localhost:8080"] {
            assert!(parse_url(value, Some(&dev)).is_ok());
        }
        assert!(label("../../main").is_err());
    }

    #[test]
    fn external_app_schemes_allow_deep_links_and_block_internal_or_dangerous_protocols() {
        for blocked in [
            "http://example.com/path",
            "https://example.com/path",
            "ws://example.com/socket",
            "wss://example.com/socket",
            "about:blank",
            "about:srcdoc",
            "javascript:alert(1)",
            "vbscript:msgbox(1)",
            "data:text/html,<h1>spoof</h1>",
            "blob:https://example.com/550e8400-e29b-41d4-a716-446655440000",
            "view-source:https://example.com",
            "tauri://localhost/index.html",
            "ipc://localhost/call",
            "wry://localhost",
            "chrome://settings",
            "devtools://devtools/bundled/inspector.html",
            "file:///Applications/Calculator.app",
            "smb://fileserver.local/share",
            "cifs://fileserver.local/share",
            "afp://fileserver.local/share",
            "nfs://fileserver.local/share",
            "ftp://fileserver.local/pub",
            "sftp://fileserver.local/pub",
            "applescript://com.apple.scripteditor?action=new&script=beep",
            "ssh://git@github.com/org/repo.git",
            "telnet://example.com:23",
            "jar:https://example.com/archive.jar!/index.html",
            "lark://user:secret@applink.feishu.cn/client/op/open",
            "lark://user@applink.feishu.cn/client/op/open",
            "lark:",
        ] {
            let parsed = tauri::Url::parse(blocked).expect(blocked);
            assert!(!external_app_allowed(&parsed), "must block {blocked}");
        }
        let oversized = format!("lark://applink.feishu.cn/client/open?{}", "a".repeat(8192));
        assert!(!external_app_allowed(
            &tauri::Url::parse(&oversized).unwrap()
        ));

        for allowed_scheme in [
            "lark://applink.feishu.cn/client/op/open?ticket=xyz",
            "feishu://client/chat/open?openId=ou_123",
            "wemeet://page/inmeeting?meeting_code=123456",
            "zoommtg://zoom.us/join?confno=123456",
            "slack://channel?team=T1&id=C1",
            "vscode://file/Users/demo/project",
            "mailto:team@example.com?subject=Auth",
            "tel:+8610000",
            "figma://",
        ] {
            let parsed = tauri::Url::parse(allowed_scheme).expect(allowed_scheme);
            assert!(external_app_allowed(&parsed), "must allow {allowed_scheme}");
        }
    }

    #[test]
    fn external_app_store_enforces_single_use_origin_fence_expiry_and_no_bait_and_switch() {
        let mut store = ExternalAppStore::default();
        let tab = "browser-550e8400-e29b-41d4-a716-446655440000";
        let now = std::time::Instant::now();
        let lark_url = tauri::Url::parse("lark://passport/sso?ticket=first").unwrap();

        let reservation = store.begin_resolve(tab, now).expect("initial resolve");
        assert!(store.begin_resolve(tab, now).is_none());

        assert!(store.finish_resolve(
            tab,
            reservation,
            ExternalAppGrant {
                token: "token-1".into(),
                page_scope: "https://passport.feishu.cn".into(),
                target_url: lark_url.clone(),
                expires_at: now + EXTERNAL_APP_GRANT_TTL,
            },
        ));

        // While a prompt is pending, background timers cannot swap or spam it.
        assert!(store.begin_resolve(tab, now).is_none());

        // Mismatched tokens fail without consuming the active user prompt.
        assert!(
            store
                .consume(tab, "wrong-token", Some("https://passport.feishu.cn"), now)
                .is_err()
        );

        // Same-origin SPA route updates preserve the pending grant.
        store.invalidate_on_scope_change(tab, "https://passport.feishu.cn");
        let launched = store
            .consume(tab, "token-1", Some("https://passport.feishu.cn"), now)
            .expect("valid single-use confirmation");
        assert_eq!(launched, lark_url);

        // Consumed tokens cannot be replayed.
        assert!(
            store
                .consume(tab, "token-1", Some("https://passport.feishu.cn"), now)
                .is_err()
        );

        // Dismissing unlocks subsequent clicks; cross-origin navigation and expiry fail closed.
        let r2 = store.begin_resolve(tab, now).expect("second click");
        assert!(store.finish_resolve(
            tab,
            r2,
            ExternalAppGrant {
                token: "token-2".into(),
                page_scope: "https://passport.feishu.cn".into(),
                target_url: lark_url.clone(),
                expires_at: now + EXTERNAL_APP_GRANT_TTL,
            },
        ));
        store.dismiss(tab, "wrong-token");
        assert!(store.begin_resolve(tab, now).is_none());
        store.dismiss(tab, "token-2");

        let r3 = store.begin_resolve(tab, now).expect("after dismiss");
        assert!(store.finish_resolve(
            tab,
            r3,
            ExternalAppGrant {
                token: "token-3".into(),
                page_scope: "https://passport.feishu.cn".into(),
                target_url: lark_url.clone(),
                expires_at: now + EXTERNAL_APP_GRANT_TTL,
            },
        ));
        assert!(
            store
                .consume(
                    tab,
                    "token-3",
                    Some("https://passport.feishu.cn"),
                    now + EXTERNAL_APP_GRANT_TTL
                )
                .is_err()
        );

        let r4 = store.begin_resolve(tab, now).expect("after expiry");
        assert!(store.finish_resolve(
            tab,
            r4,
            ExternalAppGrant {
                token: "token-4".into(),
                page_scope: "https://passport.feishu.cn".into(),
                target_url: lark_url,
                expires_at: now + EXTERNAL_APP_GRANT_TTL,
            },
        ));
        store.invalidate_on_scope_change(tab, "https://other.example.com");
        assert!(
            store
                .consume(tab, "token-4", Some("https://other.example.com"), now)
                .is_err()
        );
    }
}
