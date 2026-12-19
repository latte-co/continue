//! Project watched-document reconciler (`.latte/context.toml` + host overrides, worktree
//! `.gitignore` / `.git/info/exclude`, retroactive eviction, Markdown heading AST slices)
//! and endogenous session turn / live TCB consolidation.
use crate::{
    context_store::{
        BUILTIN_DOCS_ID, BUILTIN_NOTES_ID, BUILTIN_PEERS_ID, BUILTIN_TURNS_ID, ContextStore,
        DocManifestEntry, StoredProjectSettings, UpsertContextRecord, canonical_path_fingerprint,
        derive_repo_key_and_common_git_dir, now_epoch_secs, sha256_hex, slugify_segment,
    },
    context_toml::{
        GitignoreMatcher, matches_include_exclude, parse_toml, validate_clean_rel_path,
    },
    redaction::Redactor,
};
use anyhow::{Result, bail};
use continue_protocol::{
    ContextScopeKind, ContextSectionSummary, ContextTrustTier, EventKind, Project,
    ProjectContextConfig, ProjectContextConfigInput,
};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Read,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

/// Maximum single watched document file size (`1 MiB`).
pub const MAX_DOC_FILE_BYTES: u64 = 1024 * 1024;
/// Maximum number of watched document files indexed per project (`2,000`).
pub const MAX_WATCHED_DOCS_PER_PROJECT: usize = 2_000;

const DEFAULT_WATCHED_DIRS: &[&str] = &["docs", "specs", "adr", "skills"];
const DEFAULT_INCLUDE_GLOBS: &[&str] = &["*.md", "*.mdx", "*.txt", "*.openapi.yaml", "*.proto"];
const HARD_SKIP_DIR_NAMES: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    ".DS_Store",
    "__pycache__",
    ".next",
    ".turbo",
];

#[derive(Debug, Clone)]
pub struct EffectiveDocRules {
    pub watched_dirs: Vec<String>,
    pub include_globs: Vec<String>,
    pub exclude_globs: Vec<String>,
    pub respect_gitignore: bool,
    pub has_repo_toml: bool,
    pub has_host_override: bool,
    pub repo_toml_raw: Option<String>,
}

fn path_has_hard_skip_component(rel_path: &str) -> bool {
    rel_path
        .split('/')
        .any(|seg| HARD_SKIP_DIR_NAMES.contains(&seg))
}

/// Read `<project>/.latte/context.toml` safely (data-only, rejecting symlinks) and merge with host override.
pub fn resolve_effective_doc_rules(
    project_root: &Path,
    stored: &StoredProjectSettings,
) -> EffectiveDocRules {
    let repo_toml_raw = read_repo_context_toml(project_root);
    let mut repo_dirs: Option<Vec<String>> = None;
    let mut repo_inc: Option<Vec<String>> = None;
    let mut repo_exc: Option<Vec<String>> = None;
    let mut repo_gi: Option<bool> = None;

    if let Some(raw) = &repo_toml_raw
        && let Ok(table) = parse_toml(raw)
        && let Some(pd) = table.get("project_docs").and_then(|v| v.as_table())
    {
        repo_dirs = pd.get("dirs").and_then(|v| v.as_string_vec());
        repo_inc = pd.get("include").and_then(|v| v.as_string_vec());
        repo_exc = pd.get("exclude").and_then(|v| v.as_string_vec());
        repo_gi = pd.get("respect_gitignore").and_then(|v| v.as_bool());
    }

    let raw_dirs = if stored.has_host_override && !stored.watched_dirs.is_empty() {
        stored.watched_dirs.clone()
    } else if stored.has_host_override {
        // Explicit empty host override disables watched dirs when user cleared all dirs.
        stored.watched_dirs.clone()
    } else if let Some(dirs) = repo_dirs {
        dirs
    } else {
        DEFAULT_WATCHED_DIRS
            .iter()
            .map(|s| (*s).to_owned())
            .collect()
    };

    let watched_dirs: Vec<String> = raw_dirs
        .into_iter()
        .filter_map(|d| validate_clean_rel_path(&d))
        .filter(|d| !path_has_hard_skip_component(d))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .take(32)
        .collect();

    let include_globs = if stored.has_host_override && !stored.include_globs.is_empty() {
        stored.include_globs.clone()
    } else {
        repo_inc.unwrap_or_else(|| {
            DEFAULT_INCLUDE_GLOBS
                .iter()
                .map(|s| (*s).to_owned())
                .collect()
        })
    };

    let exclude_globs = if stored.has_host_override && !stored.exclude_globs.is_empty() {
        stored.exclude_globs.clone()
    } else {
        repo_exc.unwrap_or_default()
    };

    let respect_gitignore = if stored.has_host_override {
        stored.respect_gitignore
    } else {
        repo_gi.unwrap_or(true)
    };

    EffectiveDocRules {
        watched_dirs,
        include_globs,
        exclude_globs,
        respect_gitignore,
        has_repo_toml: repo_toml_raw.is_some(),
        has_host_override: stored.has_host_override,
        repo_toml_raw,
    }
}

fn read_repo_context_toml(project_root: &Path) -> Option<String> {
    let latte_dir = project_root.join(".latte");
    let dir_meta = std::fs::symlink_metadata(&latte_dir).ok()?;
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return None;
    }
    let toml_path = latte_dir.join("context.toml");
    read_regular_non_symlink_string(&toml_path, 128 * 1024)
}

fn read_regular_non_symlink_string(path: &Path, max_bytes: u64) -> Option<String> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > max_bytes {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

pub fn make_project_doc_uri(host_id: &str, project: &Project, rel_path: &str) -> String {
    let slug = format!(
        "{}-{}",
        slugify_segment(&project.name),
        &project.id[..project.id.len().min(8)]
    );
    format!("ctx://{host_id}/{slug}/doc/{rel_path}")
}

/// Parse `ctx://<host_id>/<project_selector>/doc/<rel_path>[#<section>]` into `(host_id, project_selector, rel_path, section)`.
pub fn parse_project_doc_uri(uri: &str) -> Option<(String, String, String, Option<String>)> {
    let without_scheme = uri.trim().strip_prefix("ctx://")?;
    let (path_part, section) = match without_scheme.split_once('#') {
        Some((p, s)) => (p, (!s.is_empty()).then(|| s.to_owned())),
        None => (without_scheme, None),
    };
    let mut segs = path_part.splitn(4, '/');
    let host_id = segs.next()?.trim();
    let project_sel = segs.next()?.trim();
    let kind_seg = segs.next()?.trim();
    let raw_rel = segs.next()?.trim();
    if host_id.is_empty() || host_id == "global" || project_sel.is_empty() || kind_seg != "doc" {
        return None;
    }
    let clean_rel = validate_clean_rel_path(raw_rel)?;
    Some((
        host_id.to_owned(),
        project_sel.to_owned(),
        clean_rel,
        section,
    ))
}

pub fn project_matches_uri_selector(project: &Project, selector: &str) -> bool {
    if project.id == selector || slugify_segment(&project.name) == selector {
        return true;
    }
    let composite = format!(
        "{}-{}",
        slugify_segment(&project.name),
        &project.id[..project.id.len().min(8)]
    );
    composite == selector
}

/// Resolve a project selector (`project.id`, `<slug>-<id8>`, or unique bare `<slug>`),
/// failing closed if a bare name slug matches multiple visible worktrees/projects.
pub fn resolve_unique_project_by_selector<'a>(
    projects: &'a [Project],
    selector: &str,
) -> Result<Option<&'a Project>> {
    if let Some(exact) = projects.iter().find(|p| p.id == selector) {
        return Ok(Some(exact));
    }
    if let Some(composite) = projects.iter().find(|p| {
        let comp = format!(
            "{}-{}",
            slugify_segment(&p.name),
            &p.id[..p.id.len().min(8)]
        );
        comp == selector
    }) {
        return Ok(Some(composite));
    }
    let bare_matches: Vec<&Project> = projects
        .iter()
        .filter(|p| slugify_segment(&p.name) == selector)
        .collect();
    match bare_matches.as_slice() {
        [] => Ok(None),
        [single] => Ok(Some(*single)),
        _ => bail!(
            "ambiguous_project: 项目标识 `{selector}` 匹配多个同名工作树，请使用带 ID 后缀的完整项目标识"
        ),
    }
}

#[derive(Debug)]
struct DiscoveredDoc {
    abs_path: PathBuf,
    mtime_ns: i64,
    byte_len: u64,
}

/// Reconcile a project's watched document directories against `context.db`:
/// - Short-circuits unchanged files via `(mtime_ns, byte_len)` + `filter_digest`;
/// - Retroactively evicts any previously indexed document newly excluded by `.gitignore`,
///   `.git/info/exclude`, or `.latte/context.toml` even when file `mtime` and size are unchanged;
/// - Redacts content before indexing and splits Markdown `H1 > H2 > H3` sections with line spans.
pub fn reconcile_project_docs(
    store: &ContextStore,
    redactor: &Redactor,
    host_id: &str,
    host_name: &str,
    project: &Project,
) -> Result<ProjectContextConfig> {
    let live_fp = canonical_path_fingerprint(&project.path);
    let mut stored = store.get_project_settings(&project.id)?;
    if !stored.path_fingerprint.is_empty() && stored.path_fingerprint != live_fp {
        store.quarantine_project_on_path_change(host_id, &project.id, &live_fp)?;
        stored = store.get_project_settings(&project.id)?;
    }
    let project_path = Path::new(&project.path);
    let canonical_root = std::fs::canonicalize(project_path).ok();
    let (repo_key, common_git_dir) = canonical_root
        .as_deref()
        .map(derive_repo_key_and_common_git_dir)
        .unwrap_or((None, None));
    let rules =
        resolve_effective_doc_rules(canonical_root.as_deref().unwrap_or(project_path), &stored);

    let mut hasher = Sha256::new();
    hasher.update(b"continue-doc-filter-v2\n");
    hasher.update(b"project_name:");
    hasher.update(project.name.as_bytes());
    hasher.update(b"\n");
    hasher.update(b"host_id:");
    hasher.update(host_id.as_bytes());
    hasher.update(b"\n");
    for d in &rules.watched_dirs {
        hasher.update(b"dir:");
        hasher.update(d.as_bytes());
        hasher.update(b"\n");
    }
    for inc in &rules.include_globs {
        hasher.update(b"inc:");
        hasher.update(inc.as_bytes());
        hasher.update(b"\n");
    }
    for exc in &rules.exclude_globs {
        hasher.update(b"exc:");
        hasher.update(exc.as_bytes());
        hasher.update(b"\n");
    }
    hasher.update(if rules.respect_gitignore {
        b"gi:1\n"
    } else {
        b"gi:0\n"
    });
    if let Some(raw) = &rules.repo_toml_raw {
        hasher.update(b"toml:");
        hasher.update(raw.as_bytes());
        hasher.update(b"\n");
    }

    let mut gitignore = GitignoreMatcher::default();
    let is_git_worktree = common_git_dir.is_some();
    if rules.respect_gitignore
        && is_git_worktree
        && let Some(root) = &canonical_root
    {
        if let Some(git_common) = &common_git_dir
            && let Some(exclude_raw) =
                read_regular_non_symlink_string(&git_common.join("info/exclude"), 256 * 1024)
        {
            hasher.update(b"git-info-exclude:");
            hasher.update(exclude_raw.as_bytes());
            hasher.update(b"\n");
            gitignore.add_file_content("", &exclude_raw);
        }
        if let Some(root_gi) = read_regular_non_symlink_string(&root.join(".gitignore"), 256 * 1024)
        {
            hasher.update(b"gitignore::");
            hasher.update(root_gi.as_bytes());
            hasher.update(b"\n");
            gitignore.add_file_content("", &root_gi);
        }
        // Also incorporate intermediate `.gitignore` files along parent segments of watched dirs
        // (for example `docs/.gitignore` when `watched_dirs = ["docs/rfcs"]`).
        let mut ancestor_dirs = BTreeSet::new();
        for dir in &rules.watched_dirs {
            let mut prefix = String::new();
            for part in dir.split('/') {
                if !prefix.is_empty() {
                    prefix.push('/');
                }
                prefix.push_str(part);
                ancestor_dirs.insert(prefix.clone());
            }
        }
        for anc in ancestor_dirs {
            let anc_path = root.join(&anc);
            if path_has_symlink_component(root, &anc_path) {
                continue;
            }
            if let Some(anc_gi) =
                read_regular_non_symlink_string(&anc_path.join(".gitignore"), 256 * 1024)
            {
                hasher.update(b"gitignore:");
                hasher.update(anc.as_bytes());
                hasher.update(b":");
                hasher.update(anc_gi.as_bytes());
                hasher.update(b"\n");
                gitignore.add_file_content(&anc, &anc_gi);
            }
        }
    }

    let mut discovered: BTreeMap<String, DiscoveredDoc> = BTreeMap::new();
    if let Some(root) = &canonical_root {
        for watched_rel in &rules.watched_dirs {
            if discovered.len() >= MAX_WATCHED_DOCS_PER_PROJECT {
                break;
            }
            if path_has_hard_skip_component(watched_rel) {
                continue;
            }
            let start_dir = root.join(watched_rel);
            if path_has_symlink_component(root, &start_dir) {
                continue;
            }
            let Ok(meta) = std::fs::symlink_metadata(&start_dir) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_dir() {
                continue;
            }
            if rules.respect_gitignore && is_git_worktree && gitignore.is_ignored(watched_rel, true)
            {
                continue;
            }
            walk_watched_subtree(
                root,
                &start_dir,
                watched_rel,
                &rules,
                is_git_worktree,
                &mut gitignore,
                &mut hasher,
                &mut discovered,
            );
        }
    }

    let filter_digest = format!("{:x}", hasher.finalize());
    let existing_manifests = store.list_doc_manifests(&project.id)?;
    let existing_map: BTreeMap<String, DocManifestEntry> = existing_manifests
        .into_iter()
        .map(|m| (m.rel_path.clone(), m))
        .collect();

    // Retroactive eviction: any previously indexed `rel_path` absent from `discovered` (whether
    // deleted on disk OR newly excluded by `.gitignore` / `.git/info/exclude` / `context.toml`)
    // is evicted transactionally from both `project_doc_manifests` and `context_items`/`context_fts`.
    let mut evict_rel_paths = Vec::new();
    for (old_rel, old_entry) in &existing_map {
        if !discovered.contains_key(old_rel) {
            evict_rel_paths.push((old_rel.clone(), old_entry.uri.clone()));
        }
    }

    let mut upserts = Vec::new();
    for (rel_path, doc) in &discovered {
        let expected_uri = make_project_doc_uri(host_id, project, rel_path);
        if let Some(prev) = existing_map.get(rel_path)
            && prev.mtime_ns == doc.mtime_ns
            && prev.byte_len == doc.byte_len
            && prev.uri == expected_uri
        {
            continue;
        }
        let Some(raw_content) = read_non_binary_utf8(&doc.abs_path, doc.byte_len) else {
            if let Some(prev) = existing_map.get(rel_path) {
                evict_rel_paths.push((rel_path.clone(), prev.uri.clone()));
            }
            continue;
        };
        let content_hash = sha256_hex(raw_content.as_bytes());
        let redacted_body = crate::peer_sessions::redact_outbound_text(redactor, &raw_content);
        let parsed = parse_markdown_document(rel_path, &redacted_body);
        let source_updated_at = (doc.mtime_ns as f64) / 1_000_000_000.0;
        let line_count = u32::try_from(redacted_body.lines().count().max(1)).unwrap_or(u32::MAX);

        let manifest = DocManifestEntry {
            rel_path: rel_path.clone(),
            mtime_ns: doc.mtime_ns,
            byte_len: doc.byte_len,
            content_hash: content_hash.clone(),
            uri: expected_uri.clone(),
        };
        let record = UpsertContextRecord {
            uri: expected_uri,
            scope_kind: ContextScopeKind::Project,
            scope_id: project.id.clone(),
            connector_id: BUILTIN_DOCS_ID.to_owned(),
            connector_name: "项目文档".to_owned(),
            kind: "project_doc".to_owned(),
            title: parsed.title,
            breadcrumb: parsed.breadcrumb,
            summary: parsed.summary,
            body: redacted_body,
            sections: parsed.sections,
            symbols_and_paths: format!("{rel_path} {}", parsed.headings_concat),
            related_uris: Vec::new(),
            rel_path: Some(rel_path.clone()),
            line_start: Some(1),
            line_end: Some(line_count),
            trust_tier: ContextTrustTier::ProjectAuthoritative,
            staleness_anchor: Some(content_hash[..12].to_owned()),
            source_updated_at: if source_updated_at > 0.0 {
                source_updated_at
            } else {
                now_epoch_secs()
            },
            origin_host_id: Some(host_id.to_owned()),
            origin_host_name: Some(host_name.to_owned()),
            origin_project_id: Some(project.id.clone()),
            origin_project_name: Some(project.name.clone()),
            origin_project_path: Some(project.path.clone()),
            editable: false,
            deletable: false,
        };
        upserts.push((manifest, record));
    }

    let live_fp = canonical_path_fingerprint(&project.path);
    if !evict_rel_paths.is_empty()
        || !upserts.is_empty()
        || stored.filter_digest != filter_digest
        || stored.repo_key != repo_key
        || stored.path_fingerprint.is_empty()
    {
        store.apply_doc_reconciliation(
            &project.id,
            &live_fp,
            repo_key.as_deref(),
            &filter_digest,
            &evict_rel_paths,
            &upserts,
        )?;
    }

    build_project_context_config(
        store,
        host_id,
        project,
        &rules,
        repo_key,
        filter_digest,
        |_| None,
    )
}

#[allow(clippy::too_many_arguments)]
fn walk_watched_subtree(
    canonical_root: &Path,
    dir_path: &Path,
    rel_dir: &str,
    rules: &EffectiveDocRules,
    is_git_worktree: bool,
    gitignore: &mut GitignoreMatcher,
    hasher: &mut Sha256,
    discovered: &mut BTreeMap<String, DiscoveredDoc>,
) {
    let Ok(read_dir) = std::fs::read_dir(dir_path) else {
        return;
    };
    let mut entries: Vec<(String, PathBuf)> = read_dir
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            Some((name, e.path()))
        })
        .collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    for (name, child_path) in entries {
        if discovered.len() >= MAX_WATCHED_DOCS_PER_PROJECT {
            break;
        }
        if HARD_SKIP_DIR_NAMES.contains(&name.as_str()) {
            continue;
        }
        let Ok(sym_meta) = std::fs::symlink_metadata(&child_path) else {
            continue;
        };
        if sym_meta.file_type().is_symlink() {
            continue;
        }
        let child_rel = if rel_dir.is_empty() {
            name.clone()
        } else {
            format!("{rel_dir}/{name}")
        };
        if sym_meta.is_dir() {
            let Ok(canon_child) = std::fs::canonicalize(&child_path) else {
                continue;
            };
            if !canon_child.starts_with(canonical_root) {
                continue;
            }
            if rules.respect_gitignore
                && is_git_worktree
                && let Some(sub_gi) =
                    read_regular_non_symlink_string(&canon_child.join(".gitignore"), 256 * 1024)
            {
                hasher.update(b"gitignore:");
                hasher.update(child_rel.as_bytes());
                hasher.update(b":");
                hasher.update(sub_gi.as_bytes());
                hasher.update(b"\n");
                gitignore.add_file_content(&child_rel, &sub_gi);
            }
            if rules.respect_gitignore && is_git_worktree && gitignore.is_ignored(&child_rel, true)
            {
                continue;
            }
            walk_watched_subtree(
                canonical_root,
                &canon_child,
                &child_rel,
                rules,
                is_git_worktree,
                gitignore,
                hasher,
                discovered,
            );
        } else if sym_meta.is_file() {
            let byte_len = sym_meta.len();
            if byte_len == 0 || byte_len > MAX_DOC_FILE_BYTES {
                continue;
            }
            let Ok(canon_file) = std::fs::canonicalize(&child_path) else {
                continue;
            };
            if !canon_file.starts_with(canonical_root) {
                continue;
            }
            if rules.respect_gitignore && is_git_worktree && gitignore.is_ignored(&child_rel, false)
            {
                continue;
            }
            if !matches_include_exclude(&child_rel, &rules.include_globs, &rules.exclude_globs) {
                continue;
            }
            let mtime_ns = sym_meta
                .mtime()
                .saturating_mul(1_000_000_000)
                .saturating_add(sym_meta.mtime_nsec());
            discovered.insert(
                child_rel,
                DiscoveredDoc {
                    abs_path: canon_file,
                    mtime_ns,
                    byte_len,
                },
            );
        }
    }
}

fn path_has_symlink_component(root: &Path, target: &Path) -> bool {
    let Ok(rel) = target.strip_prefix(root) else {
        return true;
    };
    let mut cur = root.to_path_buf();
    for comp in rel.components() {
        cur.push(comp.as_os_str());
        if let Ok(meta) = std::fs::symlink_metadata(&cur)
            && meta.file_type().is_symlink()
        {
            return true;
        }
    }
    false
}

fn read_non_binary_utf8(path: &Path, expected_max: u64) -> Option<String> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_DOC_FILE_BYTES {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    let mut buf = Vec::with_capacity((expected_max as usize).min(64 * 1024));
    let mut limited = (&mut file).take(MAX_DOC_FILE_BYTES + 1);
    limited.read_to_end(&mut buf).ok()?;
    if (buf.len() as u64) > MAX_DOC_FILE_BYTES {
        return None;
    }
    // Binary NUL-byte header check on first 8 KiB.
    if buf[..buf.len().min(8192)].contains(&0) {
        return None;
    }
    String::from_utf8(buf).ok()
}

struct ParsedMarkdownDoc {
    title: String,
    breadcrumb: String,
    summary: String,
    sections: Vec<ContextSectionSummary>,
    headings_concat: String,
}

fn parse_markdown_document(rel_path: &str, text: &str) -> ParsedMarkdownDoc {
    let lines: Vec<&str> = text.lines().collect();
    let total_lines = u32::try_from(lines.len().max(1)).unwrap_or(u32::MAX);
    let mut sections: Vec<(u8, String, String, u32)> = Vec::new();
    let mut in_fence = false;
    let mut fence_marker = "";
    let mut first_h1: Option<String> = None;
    let mut prose_summary = String::new();

    for (idx, &raw_line) in lines.iter().enumerate() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            let marker = &trimmed[..3];
            if !in_fence {
                in_fence = true;
                fence_marker = marker;
            } else if marker == fence_marker {
                in_fence = false;
            }
            continue;
        }
        if in_fence {
            continue;
        }
        if let Some((level, heading)) = parse_atx_heading(trimmed) {
            if level == 1 && first_h1.is_none() {
                first_h1 = Some(heading.clone());
            }
            let base_slug = slugify_segment(&heading);
            let count = sections
                .iter()
                .filter(|(_, s, _, _)| s == &base_slug)
                .count();
            let slug = if count == 0 {
                base_slug
            } else {
                format!("{base_slug}-{}", count + 1)
            };
            let line_no = u32::try_from(idx + 1).unwrap_or(total_lines);
            sections.push((level, slug, heading, line_no));
            continue;
        }
        if prose_summary.len() < 220
            && !trimmed.is_empty()
            && !trimmed.starts_with('|')
            && !trimmed.starts_with("<!--")
        {
            if !prose_summary.is_empty() {
                prose_summary.push(' ');
            }
            let cleaned = trimmed.trim_start_matches(['-', '*', '>', ' ']);
            prose_summary.push_str(cleaned);
        }
    }

    let mut finalized_sections = Vec::with_capacity(sections.len());
    let mut headings_concat = String::new();
    let mut h_stack: Vec<(u8, String)> = Vec::new();
    let mut top_breadcrumbs = Vec::new();

    for i in 0..sections.len() {
        let (level, ref slug, ref heading, start_line) = sections[i];
        let next_start = sections
            .iter()
            .skip(i + 1)
            .find(|(next_lvl, _, _, _)| *next_lvl <= level)
            .map(|(_, _, _, l)| l.saturating_sub(1).max(start_line))
            .unwrap_or(total_lines);

        while h_stack.last().is_some_and(|(lvl, _)| *lvl >= level) {
            h_stack.pop();
        }
        h_stack.push((level, heading.clone()));
        if top_breadcrumbs.len() < 3 {
            top_breadcrumbs.push(heading.clone());
        }
        if !headings_concat.is_empty() {
            headings_concat.push(' ');
        }
        headings_concat.push_str(heading);

        finalized_sections.push(ContextSectionSummary {
            id: slug.clone(),
            heading: heading.clone(),
            line_start: Some(start_line),
            line_end: Some(next_start),
        });
    }

    let fallback_name = rel_path.rsplit('/').next().unwrap_or(rel_path).to_owned();
    let title = first_h1.unwrap_or(fallback_name);
    let breadcrumb = if top_breadcrumbs.is_empty() {
        rel_path.to_owned()
    } else {
        format!(
            "{rel_path} > {}",
            top_breadcrumbs
                .into_iter()
                .take(2)
                .collect::<Vec<_>>()
                .join(" > ")
        )
    };
    let summary: String = if prose_summary.is_empty() {
        format!("{rel_path} ({total_lines} lines)")
    } else {
        prose_summary.chars().take(200).collect()
    };

    ParsedMarkdownDoc {
        title,
        breadcrumb,
        summary,
        sections: finalized_sections,
        headings_concat,
    }
}

fn parse_atx_heading(trimmed: &str) -> Option<(u8, String)> {
    let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
    if !(1..=3).contains(&hashes) {
        return None;
    }
    let rest = trimmed[hashes..]
        .strip_prefix(' ')?
        .trim()
        .trim_end_matches('#')
        .trim();
    (!rest.is_empty()).then(|| (hashes as u8, rest.to_owned()))
}

pub fn build_project_context_config(
    store: &ContextStore,
    self_host_id: &str,
    project: &Project,
    rules: &EffectiveDocRules,
    repo_key: Option<String>,
    filter_digest: String,
    same_host_project_path: impl FnMut(&str) -> Option<String>,
) -> Result<ProjectContextConfig> {
    let mut stored = store.get_project_settings(&project.id)?;
    let live_fp = canonical_path_fingerprint(&project.path);
    if !stored.path_fingerprint.is_empty() && stored.path_fingerprint != live_fp {
        store.quarantine_project_on_path_change(self_host_id, &project.id, &live_fp)?;
        stored = store.get_project_settings(&project.id)?;
    }
    let mut scope_ids = vec![project.id.clone()];
    if let Some(rk) = &repo_key {
        scope_ids.push(rk.clone());
    }
    let counts = store.count_items_by_connector(false, Some(&scope_ids))?;
    let indexed_doc_count = store.list_doc_manifests(&project.id)?.len() as u32;
    let indexed_turn_count = counts.get(BUILTIN_TURNS_ID).copied().unwrap_or(0);
    let peers = store.list_peer_links(
        &project.id,
        &project.path,
        self_host_id,
        same_host_project_path,
    )?;

    let path_changed_reauth_required = stored.reauth_required;
    let (inherit_env_defaults, enabled_global_connectors) = if path_changed_reauth_required {
        (false, Vec::new())
    } else {
        (
            stored.inherit_env_defaults,
            stored.enabled_global_connectors,
        )
    };

    Ok(ProjectContextConfig {
        project_id: project.id.clone(),
        project_name: project.name.clone(),
        project_path: project.path.clone(),
        path_fingerprint: live_fp,
        path_changed_reauth_required,
        repo_key,
        watched_dirs: rules.watched_dirs.clone(),
        include_globs: rules.include_globs.clone(),
        exclude_globs: rules.exclude_globs.clone(),
        respect_gitignore: rules.respect_gitignore,
        has_repo_toml: rules.has_repo_toml,
        has_host_override: rules.has_host_override,
        filter_digest,
        indexed_doc_count,
        indexed_turn_count,
        inherit_env_defaults,
        enabled_global_connectors,
        disabled_global_connectors: stored.disabled_global_connectors,
        peers,
    })
}

pub fn save_project_context_config(
    store: &ContextStore,
    redactor: &Redactor,
    host_id: &str,
    host_name: &str,
    project: &Project,
    input: &ProjectContextConfigInput,
    same_host_project_path: impl FnMut(&str) -> Option<String>,
) -> Result<ProjectContextConfig> {
    let mut current = store.get_project_settings(&project.id)?;
    let live_fp = canonical_path_fingerprint(&project.path);
    let was_quarantined = current.reauth_required
        || (!current.path_fingerprint.is_empty() && current.path_fingerprint != live_fp);
    let touches_global_auth = input.inherit_env_defaults.is_some()
        || input.enabled_global_connectors.is_some()
        || input.disabled_global_connectors.is_some();
    if was_quarantined {
        current.inherit_env_defaults = false;
        current.enabled_global_connectors.clear();
        current.path_fingerprint = live_fp;
        current.reauth_required = !touches_global_auth;
    } else if current.path_fingerprint.is_empty() {
        current.path_fingerprint = live_fp;
    }
    if input.clear_host_override {
        current.has_host_override = false;
        current.watched_dirs.clear();
        current.include_globs.clear();
        current.exclude_globs.clear();
        current.respect_gitignore = true;
    } else if input.watched_dirs.is_some()
        || input.include_globs.is_some()
        || input.exclude_globs.is_some()
        || input.respect_gitignore.is_some()
    {
        current.has_host_override = true;
        if let Some(dirs) = &input.watched_dirs {
            let mut valid = Vec::new();
            for d in dirs {
                let Some(clean) = validate_clean_rel_path(d) else {
                    bail!("受监听目录路径无效（须为项目内相对子目录，且不可包含 `..`）：{d}");
                };
                if !valid.contains(&clean) {
                    valid.push(clean);
                }
            }
            current.watched_dirs = valid;
        }
        if let Some(inc) = &input.include_globs {
            current.include_globs = inc
                .iter()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .take(32)
                .collect();
        }
        if let Some(exc) = &input.exclude_globs {
            current.exclude_globs = exc
                .iter()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .take(32)
                .collect();
        }
        if let Some(rg) = input.respect_gitignore {
            current.respect_gitignore = rg;
        }
    }

    if let Some(inherit) = input.inherit_env_defaults {
        current.inherit_env_defaults = inherit;
    }
    if let Some(enabled) = &input.enabled_global_connectors {
        current.enabled_global_connectors = enabled
            .iter()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
    }
    if let Some(disabled) = &input.disabled_global_connectors {
        current.disabled_global_connectors = disabled
            .iter()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
    }

    store.save_project_settings(&project.id, &current)?;
    let mut cfg = reconcile_project_docs(store, redactor, host_id, host_name, project)?;
    cfg.peers =
        store.list_peer_links(&project.id, &project.path, host_id, same_host_project_path)?;
    Ok(cfg)
}

/// Consolidate a settled conversation turn and its modified paths into `context.db`
/// under `repo_key` (shared across sibling worktrees) or `project_id` (non-Git directories).
#[allow(clippy::too_many_arguments)]
pub fn consolidate_settled_turn(
    store: &ContextStore,
    redactor: &Redactor,
    host_id: &str,
    host_name: &str,
    project: &Project,
    session_id: &str,
    session_title: &str,
    request_id: &str,
    user_prompt: &str,
    assistant_reply: &str,
    changed_paths: &[String],
    settled_at: f64,
) -> Result<()> {
    let clean_user = strip_reference_manifest_for_digest(user_prompt);
    let clean_assistant = assistant_reply.trim();
    if clean_user.is_empty() && clean_assistant.is_empty() && changed_paths.is_empty() {
        return Ok(());
    }
    let (repo_key, _) = derive_repo_key_and_common_git_dir(Path::new(&project.path));
    let (scope_kind, scope_id) = match &repo_key {
        Some(rk) => (ContextScopeKind::Repo, rk.clone()),
        None => (ContextScopeKind::Project, project.id.clone()),
    };

    let slug = format!(
        "{}-{}",
        slugify_segment(&project.name),
        &project.id[..project.id.len().min(8)]
    );
    let short_req = &request_id[..request_id.len().min(12)];
    let uri = format!("ctx://{host_id}/{slug}/session/{session_id}#turn-{short_req}");

    let redacted_title = crate::peer_sessions::redact_outbound_text(
        redactor,
        if session_title.trim().is_empty() {
            &clean_user
        } else {
            session_title.trim()
        },
    );
    let redacted_user = crate::peer_sessions::redact_outbound_text(redactor, &clean_user);
    let redacted_assistant = crate::peer_sessions::redact_outbound_text(redactor, clean_assistant);

    let mut body = String::new();
    if !redacted_user.is_empty() {
        body.push_str("## User Intent\n\n");
        body.push_str(&truncate_chars(&redacted_user, 2000));
        body.push_str("\n\n");
    }
    if !redacted_assistant.is_empty() {
        body.push_str("## Conclusion\n\n");
        body.push_str(&truncate_chars(&redacted_assistant, 6000));
        body.push_str("\n\n");
    }
    if !changed_paths.is_empty() {
        body.push_str("## Modified Files\n\n");
        for p in changed_paths.iter().take(40) {
            body.push_str("- `");
            body.push_str(&crate::peer_sessions::redact_outbound_text(redactor, p));
            body.push_str("`\n");
        }
    }

    let summary_src = if !redacted_assistant.is_empty() {
        first_meaningful_line(&redacted_assistant)
    } else {
        first_meaningful_line(&redacted_user)
    };
    let summary = truncate_chars(summary_src, 200);
    let title = truncate_chars(&redacted_title, 120);

    store.upsert_item(&UpsertContextRecord {
        uri,
        scope_kind,
        scope_id,
        connector_id: BUILTIN_TURNS_ID.to_owned(),
        connector_name: "对话与变更历史".to_owned(),
        kind: "session_turn".to_owned(),
        title,
        breadcrumb: format!("{} · {}", project.name, short_req),
        summary,
        body,
        sections: Vec::new(),
        symbols_and_paths: changed_paths.join(" "),
        related_uris: Vec::new(),
        rel_path: None,
        line_start: None,
        line_end: None,
        trust_tier: ContextTrustTier::ProjectDerived,
        staleness_anchor: repo_key,
        source_updated_at: if settled_at > 0.0 {
            settled_at
        } else {
            now_epoch_secs()
        },
        origin_host_id: Some(host_id.to_owned()),
        origin_host_name: Some(host_name.to_owned()),
        origin_project_id: Some(project.id.clone()),
        origin_project_name: Some(project.name.clone()),
        origin_project_path: Some(project.path.clone()),
        editable: false,
        deletable: true,
    })
}

/// Observe live `EventKind` stream items (`User` prompt, `TodoWrite`, `update_plan`, file-edit tools)
/// to update the session's Task Control Block (`TCB`) without blocking agent execution.
pub fn observe_live_event_for_tcb(
    store: &ContextStore,
    redactor: &Redactor,
    session_id: &str,
    project_id: &str,
    event: &EventKind,
) {
    match event {
        EventKind::User { text, .. } | EventKind::QueuedMessageSent { text, .. } => {
            let Ok(mut state) = store.get_task_state(session_id, project_id) else {
                return;
            };
            let mounted_uris = extract_ctx_uris_from_prompt(text);
            let clean = strip_reference_manifest_for_digest(text);
            if state.goal.is_empty() && !clean.is_empty() {
                state.goal = truncate_chars(
                    &crate::peer_sessions::redact_outbound_text(redactor, &clean),
                    280,
                );
            }
            for (uri, name) in mounted_uris {
                if !state.mounts.iter().any(|m| m.uri == uri) && state.mounts.len() < 32 {
                    state.mounts.push(continue_protocol::TaskContextMount {
                        connector_id: infer_connector_id_from_uri(&uri),
                        connector_name: infer_connector_label_from_uri(&uri),
                        trust_tier: infer_trust_tier_from_uri(&uri),
                        uri,
                        title: crate::peer_sessions::redact_outbound_text(redactor, &name),
                        pinned_at: now_epoch_secs(),
                    });
                }
            }
            state.updated_at = now_epoch_secs();
            let _ = store.save_task_state(&state);
        }
        EventKind::Tool { name, input, .. } => {
            let lower = name.to_ascii_lowercase();
            let is_plan = lower == "todowrite"
                || lower == "update_plan"
                || lower.ends_with("__todowrite")
                || lower.ends_with("__update_plan");
            let touched_file = input
                .get("file_path")
                .or_else(|| input.get("path"))
                .and_then(|v| v.as_str())
                .filter(|p| {
                    !p.is_empty()
                        && matches!(
                            lower.as_str(),
                            "write" | "edit" | "multiedit" | "notebookedit" | "apply_patch"
                        )
                });
            if !is_plan && touched_file.is_none() {
                return;
            }
            let Ok(mut state) = store.get_task_state(session_id, project_id) else {
                return;
            };
            if is_plan {
                let items = extract_plan_items_from_tool_input(input, redactor);
                if !items.is_empty() {
                    state.open_loops = items
                        .iter()
                        .filter(|s| !s.starts_with("[done]"))
                        .take(16)
                        .cloned()
                        .collect();
                    state.plan_items = items;
                }
            }
            if let Some(fp) = touched_file {
                let clean_fp = crate::peer_sessions::redact_outbound_text(redactor, fp);
                if !state.active_files.contains(&clean_fp) {
                    state.active_files.insert(0, clean_fp);
                    state.active_files.truncate(16);
                }
            }
            state.updated_at = now_epoch_secs();
            let _ = store.save_task_state(&state);
        }
        _ => {}
    }
}

/// Fast O(1) pre-filter so runtime tool streams skip spawning blocking SQLite work for
/// read-only tools (`Read`, `Bash`, `Grep`, `Glob`, etc.).
pub fn tool_event_needs_tcb_update(event: &EventKind) -> bool {
    match event {
        EventKind::User { .. } => true,
        EventKind::Tool { name, input, .. } => {
            let lower = name.to_ascii_lowercase();
            let is_plan = lower == "todowrite"
                || lower == "update_plan"
                || lower.ends_with("__todowrite")
                || lower.ends_with("__update_plan");
            if is_plan {
                return true;
            }
            matches!(
                lower.as_str(),
                "write" | "edit" | "multiedit" | "notebookedit" | "apply_patch"
            ) && input
                .get("file_path")
                .or_else(|| input.get("path"))
                .and_then(|v| v.as_str())
                .is_some_and(|p| !p.is_empty())
        }
        _ => false,
    }
}

pub fn extract_ctx_uris_from_prompt(text: &str) -> Vec<(String, String)> {
    const MARKERS: &[&str] = &[
        "\n引用（相对项目；绝对路径在当前主机，按现有权限读取）：\n",
        "\n文件引用（相对路径基于当前项目根目录；绝对路径位于当前执行主机。仅引用路径，按当前权限读取）：\n",
    ];
    let Some((idx, marker)) = MARKERS
        .iter()
        .filter_map(|m| text.rfind(m).map(|i| (i, *m)))
        .max_by_key(|(i, _)| *i)
    else {
        return Vec::new();
    };
    let Ok(serde_json::Value::Array(arr)) = serde_json::from_str(&text[idx + marker.len()..])
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr.iter().take(20) {
        let Some(raw_path) = item.get("path").and_then(|v| v.as_str()) else {
            continue;
        };
        if !raw_path.starts_with("ctx://") {
            continue;
        }
        let clean_uri = raw_path.split('?').next().unwrap_or(raw_path).to_owned();
        let name = item
            .get("name")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&clean_uri)
            .to_owned();
        out.push((clean_uri, name));
    }
    out
}

pub fn infer_connector_id_from_uri(uri: &str) -> String {
    if let Some(rest) = uri.strip_prefix("ctx://global/")
        && let Some((cid, _)) = rest.split_once('/')
    {
        if cid == "note" || cid == BUILTIN_NOTES_ID {
            return BUILTIN_NOTES_ID.to_owned();
        }
        return cid.to_owned();
    }
    if uri.contains("/doc/") {
        BUILTIN_DOCS_ID.to_owned()
    } else if uri.contains("/session/") || uri.contains("/change/") {
        BUILTIN_TURNS_ID.to_owned()
    } else if uri.contains("/note/") {
        BUILTIN_NOTES_ID.to_owned()
    } else {
        BUILTIN_PEERS_ID.to_owned()
    }
}

pub fn infer_connector_label_from_uri(uri: &str) -> String {
    let cid = infer_connector_id_from_uri(uri);
    match cid.as_str() {
        BUILTIN_DOCS_ID => "项目文档".to_owned(),
        BUILTIN_TURNS_ID => "对话与变更历史".to_owned(),
        BUILTIN_NOTES_ID => "自定义笔记".to_owned(),
        BUILTIN_PEERS_ID => "跨项目关联".to_owned(),
        other => other.to_owned(),
    }
}

pub fn infer_trust_tier_from_uri(uri: &str) -> ContextTrustTier {
    if uri.contains("/doc/") {
        ContextTrustTier::ProjectAuthoritative
    } else if uri.contains("/note/") {
        ContextTrustTier::UserAuthored
    } else if uri.starts_with("ctx://global/") {
        ContextTrustTier::ExternalVerified
    } else {
        ContextTrustTier::ProjectDerived
    }
}

fn extract_plan_items_from_tool_input(
    input: &serde_json::Value,
    redactor: &Redactor,
) -> Vec<String> {
    let Some(arr) = input
        .get("todos")
        .or_else(|| input.get("plan"))
        .or_else(|| input.get("steps"))
        .and_then(|v| v.as_array())
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr.iter().take(24) {
        let title = item
            .get("content")
            .or_else(|| item.get("step"))
            .or_else(|| item.get("title"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if title.is_empty() {
            continue;
        }
        let status = item
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("pending");
        let prefix = match status {
            "completed" | "done" => "[done] ",
            "in_progress" => "[in_progress] ",
            _ => "[pending] ",
        };
        out.push(format!(
            "{prefix}{}",
            truncate_chars(
                &crate::peer_sessions::redact_outbound_text(redactor, title),
                200
            )
        ));
    }
    out
}

fn strip_reference_manifest_for_digest(text: &str) -> String {
    const MARKERS: &[&str] = &[
        "\n\n引用（相对项目；绝对路径在当前主机，按现有权限读取）：\n",
        "\n引用（相对项目；绝对路径在当前主机，按现有权限读取）：\n",
        "\n\n文件引用（相对路径基于当前项目根目录；绝对路径位于当前执行主机。仅引用路径，按当前权限读取）：\n",
        "\n文件引用（相对路径基于当前项目根目录；绝对路径位于当前执行主机。仅引用路径，按当前权限读取）：\n",
    ];
    let cut = MARKERS
        .iter()
        .filter_map(|m| text.rfind(m))
        .max()
        .unwrap_or(text.len());
    let before = &text[..cut];
    let quote_cut = before
        .rfind("\n\n<!-- continue-inline-quotes:v1 ")
        .unwrap_or(before.len());
    before[..quote_cut].trim().to_owned()
}

fn first_meaningful_line(text: &str) -> &str {
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with("```"))
        .unwrap_or("")
        .trim_start_matches(['#', '-', '*', '>', ' '])
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watched_docs_respect_gitignore_reject_symlinks_and_retroactively_evict_unchanged_files() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(repo.join(".git/info")).unwrap();
        std::fs::create_dir_all(repo.join("docs/drafts")).unwrap();
        std::fs::create_dir_all(repo.join(".latte")).unwrap();
        std::fs::write(
            repo.join(".latte/context.toml"),
            "[project_docs]\ndirs = [\"docs\"]\ninclude = [\"*.md\"]\n",
        )
        .unwrap();
        std::fs::write(
            repo.join("docs/architecture.md"),
            "# Architecture\n\n## Duplex Channel\nReverse queries capped at 4.\n",
        )
        .unwrap();
        std::fs::write(
            repo.join("docs/drafts/secret-plan.md"),
            "# Secret Draft\nTemporary notes.\n",
        )
        .unwrap();

        // Symlink pointing outside repo MUST be skipped!
        let outside = dir.path().join("outside.md");
        std::fs::write(&outside, "# Outside Leak\nShould never index.\n").unwrap();
        std::os::unix::fs::symlink(&outside, repo.join("docs/leak.md")).unwrap();

        let store = ContextStore::open(&dir.path().join("state")).unwrap();
        let redactor = Redactor::new(std::iter::empty::<String>());
        let project = Project {
            id: "proj1".into(),
            name: "continue".into(),
            path: repo.to_string_lossy().into_owned(),
        };

        let cfg1 = reconcile_project_docs(&store, &redactor, "local", "本机", &project).unwrap();
        assert_eq!(cfg1.indexed_doc_count, 2);
        let secret_uri = make_project_doc_uri("local", &project, "docs/drafts/secret-plan.md");
        assert!(
            store
                .has_live_doc_manifest("proj1", "docs/drafts/secret-plan.md")
                .unwrap()
        );
        assert!(
            store
                .read_item_detail(&secret_uri, None, None, "local", None)
                .unwrap()
                .is_some()
        );

        // Now add `docs/drafts/` to `.gitignore` WITHOUT touching `docs/drafts/secret-plan.md`'s mtime or size!
        let before_meta = std::fs::metadata(repo.join("docs/drafts/secret-plan.md")).unwrap();
        std::fs::write(repo.join(".gitignore"), "docs/drafts/\n").unwrap();
        let after_meta = std::fs::metadata(repo.join("docs/drafts/secret-plan.md")).unwrap();
        assert_eq!(before_meta.mtime_nsec(), after_meta.mtime_nsec());
        assert_eq!(before_meta.len(), after_meta.len());

        let cfg2 = reconcile_project_docs(&store, &redactor, "local", "本机", &project).unwrap();
        assert_eq!(cfg2.indexed_doc_count, 1);
        assert!(
            !store
                .has_live_doc_manifest("proj1", "docs/drafts/secret-plan.md")
                .unwrap()
        );
        // Evicted from BOTH FTS5 search AND direct `ctx://` read!
        let search_hits = store
            .query_items(crate::context_store::ContextItemQuery {
                raw_query: Some("Temporary"),
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        assert!(search_hits.is_empty());
        assert!(
            store
                .read_item_detail(&secret_uri, None, None, "local", None)
                .unwrap()
                .is_none()
        );

        // Also test `.git/info/exclude` retroactive eviction!
        std::fs::write(repo.join(".git/info/exclude"), "docs/architecture.md\n").unwrap();
        let cfg3 = reconcile_project_docs(&store, &redactor, "local", "本机", &project).unwrap();
        assert_eq!(cfg3.indexed_doc_count, 0);
    }

    #[test]
    fn sibling_git_worktrees_share_turn_history_via_repo_key_while_isolating_docs() {
        let dir = tempfile::tempdir().unwrap();
        let main_wt = dir.path().join("main-wt");
        let feat_wt = dir.path().join("feat-wt");
        std::fs::create_dir_all(main_wt.join(".git/worktrees/feat-wt")).unwrap();
        std::fs::write(main_wt.join(".git/worktrees/feat-wt/commondir"), "../..\n").unwrap();
        std::fs::create_dir_all(main_wt.join("docs")).unwrap();
        std::fs::create_dir_all(feat_wt.join("docs")).unwrap();
        std::fs::write(
            feat_wt.join(".git"),
            format!(
                "gitdir: {}\n",
                main_wt.join(".git/worktrees/feat-wt").display()
            ),
        )
        .unwrap();

        std::fs::write(
            main_wt.join("docs/main-only.md"),
            "# Main Doc\nStable spec.\n",
        )
        .unwrap();
        std::fs::write(
            feat_wt.join("docs/feat-rfc.md"),
            "# Unmerged RFC\nDraft spec.\n",
        )
        .unwrap();

        let (rk_main, _) = derive_repo_key_and_common_git_dir(&main_wt);
        let (rk_feat, _) = derive_repo_key_and_common_git_dir(&feat_wt);
        assert!(rk_main.is_some());
        assert_eq!(rk_main, rk_feat);

        let store = ContextStore::open(&dir.path().join("state")).unwrap();
        let redactor = Redactor::new(std::iter::empty::<String>());
        let p_main = Project {
            id: "pmain".into(),
            name: "continue".into(),
            path: main_wt.to_string_lossy().into_owned(),
        };
        let p_feat = Project {
            id: "pfeat".into(),
            name: "continue-feat".into(),
            path: feat_wt.to_string_lossy().into_owned(),
        };
        reconcile_project_docs(&store, &redactor, "local", "本机", &p_main).unwrap();
        reconcile_project_docs(&store, &redactor, "local", "本机", &p_feat).unwrap();

        consolidate_settled_turn(
            &store,
            &redactor,
            "local",
            "本机",
            &p_main,
            "sess-1",
            "KV Cache Fix",
            "req-1",
            "调查 KV 碎片",
            "确认 2MB 页块降低 11.4% 显存碎片",
            &["src/kv.rs".into()],
            100.0,
        )
        .unwrap();

        let rk = rk_feat.unwrap();
        let feat_scopes = vec![
            (ContextScopeKind::Project, "pfeat".to_owned()),
            (ContextScopeKind::Repo, rk),
        ];
        let feat_items = store
            .query_items(crate::context_store::ContextItemQuery {
                allowed_scopes: Some(&feat_scopes),
                limit: 20,
                ..Default::default()
            })
            .unwrap();
        // `feat-wt` sees its own `feat-rfc.md` AND the shared `KV Cache Fix` turn, NOT `main-only.md`!
        assert!(feat_items.iter().any(|i| i.title == "Unmerged RFC"));
        assert!(feat_items.iter().any(|i| i.title == "KV Cache Fix"));
        assert!(!feat_items.iter().any(|i| i.title == "Main Doc"));
    }

    #[test]
    fn hard_skip_applies_to_root_watched_dirs_and_project_rename_cleans_old_uris() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("svc-repo");
        std::fs::create_dir_all(repo.join(".git/info")).unwrap();
        std::fs::create_dir_all(repo.join(".latte")).unwrap();
        std::fs::create_dir_all(repo.join("target/generated")).unwrap();
        std::fs::create_dir_all(repo.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(repo.join("docs")).unwrap();

        std::fs::write(
            repo.join(".latte/context.toml"),
            "[project_docs]\ndirs = [\"target/generated\", \"node_modules/pkg\", \"docs\"]\ninclude = [\"*.md\"]\nrespect_gitignore = false\n",
        )
        .unwrap();
        std::fs::write(
            repo.join("target/generated/should-skip.md"),
            "# Build Artifact\nNEVER_INDEX_TARGET_GENERATED\n",
        )
        .unwrap();
        std::fs::write(
            repo.join("node_modules/pkg/should-skip.md"),
            "# Node Module\nNEVER_INDEX_NODE_MODULES\n",
        )
        .unwrap();
        std::fs::write(
            repo.join("docs/guide.md"),
            "# Service Guide\nRENAMED_CLEANUP_KEYWORD\n",
        )
        .unwrap();

        let store = ContextStore::open(&dir.path().join("state")).unwrap();
        let redactor = Redactor::new(std::iter::empty::<String>());
        let mut project = Project {
            id: "proj-rename-1".into(),
            name: "alpha-service".into(),
            path: repo.to_string_lossy().into_owned(),
        };

        let cfg1 = reconcile_project_docs(&store, &redactor, "local", "本机", &project).unwrap();
        assert_eq!(
            cfg1.indexed_doc_count, 1,
            "hard-excluded root dirs target/generated and node_modules/pkg must never be indexed"
        );
        let scopes = vec![(ContextScopeKind::Project, project.id.clone())];
        assert!(
            store
                .query_items(crate::context_store::ContextItemQuery {
                    allowed_scopes: Some(&scopes),
                    raw_query: Some("NEVER_INDEX_TARGET_GENERATED"),
                    limit: 10,
                    ..Default::default()
                })
                .unwrap()
                .is_empty()
        );

        let old_uri = make_project_doc_uri("local", &project, "docs/guide.md");
        assert!(
            store
                .read_item_detail(&old_uri, None, None, "local", None)
                .unwrap()
                .is_some()
        );

        // Rename project (`alpha-service` -> `beta-service`) without changing file mtime or size.
        project.name = "beta-service".into();
        let cfg2 = reconcile_project_docs(&store, &redactor, "local", "本机", &project).unwrap();
        assert_eq!(cfg2.indexed_doc_count, 1);
        let new_uri = make_project_doc_uri("local", &project, "docs/guide.md");
        assert_ne!(old_uri, new_uri);

        assert!(
            store
                .read_item_detail(&old_uri, None, None, "local", None)
                .unwrap()
                .is_none(),
            "old URI before project rename must be atomically purged"
        );
        let hits_after_rename = store
            .query_items(crate::context_store::ContextItemQuery {
                allowed_scopes: Some(&scopes),
                raw_query: Some("RENAMED_CLEANUP_KEYWORD"),
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            hits_after_rename.len(),
            1,
            "must not leave duplicate FTS entries after project rename"
        );
        assert_eq!(hits_after_rename[0].uri, new_uri);

        // Now re-enable gitignore and ignore `docs/guide.md`: 0 stale entries may remain!
        std::fs::write(
            repo.join(".latte/context.toml"),
            "[project_docs]\ndirs = [\"docs\"]\ninclude = [\"*.md\"]\nrespect_gitignore = true\n",
        )
        .unwrap();
        std::fs::write(repo.join(".gitignore"), "docs/guide.md\n").unwrap();
        let cfg3 = reconcile_project_docs(&store, &redactor, "local", "本机", &project).unwrap();
        assert_eq!(cfg3.indexed_doc_count, 0);
        let post_ignore_hits = store
            .query_items(crate::context_store::ContextItemQuery {
                allowed_scopes: Some(&scopes),
                raw_query: Some("RENAMED_CLEANUP_KEYWORD"),
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        assert!(
            post_ignore_hits.is_empty(),
            "no stale FTS record from pre-rename URI may survive gitignore exclusion"
        );
    }
}
