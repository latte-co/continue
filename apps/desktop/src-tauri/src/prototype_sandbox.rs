//! Isolated custom-protocol host for Agentic Design Canvas & inline prototype previews.
//!
//! Main Tauri WebView keeps strict `script-src 'self'; object-src 'none'`. Because Blob URLs and
//! `srcdoc` frames inherit their parent document's CSP (per W3C CSP3), sandboxed prototypes cannot
//! execute inline scripts or the `continue-canvas` bridge when loaded via `blob:` or `srcdoc` under
//! the production desktop CSP.
//!
//! Instead, the desktop shell registers the custom scheme `continue-sandbox` (`tauri::Builder::register_uri_scheme_protocol`)
//! backed by a bounded, ephemeral in-memory store keyed by cryptographically random UUID tokens.
//! Each response serves the sanitized HTML with its own standalone offline `Content-Security-Policy`
//! header (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; ...; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'`).
//! Combined with `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` (opaque `null` origin),
//! prototype scripts and the authenticated bridge work identically on macOS WKWebView, Linux WebKitGTK,
//! and Windows WebView2 while the main application window keeps strict `script-src 'self'`.

use std::{
    collections::{HashMap, VecDeque},
    sync::Mutex,
};
use tauri::State;

pub const SANDBOX_SCHEME: &str = "continue-sandbox";

/// Standalone offline CSP header applied to every document served via `continue-sandbox://`.
pub const SANDBOX_RESPONSE_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";

/// Hard cap on a single registered sandbox HTML document (2 MiB source + bridge/theme wrapper).
pub const MAX_SANDBOX_DOCUMENT_BYTES: usize = 3 * 1024 * 1024;

/// Maximum concurrent live documents retained in memory (FIFO eviction protects memory on long sessions).
pub const MAX_SANDBOX_ENTRIES: usize = 64;

/// Total byte budget across all retained sandbox documents.
pub const MAX_SANDBOX_TOTAL_BYTES: usize = 32 * 1024 * 1024;

#[derive(Default)]
pub struct PrototypeSandboxStore {
    inner: Mutex<StoreInner>,
}

#[derive(Default)]
struct StoreInner {
    docs: HashMap<String, Vec<u8>>,
    order: VecDeque<String>,
    total_bytes: usize,
}

impl PrototypeSandboxStore {
    pub fn register(&self, html: String) -> Result<String, String> {
        let bytes = html.into_bytes();
        if bytes.is_empty() {
            return Err("原型文档内容为空".into());
        }
        if bytes.len() > MAX_SANDBOX_DOCUMENT_BYTES {
            return Err("原型文档超过 3 MiB 沙箱承载上限".into());
        }
        let id = uuid::Uuid::new_v4().to_string();
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "沙箱存储锁异常，请重试".to_string())?;
        while inner.docs.len() >= MAX_SANDBOX_ENTRIES
            || inner.total_bytes.saturating_add(bytes.len()) > MAX_SANDBOX_TOTAL_BYTES
        {
            let Some(oldest) = inner.order.pop_front() else {
                break;
            };
            if let Some(removed) = inner.docs.remove(&oldest) {
                inner.total_bytes = inner.total_bytes.saturating_sub(removed.len());
            }
        }
        inner.total_bytes = inner.total_bytes.saturating_add(bytes.len());
        inner.docs.insert(id.clone(), bytes);
        inner.order.push_back(id.clone());
        Ok(id)
    }

    pub fn release(&self, id: &str) {
        if !is_valid_token(id) {
            return;
        }
        if let Ok(mut inner) = self.inner.lock()
            && let Some(removed) = inner.docs.remove(id)
        {
            inner.total_bytes = inner.total_bytes.saturating_sub(removed.len());
            inner.order.retain(|entry| entry != id);
        }
    }

    pub fn clear(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.docs.clear();
            inner.order.clear();
            inner.total_bytes = 0;
        }
    }

    pub fn get(&self, id: &str) -> Option<Vec<u8>> {
        if !is_valid_token(id) {
            return None;
        }
        self.inner
            .lock()
            .ok()
            .and_then(|inner| inner.docs.get(id).cloned())
    }
}

/// Build the platform-appropriate custom-scheme URL for a registered document ID.
///
/// Tauri serves custom URI schemes on `https://<scheme>.localhost/<path>` on Windows/Android
/// (WebView2) and `<scheme>://localhost/<path>` on macOS/Linux (WKWebView / WebKitGTK).
pub fn document_url(id: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        format!("http://{SANDBOX_SCHEME}.localhost/{id}")
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("{SANDBOX_SCHEME}://localhost/{id}")
    }
}

fn is_valid_token(value: &str) -> bool {
    uuid::Uuid::parse_str(value).is_ok()
}

/// Parse `<id>` out of a `continue-sandbox://localhost/<id>` or `http://continue-sandbox.localhost/<id>` request path.
pub fn extract_token_from_path(path: &str) -> Option<&str> {
    let trimmed = path.trim_start_matches('/');
    if trimmed.contains('/') || !is_valid_token(trimmed) {
        return None;
    }
    Some(trimmed)
}

/// Serve one registered sandbox document with strict offline CSP headers.
pub fn build_protocol_response(
    store: &PrototypeSandboxStore,
    method: &str,
    path: &str,
) -> tauri::http::Response<Vec<u8>> {
    if method != "GET" {
        return tauri::http::Response::builder()
            .status(405)
            .header("Content-Type", "text/plain; charset=utf-8")
            .header("Content-Security-Policy", SANDBOX_RESPONSE_CSP)
            .header("Cache-Control", "no-store")
            .body(b"Method Not Allowed".to_vec())
            .expect("valid static 405 response");
    }
    let Some(token) = extract_token_from_path(path) else {
        return not_found_response();
    };
    let Some(body) = store.get(token) else {
        return not_found_response();
    };
    tauri::http::Response::builder()
        .status(200)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Content-Security-Policy", SANDBOX_RESPONSE_CSP)
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "no-referrer")
        .header("Cache-Control", "no-store")
        .body(body)
        .expect("valid sandbox HTML response")
}

fn not_found_response() -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(404)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("Content-Security-Policy", SANDBOX_RESPONSE_CSP)
        .header("Cache-Control", "no-store")
        .body(b"Not Found".to_vec())
        .expect("valid static 404 response")
}

#[derive(serde::Serialize)]
pub struct RegisteredSandboxDoc {
    pub id: String,
    pub url: String,
}

#[tauri::command]
pub fn prototype_sandbox_register(
    state: State<'_, PrototypeSandboxStore>,
    html: String,
) -> Result<RegisteredSandboxDoc, String> {
    let id = state.register(html)?;
    let url = document_url(&id);
    Ok(RegisteredSandboxDoc { id, url })
}

#[tauri::command]
pub fn prototype_sandbox_release(state: State<'_, PrototypeSandboxStore>, id: String) {
    state.release(&id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registers_serves_and_releases_with_strict_csp_headers() {
        let store = PrototypeSandboxStore::default();
        let id = store
            .register("<!doctype html><body>ok</body>".into())
            .unwrap();
        let resp = build_protocol_response(&store, "GET", &format!("/{id}"));
        assert_eq!(resp.status(), 200);
        assert_eq!(
            resp.headers()
                .get("Content-Security-Policy")
                .and_then(|v| v.to_str().ok()),
            Some(SANDBOX_RESPONSE_CSP),
        );
        assert_eq!(
            resp.headers()
                .get("Content-Type")
                .and_then(|v| v.to_str().ok()),
            Some("text/html; charset=utf-8"),
        );
        assert_eq!(resp.body(), b"<!doctype html><body>ok</body>");

        // Non-GET methods and unknown/path-traversal tokens are refused.
        assert_eq!(
            build_protocol_response(&store, "POST", &format!("/{id}")).status(),
            405
        );
        assert_eq!(
            build_protocol_response(&store, "GET", "/../etc/passwd").status(),
            404
        );
        assert_eq!(
            build_protocol_response(&store, "GET", &format!("/{id}/extra")).status(),
            404
        );

        store.release(&id);
        assert_eq!(
            build_protocol_response(&store, "GET", &format!("/{id}")).status(),
            404
        );
    }

    #[test]
    fn enforces_document_size_and_entry_eviction_bounds() {
        let store = PrototypeSandboxStore::default();
        assert!(store.register(String::new()).is_err());
        assert!(
            store
                .register("x".repeat(MAX_SANDBOX_DOCUMENT_BYTES + 1))
                .is_err()
        );

        let mut ids = Vec::new();
        for i in 0..(MAX_SANDBOX_ENTRIES + 4) {
            ids.push(store.register(format!("<div>{i}</div>")).unwrap());
        }
        // Oldest entries were evicted to honor MAX_SANDBOX_ENTRIES.
        assert!(store.get(&ids[0]).is_none());
        assert!(store.get(&ids[3]).is_none());
        assert!(store.get(ids.last().unwrap()).is_some());

        store.clear();
        assert!(store.get(ids.last().unwrap()).is_none());
    }
}
