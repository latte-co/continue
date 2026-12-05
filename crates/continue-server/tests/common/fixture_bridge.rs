//! Carry deterministic CLI overrides through bridge-triggered daemon upgrades.
use std::{
    ffi::OsStr,
    path::{Path, PathBuf},
};

pub fn prepare(directory: &Path, environment: &[(&str, &OsStr)], program: &Path) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let bridge = directory.join("fixture-bridge");
    if bridge.exists() {
        return bridge;
    }
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let agents = [
        ("CONTINUE_CLAUDE", "claude.py"),
        ("CONTINUE_TRAEX", "traex.py"),
        ("CONTINUE_CODEX", "codex.py"),
        ("CONTINUE_OPENCODE", "opencode.py"),
        ("CONTINUE_CURSOR", "cursor.py"),
    ];
    let defaults = agents
        .into_iter()
        .map(|(name, file)| {
            (
                name.to_owned(),
                fixtures.join(file).to_string_lossy().into_owned(),
            )
        })
        .chain([
            ("CONTINUE_AGENT_ENV".into(), "inherit".into()),
            (
                "CLAUDE_CONFIG_DIR".into(),
                directory
                    .join("claude-config")
                    .to_string_lossy()
                    .into_owned(),
            ),
        ]);
    let settings: std::collections::BTreeMap<_, _> = defaults
        .chain(
            environment
                .iter()
                .map(|(name, value)| (name.to_string(), value.to_string_lossy().into_owned())),
        )
        .collect();
    let exports = settings
        .iter()
        .map(|(name, value)| {
            assert!(
                !name.is_empty()
                    && !name.as_bytes()[0].is_ascii_digit()
                    && name
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            );
            format!("export {name}={}\n", quote(value))
        })
        .collect::<String>();
    std::fs::write(
        &bridge,
        format!(
            "#!/bin/sh\n{exports}exec {} \"$@\"\n",
            quote(program.to_str().unwrap())
        ),
    )
    .unwrap();
    std::fs::set_permissions(&bridge, std::fs::Permissions::from_mode(0o700)).unwrap();
    bridge
}

fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}
