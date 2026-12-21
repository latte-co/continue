//! Isolated host-managed workspace directories for project-less conversations and scheduled tasks.
//!
//! For the standard installation layout (`~/.latte/continue/data`), managed workspaces live at the
//! sibling directory `~/.latte/continue/workspaces/` so agent working directories, snapshots, and
//! file previews are strictly separated from `data/` (SQLite, sockets, snapshot objects) and
//! `config/` (App Provider credentials and SSH hosts). For custom `--state-dir <dir>` instances
//! (such as isolated tests), workspaces live under `<dir>/workspaces/`.
use anyhow::{Context, Result, bail};
use std::{
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

const WORKSPACES_DIR_NAME: &str = "workspaces";
const PROBE_DIR_NAME: &str = "_probe";
const SESSIONS_DIR_NAME: &str = "sessions";
const SCHEDULES_DIR_NAME: &str = "schedules";
const ASSISTANTS_DIR_NAME: &str = "assistants";

/// Resolve the managed workspaces root for a server `state_dir`.
pub fn root_for_state_dir(state_dir: &Path) -> Result<PathBuf> {
    let canonical = state_dir
        .canonicalize()
        .with_context(|| format!("无法定位状态目录：{}", state_dir.display()))?;
    let root = if canonical.file_name().is_some_and(|name| name == "data")
        && let Some(parent) = canonical.parent()
    {
        parent.join(WORKSPACES_DIR_NAME)
    } else {
        canonical.join(WORKSPACES_DIR_NAME)
    };
    ensure_private_dir(&root)?;
    Ok(root)
}

/// Ensure a clean, empty probe directory used for pre-session CLI discovery on project-less drafts.
pub fn probe_dir(state_dir: &Path) -> Result<PathBuf> {
    let root = root_for_state_dir(state_dir)?;
    let probe = root.join(PROBE_DIR_NAME);
    ensure_private_dir(&probe)?;
    Ok(probe)
}

/// Ensure an isolated workspace directory for one project-less general conversation.
pub fn session_dir(state_dir: &Path, session_id: &str) -> Result<PathBuf> {
    validate_component(session_id, "会话 ID")?;
    let root = root_for_state_dir(state_dir)?;
    let sessions = root.join(SESSIONS_DIR_NAME);
    ensure_private_dir(&sessions)?;
    let dir = sessions.join(session_id);
    ensure_private_dir(&dir)?;
    Ok(dir)
}

/// Return the expected path of a managed general session workspace without creating it.
pub fn session_dir_path(state_dir: &Path, session_id: &str) -> Result<PathBuf> {
    validate_component(session_id, "会话 ID")?;
    let canonical = state_dir
        .canonicalize()
        .with_context(|| format!("无法定位状态目录：{}", state_dir.display()))?;
    let root = if canonical.file_name().is_some_and(|name| name == "data")
        && let Some(parent) = canonical.parent()
    {
        parent.join(WORKSPACES_DIR_NAME)
    } else {
        canonical.join(WORKSPACES_DIR_NAME)
    };
    Ok(root.join(SESSIONS_DIR_NAME).join(session_id))
}

/// Permanently remove the isolated workspace directory for a deleted general conversation,
/// if it exists and is a regular non-symlink directory under `<workspaces>/sessions/`.
pub fn remove_session_dir(state_dir: &Path, session_id: &str) -> Result<bool> {
    validate_component(session_id, "会话 ID")?;
    let canonical = state_dir
        .canonicalize()
        .with_context(|| format!("无法定位状态目录：{}", state_dir.display()))?;
    let root = if canonical.file_name().is_some_and(|name| name == "data")
        && let Some(parent) = canonical.parent()
    {
        parent.join(WORKSPACES_DIR_NAME)
    } else {
        canonical.join(WORKSPACES_DIR_NAME)
    };
    let Ok(root_meta) = std::fs::symlink_metadata(&root) else {
        return Ok(false);
    };
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        bail!("托管工作区路径异常：{}", root.display());
    }
    let sessions = root.join(SESSIONS_DIR_NAME);
    let Ok(sessions_meta) = std::fs::symlink_metadata(&sessions) else {
        return Ok(false);
    };
    if sessions_meta.file_type().is_symlink() || !sessions_meta.is_dir() {
        bail!("托管工作区路径异常：{}", sessions.display());
    }
    let dir = sessions.join(session_id);
    let Ok(dir_meta) = std::fs::symlink_metadata(&dir) else {
        return Ok(false);
    };
    if dir_meta.file_type().is_symlink() {
        bail!("托管工作区路径不能是符号链接：{}", dir.display());
    }
    if !dir_meta.is_dir() {
        bail!("托管工作区路径被非目录文件占用：{}", dir.display());
    }
    std::fs::remove_dir_all(&dir)
        .with_context(|| format!("无法删除托管工作区目录：{}", dir.display()))?;
    Ok(true)
}

/// Ensure an isolated workspace directory for one project-less scheduled task.
pub fn schedule_dir(state_dir: &Path, task_id: &str) -> Result<PathBuf> {
    validate_component(task_id, "定时任务 ID")?;
    let root = root_for_state_dir(state_dir)?;
    let schedules = root.join(SCHEDULES_DIR_NAME);
    ensure_private_dir(&schedules)?;
    let dir = schedules.join(task_id);
    ensure_private_dir(&dir)?;
    Ok(dir)
}

/// Ensure an isolated memory workspace directory (`INSTRUCTIONS.md`, `MEMORY.md`, `notes/`) for an Assistant.
pub fn assistant_dir(
    state_dir: &Path,
    assistant_id: &str,
    initial_instructions: Option<&str>,
) -> Result<PathBuf> {
    validate_component(assistant_id, "助理 ID")?;
    let root = root_for_state_dir(state_dir)?;
    let assistants = root.join(ASSISTANTS_DIR_NAME);
    ensure_private_dir(&assistants)?;
    let dir = assistants.join(assistant_id);
    ensure_private_dir(&dir)?;
    let notes = dir.join("notes");
    ensure_private_dir(&notes)?;

    let instructions_path = dir.join("INSTRUCTIONS.md");
    if let Some(markdown) = initial_instructions {
        write_private_markdown(&instructions_path, markdown)?;
    } else if !instructions_path.exists() {
        write_private_markdown(
            &instructions_path,
            "# 助理职责与边界指令\n\n- 默认先提出可核对的任务计划，经用户确认后再派发执行会话。\n- 遵循各项目根目录下的 `AGENTS.md` 与测试门禁。\n",
        )?;
    }
    let memory_path = dir.join("MEMORY.md");
    if !memory_path.exists() {
        write_private_markdown(&memory_path, "# 长期项目记忆\n\n")?;
    }
    Ok(dir)
}

/// Ensure the daemon-private directory (`<state_dir>/assistants/<id>/`) used for V2+ `0600` credential leases.
pub fn assistant_private_state_dir(state_dir: &Path, assistant_id: &str) -> Result<PathBuf> {
    validate_component(assistant_id, "助理 ID")?;
    let canonical = state_dir
        .canonicalize()
        .with_context(|| format!("无法定位状态目录：{}", state_dir.display()))?;
    let base = canonical.join(ASSISTANTS_DIR_NAME);
    ensure_private_dir(&base)?;
    let dir = base.join(assistant_id);
    ensure_private_dir(&dir)?;
    Ok(dir)
}

fn write_private_markdown(path: &Path, content: &str) -> Result<()> {
    if let Ok(meta) = std::fs::symlink_metadata(path)
        && meta.file_type().is_symlink()
    {
        bail!("托管记忆文件不能是符号链接：{}", path.display());
    }
    std::fs::write(path, content)
        .with_context(|| format!("无法写入托管记忆文件：{}", path.display()))?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .with_context(|| format!("无法设置托管记忆文件权限：{}", path.display()))?;
    Ok(())
}

fn validate_component(value: &str, label: &str) -> Result<()> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        bail!("{label}包含无效路径字符");
    }
    Ok(())
}

fn ensure_private_dir(path: &Path) -> Result<()> {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            bail!("托管工作区路径不能是符号链接：{}", path.display());
        }
        if !meta.is_dir() {
            bail!("托管工作区路径被非目录文件占用：{}", path.display());
        }
    } else {
        std::fs::create_dir_all(path)
            .with_context(|| format!("无法创建托管工作区目录：{}", path.display()))?;
    }
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
        .with_context(|| format!("无法设置托管工作区目录权限：{}", path.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standard_data_state_dir_places_workspaces_as_sibling() {
        let tmp = tempfile::tempdir().unwrap();
        let data_dir = tmp.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let ws = root_for_state_dir(&data_dir).unwrap();
        assert_eq!(ws, tmp.path().canonicalize().unwrap().join("workspaces"));
        let sess = session_dir(&data_dir, "sess-1").unwrap();
        assert_eq!(sess, ws.join("sessions/sess-1"));
        let sched = schedule_dir(&data_dir, "task-1").unwrap();
        assert_eq!(sched, ws.join("schedules/task-1"));
        let probe = probe_dir(&data_dir).unwrap();
        assert_eq!(probe, ws.join("_probe"));
    }

    #[test]
    fn custom_state_dir_keeps_workspaces_contained_and_rejects_traversal() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = root_for_state_dir(tmp.path()).unwrap();
        assert_eq!(ws, tmp.path().canonicalize().unwrap().join("workspaces"));
        assert!(session_dir(tmp.path(), "../escape").is_err());
        assert!(schedule_dir(tmp.path(), "a/b").is_err());
        assert!(session_dir(tmp.path(), "").is_err());
    }

    #[test]
    fn symlink_workspace_directory_is_rejected() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), tmp.path().join("workspaces")).unwrap();
        assert!(root_for_state_dir(tmp.path()).is_err());
    }
}
