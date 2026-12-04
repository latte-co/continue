//! Hub-side 1-hop router for read-only cross-host session federation.
use crate::Client;
use futures_util::future::{BoxFuture, join_all};
use latte_work_protocol::{
    PeerHostInfo, Request, Response, SessionSearchHit, SessionSummaryItem,
    peer::{Query, QueryResult},
};
use std::{sync::Arc, time::Duration};
use tokio::sync::Mutex;

/// One known host in the peer hub (connected when `client` is `Some`).
#[derive(Clone)]
pub struct PeerHostDescriptor {
    pub host_id: String,
    pub host_name: String,
    pub client: Option<Arc<Mutex<Client>>>,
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

async fn host_rpc(client: &Arc<Mutex<Client>>, request: Request) -> Result<Response, String> {
    tokio::time::timeout(Duration::from_secs(6), async {
        let mut guard = client.lock().await;
        guard.request(request).await.map_err(|e| format!("{e:#}"))
    })
    .await
    .map_err(|_| "目标主机读取超时".to_owned())?
}

/// Execute a 1-hop read-only peer query across registered host connections.
pub async fn execute_query(
    origin_host_id: &str,
    hosts: Vec<PeerHostDescriptor>,
    query: Query,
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
                    tasks.push(async move {
                        let res = host_rpc(
                            &client,
                            Request::LocalSessionCatalog {
                                query: q,
                                limit: Some(cap),
                                include_archived,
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
            sessions.truncate(cap as usize);
            QueryResult::Sessions { sessions, warnings }
        }
        Query::Search {
            host_id,
            session_id,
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
                    tasks.push(async move {
                        let res = host_rpc(
                            &client,
                            Request::LocalSessionSearch {
                                query: q,
                                session_id: sid,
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
            hits.truncate(cap as usize);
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
        Arc::new(move |query| -> BoxFuture<'static, QueryResult> {
            let snapshot = hub.hosts.read().expect("peer hub lock").clone();
            let origin = origin_host_id.clone();
            Box::pin(async move { execute_query(&origin, snapshot, query).await })
        })
    }
}
