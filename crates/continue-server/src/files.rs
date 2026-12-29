//! Read-only project inspection, with canonical containment and bounded output.
use anyhow::{Context, Result, bail};
use continue_protocol::{ChangeSection, FileEntry, GitChange};
use std::{
    path::{Component, Path},
    process::Stdio,
    time::Duration,
};
use tokio::{io::AsyncReadExt, process::Command};
const LIMIT: usize = 512 * 1024;

fn is_explicit_managed_workspace_root(workspaces_root: &Path, canonical_root: &Path) -> bool {
    for subdir in ["sessions", "schedules", "assistants"] {
        let base = workspaces_root.join(subdir);
        if let Ok(rel) = canonical_root.strip_prefix(&base)
            && rel.components().next().is_some()
        {
            return true;
        }
    }
    false
}

/// Unified server-side private-directory & secret-file denylist enforced across `files.rs`,
/// `sources.rs`, `task_changes.rs`, and Assistant Brain tools (`project_inspect`).
pub fn is_protected_internal_path(
    canonical_target: &Path,
    canonical_project_root: Option<&Path>,
    state_dir: Option<&Path>,
) -> bool {
    if canonical_target.file_name().is_some_and(|name| {
        let name = name.to_string_lossy();
        name == "lease.json"
            || name == crate::offline_providers::OFFLINE_PROVIDERS_FILENAME
            || name.starts_with(".offline_providers.json.tmp.")
    }) || canonical_target
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("sock"))
    {
        return true;
    }

    // Always guard `<any>/.latte/continue/{data,config,cache,workspaces}` even when `state_dir` is omitted.
    let components: Vec<_> = canonical_target
        .components()
        .filter_map(|c| match c {
            Component::Normal(os) => os.to_str(),
            _ => None,
        })
        .collect();
    for idx in 0..components.len().saturating_sub(2) {
        if components[idx] == ".latte" && components[idx + 1] == "continue" {
            match components[idx + 2] {
                "data" | "config" | "cache" => return true,
                "workspaces" => {
                    // Find the concrete `<ancestor>/.latte/continue/workspaces` prefix on disk.
                    let mut prefix = std::path::PathBuf::new();
                    let mut normal_seen = 0usize;
                    for comp in canonical_target.components() {
                        prefix.push(comp.as_os_str());
                        if matches!(comp, Component::Normal(_)) {
                            if normal_seen == idx + 2 {
                                break;
                            }
                            normal_seen += 1;
                        }
                    }
                    if !canonical_project_root.is_some_and(|root| {
                        is_explicit_managed_workspace_root(&prefix, root)
                            && canonical_target.starts_with(root)
                    }) {
                        return true;
                    }
                }
                _ => {}
            }
        }
    }

    if let Some(sd) = state_dir {
        let canonical_sd = sd.canonicalize().unwrap_or_else(|_| sd.to_path_buf());
        let workspaces_root = if canonical_sd.file_name().is_some_and(|n| n == "data")
            && let Some(parent) = canonical_sd.parent()
        {
            for sibling in ["config", "cache"] {
                if canonical_target.starts_with(parent.join(sibling)) {
                    return true;
                }
            }
            parent.join("workspaces")
        } else {
            canonical_sd.join("workspaces")
        };

        let allowed_managed = canonical_project_root.is_some_and(|root| {
            is_explicit_managed_workspace_root(&workspaces_root, root)
                && canonical_target.starts_with(root)
        });

        if canonical_target.starts_with(&workspaces_root) && !allowed_managed {
            return true;
        }
        if canonical_target.starts_with(&canonical_sd) && !allowed_managed {
            if canonical_project_root == Some(canonical_sd.as_path()) {
                // Synthetic in-process unit tests sometimes share one TempDir for `Service`
                // and `store.add_project(dir)`; still guard every internal state artifact inside it.
                if let Ok(rel) = canonical_target.strip_prefix(&canonical_sd)
                    && let Some(Component::Normal(first)) = rel.components().next()
                {
                    let name = first.to_string_lossy();
                    if matches!(
                        name.as_ref(),
                        "assistants"
                            | "attachments"
                            | "skills"
                            | "snapshots"
                            | "workspaces"
                            | "server.json"
                            | "offline_providers.json"
                    ) || name.starts_with("state.sqlite")
                        || name.starts_with(".offline_providers.json.tmp.")
                    {
                        return true;
                    }
                }
            } else {
                return true;
            }
        }
    }

    false
}

/// Checks whether a root-relative path inside `canonical_root` points to (or once pointed to,
/// e.g. a deleted Git-tracked entry) a protected internal state/credential path.
pub(crate) fn is_relative_path_protected(
    canonical_root: &Path,
    relative_path: &str,
    state_dir: Option<&Path>,
) -> bool {
    let trimmed = relative_path.trim_start_matches("./");
    if trimmed.is_empty() {
        return is_protected_internal_path(canonical_root, Some(canonical_root), state_dir);
    }
    let joined = canonical_root.join(trimmed);
    // Guard the lexical path inside `canonical_root` first so symlinks placed inside
    // `.latte/continue/{data,config,cache,workspaces}` (e.g. `data/bin/latte-continue`)
    // cannot escape filtering when `canonicalize()` resolves their target outside `state_dir`.
    if is_protected_internal_path(&joined, Some(canonical_root), state_dir) {
        return true;
    }
    let candidate = match joined.canonicalize() {
        Ok(c) => c,
        Err(_) => {
            // For deleted tracked files, canonicalize the deepest existing ancestor so symlinked
            // parent directories still resolve to their real filesystem target.
            let mut existing = joined.as_path();
            let mut suffix = Vec::new();
            while let Some(name) = existing.file_name() {
                let Some(parent) = existing.parent() else {
                    break;
                };
                suffix.push(name);
                existing = parent;
                if let Ok(canon_parent) = existing.canonicalize() {
                    let mut rebuilt = canon_parent;
                    for comp in suffix.into_iter().rev() {
                        rebuilt.push(comp);
                    }
                    return is_protected_internal_path(&rebuilt, Some(canonical_root), state_dir);
                }
            }
            joined
        }
    };
    is_protected_internal_path(&candidate, Some(canonical_root), state_dir)
}

#[derive(Debug)]
pub(crate) struct NotGitRepository;
impl std::fmt::Display for NotGitRepository {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("此项目无 Git 分支信息")
    }
}
impl std::error::Error for NotGitRepository {}

async fn missing_repository(root: &Path, diagnostic: &[u8]) -> bool {
    // Recognize only Git's repository-discovery failure, in a fixed locale.
    // Invalid gitfiles, unsafe ownership and other command errors stay errors.
    let diagnostic = String::from_utf8_lossy(diagnostic);
    if !diagnostic.lines().any(|line| {
        line.starts_with("fatal: not a git repository (or any of the parent directories): .git")
            || line.starts_with("fatal: not a git repository (or any parent up to mount point ")
    }) {
        return false;
    }
    // Git can ignore an incomplete .git directory. Preserve that as a real
    // failure instead of declaring a broken repository an ordinary folder.
    for ancestor in root.ancestors() {
        match tokio::fs::symlink_metadata(ancestor.join(".git")).await {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            _ => return false,
        }
    }
    true
}
/// Resolve an explicitly chosen host path for a prompt reference only. This does
/// not grant access, read contents, or relax project browsing/read containment.
#[cfg(test)]
pub async fn reference(root: &Path, path: &str) -> Result<FileEntry> {
    reference_in_state(root, path, None).await
}

pub async fn reference_in_state(
    root: &Path,
    path: &str,
    state_dir: Option<&Path>,
) -> Result<FileEntry> {
    if path.len() > 4096 || path.contains('\0') || !Path::new(path).is_absolute() {
        bail!("请输入不超过 4096 字节的绝对路径");
    }
    let state_dir_owned = state_dir.map(Path::to_path_buf);
    tokio::time::timeout(crate::timeouts::current().server_fast, async move {
        let target = tokio::fs::canonicalize(path)
            .await
            .context("路径不存在或无法访问")?;
        let metadata = tokio::fs::metadata(&target).await?;
        if !metadata.is_file() && !metadata.is_dir() {
            bail!("只能引用普通文件或目录");
        }
        let root = tokio::fs::canonicalize(root).await?;
        if is_protected_internal_path(&target, Some(&root), state_dir_owned.as_deref()) {
            bail!("拒绝访问内部状态或凭据路径");
        }
        let reference = target.strip_prefix(&root).unwrap_or(&target);
        let path = reference.to_str().context("路径不是 UTF-8")?;
        Ok(FileEntry {
            name: target
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("/")
                .into(),
            path: if path.is_empty() {
                ".".into()
            } else {
                path.into()
            },
            directory: metadata.is_dir(),
        })
    })
    .await
    .context("读取路径超时，请检查主机或文件系统")?
}
/// Project selection precedes project registration: browse directory names only,
/// under the authenticated host user's filesystem permissions. No file content.
pub fn browse_directories(path: Option<&str>) -> Result<continue_protocol::Response> {
    let folder = match path {
        Some(path) => std::path::PathBuf::from(path),
        None => std::env::var_os("HOME")
            .map(std::path::PathBuf::from)
            .context("无法确定主目录，请输入绝对路径")?,
    };
    if !folder.is_absolute() {
        bail!("目录必须是绝对路径");
    }
    let folder = folder.canonicalize().context("目录不存在或无法访问")?;
    let path = folder.to_str().context("目录路径不是 UTF-8")?.to_owned();
    let parent = folder.parent().map(|p| p.to_string_lossy().into_owned());
    let mut entries = Vec::new();
    let mut bytes = 0;
    let mut truncated = false;
    for (count, entry) in folder.read_dir()?.enumerate() {
        if count >= 5000 || entries.len() >= 1000 || bytes >= LIMIT {
            truncated = true;
            break;
        }
        let entry = entry?;
        let is_dir = match entry.file_type() {
            Ok(ft) if ft.is_dir() => true,
            Ok(ft) if ft.is_symlink() => entry.path().metadata().is_ok_and(|m| m.is_dir()),
            _ => false,
        };
        if !is_dir {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Some(path) = entry.path().to_str().map(str::to_owned) else {
            continue;
        };
        bytes += name.len() + path.len();
        entries.push(FileEntry {
            name,
            path,
            directory: true,
        });
    }
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(continue_protocol::Response::Directories {
        path,
        parent,
        entries,
        truncated,
    })
}
pub fn resolve(root: &Path, relative: &str) -> Result<std::path::PathBuf> {
    resolve_in_state(root, relative, None)
}
pub fn resolve_in_state(
    root: &Path,
    relative: &str,
    state_dir: Option<&Path>,
) -> Result<std::path::PathBuf> {
    let path = Path::new(relative);
    if path.is_absolute()
        || path
            .components()
            .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
    {
        bail!("路径必须位于项目目录内");
    }
    let root = root.canonicalize()?;
    let lexical_target = root.join(path);
    if is_protected_internal_path(&lexical_target, Some(&root), state_dir) {
        bail!("拒绝访问内部状态或凭据路径");
    }
    let target = lexical_target.canonicalize()?;
    if !target.starts_with(&root) {
        bail!("拒绝访问指向项目外部的路径");
    }
    if is_protected_internal_path(&target, Some(&root), state_dir) {
        bail!("拒绝访问内部状态或凭据路径");
    }
    Ok(target)
}
#[cfg(test)]
pub fn list(root: &Path, path: &str) -> Result<Vec<FileEntry>> {
    list_in_state(root, path, None)
}
pub fn list_in_state(root: &Path, path: &str, state_dir: Option<&Path>) -> Result<Vec<FileEntry>> {
    let canonical_root = root.canonicalize()?;
    let folder = resolve_in_state(root, path, state_dir)?;
    let mut entries = Vec::new();
    for entry in folder.read_dir()?.take(1001) {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if matches!(
            name.as_str(),
            ".git" | "node_modules" | "target" | ".DS_Store"
        ) {
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let (canonical_entry, is_directory) = if ft.is_symlink() {
            let Ok(target) = entry.path().canonicalize() else {
                continue;
            };
            if !target.starts_with(&canonical_root) {
                continue;
            }
            let is_dir = target.is_dir();
            (target, is_dir)
        } else {
            if !ft.is_dir() && !ft.is_file() {
                continue;
            }
            let target = entry
                .path()
                .canonicalize()
                .unwrap_or_else(|_| folder.join(&name));
            (target, ft.is_dir())
        };
        if is_protected_internal_path(&canonical_entry, Some(&canonical_root), state_dir) {
            continue;
        }
        let relative = if path.is_empty() {
            name.clone()
        } else {
            format!("{path}/{name}")
        };
        entries.push(FileEntry {
            name,
            path: relative,
            directory: is_directory,
        });
    }
    entries.sort_by(|a, b| {
        b.directory
            .cmp(&a.directory)
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(entries)
}
#[cfg(test)]
pub async fn read(root: &Path, path: &str) -> Result<(String, bool)> {
    read_in_state(root, path, None).await
}
pub async fn read_in_state(
    root: &Path,
    path: &str,
    state_dir: Option<&Path>,
) -> Result<(String, bool)> {
    let target = resolve_in_state(root, path, state_dir)?;
    if !target.is_file() {
        bail!("不是普通文件");
    }
    let file = tokio::fs::File::open(target).await?;
    let mut bytes = Vec::new();
    file.take((LIMIT + 1) as u64)
        .read_to_end(&mut bytes)
        .await?;
    let truncated = bytes.len() > LIMIT;
    bytes.truncate(LIMIT);
    if bytes.contains(&0) {
        bail!("首版仅预览文本文件");
    }
    Ok((String::from_utf8_lossy(&bytes).into_owned(), truncated))
}
#[cfg(test)]
pub async fn diff(root: &Path) -> Result<(String, bool)> {
    diff_in_state(root, None).await
}

pub async fn diff_in_state(root: &Path, state_dir: Option<&Path>) -> Result<(String, bool)> {
    let canonical_root = root.canonicalize()?;
    if is_protected_internal_path(&canonical_root, Some(&canonical_root), state_dir) {
        bail!("拒绝访问内部状态或凭据路径");
    }
    let (prefix_raw, _) = git(root, &["rev-parse", "--show-prefix"]).await?;
    let prefix = prefix_raw.strip_suffix('\n').unwrap_or(&prefix_raw);
    let ((filtered_unstaged, a), (filtered_staged, b), (filtered_status, c)) = tokio::try_join!(
        git_structured_filtered_diff(root, &canonical_root, state_dir, false),
        git_structured_filtered_diff(root, &canonical_root, state_dir, true),
        git_structured_short_status(root, &canonical_root, prefix, state_dir),
    )?;
    Ok((
        format!(
            "# 工作区状态\n{filtered_status}\n# 未暂存改动\n{filtered_unstaged}\n# 已暂存改动\n{filtered_staged}"
        ),
        a || b || c,
    ))
}

async fn git_structured_short_status(
    root: &Path,
    canonical_root: &Path,
    repo_prefix: &str,
    state_dir: Option<&Path>,
) -> Result<(String, bool)> {
    let (status, mut truncated) = git(
        root,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--",
            ".",
        ],
    )
    .await?;
    let complete = status.rfind('\0').map(|end| &status[..=end]).unwrap_or("");
    let mut records = complete.split('\0');
    let mut out = String::new();
    while let Some(record) = records.next() {
        if record.is_empty() {
            continue;
        }
        if record.len() < 4 || record.as_bytes()[2] != b' ' {
            truncated = true;
            break;
        }
        let flags = &record[..2];
        let renamed = flags.as_bytes().iter().any(|b| matches!(b, b'R' | b'C'));
        let previous = if renamed {
            let Some(prev) = records.next() else {
                truncated = true;
                break;
            };
            Some(prev)
        } else {
            None
        };
        let Some(rel_path) = record[3..].strip_prefix(repo_prefix) else {
            continue;
        };
        if rel_path.is_empty() || is_relative_path_protected(canonical_root, rel_path, state_dir) {
            continue;
        }
        let orig_rel = previous.map(|p| p.strip_prefix(repo_prefix).unwrap_or(p));
        if orig_rel.is_some_and(|p| is_relative_path_protected(canonical_root, p, state_dir)) {
            continue;
        }
        let line = match orig_rel {
            Some(orig) => format!("{flags} {orig} -> {rel_path}\n"),
            None => format!("{flags} {rel_path}\n"),
        };
        if out.len().saturating_add(line.len()) > LIMIT {
            truncated = true;
            break;
        }
        out.push_str(&line);
    }
    Ok((out, truncated))
}

async fn git_structured_filtered_diff(
    root: &Path,
    canonical_root: &Path,
    state_dir: Option<&Path>,
    cached: bool,
) -> Result<(String, bool)> {
    git_structured_filtered_diff_inner(root, canonical_root, state_dir, cached, || {}).await
}

async fn git_structured_filtered_diff_inner<F>(
    root: &Path,
    canonical_root: &Path,
    state_dir: Option<&Path>,
    cached: bool,
    between_phases: F,
) -> Result<(String, bool)>
where
    F: FnOnce(),
{
    let mut list_args = vec![
        "diff",
        "--relative",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--name-status",
        "-z",
    ];
    if cached {
        list_args.push("--cached");
    }
    list_args.extend(["--", "."]);
    let (listing, mut truncated) = git(root, &list_args).await?;
    let complete = if truncated {
        listing
            .rfind('\0')
            .map(|end| &listing[..=end])
            .unwrap_or("")
    } else {
        listing.as_str()
    };

    let mut records = complete.split('\0');
    let mut seen = std::collections::HashSet::new();
    let mut allowed_paths = Vec::new();
    while let Some(status) = records.next() {
        if status.is_empty() {
            continue;
        }
        let Some(first) = records.next() else {
            truncated = true;
            break;
        };
        let (path, orig_path) = if status.starts_with(['R', 'C']) {
            let Some(second) = records.next() else {
                truncated = true;
                break;
            };
            (second, Some(first))
        } else {
            (first, None)
        };
        if is_relative_path_protected(canonical_root, path, state_dir)
            || orig_path.is_some_and(|p| is_relative_path_protected(canonical_root, p, state_dir))
        {
            continue;
        }
        if !path.is_empty() && seen.insert(path.to_owned()) {
            allowed_paths.push(path.to_owned());
        }
    }

    between_phases();

    if allowed_paths.is_empty() {
        return Ok((String::new(), truncated));
    }

    let mut out = String::new();
    for chunk in allowed_paths.chunks(128) {
        let mut diff_args = vec![
            "diff",
            "--relative",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
        ];
        if cached {
            diff_args.push("--cached");
        }
        diff_args.push("--");
        for p in chunk {
            diff_args.push(p.as_str());
        }
        let (chunk_text, chunk_truncated) = git(root, &diff_args).await?;
        let remaining = LIMIT.saturating_sub(out.len());
        if chunk_text.len() > remaining {
            let mut cut = remaining;
            while cut > 0 && !chunk_text.is_char_boundary(cut) {
                cut -= 1;
            }
            out.push_str(&chunk_text[..cut]);
            truncated = true;
            break;
        }
        out.push_str(&chunk_text);
        if chunk_truncated {
            truncated = true;
            break;
        }
    }
    Ok((out, truncated))
}
/// Porcelain -z always reports repository-relative paths, including in subprojects.
/// Read one bounded snapshot, and keep project paths literal throughout Git calls.
#[cfg(test)]
pub async fn changes(root: &Path) -> Result<(Vec<GitChange>, bool)> {
    changes_in_state(root, None).await
}
pub async fn changes_in_state(
    root: &Path,
    state_dir: Option<&Path>,
) -> Result<(Vec<GitChange>, bool)> {
    let canonical_root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let (prefix, _) = git(root, &["rev-parse", "--show-prefix"]).await?;
    let prefix = prefix.strip_suffix('\n').unwrap_or(&prefix);
    let (status, mut truncated) = git(
        root,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--",
            ".",
        ],
    )
    .await?;
    let complete = status.rfind('\0').map(|end| &status[..=end]).unwrap_or("");
    let mut records = complete.split('\0');
    let mut entries = Vec::new();
    while let Some(record) = records.next() {
        if record.is_empty() {
            continue;
        }
        if record.len() < 4 || record.as_bytes()[2] != b' ' {
            truncated = true;
            break;
        }
        let flags = &record.as_bytes()[..2];
        let renamed = flags.iter().any(|flag| matches!(flag, b'R' | b'C'));
        let previous = if renamed { records.next() } else { None };
        let Some(path) = record[3..].strip_prefix(prefix) else {
            continue;
        };
        if path.is_empty() {
            continue;
        }
        if is_relative_path_protected(&canonical_root, path, state_dir) {
            continue;
        }
        let previous_path = previous
            .and_then(|path| path.strip_prefix(prefix))
            .map(str::to_owned);
        if previous_path
            .as_deref()
            .is_some_and(|prev| is_relative_path_protected(&canonical_root, prev, state_dir))
        {
            continue;
        }
        for (flag, section) in if flags == b"??" {
            vec![(b'?', ChangeSection::Untracked)]
        } else {
            vec![
                (flags[0], ChangeSection::Staged),
                (flags[1], ChangeSection::Unstaged),
            ]
        } {
            if flag == b' ' || flag == b'!' {
                continue;
            }
            if entries.len() >= 1000 {
                truncated = true;
                break;
            }
            entries.push(GitChange {
                path: path.into(),
                previous_path: if matches!(flag, b'R' | b'C') {
                    previous_path.clone()
                } else {
                    None
                },
                section,
                status: char::from(flag).to_string(),
            });
        }
        if entries.len() >= 1000 {
            truncated |= records.any(|record| !record.is_empty());
            break;
        }
    }
    Ok((entries, truncated))
}
#[cfg(test)]
pub async fn change_diff(
    root: &Path,
    path: &str,
    section: ChangeSection,
) -> Result<(String, bool)> {
    change_diff_in_state(root, path, section, None).await
}
pub async fn change_diff_in_state(
    root: &Path,
    path: &str,
    section: ChangeSection,
    state_dir: Option<&Path>,
) -> Result<(String, bool)> {
    if path.is_empty()
        || path.len() > 4096
        || path.contains('\0')
        || Path::new(path).is_absolute()
        || Path::new(path)
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
    {
        bail!("路径必须位于项目目录内");
    }
    let canonical_root = root.canonicalize()?;
    if is_relative_path_protected(&canonical_root, path, state_dir) {
        bail!("拒绝访问内部状态或凭据路径");
    }
    if section == ChangeSection::Untracked {
        let (text, truncated) = read_in_state(root, path, state_dir).await?;
        // Plain contents, not a synthetic patch: binary and symlink checks stay in read().
        return Ok((text, truncated));
    }
    let mut args = vec![
        "diff",
        "--relative",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
    ];
    if section == ChangeSection::Staged {
        args.push("--cached");
    }
    let (entries, _) = changes_in_state(root, state_dir).await?;
    let previous = entries
        .iter()
        .find(|entry| entry.path == path && entry.section == section)
        .and_then(|entry| entry.previous_path.as_deref());
    args.extend(["--", path]);
    if let Some(previous) = previous {
        if is_relative_path_protected(&canonical_root, previous, state_dir) {
            bail!("拒绝访问内部状态或凭据路径");
        }
        args.push(previous);
    }
    git(root, &args).await
}

pub(crate) async fn git(root: &Path, args: &[&str]) -> Result<(String, bool)> {
    let mut child = Command::new("git")
        .args([
            "--literal-pathspecs",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.quotePath=false",
        ])
        .args(args)
        .current_dir(root)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let mut output = child
        .stdout
        .take()
        .context("git stdout missing")?
        .take((LIMIT + 1) as u64);
    let mut bytes = Vec::new();
    let mut diagnostic = child
        .stderr
        .take()
        .context("git stderr missing")?
        // Read one byte beyond the 8 KiB cap to detect overflow, even on exit 0.
        .take(8193);
    let mut errors = Vec::new();
    // A full pipe must end the combined read immediately so the child can be
    // killed; waiting for the other pipe's EOF would deadlock on large output.
    let read = tokio::time::timeout(crate::timeouts::current().snapshot_inventory, async {
        tokio::try_join!(
            async {
                output.read_to_end(&mut bytes).await?;
                anyhow::ensure!(bytes.len() <= LIMIT, "Git 输出达到读取上限");
                Ok::<_, anyhow::Error>(())
            },
            async {
                diagnostic.read_to_end(&mut errors).await?;
                anyhow::ensure!(errors.len() <= 8192, "Git 错误信息超出读取上限");
                Ok::<_, anyhow::Error>(())
            }
        )
    })
    .await?;
    let truncated = bytes.len() > LIMIT;
    if truncated || errors.len() > 8192 {
        child.kill().await?;
        if errors.len() > 8192 {
            bail!("Git 错误信息超出读取上限");
        }
    } else {
        read?;
        let status = tokio::time::timeout(Duration::from_secs(5), child.wait()).await??;
        if !status.success() {
            if status.code() == Some(128)
                && tokio::time::timeout(Duration::from_secs(3), missing_repository(root, &errors))
                    .await
                    .unwrap_or(false)
            {
                return Err(NotGitRepository.into());
            }
            bail!("无法读取 Git 状态，请确认项目是 Git 仓库");
        }
    }
    bytes.truncate(LIMIT);
    Ok((String::from_utf8_lossy(&bytes).into_owned(), truncated))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn git_output_limits_do_not_wait_for_the_other_pipe_to_close() {
        let root = tempfile::tempdir().unwrap();
        // git config does not require a repository. A large value fills stdout
        // while stderr stays open until the producer is killed.
        std::fs::write(
            root.path().join("config"),
            format!("[large]\nvalue = {}\n", "x".repeat(LIMIT * 4)),
        )
        .unwrap();
        let (text, truncated) = tokio::time::timeout(
            Duration::from_secs(3),
            git(root.path(), &["config", "--file", "config", "--list"]),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(truncated);
        assert_eq!(text.len(), LIMIT);
        // A local, prompt-free Git alias fills stderr instead of stdout.
        let error = tokio::time::timeout(
            Duration::from_secs(3),
            git(
                root.path(),
                &["-c", "alias.noisy=!head -c 32768 /dev/zero >&2", "noisy"],
            ),
        )
        .await
        .unwrap()
        .unwrap_err();
        assert!(!error.is::<NotGitRepository>());
        assert_eq!(error.to_string(), "Git 错误信息超出读取上限");
    }
    #[tokio::test]
    async fn git_stderr_cap_accepts_8192_bytes_and_rejects_the_sentinel_and_beyond() {
        let root = tempfile::tempdir().unwrap();
        for count in [8192, 8193, 8194] {
            let alias = format!("alias.noisy=!head -c {count} /dev/zero >&2");
            let result = tokio::time::timeout(
                Duration::from_secs(3),
                git(root.path(), &["-c", &alias, "noisy"]),
            )
            .await
            .unwrap();
            if count == 8192 {
                assert_eq!(result.unwrap(), (String::new(), false));
            } else {
                assert_eq!(result.unwrap_err().to_string(), "Git 错误信息超出读取上限");
            }
        }
    }
    #[tokio::test]
    async fn non_git_discovery_accepts_warning_lines_but_not_other_errors_or_broken_git() {
        let root = tempfile::tempdir().unwrap();
        for fatal in [
            "fatal: not a git repository (or any of the parent directories): .git",
            "fatal: not a git repository (or any parent up to mount point /)",
        ] {
            let diagnostic = format!("warning: fixture warning\nhint: fixture hint\n{fatal}\n");
            assert!(missing_repository(root.path(), diagnostic.as_bytes()).await);
        }
        for diagnostic in [
            "warning: fatal: not a git repository (or any of the parent directories): .git",
            "warning: fixture warning\nfatal: detected dubious ownership in repository at /fixture",
            "hint: fixture hint\nfatal: invalid gitfile format: .git",
        ] {
            assert!(!missing_repository(root.path(), diagnostic.as_bytes()).await);
        }
        std::fs::create_dir(root.path().join(".git")).unwrap();
        assert!(
            !missing_repository(
                root.path(),
                b"warning: fixture warning\nfatal: not a git repository (or any of the parent directories): .git\n",
            )
            .await
        );
    }
    #[tokio::test]
    async fn non_git_discovery_is_distinct_from_broken_repository_and_command_errors() {
        let root = tempfile::tempdir().unwrap();
        let error = git(root.path(), &["rev-parse", "--show-prefix"])
            .await
            .unwrap_err();
        assert!(error.is::<NotGitRepository>(), "{error:?}");
        // Incomplete repositories must not fall back to a directory inventory.
        std::fs::create_dir(root.path().join(".git")).unwrap();
        let error = git(root.path(), &["rev-parse", "--show-prefix"])
            .await
            .unwrap_err();
        assert!(!error.is::<NotGitRepository>());
        assert!(
            crate::task_changes::Snapshot::capture(root.path())
                .await
                .is_err()
        );
        let sub = root.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        assert!(
            !git(&sub, &["rev-parse", "--show-prefix"])
                .await
                .unwrap_err()
                .is::<NotGitRepository>()
        );
        assert!(
            !git(root.path(), &["not-a-git-command"])
                .await
                .unwrap_err()
                .is::<NotGitRepository>()
        );
        let other = tempfile::tempdir().unwrap();
        std::fs::write(other.path().join(".git"), "broken gitfile").unwrap();
        assert!(
            !git(other.path(), &["rev-parse", "--show-prefix"])
                .await
                .unwrap_err()
                .is::<NotGitRepository>()
        );
    }
    #[tokio::test]
    async fn explicit_references_resolve_without_expanding_project_access() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let file = outside.path().join("中文 file.txt");
        std::fs::write(&file, "reference only").unwrap();
        let reference_file = reference(root.path(), file.to_str().unwrap())
            .await
            .unwrap();
        assert_eq!(
            reference_file.path,
            file.canonicalize().unwrap().to_str().unwrap()
        );
        assert!(!reference_file.directory);
        assert!(
            reference(root.path(), outside.path().to_str().unwrap())
                .await
                .unwrap()
                .directory
        );
        std::fs::write(root.path().join("inside"), "text").unwrap();
        assert_eq!(
            reference(root.path(), root.path().join("inside").to_str().unwrap())
                .await
                .unwrap()
                .path,
            "inside"
        );
        assert_eq!(
            reference(root.path(), root.path().to_str().unwrap())
                .await
                .unwrap()
                .path,
            "."
        );
        std::os::unix::fs::symlink(&file, root.path().join("link")).unwrap();
        assert_eq!(
            reference(root.path(), root.path().join("link").to_str().unwrap())
                .await
                .unwrap()
                .path,
            reference_file.path
        );
        assert!(resolve(root.path(), "link").is_err());
        assert!(read(root.path(), &reference_file.path).await.is_err());
        assert!(list(root.path(), outside.path().to_str().unwrap()).is_err());
        for invalid in [
            "relative",
            "../escape",
            "/missing/latte-reference",
            "/nul\0path",
        ] {
            assert!(reference(root.path(), invalid).await.is_err());
        }
        assert!(
            reference(root.path(), &format!("/{}", "x".repeat(4096)))
                .await
                .is_err()
        );
        let socket = outside.path().join("socket");
        let _listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        assert!(
            reference(root.path(), socket.to_str().unwrap())
                .await
                .is_err()
        );
    }
    #[test]
    fn directory_picker_bounds_large_listings_and_rejects_files() {
        let root = tempfile::tempdir().unwrap();
        for i in 0..1001 {
            std::fs::create_dir(root.path().join(i.to_string())).unwrap();
        }
        let response = browse_directories(root.path().to_str()).unwrap();
        assert!(
            matches!(response, continue_protocol::Response::Directories { entries, truncated: true, .. } if entries.len() == 1000)
        );
        let file = root.path().join("file");
        std::fs::write(&file, "not a folder").unwrap();
        assert!(browse_directories(file.to_str()).is_err());
    }
    #[test]
    fn traversal_and_symlink_escape_are_denied() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join("escape")).unwrap();
        assert!(resolve(root.path(), "../x").is_err());
        assert!(resolve(root.path(), "/etc/passwd").is_err());
        assert!(resolve(root.path(), "escape").is_err());
        std::fs::write(root.path().join("ok"), "text").unwrap();
        assert!(resolve(root.path(), "ok").is_ok());
    }
    #[tokio::test]
    async fn changes_are_project_scoped_and_preserve_unusual_paths() {
        let root = tempfile::tempdir().unwrap();
        let run = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .args(args)
                .current_dir(root.path())
                .status()
                .unwrap();
            assert!(status.success());
        };
        run(&["init", "-q"]);
        run(&["config", "user.name", "Fixture"]);
        run(&["config", "user.email", "fixture@example.test"]);
        let sub = root.path().join("project");
        std::fs::create_dir(&sub).unwrap();
        std::fs::write(sub.join("existing.txt"), "original\n").unwrap();
        std::fs::write(sub.join("old.txt"), "rename me\n").unwrap();
        std::fs::write(root.path().join("outside.txt"), "outside\n").unwrap();
        run(&["add", "."]);
        run(&["commit", "-qm", "initial"]);
        std::fs::write(sub.join("existing.txt"), "staged\n").unwrap();
        run(&["add", "project/existing.txt"]);
        std::fs::write(sub.join("existing.txt"), "working\n").unwrap();
        run(&["mv", "project/old.txt", "project/renamed.txt"]);
        let unusual = "中文 space\nfile.txt";
        std::fs::write(sub.join(unusual), "untracked\n").unwrap();
        std::fs::write(root.path().join("outside.txt"), "changed\n").unwrap();
        std::fs::write(root.path().join("outside-new.txt"), "new\n").unwrap();
        let (entries, truncated) = changes(&sub).await.unwrap();
        assert!(!truncated);
        assert_eq!(entries.len(), 4);
        assert!(entries.iter().all(|entry| !entry.path.contains("outside") && !entry.path.starts_with("project/")));
        assert!(
            entries
                .iter()
                .any(|entry| entry.path == unusual && entry.section == ChangeSection::Untracked)
        );
        assert!(entries.iter().any(|entry| entry.path == "renamed.txt"
            && entry.previous_path.as_deref() == Some("old.txt")));
        assert!(
            change_diff(&sub, "existing.txt", ChangeSection::Staged)
                .await
                .unwrap()
                .0
                .contains("+staged")
        );
        assert!(
            change_diff(&sub, "existing.txt", ChangeSection::Unstaged)
                .await
                .unwrap()
                .0
                .contains("+working")
        );
        assert_eq!(
            change_diff(&sub, unusual, ChangeSection::Untracked)
                .await
                .unwrap()
                .0,
            "untracked\n"
        );
        assert!(!diff(&sub).await.unwrap().0.contains("outside"));
        for path in ["../outside.txt", "/etc/passwd", ":(top)*", ""] {
            // Magic syntax is a literal filename, never a pathspec escape.
            let result = change_diff(&sub, path, ChangeSection::Unstaged).await;
            if path.starts_with(':') {
                assert_eq!(result.unwrap().0, "");
            } else {
                assert!(result.is_err());
            }
        }
        std::os::unix::fs::symlink(root.path().join("outside.txt"), sub.join("link")).unwrap();
        assert!(
            change_diff(&sub, "link", ChangeSection::Untracked)
                .await
                .is_err()
        );
        std::fs::write(sub.join("binary"), [0, 1, 2]).unwrap();
        assert!(
            change_diff(&sub, "binary", ChangeSection::Untracked)
                .await
                .is_err()
        );
        std::fs::write(sub.join("large"), vec![b'a'; LIMIT + 10]).unwrap();
        assert!(
            change_diff(&sub, "large", ChangeSection::Untracked)
                .await
                .unwrap()
                .1
        );
    }

    #[tokio::test]
    async fn diff_never_leaks_protected_file_modified_between_listing_and_patch_render() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let state_dir = root.join(".latte/continue/data");
        let config_dir = root.join(".latte/continue/config");
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(&config_dir).unwrap();

        git(root, &["init"]).await.unwrap();
        git(root, &["config", "user.email", "test@latte.local"])
            .await
            .unwrap();
        git(root, &["config", "user.name", "Latte Test"])
            .await
            .unwrap();

        let public_file = root.join("README.md");
        let protected_cfg = config_dir.join("providers.json");
        let protected_lease = state_dir.join("lease.json");
        std::fs::write(&public_file, "initial public\n").unwrap();
        std::fs::write(&protected_cfg, "{\"token\":\"initial\"}\n").unwrap();
        std::fs::write(&protected_lease, "{\"lease\":\"initial\"}\n").unwrap();
        git(
            root,
            &[
                "add",
                "-f",
                "README.md",
                ".latte/continue/config/providers.json",
                ".latte/continue/data/lease.json",
            ],
        )
        .await
        .unwrap();
        git(root, &["commit", "-m", "seed"]).await.unwrap();

        // Phase 1 (`--name-status -z`) sees ONLY `README.md` modified (zero protected files dirty!).
        std::fs::write(&public_file, "updated public line\n").unwrap();

        let canonical_root = root.canonicalize().unwrap();
        let cfg_for_hook = protected_cfg.clone();
        let (unstaged_diff, _) = git_structured_filtered_diff_inner(
            root,
            &canonical_root,
            Some(&state_dir),
            false,
            move || {
                // Concurrently modify a tracked protected file AFTER Phase 1 listing and BEFORE Phase 2 diff!
                std::fs::write(
                    &cfg_for_hook,
                    "{\"token\":\"TOCTOU_UNSTAGED_SECRET_8812\"}\n",
                )
                .unwrap();
            },
        )
        .await
        .unwrap();

        assert!(
            unstaged_diff.contains("+updated public line"),
            "expected allowed public diff, got: {unstaged_diff}"
        );
        assert!(
            !unstaged_diff.contains("TOCTOU_UNSTAGED_SECRET_8812")
                && !unstaged_diff.contains("providers.json"),
            "protected file modified between Phase 1 and Phase 2 leaked into unstaged diff: {unstaged_diff}"
        );

        // Also verify staged (`--cached`) two-phase race where a tracked protected file is staged mid-flight.
        git(
            root,
            &["checkout", "--", ".latte/continue/config/providers.json"],
        )
        .await
        .unwrap();
        git(root, &["add", "README.md"]).await.unwrap();
        let root_for_hook = root.to_path_buf();
        let lease_for_hook = protected_lease.clone();
        let (staged_diff, _) = git_structured_filtered_diff_inner(
            root,
            &canonical_root,
            Some(&state_dir),
            true,
            move || {
                std::fs::write(
                    &lease_for_hook,
                    "{\"lease\":\"TOCTOU_STAGED_SECRET_9923\"}\n",
                )
                .unwrap();
                let status = std::process::Command::new("git")
                    .args(["add", "-f", ".latte/continue/data/lease.json"])
                    .current_dir(&root_for_hook)
                    .status()
                    .unwrap();
                assert!(status.success());
            },
        )
        .await
        .unwrap();

        assert!(staged_diff.contains("+updated public line"));
        assert!(
            !staged_diff.contains("TOCTOU_STAGED_SECRET_9923")
                && !staged_diff.contains("lease.json"),
            "protected file staged between Phase 1 and Phase 2 leaked into staged diff: {staged_diff}"
        );
    }
}
