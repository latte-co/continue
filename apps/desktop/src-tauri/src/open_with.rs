use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OpenWithKind {
    Default,
    Editor,
    Terminal,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct OpenWithApp {
    pub id: String,
    pub label: String,
    pub kind: OpenWithKind,
}

struct AppCandidate {
    id: &'static str,
    label: &'static str,
    kind: OpenWithKind,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    macos_bundles: &'static [&'static str],
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    unix_bins: &'static [&'static str],
}

const DEFAULT_APP_ID: &str = "default";

const APP_CATALOG: &[AppCandidate] = &[
    // Editors
    AppCandidate {
        id: "vscode",
        label: "VS Code",
        kind: OpenWithKind::Editor,
        macos_bundles: &["Visual Studio Code.app"],
        unix_bins: &["code"],
    },
    AppCandidate {
        id: "vscode-insiders",
        label: "VS Code Insiders",
        kind: OpenWithKind::Editor,
        macos_bundles: &["Visual Studio Code - Insiders.app"],
        unix_bins: &["code-insiders"],
    },
    AppCandidate {
        id: "cursor",
        label: "Cursor",
        kind: OpenWithKind::Editor,
        macos_bundles: &["Cursor.app"],
        unix_bins: &["cursor"],
    },
    AppCandidate {
        id: "zed",
        label: "Zed",
        kind: OpenWithKind::Editor,
        macos_bundles: &["Zed.app"],
        unix_bins: &["zed", "zeditor"],
    },
    AppCandidate {
        id: "windsurf",
        label: "Windsurf",
        kind: OpenWithKind::Editor,
        macos_bundles: &["Windsurf.app"],
        unix_bins: &["windsurf"],
    },
    AppCandidate {
        id: "trae",
        label: "Trae",
        kind: OpenWithKind::Editor,
        macos_bundles: &["Trae.app"],
        unix_bins: &["trae"],
    },
    AppCandidate {
        id: "sublime",
        label: "Sublime Text",
        kind: OpenWithKind::Editor,
        macos_bundles: &["Sublime Text.app"],
        unix_bins: &["subl"],
    },
    AppCandidate {
        id: "xcode",
        label: "Xcode",
        kind: OpenWithKind::Editor,
        macos_bundles: &["Xcode.app"],
        unix_bins: &[],
    },
    AppCandidate {
        id: "webstorm",
        label: "WebStorm",
        kind: OpenWithKind::Editor,
        macos_bundles: &["WebStorm.app"],
        unix_bins: &["webstorm"],
    },
    AppCandidate {
        id: "intellij",
        label: "IntelliJ IDEA",
        kind: OpenWithKind::Editor,
        macos_bundles: &["IntelliJ IDEA.app", "IntelliJ IDEA CE.app"],
        unix_bins: &["idea"],
    },
    AppCandidate {
        id: "pycharm",
        label: "PyCharm",
        kind: OpenWithKind::Editor,
        macos_bundles: &["PyCharm.app", "PyCharm CE.app"],
        unix_bins: &["pycharm"],
    },
    AppCandidate {
        id: "goland",
        label: "GoLand",
        kind: OpenWithKind::Editor,
        macos_bundles: &["GoLand.app"],
        unix_bins: &["goland"],
    },
    AppCandidate {
        id: "rustrover",
        label: "RustRover",
        kind: OpenWithKind::Editor,
        macos_bundles: &["RustRover.app"],
        unix_bins: &["rustrover"],
    },
    // Terminals
    AppCandidate {
        id: "terminal",
        label: "终端",
        kind: OpenWithKind::Terminal,
        macos_bundles: &["Terminal.app"],
        unix_bins: &[],
    },
    AppCandidate {
        id: "iterm2",
        label: "iTerm2",
        kind: OpenWithKind::Terminal,
        macos_bundles: &["iTerm.app"],
        unix_bins: &[],
    },
    AppCandidate {
        id: "ghostty",
        label: "Ghostty",
        kind: OpenWithKind::Terminal,
        macos_bundles: &["Ghostty.app"],
        unix_bins: &["ghostty"],
    },
    AppCandidate {
        id: "warp",
        label: "Warp",
        kind: OpenWithKind::Terminal,
        macos_bundles: &["Warp.app"],
        unix_bins: &["warp-terminal"],
    },
    AppCandidate {
        id: "kitty",
        label: "Kitty",
        kind: OpenWithKind::Terminal,
        macos_bundles: &["kitty.app"],
        unix_bins: &["kitty"],
    },
    AppCandidate {
        id: "wezterm",
        label: "WezTerm",
        kind: OpenWithKind::Terminal,
        macos_bundles: &["WezTerm.app"],
        unix_bins: &["wezterm"],
    },
    AppCandidate {
        id: "alacritty",
        label: "Alacritty",
        kind: OpenWithKind::Terminal,
        macos_bundles: &["Alacritty.app"],
        unix_bins: &["alacritty"],
    },
];

fn default_app() -> OpenWithApp {
    OpenWithApp {
        id: DEFAULT_APP_ID.to_string(),
        label: "默认应用".to_string(),
        kind: OpenWithKind::Default,
    }
}

fn catalog_entry(app_id: &str) -> Option<&'static AppCandidate> {
    APP_CATALOG.iter().find(|entry| entry.id == app_id)
}

#[cfg(target_os = "macos")]
fn macos_app_roots(home: Option<&Path>) -> Vec<PathBuf> {
    let mut roots = vec![PathBuf::from("/Applications")];
    if let Some(home) = home {
        roots.push(home.join("Applications"));
        // JetBrains Toolbox places generated app bundles under ~/Applications/JetBrains Toolbox.
        roots.push(home.join("Applications").join("JetBrains Toolbox"));
    }
    roots.push(PathBuf::from("/System/Applications"));
    roots.push(PathBuf::from("/System/Applications/Utilities"));
    roots
}

#[cfg(any(target_os = "macos", test))]
fn find_macos_bundle(candidate: &AppCandidate, roots: &[PathBuf]) -> Option<PathBuf> {
    for bundle in candidate.macos_bundles {
        for root in roots {
            let path = root.join(bundle);
            if path.is_dir() {
                return Some(path);
            }
        }
    }
    None
}

#[cfg(not(target_os = "macos"))]
fn unix_path_dirs() -> Vec<PathBuf> {
    std::env::var_os("PATH")
        .map(|raw| std::env::split_paths(&raw).collect())
        .unwrap_or_default()
}

#[cfg(any(not(target_os = "macos"), test))]
fn find_unix_binary(candidate: &AppCandidate, path_dirs: &[PathBuf]) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    for bin in candidate.unix_bins {
        for dir in path_dirs {
            let path = dir.join(bin);
            if let Ok(meta) = path.metadata()
                && meta.is_file()
                && (meta.permissions().mode() & 0o111) != 0
            {
                return Some(path);
            }
        }
    }
    None
}

#[cfg(any(target_os = "macos", test))]
fn discover_macos_apps(roots: &[PathBuf]) -> Vec<OpenWithApp> {
    let mut apps = vec![default_app()];
    for candidate in APP_CATALOG {
        if find_macos_bundle(candidate, roots).is_some() {
            apps.push(OpenWithApp {
                id: candidate.id.to_string(),
                label: candidate.label.to_string(),
                kind: candidate.kind,
            });
        }
    }
    apps
}

#[cfg(any(not(target_os = "macos"), test))]
fn discover_unix_apps(path_dirs: &[PathBuf]) -> Vec<OpenWithApp> {
    let mut apps = vec![default_app()];
    for candidate in APP_CATALOG {
        if find_unix_binary(candidate, path_dirs).is_some() {
            apps.push(OpenWithApp {
                id: candidate.id.to_string(),
                label: candidate.label.to_string(),
                kind: candidate.kind,
            });
        }
    }
    apps
}

/// Resolve the path passed to an external application. Terminals open a file's
/// containing directory instead of attempting to execute the file itself.
fn resolve_launch_target(path: &Path, kind: OpenWithKind) -> Result<PathBuf, String> {
    if kind == OpenWithKind::Terminal && !path.is_dir() {
        return path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .map(Path::to_path_buf)
            .ok_or_else(|| "无法确定文件所在目录".to_string());
    }
    Ok(path.to_path_buf())
}

/// Discover installed local applications available for the file "Open With" menu.
#[tauri::command]
pub(crate) async fn list_open_with_apps() -> Vec<OpenWithApp> {
    #[cfg(target_os = "macos")]
    {
        let home = crate::reveal_home().ok();
        let roots = macos_app_roots(home.as_deref());
        discover_macos_apps(&roots)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let path_dirs = unix_path_dirs();
        discover_unix_apps(&path_dirs)
    }
}

/// Open one local path with a validated application from the Open With catalog.
#[tauri::command]
pub(crate) async fn open_path_with(path: String, app_id: String) -> Result<(), String> {
    if app_id == DEFAULT_APP_ID {
        return crate::open_path(path).await;
    }
    let candidate = catalog_entry(&app_id).ok_or_else(|| "不支持的打开方式".to_string())?;
    let target = crate::local_target(&path)?;
    let launch_target = resolve_launch_target(&target, candidate.kind)?;

    #[cfg(target_os = "macos")]
    {
        let home = crate::reveal_home().ok();
        let roots = macos_app_roots(home.as_deref());
        let bundle = find_macos_bundle(candidate, &roots)
            .ok_or_else(|| format!("未找到 {}，请安装后重试", candidate.label))?;
        let mut command = tokio::process::Command::new("/usr/bin/open");
        command.arg("-a").arg(&bundle).arg(&launch_target);
        crate::run_bounded(command, &format!("无法使用 {} 打开该路径", candidate.label)).await
    }

    #[cfg(not(target_os = "macos"))]
    {
        let path_dirs = unix_path_dirs();
        let binary = find_unix_binary(candidate, &path_dirs)
            .ok_or_else(|| format!("未找到 {}，请安装后重试", candidate.label))?;
        let mut command = std::process::Command::new(&binary);
        match candidate.id {
            "kitty" => {
                command.arg("--directory").arg(&launch_target);
            }
            "alacritty" => {
                command.arg("--working-directory").arg(&launch_target);
            }
            "wezterm" => {
                command.arg("start").arg("--cwd").arg(&launch_target);
            }
            "ghostty" => {
                let mut arg = std::ffi::OsString::from("--working-directory=");
                arg.push(&launch_target);
                command.arg(arg);
            }
            _ => {
                command.arg(&launch_target);
            }
        }
        // Long-lived GUI editors and terminals stay alive after launch, so spawn
        // detached with null stdio instead of waiting for exit with a kill timeout.
        command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|_| format!("无法使用 {} 打开该路径", candidate.label))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "continue-open-with-{name}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    #[test]
    fn discovers_only_installed_macos_bundles_in_catalog_order() {
        let root = temp_dir("macos");
        let system_apps = root.join("system");
        let user_apps = root.join("user");
        fs::create_dir_all(system_apps.join("Terminal.app")).unwrap();
        fs::create_dir_all(user_apps.join("Cursor.app")).unwrap();
        fs::create_dir_all(user_apps.join("Visual Studio Code.app")).unwrap();
        fs::create_dir_all(user_apps.join("iTerm.app")).unwrap();
        // A regular file named like a bundle must not match.
        fs::write(user_apps.join("Zed.app"), b"not a bundle").unwrap();

        let apps = discover_macos_apps(&[system_apps, user_apps]);
        let ids: Vec<&str> = apps.iter().map(|app| app.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["default", "vscode", "cursor", "terminal", "iterm2"]
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn discovers_only_executable_unix_binaries() {
        let root = temp_dir("unix");
        let code = root.join("code");
        fs::write(&code, b"#!/bin/sh\n").unwrap();
        fs::set_permissions(&code, fs::Permissions::from_mode(0o755)).unwrap();

        // Non-executable file must be ignored.
        let cursor = root.join("cursor");
        fs::write(&cursor, b"#!/bin/sh\n").unwrap();
        fs::set_permissions(&cursor, fs::Permissions::from_mode(0o644)).unwrap();

        let apps = discover_unix_apps(std::slice::from_ref(&root));
        let ids: Vec<&str> = apps.iter().map(|app| app.id.as_str()).collect();
        assert_eq!(ids, vec!["default", "vscode"]);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolves_parent_directory_when_opening_file_in_terminal() {
        let root = temp_dir("terminal-target");
        let subdir = root.join("docs");
        fs::create_dir_all(&subdir).unwrap();
        let file = subdir.join("book-reader.pdf");
        fs::write(&file, b"%PDF-1.7").unwrap();

        assert_eq!(
            resolve_launch_target(&file, OpenWithKind::Terminal).unwrap(),
            subdir
        );
        assert_eq!(
            resolve_launch_target(&subdir, OpenWithKind::Terminal).unwrap(),
            subdir
        );
        assert_eq!(
            resolve_launch_target(&file, OpenWithKind::Editor).unwrap(),
            file
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_unknown_app_ids() {
        assert!(catalog_entry("vscode").is_some());
        assert!(catalog_entry("default").is_none());
        assert!(catalog_entry("arbitrary;rm -rf /").is_none());
        assert!(catalog_entry("/Applications/Safari.app").is_none());
    }
}
