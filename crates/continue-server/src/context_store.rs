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
use rusqlite::{Connection, OptionalExtension, params};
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
        let fts_expr = raw_query
            .map(str::trim)
            .filter(|q| !q.is_empty())
            .and_then(fts_build_match_query);

        let mut results = Vec::new();
        let accept = |item: &ContextItemSummary| -> bool {
            if let Some(scopes) = allowed_scopes
                && !scopes
                    .iter()
                    .any(|(sk, sid)| *sk == item.scope_kind && sid == &item.scope_id)
            {
                return false;
            }
            if let Some(allowed) = allowed_connectors
                && !allowed.contains(&item.connector_id)
            {
                return false;
            }
            if let Some(cf) = connector_filter.filter(|s| !s.is_empty())
                && item.connector_id != cf
            {
                return false;
            }
            if let Some(kf) = kind_filter.filter(|s| !s.is_empty())
                && item.kind != kf
            {
                return false;
            }
            true
        };

        if let Some(match_expr) = fts_expr {
            let mut stmt = conn.prepare(
                "SELECT
                    ci.uri, ci.scope_kind, ci.scope_id, ci.connector_id, ci.connector_name,
                    ci.kind, ci.title, ci.breadcrumb, ci.summary, ci.rel_path,
                    ci.line_start, ci.line_end, ci.trust_tier, ci.staleness_anchor,
                    ci.token_estimate, ci.source_updated_at, ci.ingested_at,
                    ci.origin_host_id, ci.origin_host_name, ci.origin_project_id,
                    ci.origin_project_name, ci.origin_project_path, ci.editable, ci.deletable
                 FROM context_fts
                 JOIN context_items ci ON ci.uri = context_fts.uri
                 WHERE context_fts MATCH ?1
                 ORDER BY (
                    CASE
                        WHEN ci.kind = 'project_doc' THEN -3.5
                        WHEN ci.kind = 'task_summary' THEN -2.0
                        WHEN ci.kind = 'note' THEN -1.5
                        ELSE 0.0
                    END + bm25(context_fts, 0.0, 8.0, 5.0, 2.5, 1.0)
                 ) ASC,
                 ci.source_updated_at DESC
                 LIMIT 400",
            )?;
            let rows = stmt.query_map(params![match_expr], row_to_item_summary)?;
            for row in rows {
                let item = row?;
                if accept(&item) {
                    results.push(item);
                    if results.len() >= cap {
                        break;
                    }
                }
            }
            // Fallback substring check on URI if user pasted a literal `ctx://` URI in search box.
            if results.is_empty()
                && let Some(q) = raw_query.map(str::trim).filter(|q| q.starts_with("ctx://"))
            {
                let like = format!("%{q}%");
                let mut uri_stmt = conn.prepare(
                    "SELECT
                        uri, scope_kind, scope_id, connector_id, connector_name,
                        kind, title, breadcrumb, summary, rel_path,
                        line_start, line_end, trust_tier, staleness_anchor,
                        token_estimate, source_updated_at, ingested_at,
                        origin_host_id, origin_host_name, origin_project_id,
                        origin_project_name, origin_project_path, editable, deletable
                     FROM context_items
                     WHERE uri LIKE ?1
                     ORDER BY source_updated_at DESC
                     LIMIT 100",
                )?;
                for row in uri_stmt.query_map(params![like], row_to_item_summary)? {
                    let item = row?;
                    if accept(&item) {
                        results.push(item);
                        if results.len() >= cap {
                            break;
                        }
                    }
                }
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT
                    uri, scope_kind, scope_id, connector_id, connector_name,
                    kind, title, breadcrumb, summary, rel_path,
                    line_start, line_end, trust_tier, staleness_anchor,
                    token_estimate, source_updated_at, ingested_at,
                    origin_host_id, origin_host_name, origin_project_id,
                    origin_project_name, origin_project_path, editable, deletable
                 FROM context_items
                 ORDER BY
                    CASE
                        WHEN kind = 'note' THEN 0
                        WHEN kind = 'project_doc' THEN 1
                        WHEN kind = 'external_slice' THEN 2
                        WHEN kind = 'task_summary' THEN 3
                        ELSE 4
                    END ASC,
                    source_updated_at DESC,
                    uri ASC
                 LIMIT 500",
            )?;
            for row in stmt.query_map([], row_to_item_summary)? {
                let item = row?;
                if accept(&item) {
                    results.push(item);
                    if results.len() >= cap {
                        break;
                    }
                }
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
        let Some((item, full_body, sections_raw, related_raw)) = row else {
            return Ok(None);
        };
        let sections: Vec<ContextSectionSummary> =
            serde_json::from_str(&sections_raw).unwrap_or_default();
        let related_uris: Vec<String> = serde_json::from_str(&related_raw).unwrap_or_default();

        let selected_body = if let Some(sec_sel) = section.map(str::trim).filter(|s| !s.is_empty())
        {
            slice_body_by_section(&full_body, &sections, sec_sel)
                .unwrap_or_else(|| full_body.clone())
        } else {
            full_body
        };

        let byte_start = clamp_char_boundary(&selected_body, offset.unwrap_or(0) as usize);
        let remaining = &selected_body[byte_start..];
        let (body_slice, truncated, next_offset) = if remaining.len() > MAX_READ_SLICE_BYTES {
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

    /// Atomically apply watched-document upserts, retroactive evictions, and updated `filter_digest`.
    pub fn apply_doc_reconciliation(
        &self,
        project_id: &str,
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
        let now = now_epoch_secs();
        tx.execute(
            "INSERT INTO project_context_settings(
                project_id, filter_digest, has_host_override, watched_dirs_json,
                include_globs_json, exclude_globs_json, respect_gitignore,
                inherit_env_defaults, enabled_global_json, disabled_global_json, repo_key, updated_at
             ) VALUES (?1, ?2, 0, '[]', '[]', '[]', 1, 1, '[]', '[]', ?3, ?4)
             ON CONFLICT(project_id) DO UPDATE SET
                filter_digest = excluded.filter_digest,
                repo_key = excluded.repo_key,
                updated_at = excluded.updated_at",
            params![project_id, filter_digest, repo_key, now],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn get_project_settings(&self, project_id: &str) -> Result<StoredProjectSettings> {
        let conn = self.lock_host()?;
        let row = conn
            .query_row(
                "SELECT
                    filter_digest, has_host_override, watched_dirs_json, include_globs_json,
                    exclude_globs_json, respect_gitignore, inherit_env_defaults,
                    enabled_global_json, disabled_global_json, repo_key
                 FROM project_context_settings
                 WHERE project_id = ?1",
                params![project_id],
                |r| {
                    Ok(StoredProjectSettings {
                        filter_digest: r.get(0)?,
                        has_host_override: r.get::<_, i64>(1)? != 0,
                        watched_dirs: serde_json::from_str(&r.get::<_, String>(2)?)
                            .unwrap_or_default(),
                        include_globs: serde_json::from_str(&r.get::<_, String>(3)?)
                            .unwrap_or_default(),
                        exclude_globs: serde_json::from_str(&r.get::<_, String>(4)?)
                            .unwrap_or_default(),
                        respect_gitignore: r.get::<_, i64>(5)? != 0,
                        inherit_env_defaults: r.get::<_, i64>(6)? != 0,
                        enabled_global_connectors: serde_json::from_str(&r.get::<_, String>(7)?)
                            .unwrap_or_default(),
                        disabled_global_connectors: serde_json::from_str(&r.get::<_, String>(8)?)
                            .unwrap_or_default(),
                        repo_key: r.get(9)?,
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
                project_id, filter_digest, has_host_override, watched_dirs_json,
                include_globs_json, exclude_globs_json, respect_gitignore,
                inherit_env_defaults, enabled_global_json, disabled_global_json, repo_key, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(project_id) DO UPDATE SET
                filter_digest = excluded.filter_digest,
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
    /// so active remote turns continue operating during laptop sleep or SSH disconnect.
    pub fn stage_snapshots(&self, session_id: &str, items: &[ContextItemDetail]) -> Result<()> {
        let mut conn = self.lock_host()?;
        let tx = conn.transaction()?;
        let now = now_epoch_secs();
        for detail in items.iter().take(32) {
            let json = serde_json::to_string(detail)?;
            if json.len() <= MAX_STORED_BODY_BYTES * 2 {
                tx.execute(
                    "INSERT INTO staged_context_snapshots(session_id, uri, detail_json, staged_at)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(session_id, uri) DO UPDATE SET
                        detail_json = excluded.detail_json,
                        staged_at = excluded.staged_at",
                    params![session_id, detail.item.uri, json, now],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn get_staged_snapshot(
        &self,
        session_id: Option<&str>,
        uri: &str,
    ) -> Result<Option<ContextItemDetail>> {
        let conn = self.lock_host()?;
        let raw: Option<String> = if let Some(sid) = session_id {
            let direct = conn
                .query_row(
                    "SELECT detail_json FROM staged_context_snapshots WHERE session_id = ?1 AND uri = ?2",
                    params![sid, uri],
                    |r| r.get::<_, String>(0),
                )
                .optional()?;
            if direct.is_some() {
                direct
            } else {
                let mounted_on_session = conn
                    .query_row(
                        "SELECT mounts_json FROM task_context_state WHERE session_id = ?1",
                        params![sid],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()?
                    .and_then(|j| {
                        serde_json::from_str::<Vec<continue_protocol::TaskContextMount>>(&j).ok()
                    })
                    .is_some_and(|mounts| mounts.iter().any(|m| m.uri == uri));
                if mounted_on_session {
                    conn.query_row(
                        "SELECT detail_json FROM staged_context_snapshots WHERE session_id = '*' AND uri = ?1",
                        params![uri],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()?
                } else {
                    None
                }
            }
        } else {
            conn.query_row(
                "SELECT detail_json FROM staged_context_snapshots WHERE uri = ?1 ORDER BY staged_at DESC LIMIT 1",
                params![uri],
                |r| r.get(0),
            )
            .optional()?
        };
        Ok(raw.and_then(|json| {
            let mut parsed: ContextItemDetail = serde_json::from_str(&json).ok()?;
            parsed.item.cached_fallback = true;
            Some(parsed)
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
                host_id, project_id, path_fingerprint, inherit_env_defaults,
                enabled_global_json, disabled_global_json, updated_at
             ) VALUES (?1, ?2, ?3, 1, '[]', '[]', ?4)
             ON CONFLICT(host_id, project_id) DO NOTHING",
            params![host_id, project_id, path_fingerprint, now_epoch_secs()],
        )?;
        Ok(())
    }

    pub fn upsert_hub_project_policy(&self, policy: &HubProjectPolicy) -> Result<()> {
        let conn = self.lock_global()?;
        conn.execute(
            "INSERT INTO hub_project_policies(
                host_id, project_id, path_fingerprint, inherit_env_defaults,
                enabled_global_json, disabled_global_json, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(host_id, project_id) DO UPDATE SET
                path_fingerprint = excluded.path_fingerprint,
                inherit_env_defaults = excluded.inherit_env_defaults,
                enabled_global_json = excluded.enabled_global_json,
                disabled_global_json = excluded.disabled_global_json,
                updated_at = excluded.updated_at",
            params![
                policy.host_id,
                policy.project_id,
                policy.path_fingerprint,
                i32::from(policy.inherit_env_defaults),
                serde_json::to_string(&policy.enabled_global_connectors)?,
                serde_json::to_string(&policy.disabled_global_connectors)?,
                now_epoch_secs(),
            ],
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
                    enabled_global_json, disabled_global_json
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
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn revoke_project_grants(&self, self_host_id: &str, project_id: &str) -> Result<()> {
        {
            let conn = self.lock_host()?;
            conn.execute(
                "DELETE FROM project_links WHERE project_id = ?1 OR (peer_host_id = ?2 AND peer_project_id = ?1)",
                params![project_id, self_host_id],
            )?;
            conn.execute(
                "DELETE FROM inbound_peer_grants WHERE target_project_id = ?1 OR (origin_host_id = ?2 AND origin_project_id = ?1)",
                params![project_id, self_host_id],
            )?;
        }
        {
            let gconn = self.lock_global()?;
            gconn.execute(
                "DELETE FROM hub_peer_grants
                 WHERE (origin_host_id = ?1 AND origin_project_id = ?2)
                    OR (target_host_id = ?1 AND target_project_id = ?2)",
                params![self_host_id, project_id],
            )?;
            gconn.execute(
                "DELETE FROM hub_project_policies WHERE host_id = ?1 AND project_id = ?2",
                params![self_host_id, project_id],
            )?;
        }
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
            inherit_env_defaults INTEGER NOT NULL DEFAULT 1,
            enabled_global_json TEXT NOT NULL DEFAULT '[]',
            disabled_global_json TEXT NOT NULL DEFAULT '[]',
            updated_at REAL NOT NULL DEFAULT 0,
            PRIMARY KEY (host_id, project_id)
         );",
    )?;
    Ok(())
}

fn upsert_item_in_tx(tx: &rusqlite::Transaction<'_>, record: &UpsertContextRecord) -> Result<()> {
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
}
