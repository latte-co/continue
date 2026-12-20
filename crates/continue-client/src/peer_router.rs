//! Hub-side 1-hop router for cross-host session federation and authorized session coordination.
use crate::Client;
use continue_protocol::{
    ContextItemDetail, ContextPeerGrantCaller, ContextScopeKind, PeerHostInfo, Request, Response,
    SessionSearchHit, SessionSummaryItem, TurnProvider,
    peer::{Query, QueryResult},
};
use futures_util::future::{BoxFuture, join_all};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use tokio::sync::Mutex;

pub type LaunchConfigResolver = Arc<
    dyn Fn(crate::SessionLaunchTarget) -> BoxFuture<'static, Result<TurnProvider, String>>
        + Send
        + Sync,
>;

/// One known host in the peer hub (connected when `client` is `Some`).
#[derive(Clone)]
pub struct PeerHostDescriptor {
    pub host_id: String,
    pub host_name: String,
    pub client: Option<Arc<Mutex<Client>>>,
    pub launch_config: Option<LaunchConfigResolver>,
}

fn stamp_meta(meta: &mut SessionSummaryItem, host_id: &str, host_name: &str) {
    meta.host_id.clear();
    meta.host_id.push_str(host_id);
    meta.host_name.clear();
    meta.host_name.push_str(host_name);
}

fn resolve_target<'a>(
    hosts: &'a [PeerHostDescriptor],
    origin_host_id: &str,
    selector: &str,
) -> std::result::Result<&'a PeerHostDescriptor, QueryResult> {
    let trimmed = selector.trim();
    if trimmed.is_empty() {
        return Err(QueryResult::Error {
            code: "invalid_host".into(),
            message: "主机标识不能为空".into(),
        });
    }
    let effective = if trimmed.eq_ignore_ascii_case("self") {
        origin_host_id
    } else if trimmed.eq_ignore_ascii_case("local") || trimmed == "本机" {
        "local"
    } else {
        trimmed
    };
    if let Some(exact) = hosts.iter().find(|item| item.host_id == effective) {
        return Ok(exact);
    }
    let matches: Vec<_> = hosts
        .iter()
        .filter(|item| item.host_name.eq_ignore_ascii_case(effective))
        .collect();
    match matches.as_slice() {
        [single] => Ok(*single),
        [] => Err(QueryResult::Error {
            code: "unknown_host".into(),
            message: format!("未找到主机 `{trimmed}`；可运行 `latte-continue hosts` 查看可用设备"),
        }),
        _ => Err(QueryResult::Error {
            code: "ambiguous_host".into(),
            message: format!(
                "主机名称 `{trimmed}` 匹配多个设备，请改用明确的 host_id（运行 `latte-continue hosts` 查看）"
            ),
        }),
    }
}

const MAX_REVERSE_CONTEXT_FRAME_BYTES: usize = 256 * 1024;
const INITIAL_REVERSE_BODY_CAP_BYTES: usize = 108 * 1024;

fn classify_context_rpc_error(message: &str, fallback_code: &str) -> String {
    if message.contains("authorization_invalidated_path_changed") {
        "authorization_invalidated_path_changed".into()
    } else if message.contains("authorization_denied") {
        "authorization_denied".into()
    } else if message.contains("ambiguous_project") {
        "ambiguous_project".into()
    } else {
        fallback_code.into()
    }
}

fn rebuild_envelope_with_body(existing_envelope: &str, body: &str) -> String {
    let safe_body = body
        .replace("</continue-context", "&lt;/continue-context")
        .replace("<continue-context", "&lt;continue-context");
    if let Some(header_end) = existing_envelope.find('>')
        && existing_envelope.starts_with("<continue-context")
    {
        let header = &existing_envelope[..=header_end];
        format!("{header}\n{safe_body}\n</continue-context>")
    } else {
        format!("<continue-context>\n{safe_body}\n</continue-context>")
    }
}

fn truncate_utf8_at(text: &mut String, max_bytes: usize) -> bool {
    if text.len() <= max_bytes {
        return false;
    }
    let mut cut = max_bytes;
    while cut > 0 && !text.is_char_boundary(cut) {
        cut -= 1;
    }
    text.truncate(cut);
    true
}

fn bound_reverse_context_detail(
    mut detail: Box<ContextItemDetail>,
    base_offset: Option<u32>,
) -> Box<ContextItemDetail> {
    let mut did_truncate = truncate_utf8_at(&mut detail.body, INITIAL_REVERSE_BODY_CAP_BYTES);
    if did_truncate || detail.envelope.len() > INITIAL_REVERSE_BODY_CAP_BYTES + 4096 {
        detail.envelope = rebuild_envelope_with_body(&detail.envelope, &detail.body);
    }
    while serde_json::to_vec(&QueryResult::ContextItem {
        detail: detail.clone(),
    })
    .map(|b| b.len() > MAX_REVERSE_CONTEXT_FRAME_BYTES)
    .unwrap_or(false)
        && detail.body.len() > 512
    {
        let next_cap = (detail.body.len() * 3) / 4;
        did_truncate |= truncate_utf8_at(&mut detail.body, next_cap);
        detail.envelope = rebuild_envelope_with_body(&detail.envelope, &detail.body);
    }
    if did_truncate {
        detail.truncated = true;
        detail.next_offset = Some(
            base_offset
                .unwrap_or(0)
                .saturating_add(detail.body.len() as u32),
        );
    }
    detail
}

fn slugify_project_segment(raw: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if (ch == '_' || ch == '-' || ch == '.' || ch.is_whitespace())
            && !slug.is_empty()
            && !prev_dash
        {
            slug.push('-');
            prev_dash = true;
        }
    }
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        let mut hasher = Sha256::new();
        hasher.update(raw.as_bytes());
        let digest = hasher.finalize();
        format!(
            "p-{:02x}{:02x}{:02x}{:02x}",
            digest[0], digest[1], digest[2], digest[3]
        )
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn project_matches_selector(p: &continue_protocol::Project, selector: &str) -> bool {
    if p.id == selector {
        return true;
    }
    let slug = slugify_project_segment(&p.name);
    let short_id = &p.id[..p.id.len().min(8)];
    let canonical = format!("{slug}-{short_id}");
    selector.eq_ignore_ascii_case(&canonical)
        || (!slug.is_empty() && selector.eq_ignore_ascii_case(&slug))
}

async fn resolve_target_project_id_from_uri(
    client: &Arc<Mutex<Client>>,
    uri: &str,
) -> std::result::Result<String, QueryResult> {
    let Some(proj_sel) = uri
        .trim()
        .strip_prefix("ctx://")
        .and_then(|rest| rest.split('/').nth(1))
        .filter(|s| !s.is_empty())
    else {
        return Err(QueryResult::Error {
            code: "authorization_denied".into(),
            message: "authorization_denied: 跨主机上下文 URI 缺少目标项目标识".into(),
        });
    };
    let projects = match host_rpc(client, Request::Projects).await {
        Ok(Response::Projects { projects }) => projects,
        Ok(Response::Error { code, message }) => return Err(QueryResult::Error { code, message }),
        Ok(_) => {
            return Err(QueryResult::Error {
                code: "protocol_mismatch".into(),
                message: "目标主机返回了不兼容的项目列表响应".into(),
            });
        }
        Err(message) => {
            return Err(QueryResult::Error {
                code: "host_offline".into(),
                message,
            });
        }
    };
    // For persisted non-doc items (`/note/` and `/session/`), resolve the authoritative owning
    // `project_id` (`scope_id` / `origin_project_id`) stored on the target host BEFORE consulting
    // mutable project display names so project renames and name collisions never misroute ACL checks.
    if (uri.contains("/note/") || uri.contains("/session/"))
        && let Ok(Response::ContextItem { detail }) = host_rpc(
            client,
            Request::ContextRead {
                uri: uri.trim().to_owned(),
                project_id: None,
                session_id: None,
                section: None,
                offset: Some(0),
                full_body: Some(false),
                peer_caller: None,
            },
        )
        .await
    {
        let persisted_pid = if detail.item.scope_kind == ContextScopeKind::Project
            && !detail.item.scope_id.trim().is_empty()
        {
            Some(detail.item.scope_id)
        } else {
            detail
                .item
                .origin_project_id
                .filter(|s| !s.trim().is_empty())
        };
        if let Some(pid) = persisted_pid {
            if projects.iter().any(|p| p.id == pid) {
                return Ok(pid);
            }
            return Err(QueryResult::Error {
                code: "authorization_denied".into(),
                message: "authorization_denied: 目标上下文条目所属项目不存在或已移除".into(),
            });
        }
    }
    if let Some(exact) = projects.iter().find(|p| {
        p.id == proj_sel || {
            let slug = slugify_project_segment(&p.name);
            let short_id = &p.id[..p.id.len().min(8)];
            proj_sel.eq_ignore_ascii_case(&format!("{slug}-{short_id}"))
        }
    }) {
        return Ok(exact.id.clone());
    }
    let bare: Vec<_> = projects
        .iter()
        .filter(|p| project_matches_selector(p, proj_sel))
        .collect();
    match bare.as_slice() {
        [single] => Ok(single.id.clone()),
        [] => Err(QueryResult::Error {
            code: "authorization_denied".into(),
            message: format!("authorization_denied: 目标主机不存在可见项目 `{proj_sel}`"),
        }),
        _ => Err(QueryResult::Error {
            code: "ambiguous_project".into(),
            message: format!(
                "ambiguous_project: 目标项目标识 `{proj_sel}` 匹配多个项目，请使用 `<slug>-<id8>`"
            ),
        }),
    }
}

async fn hub_verify_context_caller(
    hosts: &[PeerHostDescriptor],
    origin_host_id: &str,
    caller: &mut ContextPeerGrantCaller,
    target_host_id: Option<String>,
    target_project_id: Option<String>,
    require_target_host_grant: bool,
) -> std::result::Result<(), QueryResult> {
    caller.origin_host_id = origin_host_id.to_owned();
    caller.allowed_global_connectors.clear();
    caller.expected_target_path_fingerprint = None;
    caller.authorized_target_project_id = None;

    let local_desc = resolve_target(hosts, origin_host_id, "local")?;
    let Some(local_client) = &local_desc.client else {
        return Err(QueryResult::Error {
            code: "host_offline".into(),
            message: "桌面端控制中心当前离线，无法校验跨主机上下文授权".into(),
        });
    };

    let verify_req = || Request::ContextHubVerifyAccess {
        origin_host_id: origin_host_id.to_owned(),
        origin_project_id: caller.origin_project_id.clone(),
        origin_path_fingerprint: caller.origin_path_fingerprint.clone(),
        target_host_id: target_host_id.clone(),
        target_project_id: target_project_id.clone(),
    };

    let mut verify_resp = host_rpc(local_client, verify_req()).await;

    // First-use bootstrap: if a brand-new SSH project has not yet been visited in `ContextPage`
    // (`project_policy_registered == false`), fetch its verified live `ProjectContextConfig` once
    // from `origin_host_id` and register it on Desktop `"local"` Hub. Once registered, `"local"`
    // owns the authoritative policy (never overwritten by remote claims).
    if origin_host_id != "local"
        && !caller.origin_project_id.trim().is_empty()
        && !caller.origin_path_fingerprint.trim().is_empty()
        && matches!(
            verify_resp,
            Ok(Response::ContextHubAccess {
                project_policy_registered: false,
                ..
            })
        )
        && let Ok(origin_desc) = resolve_target(hosts, origin_host_id, origin_host_id)
        && let Some(origin_client) = &origin_desc.client
        && let Ok(Response::ContextCatalog {
            project_config: Some(cfg),
            ..
        }) = host_rpc(
            origin_client,
            Request::ContextCatalog {
                scope: ContextScopeKind::Project,
                project_id: Some(caller.origin_project_id.clone()),
                connector_id: None,
                query: None,
                limit: Some(0),
            },
        )
        .await
        && cfg.project_id == caller.origin_project_id
        && cfg.path_fingerprint == caller.origin_path_fingerprint
        && !cfg.path_changed_reauth_required
        && matches!(
            host_rpc(
                local_client,
                Request::ContextHubSyncProjectPolicy {
                    host_id: origin_host_id.to_owned(),
                    project_id: cfg.project_id,
                    path_fingerprint: cfg.path_fingerprint,
                    inherit_env_defaults: true,
                    enabled_global_connectors: Vec::new(),
                    disabled_global_connectors: Vec::new(),
                    bootstrap_only: true,
                },
            )
            .await,
            Ok(Response::Ok)
        )
    {
        verify_resp = host_rpc(local_client, verify_req()).await;
    }

    match verify_resp {
        Ok(Response::ContextHubAccess {
            allowed_global_connectors,
            expected_target_path_fingerprint,
            authorized_target_project_ids,
            ..
        }) => {
            if require_target_host_grant && authorized_target_project_ids.is_empty() {
                return Err(QueryResult::Error {
                    code: "authorization_denied".into(),
                    message: "authorization_denied: 桌面端未授权当前项目访问目标主机上的任何项目"
                        .into(),
                });
            }
            caller.allowed_global_connectors = allowed_global_connectors;
            caller.expected_target_path_fingerprint = expected_target_path_fingerprint;
            caller.authorized_target_project_id = target_project_id;
            Ok(())
        }
        Ok(Response::Error { code, message }) => Err(QueryResult::Error { code, message }),
        Ok(_) => Err(QueryResult::Error {
            code: "protocol_mismatch".into(),
            message: "桌面端返回了不兼容的授权校验响应".into(),
        }),
        Err(message) => Err(QueryResult::Error {
            code: classify_context_rpc_error(&message, "authorization_denied"),
            message,
        }),
    }
}
/// Bound only mutex contention before entering `Client::request`; cancelling an
/// in-flight framed exchange would leave an unread response frame and permanently
/// mark a shared `Client` transport broken.
async fn host_rpc(client: &Arc<Mutex<Client>>, request: Request) -> Result<Response, String> {
    let mut guard = tokio::time::timeout(Duration::from_secs(6), client.lock())
        .await
        .map_err(|_| "目标主机连接繁忙，请稍后重试".to_owned())?;
    guard.request(request).await.map_err(|e| format!("{e:#}"))
}

/// Shared end-to-end pre-admission budget across Origin -> Desktop -> Target before a
/// side-effecting peer mutation may start execution. Paired with `TimeoutPolicy`, every
/// initiated RPC settles strictly inside `PeerHub::query` (`peer_mutation_wait`) and
/// CLI socket read timeouts (`cli_mutation_timeout`).
pub const PEER_MUTATION_START_BUDGET: Duration =
    Duration::from_secs(continue_protocol::timeout::PEER_MUTATION_START_BUDGET_SECS);

async fn host_rpc_before_deadline(
    client: &Arc<Mutex<Client>>,
    start_deadline: tokio::time::Instant,
    request: Request,
) -> std::result::Result<Response, QueryResult> {
    let Ok(mut guard) = tokio::time::timeout_at(start_deadline, client.lock()).await else {
        return Err(QueryResult::Error {
            code: "peer_timeout".into(),
            message: "目标主机连接繁忙，请求未发送；请稍后重试".into(),
        });
    };
    if tokio::time::Instant::now() >= start_deadline {
        return Err(QueryResult::Error {
            code: "peer_timeout".into(),
            message: "目标主机连接繁忙，请求未发送；请稍后重试".into(),
        });
    }
    guard
        .request(request)
        .await
        .map_err(|e| QueryResult::Error {
            code: "host_offline".into(),
            message: format!("{e:#}"),
        })
}

async fn host_rpc_mutation_before_deadline(
    client: &Arc<Mutex<Client>>,
    start_deadline: tokio::time::Instant,
    build_request: impl FnOnce(u64, u64) -> Request,
) -> std::result::Result<Response, QueryResult> {
    let Ok(mut guard) = tokio::time::timeout_at(start_deadline, client.lock()).await else {
        return Err(QueryResult::Error {
            code: "peer_timeout".into(),
            message: "目标主机连接繁忙，请求未发送；请稍后重试".into(),
        });
    };
    let Some(remaining) = start_deadline
        .checked_duration_since(tokio::time::Instant::now())
        .filter(|d| !d.is_zero())
    else {
        return Err(QueryResult::Error {
            code: "peer_timeout".into(),
            message: "目标主机连接准备超时，请求未发送；请稍后重试".into(),
        });
    };
    let budget_ms = u64::try_from(remaining.as_millis())
        .unwrap_or(u64::MAX)
        .clamp(1, 12_000);
    let sent_offset_ms = guard.elapsed_since_hello_ms();
    guard
        .request(build_request(budget_ms, sent_offset_ms))
        .await
        .map_err(|e| QueryResult::Error {
            code: "host_offline".into(),
            message: format!("{e:#}"),
        })
}

/// Execute a 1-hop peer query across registered host connections.
pub async fn execute_query(
    origin_host_id: &str,
    hosts: Vec<PeerHostDescriptor>,
    query: Query,
) -> QueryResult {
    execute_query_with_budget(origin_host_id, hosts, query, PEER_MUTATION_START_BUDGET).await
}

pub async fn execute_query_with_budget(
    origin_host_id: &str,
    hosts: Vec<PeerHostDescriptor>,
    query: Query,
    mutation_start_budget: Duration,
) -> QueryResult {
    execute_query_with_deadline(
        origin_host_id,
        hosts,
        query,
        tokio::time::Instant::now() + mutation_start_budget,
    )
    .await
}

pub async fn execute_query_with_deadline(
    origin_host_id: &str,
    hosts: Vec<PeerHostDescriptor>,
    query: Query,
    start_deadline: tokio::time::Instant,
) -> QueryResult {
    match query {
        Query::Hosts => QueryResult::Hosts {
            hosts: hosts
                .into_iter()
                .map(|item| PeerHostInfo {
                    connected: item.client.is_some(),
                    is_self: item.host_id == origin_host_id,
                    host_id: item.host_id,
                    host_name: item.host_name,
                })
                .collect(),
        },
        Query::List {
            host_id,
            query,
            limit,
            include_archived,
            session_ids,
        } => {
            let cap = limit.clamp(1, 200);
            let single = host_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all") && *s != "*");
            if let Some(selector) = single {
                let desc = match resolve_target(&hosts, origin_host_id, selector) {
                    Ok(desc) => desc,
                    Err(err) => return err,
                };
                let Some(client) = &desc.client else {
                    return QueryResult::Error {
                        code: "host_offline".into(),
                        message: format!("主机 `{}` ({}) 当前未连接", desc.host_name, desc.host_id),
                    };
                };
                return match host_rpc(
                    client,
                    Request::LocalSessionCatalog {
                        query,
                        limit: Some(cap),
                        include_archived,
                        session_ids,
                    },
                )
                .await
                {
                    Ok(Response::SessionCatalog {
                        mut sessions,
                        warnings,
                    }) => {
                        for item in &mut sessions {
                            stamp_meta(item, &desc.host_id, &desc.host_name);
                        }
                        QueryResult::Sessions { sessions, warnings }
                    }
                    Ok(Response::Error { code, message }) => QueryResult::Error { code, message },
                    Ok(_) => QueryResult::Error {
                        code: "protocol_mismatch".into(),
                        message: "目标主机返回了不兼容的会话目录响应".into(),
                    },
                    Err(message) => QueryResult::Error {
                        code: "host_offline".into(),
                        message,
                    },
                };
            }
            let mut warnings = Vec::new();
            let mut tasks = Vec::new();
            for desc in hosts {
                if let Some(client) = desc.client.clone() {
                    let q = query.clone();
                    let sids = session_ids.clone();
                    tasks.push(async move {
                        let res = host_rpc(
                            &client,
                            Request::LocalSessionCatalog {
                                query: q,
                                limit: Some(cap),
                                include_archived,
                                session_ids: sids,
                            },
                        )
                        .await;
                        (desc, res)
                    });
                } else {
                    warnings.push(format!(
                        "主机 `{}` ({}) 未连接，已跳过实时检索",
                        desc.host_name, desc.host_id
                    ));
                }
            }
            let mut sessions = Vec::new();
            for (desc, result) in join_all(tasks).await {
                match result {
                    Ok(Response::SessionCatalog {
                        sessions: mut items,
                        warnings: host_warnings,
                    }) => {
                        for item in &mut items {
                            stamp_meta(item, &desc.host_id, &desc.host_name);
                        }
                        sessions.extend(items);
                        warnings.extend(host_warnings);
                    }
                    Ok(Response::Error { message, .. }) | Err(message) => {
                        warnings.push(format!(
                            "主机 `{}` ({}) 读取失败：{message}",
                            desc.host_name, desc.host_id
                        ));
                    }
                    Ok(_) => {
                        warnings.push(format!(
                            "主机 `{}` ({}) 需要升级 Server 以支持跨设备会话检索",
                            desc.host_name, desc.host_id
                        ));
                    }
                }
            }
            sessions.sort_by(|a, b| {
                b.updated_at
                    .total_cmp(&a.updated_at)
                    .then_with(|| b.session_id.cmp(&a.session_id))
            });
            if sessions.len() > cap as usize {
                let total = sessions.len();
                sessions.truncate(cap as usize);
                warnings.push(format!(
                    "跨设备已授权对话共匹配 {total} 条，当前按最近更新时间展示前 {cap} 条；可通过 --host 或 --query 缩小范围"
                ));
            }
            QueryResult::Sessions { sessions, warnings }
        }
        Query::Search {
            host_id,
            session_id,
            session_ids,
            query,
            limit,
        } => {
            let cap = limit.clamp(1, 100);
            let single = host_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all") && *s != "*");
            if let Some(selector) = single {
                let desc = match resolve_target(&hosts, origin_host_id, selector) {
                    Ok(desc) => desc,
                    Err(err) => return err,
                };
                let Some(client) = &desc.client else {
                    return QueryResult::Error {
                        code: "host_offline".into(),
                        message: format!("主机 `{}` ({}) 当前未连接", desc.host_name, desc.host_id),
                    };
                };
                return match host_rpc(
                    client,
                    Request::LocalSessionSearch {
                        query,
                        session_id,
                        session_ids,
                        limit: Some(cap),
                    },
                )
                .await
                {
                    Ok(Response::SessionSearch { mut hits, warnings }) => {
                        for hit in &mut hits {
                            stamp_meta(&mut hit.meta, &desc.host_id, &desc.host_name);
                        }
                        QueryResult::Search { hits, warnings }
                    }
                    Ok(Response::Error { code, message }) => QueryResult::Error { code, message },
                    Ok(_) => QueryResult::Error {
                        code: "protocol_mismatch".into(),
                        message: "目标主机返回了不兼容的会话搜索响应".into(),
                    },
                    Err(message) => QueryResult::Error {
                        code: "host_offline".into(),
                        message,
                    },
                };
            }
            let mut warnings = Vec::new();
            let mut tasks = Vec::new();
            for desc in hosts {
                if let Some(client) = desc.client.clone() {
                    let q = query.clone();
                    let sid = session_id.clone();
                    let sids = session_ids.clone();
                    tasks.push(async move {
                        let res = host_rpc(
                            &client,
                            Request::LocalSessionSearch {
                                query: q,
                                session_id: sid,
                                session_ids: sids,
                                limit: Some(cap),
                            },
                        )
                        .await;
                        (desc, res)
                    });
                } else {
                    warnings.push(format!(
                        "主机 `{}` ({}) 未连接，已跳过实时搜索",
                        desc.host_name, desc.host_id
                    ));
                }
            }
            let mut hits: Vec<SessionSearchHit> = Vec::new();
            for (desc, result) in join_all(tasks).await {
                match result {
                    Ok(Response::SessionSearch {
                        hits: mut items,
                        warnings: host_warnings,
                    }) => {
                        for hit in &mut items {
                            stamp_meta(&mut hit.meta, &desc.host_id, &desc.host_name);
                        }
                        hits.extend(items);
                        warnings.extend(host_warnings);
                    }
                    Ok(Response::Error { message, .. }) | Err(message) => {
                        warnings.push(format!(
                            "主机 `{}` ({}) 搜索失败：{message}",
                            desc.host_name, desc.host_id
                        ));
                    }
                    Ok(_) => {
                        warnings.push(format!(
                            "主机 `{}` ({}) 需要升级 Server 以支持跨设备会话搜索",
                            desc.host_name, desc.host_id
                        ));
                    }
                }
            }
            hits.sort_by(|a, b| {
                b.meta
                    .updated_at
                    .total_cmp(&a.meta.updated_at)
                    .then_with(|| b.meta.session_id.cmp(&a.meta.session_id))
            });
            if hits.len() > cap as usize {
                hits.truncate(cap as usize);
                warnings.push(format!(
                    "跨设备搜索命中已达单次上限（{cap} 条），结果未完整展示；可提高 --limit 或指定 --session <REF>"
                ));
            }
            QueryResult::Search { hits, warnings }
        }
        Query::Overview {
            host_id,
            session_id,
            turn_offset,
            turn_limit,
        } => {
            let desc = match resolve_target(&hosts, origin_host_id, &host_id) {
                Ok(desc) => desc,
                Err(err) => return err,
            };
            let Some(client) = &desc.client else {
                return QueryResult::Error {
                    code: "host_offline".into(),
                    message: format!("主机 `{}` ({}) 当前未连接", desc.host_name, desc.host_id),
                };
            };
            match host_rpc(
                client,
                Request::LocalSessionOverview {
                    session_id,
                    turn_offset,
                    turn_limit,
                },
            )
            .await
            {
                Ok(Response::SessionOverview { mut overview }) => {
                    stamp_meta(&mut overview.meta, &desc.host_id, &desc.host_name);
                    QueryResult::Overview { overview }
                }
                Ok(Response::Error { code, message }) => QueryResult::Error { code, message },
                Ok(_) => QueryResult::Error {
                    code: "protocol_mismatch".into(),
                    message: "目标主机返回了不兼容的会话概览响应".into(),
                },
                Err(message) => QueryResult::Error {
                    code: "host_offline".into(),
                    message,
                },
            }
        }
        Query::Turn {
            host_id,
            session_id,
            turn_index,
        } => {
            let desc = match resolve_target(&hosts, origin_host_id, &host_id) {
                Ok(desc) => desc,
                Err(err) => return err,
            };
            let Some(client) = &desc.client else {
                return QueryResult::Error {
                    code: "host_offline".into(),
                    message: format!("主机 `{}` ({}) 当前未连接", desc.host_name, desc.host_id),
                };
            };
            match host_rpc(
                client,
                Request::LocalSessionTurnDetail {
                    session_id,
                    turn_index,
                },
            )
            .await
            {
                Ok(Response::SessionTurnDetail { mut turn }) => {
                    stamp_meta(&mut turn.meta, &desc.host_id, &desc.host_name);
                    QueryResult::Turn { turn }
                }
                Ok(Response::Error { code, message }) => QueryResult::Error { code, message },
                Ok(_) => QueryResult::Error {
                    code: "protocol_mismatch".into(),
                    message: "目标主机返回了不兼容的轮次详情响应".into(),
                },
                Err(message) => QueryResult::Error {
                    code: "host_offline".into(),
                    message,
                },
            }
        }
        Query::Snapshot {
            host_id,
            session_id,
        } => {
            let desc = match resolve_target(&hosts, origin_host_id, &host_id) {
                Ok(desc) => desc,
                Err(err) => return err,
            };
            let Some(client) = &desc.client else {
                return QueryResult::Error {
                    code: "host_offline".into(),
                    message: format!("主机 `{}` ({}) 当前未连接", desc.host_name, desc.host_id),
                };
            };
            match host_rpc(client, Request::LocalSessionSnapshot { session_id }).await {
                Ok(Response::SessionSnapshot { mut snapshot }) => {
                    stamp_meta(&mut snapshot.meta, &desc.host_id, &desc.host_name);
                    for turn in &mut snapshot.turns {
                        stamp_meta(&mut turn.meta, &desc.host_id, &desc.host_name);
                    }
                    QueryResult::Snapshot { snapshot }
                }
                Ok(Response::Error { code, message }) => QueryResult::Error { code, message },
                Ok(_) => QueryResult::Error {
                    code: "protocol_mismatch".into(),
                    message: "目标主机返回了不兼容的会话快照响应".into(),
                },
                Err(message) => QueryResult::Error {
                    code: "host_offline".into(),
                    message,
                },
            }
        }
        Query::Status {
            host_id,
            session_id,
        } => {
            let desc = match resolve_target(&hosts, origin_host_id, &host_id) {
                Ok(desc) => desc,
                Err(err) => return err,
            };
            let Some(client) = &desc.client else {
                return QueryResult::Error {
                    code: "host_offline".into(),
                    message: format!("主机 `{}` ({}) 当前未连接", desc.host_name, desc.host_id),
                };
            };
            match host_rpc(client, Request::LocalSessionLiveStatus { session_id }).await {
                Ok(Response::SessionLiveStatus { mut status }) => {
                    stamp_meta(&mut status.meta, &desc.host_id, &desc.host_name);
                    QueryResult::Status { status }
                }
                Ok(Response::Error { code, message }) => QueryResult::Error { code, message },
                Ok(_) => QueryResult::Error {
                    code: "protocol_mismatch".into(),
                    message: "目标主机返回了不兼容的会话状态响应".into(),
                },
                Err(message) => QueryResult::Error {
                    code: "host_offline".into(),
                    message,
                },
            }
        }
        Query::DeliverNotice {
            host_id,
            session_id,
            caller,
            text,
            notice_id,
        } => {
            let desc = match resolve_target(&hosts, origin_host_id, &host_id) {
                Ok(desc) => desc,
                Err(err) => return err,
            };
            let Some(client) = &desc.client else {
                return QueryResult::Error {
                    code: "host_offline".into(),
                    message: format!("主机 `{}` ({}) 当前未连接", desc.host_name, desc.host_id),
                };
            };
            match host_rpc_mutation_before_deadline(
                client,
                start_deadline,
                |budget_ms, sent_offset_ms| Request::DeliverPeerSessionNotice {
                    session_id,
                    caller,
                    text,
                    notice_id,
                    start_budget_ms: Some(budget_ms),
                    sent_offset_ms: Some(sent_offset_ms),
                },
            )
            .await
            {
                Ok(Response::PeerSessionDelivered { mut outcome }) => {
                    outcome.target_host_id.clone_from(&desc.host_id);
                    QueryResult::Delivered { outcome }
                }
                Ok(Response::Error { code, message }) => QueryResult::Error { code, message },
                Ok(_) => QueryResult::Error {
                    code: "protocol_mismatch".into(),
                    message: "目标主机返回了不兼容的事件投递响应".into(),
                },
                Err(err) => err,
            }
        }
        Query::DeliverMessage {
            host_id,
            session_id,
            request_id,
            caller,
            text,
        } => {
            let desc = match resolve_target(&hosts, origin_host_id, &host_id) {
                Ok(desc) => desc,
                Err(err) => return err,
            };
            let Some(client) = &desc.client else {
                return QueryResult::Error {
                    code: "host_offline".into(),
                    message: format!("主机 `{}` ({}) 当前未连接", desc.host_name, desc.host_id),
                };
            };
            let provider = if let Some(resolver) = &desc.launch_config {
                let target_session = match host_rpc_before_deadline(
                    client,
                    start_deadline,
                    Request::Session {
                        session_id: session_id.clone(),
                    },
                )
                .await
                {
                    Ok(Response::Session { session }) => {
                        if session.id != session_id {
                            return QueryResult::Error {
                                code: "protocol_mismatch".into(),
                                message: "目标主机返回的会话 ID 与请求不一致".into(),
                            };
                        }
                        crate::SessionLaunchTarget::from_session(&session)
                    }
                    Ok(Response::Error { code, message }) => {
                        return QueryResult::Error { code, message };
                    }
                    Ok(_) => {
                        return QueryResult::Error {
                            code: "protocol_mismatch".into(),
                            message: "目标主机会话读取响应异常".into(),
                        };
                    }
                    Err(err) => return err,
                };
                if tokio::time::Instant::now() >= start_deadline {
                    return QueryResult::Error {
                        code: "peer_timeout".into(),
                        message: "目标主机准备超时，消息未发送；请稍后重试".into(),
                    };
                }
                match tokio::time::timeout_at(start_deadline, resolver(target_session)).await {
                    Ok(Ok(cfg)) => Some(cfg),
                    Ok(Err(message)) => {
                        return QueryResult::Error {
                            code: "provider_error".into(),
                            message,
                        };
                    }
                    Err(_) => {
                        return QueryResult::Error {
                            code: "peer_timeout".into(),
                            message: "目标主机解析 Provider 配置超时，消息未发送；请稍后重试"
                                .into(),
                        };
                    }
                }
            } else {
                Some(TurnProvider::Cli)
            };
            match host_rpc_mutation_before_deadline(
                client,
                start_deadline,
                |budget_ms, sent_offset_ms| Request::DeliverPeerSessionMessage {
                    session_id,
                    request_id,
                    caller,
                    text,
                    provider,
                    start_budget_ms: Some(budget_ms),
                    sent_offset_ms: Some(sent_offset_ms),
                },
            )
            .await
            {
                Ok(Response::PeerSessionDelivered { mut outcome }) => {
                    outcome.target_host_id.clone_from(&desc.host_id);
                    QueryResult::Delivered { outcome }
                }
                Ok(Response::Error { code, message }) => QueryResult::Error { code, message },
                Ok(_) => QueryResult::Error {
                    code: "protocol_mismatch".into(),
                    message: "目标主机返回了不兼容的消息投递响应".into(),
                },
                Err(err) => err,
            }
        }
        Query::Watch {
            host_id,
            session_id,
            caller,
            mode,
            note,
        } => {
            let desc = match resolve_target(&hosts, origin_host_id, &host_id) {
                Ok(desc) => desc,
                Err(err) => return err,
            };
            let Some(client) = &desc.client else {
                return QueryResult::Error {
                    code: "host_offline".into(),
                    message: format!("主机 `{}` ({}) 当前未连接", desc.host_name, desc.host_id),
                };
            };
            match host_rpc_mutation_before_deadline(
                client,
                start_deadline,
                |budget_ms, sent_offset_ms| Request::WatchPeerSession {
                    session_id,
                    caller,
                    mode,
                    note,
                    start_budget_ms: Some(budget_ms),
                    sent_offset_ms: Some(sent_offset_ms),
                },
            )
            .await
            {
                Ok(Response::PeerSessionWatched { mut outcome }) => {
                    outcome.target_host_id.clone_from(&desc.host_id);
                    QueryResult::Watched { outcome }
                }
                Ok(Response::Error { code, message }) => QueryResult::Error { code, message },
                Ok(_) => QueryResult::Error {
                    code: "protocol_mismatch".into(),
                    message: "目标主机返回了不兼容的完成订阅响应".into(),
                },
                Err(err) => err,
            }
        }
        Query::ResolveLaunchConfig {
            host_id,
            agent,
            provider_selection,
            session_id,
            provider_name,
            is_new_session,
        } => {
            // Security invariant: reverse credential resolution is strictly bound to the
            // authenticated connection's `origin_host_id`. Never trust `host_id` from the
            // remote peer to select another host's credential resolver.
            let requested = host_id.trim();
            if !requested.is_empty()
                && !requested.eq_ignore_ascii_case("self")
                && requested != origin_host_id
            {
                return QueryResult::Error {
                    code: "forbidden".into(),
                    message: format!(
                        "跨主机凭据解析被拒绝：来源主机 `{origin_host_id}` 无权请求主机 `{requested}` 的 Provider 凭据"
                    ),
                };
            }
            if origin_host_id != "local"
                && !is_new_session
                && session_id
                    .as_deref()
                    .map(str::trim)
                    .is_none_or(str::is_empty)
                && matches!(
                    provider_selection,
                    continue_protocol::ProviderSelection::Provider { .. }
                )
            {
                return QueryResult::Error {
                    code: "forbidden".into(),
                    message: "远端主机解析 App Provider 凭据必须绑定具体会话".into(),
                };
            }
            let Some(desc) = hosts.iter().find(|h| h.host_id == origin_host_id) else {
                return QueryResult::Error {
                    code: "host_not_found".into(),
                    message: format!("未找到来源主机 `{origin_host_id}` 的凭据上下文"),
                };
            };
            let Some(resolver) = &desc.launch_config else {
                return QueryResult::Error {
                    code: "provider_unavailable".into(),
                    message: "当前客户端未注册 Provider 快照解析器".into(),
                };
            };
            match resolver(crate::SessionLaunchTarget {
                session_id,
                agent,
                provider_selection: Some(provider_selection),
                provider_name,
                is_new_session,
            })
            .await
            {
                Ok(provider) => QueryResult::LaunchConfig { provider },
                Err(message) => QueryResult::Error {
                    code: "provider_unavailable".into(),
                    message,
                },
            }
        }
        Query::ContextPeers { mut caller, peers } => {
            let _ =
                hub_verify_context_caller(&hosts, origin_host_id, &mut caller, None, None, false)
                    .await;
            let host_infos: Vec<PeerHostInfo> = hosts
                .iter()
                .map(|item| PeerHostInfo {
                    connected: item.client.is_some(),
                    is_self: item.host_id == origin_host_id,
                    host_id: item.host_id.clone(),
                    host_name: item.host_name.clone(),
                })
                .collect();

            let mut global_connectors = Vec::new();
            if !caller.allowed_global_connectors.is_empty()
                && let Ok(local_desc) = resolve_target(&hosts, origin_host_id, "local")
                && let Some(client) = &local_desc.client
                && let Ok(Response::ContextCatalog { connectors, .. }) = host_rpc(
                    client,
                    Request::ContextCatalog {
                        scope: ContextScopeKind::Global,
                        project_id: None,
                        connector_id: None,
                        query: None,
                        limit: Some(0),
                    },
                )
                .await
            {
                global_connectors = connectors
                    .into_iter()
                    .filter(|c| c.enabled && caller.allowed_global_connectors.contains(&c.id))
                    .collect();
            }

            let local_hub_client = resolve_target(&hosts, origin_host_id, "local")
                .ok()
                .and_then(|d| d.client.clone());
            let origin_id = origin_host_id.to_owned();
            let origin_pid = caller.origin_project_id.clone();
            let origin_fp = caller.origin_path_fingerprint.clone();
            let hosts_ref = &hosts;

            let checked_peers = join_all(peers.into_iter().map(|mut link| {
                let hub_client = local_hub_client.clone();
                let oid = origin_id.clone();
                let opid = origin_pid.clone();
                let ofp = origin_fp.clone();
                async move {
                    if !link.valid {
                        return link;
                    }
                    // Verify Hub grant is active and origin path fingerprint matches.
                    if link.peer_host_id != oid
                        && let Some(hc) = &hub_client
                    {
                        match host_rpc(
                            hc,
                            Request::ContextHubVerifyAccess {
                                origin_host_id: oid.clone(),
                                origin_project_id: opid,
                                origin_path_fingerprint: ofp,
                                target_host_id: Some(link.peer_host_id.clone()),
                                target_project_id: Some(link.peer_project_id.clone()),
                            },
                        )
                        .await
                        {
                            Ok(Response::ContextHubAccess {
                                expected_target_path_fingerprint: Some(hub_fp),
                                ..
                            }) => {
                                if hub_fp != link.peer_path_fingerprint {
                                    link.valid = false;
                                    link.invalidation_reason = Some(
                                        "authorization_invalidated_path_changed: 关联项目路径指纹与桌面端授权记录不一致，请重新确认关联"
                                            .into(),
                                    );
                                    return link;
                                }
                            }
                            Ok(Response::Error { message, .. }) | Err(message) => {
                                link.valid = false;
                                link.invalidation_reason = Some(message);
                                return link;
                            }
                            _ => {
                                link.valid = false;
                                link.invalidation_reason = Some(
                                    "authorization_denied: 桌面端未记录此跨主机关联授权".into(),
                                );
                                return link;
                            }
                        }
                    }

                    let Ok(desc) = resolve_target(hosts_ref, &oid, &link.peer_host_id) else {
                        return link;
                    };
                    let Some(client) = &desc.client else {
                        return link;
                    };
                    match host_rpc(
                        client,
                        Request::ContextCatalog {
                            scope: ContextScopeKind::Project,
                            project_id: Some(link.peer_project_id.clone()),
                            connector_id: None,
                            query: None,
                            limit: Some(0),
                        },
                    )
                    .await
                    {
                        Ok(Response::ContextCatalog {
                            project_config: Some(cfg),
                            ..
                        }) if cfg.path_fingerprint != link.peer_path_fingerprint => {
                            link.valid = false;
                            link.invalidation_reason = Some(
                                "authorization_invalidated_path_changed: 目标主机项目目录已变更，请重新确认关联授权"
                                    .into(),
                            );
                        }
                        Ok(Response::ContextCatalog {
                            project_config: None,
                            ..
                        }) => {
                            link.valid = false;
                            link.invalidation_reason = Some(
                                "authorization_denied: 目标主机项目不存在或已被移除".into(),
                            );
                        }
                        Ok(Response::Error { message, .. }) | Err(message)
                            if message.contains("project_not_found")
                                || message.contains("未找到可见项目") =>
                        {
                            link.valid = false;
                            link.invalidation_reason = Some(
                                "authorization_denied: 目标主机项目已被移除或隐藏".into(),
                            );
                        }
                        _ => {}
                    }
                    link
                }
            }))
            .await;

            QueryResult::ContextPeers {
                hosts: host_infos,
                global_connectors,
                peers: checked_peers,
            }
        }
        Query::ContextSearch {
            target_host_id,
            target_project_id,
            include_global,
            query,
            kind,
            limit,
            mut caller,
        } => {
            let cap = limit.clamp(1, 100);
            let selector = if include_global && target_host_id.is_none() {
                "local"
            } else {
                target_host_id.as_deref().unwrap_or("local")
            };
            let desc = match resolve_target(&hosts, origin_host_id, selector) {
                Ok(d) => d,
                Err(err) => return err,
            };
            let (verify_th, verify_tp) = if include_global && target_project_id.is_none() {
                (None, None)
            } else {
                let Some(tpid) = target_project_id.clone().filter(|s| !s.is_empty()) else {
                    return QueryResult::Error {
                        code: "authorization_denied".into(),
                        message: "authorization_denied: 跨主机检索必须指定已授权的目标项目".into(),
                    };
                };
                (Some(desc.host_id.clone()), Some(tpid))
            };
            if let Err(err) = hub_verify_context_caller(
                &hosts,
                origin_host_id,
                &mut caller,
                verify_th,
                verify_tp,
                false,
            )
            .await
            {
                return err;
            }
            if include_global && caller.allowed_global_connectors.is_empty() {
                return QueryResult::ContextSearch {
                    items: Vec::new(),
                    warnings: Vec::new(),
                };
            }
            let Some(client) = &desc.client else {
                return QueryResult::Error {
                    code: "host_offline".into(),
                    message: format!("主机 `{}` ({}) 当前未连接", desc.host_name, desc.host_id),
                };
            };
            match host_rpc(
                client,
                Request::ContextSearch {
                    query,
                    scope: include_global.then(|| "global".into()),
                    project_id: target_project_id,
                    session_id: None,
                    connector_id: None,
                    kind,
                    limit: Some(cap),
                    peer_caller: Some(caller),
                },
            )
            .await
            {
                Ok(Response::ContextSearchResults {
                    mut items,
                    warnings,
                }) => {
                    // Enforce 256 KiB reverse response cap per RFC §6.2.
                    while items.len() > 1
                        && serde_json::to_vec(&items)
                            .map(|b| b.len() > MAX_REVERSE_CONTEXT_FRAME_BYTES)
                            .unwrap_or(false)
                    {
                        items.pop();
                    }
                    QueryResult::ContextSearch { items, warnings }
                }
                Ok(Response::Error { code, message }) => QueryResult::Error { code, message },
                Ok(_) => QueryResult::Error {
                    code: "protocol_mismatch".into(),
                    message: "目标主机返回了不兼容的上下文检索响应".into(),
                },
                Err(message) => QueryResult::Error {
                    code: classify_context_rpc_error(&message, "host_offline"),
                    message,
                },
            }
        }
        Query::ContextRead {
            target_host_id,
            target_project_id,
            uri,
            section,
            offset,
            mut caller,
        } => {
            let is_global_uri = uri.trim().starts_with("ctx://global/");
            let inferred_host = uri
                .strip_prefix("ctx://")
                .and_then(|rest| rest.split('/').next())
                .map(|h| if h == "global" { "local" } else { h });
            let selector = target_host_id
                .as_deref()
                .or(inferred_host)
                .unwrap_or("local");
            let desc = match resolve_target(&hosts, origin_host_id, selector) {
                Ok(d) => d,
                Err(err) => return err,
            };
            let resolved_target_project_id = if is_global_uri {
                None
            } else if let Some(client) = &desc.client {
                let uri_tp = match resolve_target_project_id_from_uri(client, &uri).await {
                    Ok(tp) => tp,
                    Err(err) => return err,
                };
                if let Some(claimed_tp) = target_project_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    && claimed_tp != uri_tp
                {
                    return QueryResult::Error {
                        code: "authorization_denied".into(),
                        message: format!(
                            "authorization_denied: 请求目标项目 `{claimed_tp}` 与 URI 实际归属项目 `{uri_tp}` 不一致"
                        ),
                    };
                }
                Some(uri_tp)
            } else if let Some(tp) = target_project_id.filter(|s| !s.trim().is_empty()) {
                Some(tp)
            } else {
                return QueryResult::Error {
                    code: "host_offline".into(),
                    message: format!("主机 `{}` ({}) 当前未连接", desc.host_name, desc.host_id),
                };
            };
            if let Err(err) = hub_verify_context_caller(
                &hosts,
                origin_host_id,
                &mut caller,
                (!is_global_uri).then(|| desc.host_id.clone()),
                resolved_target_project_id.clone(),
                !is_global_uri,
            )
            .await
            {
                return err;
            }
            let Some(client) = &desc.client else {
                return QueryResult::Error {
                    code: "host_offline".into(),
                    message: format!("主机 `{}` ({}) 当前未连接", desc.host_name, desc.host_id),
                };
            };
            match host_rpc(
                client,
                Request::ContextRead {
                    uri,
                    project_id: resolved_target_project_id,
                    session_id: None,
                    section,
                    offset,
                    full_body: None,
                    peer_caller: Some(caller),
                },
            )
            .await
            {
                Ok(Response::ContextItem { detail }) => QueryResult::ContextItem {
                    detail: bound_reverse_context_detail(detail, offset),
                },
                Ok(Response::Error { code, message }) => QueryResult::Error { code, message },
                Ok(_) => QueryResult::Error {
                    code: "protocol_mismatch".into(),
                    message: "目标主机返回了不兼容的上下文读取响应".into(),
                },
                Err(message) => QueryResult::Error {
                    code: classify_context_rpc_error(&message, "context_read_failed"),
                    message,
                },
            }
        }
        Query::ContextResolve {
            url_or_uri,
            mut caller,
        } => {
            if url_or_uri.trim().is_empty() || url_or_uri.len() > 2048 {
                return QueryResult::Error {
                    code: "invalid_url".into(),
                    message: "待解析链接为空或超过 2 KiB 上限".into(),
                };
            }
            if let Err(err) =
                hub_verify_context_caller(&hosts, origin_host_id, &mut caller, None, None, false)
                    .await
            {
                return err;
            }
            if caller.allowed_global_connectors.is_empty() {
                return QueryResult::Error {
                    code: "authorization_denied".into(),
                    message: "authorization_denied: 当前项目未接入任何桌面端全局连接器".into(),
                };
            }
            let desc = match resolve_target(&hosts, origin_host_id, "local") {
                Ok(d) => d,
                Err(err) => return err,
            };
            let Some(client) = &desc.client else {
                return QueryResult::Error {
                    code: "host_offline".into(),
                    message: "本机全局连接器当前离线".into(),
                };
            };
            match host_rpc(
                client,
                Request::ContextResolveUrl {
                    url_or_uri,
                    project_id: None,
                    session_id: None,
                    connector_id: None,
                    peer_caller: Some(caller),
                },
            )
            .await
            {
                Ok(Response::ContextItem { detail }) => QueryResult::ContextItem {
                    detail: bound_reverse_context_detail(detail, None),
                },
                Ok(Response::Error { code, message }) => QueryResult::Error { code, message },
                Ok(_) => QueryResult::Error {
                    code: "protocol_mismatch".into(),
                    message: "本机连接器返回了不兼容的解析响应".into(),
                },
                Err(message) => QueryResult::Error {
                    code: classify_context_rpc_error(&message, "resolve_failed"),
                    message,
                },
            }
        }
    }
}

/// Convenience in-memory multi-host router for standalone tests and headless bridges.
#[derive(Clone, Default)]
pub struct StaticPeerHub {
    hosts: Arc<std::sync::RwLock<Vec<PeerHostDescriptor>>>,
}

impl StaticPeerHub {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn upsert(&self, descriptor: PeerHostDescriptor) {
        let mut guard = self.hosts.write().expect("peer hub lock");
        if let Some(existing) = guard
            .iter_mut()
            .find(|item| item.host_id == descriptor.host_id)
        {
            *existing = descriptor;
        } else {
            guard.push(descriptor);
        }
    }

    pub fn set_offline(&self, host_id: &str) {
        let mut guard = self.hosts.write().expect("peer hub lock");
        if let Some(existing) = guard.iter_mut().find(|item| item.host_id == host_id) {
            existing.client = None;
        }
    }

    pub fn handler_for(&self, origin_host_id: String) -> crate::PeerHandler {
        let hub = self.clone();
        Arc::new(move |envelope| -> BoxFuture<'static, QueryResult> {
            let snapshot = hub.hosts.read().expect("peer hub lock").clone();
            let origin = origin_host_id.clone();
            Box::pin(async move {
                execute_query_with_deadline(
                    &origin,
                    snapshot,
                    envelope.query,
                    envelope.start_deadline,
                )
                .await
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use continue_protocol::ProviderSelection;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[tokio::test]
    async fn resolve_launch_config_rejects_cross_host_without_invoking_resolver() {
        let local_called = Arc::new(AtomicBool::new(false));
        let ssh_b_called = Arc::new(AtomicBool::new(false));
        let local_flag = Arc::clone(&local_called);
        let ssh_b_flag = Arc::clone(&ssh_b_called);

        let hosts = vec![
            PeerHostDescriptor {
                host_id: "local".into(),
                host_name: "本机".into(),
                client: None,
                launch_config: Some(Arc::new(move |_| {
                    local_flag.store(true, Ordering::SeqCst);
                    Box::pin(async { Ok(TurnProvider::Cli) })
                })),
            },
            PeerHostDescriptor {
                host_id: "ssh-a".into(),
                host_name: "SSH A".into(),
                client: None,
                launch_config: Some(Arc::new(|_| Box::pin(async { Ok(TurnProvider::Cli) }))),
            },
            PeerHostDescriptor {
                host_id: "ssh-b".into(),
                host_name: "SSH B".into(),
                client: None,
                launch_config: Some(Arc::new(move |_| {
                    ssh_b_flag.store(true, Ordering::SeqCst);
                    Box::pin(async { Ok(TurnProvider::Cli) })
                })),
            },
        ];

        for bad_host in ["local", "本机", "ssh-b", "SSH B"] {
            let result = execute_query(
                "ssh-a",
                hosts.clone(),
                Query::ResolveLaunchConfig {
                    host_id: bad_host.into(),
                    agent: "claude".into(),
                    provider_selection: ProviderSelection::Provider {
                        provider_id: "p1".into(),
                    },
                    session_id: Some("sess-1".into()),
                    provider_name: None,
                    is_new_session: false,
                },
            )
            .await;
            assert!(
                matches!(result, QueryResult::Error { ref code, .. } if code == "forbidden"),
                "expected forbidden for cross-host {bad_host}, got {result:?}"
            );
        }
        assert!(
            !local_called.load(Ordering::SeqCst),
            "local resolver must never be invoked for an SSH origin"
        );
        assert!(
            !ssh_b_called.load(Ordering::SeqCst),
            "ssh-b resolver must never be invoked for ssh-a origin"
        );
    }

    #[tokio::test]
    async fn resolve_launch_config_rejects_remote_sessionless_provider() {
        let called = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&called);
        let hosts = vec![PeerHostDescriptor {
            host_id: "ssh-a".into(),
            host_name: "SSH A".into(),
            client: None,
            launch_config: Some(Arc::new(move |_| {
                flag.store(true, Ordering::SeqCst);
                Box::pin(async { Ok(TurnProvider::Cli) })
            })),
        }];
        let result = execute_query(
            "ssh-a",
            hosts,
            Query::ResolveLaunchConfig {
                host_id: "ssh-a".into(),
                agent: "claude".into(),
                provider_selection: ProviderSelection::Provider {
                    provider_id: "p1".into(),
                },
                session_id: None,
                provider_name: None,
                is_new_session: false,
            },
        )
        .await;
        assert!(matches!(result, QueryResult::Error { ref code, .. } if code == "forbidden"));
        assert!(!called.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn resolve_launch_config_forwards_session_and_new_flag_for_origin_host() {
        let seen = Arc::new(std::sync::Mutex::new(None));
        let seen_clone = Arc::clone(&seen);
        let hosts = vec![PeerHostDescriptor {
            host_id: "ssh-a".into(),
            host_name: "SSH A".into(),
            client: None,
            launch_config: Some(Arc::new(move |info| {
                *seen_clone.lock().unwrap() = Some(info);
                Box::pin(async { Ok(TurnProvider::Cli) })
            })),
        }];
        let result = execute_query(
            "ssh-a",
            hosts,
            Query::ResolveLaunchConfig {
                host_id: "self".into(),
                agent: "claude".into(),
                provider_selection: ProviderSelection::Provider {
                    provider_id: "p1".into(),
                },
                session_id: Some("sched-sess-1".into()),
                provider_name: Some("My Provider".into()),
                is_new_session: true,
            },
        )
        .await;
        assert!(matches!(result, QueryResult::LaunchConfig { .. }));
        let captured = seen.lock().unwrap().clone().expect("resolver called");
        assert_eq!(captured.session_id.as_deref(), Some("sched-sess-1"));
        assert_eq!(captured.provider_name.as_deref(), Some("My Provider"));
        assert!(captured.is_new_session);
    }
}
