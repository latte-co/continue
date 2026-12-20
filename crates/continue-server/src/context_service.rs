//! High-level host context service handlers uniting `ContextStore`, watched project documents,
//! out-of-tree connectors, and full-duplex cross-host reverse `peer::Query` federation.
use crate::{
    Service,
    context_connectors::{
        GlobalReadFilter, ReadLocalContextParams, UpsertUserNoteParams, build_peer_grant_caller,
        effective_project_global_connectors, inspect_project_config_fast, list_connector_summaries,
        read_local_context_uri, redact_item_detail, redact_item_summary, resolve_external_url,
        search_global_plugins, summarize_peer_links_as_items, sync_global_plugins, test_connector,
        upsert_user_note, verify_target_peer_caller,
    },
    context_docs::{
        project_matches_uri_selector, reconcile_project_docs, resolve_unique_project_by_selector,
        save_project_context_config,
    },
    context_store::{
        BUILTIN_NOTES_ID, BUILTIN_PEERS_ID, BindPeerLinkParams, ContextItemQuery, ContextStore,
        HubPeerGrant, HubProjectPolicy, InboundPeerGrant, MAX_STORED_BODY_BYTES,
        canonical_path_fingerprint, derive_repo_key_and_common_git_dir, now_epoch_secs,
    },
    peer_sessions::{self, PeerHub},
    providers::ProviderStore,
    runtime::db,
};
use anyhow::{Context, Result, bail};
use continue_protocol::{
    ContextItemDetail, ContextItemSummary, ContextPeerGrantCaller, ContextPeerLink,
    ContextScopeKind, ContextTrustTier, PeerHostInfo, Project, ProjectContextConfigInput, Response,
    TaskContextMount, TaskContextPatch, TaskContextState,
    peer::{Query as PeerQuery, QueryResult as PeerQueryResult},
};
use std::{
    collections::{BTreeSet, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

#[derive(Clone)]
pub(crate) struct RuntimeContextBridge {
    pub context_store: Arc<ContextStore>,
    pub providers: Arc<Mutex<ProviderStore>>,
    pub peer_hub: PeerHub,
}

static RUNTIME_BRIDGES: OnceLock<Mutex<HashMap<PathBuf, RuntimeContextBridge>>> = OnceLock::new();

pub(crate) fn register_runtime_context_bridge(
    state_dir: &Path,
    context_store: &Arc<ContextStore>,
    providers: &Arc<Mutex<ProviderStore>>,
    peer_hub: &PeerHub,
) {
    let key = state_dir
        .canonicalize()
        .unwrap_or_else(|_| state_dir.to_path_buf());
    let map = RUNTIME_BRIDGES.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut guard) = map.lock() {
        guard.insert(
            key,
            RuntimeContextBridge {
                context_store: context_store.clone(),
                providers: providers.clone(),
                peer_hub: peer_hub.clone(),
            },
        );
    }
}

pub(crate) fn lookup_runtime_context_bridge(state_dir: &Path) -> Option<RuntimeContextBridge> {
    if state_dir.as_os_str().is_empty() {
        return None;
    }
    let key = state_dir
        .canonicalize()
        .unwrap_or_else(|_| state_dir.to_path_buf());
    let map = RUNTIME_BRIDGES.get()?;
    map.lock().ok()?.get(&key).cloned()
}

struct CallerContextPolicy {
    has_project_or_session_scope: bool,
    resolved_project: Option<Project>,
    path_changed_reauth_required: bool,
    allowed_global_connectors: BTreeSet<String>,
    may_query_remote_hub_global: bool,
    global_read_filter: GlobalReadFilter,
}

impl Service {
    fn all_visible_projects(&self) -> Result<Vec<Project>> {
        db(&self.database, |d| d.projects())
    }

    fn find_project(&self, project_id: &str) -> Result<Project> {
        let visible = self.all_visible_projects()?;
        visible
            .into_iter()
            .find(|p| p.id == project_id)
            .with_context(|| format!("project_not_found: 未找到可见项目 `{project_id}`"))
    }

    fn enabled_global_connector_ids(&self) -> Result<BTreeSet<String>> {
        let (conns, _, _) =
            list_connector_summaries(&self.context_store, ContextScopeKind::Global, None)?;
        Ok(conns
            .into_iter()
            .filter(|c| c.enabled)
            .map(|c| c.id)
            .collect())
    }

    /// Unified project & global-connector authorization resolver shared across
    /// `search`, `read`, `resolve`, `peers`, and `stage_context_snapshots`:
    /// - Any caller specifying a `session_id` or `project_id` that fails to resolve to a visible
    ///   `Project` (e.g. a general/projectless Agent session or deleted project) fails closed (`Exact({})`).
    /// - Any project whose directory changed via `UpdateProject` (`path_changed_reauth_required == true`)
    ///   fails closed on global connectors (`Exact({})`, `may_query_remote_hub_global = false`) until re-authorized.
    fn resolve_caller_context_policy(
        &self,
        self_host_id: &str,
        all_projects: &[Project],
        project_id: Option<&str>,
        session_id: Option<&str>,
    ) -> Result<CallerContextPolicy> {
        let clean_pid = project_id.map(str::trim).filter(|s| !s.is_empty());
        let clean_sid = session_id.map(str::trim).filter(|s| !s.is_empty());
        let has_project_or_session_scope = clean_pid.is_some() || clean_sid.is_some();

        let resolved_project = if let Some(pid) = clean_pid {
            all_projects.iter().find(|p| p.id == pid).cloned()
        } else if let Some(sid) = clean_sid {
            let pid = db(&self.database, |d| {
                Ok(d.session(sid).ok().map(|s| s.project_id))
            })?;
            pid.and_then(|id| all_projects.iter().find(|p| p.id == id).cloned())
        } else {
            None
        };

        let enabled_global = self.enabled_global_connector_ids()?;

        if let Some(proj) = &resolved_project {
            let (conns, env_cfg, _) = list_connector_summaries(
                &self.context_store,
                ContextScopeKind::Project,
                Some(proj),
            )?;
            let proj_cfg =
                inspect_project_config_fast(&self.context_store, self_host_id, proj, all_projects)?;
            if proj_cfg.path_changed_reauth_required {
                return Ok(CallerContextPolicy {
                    has_project_or_session_scope,
                    resolved_project,
                    path_changed_reauth_required: true,
                    allowed_global_connectors: BTreeSet::new(),
                    may_query_remote_hub_global: false,
                    global_read_filter: GlobalReadFilter::Exact(BTreeSet::new()),
                });
            }
            let eff = effective_project_global_connectors(&conns, &env_cfg, &proj_cfg);
            let may_query_remote_hub_global =
                proj_cfg.inherit_env_defaults || !proj_cfg.enabled_global_connectors.is_empty();
            let global_read_filter = if self_host_id == "local" {
                GlobalReadFilter::Exact(eff.intersection(&enabled_global).cloned().collect())
            } else if !proj_cfg.inherit_env_defaults {
                GlobalReadFilter::Exact(eff.clone())
            } else {
                let mut explicitly_denied: BTreeSet<String> =
                    proj_cfg.disabled_global_connectors.into_iter().collect();
                for c in &conns {
                    if (c.scope == ContextScopeKind::Global || c.id == BUILTIN_NOTES_ID)
                        && (!c.enabled || !eff.contains(&c.id))
                    {
                        explicitly_denied.insert(c.id.clone());
                    }
                }
                GlobalReadFilter::RemoteInheritDefaults { explicitly_denied }
            };
            return Ok(CallerContextPolicy {
                has_project_or_session_scope,
                resolved_project,
                path_changed_reauth_required: false,
                allowed_global_connectors: eff,
                may_query_remote_hub_global,
                global_read_filter,
            });
        }

        if has_project_or_session_scope {
            // Fail closed when an Agent session or project_id cannot resolve to a visible project!
            return Ok(CallerContextPolicy {
                has_project_or_session_scope: true,
                resolved_project: None,
                path_changed_reauth_required: false,
                allowed_global_connectors: BTreeSet::new(),
                may_query_remote_hub_global: false,
                global_read_filter: GlobalReadFilter::Exact(BTreeSet::new()),
            });
        }

        // Unrestricted Desktop global UI view (no project_id and no session_id).
        let global_read_filter = if self_host_id == "local" {
            GlobalReadFilter::Exact(enabled_global.clone())
        } else {
            let (conns, _, _) =
                list_connector_summaries(&self.context_store, ContextScopeKind::Global, None)?;
            let explicitly_denied = conns
                .into_iter()
                .filter(|c| {
                    (c.scope == ContextScopeKind::Global || c.id == BUILTIN_NOTES_ID) && !c.enabled
                })
                .map(|c| c.id)
                .collect();
            GlobalReadFilter::RemoteInheritDefaults { explicitly_denied }
        };
        Ok(CallerContextPolicy {
            has_project_or_session_scope: false,
            resolved_project: None,
            path_changed_reauth_required: false,
            allowed_global_connectors: enabled_global,
            may_query_remote_hub_global: true,
            global_read_filter,
        })
    }

    pub(crate) async fn handle_context_catalog(
        &self,
        scope: ContextScopeKind,
        project_id: Option<String>,
        connector_id: Option<String>,
        query: Option<String>,
        limit: Option<u32>,
    ) -> Result<Response> {
        let (self_host_id, self_host_name) = self.peer_hub.self_identity();
        let redactor = peer_sessions::host_redactor(&self.providers);
        let all_projects = self.all_visible_projects()?;
        let cap = limit.unwrap_or(100).min(200) as usize;

        if scope == ContextScopeKind::Global {
            let (connectors, env_config, warnings) =
                list_connector_summaries(&self.context_store, ContextScopeKind::Global, None)?;
            let enabled_ids: BTreeSet<String> = connectors
                .iter()
                .filter(|c| c.enabled)
                .map(|c| c.id.clone())
                .collect();
            let pending_auth_count = connectors
                .iter()
                .filter(|c| {
                    c.enabled
                        && matches!(
                            c.status,
                            continue_protocol::ConnectorStatusKind::AuthRequired
                                | continue_protocol::ConnectorStatusKind::ScopeMissing
                        )
                })
                .count() as u32;
            let mut items = self.context_store.query_items(ContextItemQuery {
                is_global_db: true,
                allowed_connectors: Some(&enabled_ids),
                connector_filter: connector_id.as_deref(),
                raw_query: query.as_deref(),
                limit: cap,
                ..Default::default()
            })?;
            for item in &mut items {
                redact_item_summary(&redactor, item);
            }
            return Ok(Response::ContextCatalog {
                connectors,
                items,
                env_config,
                project_config: None,
                pending_auth_count,
                invalid_peer_count: 0,
                warnings,
            });
        }

        // Project scope
        let Some(pid) = project_id.as_deref().filter(|s| !s.is_empty()) else {
            let (connectors, env_config, warnings) =
                list_connector_summaries(&self.context_store, ContextScopeKind::Project, None)?;
            return Ok(Response::ContextCatalog {
                connectors,
                items: Vec::new(),
                env_config,
                project_config: None,
                pending_auth_count: 0,
                invalid_peer_count: 0,
                warnings,
            });
        };
        let project = self.find_project(pid)?;
        let mut proj_cfg = if cap == 0 {
            inspect_project_config_fast(
                &self.context_store,
                &self_host_id,
                &project,
                &all_projects,
            )?
        } else {
            let mut c = reconcile_project_docs(
                &self.context_store,
                &redactor,
                &self_host_id,
                &self_host_name,
                &project,
            )?;
            c.peers = self.context_store.list_peer_links(
                &project.id,
                &project.path,
                &self_host_id,
                |target_pid| {
                    all_projects
                        .iter()
                        .find(|p| p.id == target_pid)
                        .map(|p| p.path.clone())
                },
            )?;
            c
        };
        if cap == 0 {
            proj_cfg.peers = self.context_store.list_peer_links(
                &project.id,
                &project.path,
                &self_host_id,
                |target_pid| {
                    all_projects
                        .iter()
                        .find(|p| p.id == target_pid)
                        .map(|p| p.path.clone())
                },
            )?;
        }

        let (mut connectors, env_config, warnings) = list_connector_summaries(
            &self.context_store,
            ContextScopeKind::Project,
            Some(&project),
        )?;
        let allowed_global =
            effective_project_global_connectors(&connectors, &env_config, &proj_cfg);

        // Reflect project-level override status on global plugin connectors when viewing Project scope.
        for conn in &mut connectors {
            if conn.origin == continue_protocol::ConnectorOrigin::Plugin {
                let active_in_project = allowed_global.contains(&conn.id);
                if !active_in_project {
                    conn.enabled = false;
                    conn.status = continue_protocol::ConnectorStatusKind::Disabled;
                }
            }
        }

        let pending_auth_count = connectors
            .iter()
            .filter(|c| {
                c.enabled
                    && matches!(
                        c.status,
                        continue_protocol::ConnectorStatusKind::AuthRequired
                            | continue_protocol::ConnectorStatusKind::ScopeMissing
                    )
            })
            .count() as u32;
        let invalid_peer_count = proj_cfg.peers.iter().filter(|p| !p.valid).count() as u32;

        let mut allowed_scopes = vec![(ContextScopeKind::Project, project.id.clone())];
        if let Some(rk) = &proj_cfg.repo_key {
            allowed_scopes.push((ContextScopeKind::Repo, rk.clone()));
        }
        let mut items = if connector_id.as_deref() == Some(BUILTIN_PEERS_ID) {
            Vec::new()
        } else {
            self.context_store.query_items(ContextItemQuery {
                allowed_scopes: Some(&allowed_scopes),
                connector_filter: connector_id.as_deref(),
                raw_query: query.as_deref(),
                limit: cap,
                ..Default::default()
            })?
        };

        // Include peer links as inspectable items when filter is None or `builtin:peer-projects`.
        if connector_id.is_none() || connector_id.as_deref() == Some(BUILTIN_PEERS_ID) {
            let peer_items =
                summarize_peer_links_as_items(&self_host_id, &project, &proj_cfg.peers);
            for pi in peer_items {
                if let Some(q) = query.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    let ql = q.to_ascii_lowercase();
                    if !pi.title.to_ascii_lowercase().contains(&ql)
                        && !pi.summary.to_ascii_lowercase().contains(&ql)
                        && !pi.breadcrumb.to_ascii_lowercase().contains(&ql)
                    {
                        continue;
                    }
                }
                items.push(pi);
            }
        }

        // Also include global items from `allowed_global` connectors on this host (or local singleton).
        if cap > 0
            && !allowed_global.is_empty()
            && connector_id
                .as_deref()
                .is_none_or(|cid| allowed_global.contains(cid))
        {
            let enabled_global = self.enabled_global_connector_ids()?;
            let active_global: BTreeSet<String> = allowed_global
                .intersection(&enabled_global)
                .cloned()
                .collect();
            if !active_global.is_empty() {
                let global_items = self.context_store.query_items(ContextItemQuery {
                    is_global_db: true,
                    allowed_connectors: Some(&active_global),
                    connector_filter: connector_id.as_deref(),
                    raw_query: query.as_deref(),
                    limit: cap.saturating_sub(items.len()).max(10),
                    ..Default::default()
                })?;
                items.extend(global_items);
            }
        }
        items.truncate(cap);
        for item in &mut items {
            redact_item_summary(&redactor, item);
        }

        Ok(Response::ContextCatalog {
            connectors,
            items,
            env_config,
            project_config: Some(Box::new(proj_cfg)),
            pending_auth_count,
            invalid_peer_count,
            warnings,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn handle_context_search(
        &self,
        query: String,
        scope: Option<String>,
        project_id: Option<String>,
        session_id: Option<String>,
        connector_id: Option<String>,
        kind: Option<String>,
        limit: Option<u32>,
        peer_caller: Option<ContextPeerGrantCaller>,
    ) -> Result<Response> {
        let (items, warnings) = self
            .federated_context_search(
                &query,
                scope.as_deref(),
                project_id.as_deref(),
                session_id.as_deref(),
                connector_id.as_deref(),
                kind.as_deref(),
                limit.unwrap_or(20),
                peer_caller.as_ref(),
            )
            .await?;
        Ok(Response::ContextSearchResults { items, warnings })
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn federated_context_search(
        &self,
        query: &str,
        scope: Option<&str>,
        project_id: Option<&str>,
        session_id: Option<&str>,
        connector_id: Option<&str>,
        kind: Option<&str>,
        limit: u32,
        peer_caller: Option<&ContextPeerGrantCaller>,
    ) -> Result<(Vec<ContextItemSummary>, Vec<String>)> {
        let (self_host_id, self_host_name) = self.peer_hub.self_identity();
        let redactor = peer_sessions::host_redactor(&self.providers);
        let all_projects = self.all_visible_projects()?;
        let cap = limit.clamp(1, 100) as usize;
        let mut warnings = Vec::new();

        // Resolve owning project when `session_id` is supplied without `project_id`.
        let resolved_project_id = if let Some(pid) = project_id.filter(|s| !s.is_empty()) {
            Some(pid.to_owned())
        } else if let Some(sid) = session_id.filter(|s| !s.is_empty()) {
            db(&self.database, |d| {
                Ok(d.session(sid).ok().map(|s| s.project_id))
            })?
        } else {
            None
        };

        // Incoming cross-host peer request: enforce target ACL strictly!
        if let Some(caller) = peer_caller {
            let enabled_global = self.enabled_global_connector_ids()?;
            if scope == Some("global") {
                let allowed: BTreeSet<String> = caller
                    .allowed_global_connectors
                    .iter()
                    .filter(|id| enabled_global.contains(*id))
                    .cloned()
                    .collect();
                if allowed.is_empty() {
                    return Ok((Vec::new(), warnings));
                }
                let (plugin_items, plugin_warnings) = search_global_plugins(
                    &self.context_store,
                    &redactor,
                    &self_host_id,
                    query,
                    cap,
                    &allowed,
                    connector_id,
                )
                .await;
                warnings.extend(plugin_warnings);
                let mut items = self.context_store.query_items(ContextItemQuery {
                    is_global_db: true,
                    allowed_connectors: Some(&allowed),
                    connector_filter: connector_id,
                    kind_filter: kind,
                    raw_query: Some(query),
                    limit: cap,
                    ..Default::default()
                })?;
                for pi in plugin_items {
                    if kind.is_none_or(|k| pi.kind == k) && !items.iter().any(|x| x.uri == pi.uri) {
                        items.push(pi);
                    }
                }
                items.truncate(cap);
                for item in &mut items {
                    redact_item_summary(&redactor, item);
                }
                return Ok((items, warnings));
            }
            let target_pid = resolved_project_id
                .as_deref()
                .context("authorization_denied: 跨主机检索缺少目标项目标识")?;
            let target_proj = resolve_unique_project_by_selector(&all_projects, target_pid)?
                .context("authorization_denied: 未找到目标关联项目")?;
            verify_target_peer_caller(&self.context_store, target_proj, caller)?;
            let proj_cfg = reconcile_project_docs(
                &self.context_store,
                &redactor,
                &self_host_id,
                &self_host_name,
                target_proj,
            )?;
            let mut scopes = vec![(ContextScopeKind::Project, target_proj.id.clone())];
            if let Some(rk) = proj_cfg.repo_key {
                scopes.push((ContextScopeKind::Repo, rk));
            }
            let mut items = self.context_store.query_items(ContextItemQuery {
                allowed_scopes: Some(&scopes),
                connector_filter: connector_id,
                kind_filter: kind,
                raw_query: Some(query),
                limit: cap,
                ..Default::default()
            })?;
            for item in &mut items {
                redact_item_summary(&redactor, item);
            }
            return Ok((items, warnings));
        }

        let scope_norm = scope.map(str::trim).filter(|s| !s.is_empty());
        let enabled_global = self.enabled_global_connector_ids()?;
        let policy = self.resolve_caller_context_policy(
            &self_host_id,
            &all_projects,
            project_id,
            session_id,
        )?;
        let may_query_remote_hub_global = policy.may_query_remote_hub_global;
        let caller_allowed_global = policy.allowed_global_connectors;
        let local_active_global: BTreeSet<String> = caller_allowed_global
            .intersection(&enabled_global)
            .cloned()
            .collect();

        // Explicit `--in global`
        if scope_norm == Some("global") {
            let mut items = if local_active_global.is_empty() {
                Vec::new()
            } else {
                let (plugin_items, plugin_warnings) = search_global_plugins(
                    &self.context_store,
                    &redactor,
                    &self_host_id,
                    query,
                    cap,
                    &local_active_global,
                    connector_id,
                )
                .await;
                warnings.extend(plugin_warnings);
                let mut hits = self.context_store.query_items(ContextItemQuery {
                    is_global_db: true,
                    allowed_connectors: Some(&local_active_global),
                    connector_filter: connector_id,
                    kind_filter: kind,
                    raw_query: Some(query),
                    limit: cap,
                    ..Default::default()
                })?;
                for pi in plugin_items {
                    if kind.is_none_or(|k| pi.kind == k) && !hits.iter().any(|x| x.uri == pi.uri) {
                        hits.push(pi);
                    }
                }
                hits
            };
            if self_host_id != "local"
                && self.peer_hub.has_bridge()
                && may_query_remote_hub_global
                && let Some(proj) = &policy.resolved_project
            {
                let caller = build_peer_grant_caller(
                    &self.context_store,
                    &self_host_id,
                    &self_host_name,
                    proj,
                    None,
                )?;
                match self
                    .peer_hub
                    .query(PeerQuery::ContextSearch {
                        target_host_id: Some("local".into()),
                        target_project_id: None,
                        include_global: true,
                        query: query.to_owned(),
                        kind: kind.map(str::to_owned),
                        limit: cap as u32,
                        caller,
                    })
                    .await
                {
                    Ok(PeerQueryResult::ContextSearch {
                        items: remote_items,
                        warnings: rw,
                    }) => {
                        for ri in remote_items {
                            if !items.iter().any(|x| x.uri == ri.uri) {
                                items.push(ri);
                            }
                        }
                        warnings.extend(rw);
                    }
                    Ok(PeerQueryResult::Error { message, .. }) => warnings.push(message),
                    Err(err) => warnings.push(format!("{err:#}")),
                    _ => {}
                }
            }
            items.truncate(cap);
            for item in &mut items {
                redact_item_summary(&redactor, item);
            }
            return Ok((items, warnings));
        }

        // Explicit `--in <host>/<project>`
        if let Some(sel) = scope_norm
            && let Some((target_host, target_proj_sel)) = sel.split_once('/')
        {
            let source_proj = resolved_project_id
                .as_deref()
                .and_then(|pid| all_projects.iter().find(|p| p.id == pid));
            let Some(src) = source_proj else {
                bail!("跨项目检索需要先进入一个源项目会话以校验关联授权");
            };
            let links =
                self.context_store
                    .list_peer_links(&src.id, &src.path, &self_host_id, |tpid| {
                        all_projects
                            .iter()
                            .find(|p| p.id == tpid)
                            .map(|p| p.path.clone())
                    })?;
            let matched_link = links
                .iter()
                .find(|l| {
                    (l.peer_host_id == target_host
                        || l.peer_host_name.eq_ignore_ascii_case(target_host)
                        || (target_host == "self" && l.peer_host_id == self_host_id))
                        && (l.peer_project_id == target_proj_sel
                            || l.peer_project_name.eq_ignore_ascii_case(target_proj_sel))
                })
                .with_context(|| {
                    format!(
                        "authorization_denied: 当前项目未关联 `@{target_host}/{target_proj_sel}`，请先在上下文页面添加跨项目关联"
                    )
                })?;
            if !matched_link.valid {
                bail!(
                    "{}",
                    matched_link
                        .invalidation_reason
                        .as_deref()
                        .unwrap_or("authorization_invalidated_path_changed: 关联路径已变更")
                );
            }

            if matched_link.peer_host_id == self_host_id {
                let target_proj = self.find_project(&matched_link.peer_project_id)?;
                let cfg = reconcile_project_docs(
                    &self.context_store,
                    &redactor,
                    &self_host_id,
                    &self_host_name,
                    &target_proj,
                )?;
                let mut scopes = vec![(ContextScopeKind::Project, target_proj.id)];
                if let Some(rk) = cfg.repo_key {
                    scopes.push((ContextScopeKind::Repo, rk));
                }
                let mut items = self.context_store.query_items(ContextItemQuery {
                    allowed_scopes: Some(&scopes),
                    connector_filter: connector_id,
                    kind_filter: kind,
                    raw_query: Some(query),
                    limit: cap,
                    ..Default::default()
                })?;
                for item in &mut items {
                    redact_item_summary(&redactor, item);
                }
                return Ok((items, warnings));
            }

            let caller = build_peer_grant_caller(
                &self.context_store,
                &self_host_id,
                &self_host_name,
                src,
                Some(matched_link.peer_path_fingerprint.clone()),
            )?;
            match self
                .peer_hub
                .query(PeerQuery::ContextSearch {
                    target_host_id: Some(matched_link.peer_host_id.clone()),
                    target_project_id: Some(matched_link.peer_project_id.clone()),
                    include_global: false,
                    query: query.to_owned(),
                    kind: kind.map(str::to_owned),
                    limit: cap as u32,
                    caller,
                })
                .await?
            {
                PeerQueryResult::ContextSearch { items, warnings } => return Ok((items, warnings)),
                PeerQueryResult::Error { code, message } => bail!("{code}: {message}"),
                _ => bail!("目标主机返回了不兼容的上下文检索响应"),
            }
        }

        // Default: current project (watched docs + shared repo turns) + allowed global items (+ peers if `--in all`).
        let mut combined = Vec::new();
        if let Some(proj) = policy.resolved_project.clone() {
            let proj_cfg = reconcile_project_docs(
                &self.context_store,
                &redactor,
                &self_host_id,
                &self_host_name,
                &proj,
            )?;
            let mut scopes = vec![(ContextScopeKind::Project, proj.id.clone())];
            if let Some(rk) = &proj_cfg.repo_key {
                scopes.push((ContextScopeKind::Repo, rk.clone()));
            }
            let local_hits = self.context_store.query_items(ContextItemQuery {
                allowed_scopes: Some(&scopes),
                connector_filter: connector_id,
                kind_filter: kind,
                raw_query: Some(query),
                limit: cap,
                ..Default::default()
            })?;
            combined.extend(local_hits);

            if (!caller_allowed_global.is_empty() || may_query_remote_hub_global)
                && scope_norm != Some("project")
            {
                if !local_active_global.is_empty() {
                    let (plugin_items, plugin_warnings) = search_global_plugins(
                        &self.context_store,
                        &redactor,
                        &self_host_id,
                        query,
                        cap,
                        &local_active_global,
                        connector_id,
                    )
                    .await;
                    warnings.extend(plugin_warnings);
                    let global_hits = self.context_store.query_items(ContextItemQuery {
                        is_global_db: true,
                        allowed_connectors: Some(&local_active_global),
                        connector_filter: connector_id,
                        kind_filter: kind,
                        raw_query: Some(query),
                        limit: cap,
                        ..Default::default()
                    })?;
                    for gh in global_hits {
                        if !combined.iter().any(|x| x.uri == gh.uri) {
                            combined.push(gh);
                        }
                    }
                    for pi in plugin_items {
                        if kind.is_none_or(|k| pi.kind == k)
                            && !combined.iter().any(|x| x.uri == pi.uri)
                        {
                            combined.push(pi);
                        }
                    }
                }
                if self_host_id != "local"
                    && self.peer_hub.has_bridge()
                    && may_query_remote_hub_global
                {
                    let caller = build_peer_grant_caller(
                        &self.context_store,
                        &self_host_id,
                        &self_host_name,
                        &proj,
                        None,
                    )?;
                    if let Ok(PeerQueryResult::ContextSearch {
                        items: remote_global,
                        warnings: rw,
                    }) = self
                        .peer_hub
                        .query(PeerQuery::ContextSearch {
                            target_host_id: Some("local".into()),
                            target_project_id: None,
                            include_global: true,
                            query: query.to_owned(),
                            kind: kind.map(str::to_owned),
                            limit: cap as u32,
                            caller,
                        })
                        .await
                    {
                        for rg in remote_global {
                            if !combined.iter().any(|x| x.uri == rg.uri) {
                                combined.push(rg);
                            }
                        }
                        warnings.extend(rw);
                    }
                }
            }

            if scope_norm == Some("all") {
                let links = self.context_store.list_peer_links(
                    &proj.id,
                    &proj.path,
                    &self_host_id,
                    |tpid| {
                        all_projects
                            .iter()
                            .find(|p| p.id == tpid)
                            .map(|p| p.path.clone())
                    },
                )?;
                for link in links.into_iter().filter(|l| l.valid) {
                    if link.peer_host_id == self_host_id {
                        if let Ok(tp) = self.find_project(&link.peer_project_id) {
                            let (rk, _) = derive_repo_key_and_common_git_dir(Path::new(&tp.path));
                            let mut pscopes = vec![(ContextScopeKind::Project, tp.id)];
                            if let Some(k) = rk {
                                pscopes.push((ContextScopeKind::Repo, k));
                            }
                            if let Ok(phits) = self.context_store.query_items(ContextItemQuery {
                                allowed_scopes: Some(&pscopes),
                                connector_filter: connector_id,
                                kind_filter: kind,
                                raw_query: Some(query),
                                limit: cap,
                                ..Default::default()
                            }) {
                                for h in phits {
                                    if !combined.iter().any(|x| x.uri == h.uri) {
                                        combined.push(h);
                                    }
                                }
                            }
                        }
                    } else if self.peer_hub.has_bridge() {
                        let caller = build_peer_grant_caller(
                            &self.context_store,
                            &self_host_id,
                            &self_host_name,
                            &proj,
                            Some(link.peer_path_fingerprint.clone()),
                        )?;
                        match self
                            .peer_hub
                            .query(PeerQuery::ContextSearch {
                                target_host_id: Some(link.peer_host_id.clone()),
                                target_project_id: Some(link.peer_project_id.clone()),
                                include_global: false,
                                query: query.to_owned(),
                                kind: kind.map(str::to_owned),
                                limit: cap as u32,
                                caller,
                            })
                            .await
                        {
                            Ok(PeerQueryResult::ContextSearch { items: phits, .. }) => {
                                for h in phits {
                                    if !combined.iter().any(|x| x.uri == h.uri) {
                                        combined.push(h);
                                    }
                                }
                            }
                            Ok(PeerQueryResult::Error { message, .. }) => warnings.push(message),
                            Err(err) => warnings.push(format!("{err:#}")),
                            _ => {}
                        }
                    }
                }
            }
        } else if policy.has_project_or_session_scope {
            // Unresolvable project or projectless Agent session: fail closed across both project and global scopes!
        } else {
            // Desktop UI search without specific project: restrict strictly to visible projects + enabled global connectors.
            let mut visible_scopes = Vec::new();
            for p in &all_projects {
                visible_scopes.push((ContextScopeKind::Project, p.id.clone()));
                if let (Some(rk), _) = derive_repo_key_and_common_git_dir(Path::new(&p.path)) {
                    visible_scopes.push((ContextScopeKind::Repo, rk));
                }
            }
            if !visible_scopes.is_empty() {
                combined.extend(self.context_store.query_items(ContextItemQuery {
                    allowed_scopes: Some(&visible_scopes),
                    connector_filter: connector_id,
                    kind_filter: kind,
                    raw_query: Some(query),
                    limit: cap,
                    ..Default::default()
                })?);
            }
            if !local_active_global.is_empty() {
                let (plugin_items, plugin_warnings) = search_global_plugins(
                    &self.context_store,
                    &redactor,
                    &self_host_id,
                    query,
                    cap,
                    &local_active_global,
                    connector_id,
                )
                .await;
                warnings.extend(plugin_warnings);
                for gh in self.context_store.query_items(ContextItemQuery {
                    is_global_db: true,
                    allowed_connectors: Some(&local_active_global),
                    connector_filter: connector_id,
                    kind_filter: kind,
                    raw_query: Some(query),
                    limit: cap,
                    ..Default::default()
                })? {
                    if !combined.iter().any(|x| x.uri == gh.uri) {
                        combined.push(gh);
                    }
                }
                for pi in plugin_items {
                    if kind.is_none_or(|k| pi.kind == k)
                        && !combined.iter().any(|x| x.uri == pi.uri)
                    {
                        combined.push(pi);
                    }
                }
            }
        }

        if let Some(sid) = session_id.filter(|s| !s.is_empty()) {
            let self_turn_prefix = format!("/session/{sid}#");
            combined.retain(|item| !item.uri.contains(&self_turn_prefix));
        }
        combined.truncate(cap);
        for item in &mut combined {
            redact_item_summary(&redactor, item);
        }
        Ok((combined, warnings))
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn federated_context_read(
        &self,
        uri: &str,
        project_id: Option<&str>,
        session_id: Option<&str>,
        section: Option<&str>,
        offset: Option<u32>,
        full_body: bool,
        peer_caller: Option<&ContextPeerGrantCaller>,
    ) -> Result<ContextItemDetail> {
        let (self_host_id, self_host_name) = self.peer_hub.self_identity();
        let redactor = peer_sessions::host_redactor(&self.providers);
        let all_projects = self.all_visible_projects()?;
        let policy = self.resolve_caller_context_policy(
            &self_host_id,
            &all_projects,
            project_id,
            session_id,
        )?;
        let resolved_project = policy.resolved_project;

        let current_target_label = if let Some(caller) = peer_caller {
            Some(format!(
                "{}:{}",
                caller.origin_host_id, caller.origin_project_path
            ))
        } else {
            resolved_project
                .as_ref()
                .map(|p| format!("{self_host_id}:{}", p.path))
        };

        // Handle synthetic peer-link summary URI (`ctx://<host>/<proj>/peer/<peer_host>/<peer_proj>`).
        if peer_caller.is_none()
            && uri.contains("/peer/")
            && let Some(proj) = &resolved_project
        {
            let without = uri.trim().strip_prefix("ctx://").unwrap_or("");
            let segs: Vec<&str> = without.split('/').collect();
            if segs.len() >= 5 && segs[2] == "peer" {
                let u_host = segs[0];
                let u_proj_sel = segs[1];
                let p_host = segs[3];
                let p_proj_id = segs[4].split('#').next().unwrap_or("");
                let id8 = proj.id[..proj.id.len().min(8)].to_ascii_lowercase();
                let owns_summary = (u_host == self_host_id || u_host == "self")
                    && (project_matches_uri_selector(proj, u_proj_sel)
                        || (!id8.is_empty()
                            && u_proj_sel
                                .to_ascii_lowercase()
                                .ends_with(&format!("-{id8}"))));
                if owns_summary {
                    let links = self.context_store.list_peer_links(
                        &proj.id,
                        &proj.path,
                        &self_host_id,
                        |tpid| {
                            all_projects
                                .iter()
                                .find(|p| p.id == tpid)
                                .map(|p| p.path.clone())
                        },
                    )?;
                    if let Some(matched_link) = links
                        .iter()
                        .find(|l| l.peer_host_id == p_host && l.peer_project_id == p_proj_id)
                    {
                        if session_id.filter(|s| !s.is_empty()).is_some() && !matched_link.valid {
                            bail!(
                                "{}",
                                matched_link
                                    .invalidation_reason
                                    .as_deref()
                                    .unwrap_or("authorization_invalidated_path_changed")
                            );
                        }
                        if let Some(summary_item) = summarize_peer_links_as_items(
                            &self_host_id,
                            proj,
                            std::slice::from_ref(matched_link),
                        )
                        .into_iter()
                        .next()
                        {
                            let body = format!(
                                "# {}\n\n- Host: `{}`\n- Path: `{}`\n- Status: {}\n\nRun `latte-context search \"<query>\" --in {}/{}` to retrieve slices from this linked peer.",
                                summary_item.title,
                                summary_item.origin_host_id.as_deref().unwrap_or(""),
                                summary_item.origin_project_path.as_deref().unwrap_or(""),
                                summary_item.summary,
                                summary_item.origin_host_id.as_deref().unwrap_or(""),
                                summary_item.origin_project_name.as_deref().unwrap_or(""),
                            );
                            let envelope = crate::context_toml::format_context_envelope(
                                &crate::context_toml::EnvelopeProvenance {
                                    uri: &summary_item.uri,
                                    connector_id: &summary_item.connector_id,
                                    trust: ContextTrustTier::CrossProjectReference,
                                    origin_host_id: summary_item.origin_host_id.as_deref(),
                                    origin_host_name: summary_item.origin_host_name.as_deref(),
                                    origin_project_name: summary_item
                                        .origin_project_name
                                        .as_deref(),
                                    origin_project_path: summary_item
                                        .origin_project_path
                                        .as_deref(),
                                    current_host_id: &self_host_id,
                                    current_target_label: current_target_label.as_deref(),
                                },
                                &body,
                            );
                            return Ok(ContextItemDetail {
                                item: summary_item,
                                body,
                                envelope,
                                sections: Vec::new(),
                                related_uris: Vec::new(),
                                truncated: false,
                                next_offset: None,
                            });
                        }
                    }
                }
            }
        }

        let is_project_or_session_bound =
            policy.has_project_or_session_scope && peer_caller.is_none();
        let enabled_global = self.enabled_global_connector_ids()?;
        let global_read_filter = if peer_caller.is_some() {
            GlobalReadFilter::Exact(enabled_global.clone())
        } else {
            policy.global_read_filter
        };

        // Try local host store first (enforces live `project_doc_manifests` gate on project docs!).
        if let Some(detail) = read_local_context_uri(
            &self.context_store,
            &redactor,
            ReadLocalContextParams {
                self_host_id: &self_host_id,
                self_host_name: &self_host_name,
                projects: &all_projects,
                raw_uri: uri,
                explicit_section: section,
                offset,
                full_body,
                current_target_label: current_target_label.as_deref(),
                peer_caller,
                session_bound_project: is_project_or_session_bound
                    .then_some(resolved_project.as_ref()),
                global_read_filter: Some(&global_read_filter),
            },
        )? {
            return Ok(detail);
        }

        if peer_caller.is_some() {
            bail!("context_not_found: 未找到上下文条目 `{uri}`（或已被过滤规则移除）");
        }

        // Determine if URI targets Desktop `global` or a remote peer host.
        let without_scheme = uri
            .trim()
            .strip_prefix("ctx://")
            .context("上下文 URI 必须以 `ctx://` 开头")?;
        let uri_host = without_scheme.split('/').next().unwrap_or("");

        if uri_host == self_host_id || uri_host == "self" {
            bail!(
                "context_not_found: 未找到本地上下文条目 `{uri}`（或已被 `.gitignore` / 过滤规则移除）"
            );
        }

        // Remote or desktop-singleton `global` URI: verify ACL if cross-project, then query `peer_hub`,
        // falling back to staged task snapshot if offline!
        let target_host = if uri_host == "global" {
            "local".to_owned()
        } else {
            uri_host.to_owned()
        };

        let mut expected_target_fp: Option<String> = None;
        let mut expected_target_project_id: Option<String> = None;
        let mut caller_peer_links: Vec<ContextPeerLink> = Vec::new();
        if uri_host == "global" {
            let cid = crate::context_docs::infer_connector_id_from_uri(uri);
            if !global_read_filter.allows_candidate(&cid) {
                bail!(
                    "authorization_denied: 当前项目未启用或已隔离全局连接器 `{cid}`，无法读取 `{uri}`"
                );
            }
        } else {
            let Some(src) = &resolved_project else {
                bail!("authorization_denied: 跨主机读取 `{uri}` 需要源项目关联授权");
            };
            let target_proj_sel = without_scheme.split('/').nth(1).unwrap_or("");
            let is_non_doc_uri = uri.contains("/note/") || uri.contains("/session/");
            let links =
                self.context_store
                    .list_peer_links(&src.id, &src.path, &self_host_id, |tpid| {
                        all_projects
                            .iter()
                            .find(|p| p.id == tpid)
                            .map(|p| p.path.clone())
                    })?;
            let selector_match = links.iter().find(|l| {
                l.peer_host_id == target_host && {
                    let fake_proj = Project {
                        id: l.peer_project_id.clone(),
                        name: l.peer_project_name.clone(),
                        path: l.peer_project_path.clone(),
                    };
                    project_matches_uri_selector(&fake_proj, target_proj_sel)
                }
            });
            let id8_match = if selector_match.is_none() && is_non_doc_uri {
                let sel_lower = target_proj_sel.to_ascii_lowercase();
                let candidates: Vec<_> = links
                    .iter()
                    .filter(|l| {
                        l.peer_host_id == target_host && {
                            let id8 = l.peer_project_id[..l.peer_project_id.len().min(8)]
                                .to_ascii_lowercase();
                            !id8.is_empty() && sel_lower.ends_with(&format!("-{id8}"))
                        }
                    })
                    .collect();
                (candidates.len() == 1).then(|| candidates[0])
            } else {
                None
            };
            if let Some(matched) = selector_match.or(id8_match) {
                if !matched.valid {
                    bail!(
                        "{}",
                        matched
                            .invalidation_reason
                            .as_deref()
                            .unwrap_or("authorization_invalidated_path_changed")
                    );
                }
                if !is_non_doc_uri || id8_match.is_some() {
                    expected_target_fp = Some(matched.peer_path_fingerprint.clone());
                    expected_target_project_id = Some(matched.peer_project_id.clone());
                }
                // For non-doc URIs matched only by mutable name slug, leave `expected_target_project_id = None`
                // so Desktop Hub `peer_router` resolves the persisted `scope_id` on `target_host` and verifies
                // the exact `(src.id -> actual_owner_id)` grant without being fooled by name collisions!
            } else if is_non_doc_uri
                && links
                    .iter()
                    .any(|l| l.peer_host_id == target_host && l.valid)
            {
                // Pre-rename note/session URI whose `<old-slug>` no longer matches `peer_project_name`:
                // delegate authoritative `scope_id` resolution and `(src.id -> actual_owner_id)` grant check
                // to Desktop Hub `peer_router` + `target_host`!
            } else {
                bail!(
                    "authorization_denied: 当前项目未关联主机 `{target_host}` 上的目标项目，无法读取 `{uri}`"
                );
            }
            caller_peer_links = links;
        }

        if self.peer_hub.has_bridge() {
            let caller = if let Some(src) = &resolved_project {
                build_peer_grant_caller(
                    &self.context_store,
                    &self_host_id,
                    &self_host_name,
                    src,
                    expected_target_fp,
                )?
            } else {
                ContextPeerGrantCaller {
                    origin_host_id: self_host_id.clone(),
                    origin_host_name: self_host_name,
                    origin_project_id: String::new(),
                    origin_project_name: String::new(),
                    origin_project_path: String::new(),
                    origin_path_fingerprint: String::new(),
                    expected_target_path_fingerprint: expected_target_fp,
                    authorized_target_project_id: None,
                    allowed_global_connectors: Vec::new(),
                }
            };
            match self
                .peer_hub
                .query(PeerQuery::ContextRead {
                    target_host_id: Some(target_host.clone()),
                    target_project_id: expected_target_project_id,
                    uri: uri.to_owned(),
                    section: section.map(str::to_owned),
                    offset,
                    caller,
                })
                .await
            {
                Ok(PeerQueryResult::ContextItem { mut detail }) => {
                    if detail.item.origin_host_id.is_none() {
                        detail.item.origin_host_id = Some(target_host);
                    }
                    redact_item_detail(
                        &redactor,
                        &mut detail,
                        &self_host_id,
                        current_target_label.as_deref(),
                    );
                    // Cache slice-aware read-through snapshot for disconnect resilience!
                    if let Some(sid) = session_id.filter(|s| !s.is_empty() && *s != "*") {
                        let _ = self
                            .context_store
                            .stage_read_through_snapshot(sid, uri, section, offset, &detail);
                    }
                    return Ok(*detail);
                }
                Ok(PeerQueryResult::Error { code, message }) if code != "host_offline" => {
                    bail!("{code}: {message}");
                }
                _ => {}
            }
        }

        // Offline disconnect fallback: check slice-accurate session-isolated staged snapshots,
        // AND re-verify live authorization against the cached item's persisted owning project!
        if let Some(mut cached) = self.context_store.get_staged_snapshot(
            session_id,
            uri,
            section,
            offset,
            &self_host_id,
            current_target_label.as_deref(),
        )? {
            if uri_host == "global" {
                let cached_cid = if !cached.item.connector_id.trim().is_empty() {
                    cached.item.connector_id.clone()
                } else {
                    crate::context_docs::infer_connector_id_from_uri(&cached.item.uri)
                };
                if !global_read_filter.allows_candidate(&cached_cid) {
                    bail!(
                        "authorization_denied: 当前项目未启用或已隔离全局连接器 `{cached_cid}`，无法读取离线快照 `{uri}`"
                    );
                }
            } else {
                let cached_owner_pid = if cached.item.scope_kind == ContextScopeKind::Project
                    && !cached.item.scope_id.trim().is_empty()
                {
                    Some(cached.item.scope_id.as_str())
                } else {
                    cached
                        .item
                        .origin_project_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                };
                let Some(owner_pid) = cached_owner_pid else {
                    bail!(
                        "authorization_denied: 离线快照 `{uri}` 缺少持久化源项目归属标识，已拒绝读取"
                    );
                };
                let matched = caller_peer_links
                    .iter()
                    .find(|l| l.peer_host_id == target_host && l.peer_project_id == owner_pid)
                    .with_context(|| {
                        format!(
                            "authorization_denied: 当前项目已解除与 `{target_host}/{owner_pid}` 的关联，无法读取离线快照 `{uri}`"
                        )
                    })?;
                if !matched.valid {
                    bail!(
                        "{}",
                        matched
                            .invalidation_reason
                            .as_deref()
                            .unwrap_or("authorization_invalidated_path_changed")
                    );
                }
            }
            redact_item_detail(
                &redactor,
                &mut cached,
                &self_host_id,
                current_target_label.as_deref(),
            );
            return Ok(cached);
        }
        bail!("host_offline: 目标上下文主机当前离线且本地无该切片缓存快照（{uri}）")
    }

    pub(crate) async fn federated_context_resolve(
        &self,
        url_or_uri: &str,
        project_id: Option<&str>,
        session_id: Option<&str>,
        explicit_connector_id: Option<&str>,
        peer_caller: Option<&ContextPeerGrantCaller>,
    ) -> Result<ContextItemDetail> {
        let (self_host_id, self_host_name) = self.peer_hub.self_identity();
        let redactor = peer_sessions::host_redactor(&self.providers);
        let all_projects = self.all_visible_projects()?;

        let policy = self.resolve_caller_context_policy(
            &self_host_id,
            &all_projects,
            project_id,
            session_id,
        )?;
        let resolved_project = policy.resolved_project;

        if peer_caller.is_none() {
            if policy.path_changed_reauth_required {
                bail!(
                    "authorization_invalidated_path_changed: 当前项目目录已变更，原有全局连接器授权已失效，请重新确认授权"
                );
            }
            if policy.has_project_or_session_scope && resolved_project.is_none() {
                bail!("authorization_denied: 当前会话无法解析所属项目，已默认拒绝访问全局连接器");
            }
        }

        let allowed_set: Option<BTreeSet<String>> = if let Some(caller) = peer_caller {
            Some(caller.allowed_global_connectors.iter().cloned().collect())
        } else if policy.has_project_or_session_scope {
            Some(policy.allowed_global_connectors)
        } else {
            None
        };

        let current_target_label = if let Some(caller) = peer_caller {
            (!caller.origin_project_path.is_empty())
                .then(|| format!("{}:{}", caller.origin_host_id, caller.origin_project_path))
        } else {
            resolved_project
                .as_ref()
                .map(|p| format!("{self_host_id}:{}", p.path))
        };

        // Try resolving via host-installed connectors first.
        match resolve_external_url(
            &self.context_store,
            &redactor,
            &self_host_id,
            url_or_uri,
            explicit_connector_id,
            allowed_set.as_ref(),
        )
        .await
        {
            Ok(mut detail) => {
                let viewer_host = peer_caller
                    .map(|c| c.origin_host_id.as_str())
                    .unwrap_or(&self_host_id);
                redact_item_detail(
                    &redactor,
                    &mut detail,
                    viewer_host,
                    current_target_label.as_deref(),
                );
                Ok(detail)
            }
            Err(local_err) => {
                // If running on a remote SSH host bridged to Desktop Hub, forward `ContextResolve`
                // over the single SSH pipe so desktop-resident global connectors can unfurl it!
                if peer_caller.is_none()
                    && self_host_id != "local"
                    && self.peer_hub.has_bridge()
                    && policy.may_query_remote_hub_global
                {
                    let caller = if let Some(proj) = &resolved_project {
                        build_peer_grant_caller(
                            &self.context_store,
                            &self_host_id,
                            &self_host_name,
                            proj,
                            None,
                        )?
                    } else {
                        ContextPeerGrantCaller {
                            origin_host_id: self_host_id.clone(),
                            origin_host_name: self_host_name,
                            origin_project_id: String::new(),
                            origin_project_name: String::new(),
                            origin_project_path: String::new(),
                            origin_path_fingerprint: String::new(),
                            expected_target_path_fingerprint: None,
                            authorized_target_project_id: None,
                            allowed_global_connectors: allowed_set
                                .unwrap_or_default()
                                .into_iter()
                                .collect(),
                        }
                    };
                    match self
                        .peer_hub
                        .query(PeerQuery::ContextResolve {
                            url_or_uri: url_or_uri.to_owned(),
                            caller,
                        })
                        .await
                    {
                        Ok(PeerQueryResult::ContextItem { mut detail }) => {
                            if detail.item.origin_host_id.is_none() {
                                detail.item.origin_host_id = Some("local".to_owned());
                            }
                            redact_item_detail(
                                &redactor,
                                &mut detail,
                                &self_host_id,
                                current_target_label.as_deref(),
                            );
                            if let Some(sid) = session_id.filter(|s| !s.is_empty() && *s != "*") {
                                let _ = self.context_store.stage_read_through_snapshot(
                                    sid,
                                    &detail.item.uri,
                                    None,
                                    None,
                                    &detail,
                                );
                            }
                            return Ok(*detail);
                        }
                        Ok(PeerQueryResult::Error { code, message }) => {
                            bail!("{code}: {message}");
                        }
                        _ => {}
                    }
                }
                Err(local_err)
            }
        }
    }

    pub(crate) async fn federated_context_peers(
        &self,
        caller_session_id: Option<&str>,
    ) -> Result<(
        Vec<PeerHostInfo>,
        Vec<continue_protocol::ConnectorSummary>,
        Vec<ContextPeerLink>,
    )> {
        let (self_host_id, self_host_name) = self.peer_hub.self_identity();
        let all_projects = self.all_visible_projects()?;
        let has_session_caller = caller_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some();
        let policy = self.resolve_caller_context_policy(
            &self_host_id,
            &all_projects,
            None,
            caller_session_id,
        )?;
        let project = if has_session_caller {
            policy.resolved_project
        } else {
            all_projects.first().cloned()
        };

        let (local_conns, env_cfg, _) = list_connector_summaries(
            &self.context_store,
            ContextScopeKind::Project,
            project.as_ref(),
        )?;

        let mut peers = if let Some(proj) = &project {
            self.context_store
                .list_peer_links(&proj.id, &proj.path, &self_host_id, |tpid| {
                    all_projects
                        .iter()
                        .find(|p| p.id == tpid)
                        .map(|p| p.path.clone())
                })?
        } else {
            Vec::new()
        };

        let mut global_conns: Vec<_> = if let Some(proj) = &project {
            let proj_cfg = inspect_project_config_fast(
                &self.context_store,
                &self_host_id,
                proj,
                &all_projects,
            )?;
            let allowed = effective_project_global_connectors(&local_conns, &env_cfg, &proj_cfg);
            local_conns
                .into_iter()
                .filter(|c| allowed.contains(&c.id))
                .collect()
        } else if has_session_caller {
            // Projectless / unresolvable Agent session: fail closed on global connectors!
            Vec::new()
        } else {
            local_conns
                .into_iter()
                .filter(|c| c.enabled && c.scope == ContextScopeKind::Global)
                .collect()
        };

        let mut hosts = vec![PeerHostInfo {
            host_id: self_host_id.clone(),
            host_name: self_host_name.clone(),
            connected: true,
            is_self: true,
        }];

        if self.peer_hub.has_bridge()
            && let Some(proj) = &project
        {
            let caller = build_peer_grant_caller(
                &self.context_store,
                &self_host_id,
                &self_host_name,
                proj,
                None,
            )?;
            if let Ok(PeerQueryResult::ContextPeers {
                hosts: remote_hosts,
                global_connectors: remote_conns,
                peers: validated_peers,
            }) = self
                .peer_hub
                .query(PeerQuery::ContextPeers {
                    caller,
                    peers: peers.clone(),
                })
                .await
            {
                hosts = remote_hosts;
                for rc in remote_conns {
                    if !global_conns.iter().any(|c| c.id == rc.id) {
                        global_conns.push(rc);
                    }
                }
                peers = validated_peers;
            }
        }

        Ok((hosts, global_conns, peers))
    }

    pub(crate) fn handle_context_upsert_note(
        &self,
        scope: ContextScopeKind,
        project_id: Option<String>,
        note_id: Option<String>,
        existing_uri: Option<String>,
        title: String,
        body: String,
    ) -> Result<Response> {
        let (self_host_id, self_host_name) = self.peer_hub.self_identity();
        let redactor = peer_sessions::host_redactor(&self.providers);
        let project = project_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|pid| self.find_project(pid))
            .transpose()?;
        let detail = upsert_user_note(
            &self.context_store,
            &redactor,
            UpsertUserNoteParams {
                host_id: &self_host_id,
                host_name: &self_host_name,
                scope,
                project: project.as_ref(),
                note_id: note_id.as_deref(),
                existing_uri: existing_uri.as_deref(),
                title: &title,
                body: &body,
            },
        )?;
        Ok(Response::ContextItem {
            detail: Box::new(detail),
        })
    }

    pub(crate) fn handle_context_delete_item(
        &self,
        uri: String,
        project_id: Option<String>,
    ) -> Result<Response> {
        if let Some(connector_id) = uri.strip_prefix("clear-connector:") {
            if let Some(pid) = project_id.as_deref().filter(|s| !s.is_empty()) {
                let proj = self.find_project(pid)?;
                let (rk, _) = derive_repo_key_and_common_git_dir(Path::new(&proj.path));
                self.context_store.delete_items_by_scope_and_connector(
                    ContextScopeKind::Project,
                    pid,
                    connector_id,
                )?;
                if let Some(repo_key) = rk {
                    self.context_store.delete_items_by_scope_and_connector(
                        ContextScopeKind::Repo,
                        &repo_key,
                        connector_id,
                    )?;
                }
            } else {
                self.context_store.delete_items_by_scope_and_connector(
                    ContextScopeKind::Global,
                    "global",
                    connector_id,
                )?;
            }
            return Ok(Response::Ok);
        }
        if let Some(rest) = uri.split("/peer/").nth(1)
            && let Some((peer_host, peer_proj)) = rest.split_once('/')
            && let Some(pid) = project_id.as_deref().filter(|s| !s.is_empty())
        {
            self.context_store
                .unbind_peer_link(pid, peer_host, peer_proj)?;
            return Ok(Response::Ok);
        }
        if uri.contains("/doc/") {
            bail!("项目受监听文档由文件系统自动同步，请通过修改受监听目录或排除规则移除");
        }
        self.context_store.delete_item(&uri)?;
        Ok(Response::Ok)
    }

    pub(crate) async fn handle_context_refresh(
        &self,
        scope: ContextScopeKind,
        project_id: Option<String>,
        uri: Option<String>,
    ) -> Result<Response> {
        let (self_host_id, self_host_name) = self.peer_hub.self_identity();
        let redactor = peer_sessions::host_redactor(&self.providers);

        if let Some(cid) = uri
            .as_deref()
            .and_then(|s| s.strip_prefix("connector:"))
            .filter(|s| !s.is_empty())
        {
            let _ = sync_global_plugins(&self.context_store, &redactor, &self_host_id, Some(cid))
                .await?;
            return Ok(Response::Ok);
        }
        if let Some(target_uri) = uri.as_deref().filter(|s| s.starts_with("ctx://global/")) {
            let detail = resolve_external_url(
                &self.context_store,
                &redactor,
                &self_host_id,
                target_uri,
                None,
                None,
            )
            .await?;
            return Ok(Response::ContextItem {
                detail: Box::new(detail),
            });
        }
        if scope == ContextScopeKind::Global {
            let _ =
                sync_global_plugins(&self.context_store, &redactor, &self_host_id, None).await?;
            return Ok(Response::Ok);
        }
        if let Some(pid) = project_id.as_deref().filter(|s| !s.is_empty()) {
            let proj = self.find_project(pid)?;
            let all_projects = self.all_visible_projects()?;
            let mut cfg = reconcile_project_docs(
                &self.context_store,
                &redactor,
                &self_host_id,
                &self_host_name,
                &proj,
            )?;
            cfg.peers = self.context_store.list_peer_links(
                &proj.id,
                &proj.path,
                &self_host_id,
                |tpid| {
                    all_projects
                        .iter()
                        .find(|p| p.id == tpid)
                        .map(|p| p.path.clone())
                },
            )?;
            return Ok(Response::ContextProjectConfig {
                config: Box::new(cfg),
            });
        }
        Ok(Response::Ok)
    }

    pub(crate) fn handle_context_save_project_config(
        &self,
        input: ProjectContextConfigInput,
    ) -> Result<Response> {
        let (self_host_id, self_host_name) = self.peer_hub.self_identity();
        let redactor = peer_sessions::host_redactor(&self.providers);
        let project = self.find_project(&input.project_id)?;
        let all_projects = self.all_visible_projects()?;
        let cfg = save_project_context_config(
            &self.context_store,
            &redactor,
            &self_host_id,
            &self_host_name,
            &project,
            &input,
            |tpid| {
                all_projects
                    .iter()
                    .find(|p| p.id == tpid)
                    .map(|p| p.path.clone())
            },
        )?;
        if self_host_id == "local" {
            let _ = self
                .context_store
                .upsert_hub_project_policy(&HubProjectPolicy {
                    host_id: "local".to_owned(),
                    project_id: project.id.clone(),
                    path_fingerprint: cfg.path_fingerprint.clone(),
                    reauth_required: cfg.path_changed_reauth_required,
                    inherit_env_defaults: cfg.inherit_env_defaults,
                    enabled_global_connectors: cfg.enabled_global_connectors.clone(),
                    disabled_global_connectors: cfg.disabled_global_connectors.clone(),
                });
        }
        Ok(Response::ContextProjectConfig {
            config: Box::new(cfg),
        })
    }

    pub(crate) fn handle_context_save_env_defaults(
        &self,
        default_global_connectors: Vec<String>,
    ) -> Result<Response> {
        self.context_store
            .save_env_config(&default_global_connectors)?;
        let config = self.context_store.get_env_config()?.unwrap_or_default();
        Ok(Response::ContextEnvConfig { config })
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn handle_context_bind_peer(
        &self,
        project_id: String,
        peer_host_id: String,
        peer_host_name: String,
        peer_project_id: String,
        peer_project_name: String,
        peer_project_path: String,
        peer_path_fingerprint: String,
    ) -> Result<Response> {
        let (self_host_id, self_host_name) = self.peer_hub.self_identity();
        let redactor = peer_sessions::host_redactor(&self.providers);
        let project = self.find_project(&project_id)?;
        let all_projects = self.all_visible_projects()?;
        if peer_host_id == self_host_id && peer_project_id == project_id {
            bail!("不能将项目关联到自身");
        }
        let effective_peer_fp = if peer_host_id == self_host_id {
            let target = self.find_project(&peer_project_id)?;
            canonical_path_fingerprint(&target.path)
        } else if peer_path_fingerprint.trim().is_empty() {
            canonical_path_fingerprint(&peer_project_path)
        } else {
            peer_path_fingerprint
        };
        let origin_fp = canonical_path_fingerprint(&project.path);
        self.context_store.bind_peer_link(BindPeerLinkParams {
            project_id: &project.id,
            live_project_path: &project.path,
            peer_host_id: &peer_host_id,
            peer_host_name: &peer_host_name,
            peer_project_id: &peer_project_id,
            peer_project_name: &peer_project_name,
            peer_project_path: &peer_project_path,
            peer_path_fingerprint: &effective_peer_fp,
        })?;
        if peer_host_id == self_host_id {
            let _ = self
                .context_store
                .upsert_inbound_peer_grant(&InboundPeerGrant {
                    target_project_id: peer_project_id.clone(),
                    target_path_fingerprint: effective_peer_fp.clone(),
                    origin_host_id: self_host_id.clone(),
                    origin_project_id: project.id.clone(),
                    origin_path_fingerprint: origin_fp.clone(),
                });
        }
        if self_host_id == "local" {
            let _ = self.context_store.upsert_hub_peer_grant(&HubPeerGrant {
                origin_host_id: "local".to_owned(),
                origin_project_id: project.id.clone(),
                origin_path_fingerprint: origin_fp,
                target_host_id: peer_host_id,
                target_project_id: peer_project_id,
                target_path_fingerprint: effective_peer_fp,
            });
        }
        let mut cfg = reconcile_project_docs(
            &self.context_store,
            &redactor,
            &self_host_id,
            &self_host_name,
            &project,
        )?;
        cfg.peers = self.context_store.list_peer_links(
            &project.id,
            &project.path,
            &self_host_id,
            |tpid| {
                all_projects
                    .iter()
                    .find(|p| p.id == tpid)
                    .map(|p| p.path.clone())
            },
        )?;
        Ok(Response::ContextProjectConfig {
            config: Box::new(cfg),
        })
    }

    pub(crate) fn handle_context_unbind_peer(
        &self,
        project_id: String,
        peer_host_id: String,
        peer_project_id: String,
    ) -> Result<Response> {
        let (self_host_id, self_host_name) = self.peer_hub.self_identity();
        let redactor = peer_sessions::host_redactor(&self.providers);
        let project = self.find_project(&project_id)?;
        let all_projects = self.all_visible_projects()?;
        self.context_store
            .unbind_peer_link(&project_id, &peer_host_id, &peer_project_id)?;
        if peer_host_id == self_host_id {
            let _ = self.context_store.remove_inbound_peer_grant(
                &peer_project_id,
                &self_host_id,
                &project_id,
            );
        }
        if self_host_id == "local" {
            let _ = self.context_store.remove_hub_peer_grant(
                "local",
                &project_id,
                &peer_host_id,
                &peer_project_id,
            );
        }
        let mut cfg = reconcile_project_docs(
            &self.context_store,
            &redactor,
            &self_host_id,
            &self_host_name,
            &project,
        )?;
        cfg.peers = self.context_store.list_peer_links(
            &project.id,
            &project.path,
            &self_host_id,
            |tpid| {
                all_projects
                    .iter()
                    .find(|p| p.id == tpid)
                    .map(|p| p.path.clone())
            },
        )?;
        Ok(Response::ContextProjectConfig {
            config: Box::new(cfg),
        })
    }

    pub(crate) fn handle_context_set_connector_enabled(
        &self,
        connector_id: String,
        enabled: bool,
    ) -> Result<Response> {
        self.context_store
            .set_connector_enabled(&connector_id, enabled)?;
        let (summaries, _, _) =
            list_connector_summaries(&self.context_store, ContextScopeKind::Global, None)?;
        let connector = summaries
            .into_iter()
            .find(|c| c.id == connector_id)
            .with_context(|| format!("未找到连接器 `{connector_id}`"))?;
        Ok(Response::ContextConnectorUpdated {
            connector: Box::new(connector),
        })
    }

    pub(crate) async fn handle_context_test_connector(
        &self,
        connector_id: String,
        resolve_target: Option<String>,
    ) -> Result<Response> {
        let (self_host_id, _) = self.peer_hub.self_identity();
        let redactor = peer_sessions::host_redactor(&self.providers);
        let result = test_connector(
            &self.context_store,
            &redactor,
            &self_host_id,
            &connector_id,
            resolve_target.as_deref(),
        )
        .await?;
        Ok(Response::ContextConnectorTested {
            result: Box::new(result),
        })
    }

    pub(crate) fn handle_context_get_task_state(&self, session_id: String) -> Result<Response> {
        let project_id = db(&self.database, |d| Ok(d.session(&session_id)?.project_id))?;
        let state = self
            .context_store
            .get_task_state(&session_id, &project_id)?;
        Ok(Response::ContextTaskState {
            state: Box::new(state),
        })
    }

    pub(crate) fn handle_context_update_task_state(
        &self,
        patch: TaskContextPatch,
    ) -> Result<Response> {
        let (self_host_id, _) = self.peer_hub.self_identity();
        let project_id = db(&self.database, |d| {
            Ok(d.session(&patch.session_id)?.project_id)
        })?;
        let store = &self.context_store;
        let state = store.apply_task_patch(&project_id, &patch, |uri| {
            if let Ok(Some(detail)) = store.read_item_detail(uri, None, None, &self_host_id, None) {
                TaskContextMount {
                    uri: uri.to_owned(),
                    title: detail.item.title,
                    connector_id: detail.item.connector_id,
                    connector_name: detail.item.connector_name,
                    trust_tier: detail.item.trust_tier,
                    pinned_at: now_epoch_secs(),
                }
            } else {
                TaskContextMount {
                    uri: uri.to_owned(),
                    title: uri.rsplit('/').next().unwrap_or(uri).to_owned(),
                    connector_id: crate::context_docs::infer_connector_id_from_uri(uri),
                    connector_name: crate::context_docs::infer_connector_label_from_uri(uri),
                    trust_tier: crate::context_docs::infer_trust_tier_from_uri(uri),
                    pinned_at: now_epoch_secs(),
                }
            }
        })?;
        Ok(Response::ContextTaskState {
            state: Box::new(state),
        })
    }

    pub(crate) fn handle_stage_context_snapshots(
        &self,
        session_id: String,
        items: Vec<ContextItemDetail>,
    ) -> Result<Response> {
        let sid = session_id.trim();
        if sid.is_empty() || sid == "*" {
            bail!("invalid_session: 离线快照必须绑定具体的任务会话 ID");
        }
        let (self_host_id, _) = self.peer_hub.self_identity();
        let all_projects = self.all_visible_projects()?;
        let session = db(&self.database, |d| d.session(sid))
            .map_err(|_| anyhow::anyhow!("session_not_found: 未找到目标会话 `{sid}`"))?;
        let policy = self.resolve_caller_context_policy(
            &self_host_id,
            &all_projects,
            Some(&session.project_id),
            Some(sid),
        )?;
        let Some(project) = &policy.resolved_project else {
            bail!("authorization_denied: 无项目归属的会话不允许接收跨主机上下文快照");
        };
        let links = self.context_store.list_peer_links(
            &project.id,
            &project.path,
            &self_host_id,
            |tpid| {
                all_projects
                    .iter()
                    .find(|p| p.id == tpid)
                    .map(|p| p.path.clone())
            },
        )?;

        let redactor = peer_sessions::host_redactor(&self.providers);
        let mut authorized_items = Vec::with_capacity(items.len());

        for mut item in items {
            if item.body.len() > MAX_STORED_BODY_BYTES {
                bail!(
                    "snapshot_too_large: 快照 `{}` 正文超过 256 KiB 上限（当前 {} 字节）",
                    item.item.uri,
                    item.body.len()
                );
            }
            let trimmed_uri = item.item.uri.trim();
            if trimmed_uri.starts_with("ctx://global/") {
                if policy.path_changed_reauth_required {
                    bail!(
                        "authorization_invalidated_path_changed: 当前项目目录已变更，请重新确认全局连接器授权后再发送全局引用"
                    );
                }
                let cid = crate::context_docs::infer_connector_id_from_uri(trimmed_uri);
                if !policy.global_read_filter.allows_candidate(&cid) {
                    bail!(
                        "authorization_denied: 目标项目 `{}` 未启用全局连接器 `{cid}`，已拒绝写入快照 `{trimmed_uri}`",
                        project.name
                    );
                }
            } else {
                let without = trimmed_uri
                    .strip_prefix("ctx://")
                    .context("上下文快照 URI 必须以 `ctx://` 开头")?;
                let mut segs = without.split('/');
                let uri_host = segs.next().unwrap_or("");
                let proj_sel = segs.next().unwrap_or("");
                let is_local_uri_host = uri_host == self_host_id || uri_host == "self";
                let persisted_owner_id = if is_local_uri_host {
                    let base_lookup = match trimmed_uri.split_once('#') {
                        Some((b, _)) if !trimmed_uri.contains("/session/") => b,
                        _ => trimmed_uri,
                    };
                    self.context_store
                        .get_item_ownership(base_lookup)?
                        .and_then(|o| {
                            if o.scope_kind == ContextScopeKind::Project {
                                Some(o.scope_id)
                            } else {
                                o.origin_project_id
                            }
                        })
                } else if item.item.scope_kind == ContextScopeKind::Project
                    && !item.item.scope_id.trim().is_empty()
                {
                    Some(item.item.scope_id.clone())
                } else {
                    item.item
                        .origin_project_id
                        .clone()
                        .filter(|s| !s.trim().is_empty())
                };

                let same_project = if is_local_uri_host {
                    if let Some(owner_id) = persisted_owner_id.as_deref() {
                        owner_id == project.id
                    } else {
                        project_matches_uri_selector(project, proj_sel)
                    }
                } else {
                    false
                };
                if !same_project {
                    let target_peer_host = if is_local_uri_host {
                        self_host_id.as_str()
                    } else {
                        uri_host
                    };
                    let matched = links
                        .iter()
                        .find(|l| {
                            l.peer_host_id == target_peer_host
                                && if let Some(owner_id) = persisted_owner_id.as_deref() {
                                    l.peer_project_id == owner_id
                                } else {
                                    let fake_proj = Project {
                                        id: l.peer_project_id.clone(),
                                        name: l.peer_project_name.clone(),
                                        path: l.peer_project_path.clone(),
                                    };
                                    project_matches_uri_selector(&fake_proj, proj_sel)
                                }
                        })
                        .with_context(|| {
                            format!(
                                "authorization_denied: 目标项目 `{}` 未关联 `{uri_host}/{proj_sel}`，已拒绝写入跨主机快照",
                                project.name
                            )
                        })?;
                    if !matched.valid {
                        bail!(
                            "{}",
                            matched
                                .invalidation_reason
                                .as_deref()
                                .unwrap_or("authorization_invalidated_path_changed")
                        );
                    }
                }
            }
            redact_item_summary(&redactor, &mut item.item);
            item.body = peer_sessions::redact_outbound_text(&redactor, &item.body);
            if item.body.len() > MAX_STORED_BODY_BYTES {
                bail!(
                    "snapshot_too_large: 快照 `{}` 脱敏后正文超过 256 KiB 上限（当前 {} 字节）",
                    item.item.uri,
                    item.body.len()
                );
            }
            item.envelope.clear();
            authorized_items.push(item);
        }

        self.context_store.stage_snapshots(sid, &authorized_items)?;
        Ok(Response::Ok)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn handle_context_hub_sync_grant(
        &self,
        origin_host_id: String,
        origin_project_id: String,
        origin_path_fingerprint: String,
        target_host_id: String,
        target_project_id: String,
        target_path_fingerprint: String,
        revoke: bool,
    ) -> Result<Response> {
        let (self_host_id, _) = self.peer_hub.self_identity();
        if revoke {
            if self_host_id == "local" {
                self.context_store.remove_hub_peer_grant(
                    &origin_host_id,
                    &origin_project_id,
                    &target_host_id,
                    &target_project_id,
                )?;
            }
            if target_host_id == self_host_id {
                self.context_store.remove_inbound_peer_grant(
                    &target_project_id,
                    &origin_host_id,
                    &origin_project_id,
                )?;
            }
            return Ok(Response::Ok);
        }

        let effective_target_fp = if target_host_id == self_host_id {
            let target_proj = self.find_project(&target_project_id)?;
            canonical_path_fingerprint(&target_proj.path)
        } else {
            target_path_fingerprint
        };
        if origin_host_id.trim().is_empty()
            || origin_project_id.trim().is_empty()
            || origin_path_fingerprint.trim().is_empty()
            || target_host_id.trim().is_empty()
            || target_project_id.trim().is_empty()
            || effective_target_fp.trim().is_empty()
        {
            bail!("关联授权缺少源项目或目标项目的身份及路径指纹");
        }

        if self_host_id == "local" {
            self.context_store.upsert_hub_peer_grant(&HubPeerGrant {
                origin_host_id: origin_host_id.clone(),
                origin_project_id: origin_project_id.clone(),
                origin_path_fingerprint: origin_path_fingerprint.clone(),
                target_host_id: target_host_id.clone(),
                target_project_id: target_project_id.clone(),
                target_path_fingerprint: effective_target_fp.clone(),
            })?;
        }
        if target_host_id == self_host_id {
            self.context_store
                .upsert_inbound_peer_grant(&InboundPeerGrant {
                    target_project_id,
                    target_path_fingerprint: effective_target_fp,
                    origin_host_id,
                    origin_project_id,
                    origin_path_fingerprint,
                })?;
        }
        Ok(Response::Ok)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn handle_context_hub_sync_project_policy(
        &self,
        host_id: String,
        project_id: String,
        path_fingerprint: String,
        inherit_env_defaults: bool,
        enabled_global_connectors: Vec<String>,
        disabled_global_connectors: Vec<String>,
        bootstrap_only: bool,
    ) -> Result<Response> {
        if host_id.trim().is_empty()
            || project_id.trim().is_empty()
            || path_fingerprint.trim().is_empty()
        {
            bail!("项目全局连接器策略同步缺少主机、项目或路径指纹");
        }
        if !bootstrap_only {
            if let Some(live_fp) = path_fingerprint.strip_prefix("invalidated:reauth_required:") {
                self.context_store.sync_hub_reauth_required_for_live_fp(
                    &host_id,
                    &project_id,
                    live_fp,
                )?;
                return Ok(Response::Ok);
            }
            if path_fingerprint == "invalidated:project_removed" {
                self.context_store
                    .quarantine_hub_project_policy_on_remove(&host_id, &project_id)?;
                return Ok(Response::Ok);
            }
            if path_fingerprint.starts_with("invalidated:") {
                self.context_store
                    .quarantine_hub_project_policy(&host_id, &project_id)?;
                return Ok(Response::Ok);
            }
        }
        if bootstrap_only {
            self.context_store.bootstrap_hub_project_policy(
                &host_id,
                &project_id,
                &path_fingerprint,
            )?;
        } else {
            self.context_store
                .upsert_hub_project_policy(&HubProjectPolicy {
                    host_id,
                    project_id,
                    path_fingerprint,
                    reauth_required: false,
                    inherit_env_defaults,
                    enabled_global_connectors,
                    disabled_global_connectors,
                })?;
        }
        Ok(Response::Ok)
    }

    pub(crate) fn handle_context_hub_verify_access(
        &self,
        origin_host_id: String,
        origin_project_id: String,
        origin_path_fingerprint: String,
        target_host_id: Option<String>,
        target_project_id: Option<String>,
    ) -> Result<Response> {
        let (conns, env_cfg, _) =
            list_connector_summaries(&self.context_store, ContextScopeKind::Global, None)?;
        let enabled_global: BTreeSet<String> = conns
            .iter()
            .filter(|c| {
                c.enabled && (c.scope == ContextScopeKind::Global || c.id == BUILTIN_NOTES_ID)
            })
            .map(|c| c.id.clone())
            .collect();

        let mut project_policy_registered = true;
        let allowed_global_connectors: Vec<String> = if origin_project_id.trim().is_empty() {
            Vec::new()
        } else if origin_host_id == "local" {
            let proj = self.find_project(&origin_project_id)?;
            let live_fp = canonical_path_fingerprint(&proj.path);
            if !origin_path_fingerprint.is_empty() && live_fp != origin_path_fingerprint {
                bail!("authorization_invalidated_path_changed: 源项目目录已变更，请重新确认授权");
            }
            let all_projects = self.all_visible_projects()?;
            let proj_cfg =
                inspect_project_config_fast(&self.context_store, "local", &proj, &all_projects)?;
            effective_project_global_connectors(&conns, &env_cfg, &proj_cfg)
                .intersection(&enabled_global)
                .cloned()
                .collect()
        } else if let Some(policy) = self
            .context_store
            .get_hub_project_policy(&origin_host_id, &origin_project_id)?
        {
            let checking_peer_grant = target_host_id
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty());
            if !policy.path_fingerprint.is_empty() {
                if origin_path_fingerprint.trim().is_empty() {
                    if !checking_peer_grant {
                        bail!(
                            "authorization_invalidated_path_changed: 远端项目目录已变更，桌面端全局连接器授权已失效"
                        );
                    }
                } else if policy.path_fingerprint != origin_path_fingerprint {
                    self.context_store.sync_hub_reauth_required_for_live_fp(
                        &origin_host_id,
                        &origin_project_id,
                        &origin_path_fingerprint,
                    )?;
                    if !checking_peer_grant {
                        bail!(
                            "authorization_invalidated_path_changed: 远端项目目录已变更，桌面端全局连接器授权已失效"
                        );
                    }
                }
            }
            if policy.reauth_required
                || (!policy.path_fingerprint.is_empty()
                    && policy.path_fingerprint != origin_path_fingerprint)
            {
                Vec::new()
            } else {
                let mut set: BTreeSet<String> = if policy.inherit_env_defaults {
                    env_cfg
                        .default_global_connectors
                        .iter()
                        .filter(|id| enabled_global.contains(*id))
                        .cloned()
                        .collect()
                } else {
                    BTreeSet::new()
                };
                for add in &policy.enabled_global_connectors {
                    if enabled_global.contains(add) {
                        set.insert(add.clone());
                    }
                }
                for rem in &policy.disabled_global_connectors {
                    set.remove(rem);
                }
                set.into_iter().collect()
            }
        } else {
            project_policy_registered = false;
            Vec::new()
        };

        let mut expected_target_path_fingerprint = None;
        let mut authorized_target_project_ids = Vec::new();

        if let Some(th) = target_host_id.as_deref().filter(|s| !s.is_empty()) {
            if origin_project_id.trim().is_empty() || origin_path_fingerprint.trim().is_empty() {
                bail!("authorization_denied: 跨主机上下文访问需要源项目身份与路径指纹授权");
            }
            if let Some(tp) = target_project_id.as_deref().filter(|s| !s.is_empty()) {
                let Some(grant) = self.context_store.get_hub_peer_grant(
                    &origin_host_id,
                    &origin_project_id,
                    th,
                    tp,
                )?
                else {
                    bail!(
                        "authorization_denied: 桌面端未授权 `{origin_host_id}/{origin_project_id}` 访问 `{th}/{tp}`"
                    );
                };
                if grant.origin_path_fingerprint != origin_path_fingerprint {
                    bail!(
                        "authorization_invalidated_path_changed: 源项目目录已变更，跨主机关联授权已失效"
                    );
                }
                if th == "local" {
                    let target_proj = self.find_project(tp).map_err(|_| {
                        anyhow::anyhow!("authorization_denied: 目标项目不存在或已被移除")
                    })?;
                    let live_target_fp = canonical_path_fingerprint(&target_proj.path);
                    if live_target_fp != grant.target_path_fingerprint {
                        bail!(
                            "authorization_invalidated_path_changed: 目标项目 `{}` 目录已变更，跨主机关联授权已失效",
                            target_proj.name
                        );
                    }
                }
                authorized_target_project_ids.push(tp.to_owned());
                expected_target_path_fingerprint = Some(grant.target_path_fingerprint);
            } else {
                authorized_target_project_ids =
                    self.context_store.list_hub_target_projects_for_host(
                        &origin_host_id,
                        &origin_project_id,
                        &origin_path_fingerprint,
                        th,
                    )?;
            }
        }

        Ok(Response::ContextHubAccess {
            allowed_global_connectors,
            expected_target_path_fingerprint,
            authorized_target_project_ids,
            project_policy_registered,
        })
    }

    /// Ingest a non-blocking lifecycle hook datagram (`latte-context hook <event>`).
    pub(crate) fn handle_context_hook_ingest(
        &self,
        caller_session_id: Option<&str>,
        hook_event: &str,
        payload_json: Option<&str>,
    ) -> Result<TaskContextState> {
        let redactor = peer_sessions::host_redactor(&self.providers);
        let parsed_payload: serde_json::Value = payload_json
            .and_then(|raw| serde_json::from_str(raw).ok())
            .unwrap_or_else(|| serde_json::json!({}));
        let sid = caller_session_id
            .filter(|s| !s.is_empty())
            .or_else(|| parsed_payload.get("session_id").and_then(|v| v.as_str()))
            .unwrap_or("standalone");
        let project_id = db(&self.database, |d| {
            Ok(d.session(sid)
                .ok()
                .map(|s| s.project_id)
                .unwrap_or_else(|| "standalone".to_owned()))
        })
        .unwrap_or_else(|_| "standalone".to_owned());

        let mut state = self.context_store.get_task_state(sid, &project_id)?;
        match hook_event {
            "prompt" | "session-start" => {
                if let Some(goal) = parsed_payload
                    .get("prompt")
                    .or_else(|| parsed_payload.get("goal"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    && state.goal.is_empty()
                {
                    state.goal = peer_sessions::redact_outbound_text(&redactor, goal)
                        .chars()
                        .take(280)
                        .collect();
                }
            }
            "pre-tool" | "post-tool" => {
                if let Some(fp) = parsed_payload
                    .get("file_path")
                    .or_else(|| {
                        parsed_payload
                            .get("tool_input")
                            .and_then(|i| i.get("file_path"))
                    })
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    let clean_fp = peer_sessions::redact_outbound_text(&redactor, fp);
                    if !state.active_files.contains(&clean_fp) {
                        state.active_files.insert(0, clean_fp);
                        state.active_files.truncate(16);
                    }
                }
            }
            "pre-compact" | "stop" => {
                if let Some(loops) = parsed_payload.get("open_loops").and_then(|v| v.as_array()) {
                    state.open_loops = loops
                        .iter()
                        .filter_map(|v| {
                            v.as_str()
                                .map(|s| peer_sessions::redact_outbound_text(&redactor, s))
                        })
                        .take(16)
                        .collect();
                }
                if let Some(cons) = parsed_payload.get("constraints").and_then(|v| v.as_array()) {
                    state.constraints = cons
                        .iter()
                        .filter_map(|v| {
                            v.as_str()
                                .map(|s| peer_sessions::redact_outbound_text(&redactor, s))
                        })
                        .take(16)
                        .collect();
                }
            }
            _ => {}
        }
        state.updated_at = now_epoch_secs();
        self.context_store.save_task_state(&state)?;
        Ok(state)
    }
}

/// Expose `ContextStore` type alias for `Service` struct initialization.
pub fn open_service_context_store(state_dir: &Path) -> Result<std::sync::Arc<ContextStore>> {
    Ok(std::sync::Arc::new(ContextStore::open(state_dir)?))
}
