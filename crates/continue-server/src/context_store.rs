//! Dedicated WAL SQLite context storage (`context.db` and `global_context.db`),
//! FTS5 lexical indexing with CJK + code-identifier tokenization, Task Control Block (`TCB`),
//! and SHA-256 path-fingerprint-bound peer links.
use crate::context_toml::{EnvelopeProvenance, format_context_envelope};
use anyhow::{Context, Result, bail};
use continue_protocol::{
    ConnectorAuthAction, ConnectorStatusKind, ContextItemDetail, ContextItemSummary,
    ContextPeerLink, ContextScopeKind, ContextSectionSummary, ContextTrustTier,
    EnvironmentContextConfig, TaskContextMount, TaskContextPatch, TaskContextState,
};
use rusqlite::{Connection, OptionalExtension, params, params_from_iter, types::Value as SqlValue};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

/// Maximum single-read body slice returned before setting `truncated = true` and `next_offset`.
pub const MAX_READ_SLICE_BYTES: usize = 16 * 1024;
/// Maximum stored body bytes per context unit (`256 KiB`).
pub const MAX_STORED_BODY_BYTES: usize = 256 * 1024;
/// Maximum items accepted in a single `stage_context_snapshots` batch.
pub const MAX_SNAPSHOTS_PER_BATCH: usize = 32;
/// Maximum serialized JSON bytes for a single compacted snapshot row (single `body` + metadata/escaping headroom).
pub const MAX_SNAPSHOT_ROW_JSON_BYTES: usize = MAX_STORED_BODY_BYTES * 3;

pub const BUILTIN_NOTES_ID: &str = "builtin:notes";
pub const BUILTIN_DOCS_ID: &str = "builtin:project-docs";
pub const BUILTIN_TURNS_ID: &str = "builtin:turn-history";
pub const BUILTIN_PEERS_ID: &str = "builtin:peer-projects";

pub fn now_epoch_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

pub fn sha256_hex(input: &[u8]) -> String {
    format!("{:x}", Sha256::digest(input))
}

/// Compute a canonical SHA-256 `path_fingerprint` for a project directory so any edit to
/// `projects.path` invalidates prior cross-project grants even when `project_id` is unchanged.
pub fn canonical_path_fingerprint(raw_path: &str) -> String {
    let normalized = std::fs::canonicalize(raw_path)
        .unwrap_or_else(|_| lexical_normalize(Path::new(raw_path)))
        .to_string_lossy()
        .into_owned();
    sha256_hex(format!("continue-path-v1:{normalized}").as_bytes())
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Resolve both a host-local `repo_key` (shared across sibling Git worktrees via `commondir`)
/// and the common Git metadata directory (for `.git/info/exclude`) without spawning subprocesses.
pub fn derive_repo_key_and_common_git_dir(
    project_path: &Path,
) -> (Option<String>, Option<PathBuf>) {
    let dot_git = project_path.join(".git");
    let Ok(meta) = std::fs::symlink_metadata(&dot_git) else {
        return (None, None);
    };
    if meta.file_type().is_symlink() {
        return (None, None);
    }
    let common_dir = if meta.is_dir() {
        std::fs::canonicalize(&dot_git).ok()
    } else if meta.is_file() {
        let Ok(raw) = std::fs::read_to_string(&dot_git) else {
            return (None, None);
        };
        let Some(gitdir_rel) = raw
            .lines()
            .find_map(|line| line.trim().strip_prefix("gitdir:"))
            .map(str::trim)
        else {
            return (None, None);
        };
        let gitdir_path = if Path::new(gitdir_rel).is_absolute() {
            PathBuf::from(gitdir_rel)
        } else {
            project_path.join(gitdir_rel)
        };
        let Ok(gitdir_canon) = std::fs::canonicalize(&gitdir_path) else {
            return (None, None);
        };
        let commondir_file = gitdir_canon.join("commondir");
        if let Ok(common_rel) = std::fs::read_to_string(&commondir_file) {
            let trimmed = common_rel.trim();
            let candidate = if Path::new(trimmed).is_absolute() {
                PathBuf::from(trimmed)
            } else {
                gitdir_canon.join(trimmed)
            };
            std::fs::canonicalize(candidate).ok().or(Some(gitdir_canon))
        } else {
            Some(gitdir_canon)
        }
    } else {
        None
    };

    let Some(common) = common_dir else {
        return (None, None);
    };
    let digest = sha256_hex(format!("continue-repo-v1:{}", common.to_string_lossy()).as_bytes());
    (Some(digest[..16].to_owned()), Some(common))
}

/// Produce a slug suitable for `ctx://<host>/<project_slug>/...` URIs.
pub fn slugify_segment(raw: &str) -> String {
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
        format!("p-{}", &sha256_hex(raw.as_bytes())[..8])
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0x3040..=0x30FF
            | 0xAC00..=0xD7AF
            | 0x20000..=0x2EBFF
    )
}

/// Expand text into space-separated normalized tokens covering ASCII words, camelCase / snake_case
/// sub-identifiers, and CJK unigrams + bigrams for deterministic FTS5 matching.
pub fn fts_tokenize_for_index(text: &str) -> String {
    let mut tokens = Vec::new();
    let mut ascii_run = String::new();
    let mut cjk_run: Vec<char> = Vec::new();

    let flush_ascii = |run: &mut String, out: &mut Vec<String>| {
        if run.is_empty() {
            return;
        }
        let lower = run.to_ascii_lowercase();
        out.push(lower.clone());
        // Split camelCase transitions (`TurnProvider` -> `turn`, `provider`).
        let mut sub = String::new();
        let chars: Vec<char> = run.chars().collect();
        for (i, &ch) in chars.iter().enumerate() {
            if i > 0
                && ch.is_ascii_uppercase()
                && (chars[i - 1].is_ascii_lowercase()
                    || (i + 1 < chars.len() && chars[i + 1].is_ascii_lowercase()))
                && !sub.is_empty()
            {
                let part = sub.to_ascii_lowercase();
                if part != lower {
                    out.push(part);
                }
                sub.clear();
            }
            sub.push(ch);
        }
        if !sub.is_empty() {
            let part = sub.to_ascii_lowercase();
            if part != lower {
                out.push(part);
            }
        }
        run.clear();
    };

    let flush_cjk = |run: &mut Vec<char>, out: &mut Vec<String>| {
        if run.is_empty() {
            return;
        }
        for &ch in run.iter() {
            out.push(ch.to_string());
        }
        for pair in run.windows(2) {
            let mut bi = String::with_capacity(8);
            bi.push(pair[0]);
            bi.push(pair[1]);
            out.push(bi);
        }
        run.clear();
    };

    for ch in text.chars().take(65_536) {
        if ch.is_ascii_alphanumeric() {
            flush_cjk(&mut cjk_run, &mut tokens);
            ascii_run.push(ch);
        } else if is_cjk(ch) {
            flush_ascii(&mut ascii_run, &mut tokens);
            cjk_run.push(ch);
        } else {
            flush_ascii(&mut ascii_run, &mut tokens);
            flush_cjk(&mut cjk_run, &mut tokens);
        }
    }
    flush_ascii(&mut ascii_run, &mut tokens);
    flush_cjk(&mut cjk_run, &mut tokens);
    tokens.join(" ")
}

/// Build an injection-safe FTS5 `MATCH` expression from a user or CLI query string.
pub fn fts_build_match_query(raw_query: &str) -> Option<String> {
    let mut terms = Vec::new();
    let mut seen = BTreeSet::new();
    let mut ascii_run = String::new();
    let mut cjk_run: Vec<char> = Vec::new();

    let push_term = |term: String, seen: &mut BTreeSet<String>, out: &mut Vec<String>| {
        if !term.is_empty() && seen.insert(term.clone()) && out.len() < 16 {
            out.push(term);
        }
    };

    let flush_ascii = |run: &mut String, seen: &mut BTreeSet<String>, out: &mut Vec<String>| {
        if !run.is_empty() {
            push_term(run.to_ascii_lowercase(), seen, out);
            run.clear();
        }
    };

    let flush_cjk = |run: &mut Vec<char>, seen: &mut BTreeSet<String>, out: &mut Vec<String>| {
        if run.len() == 1 {
            push_term(run[0].to_string(), seen, out);
        } else if run.len() >= 2 {
            for pair in run.windows(2) {
                let mut bi = String::with_capacity(8);
                bi.push(pair[0]);
                bi.push(pair[1]);
                push_term(bi, seen, out);
            }
        }
        run.clear();
    };

    for ch in raw_query.chars().take(512) {
        if ch.is_ascii_alphanumeric() {
            flush_cjk(&mut cjk_run, &mut seen, &mut terms);
            ascii_run.push(ch);
        } else if is_cjk(ch) {
            flush_ascii(&mut ascii_run, &mut seen, &mut terms);
            cjk_run.push(ch);
        } else {
            flush_ascii(&mut ascii_run, &mut seen, &mut terms);
            flush_cjk(&mut cjk_run, &mut seen, &mut terms);
        }
    }
    flush_ascii(&mut ascii_run, &mut seen, &mut terms);
    flush_cjk(&mut cjk_run, &mut seen, &mut terms);

    if terms.is_empty() {
        return None;
    }
    let quoted: Vec<String> = terms
        .into_iter()
        .map(|t| {
            let clean = t.replace('"', "");
            if clean.chars().count() >= 2 {
                format!("\"{clean}\"*")
            } else {
                format!("\"{clean}\"")
            }
        })
        .collect();
    Some(quoted.join(" AND "))
}

pub fn estimate_tokens(text: &str) -> u32 {
    // Rough heuristic (~4 UTF-8 bytes per token for mixed code/English/Chinese).
    let est = (text.len() / 4).max(1);
    u32::try_from(est).unwrap_or(u32::MAX)
}

#[derive(Debug, Clone)]
pub struct UpsertContextRecord {
    pub uri: String,
    pub scope_kind: ContextScopeKind,
    pub scope_id: String,
    pub connector_id: String,
    pub connector_name: String,
    pub kind: String,
    pub title: String,
    pub breadcrumb: String,
    pub summary: String,
    pub body: String,
    pub sections: Vec<ContextSectionSummary>,
    pub symbols_and_paths: String,
    pub related_uris: Vec<String>,
    pub rel_path: Option<String>,
    pub line_start: Option<u32>,
    pub line_end: Option<u32>,
    pub trust_tier: ContextTrustTier,
    pub staleness_anchor: Option<String>,
    pub source_updated_at: f64,
    pub origin_host_id: Option<String>,
    pub origin_host_name: Option<String>,
    pub origin_project_id: Option<String>,
    pub origin_project_name: Option<String>,
    pub origin_project_path: Option<String>,
    pub editable: bool,
    pub deletable: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StoredProjectSettings {
    pub filter_digest: String,
    #[serde(default)]
    pub path_fingerprint: String,
    #[serde(default)]
    pub reauth_required: bool,
    pub has_host_override: bool,
    pub watched_dirs: Vec<String>,
    pub include_globs: Vec<String>,
    pub exclude_globs: Vec<String>,
    pub respect_gitignore: bool,
    pub inherit_env_defaults: bool,
    pub enabled_global_connectors: Vec<String>,
    pub disabled_global_connectors: Vec<String>,
    pub repo_key: Option<String>,
}

#[derive(Debug, Clone)]
pub struct StoredConnectorPref {
    pub enabled: Option<bool>,
    pub last_status: Option<ConnectorStatusKind>,
    pub last_message: Option<String>,
    pub auth_action: Option<ConnectorAuthAction>,
}

#[derive(Debug, Clone)]
pub struct StoredItemOwnership {
    pub scope_kind: ContextScopeKind,
    pub scope_id: String,
    pub connector_id: String,
    pub kind: String,
    pub editable: bool,
    pub origin_project_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct DocManifestEntry {
    pub rel_path: String,
    pub mtime_ns: i64,
    pub byte_len: u64,
    pub content_hash: String,
    pub uri: String,
}

/// Thread-safe handle managing both host `context.db` and `global_context.db`.
pub struct ContextStore {
    state_dir: PathBuf,
    host_db: Mutex<Connection>,
    global_db: Mutex<Connection>,
}

impl ContextStore {
    pub fn open(state_dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(state_dir)?;
        let host_path = state_dir.join("context.db");
        let global_path = state_dir.join("global_context.db");
        let host_conn = open_wal_db(&host_path)?;
        let global_conn = open_wal_db(&global_path)?;
        init_common_item_schema(&host_conn)?;
        init_host_specific_schema(&host_conn)?;
        init_common_item_schema(&global_conn)?;
        init_global_specific_schema(&global_conn)?;
        Ok(Self {
            state_dir: state_dir.to_path_buf(),
            host_db: Mutex::new(host_conn),
            global_db: Mutex::new(global_conn),
        })
    }

    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }

    fn lock_host(&self) -> Result<std::sync::MutexGuard<'_, Connection>> {
        self.host_db
            .lock()
            .map_err(|_| anyhow::anyhow!("context.db mutex poisoned"))
    }

    fn lock_global(&self) -> Result<std::sync::MutexGuard<'_, Connection>> {
        self.global_db
            .lock()
            .map_err(|_| anyhow::anyhow!("global_context.db mutex poisoned"))
    }

    pub fn upsert_item(&self, record: &UpsertContextRecord) -> Result<()> {
        if record.scope_kind == ContextScopeKind::Global {
            let mut conn = self.lock_global()?;
            let tx = conn.transaction()?;
            upsert_item_in_tx(&tx, record)?;
            tx.commit()?;
        } else {
            let mut conn = self.lock_host()?;
            let tx = conn.transaction()?;
            upsert_item_in_tx(&tx, record)?;
            tx.commit()?;
        }
        Ok(())
    }

    pub fn delete_item(&self, uri: &str) -> Result<bool> {
        let is_global = uri.starts_with("ctx://global/");
        let mut conn = if is_global {
            self.lock_global()?
        } else {
            self.lock_host()?
        };
        let tx = conn.transaction()?;
        let existed = delete_item_in_tx(&tx, uri)?;
        tx.commit()?;
        Ok(existed)
    }

    pub fn delete_items_by_scope_and_connector(
        &self,
        scope_kind: ContextScopeKind,
        scope_id: &str,
        connector_id: &str,
    ) -> Result<u32> {
        let mut conn = if scope_kind == ContextScopeKind::Global {
            self.lock_global()?
        } else {
            self.lock_host()?
        };
        let tx = conn.transaction()?;
        let uris: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT uri FROM context_items WHERE scope_kind = ?1 AND scope_id = ?2 AND connector_id = ?3",
            )?;
            let rows = stmt
                .query_map(params![scope_kind.as_str(), scope_id, connector_id], |r| {
                    r.get::<_, String>(0)
                })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let mut count = 0u32;
        for uri in uris {
            if delete_item_in_tx(&tx, &uri)? {
                count = count.saturating_add(1);
            }
        }
        tx.commit()?;
        Ok(count)
    }

    pub fn count_items_by_connector(
        &self,
        is_global: bool,
        scope_ids: Option<&[String]>,
    ) -> Result<std::collections::BTreeMap<String, u32>> {
        let conn = if is_global {
            self.lock_global()?
        } else {
            self.lock_host()?
        };
        let mut counts = std::collections::BTreeMap::new();
        if let Some(ids) = scope_ids {
            let mut stmt = conn.prepare(
                "SELECT connector_id, COUNT(*) FROM context_items WHERE scope_id = ?1 GROUP BY connector_id",
            )?;
            for sid in ids {
                let rows = stmt.query_map(params![sid], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?))
                })?;
                for row in rows {
                    let (cid, c) = row?;
                    *counts.entry(cid).or_insert(0) += c;
                }
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT connector_id, COUNT(*) FROM context_items GROUP BY connector_id",
            )?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?)))?;
            for row in rows {
                let (cid, c) = row?;
                *counts.entry(cid).or_insert(0) += c;
            }
        }
        Ok(counts)
    }
}

#[derive(Debug, Clone, Default)]
pub struct ContextItemQuery<'a> {
    pub is_global_db: bool,
    pub allowed_scopes: Option<&'a [(ContextScopeKind, String)]>,
    pub allowed_connectors: Option<&'a BTreeSet<String>>,
    pub connector_filter: Option<&'a str>,
    pub kind_filter: Option<&'a str>,
    pub raw_query: Option<&'a str>,
    pub limit: usize,
}

#[derive(Debug, Clone)]
pub struct BindPeerLinkParams<'a> {
    pub project_id: &'a str,
    pub live_project_path: &'a str,
    pub peer_host_id: &'a str,
    pub peer_host_name: &'a str,
    pub peer_project_id: &'a str,
    pub peer_project_name: &'a str,
    pub peer_project_path: &'a str,
    pub peer_path_fingerprint: &'a str,
}

#[derive(Debug, Clone)]
pub struct InboundPeerGrant {
    pub target_project_id: String,
    pub target_path_fingerprint: String,
    pub origin_host_id: String,
    pub origin_project_id: String,
    pub origin_path_fingerprint: String,
}

#[derive(Debug, Clone)]
pub struct HubPeerGrant {
    pub origin_host_id: String,
    pub origin_project_id: String,
    pub origin_path_fingerprint: String,
    pub target_host_id: String,
    pub target_project_id: String,
    pub target_path_fingerprint: String,
}

#[derive(Debug, Clone)]
pub struct HubProjectPolicy {
    pub host_id: String,
    pub project_id: String,
    pub path_fingerprint: String,
    pub reauth_required: bool,
    pub inherit_env_defaults: bool,
    pub enabled_global_connectors: Vec<String>,
    pub disabled_global_connectors: Vec<String>,
}

impl ContextStore {
    /// List or FTS5-search items inside either `global_context.db` or `context.db`.
    pub fn query_items(&self, params: ContextItemQuery<'_>) -> Result<Vec<ContextItemSummary>> {
        let ContextItemQuery {
            is_global_db,
            allowed_scopes,
            allowed_connectors,
            connector_filter,
            kind_filter,
            raw_query,
            limit,
        } = params;
        if limit == 0 {
            return Ok(Vec::new());
        }
        let conn = if is_global_db {
            self.lock_global()?
        } else {
            self.lock_host()?
        };
        let cap = limit.min(200);
        if allowed_scopes.is_some_and(|s| s.is_empty())
            || allowed_connectors.is_some_and(|c| c.is_empty())
        {
            return Ok(Vec::new());
        }
        let fts_expr = raw_query
            .map(str::trim)
            .filter(|q| !q.is_empty())
            .and_then(fts_build_match_query);

        let build_filter_clause = |alias: &str, sql_params: &mut Vec<SqlValue>| -> String {
            let mut clauses = Vec::new();
            if let Some(scopes) = allowed_scopes {
                let mut scope_ors = Vec::with_capacity(scopes.len());
                for (sk, sid) in scopes {
                    sql_params.push(SqlValue::Text(sk.as_str().to_owned()));
                    let p_sk = sql_params.len();
                    sql_params.push(SqlValue::Text(sid.clone()));
                    let p_sid = sql_params.len();
                    scope_ors.push(format!(
                        "({alias}.scope_kind = ?{p_sk} AND {alias}.scope_id = ?{p_sid})"
                    ));
                }
                clauses.push(format!("({})", scope_ors.join(" OR ")));
            }
            if let Some(allowed) = allowed_connectors {
                let mut placeholders = Vec::with_capacity(allowed.len());
                for cid in allowed {
                    sql_params.push(SqlValue::Text(cid.clone()));
                    placeholders.push(format!("?{}", sql_params.len()));
                }
                clauses.push(format!(
                    "{alias}.connector_id IN ({})",
                    placeholders.join(", ")
                ));
            }
            if let Some(cf) = connector_filter.filter(|s| !s.is_empty()) {
                sql_params.push(SqlValue::Text(cf.to_owned()));
                clauses.push(format!("{alias}.connector_id = ?{}", sql_params.len()));
            }
            if let Some(kf) = kind_filter.filter(|s| !s.is_empty()) {
                sql_params.push(SqlValue::Text(kf.to_owned()));
                clauses.push(format!("{alias}.kind = ?{}", sql_params.len()));
            }
            clauses.join(" AND ")
        };

        let mut results = Vec::new();
        if let Some(match_expr) = fts_expr {
            let mut sql_params = vec![SqlValue::Text(match_expr)];
            let extra_where = build_filter_clause("ci", &mut sql_params);
            let where_suffix = if extra_where.is_empty() {
                String::new()
            } else {
                format!(" AND {extra_where}")
            };
            sql_params.push(SqlValue::Integer(i64::try_from(cap).unwrap_or(200)));
            let limit_idx = sql_params.len();
            let sql = format!(
                "SELECT
                    ci.uri, ci.scope_kind, ci.scope_id, ci.connector_id, ci.connector_name,
                    ci.kind, ci.title, ci.breadcrumb, ci.summary, ci.rel_path,
                    ci.line_start, ci.line_end, ci.trust_tier, ci.staleness_anchor,
                    ci.token_estimate, ci.source_updated_at, ci.ingested_at,
                    ci.origin_host_id, ci.origin_host_name, ci.origin_project_id,
                    ci.origin_project_name, ci.origin_project_path, ci.editable, ci.deletable
                 FROM context_fts
                 JOIN context_items ci ON ci.uri = context_fts.uri
                 WHERE context_fts MATCH ?1{where_suffix}
                 ORDER BY (
                    CASE
                        WHEN ci.kind = 'project_doc' THEN -3.5
                        WHEN ci.kind = 'task_summary' THEN -2.0
                        WHEN ci.kind = 'note' THEN -1.5
                        ELSE 0.0
                    END + bm25(context_fts, 0.0, 8.0, 5.0, 2.5, 1.0)
                 ) ASC,
                 ci.source_updated_at DESC
                 LIMIT ?{limit_idx}"
            );
            let mut stmt = conn.prepare(&sql)?;
            for row in stmt.query_map(params_from_iter(sql_params), row_to_item_summary)? {
                results.push(row?);
            }
            // Fallback substring check on URI if user pasted a literal `ctx://` URI in search box.
            if results.is_empty()
                && let Some(q) = raw_query.map(str::trim).filter(|q| q.starts_with("ctx://"))
            {
                let mut uri_params = vec![SqlValue::Text(format!("%{q}%"))];
                let extra_where = build_filter_clause("ci", &mut uri_params);
                let where_suffix = if extra_where.is_empty() {
                    String::new()
                } else {
                    format!(" AND {extra_where}")
                };
                uri_params.push(SqlValue::Integer(i64::try_from(cap).unwrap_or(100)));
                let limit_idx = uri_params.len();
                let uri_sql = format!(
                    "SELECT
                        ci.uri, ci.scope_kind, ci.scope_id, ci.connector_id, ci.connector_name,
                        ci.kind, ci.title, ci.breadcrumb, ci.summary, ci.rel_path,
                        ci.line_start, ci.line_end, ci.trust_tier, ci.staleness_anchor,
                        ci.token_estimate, ci.source_updated_at, ci.ingested_at,
                        ci.origin_host_id, ci.origin_host_name, ci.origin_project_id,
                        ci.origin_project_name, ci.origin_project_path, ci.editable, ci.deletable
                     FROM context_items ci
                     WHERE ci.uri LIKE ?1{where_suffix}
                     ORDER BY ci.source_updated_at DESC
                     LIMIT ?{limit_idx}"
                );
                let mut uri_stmt = conn.prepare(&uri_sql)?;
                for row in uri_stmt.query_map(params_from_iter(uri_params), row_to_item_summary)? {
                    results.push(row?);
                }
            }
        } else {
            let mut sql_params = Vec::new();
            let extra_where = build_filter_clause("ci", &mut sql_params);
            let where_clause = if extra_where.is_empty() {
                String::new()
            } else {
                format!("WHERE {extra_where}")
            };
            sql_params.push(SqlValue::Integer(i64::try_from(cap).unwrap_or(200)));
            let limit_idx = sql_params.len();
            let sql = format!(
                "SELECT
                    ci.uri, ci.scope_kind, ci.scope_id, ci.connector_id, ci.connector_name,
                    ci.kind, ci.title, ci.breadcrumb, ci.summary, ci.rel_path,
                    ci.line_start, ci.line_end, ci.trust_tier, ci.staleness_anchor,
                    ci.token_estimate, ci.source_updated_at, ci.ingested_at,
                    ci.origin_host_id, ci.origin_host_name, ci.origin_project_id,
                    ci.origin_project_name, ci.origin_project_path, ci.editable, ci.deletable
                 FROM context_items ci
                 {where_clause}
                 ORDER BY
                    CASE
                        WHEN ci.kind = 'note' THEN 0
                        WHEN ci.kind = 'project_doc' THEN 1
                        WHEN ci.kind = 'external_slice' THEN 2
                        WHEN ci.kind = 'task_summary' THEN 3
                        ELSE 4
                    END ASC,
                    ci.source_updated_at DESC,
                    ci.uri ASC
                 LIMIT ?{limit_idx}"
            );
            let mut stmt = conn.prepare(&sql)?;
            for row in stmt.query_map(params_from_iter(sql_params), row_to_item_summary)? {
                results.push(row?);
            }
        }
        Ok(results)
    }

    /// Read a stored item with optional `#section` / `--section` and `--offset` pagination.
    pub fn read_item_detail(
        &self,
        base_uri: &str,
        section: Option<&str>,
        offset: Option<u32>,
        current_host_id: &str,
        current_target_label: Option<&str>,
    ) -> Result<Option<ContextItemDetail>> {
        self.read_item_detail_ext(
            base_uri,
            section,
            offset,
            false,
            current_host_id,
            current_target_label,
        )
    }

    pub fn read_item_detail_ext(
        &self,
        base_uri: &str,
        section: Option<&str>,
        offset: Option<u32>,
        full_body: bool,
        current_host_id: &str,
        current_target_label: Option<&str>,
    ) -> Result<Option<ContextItemDetail>> {
        let is_global = base_uri.starts_with("ctx://global/");
        let conn = if is_global {
            self.lock_global()?
        } else {
            self.lock_host()?
        };
        let row = conn
            .query_row(
                "SELECT
                    uri, scope_kind, scope_id, connector_id, connector_name,
                    kind, title, breadcrumb, summary, rel_path,
                    line_start, line_end, trust_tier, staleness_anchor,
                    token_estimate, source_updated_at, ingested_at,
                    origin_host_id, origin_host_name, origin_project_id,
                    origin_project_name, origin_project_path, editable, deletable,
                    body, sections_json, related_uris_json
                 FROM context_items
                 WHERE uri = ?1",
                params![base_uri],
                |r| {
                    let item = row_to_item_summary(r)?;
                    let body: String = r.get(24)?;
                    let sections_raw: String = r.get(25)?;
                    let related_raw: String = r.get(26)?;
                    Ok((item, body, sections_raw, related_raw))
                },
            )
            .optional()?;
        let Some((item, stored_body, sections_raw, related_raw)) = row else {
            return Ok(None);
        };
        let sections: Vec<ContextSectionSummary> =
            serde_json::from_str(&sections_raw).unwrap_or_default();
        let related_uris: Vec<String> = serde_json::from_str(&related_raw).unwrap_or_default();

        let selected_body = if let Some(sec_sel) = section.map(str::trim).filter(|s| !s.is_empty())
        {
            slice_body_by_section(&stored_body, &sections, sec_sel)
                .unwrap_or_else(|| stored_body.clone())
        } else {
            stored_body
        };

        let byte_start = clamp_char_boundary(&selected_body, offset.unwrap_or(0) as usize);
        let remaining = &selected_body[byte_start..];
        let (body_slice, truncated, next_offset) =
            if !full_body && remaining.len() > MAX_READ_SLICE_BYTES {
                let cut = clamp_char_boundary(remaining, MAX_READ_SLICE_BYTES);
                let next = u32::try_from(byte_start + cut).ok();
                (remaining[..cut].to_owned(), true, next)
            } else {
                (remaining.to_owned(), false, None)
            };

        let display_uri = match section.map(str::trim).filter(|s| !s.is_empty()) {
            Some(sec) => format!("{base_uri}#{sec}"),
            None => item.uri.clone(),
        };
        let envelope = format_context_envelope(
            &EnvelopeProvenance {
                uri: &display_uri,
                connector_id: &item.connector_id,
                trust: item.trust_tier,
                origin_host_id: item.origin_host_id.as_deref(),
                origin_host_name: item.origin_host_name.as_deref(),
                origin_project_name: item.origin_project_name.as_deref(),
                origin_project_path: item.origin_project_path.as_deref(),
                current_host_id,
                current_target_label,
            },
            &body_slice,
        );

        Ok(Some(ContextItemDetail {
            item,
            body: body_slice,
            envelope,
            sections,
            related_uris,
            truncated,
            next_offset,
        }))
    }

    pub fn has_live_doc_manifest(&self, project_id: &str, rel_path: &str) -> Result<bool> {
        let conn = self.lock_host()?;
        let found: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM project_doc_manifests WHERE project_id = ?1 AND rel_path = ?2",
                params![project_id, rel_path],
                |r| r.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }

    pub fn get_item_ownership(&self, uri: &str) -> Result<Option<StoredItemOwnership>> {
        let is_global = uri.starts_with("ctx://global/");
        let conn = if is_global {
            self.lock_global()?
        } else {
            self.lock_host()?
        };
        conn.query_row(
            "SELECT scope_kind, scope_id, connector_id, kind, editable, origin_project_id
             FROM context_items
             WHERE uri = ?1",
            params![uri],
            |r| {
                let scope_raw: String = r.get(0)?;
                Ok(StoredItemOwnership {
                    scope_kind: parse_scope_kind(&scope_raw),
                    scope_id: r.get(1)?,
                    connector_id: r.get(2)?,
                    kind: r.get(3)?,
                    editable: r.get::<_, i64>(4)? != 0,
                    origin_project_id: r.get(5)?,
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn list_doc_manifests(&self, project_id: &str) -> Result<Vec<DocManifestEntry>> {
        let conn = self.lock_host()?;
        let mut stmt = conn.prepare(
            "SELECT rel_path, mtime_ns, byte_len, content_hash, uri
             FROM project_doc_manifests
             WHERE project_id = ?1
             ORDER BY rel_path ASC",
        )?;
        let rows = stmt.query_map(params![project_id], |r| {
            Ok(DocManifestEntry {
                rel_path: r.get(0)?,
                mtime_ns: r.get(1)?,
                byte_len: u64::try_from(r.get::<_, i64>(2)?.max(0)).unwrap_or(0),
                content_hash: r.get(3)?,
                uri: r.get(4)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Read the stored `symbols_and_paths` metadata (e.g. original source URL on resolved plugin items).
    pub fn read_item_symbols_and_paths(&self, base_uri: &str) -> Result<Option<String>> {
        let is_global = base_uri.starts_with("ctx://global/");
        let conn = if is_global {
            self.lock_global()?
        } else {
            self.lock_host()?
        };
        conn.query_row(
            "SELECT symbols_and_paths FROM context_items WHERE uri = ?1",
            params![base_uri],
            |r| r.get(0),
        )
        .optional()
        .map_err(Into::into)
    }

    /// Atomically apply watched-document upserts, retroactive evictions, and updated `filter_digest`.
    pub fn apply_doc_reconciliation(
        &self,
        project_id: &str,
        path_fingerprint: &str,
        repo_key: Option<&str>,
        filter_digest: &str,
        evict_rel_paths: &[(String, String)],
        upserts: &[(DocManifestEntry, UpsertContextRecord)],
    ) -> Result<()> {
        let mut conn = self.lock_host()?;
        let tx = conn.transaction()?;
        for (rel_path, uri) in evict_rel_paths {
            tx.execute(
                "DELETE FROM project_doc_manifests WHERE project_id = ?1 AND rel_path = ?2",
                params![project_id, rel_path],
            )?;
            delete_item_in_tx(&tx, uri)?;
        }
        for (manifest, record) in upserts {
            let prev_uri: Option<String> = tx
                .query_row(
                    "SELECT uri FROM project_doc_manifests WHERE project_id = ?1 AND rel_path = ?2",
                    params![project_id, manifest.rel_path],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(old_uri) = prev_uri
                && old_uri != manifest.uri
            {
                delete_item_in_tx(&tx, &old_uri)?;
            }
            upsert_item_in_tx(&tx, record)?;
            tx.execute(
                "INSERT INTO project_doc_manifests(project_id, rel_path, mtime_ns, byte_len, content_hash, uri)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(project_id, rel_path) DO UPDATE SET
                    mtime_ns = excluded.mtime_ns,
                    byte_len = excluded.byte_len,
                    content_hash = excluded.content_hash,
                    uri = excluded.uri",
                params![
                    project_id,
                    manifest.rel_path,
                    manifest.mtime_ns,
                    i64::try_from(manifest.byte_len).unwrap_or(i64::MAX),
                    manifest.content_hash,
                    manifest.uri,
                ],
            )?;
        }
        // Sweep any orphaned `project_doc` rows (e.g. left after project rename) no longer referenced by manifests.
        let orphan_uris: Vec<String> = {
            let mut orphan_stmt = tx.prepare(
                "SELECT uri FROM context_items
                 WHERE scope_kind = 'project' AND scope_id = ?1 AND connector_id = ?2
                   AND uri NOT IN (SELECT uri FROM project_doc_manifests WHERE project_id = ?1)",
            )?;
            let collected = orphan_stmt
                .query_map(params![project_id, BUILTIN_DOCS_ID], |r| r.get(0))?
                .collect::<rusqlite::Result<Vec<_>>>();
            collected?
        };
        for orphan_uri in orphan_uris {
            delete_item_in_tx(&tx, &orphan_uri)?;
        }
        let now = now_epoch_secs();
        tx.execute(
            "INSERT INTO project_context_settings(
                project_id, filter_digest, path_fingerprint, has_host_override, watched_dirs_json,
                include_globs_json, exclude_globs_json, respect_gitignore,
                inherit_env_defaults, enabled_global_json, disabled_global_json, repo_key, updated_at
             ) VALUES (?1, ?2, ?3, 0, '[]', '[]', '[]', 1, 1, '[]', '[]', ?4, ?5)
             ON CONFLICT(project_id) DO UPDATE SET
                filter_digest = excluded.filter_digest,
                path_fingerprint = CASE
                    WHEN project_context_settings.path_fingerprint = '' THEN excluded.path_fingerprint
                    ELSE project_context_settings.path_fingerprint
                END,
                repo_key = excluded.repo_key,
                updated_at = excluded.updated_at",
            params![project_id, filter_digest, path_fingerprint, repo_key, now],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Latch `reauth_required = 1`, wipe global-connector grants, invalidate peer links, and evict
    /// old watched docs when `UpdateProject` (or live path drift) changes a project's directory,
    /// ensuring round-trip edits (`A -> B -> A`) never silently resurrect prior grants.
    pub fn quarantine_project_on_path_change(
        &self,
        self_host_id: &str,
        project_id: &str,
        new_path_fingerprint: &str,
    ) -> Result<()> {
        let now = now_epoch_secs();
        {
            let mut conn = self.lock_host()?;
            let tx = conn.transaction()?;
            tx.execute(
                "DELETE FROM project_doc_manifests WHERE project_id = ?1",
                params![project_id],
            )?;
            let doc_uris: Vec<String> = {
                let mut stmt = tx.prepare(
                    "SELECT uri FROM context_items
                     WHERE scope_kind = 'project' AND scope_id = ?1 AND connector_id = ?2",
                )?;
                let collected = stmt
                    .query_map(params![project_id, BUILTIN_DOCS_ID], |r| r.get(0))?
                    .collect::<rusqlite::Result<Vec<_>>>();
                collected?
            };
            for uri in doc_uris {
                delete_item_in_tx(&tx, &uri)?;
            }
            tx.execute(
                "UPDATE project_links
                 SET path_fingerprint = 'invalidated:path_changed'
                 WHERE project_id = ?1",
                params![project_id],
            )?;
            tx.execute(
                "UPDATE project_links
                 SET peer_path_fingerprint = 'invalidated:path_changed'
                 WHERE peer_host_id = ?2 AND peer_project_id = ?1",
                params![project_id, self_host_id],
            )?;
            tx.execute(
                "UPDATE inbound_peer_grants
                 SET target_path_fingerprint = 'invalidated:path_changed'
                 WHERE target_project_id = ?1",
                params![project_id],
            )?;
            tx.execute(
                "UPDATE inbound_peer_grants
                 SET origin_path_fingerprint = 'invalidated:path_changed'
                 WHERE origin_host_id = ?2 AND origin_project_id = ?1",
                params![project_id, self_host_id],
            )?;
            tx.execute(
                "INSERT INTO project_context_settings(
                    project_id, filter_digest, path_fingerprint, reauth_required, has_host_override,
                    watched_dirs_json, include_globs_json, exclude_globs_json, respect_gitignore,
                    inherit_env_defaults, enabled_global_json, disabled_global_json, repo_key, updated_at
                 ) VALUES (?1, '', ?2, 1, 0, '[]', '[]', '[]', 1, 0, '[]', '[]', NULL, ?3)
                 ON CONFLICT(project_id) DO UPDATE SET
                    filter_digest = '',
                    path_fingerprint = excluded.path_fingerprint,
                    reauth_required = 1,
                    inherit_env_defaults = 0,
                    enabled_global_json = '[]',
                    disabled_global_json = '[]',
                    repo_key = NULL,
                    updated_at = excluded.updated_at",
                params![project_id, new_path_fingerprint, now],
            )?;
            tx.commit()?;
        }
        if self_host_id == "local" {
            self.quarantine_hub_project_policy_inner(
                self_host_id,
                project_id,
                new_path_fingerprint,
                false,
            )?;
        }
        Ok(())
    }

    pub fn get_project_settings(&self, project_id: &str) -> Result<StoredProjectSettings> {
        let conn = self.lock_host()?;
        let row = conn
            .query_row(
                "SELECT
                    filter_digest, path_fingerprint, has_host_override, watched_dirs_json,
                    include_globs_json, exclude_globs_json, respect_gitignore, inherit_env_defaults,
                    enabled_global_json, disabled_global_json, repo_key, reauth_required
                 FROM project_context_settings
                 WHERE project_id = ?1",
                params![project_id],
                |r| {
                    Ok(StoredProjectSettings {
                        filter_digest: r.get(0)?,
                        path_fingerprint: r.get(1)?,
                        has_host_override: r.get::<_, i64>(2)? != 0,
                        watched_dirs: serde_json::from_str(&r.get::<_, String>(3)?)
                            .unwrap_or_default(),
                        include_globs: serde_json::from_str(&r.get::<_, String>(4)?)
                            .unwrap_or_default(),
                        exclude_globs: serde_json::from_str(&r.get::<_, String>(5)?)
                            .unwrap_or_default(),
                        respect_gitignore: r.get::<_, i64>(6)? != 0,
                        inherit_env_defaults: r.get::<_, i64>(7)? != 0,
                        enabled_global_connectors: serde_json::from_str(&r.get::<_, String>(8)?)
                            .unwrap_or_default(),
                        disabled_global_connectors: serde_json::from_str(&r.get::<_, String>(9)?)
                            .unwrap_or_default(),
                        repo_key: r.get(10)?,
                        reauth_required: r.get::<_, i64>(11)? != 0,
                    })
                },
            )
            .optional()?;
        Ok(row.unwrap_or_else(|| StoredProjectSettings {
            respect_gitignore: true,
            inherit_env_defaults: true,
            ..Default::default()
        }))
    }

    pub fn save_project_settings(
        &self,
        project_id: &str,
        settings: &StoredProjectSettings,
    ) -> Result<()> {
        let conn = self.lock_host()?;
        conn.execute(
            "INSERT INTO project_context_settings(
                project_id, filter_digest, path_fingerprint, reauth_required, has_host_override,
                watched_dirs_json, include_globs_json, exclude_globs_json, respect_gitignore,
                inherit_env_defaults, enabled_global_json, disabled_global_json, repo_key, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT(project_id) DO UPDATE SET
                filter_digest = excluded.filter_digest,
                path_fingerprint = excluded.path_fingerprint,
                reauth_required = excluded.reauth_required,
                has_host_override = excluded.has_host_override,
                watched_dirs_json = excluded.watched_dirs_json,
                include_globs_json = excluded.include_globs_json,
                exclude_globs_json = excluded.exclude_globs_json,
                respect_gitignore = excluded.respect_gitignore,
                inherit_env_defaults = excluded.inherit_env_defaults,
                enabled_global_json = excluded.enabled_global_json,
                disabled_global_json = excluded.disabled_global_json,
                repo_key = excluded.repo_key,
                updated_at = excluded.updated_at",
            params![
                project_id,
                settings.filter_digest,
                settings.path_fingerprint,
                i64::from(settings.reauth_required),
                i64::from(settings.has_host_override),
                serde_json::to_string(&settings.watched_dirs)?,
                serde_json::to_string(&settings.include_globs)?,
                serde_json::to_string(&settings.exclude_globs)?,
                i64::from(settings.respect_gitignore),
                i64::from(settings.inherit_env_defaults),
                serde_json::to_string(&settings.enabled_global_connectors)?,
                serde_json::to_string(&settings.disabled_global_connectors)?,
                settings.repo_key,
                now_epoch_secs(),
            ],
        )?;
        Ok(())
    }

    pub fn get_env_config(&self) -> Result<Option<EnvironmentContextConfig>> {
        let conn = self.lock_host()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT default_global_json FROM env_context_settings WHERE singleton = 1",
                [],
                |r| r.get(0),
            )
            .optional()?;
        Ok(raw.map(|json| EnvironmentContextConfig {
            default_global_connectors: serde_json::from_str(&json).unwrap_or_default(),
        }))
    }

    pub fn save_env_config(&self, default_global_connectors: &[String]) -> Result<()> {
        let conn = self.lock_host()?;
        let dedup: Vec<String> = default_global_connectors
            .iter()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        conn.execute(
            "INSERT INTO env_context_settings(singleton, default_global_json)
             VALUES (1, ?1)
             ON CONFLICT(singleton) DO UPDATE SET default_global_json = excluded.default_global_json",
            params![serde_json::to_string(&dedup)?],
        )?;
        Ok(())
    }

    pub fn bind_peer_link(&self, params: BindPeerLinkParams<'_>) -> Result<ContextPeerLink> {
        let BindPeerLinkParams {
            project_id,
            live_project_path,
            peer_host_id,
            peer_host_name,
            peer_project_id,
            peer_project_name,
            peer_project_path,
            peer_path_fingerprint,
        } = params;
        if peer_host_id.trim().is_empty()
            || peer_project_id.trim().is_empty()
            || peer_path_fingerprint.trim().is_empty()
        {
            bail!("关联项目缺少主机或路径指纹标识");
        }
        let path_fp = canonical_path_fingerprint(live_project_path);
        let created_at = now_epoch_secs();
        let conn = self.lock_host()?;
        conn.execute(
            "INSERT INTO project_links(
                project_id, path_fingerprint, peer_host_id, peer_host_name,
                peer_project_id, peer_project_name, peer_project_path,
                peer_path_fingerprint, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(project_id, peer_host_id, peer_project_id) DO UPDATE SET
                path_fingerprint = excluded.path_fingerprint,
                peer_host_name = excluded.peer_host_name,
                peer_project_name = excluded.peer_project_name,
                peer_project_path = excluded.peer_project_path,
                peer_path_fingerprint = excluded.peer_path_fingerprint,
                created_at = excluded.created_at",
            params![
                project_id,
                path_fp,
                peer_host_id,
                peer_host_name,
                peer_project_id,
                peer_project_name,
                peer_project_path,
                peer_path_fingerprint,
                created_at,
            ],
        )?;
        Ok(ContextPeerLink {
            peer_host_id: peer_host_id.to_owned(),
            peer_host_name: peer_host_name.to_owned(),
            peer_project_id: peer_project_id.to_owned(),
            peer_project_name: peer_project_name.to_owned(),
            peer_project_path: peer_project_path.to_owned(),
            path_fingerprint: path_fp,
            peer_path_fingerprint: peer_path_fingerprint.to_owned(),
            valid: true,
            invalidation_reason: None,
            created_at,
        })
    }

    pub fn unbind_peer_link(
        &self,
        project_id: &str,
        peer_host_id: &str,
        peer_project_id: &str,
    ) -> Result<()> {
        let conn = self.lock_host()?;
        conn.execute(
            "DELETE FROM project_links WHERE project_id = ?1 AND peer_host_id = ?2 AND peer_project_id = ?3",
            params![project_id, peer_host_id, peer_project_id],
        )?;
        Ok(())
    }

    /// List peer links for `project_id`, validating `path_fingerprint` against `live_project_path`
    /// and optionally against same-host target paths when `same_host_lookup` resolves a peer on this host.
    pub fn list_peer_links(
        &self,
        project_id: &str,
        live_project_path: &str,
        self_host_id: &str,
        mut same_host_project_path: impl FnMut(&str) -> Option<String>,
    ) -> Result<Vec<ContextPeerLink>> {
        let live_fp = canonical_path_fingerprint(live_project_path);
        let conn = self.lock_host()?;
        let mut stmt = conn.prepare(
            "SELECT
                path_fingerprint, peer_host_id, peer_host_name, peer_project_id,
                peer_project_name, peer_project_path, peer_path_fingerprint, created_at
             FROM project_links
             WHERE project_id = ?1
             ORDER BY created_at ASC, peer_host_id ASC, peer_project_id ASC",
        )?;
        let rows = stmt.query_map(params![project_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, f64>(7)?,
            ))
        })?;
        let mut links = Vec::new();
        for row in rows {
            let (
                stored_fp,
                peer_host_id,
                peer_host_name,
                peer_project_id,
                peer_project_name,
                peer_project_path,
                peer_path_fp,
                created_at,
            ) = row?;
            let mut valid = true;
            let mut reason = None;
            if stored_fp != live_fp {
                valid = false;
                reason = Some(
                    "authorization_invalidated_path_changed: 当前项目路径已变更，请重新绑定授权"
                        .to_owned(),
                );
            } else if peer_host_id == self_host_id {
                match same_host_project_path(&peer_project_id) {
                    Some(target_live_path) => {
                        let target_live_fp = canonical_path_fingerprint(&target_live_path);
                        if target_live_fp != peer_path_fp {
                            valid = false;
                            reason = Some(
                                "authorization_invalidated_path_changed: 目标关联项目路径已变更，请重新绑定授权"
                                    .to_owned(),
                            );
                        }
                    }
                    None => {
                        valid = false;
                        reason = Some("target_project_removed: 目标关联项目已被移除".to_owned());
                    }
                }
            }
            links.push(ContextPeerLink {
                peer_host_id,
                peer_host_name,
                peer_project_id,
                peer_project_name,
                peer_project_path,
                path_fingerprint: stored_fp,
                peer_path_fingerprint: peer_path_fp,
                valid,
                invalidation_reason: reason,
                created_at,
            });
        }
        Ok(links)
    }

    pub fn get_connector_pref(&self, connector_id: &str) -> Result<Option<StoredConnectorPref>> {
        let conn = self.lock_global()?;
        conn.query_row(
            "SELECT enabled, last_status, last_message, auth_action_json
             FROM connector_prefs WHERE connector_id = ?1",
            params![connector_id],
            |r| {
                let enabled: Option<i64> = r.get(0)?;
                let status_raw: Option<String> = r.get(1)?;
                let last_message: Option<String> = r.get(2)?;
                let auth_raw: Option<String> = r.get(3)?;
                Ok(StoredConnectorPref {
                    enabled: enabled.map(|v| v != 0),
                    last_status: status_raw
                        .and_then(|s| serde_json::from_value(serde_json::Value::String(s)).ok()),
                    last_message,
                    auth_action: auth_raw.and_then(|s| serde_json::from_str(&s).ok()),
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn set_connector_enabled(&self, connector_id: &str, enabled: bool) -> Result<()> {
        let conn = self.lock_global()?;
        conn.execute(
            "INSERT INTO connector_prefs(connector_id, enabled, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(connector_id) DO UPDATE SET
                enabled = excluded.enabled,
                updated_at = excluded.updated_at",
            params![connector_id, i64::from(enabled), now_epoch_secs()],
        )?;
        Ok(())
    }

    pub fn save_connector_status(
        &self,
        connector_id: &str,
        status: ConnectorStatusKind,
        message: Option<&str>,
        auth_action: Option<&ConnectorAuthAction>,
    ) -> Result<()> {
        let status_str = serde_json::to_value(status)?
            .as_str()
            .unwrap_or("connected")
            .to_owned();
        let auth_json = auth_action.and_then(|a| serde_json::to_string(a).ok());
        let conn = self.lock_global()?;
        conn.execute(
            "INSERT INTO connector_prefs(connector_id, last_status, last_message, auth_action_json, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(connector_id) DO UPDATE SET
                last_status = excluded.last_status,
                last_message = excluded.last_message,
                auth_action_json = excluded.auth_action_json,
                updated_at = excluded.updated_at",
            params![
                connector_id,
                status_str,
                message,
                auth_json,
                now_epoch_secs()
            ],
        )?;
        Ok(())
    }

    pub fn get_task_state(&self, session_id: &str, project_id: &str) -> Result<TaskContextState> {
        let conn = self.lock_host()?;
        let row = conn
            .query_row(
                "SELECT project_id, goal, constraints_json, plan_items_json, open_loops_json, active_files_json, mounts_json, updated_at
                 FROM task_context_state
                 WHERE session_id = ?1",
                params![session_id],
                |r| {
                    let stored_pid: String = r.get(0)?;
                    let effective_pid = if !project_id.trim().is_empty() {
                        project_id.to_owned()
                    } else {
                        stored_pid
                    };
                    Ok(TaskContextState {
                        session_id: session_id.to_owned(),
                        project_id: effective_pid,
                        goal: r.get(1)?,
                        constraints: serde_json::from_str(&r.get::<_, String>(2)?)
                            .unwrap_or_default(),
                        plan_items: serde_json::from_str(&r.get::<_, String>(3)?)
                            .unwrap_or_default(),
                        open_loops: serde_json::from_str(&r.get::<_, String>(4)?)
                            .unwrap_or_default(),
                        active_files: serde_json::from_str(&r.get::<_, String>(5)?)
                            .unwrap_or_default(),
                        mounts: serde_json::from_str(&r.get::<_, String>(6)?).unwrap_or_default(),
                        updated_at: r.get(7)?,
                    })
                },
            )
            .optional()?;
        Ok(row.unwrap_or_else(|| TaskContextState {
            session_id: session_id.to_owned(),
            project_id: project_id.to_owned(),
            goal: String::new(),
            constraints: Vec::new(),
            plan_items: Vec::new(),
            open_loops: Vec::new(),
            active_files: Vec::new(),
            mounts: Vec::new(),
            updated_at: 0.0,
        }))
    }

    pub fn save_task_state(&self, state: &TaskContextState) -> Result<()> {
        let conn = self.lock_host()?;
        conn.execute(
            "INSERT INTO task_context_state(
                session_id, project_id, goal, constraints_json, plan_items_json,
                open_loops_json, active_files_json, mounts_json, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(session_id) DO UPDATE SET
                project_id = CASE
                    WHEN excluded.project_id != '' THEN excluded.project_id
                    ELSE task_context_state.project_id
                END,
                goal = excluded.goal,
                constraints_json = excluded.constraints_json,
                plan_items_json = excluded.plan_items_json,
                open_loops_json = excluded.open_loops_json,
                active_files_json = excluded.active_files_json,
                mounts_json = excluded.mounts_json,
                updated_at = excluded.updated_at",
            params![
                state.session_id,
                state.project_id,
                state.goal,
                serde_json::to_string(&state.constraints)?,
                serde_json::to_string(&state.plan_items)?,
                serde_json::to_string(&state.open_loops)?,
                serde_json::to_string(&state.active_files)?,
                serde_json::to_string(&state.mounts)?,
                now_epoch_secs(),
            ],
        )?;
        Ok(())
    }

    pub fn apply_task_patch(
        &self,
        project_id: &str,
        patch: &TaskContextPatch,
        resolve_mount_meta: impl Fn(&str) -> TaskContextMount,
    ) -> Result<TaskContextState> {
        let mut current = self.get_task_state(&patch.session_id, project_id)?;
        if let Some(goal) = &patch.goal {
            current.goal = goal.trim().chars().take(1024).collect();
        }
        if let Some(constraints) = &patch.constraints {
            current.constraints = sanitize_string_list(constraints, 24, 512);
        }
        if let Some(plans) = &patch.plan_items {
            current.plan_items = sanitize_string_list(plans, 32, 512);
        }
        if let Some(loops) = &patch.open_loops {
            current.open_loops = sanitize_string_list(loops, 24, 512);
        }
        if let Some(unmounts) = &patch.unmount_uris {
            let remove_set: BTreeSet<&str> = unmounts.iter().map(String::as_str).collect();
            current
                .mounts
                .retain(|m| !remove_set.contains(m.uri.as_str()));
        }
        if let Some(mounts) = &patch.mount_uris {
            for uri in mounts {
                let trimmed = uri.trim();
                if !trimmed.starts_with("ctx://") || trimmed.len() > 2048 {
                    continue;
                }
                if !current.mounts.iter().any(|m| m.uri == trimmed) && current.mounts.len() < 32 {
                    current.mounts.push(resolve_mount_meta(trimmed));
                }
            }
        }
        current.updated_at = now_epoch_secs();
        self.save_task_state(&current)?;
        Ok(current)
    }

    /// Stage redacted snapshots of cross-host or global `ctx://` mounts on the execution host
    /// bound strictly to a concrete `session_id` (never `"*"`).
    /// Stores only a single copy of `body` (clearing `detail.envelope` before serialization and
    /// rebuilding it on read) and fails explicitly whenever an item exceeds size bounds.
    pub fn stage_snapshots(&self, session_id: &str, items: &[ContextItemDetail]) -> Result<()> {
        let sid = session_id.trim();
        if sid.is_empty() || sid == "*" {
            bail!("invalid_session: 暂存离线上下文快照必须绑定具体会话 ID");
        }
        if items.len() > MAX_SNAPSHOTS_PER_BATCH {
            bail!(
                "snapshot_batch_too_large: 单次暂存快照数量（{}）超过 {} 条上限",
                items.len(),
                MAX_SNAPSHOTS_PER_BATCH
            );
        }
        let mut prepared = Vec::with_capacity(items.len());
        for detail in items {
            if detail.body.len() > MAX_STORED_BODY_BYTES {
                bail!(
                    "snapshot_too_large: 快照 `{}` 正文超过 256 KiB 上限（当前 {} 字节）",
                    detail.item.uri,
                    detail.body.len()
                );
            }
            let (base_uri, uri_sec) = split_snapshot_uri(&detail.item.uri);
            let is_full_body = uri_sec.is_none() && !detail.truncated;
            let key_uri = if is_full_body {
                base_uri.to_owned()
            } else {
                snapshot_slice_key(base_uri, uri_sec, Some(0))
            };
            let mut compact = detail.clone();
            compact.envelope.clear();
            let wrapper = StoredStagedSnapshot {
                detail: compact,
                is_full_body,
            };
            let json = serde_json::to_string(&wrapper)?;
            if json.len() > MAX_SNAPSHOT_ROW_JSON_BYTES {
                bail!(
                    "snapshot_too_large: 快照 `{}` 序列化体积（{} 字节）超过存储上限（{} 字节）",
                    detail.item.uri,
                    json.len(),
                    MAX_SNAPSHOT_ROW_JSON_BYTES
                );
            }
            prepared.push((key_uri, json));
        }
        let mut conn = self.lock_host()?;
        let tx = conn.transaction()?;
        let now = now_epoch_secs();
        for (key_uri, json) in prepared {
            tx.execute(
                "INSERT INTO staged_context_snapshots(session_id, uri, detail_json, staged_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(session_id, uri) DO UPDATE SET
                    detail_json = excluded.detail_json,
                    staged_at = excluded.staged_at",
                params![sid, key_uri, json, now],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Cache an online read-through slice under its exact `(session_id, uri, section, offset)` key
    /// (or as a full-body snapshot only when `!detail.truncated && section.is_none() && offset == 0`),
    /// stripping `envelope` so only one copy of `body` is persisted.
    pub fn stage_read_through_snapshot(
        &self,
        session_id: &str,
        raw_uri: &str,
        explicit_section: Option<&str>,
        offset: Option<u32>,
        detail: &ContextItemDetail,
    ) -> Result<()> {
        let sid = session_id.trim();
        if sid.is_empty() || sid == "*" {
            return Ok(());
        }
        if detail.body.len() > MAX_STORED_BODY_BYTES {
            bail!(
                "snapshot_too_large: 快照 `{}` 正文超过 256 KiB 上限（当前 {} 字节）",
                detail.item.uri,
                detail.body.len()
            );
        }
        let (base_uri, uri_sec) = split_snapshot_uri(raw_uri);
        let eff_sec = explicit_section
            .or(uri_sec)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let off = offset.unwrap_or(0);
        let is_full_body = eff_sec.is_none() && off == 0 && !detail.truncated;
        let key_uri = if is_full_body {
            base_uri.to_owned()
        } else {
            snapshot_slice_key(base_uri, eff_sec, Some(off))
        };
        let mut compact = detail.clone();
        compact.envelope.clear();
        let wrapper = StoredStagedSnapshot {
            detail: compact,
            is_full_body,
        };
        let json = serde_json::to_string(&wrapper)?;
        if json.len() > MAX_SNAPSHOT_ROW_JSON_BYTES {
            bail!(
                "snapshot_too_large: 快照 `{}` 序列化体积（{} 字节）超过存储上限（{} 字节）",
                detail.item.uri,
                json.len(),
                MAX_SNAPSHOT_ROW_JSON_BYTES
            );
        }
        let conn = self.lock_host()?;
        conn.execute(
            "INSERT INTO staged_context_snapshots(session_id, uri, detail_json, staged_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(session_id, uri) DO UPDATE SET
                detail_json = excluded.detail_json,
                staged_at = excluded.staged_at",
            params![sid, key_uri, json, now_epoch_secs()],
        )?;
        Ok(())
    }

    pub fn get_staged_snapshot(
        &self,
        session_id: Option<&str>,
        raw_uri: &str,
        explicit_section: Option<&str>,
        offset: Option<u32>,
        current_host_id: &str,
        current_target_label: Option<&str>,
    ) -> Result<Option<ContextItemDetail>> {
        let Some(sid) = session_id
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "*")
        else {
            return Ok(None);
        };
        let (base_uri, uri_sec) = split_snapshot_uri(raw_uri);
        let eff_sec = explicit_section
            .or(uri_sec)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let off = offset.unwrap_or(0);
        let conn = self.lock_host()?;

        // 1. Check if a complete full-body snapshot is staged for `(sid, base_uri)` and dynamically re-slice!
        if let Some(full_raw) = conn
            .query_row(
                "SELECT detail_json FROM staged_context_snapshots WHERE session_id = ?1 AND uri = ?2",
                params![sid, base_uri],
                |r| r.get::<_, String>(0),
            )
            .optional()?
            && let Some(stored) = parse_stored_staged_snapshot(&full_raw)
            && stored.is_full_body
        {
            let selected_body = if let Some(sec_sel) = eff_sec {
                let Some(sec_body) =
                    slice_body_by_section(&stored.detail.body, &stored.detail.sections, sec_sel)
                else {
                    return Ok(None);
                };
                sec_body
            } else {
                stored.detail.body.clone()
            };
            if (off as usize) > selected_body.len()
                || (off > 0 && (off as usize) == selected_body.len() && !selected_body.is_empty())
            {
                return Ok(None);
            }
            let byte_start = clamp_char_boundary(&selected_body, off as usize);
            let remaining = &selected_body[byte_start..];
            let (body_slice, truncated, next_offset) = if remaining.len() > MAX_READ_SLICE_BYTES {
                let cut = clamp_char_boundary(remaining, MAX_READ_SLICE_BYTES);
                let next = u32::try_from(byte_start + cut).ok();
                (remaining[..cut].to_owned(), true, next)
            } else {
                (remaining.to_owned(), false, None)
            };
            let display_uri = match eff_sec {
                Some(sec) => format!("{base_uri}#{sec}"),
                None => base_uri.to_owned(),
            };
            let mut item = stored.detail.item;
            item.cached_fallback = true;
            let envelope = format_context_envelope(
                &EnvelopeProvenance {
                    uri: &display_uri,
                    connector_id: &item.connector_id,
                    trust: item.trust_tier,
                    origin_host_id: item.origin_host_id.as_deref(),
                    origin_host_name: item.origin_host_name.as_deref(),
                    origin_project_name: item.origin_project_name.as_deref(),
                    origin_project_path: item.origin_project_path.as_deref(),
                    current_host_id,
                    current_target_label,
                },
                &body_slice,
            );
            return Ok(Some(ContextItemDetail {
                item,
                body: body_slice,
                envelope,
                sections: stored.detail.sections,
                related_uris: stored.detail.related_uris,
                truncated,
                next_offset,
            }));
        }

        // 2. Otherwise check for an exact `(sid, base_uri, section, offset)` slice match and rebuild `envelope`.
        let slice_key = snapshot_slice_key(base_uri, eff_sec, Some(off));
        let slice_raw: Option<String> = conn
            .query_row(
                "SELECT detail_json FROM staged_context_snapshots WHERE session_id = ?1 AND uri = ?2",
                params![sid, slice_key],
                |r| r.get(0),
            )
            .optional()?;
        Ok(slice_raw
            .and_then(|json| parse_stored_staged_snapshot(&json))
            .map(|mut stored| {
                let display_uri = match eff_sec {
                    Some(sec) => format!("{base_uri}#{sec}"),
                    None => base_uri.to_owned(),
                };
                stored.detail.item.cached_fallback = true;
                stored.detail.envelope = format_context_envelope(
                    &EnvelopeProvenance {
                        uri: &display_uri,
                        connector_id: &stored.detail.item.connector_id,
                        trust: stored.detail.item.trust_tier,
                        origin_host_id: stored.detail.item.origin_host_id.as_deref(),
                        origin_host_name: stored.detail.item.origin_host_name.as_deref(),
                        origin_project_name: stored.detail.item.origin_project_name.as_deref(),
                        origin_project_path: stored.detail.item.origin_project_path.as_deref(),
                        current_host_id,
                        current_target_label,
                    },
                    &stored.detail.body,
                );
                stored.detail
            }))
    }

    pub fn upsert_inbound_peer_grant(&self, grant: &InboundPeerGrant) -> Result<()> {
        let conn = self.lock_host()?;
        conn.execute(
            "INSERT INTO inbound_peer_grants(
                target_project_id, target_path_fingerprint,
                origin_host_id, origin_project_id, origin_path_fingerprint, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(target_project_id, origin_host_id, origin_project_id) DO UPDATE SET
                target_path_fingerprint = excluded.target_path_fingerprint,
                origin_path_fingerprint = excluded.origin_path_fingerprint,
                created_at = excluded.created_at",
            params![
                grant.target_project_id,
                grant.target_path_fingerprint,
                grant.origin_host_id,
                grant.origin_project_id,
                grant.origin_path_fingerprint,
                now_epoch_secs(),
            ],
        )?;
        Ok(())
    }

    pub fn remove_inbound_peer_grant(
        &self,
        target_project_id: &str,
        origin_host_id: &str,
        origin_project_id: &str,
    ) -> Result<()> {
        let conn = self.lock_host()?;
        conn.execute(
            "DELETE FROM inbound_peer_grants
             WHERE target_project_id = ?1 AND origin_host_id = ?2 AND origin_project_id = ?3",
            params![target_project_id, origin_host_id, origin_project_id],
        )?;
        Ok(())
    }

    pub fn get_inbound_peer_grant(
        &self,
        target_project_id: &str,
        origin_host_id: &str,
        origin_project_id: &str,
    ) -> Result<Option<InboundPeerGrant>> {
        let conn = self.lock_host()?;
        conn.query_row(
            "SELECT target_project_id, target_path_fingerprint,
                    origin_host_id, origin_project_id, origin_path_fingerprint
             FROM inbound_peer_grants
             WHERE target_project_id = ?1 AND origin_host_id = ?2 AND origin_project_id = ?3",
            params![target_project_id, origin_host_id, origin_project_id],
            |r| {
                Ok(InboundPeerGrant {
                    target_project_id: r.get(0)?,
                    target_path_fingerprint: r.get(1)?,
                    origin_host_id: r.get(2)?,
                    origin_project_id: r.get(3)?,
                    origin_path_fingerprint: r.get(4)?,
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn upsert_hub_peer_grant(&self, grant: &HubPeerGrant) -> Result<()> {
        let conn = self.lock_global()?;
        conn.execute(
            "INSERT INTO hub_peer_grants(
                origin_host_id, origin_project_id, origin_path_fingerprint,
                target_host_id, target_project_id, target_path_fingerprint, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(origin_host_id, origin_project_id, target_host_id, target_project_id) DO UPDATE SET
                origin_path_fingerprint = excluded.origin_path_fingerprint,
                target_path_fingerprint = excluded.target_path_fingerprint,
                created_at = excluded.created_at",
            params![
                grant.origin_host_id,
                grant.origin_project_id,
                grant.origin_path_fingerprint,
                grant.target_host_id,
                grant.target_project_id,
                grant.target_path_fingerprint,
                now_epoch_secs(),
            ],
        )?;
        Ok(())
    }

    pub fn remove_hub_peer_grant(
        &self,
        origin_host_id: &str,
        origin_project_id: &str,
        target_host_id: &str,
        target_project_id: &str,
    ) -> Result<()> {
        let conn = self.lock_global()?;
        conn.execute(
            "DELETE FROM hub_peer_grants
             WHERE origin_host_id = ?1 AND origin_project_id = ?2
               AND target_host_id = ?3 AND target_project_id = ?4",
            params![
                origin_host_id,
                origin_project_id,
                target_host_id,
                target_project_id
            ],
        )?;
        Ok(())
    }

    pub fn get_hub_peer_grant(
        &self,
        origin_host_id: &str,
        origin_project_id: &str,
        target_host_id: &str,
        target_project_id: &str,
    ) -> Result<Option<HubPeerGrant>> {
        let conn = self.lock_global()?;
        conn.query_row(
            "SELECT origin_host_id, origin_project_id, origin_path_fingerprint,
                    target_host_id, target_project_id, target_path_fingerprint
             FROM hub_peer_grants
             WHERE origin_host_id = ?1 AND origin_project_id = ?2
               AND target_host_id = ?3 AND target_project_id = ?4",
            params![
                origin_host_id,
                origin_project_id,
                target_host_id,
                target_project_id
            ],
            |r| {
                Ok(HubPeerGrant {
                    origin_host_id: r.get(0)?,
                    origin_project_id: r.get(1)?,
                    origin_path_fingerprint: r.get(2)?,
                    target_host_id: r.get(3)?,
                    target_project_id: r.get(4)?,
                    target_path_fingerprint: r.get(5)?,
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn list_hub_target_projects_for_host(
        &self,
        origin_host_id: &str,
        origin_project_id: &str,
        origin_path_fingerprint: &str,
        target_host_id: &str,
    ) -> Result<Vec<String>> {
        let conn = self.lock_global()?;
        let mut stmt = conn.prepare(
            "SELECT origin_path_fingerprint, target_project_id
             FROM hub_peer_grants
             WHERE origin_host_id = ?1 AND origin_project_id = ?2 AND target_host_id = ?3",
        )?;
        let rows = stmt.query_map(
            params![origin_host_id, origin_project_id, target_host_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )?;
        let mut ids = Vec::new();
        let mut saw_stale_origin_fp = false;
        for row in rows {
            let (stored_origin_fp, tpid) = row?;
            if !origin_path_fingerprint.is_empty() && stored_origin_fp == origin_path_fingerprint {
                ids.push(tpid);
            } else {
                saw_stale_origin_fp = true;
            }
        }
        if ids.is_empty() && saw_stale_origin_fp {
            bail!(
                "authorization_invalidated_path_changed: 源项目目录已变更，跨主机关联授权已失效，请重新确认关联"
            );
        }
        Ok(ids)
    }

    /// First-use registration for an SSH project on Desktop `"local"` Hub: never trusts remote
    /// `enabled_global_connectors` (initializes strictly to `inherit_env_defaults = true`, empty
    /// overrides) and never overwrites an existing Hub policy (`ON CONFLICT DO NOTHING`).
    pub fn bootstrap_hub_project_policy(
        &self,
        host_id: &str,
        project_id: &str,
        path_fingerprint: &str,
    ) -> Result<()> {
        let conn = self.lock_global()?;
        conn.execute(
            "INSERT INTO hub_project_policies(
                host_id, project_id, path_fingerprint, reauth_required, inherit_env_defaults,
                enabled_global_json, disabled_global_json, updated_at
             ) VALUES (?1, ?2, ?3, 0, 1, '[]', '[]', ?4)
             ON CONFLICT(host_id, project_id) DO NOTHING",
            params![host_id, project_id, path_fingerprint, now_epoch_secs()],
        )?;
        Ok(())
    }

    pub fn upsert_hub_project_policy(&self, policy: &HubProjectPolicy) -> Result<()> {
        let conn = self.lock_global()?;
        conn.execute(
            "INSERT INTO hub_project_policies(
                host_id, project_id, path_fingerprint, reauth_required, inherit_env_defaults,
                enabled_global_json, disabled_global_json, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(host_id, project_id) DO UPDATE SET
                path_fingerprint = excluded.path_fingerprint,
                reauth_required = excluded.reauth_required,
                inherit_env_defaults = excluded.inherit_env_defaults,
                enabled_global_json = excluded.enabled_global_json,
                disabled_global_json = excluded.disabled_global_json,
                updated_at = excluded.updated_at",
            params![
                policy.host_id,
                policy.project_id,
                policy.path_fingerprint,
                i32::from(policy.reauth_required),
                i32::from(policy.inherit_env_defaults),
                serde_json::to_string(&policy.enabled_global_connectors)?,
                serde_json::to_string(&policy.disabled_global_connectors)?,
                now_epoch_secs(),
            ],
        )?;
        Ok(())
    }

    pub fn quarantine_hub_project_policy(&self, host_id: &str, project_id: &str) -> Result<()> {
        self.quarantine_hub_project_policy_inner(host_id, project_id, "", false)
    }

    pub fn quarantine_hub_project_policy_on_remove(
        &self,
        host_id: &str,
        project_id: &str,
    ) -> Result<()> {
        self.quarantine_hub_project_policy_inner(host_id, project_id, "", true)
    }

    /// Synchronize a remote project's latched global-connector `reauth_required` state onto Desktop Hub
    /// WITH its current `live_path_fingerprint`, preserving any `hub_peer_grants` that the user has
    /// ALREADY explicitly re-bound to `live_path_fingerprint` while invalidating older fingerprints.
    pub fn sync_hub_reauth_required_for_live_fp(
        &self,
        host_id: &str,
        project_id: &str,
        live_path_fingerprint: &str,
    ) -> Result<()> {
        let clean_fp = live_path_fingerprint.trim();
        if clean_fp.is_empty() {
            return self.quarantine_hub_project_policy_inner(host_id, project_id, "", false);
        }
        let gconn = self.lock_global()?;
        gconn.execute(
            "UPDATE hub_peer_grants
             SET origin_path_fingerprint = 'invalidated:path_changed'
             WHERE origin_host_id = ?1 AND origin_project_id = ?2
               AND origin_path_fingerprint != ?3",
            params![host_id, project_id, clean_fp],
        )?;
        gconn.execute(
            "UPDATE hub_peer_grants
             SET target_path_fingerprint = 'invalidated:path_changed'
             WHERE target_host_id = ?1 AND target_project_id = ?2
               AND target_path_fingerprint != ?3",
            params![host_id, project_id, clean_fp],
        )?;
        gconn.execute(
            "INSERT INTO hub_project_policies(
                host_id, project_id, path_fingerprint, reauth_required, inherit_env_defaults,
                enabled_global_json, disabled_global_json, updated_at
             ) VALUES (?1, ?2, ?3, 1, 0, '[]', '[]', ?4)
             ON CONFLICT(host_id, project_id) DO UPDATE SET
                path_fingerprint = excluded.path_fingerprint,
                reauth_required = 1,
                inherit_env_defaults = 0,
                enabled_global_json = '[]',
                disabled_global_json = '[]',
                updated_at = excluded.updated_at",
            params![host_id, project_id, clean_fp, now_epoch_secs()],
        )?;
        Ok(())
    }

    fn quarantine_hub_project_policy_inner(
        &self,
        host_id: &str,
        project_id: &str,
        path_fingerprint: &str,
        delete_peer_grants: bool,
    ) -> Result<()> {
        let gconn = self.lock_global()?;
        if delete_peer_grants {
            gconn.execute(
                "DELETE FROM hub_peer_grants
                 WHERE (origin_host_id = ?1 AND origin_project_id = ?2)
                    OR (target_host_id = ?1 AND target_project_id = ?2)",
                params![host_id, project_id],
            )?;
        } else {
            gconn.execute(
                "UPDATE hub_peer_grants
                 SET origin_path_fingerprint = 'invalidated:path_changed'
                 WHERE origin_host_id = ?1 AND origin_project_id = ?2",
                params![host_id, project_id],
            )?;
            gconn.execute(
                "UPDATE hub_peer_grants
                 SET target_path_fingerprint = 'invalidated:path_changed'
                 WHERE target_host_id = ?1 AND target_project_id = ?2",
                params![host_id, project_id],
            )?;
        }
        gconn.execute(
            "INSERT INTO hub_project_policies(
                host_id, project_id, path_fingerprint, reauth_required, inherit_env_defaults,
                enabled_global_json, disabled_global_json, updated_at
             ) VALUES (?1, ?2, ?3, 1, 0, '[]', '[]', ?4)
             ON CONFLICT(host_id, project_id) DO UPDATE SET
                path_fingerprint = excluded.path_fingerprint,
                reauth_required = 1,
                inherit_env_defaults = 0,
                enabled_global_json = '[]',
                disabled_global_json = '[]',
                updated_at = excluded.updated_at",
            params![host_id, project_id, path_fingerprint, now_epoch_secs()],
        )?;
        Ok(())
    }

    pub fn get_hub_project_policy(
        &self,
        host_id: &str,
        project_id: &str,
    ) -> Result<Option<HubProjectPolicy>> {
        let conn = self.lock_global()?;
        conn.query_row(
            "SELECT host_id, project_id, path_fingerprint, inherit_env_defaults,
                    enabled_global_json, disabled_global_json, reauth_required
             FROM hub_project_policies
             WHERE host_id = ?1 AND project_id = ?2",
            params![host_id, project_id],
            |r| {
                Ok(HubProjectPolicy {
                    host_id: r.get(0)?,
                    project_id: r.get(1)?,
                    path_fingerprint: r.get(2)?,
                    inherit_env_defaults: r.get::<_, i32>(3)? != 0,
                    enabled_global_connectors: serde_json::from_str(&r.get::<_, String>(4)?)
                        .unwrap_or_default(),
                    disabled_global_connectors: serde_json::from_str(&r.get::<_, String>(5)?)
                        .unwrap_or_default(),
                    reauth_required: r.get::<_, i32>(6)? != 0,
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn revoke_project_grants(&self, self_host_id: &str, project_id: &str) -> Result<()> {
        let now = now_epoch_secs();
        {
            let mut conn = self.lock_host()?;
            let tx = conn.transaction()?;
            tx.execute(
                "DELETE FROM project_links WHERE project_id = ?1 OR (peer_host_id = ?2 AND peer_project_id = ?1)",
                params![project_id, self_host_id],
            )?;
            tx.execute(
                "DELETE FROM inbound_peer_grants WHERE target_project_id = ?1 OR (origin_host_id = ?2 AND origin_project_id = ?1)",
                params![project_id, self_host_id],
            )?;
            tx.execute(
                "DELETE FROM project_doc_manifests WHERE project_id = ?1",
                params![project_id],
            )?;
            let doc_uris: Vec<String> = {
                let mut stmt = tx.prepare(
                    "SELECT uri FROM context_items
                     WHERE scope_kind = 'project' AND scope_id = ?1 AND connector_id = ?2",
                )?;
                let collected = stmt
                    .query_map(params![project_id, BUILTIN_DOCS_ID], |r| r.get(0))?
                    .collect::<rusqlite::Result<Vec<_>>>();
                collected?
            };
            for uri in doc_uris {
                delete_item_in_tx(&tx, &uri)?;
            }
            // Persist `reauth_required = 1` and wipe global connector grants because `Store::add_named_project`
            // reuses hidden `project_id` rows when the same directory is later re-added!
            tx.execute(
                "INSERT INTO project_context_settings(
                    project_id, filter_digest, path_fingerprint, reauth_required, has_host_override,
                    watched_dirs_json, include_globs_json, exclude_globs_json, respect_gitignore,
                    inherit_env_defaults, enabled_global_json, disabled_global_json, repo_key, updated_at
                 ) VALUES (?1, '', '', 1, 0, '[]', '[]', '[]', 1, 0, '[]', '[]', NULL, ?2)
                 ON CONFLICT(project_id) DO UPDATE SET
                    filter_digest = '',
                    path_fingerprint = '',
                    reauth_required = 1,
                    has_host_override = 0,
                    watched_dirs_json = '[]',
                    include_globs_json = '[]',
                    exclude_globs_json = '[]',
                    respect_gitignore = 1,
                    inherit_env_defaults = 0,
                    enabled_global_json = '[]',
                    disabled_global_json = '[]',
                    repo_key = NULL,
                    updated_at = excluded.updated_at",
                params![project_id, now],
            )?;
            tx.commit()?;
        }
        self.quarantine_hub_project_policy_inner(self_host_id, project_id, "", true)?;
        Ok(())
    }
}

fn sanitize_string_list(items: &[String], max_items: usize, max_chars: usize) -> Vec<String> {
    items
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .take(max_items)
        .map(|s| s.chars().take(max_chars).collect())
        .collect()
}

fn clamp_char_boundary(s: &str, mut idx: usize) -> usize {
    idx = idx.min(s.len());
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn slice_body_by_section(
    full_body: &str,
    sections: &[ContextSectionSummary],
    selector: &str,
) -> Option<String> {
    let sel_lower = selector.to_ascii_lowercase();
    let matched = sections.iter().find(|sec| {
        sec.id.eq_ignore_ascii_case(selector)
            || sec.heading.to_ascii_lowercase().contains(&sel_lower)
    })?;
    let start_line = matched.line_start?.max(1) as usize;
    let end_line = matched.line_end.unwrap_or(u32::MAX) as usize;
    let lines: Vec<&str> = full_body.lines().collect();
    if start_line > lines.len() {
        return None;
    }
    let slice = &lines[start_line - 1..lines.len().min(end_line)];
    Some(slice.join("\n"))
}

fn open_wal_db(path: &Path) -> Result<Connection> {
    if let Ok(meta) = std::fs::symlink_metadata(path)
        && meta.file_type().is_symlink()
    {
        bail!(
            "context database path cannot be a symlink: {}",
            path.display()
        );
    }
    let conn = Connection::open(path)
        .with_context(|| format!("failed to open context database {}", path.display()))?;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;
         PRAGMA foreign_keys = ON;",
    )?;
    Ok(conn)
}

fn init_common_item_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS context_items (
            uri TEXT PRIMARY KEY,
            scope_kind TEXT NOT NULL,
            scope_id TEXT NOT NULL,
            connector_id TEXT NOT NULL,
            connector_name TEXT NOT NULL,
            kind TEXT NOT NULL,
            title TEXT NOT NULL,
            breadcrumb TEXT NOT NULL,
            summary TEXT NOT NULL,
            body TEXT NOT NULL,
            sections_json TEXT NOT NULL DEFAULT '[]',
            symbols_and_paths TEXT NOT NULL DEFAULT '',
            related_uris_json TEXT NOT NULL DEFAULT '[]',
            rel_path TEXT,
            line_start INTEGER,
            line_end INTEGER,
            trust_tier TEXT NOT NULL,
            staleness_anchor TEXT,
            token_estimate INTEGER NOT NULL DEFAULT 1,
            source_updated_at REAL NOT NULL,
            ingested_at REAL NOT NULL,
            origin_host_id TEXT,
            origin_host_name TEXT,
            origin_project_id TEXT,
            origin_project_name TEXT,
            origin_project_path TEXT,
            editable INTEGER NOT NULL DEFAULT 0,
            deletable INTEGER NOT NULL DEFAULT 0
         );
         CREATE INDEX IF NOT EXISTS idx_context_items_scope
            ON context_items(scope_kind, scope_id, connector_id);
         CREATE VIRTUAL TABLE IF NOT EXISTS context_fts USING fts5(
            uri UNINDEXED,
            symbols_tokens,
            title_tokens,
            summary_tokens,
            body_tokens
         );",
    )?;
    Ok(())
}

fn init_host_specific_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_doc_manifests (
            project_id TEXT NOT NULL,
            rel_path TEXT NOT NULL,
            mtime_ns INTEGER NOT NULL,
            byte_len INTEGER NOT NULL,
            content_hash TEXT NOT NULL,
            uri TEXT NOT NULL,
            PRIMARY KEY (project_id, rel_path)
         );
         CREATE TABLE IF NOT EXISTS project_context_settings (
            project_id TEXT PRIMARY KEY,
            filter_digest TEXT NOT NULL DEFAULT '',
            path_fingerprint TEXT NOT NULL DEFAULT '',
            reauth_required INTEGER NOT NULL DEFAULT 0,
            has_host_override INTEGER NOT NULL DEFAULT 0,
            watched_dirs_json TEXT NOT NULL DEFAULT '[]',
            include_globs_json TEXT NOT NULL DEFAULT '[]',
            exclude_globs_json TEXT NOT NULL DEFAULT '[]',
            respect_gitignore INTEGER NOT NULL DEFAULT 1,
            inherit_env_defaults INTEGER NOT NULL DEFAULT 1,
            enabled_global_json TEXT NOT NULL DEFAULT '[]',
            disabled_global_json TEXT NOT NULL DEFAULT '[]',
            repo_key TEXT,
            updated_at REAL NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS env_context_settings (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            default_global_json TEXT NOT NULL DEFAULT '[]'
         );
         CREATE TABLE IF NOT EXISTS project_links (
            project_id TEXT NOT NULL,
            path_fingerprint TEXT NOT NULL,
            peer_host_id TEXT NOT NULL,
            peer_host_name TEXT NOT NULL,
            peer_project_id TEXT NOT NULL,
            peer_project_name TEXT NOT NULL,
            peer_project_path TEXT NOT NULL,
            peer_path_fingerprint TEXT NOT NULL,
            created_at REAL NOT NULL,
            PRIMARY KEY (project_id, peer_host_id, peer_project_id)
         );
         CREATE TABLE IF NOT EXISTS task_context_state (
            session_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            goal TEXT NOT NULL DEFAULT '',
            constraints_json TEXT NOT NULL DEFAULT '[]',
            plan_items_json TEXT NOT NULL DEFAULT '[]',
            open_loops_json TEXT NOT NULL DEFAULT '[]',
            active_files_json TEXT NOT NULL DEFAULT '[]',
            mounts_json TEXT NOT NULL DEFAULT '[]',
            updated_at REAL NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS staged_context_snapshots (
            session_id TEXT NOT NULL,
            uri TEXT NOT NULL,
            detail_json TEXT NOT NULL,
            staged_at REAL NOT NULL,
            PRIMARY KEY (session_id, uri)
         );
         CREATE TABLE IF NOT EXISTS inbound_peer_grants (
            target_project_id TEXT NOT NULL,
            target_path_fingerprint TEXT NOT NULL,
            origin_host_id TEXT NOT NULL,
            origin_project_id TEXT NOT NULL,
            origin_path_fingerprint TEXT NOT NULL,
            created_at REAL NOT NULL,
            PRIMARY KEY (target_project_id, origin_host_id, origin_project_id)
         );",
    )?;
    let _ = conn.execute(
        "ALTER TABLE project_context_settings ADD COLUMN path_fingerprint TEXT NOT NULL DEFAULT ''",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE project_context_settings ADD COLUMN reauth_required INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "DELETE FROM staged_context_snapshots WHERE session_id = '*'",
        [],
    );
    Ok(())
}

fn init_global_specific_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS connector_prefs (
            connector_id TEXT PRIMARY KEY,
            enabled INTEGER,
            last_status TEXT,
            last_message TEXT,
            auth_action_json TEXT,
            updated_at REAL NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS connector_cursors (
            connector_id TEXT NOT NULL,
            subscription_id TEXT NOT NULL,
            cursor_blob TEXT NOT NULL,
            last_sync_at REAL NOT NULL,
            last_error TEXT,
            PRIMARY KEY (connector_id, subscription_id)
         );
         CREATE TABLE IF NOT EXISTS hub_peer_grants (
            origin_host_id TEXT NOT NULL,
            origin_project_id TEXT NOT NULL,
            origin_path_fingerprint TEXT NOT NULL,
            target_host_id TEXT NOT NULL,
            target_project_id TEXT NOT NULL,
            target_path_fingerprint TEXT NOT NULL,
            created_at REAL NOT NULL,
            PRIMARY KEY (origin_host_id, origin_project_id, target_host_id, target_project_id)
         );
         CREATE TABLE IF NOT EXISTS hub_project_policies (
            host_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            path_fingerprint TEXT NOT NULL,
            reauth_required INTEGER NOT NULL DEFAULT 0,
            inherit_env_defaults INTEGER NOT NULL DEFAULT 1,
            enabled_global_json TEXT NOT NULL DEFAULT '[]',
            disabled_global_json TEXT NOT NULL DEFAULT '[]',
            updated_at REAL NOT NULL DEFAULT 0,
            PRIMARY KEY (host_id, project_id)
         );",
    )?;
    let _ = conn.execute(
        "ALTER TABLE hub_project_policies ADD COLUMN reauth_required INTEGER NOT NULL DEFAULT 0",
        [],
    );
    Ok(())
}

#[derive(Serialize, Deserialize)]
struct StoredStagedSnapshot {
    detail: ContextItemDetail,
    #[serde(default)]
    is_full_body: bool,
}

fn parse_stored_staged_snapshot(raw: &str) -> Option<StoredStagedSnapshot> {
    if let Ok(wrapped) = serde_json::from_str::<StoredStagedSnapshot>(raw) {
        return Some(wrapped);
    }
    serde_json::from_str::<ContextItemDetail>(raw)
        .ok()
        .map(|detail| StoredStagedSnapshot {
            is_full_body: !detail.truncated,
            detail,
        })
}

fn split_snapshot_uri(raw_uri: &str) -> (&str, Option<&str>) {
    let trimmed = raw_uri.trim();
    match trimmed.split_once('#') {
        Some((b, s)) if !trimmed.contains("/session/") => (b, (!s.is_empty()).then_some(s)),
        _ => (trimmed, None),
    }
}

fn snapshot_slice_key(base_uri: &str, section: Option<&str>, offset: Option<u32>) -> String {
    format!(
        "{base_uri}::slice#sec={}@off={}",
        section.unwrap_or(""),
        offset.unwrap_or(0)
    )
}

fn upsert_item_in_tx(tx: &rusqlite::Transaction<'_>, record: &UpsertContextRecord) -> Result<()> {
    if record.editable && record.body.len() > MAX_STORED_BODY_BYTES {
        bail!(
            "笔记正文超出 256 KiB 上限（当前 {} B），请精简或拆分后再保存",
            record.body.len()
        );
    }
    let bounded_cut = clamp_char_boundary(&record.body, MAX_STORED_BODY_BYTES);
    let bounded_body = &record.body[..bounded_cut];
    let token_est = estimate_tokens(bounded_body);
    let now = now_epoch_secs();
    let trust_str = serde_json::to_value(record.trust_tier)?
        .as_str()
        .unwrap_or("user_authored")
        .to_owned();
    let sections_json = serde_json::to_string(&record.sections)?;
    let related_json = serde_json::to_string(&record.related_uris)?;

    tx.execute(
        "INSERT INTO context_items(
            uri, scope_kind, scope_id, connector_id, connector_name, kind, title, breadcrumb,
            summary, body, sections_json, symbols_and_paths, related_uris_json, rel_path,
            line_start, line_end, trust_tier, staleness_anchor, token_estimate,
            source_updated_at, ingested_at, origin_host_id, origin_host_name,
            origin_project_id, origin_project_name, origin_project_path, editable, deletable
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
            ?9, ?10, ?11, ?12, ?13, ?14,
            ?15, ?16, ?17, ?18, ?19,
            ?20, ?21, ?22, ?23,
            ?24, ?25, ?26, ?27, ?28
         )
         ON CONFLICT(uri) DO UPDATE SET
            scope_kind = excluded.scope_kind,
            scope_id = excluded.scope_id,
            connector_id = excluded.connector_id,
            connector_name = excluded.connector_name,
            kind = excluded.kind,
            title = excluded.title,
            breadcrumb = excluded.breadcrumb,
            summary = excluded.summary,
            body = excluded.body,
            sections_json = excluded.sections_json,
            symbols_and_paths = excluded.symbols_and_paths,
            related_uris_json = excluded.related_uris_json,
            rel_path = excluded.rel_path,
            line_start = excluded.line_start,
            line_end = excluded.line_end,
            trust_tier = excluded.trust_tier,
            staleness_anchor = excluded.staleness_anchor,
            token_estimate = excluded.token_estimate,
            source_updated_at = excluded.source_updated_at,
            ingested_at = excluded.ingested_at,
            origin_host_id = excluded.origin_host_id,
            origin_host_name = excluded.origin_host_name,
            origin_project_id = excluded.origin_project_id,
            origin_project_name = excluded.origin_project_name,
            origin_project_path = excluded.origin_project_path,
            editable = excluded.editable,
            deletable = excluded.deletable",
        params![
            record.uri,
            record.scope_kind.as_str(),
            record.scope_id,
            record.connector_id,
            record.connector_name,
            record.kind,
            record.title,
            record.breadcrumb,
            record.summary,
            bounded_body,
            sections_json,
            record.symbols_and_paths,
            related_json,
            record.rel_path,
            record.line_start,
            record.line_end,
            trust_str,
            record.staleness_anchor,
            token_est,
            record.source_updated_at,
            now,
            record.origin_host_id,
            record.origin_host_name,
            record.origin_project_id,
            record.origin_project_name,
            record.origin_project_path,
            i64::from(record.editable),
            i64::from(record.deletable),
        ],
    )?;

    tx.execute(
        "DELETE FROM context_fts WHERE uri = ?1",
        params![record.uri],
    )?;
    tx.execute(
        "INSERT INTO context_fts(uri, symbols_tokens, title_tokens, summary_tokens, body_tokens)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            record.uri,
            fts_tokenize_for_index(&format!(
                "{} {}",
                record.symbols_and_paths, record.connector_name
            )),
            fts_tokenize_for_index(&format!("{} {}", record.title, record.breadcrumb)),
            fts_tokenize_for_index(&record.summary),
            fts_tokenize_for_index(bounded_body),
        ],
    )?;
    Ok(())
}

fn delete_item_in_tx(tx: &rusqlite::Transaction<'_>, uri: &str) -> Result<bool> {
    tx.execute("DELETE FROM context_fts WHERE uri = ?1", params![uri])?;
    let changed = tx.execute("DELETE FROM context_items WHERE uri = ?1", params![uri])?;
    Ok(changed > 0)
}

fn parse_scope_kind(raw: &str) -> ContextScopeKind {
    match raw {
        "global" => ContextScopeKind::Global,
        "repo" => ContextScopeKind::Repo,
        "project" => ContextScopeKind::Project,
        "task" => ContextScopeKind::Task,
        _ => ContextScopeKind::Project,
    }
}

fn parse_trust_tier(raw: &str) -> ContextTrustTier {
    serde_json::from_value(serde_json::Value::String(raw.to_owned()))
        .unwrap_or(ContextTrustTier::UserAuthored)
}

fn row_to_item_summary(r: &rusqlite::Row<'_>) -> rusqlite::Result<ContextItemSummary> {
    let scope_raw: String = r.get(1)?;
    let trust_raw: String = r.get(12)?;
    Ok(ContextItemSummary {
        uri: r.get(0)?,
        scope_kind: parse_scope_kind(&scope_raw),
        scope_id: r.get(2)?,
        connector_id: r.get(3)?,
        connector_name: r.get(4)?,
        kind: r.get(5)?,
        title: r.get(6)?,
        breadcrumb: r.get(7)?,
        summary: r.get(8)?,
        rel_path: r.get(9)?,
        line_start: r.get(10)?,
        line_end: r.get(11)?,
        trust_tier: parse_trust_tier(&trust_raw),
        staleness_anchor: r.get(13)?,
        token_estimate: r.get(14)?,
        source_updated_at: r.get(15)?,
        ingested_at: r.get(16)?,
        origin_host_id: r.get(17)?,
        origin_host_name: r.get(18)?,
        origin_project_id: r.get(19)?,
        origin_project_name: r.get(20)?,
        origin_project_path: r.get(21)?,
        editable: r.get::<_, i64>(22)? != 0,
        deletable: r.get::<_, i64>(23)? != 0,
        cached_fallback: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fts5_ranks_project_docs_above_chat_turns_and_matches_cjk_and_camelcase() {
        let dir = tempfile::tempdir().unwrap();
        let store = ContextStore::open(dir.path()).unwrap();

        store
            .upsert_item(&UpsertContextRecord {
                uri: "ctx://local/continue/session/s1#turn-1".into(),
                scope_kind: ContextScopeKind::Repo,
                scope_id: "repo-1".into(),
                connector_id: BUILTIN_TURNS_ID.into(),
                connector_name: "对话与变更历史".into(),
                kind: "session_turn".into(),
                title: "排查 TurnProvider 显存飙升".into(),
                breadcrumb: "session / s1".into(),
                summary: "讨论了 TurnProvider 缓存设计".into(),
                body: "我们讨论了 TurnProvider 和显存飙升的问题。".into(),
                sections: vec![],
                symbols_and_paths: "crates/continue-server/src/providers.rs".into(),
                related_uris: vec![],
                rel_path: None,
                line_start: None,
                line_end: None,
                trust_tier: ContextTrustTier::ProjectDerived,
                staleness_anchor: None,
                source_updated_at: 100.0,
                origin_host_id: Some("local".into()),
                origin_host_name: Some("本机".into()),
                origin_project_id: Some("p1".into()),
                origin_project_name: Some("continue".into()),
                origin_project_path: Some("/tmp/continue".into()),
                editable: false,
                deletable: true,
            })
            .unwrap();

        store
            .upsert_item(&UpsertContextRecord {
                uri: "ctx://local/continue/doc/docs/providers.md".into(),
                scope_kind: ContextScopeKind::Project,
                scope_id: "p1".into(),
                connector_id: BUILTIN_DOCS_ID.into(),
                connector_name: "项目文档".into(),
                kind: "project_doc".into(),
                title: "Provider Architecture".into(),
                breadcrumb: "docs/providers.md > TurnProvider".into(),
                summary: "权威契约：TurnProvider 显存飙升防护上限".into(),
                body: "# Provider Architecture\nTurnProvider 显存飙升硬上限说明。".into(),
                sections: vec![ContextSectionSummary {
                    id: "provider-architecture".into(),
                    heading: "Provider Architecture".into(),
                    line_start: Some(1),
                    line_end: Some(2),
                }],
                symbols_and_paths: "docs/providers.md TurnProvider".into(),
                related_uris: vec![],
                rel_path: Some("docs/providers.md".into()),
                line_start: Some(1),
                line_end: Some(2),
                trust_tier: ContextTrustTier::ProjectAuthoritative,
                staleness_anchor: Some("abc".into()),
                source_updated_at: 90.0,
                origin_host_id: Some("local".into()),
                origin_host_name: Some("本机".into()),
                origin_project_id: Some("p1".into()),
                origin_project_name: Some("continue".into()),
                origin_project_path: Some("/tmp/continue".into()),
                editable: false,
                deletable: false,
            })
            .unwrap();

        let hits = store
            .query_items(ContextItemQuery {
                raw_query: Some("显存飙升"),
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].kind, "project_doc");
        assert_eq!(hits[1].kind, "session_turn");

        let camel_hits = store
            .query_items(ContextItemQuery {
                raw_query: Some("Provider"),
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(camel_hits.len(), 2);
    }

    #[test]
    fn peer_link_invalidates_when_source_or_target_project_path_changes() {
        let dir = tempfile::tempdir().unwrap();
        let proj_a_v1 = dir.path().join("proj-a-v1");
        let proj_a_v2 = dir.path().join("proj-a-v2");
        let proj_b_v1 = dir.path().join("proj-b-v1");
        let proj_b_v2 = dir.path().join("proj-b-v2");
        for p in [&proj_a_v1, &proj_a_v2, &proj_b_v1, &proj_b_v2] {
            std::fs::create_dir_all(p).unwrap();
        }
        let store = ContextStore::open(&dir.path().join("state")).unwrap();
        let b_fp_v1 = canonical_path_fingerprint(&proj_b_v1.to_string_lossy());
        let proj_a_v1_str = proj_a_v1.to_string_lossy();
        let proj_b_v1_str = proj_b_v1.to_string_lossy();
        store
            .bind_peer_link(BindPeerLinkParams {
                project_id: "pa",
                live_project_path: &proj_a_v1_str,
                peer_host_id: "local",
                peer_host_name: "本机",
                peer_project_id: "pb",
                peer_project_name: "peer-b",
                peer_project_path: &proj_b_v1_str,
                peer_path_fingerprint: &b_fp_v1,
            })
            .unwrap();

        let ok_links = store
            .list_peer_links("pa", &proj_a_v1.to_string_lossy(), "local", |_| {
                Some(proj_b_v1.to_string_lossy().into_owned())
            })
            .unwrap();
        assert!(ok_links[0].valid);

        // Source project directory edited -> invalidated!
        let src_changed = store
            .list_peer_links("pa", &proj_a_v2.to_string_lossy(), "local", |_| {
                Some(proj_b_v1.to_string_lossy().into_owned())
            })
            .unwrap();
        assert!(!src_changed[0].valid);
        assert!(
            src_changed[0]
                .invalidation_reason
                .as_deref()
                .unwrap_or("")
                .contains("authorization_invalidated_path_changed")
        );

        // Target project directory edited -> invalidated!
        let dst_changed = store
            .list_peer_links("pa", &proj_a_v1.to_string_lossy(), "local", |_| {
                Some(proj_b_v2.to_string_lossy().into_owned())
            })
            .unwrap();
        assert!(!dst_changed[0].valid);
        assert!(
            dst_changed[0]
                .invalidation_reason
                .as_deref()
                .unwrap_or("")
                .contains("authorization_invalidated_path_changed")
        );
    }

    #[test]
    fn sql_pushdown_preserves_project_results_when_another_project_has_500_newer_matches() {
        let dir = tempfile::tempdir().unwrap();
        let store = ContextStore::open(&dir.path().join("state")).unwrap();

        // Project B has 1 older matching document.
        store
            .upsert_item(&UpsertContextRecord {
                uri: "ctx://local/proj-b/doc/docs/target.md".into(),
                scope_kind: ContextScopeKind::Project,
                scope_id: "proj-b".into(),
                connector_id: BUILTIN_DOCS_ID.into(),
                connector_name: "项目文档".into(),
                kind: "project_doc".into(),
                title: "Target Architecture".into(),
                breadcrumb: "docs/target.md".into(),
                summary: "sharedkeyword in project B".into(),
                body: "# Target\nsharedkeyword details for project B.".into(),
                sections: vec![],
                symbols_and_paths: "docs/target.md".into(),
                related_uris: vec![],
                rel_path: Some("docs/target.md".into()),
                line_start: Some(1),
                line_end: Some(2),
                trust_tier: ContextTrustTier::ProjectAuthoritative,
                staleness_anchor: None,
                source_updated_at: 10.0,
                origin_host_id: Some("local".into()),
                origin_host_name: Some("本机".into()),
                origin_project_id: Some("proj-b".into()),
                origin_project_name: Some("proj-b".into()),
                origin_project_path: Some("/tmp/proj-b".into()),
                editable: false,
                deletable: false,
            })
            .unwrap();

        // Project A has 520 newer matching documents (exceeding both FTS 400 and catalog 500 caps).
        for idx in 0..520 {
            store
                .upsert_item(&UpsertContextRecord {
                    uri: format!("ctx://local/proj-a/doc/docs/doc-{idx}.md"),
                    scope_kind: ContextScopeKind::Project,
                    scope_id: "proj-a".into(),
                    connector_id: BUILTIN_DOCS_ID.into(),
                    connector_name: "项目文档".into(),
                    kind: "project_doc".into(),
                    title: format!("Project A Doc {idx}"),
                    breadcrumb: format!("docs/doc-{idx}.md"),
                    summary: format!("sharedkeyword newer entry {idx}"),
                    body: format!("# Doc {idx}\nsharedkeyword content {idx}"),
                    sections: vec![],
                    symbols_and_paths: format!("docs/doc-{idx}.md"),
                    related_uris: vec![],
                    rel_path: Some(format!("docs/doc-{idx}.md")),
                    line_start: Some(1),
                    line_end: Some(2),
                    trust_tier: ContextTrustTier::ProjectAuthoritative,
                    staleness_anchor: None,
                    source_updated_at: 1_000.0 + f64::from(idx),
                    origin_host_id: Some("local".into()),
                    origin_host_name: Some("本机".into()),
                    origin_project_id: Some("proj-a".into()),
                    origin_project_name: Some("proj-a".into()),
                    origin_project_path: Some("/tmp/proj-a".into()),
                    editable: false,
                    deletable: false,
                })
                .unwrap();
        }

        let b_scopes = vec![(ContextScopeKind::Project, "proj-b".to_owned())];
        let fts_hits = store
            .query_items(ContextItemQuery {
                allowed_scopes: Some(&b_scopes),
                raw_query: Some("sharedkeyword"),
                limit: 20,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            fts_hits.len(),
            1,
            "FTS5 search must push project scope before LIMIT"
        );
        assert_eq!(fts_hits[0].uri, "ctx://local/proj-b/doc/docs/target.md");

        let catalog_hits = store
            .query_items(ContextItemQuery {
                allowed_scopes: Some(&b_scopes),
                raw_query: None,
                limit: 20,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            catalog_hits.len(),
            1,
            "catalog listing must push project scope before LIMIT"
        );
        assert_eq!(catalog_hits[0].uri, "ctx://local/proj-b/doc/docs/target.md");

        let uri_fallback_hits = store
            .query_items(ContextItemQuery {
                allowed_scopes: Some(&b_scopes),
                raw_query: Some("ctx://local/"),
                limit: 20,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            uri_fallback_hits.len(),
            1,
            "URI LIKE fallback must push project scope before LIMIT"
        );
    }

    #[test]
    fn editable_notes_reject_over_256kib_and_round_trip_20kib_with_full_body() {
        let dir = tempfile::tempdir().unwrap();
        let store = ContextStore::open(&dir.path().join("state")).unwrap();

        let oversized = "x".repeat(MAX_STORED_BODY_BYTES + 1);
        let err = store
            .upsert_item(&UpsertContextRecord {
                uri: "ctx://global/note/huge".into(),
                scope_kind: ContextScopeKind::Global,
                scope_id: "global".into(),
                connector_id: BUILTIN_NOTES_ID.into(),
                connector_name: "自定义笔记".into(),
                kind: "note".into(),
                title: "Oversized Note".into(),
                breadcrumb: "全局自定义笔记".into(),
                summary: "too big".into(),
                body: oversized,
                sections: vec![],
                symbols_and_paths: "huge".into(),
                related_uris: vec![],
                rel_path: None,
                line_start: None,
                line_end: None,
                trust_tier: ContextTrustTier::UserAuthored,
                staleness_anchor: None,
                source_updated_at: 100.0,
                origin_host_id: Some("local".into()),
                origin_host_name: None,
                origin_project_id: None,
                origin_project_name: None,
                origin_project_path: None,
                editable: true,
                deletable: true,
            })
            .expect_err("editable note > 256 KiB must fail explicitly instead of truncating");
        assert!(err.to_string().contains("256 KiB"));

        let twenty_kib = format!("{}\nTAIL_MARKER_END", "a".repeat(20 * 1024));
        store
            .upsert_item(&UpsertContextRecord {
                uri: "ctx://global/note/twenty-kib".into(),
                scope_kind: ContextScopeKind::Global,
                scope_id: "global".into(),
                connector_id: BUILTIN_NOTES_ID.into(),
                connector_name: "自定义笔记".into(),
                kind: "note".into(),
                title: "20 KiB Spec".into(),
                breadcrumb: "全局自定义笔记".into(),
                summary: "long note".into(),
                body: twenty_kib.clone(),
                sections: vec![],
                symbols_and_paths: "twenty-kib".into(),
                related_uris: vec![],
                rel_path: None,
                line_start: None,
                line_end: None,
                trust_tier: ContextTrustTier::UserAuthored,
                staleness_anchor: None,
                source_updated_at: 101.0,
                origin_host_id: Some("local".into()),
                origin_host_name: None,
                origin_project_id: None,
                origin_project_name: None,
                origin_project_path: None,
                editable: true,
                deletable: true,
            })
            .unwrap();

        let preview = store
            .read_item_detail("ctx://global/note/twenty-kib", None, None, "local", None)
            .unwrap()
            .unwrap();
        assert!(preview.truncated);
        assert_eq!(preview.body.len(), MAX_READ_SLICE_BYTES);

        let full = store
            .read_item_detail_ext(
                "ctx://global/note/twenty-kib",
                None,
                None,
                true,
                "local",
                None,
            )
            .unwrap()
            .unwrap();
        assert!(!full.truncated);
        assert_eq!(full.body, twenty_kib);
    }

    #[test]
    fn offline_staged_snapshots_reject_wildcard_isolate_sessions_and_slice_accurately() {
        let dir = tempfile::tempdir().unwrap();
        let store = ContextStore::open(&dir.path().join("state")).unwrap();

        let page1 = "P1_".repeat(6000); // 18,000 bytes (> 16 KiB)
        let page2 = "P2_".repeat(6000); // 18,000 bytes
        let full_doc = format!("# Intro\n{page1}\n## Deep Dive\n{page2}\nFINAL_LINE");
        let base_item = ContextItemSummary {
            uri: "ctx://local/peer-proj/doc/docs/long.md".into(),
            scope_kind: ContextScopeKind::Project,
            scope_id: "peer-proj".into(),
            connector_id: BUILTIN_DOCS_ID.into(),
            connector_name: "项目文档".into(),
            kind: "project_doc".into(),
            title: "Long Peer Doc".into(),
            breadcrumb: "docs/long.md".into(),
            summary: "long doc".into(),
            rel_path: Some("docs/long.md".into()),
            line_start: Some(1),
            line_end: Some(5),
            trust_tier: ContextTrustTier::CrossProjectReference,
            staleness_anchor: None,
            token_estimate: 9000,
            source_updated_at: 100.0,
            ingested_at: 100.0,
            origin_host_id: Some("local".into()),
            origin_host_name: Some("本机".into()),
            origin_project_id: Some("peer-proj".into()),
            origin_project_name: Some("peer-proj".into()),
            origin_project_path: Some("/tmp/peer-proj".into()),
            editable: false,
            deletable: false,
            cached_fallback: false,
        };
        let full_detail = ContextItemDetail {
            item: base_item.clone(),
            body: full_doc.clone(),
            envelope: String::new(),
            sections: vec![
                continue_protocol::ContextSectionSummary {
                    id: "intro".into(),
                    heading: "Intro".into(),
                    line_start: Some(1),
                    line_end: Some(2),
                },
                continue_protocol::ContextSectionSummary {
                    id: "deep-dive".into(),
                    heading: "Deep Dive".into(),
                    line_start: Some(3),
                    line_end: Some(5),
                },
            ],
            related_uris: vec![],
            truncated: false,
            next_offset: None,
        };

        // 1. Wildcard `*` session ID must be rejected!
        assert!(
            store
                .stage_snapshots("*", std::slice::from_ref(&full_detail))
                .is_err()
        );

        // 2. Partial read-through of Page 2 (`offset = 16384`) must NOT masquerade as Page 1 (`offset = 0`)!
        let page2_slice = ContextItemDetail {
            body: "PAGE_TWO_ONLY_SLICE".into(),
            truncated: false,
            next_offset: None,
            ..full_detail.clone()
        };
        store
            .stage_read_through_snapshot(
                "sess-partial",
                &base_item.uri,
                None,
                Some(16384),
                &page2_slice,
            )
            .unwrap();
        assert!(
            store
                .get_staged_snapshot(
                    "Some-other-sess".into(),
                    &base_item.uri,
                    None,
                    Some(16384),
                    "devbox",
                    None
                )
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .get_staged_snapshot(
                    Some("sess-partial"),
                    &base_item.uri,
                    None,
                    None,
                    "devbox",
                    None,
                )
                .unwrap()
                .is_none(),
            "reading Page 1 offline when only Page 2 was cached must return None instead of Page 2"
        );
        let hit_p2 = store
            .get_staged_snapshot(
                Some("sess-partial"),
                &base_item.uri,
                None,
                Some(16384),
                "devbox",
                None,
            )
            .unwrap()
            .expect("exact cached Page 2 slice must hit");
        assert_eq!(hit_p2.body, "PAGE_TWO_ONLY_SLICE");

        // 3. Partial read-through of truncated Page 1 (`offset = 0, truncated = true`) must NOT repeat Page 1 for Page 2!
        let page1_truncated = ContextItemDetail {
            body: "PAGE_ONE_TRUNCATED".into(),
            truncated: true,
            next_offset: Some(16384),
            ..full_detail.clone()
        };
        store
            .stage_read_through_snapshot(
                "sess-p1-only",
                &base_item.uri,
                None,
                None,
                &page1_truncated,
            )
            .unwrap();
        assert!(
            store
                .get_staged_snapshot(
                    Some("sess-p1-only"),
                    &base_item.uri,
                    None,
                    Some(16384),
                    "devbox",
                    None,
                )
                .unwrap()
                .is_none(),
            "reading uncached Page 2 offline must return None instead of repeating Page 1"
        );

        // 4. Full-body snapshot staged for `sess-full` dynamically re-slices Page 1, Page 2, and `--section`!
        store
            .stage_snapshots("sess-full", std::slice::from_ref(&full_detail))
            .unwrap();
        let s_p1 = store
            .get_staged_snapshot(
                Some("sess-full"),
                &base_item.uri,
                None,
                None,
                "devbox",
                None,
            )
            .unwrap()
            .unwrap();
        assert!(s_p1.truncated);
        assert_eq!(s_p1.next_offset, Some(MAX_READ_SLICE_BYTES as u32));

        let s_sec = store
            .get_staged_snapshot(
                Some("sess-full"),
                &base_item.uri,
                Some("deep-dive"),
                None,
                "devbox",
                None,
            )
            .unwrap()
            .unwrap();
        assert!(s_sec.body.starts_with("## Deep Dive"));
        assert!(
            store
                .get_staged_snapshot(
                    Some("sess-full"),
                    &base_item.uri,
                    Some("non-existent-section"),
                    None,
                    "devbox",
                    None,
                )
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn stage_snapshots_compacts_256kib_item_with_envelope_rebuilds_slices_and_rejects_oversized() {
        let dir = tempfile::tempdir().unwrap();
        let store = ContextStore::open(dir.path()).unwrap();

        let header = "# Large Spec\nIntro paragraph.\n## Final Chapter\n";
        let tail_marker = "\nEND_OF_256KIB_DOCUMENT";
        let filler_len = MAX_STORED_BODY_BYTES - header.len() - tail_marker.len();
        let body_256k = format!("{header}{}{tail_marker}", "M".repeat(filler_len));
        assert_eq!(body_256k.len(), MAX_STORED_BODY_BYTES);
        let line_count = body_256k.lines().count() as u32;

        let uri = "ctx://local/core-12345678/doc/docs/max-spec.md";
        let item = ContextItemSummary {
            uri: uri.into(),
            scope_kind: ContextScopeKind::Project,
            scope_id: "12345678-0000-0000-0000-000000000000".into(),
            connector_id: BUILTIN_DOCS_ID.into(),
            connector_name: "项目文档".into(),
            kind: "project_doc".into(),
            title: "Large Spec".into(),
            breadcrumb: "docs/max-spec.md".into(),
            summary: "256 KiB boundary specification".into(),
            rel_path: Some("docs/max-spec.md".into()),
            line_start: Some(1),
            line_end: Some(line_count),
            trust_tier: ContextTrustTier::CrossProjectReference,
            staleness_anchor: Some("deadbeefcafe".into()),
            token_estimate: 65536,
            source_updated_at: 100.0,
            ingested_at: 100.0,
            origin_host_id: Some("local".into()),
            origin_host_name: Some("本机".into()),
            origin_project_id: Some("12345678-0000-0000-0000-000000000000".into()),
            origin_project_name: Some("core".into()),
            origin_project_path: Some("/Users/dev/core".into()),
            editable: false,
            deletable: false,
            cached_fallback: false,
        };
        let full_envelope = format_context_envelope(
            &EnvelopeProvenance {
                uri,
                connector_id: &item.connector_id,
                trust: item.trust_tier,
                origin_host_id: item.origin_host_id.as_deref(),
                origin_host_name: item.origin_host_name.as_deref(),
                origin_project_name: item.origin_project_name.as_deref(),
                origin_project_path: item.origin_project_path.as_deref(),
                current_host_id: "local",
                current_target_label: Some("local:/Users/dev/core"),
            },
            &body_256k,
        );
        let detail_256k = ContextItemDetail {
            item: item.clone(),
            body: body_256k,
            envelope: full_envelope,
            sections: vec![
                ContextSectionSummary {
                    id: "large-spec".into(),
                    heading: "Large Spec".into(),
                    line_start: Some(1),
                    line_end: Some(line_count),
                },
                ContextSectionSummary {
                    id: "final-chapter".into(),
                    heading: "Final Chapter".into(),
                    line_start: Some(3),
                    line_end: Some(line_count),
                },
            ],
            related_uris: vec![],
            truncated: false,
            next_offset: None,
        };
        // Pre-compaction wire struct carries both `body` and `envelope`, exceeding 512 KiB!
        assert!(serde_json::to_string(&detail_256k).unwrap().len() > MAX_STORED_BODY_BYTES * 2);

        store
            .stage_snapshots("sess-256k", std::slice::from_ref(&detail_256k))
            .expect("256 KiB item with populated envelope must compact and stage cleanly");

        // Verify Page 1 and final tail page both reconstruct valid `<continue-context>` envelopes offline!
        let p1 = store
            .get_staged_snapshot(
                Some("sess-256k"),
                uri,
                None,
                None,
                "devbox",
                Some("devbox:/srv/app"),
            )
            .unwrap()
            .expect("Page 1 must be readable from compacted 256 KiB snapshot");
        assert!(p1.item.cached_fallback);
        assert!(p1.truncated);
        assert_eq!(p1.body.len(), MAX_READ_SLICE_BYTES);
        assert!(p1.envelope.contains("<continue-context"));
        assert!(p1.envelope.contains("current_target=\"devbox:/srv/app\""));
        assert!(p1.envelope.contains("# Large Spec"));

        let tail_off = (MAX_STORED_BODY_BYTES - MAX_READ_SLICE_BYTES) as u32;
        let tail = store
            .get_staged_snapshot(
                Some("sess-256k"),
                uri,
                None,
                Some(tail_off),
                "devbox",
                Some("devbox:/srv/app"),
            )
            .unwrap()
            .expect("Final 16 KiB slice must be readable from compacted 256 KiB snapshot");
        assert!(!tail.truncated);
        assert!(tail.body.ends_with("END_OF_256KIB_DOCUMENT"));
        assert!(tail.envelope.contains("END_OF_256KIB_DOCUMENT"));

        // Verify partial read-through slice ALSO rebuilds `envelope` after compaction!
        let partial = ContextItemDetail {
            body: "PARTIAL_SLICE_CONTENT".into(),
            envelope: "<continue-context>PARTIAL_SLICE_CONTENT</continue-context>".into(),
            truncated: true,
            next_offset: Some(32768),
            ..detail_256k.clone()
        };
        store
            .stage_read_through_snapshot(
                "sess-rt",
                uri,
                Some("final-chapter"),
                Some(16384),
                &partial,
            )
            .unwrap();
        let rt_hit = store
            .get_staged_snapshot(
                Some("sess-rt"),
                uri,
                Some("final-chapter"),
                Some(16384),
                "devbox",
                Some("devbox:/srv/app"),
            )
            .unwrap()
            .expect("partial read-through slice must hit");
        assert_eq!(rt_hit.body, "PARTIAL_SLICE_CONTENT");
        assert!(
            rt_hit
                .envelope
                .contains(&format!("uri=\"{uri}#final-chapter\""))
        );
        assert!(rt_hit.envelope.contains("PARTIAL_SLICE_CONTENT"));

        // Oversized (> 256 KiB body) snapshot MUST return an explicit error instead of silently skipping!
        let oversized = ContextItemDetail {
            body: "X".repeat(MAX_STORED_BODY_BYTES + 1),
            ..detail_256k
        };
        let err = store
            .stage_snapshots("sess-oversized", &[oversized])
            .expect_err("oversized >256 KiB snapshot must fail explicitly");
        assert!(
            format!("{err:#}").contains("snapshot_too_large"),
            "unexpected error: {err:#}"
        );
    }
}
