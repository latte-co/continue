//! Built-in context connectors and out-of-tree pluggable connector sandbox
//! (`command` discrete-`argv`, `stdio` NDJSON, and read-only `mcp` bridge) with
//! non-blocking Split-Flow authentication and mandatory `Redactor` sanitization.
use crate::{
    context_docs::{
        build_project_context_config, make_project_doc_uri, parse_project_doc_uri,
        project_matches_uri_selector, reconcile_project_docs, resolve_effective_doc_rules,
        resolve_unique_project_by_selector,
    },
    context_store::{
        BUILTIN_DOCS_ID, BUILTIN_NOTES_ID, BUILTIN_PEERS_ID, BUILTIN_TURNS_ID, ContextStore,
        MAX_STORED_BODY_BYTES, UpsertContextRecord, canonical_path_fingerprint,
        derive_repo_key_and_common_git_dir, now_epoch_secs, sha256_hex, slugify_segment,
    },
    context_toml::{
        MAX_RESOLVE_URL_BYTES, extract_template_captures, is_safe_capture_value,
        match_url_and_expand, parse_toml, substitute_template, validate_url_pattern,
    },
    redaction::Redactor,
};
use anyhow::{Context, Result, bail};
use continue_protocol::{
    ConnectorAuthAction, ConnectorOrigin, ConnectorRuntimeKind, ConnectorSandboxSummary,
    ConnectorStatusKind, ConnectorSummary, ConnectorTestResult, ConnectorUrlRule,
    ContextItemDetail, ContextItemSummary, ContextPeerGrantCaller, ContextPeerLink,
    ContextScopeKind, ContextSectionSummary, ContextTrustTier, EnvironmentContextConfig, Project,
    ProjectContextConfig,
};
use futures_util::StreamExt;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    os::unix::fs::MetadataExt,
    path::{Component, Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::codec::{FramedRead, LinesCodec};

const DEFAULT_TIMEOUT_MS: u64 = 15_000;
const MIN_TIMEOUT_MS: u64 = 100;
const MAX_TIMEOUT_MS: u64 = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ALLOWED_OUTPUT_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct LoadedPluginConnector {
    pub id: String,
    pub name: String,
    pub description: String,
    pub runtime: ConnectorRuntimeKind,
    pub capabilities: Vec<String>,
    pub default_enabled: bool,
    pub trust_tier: ContextTrustTier,
    pub plugin_dir: PathBuf,
    pub manifest_path: PathBuf,
    pub binary: Option<String>,
    pub allow_env: Vec<String>,
    pub fixed_env: BTreeMap<String, String>,
    pub timeout_ms: u64,
    pub max_output_bytes: u64,
    pub max_concurrency: u32,
    pub match_urls: Vec<ConnectorUrlRule>,
    pub health_argv: Option<Vec<String>>,
    pub resolve_argv: Option<Vec<String>>,
    pub search_argv: Option<Vec<String>>,
    pub sync_argv: Option<Vec<String>>,
    pub stdio_argv: Option<Vec<String>>,
    pub mcp_argv: Option<Vec<String>>,
    pub mcp_resolve_tool: Option<String>,
    pub mcp_search_tool: Option<String>,
    pub mcp_sync_tool: Option<String>,
}

#[derive(Debug)]
enum PluginOutcome {
    OkJson(serde_json::Value),
    SplitFlowAuth {
        status: ConnectorStatusKind,
        message: String,
        action: ConnectorAuthAction,
    },
}

/// Resolve the connector root directories for `state_dir`.
/// Production uses `~/.latte/continue/data` -> root `~/.latte/continue/{connectors,config}`.
/// Custom `--state-dir /path/to/dir` checks `/path/to/dir/{connectors,config}` first, and
/// also `/path/to/connectors` only when `state_dir` is named `data`.
pub fn connector_roots(state_dir: &Path) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut plugin_dirs = vec![state_dir.join("connectors")];
    let mut config_files = vec![state_dir.join("config/connectors.toml")];
    if state_dir.file_name().and_then(|s| s.to_str()) == Some("data")
        && let Some(parent) = state_dir.parent()
    {
        plugin_dirs.push(parent.join("connectors"));
        config_files.push(parent.join("config/connectors.toml"));
    }
    (plugin_dirs, config_files)
}

fn load_user_connectors_toml_overrides(config_files: &[PathBuf]) -> BTreeMap<String, bool> {
    let mut map = BTreeMap::new();
    for path in config_files {
        let Ok(meta) = std::fs::symlink_metadata(path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 128 * 1024 {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(path) else {
            continue;
        };
        let Ok(doc) = parse_toml(&raw) else {
            continue;
        };
        if let Some(conns) = doc.get("connectors").and_then(|v| v.as_table()) {
            for (cid, val) in conns {
                if let Some(enabled) = val
                    .as_table()
                    .and_then(|t| t.get("enabled"))
                    .and_then(|v| v.as_bool())
                {
                    map.insert(cid.clone(), enabled);
                } else if let Some(enabled) = val.as_bool() {
                    map.insert(cid.clone(), enabled);
                }
            }
        }
    }
    map
}

/// Discover and validate all out-of-tree plugin manifests under `~/.latte/continue/connectors/`.
pub fn discover_plugin_connectors(state_dir: &Path) -> (Vec<LoadedPluginConnector>, Vec<String>) {
    let (roots, config_files) = connector_roots(state_dir);
    let toml_enabled_overrides = load_user_connectors_toml_overrides(&config_files);
    let current_uid = nix::unistd::geteuid().as_raw();
    let mut seen_ids = BTreeSet::new();
    let mut plugins = Vec::new();
    let mut warnings = Vec::new();

    for root in roots {
        let Ok(root_meta) = std::fs::symlink_metadata(&root) else {
            continue;
        };
        if root_meta.file_type().is_symlink() {
            warnings.push(format!("已跳过符号链接连接器目录：{}", root.display()));
            continue;
        }
        if !root_meta.is_dir() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        let mut subdirs: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|e| e.path())).collect();
        subdirs.sort();

        for dir in subdirs {
            let Ok(dir_meta) = std::fs::symlink_metadata(&dir) else {
                continue;
            };
            if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
                continue;
            }
            if dir_meta.uid() != current_uid {
                warnings.push(format!(
                    "已拒绝非当前用户所有的连接器目录：{}",
                    dir.display()
                ));
                continue;
            }
            let manifest_path = dir.join("connector.toml");
            let Ok(man_meta) = std::fs::symlink_metadata(&manifest_path) else {
                continue;
            };
            if man_meta.file_type().is_symlink() || !man_meta.is_file() {
                warnings.push(format!(
                    "已拒绝符号链接或非常规清单：{}",
                    manifest_path.display()
                ));
                continue;
            }
            if man_meta.uid() != current_uid {
                warnings.push(format!(
                    "已拒绝非当前用户所有的连接器清单：{}",
                    manifest_path.display()
                ));
                continue;
            }
            match parse_plugin_manifest(&dir, &manifest_path, &toml_enabled_overrides) {
                Ok(plugin) => {
                    if seen_ids.insert(plugin.id.clone()) {
                        plugins.push(plugin);
                    }
                }
                Err(err) => {
                    warnings.push(format!(
                        "连接器清单解析失败（{}）：{err:#}",
                        manifest_path.display()
                    ));
                }
            }
        }
    }
    (plugins, warnings)
}

fn parse_plugin_manifest(
    plugin_dir: &Path,
    manifest_path: &Path,
    toml_enabled_overrides: &BTreeMap<String, bool>,
) -> Result<LoadedPluginConnector> {
    let raw = std::fs::read_to_string(manifest_path)?;
    let doc = parse_toml(&raw)?;
    let conn = doc
        .get("connector")
        .and_then(|v| v.as_table())
        .context("missing `[connector]` section")?;

    let id = conn
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|id| {
            !id.is_empty()
                && !id.starts_with("builtin:")
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
        .context("invalid or missing `connector.id`")?
        .to_owned();

    let name = conn
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or(&id)
        .trim()
        .to_owned();
    let description = conn
        .get("description")
        .and_then(|v| v.as_str())
        .unwrap_or("树外可插拔上下文连接器")
        .trim()
        .to_owned();

    let runtime = match conn
        .get("runtime")
        .and_then(|v| v.as_str())
        .unwrap_or("command")
    {
        "command" => ConnectorRuntimeKind::Command,
        "stdio" => ConnectorRuntimeKind::Stdio,
        "mcp" => ConnectorRuntimeKind::Mcp,
        other => bail!("unsupported `connector.runtime = {other:?}`"),
    };

    let capabilities = conn
        .get("capabilities")
        .and_then(|v| v.as_string_vec())
        .unwrap_or_else(|| vec!["health".to_owned(), "resolve".to_owned()]);

    let trust_tier = match conn.get("trust").and_then(|v| v.as_str()) {
        Some("external-verified" | "external_verified") => ContextTrustTier::ExternalVerified,
        Some("external-untrusted" | "external_untrusted") => ContextTrustTier::ExternalUntrusted,
        _ => {
            if id.contains("mail") || id.contains("group") || id.contains("chat") {
                ContextTrustTier::ExternalUntrusted
            } else {
                ContextTrustTier::ExternalVerified
            }
        }
    };

    let default_enabled = toml_enabled_overrides
        .get(&id)
        .copied()
        .or_else(|| conn.get("enabled").and_then(|v| v.as_bool()))
        .unwrap_or(true);

    let sandbox = doc.get("sandbox").and_then(|v| v.as_table());
    let binary = sandbox
        .and_then(|s| s.get("binary"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let allow_env = sandbox
        .and_then(|s| s.get("allow_env"))
        .and_then(|v| v.as_string_vec())
        .unwrap_or_else(|| vec!["HOME".to_owned(), "PATH".to_owned(), "USER".to_owned()]);
    let mut fixed_env = BTreeMap::new();
    if let Some(ft) = sandbox
        .and_then(|s| s.get("fixed_env"))
        .and_then(|v| v.as_table())
    {
        for (k, v) in ft {
            if let Some(sv) = v.as_str() {
                fixed_env.insert(k.clone(), sv.to_owned());
            }
        }
    }
    let timeout_ms = sandbox
        .and_then(|s| s.get("timeout_ms"))
        .and_then(|v| v.as_u64())
        .unwrap_or(DEFAULT_TIMEOUT_MS)
        .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    let max_output_bytes = sandbox
        .and_then(|s| s.get("max_output_bytes"))
        .and_then(|v| v.as_u64())
        .unwrap_or(DEFAULT_MAX_OUTPUT_BYTES)
        .clamp(4096, MAX_ALLOWED_OUTPUT_BYTES);
    let max_concurrency = sandbox
        .and_then(|s| s.get("max_concurrency"))
        .and_then(|v| v.as_u64())
        .unwrap_or(2)
        .clamp(1, 8) as u32;

    let mut match_urls = Vec::new();
    if let Some(arr) = doc.get("match_urls").and_then(|v| v.as_array()) {
        for entry in arr.iter().take(32) {
            if let Some(t) = entry.as_table()
                && let (Some(pat), Some(target)) = (
                    t.get("pattern").and_then(|v| v.as_str()),
                    t.get("target_uri").and_then(|v| v.as_str()),
                )
            {
                validate_url_pattern(pat).map_err(anyhow::Error::msg)?;
                match_urls.push(ConnectorUrlRule {
                    pattern: pat.to_owned(),
                    target_uri: target.to_owned(),
                });
            }
        }
    }

    let commands = doc.get("commands").and_then(|v| v.as_table());
    let cmd_argv = |sub: &str| -> Option<Vec<String>> {
        commands?
            .get(sub)?
            .as_table()?
            .get("argv")?
            .as_string_vec()
            .filter(|v| !v.is_empty())
    };
    let stdio_argv = doc
        .get("stdio")
        .and_then(|v| v.as_table())
        .and_then(|t| t.get("argv"))
        .and_then(|v| v.as_string_vec())
        .filter(|v| !v.is_empty());
    let mcp_table = doc.get("mcp").and_then(|v| v.as_table());
    let mcp_argv = mcp_table
        .and_then(|t| t.get("argv"))
        .and_then(|v| v.as_string_vec())
        .filter(|v| !v.is_empty());
    let mcp_resolve_tool = mcp_table
        .and_then(|t| t.get("resolve_tool"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let mcp_search_tool = mcp_table
        .and_then(|t| t.get("search_tool"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let mcp_sync_tool = mcp_table
        .and_then(|t| t.get("sync_tool"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);

    validate_mcp_readonly_tool(mcp_resolve_tool.as_deref())?;
    validate_mcp_readonly_tool(mcp_search_tool.as_deref())?;
    validate_mcp_readonly_tool(mcp_sync_tool.as_deref())?;

    let health_argv = cmd_argv("health");
    let resolve_argv = cmd_argv("resolve");
    let search_argv = cmd_argv("search");
    let sync_argv = cmd_argv("sync");

    if runtime == ConnectorRuntimeKind::Command {
        if capabilities.iter().any(|c| c == "search") && search_argv.is_none() {
            bail!(
                "command connector `{id}` declares `search` capability without `[commands.search].argv`"
            );
        }
        if capabilities.iter().any(|c| c == "sync") && sync_argv.is_none() {
            bail!(
                "command connector `{id}` declares `sync` capability without `[commands.sync].argv`"
            );
        }
    } else if runtime == ConnectorRuntimeKind::Mcp
        && capabilities.iter().any(|c| c == "search")
        && mcp_search_tool.is_none()
    {
        bail!("MCP connector `{id}` declares `search` capability without `mcp.search_tool`");
    }

    Ok(LoadedPluginConnector {
        id,
        name,
        description,
        runtime,
        capabilities,
        default_enabled,
        trust_tier,
        plugin_dir: plugin_dir
            .canonicalize()
            .unwrap_or_else(|_| plugin_dir.to_path_buf()),
        manifest_path: manifest_path.to_path_buf(),
        binary,
        allow_env,
        fixed_env,
        timeout_ms,
        max_output_bytes,
        max_concurrency,
        match_urls,
        health_argv,
        resolve_argv,
        search_argv,
        sync_argv,
        stdio_argv,
        mcp_argv,
        mcp_resolve_tool,
        mcp_search_tool,
        mcp_sync_tool,
    })
}

fn validate_mcp_readonly_tool(tool: Option<&str>) -> Result<()> {
    let Some(name) = tool else {
        return Ok(());
    };
    let lower = name.to_ascii_lowercase();
    for forbidden in [
        "write", "delete", "remove", "send", "reply", "create", "update", "mutate", "exec", "run",
    ] {
        if lower.contains(forbidden) {
            bail!("MCP connector tool `{name}` violates read-only capability guard");
        }
    }
    Ok(())
}

type ConnectorSemaphoreKey = (PathBuf, String);
type ConnectorSemaphoreMap = HashMap<ConnectorSemaphoreKey, (u32, Arc<tokio::sync::Semaphore>)>;

static CONNECTOR_SEMAPHORES: OnceLock<Mutex<ConnectorSemaphoreMap>> = OnceLock::new();

async fn acquire_connector_permit(
    plugin: &LoadedPluginConnector,
) -> Result<tokio::sync::OwnedSemaphorePermit> {
    let cap = plugin.max_concurrency.clamp(1, 8);
    let sem = {
        let map_lock = CONNECTOR_SEMAPHORES.get_or_init(|| Mutex::new(HashMap::new()));
        let mut guard = map_lock
            .lock()
            .map_err(|_| anyhow::anyhow!("connector semaphore map poisoned"))?;
        let key = (plugin.plugin_dir.clone(), plugin.id.clone());
        match guard.get(&key) {
            Some((existing_cap, existing_sem)) if *existing_cap == cap => existing_sem.clone(),
            _ => {
                let created = Arc::new(tokio::sync::Semaphore::new(cap as usize));
                guard.insert(key, (cap, created.clone()));
                created
            }
        }
    };
    tokio::time::timeout(
        Duration::from_millis(plugin.timeout_ms),
        sem.acquire_owned(),
    )
    .await
    .map_err(|_| anyhow::anyhow!("连接器并发队列等待超时（max_concurrency={cap}）"))?
    .map_err(|_| anyhow::anyhow!("connector concurrency semaphore closed"))
}

fn resolve_plugin_executable(plugin_dir: &Path, raw_prog: &str) -> Result<PathBuf> {
    if raw_prog.contains('/') {
        if Path::new(raw_prog).is_absolute() {
            let meta = std::fs::symlink_metadata(raw_prog)
                .with_context(|| format!("connector binary not found: {raw_prog}"))?;
            if meta.is_dir() {
                bail!("connector binary cannot be a directory: {raw_prog}");
            }
            return Ok(PathBuf::from(raw_prog));
        }
        let canon_plugin_dir = plugin_dir
            .canonicalize()
            .with_context(|| format!("invalid plugin directory: {}", plugin_dir.display()))?;
        let euid = nix::unistd::geteuid().as_raw();
        let mut cur = canon_plugin_dir.clone();
        for comp in Path::new(raw_prog).components() {
            match comp {
                Component::CurDir => {}
                Component::Normal(seg) => {
                    cur.push(seg);
                    let meta = std::fs::symlink_metadata(&cur).with_context(|| {
                        format!("connector binary path missing: {}", cur.display())
                    })?;
                    if meta.file_type().is_symlink() {
                        bail!(
                            "relative connector binary path inside plugin directory cannot traverse symlinks: {}",
                            cur.display()
                        );
                    }
                    if meta.uid() != euid {
                        bail!(
                            "relative connector binary path `{}` is owned by uid {} (expected {euid})",
                            cur.display(),
                            meta.uid()
                        );
                    }
                    if (meta.mode() & 0o022) != 0 {
                        bail!(
                            "relative connector binary path `{}` cannot be group- or world-writable",
                            cur.display()
                        );
                    }
                }
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    bail!("relative connector binary `{raw_prog}` cannot escape plugin directory");
                }
            }
        }
        let canon = cur.canonicalize()?;
        if !canon.starts_with(&canon_plugin_dir) {
            bail!("relative connector binary escapes plugin directory");
        }
        if canon.is_dir() {
            bail!(
                "relative connector binary cannot be a directory: {}",
                canon.display()
            );
        }
        Ok(canon)
    } else {
        Ok(PathBuf::from(raw_prog))
    }
}

fn build_sandboxed_command(
    plugin: &LoadedPluginConnector,
    argv: &[String],
    stdin_piped: bool,
) -> Result<tokio::process::Command> {
    let Some((prog, rest)) = argv.split_first() else {
        bail!("empty connector argv");
    };
    let exe = resolve_plugin_executable(&plugin.plugin_dir, prog)?;
    let mut cmd = tokio::process::Command::new(exe);
    cmd.args(rest)
        .current_dir(&plugin.plugin_dir)
        .env_clear()
        .stdin(if stdin_piped {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    for key in &plugin.allow_env {
        if let Some(val) = std::env::var_os(key) {
            cmd.env(key, val);
        }
    }
    for (k, v) in &plugin.fixed_env {
        cmd.env(k, v);
    }
    Ok(cmd)
}

async fn run_command_runtime(
    plugin: &LoadedPluginConnector,
    argv_template: &[String],
    vars: &BTreeMap<String, String>,
) -> Result<PluginOutcome> {
    let _permit = acquire_connector_permit(plugin).await?;
    for (k, v) in vars {
        if v.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n') {
            bail!("invalid_connector_argument: 连接器模板参数 `{k}` 包含非法控制字符");
        }
    }
    let Some((prog_slot, arg_slots)) = argv_template.split_first() else {
        bail!("empty connector argv");
    };
    if prog_slot.contains('{') || prog_slot.contains('}') {
        bail!("connector executable slot `argv[0]` must be a literal path, not a template");
    }
    let mut argv = Vec::with_capacity(argv_template.len());
    argv.push(prog_slot.clone());
    let mut saw_end_of_options = false;
    for slot in arg_slots {
        if slot == "--" {
            saw_end_of_options = true;
            argv.push(slot.clone());
            continue;
        }
        let has_placeholder = slot.contains('{');
        let substituted = substitute_template(slot, vars)
            .with_context(|| format!("missing template variable in argv slot `{slot}`"))?;
        if has_placeholder
            && !slot.starts_with('-')
            && !saw_end_of_options
            && substituted.starts_with('-')
        {
            bail!(
                "invalid_connector_argument: 位置参数 `{slot}` 拒绝以 `-` 开头的值以防止命令行选项注入（请在 `argv` 模板中前置 `\"--\"`）"
            );
        }
        argv.push(substituted);
    }
    let mut cmd = build_sandboxed_command(plugin, &argv, false)?;
    let mut child = cmd
        .spawn()
        .with_context(|| format!("无法启动连接器命令 `{}`", argv[0]))?;

    let mut stdout = child.stdout.take().context("missing connector stdout")?;
    let mut stderr = child.stderr.take().context("missing connector stderr")?;
    let max_bytes = plugin.max_output_bytes;

    let read_fut = async {
        let mut out_buf = Vec::new();
        let mut err_buf = Vec::new();
        let mut out_take = (&mut stdout).take(max_bytes + 1);
        let mut err_take = (&mut stderr).take(64 * 1024);
        let (r1, r2) = tokio::join!(
            out_take.read_to_end(&mut out_buf),
            err_take.read_to_end(&mut err_buf),
        );
        r1?;
        r2?;
        let status = child.wait().await?;
        Ok::<_, std::io::Error>((status, out_buf, err_buf))
    };

    let (status, out_buf, err_buf) =
        tokio::time::timeout(Duration::from_millis(plugin.timeout_ms), read_fut)
            .await
            .map_err(|_| anyhow::anyhow!("连接器执行超时（>{} ms）", plugin.timeout_ms))??;

    if (out_buf.len() as u64) > max_bytes {
        bail!("连接器输出超过上限（>{max_bytes} bytes）");
    }

    let stdout_str = String::from_utf8_lossy(&out_buf);
    let stderr_str = String::from_utf8_lossy(&err_buf);
    interpret_plugin_output(status.success(), &stdout_str, &stderr_str)
}

async fn run_stdio_runtime(
    plugin: &LoadedPluginConnector,
    request_json: &serde_json::Value,
) -> Result<PluginOutcome> {
    let _permit = acquire_connector_permit(plugin).await?;
    let argv = plugin
        .stdio_argv
        .as_deref()
        .context("stdio connector missing `[stdio].argv`")?;
    let mut cmd = build_sandboxed_command(plugin, argv, true)?;
    let mut child = cmd
        .spawn()
        .with_context(|| format!("无法启动 stdio 连接器 `{}`", argv[0]))?;

    let mut stdin = child.stdin.take().context("missing stdio stdin")?;
    let mut stdout = child.stdout.take().context("missing stdio stdout")?;
    let mut stderr = child.stderr.take().context("missing stdio stderr")?;
    let mut payload = serde_json::to_vec(request_json)?;
    payload.push(b'\n');
    let max_bytes = plugin.max_output_bytes;

    let io_fut = async {
        stdin.write_all(&payload).await?;
        drop(stdin);
        let mut out_buf = Vec::new();
        let mut err_buf = Vec::new();
        let mut out_take = (&mut stdout).take(max_bytes + 1);
        let mut err_take = (&mut stderr).take(64 * 1024);
        let (r1, r2) = tokio::join!(
            out_take.read_to_end(&mut out_buf),
            err_take.read_to_end(&mut err_buf),
        );
        r1?;
        r2?;
        let status = child.wait().await?;
        Ok::<_, std::io::Error>((status, out_buf, err_buf))
    };

    let (status, out_buf, err_buf) =
        tokio::time::timeout(Duration::from_millis(plugin.timeout_ms), io_fut)
            .await
            .map_err(|_| anyhow::anyhow!("stdio 连接器执行超时（>{} ms）", plugin.timeout_ms))??;

    if (out_buf.len() as u64) > max_bytes {
        bail!("stdio 连接器输出超过上限（>{max_bytes} bytes）");
    }
    let stdout_str = String::from_utf8_lossy(&out_buf);
    let first_line = stdout_str
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    let stderr_str = String::from_utf8_lossy(&err_buf);
    interpret_plugin_output(status.success(), first_line, &stderr_str)
}

async fn run_mcp_runtime(
    plugin: &LoadedPluginConnector,
    op: &str,
    params: &serde_json::Value,
) -> Result<PluginOutcome> {
    let _permit = acquire_connector_permit(plugin).await?;
    let argv = plugin
        .mcp_argv
        .as_deref()
        .context("mcp connector missing `[mcp].argv`")?;
    let mut cmd = build_sandboxed_command(plugin, argv, true)?;
    let mut child = cmd
        .spawn()
        .with_context(|| format!("无法启动 MCP 连接器 `{}`", argv[0]))?;

    let mut stdin = child.stdin.take().context("missing mcp stdin")?;
    let stdout = child.stdout.take().context("missing mcp stdout")?;
    let mut stderr = child.stderr.take().context("missing mcp stderr")?;
    let max_line = usize::try_from(plugin.max_output_bytes)
        .unwrap_or(2 * 1024 * 1024)
        .clamp(4096, 2 * 1024 * 1024);
    let mut lines = FramedRead::new(
        stdout.take(plugin.max_output_bytes.saturating_mul(2) + 1),
        LinesCodec::new_with_max_length(max_line),
    );
    let stderr_drain = tokio::spawn(async move {
        let mut buf = Vec::new();
        let _ = (&mut stderr).take(32 * 1024).read_to_end(&mut buf).await;
        buf
    });

    let exchange = async {
        let init_req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "continue-context", "version": "0.1.0" }
            }
        });
        stdin.write_all(format!("{init_req}\n").as_bytes()).await?;
        let init_line = lines
            .next()
            .await
            .context("MCP server closed before initialize reply")?
            .map_err(|e| anyhow::anyhow!("MCP initialize frame exceeds limit or invalid: {e}"))?;
        if init_line.len() as u64 > plugin.max_output_bytes {
            bail!("MCP initialize frame exceeds max_output_bytes");
        }

        let notify = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        });
        stdin.write_all(format!("{notify}\n").as_bytes()).await?;

        let rpc = match op {
            "health" => serde_json::json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "resources/list",
                "params": {}
            }),
            "resolve" => {
                if let Some(tool) = &plugin.mcp_resolve_tool {
                    serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "tools/call",
                        "params": { "name": tool, "arguments": params }
                    })
                } else {
                    serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "resources/read",
                        "params": { "uri": params.get("url").or_else(|| params.get("uri")).cloned().unwrap_or(serde_json::Value::Null) }
                    })
                }
            }
            "search" => {
                let tool = plugin
                    .mcp_search_tool
                    .as_deref()
                    .context("MCP connector does not declare `mcp.search_tool`")?;
                serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": { "name": tool, "arguments": params }
                })
            }
            "sync" => {
                if let Some(tool) = &plugin.mcp_sync_tool {
                    serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "tools/call",
                        "params": { "name": tool, "arguments": params }
                    })
                } else {
                    serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "resources/list",
                        "params": {}
                    })
                }
            }
            _ => bail!("unsupported MCP op `{op}`"),
        };
        stdin.write_all(format!("{rpc}\n").as_bytes()).await?;
        stdin.flush().await?;
        drop(stdin);

        let mut frames = 0usize;
        while let Some(frame) = lines.next().await {
            frames += 1;
            if frames > 64 {
                bail!("MCP server emitted too many intermediate notifications");
            }
            let line = frame
                .map_err(|e| anyhow::anyhow!("MCP response frame exceeds max_output_bytes: {e}"))?;
            if line.len() as u64 > plugin.max_output_bytes {
                bail!("MCP response frame exceeds max_output_bytes");
            }
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&line)
                && val.get("id").and_then(|v| v.as_i64()) == Some(2)
            {
                if let Some(err) = val.get("error") {
                    bail!("MCP error: {}", err);
                }
                return Ok(val.get("result").cloned().unwrap_or(val));
            }
        }
        bail!("MCP server exited without answering request")
    };

    let result = tokio::time::timeout(Duration::from_millis(plugin.timeout_ms), exchange)
        .await
        .map_err(|_| anyhow::anyhow!("MCP 连接器超时（>{} ms）", plugin.timeout_ms));
    let _ = child.kill().await;
    let err_bytes = stderr_drain.await.unwrap_or_default();
    let stderr_str = String::from_utf8_lossy(&err_bytes);
    let val = result??;
    interpret_plugin_output(true, &serde_json::to_string(&val)?, &stderr_str)
}

fn interpret_plugin_output(
    exit_ok: bool,
    stdout_raw: &str,
    stderr_raw: &str,
) -> Result<PluginOutcome> {
    let trimmed = stdout_raw.trim();
    if let Ok(json) = serde_json::from_str::<serde_json::Value>(trimmed) {
        if let Some(outcome) = check_split_flow_auth(&json) {
            return Ok(outcome);
        }
        if exit_ok {
            return Ok(PluginOutcome::OkJson(json));
        }
        if let Some(msg) = json
            .get("message")
            .or_else(|| json.get("error"))
            .and_then(|v| v.as_str())
        {
            bail!("{msg}");
        }
    }
    if let Ok(err_json) = serde_json::from_str::<serde_json::Value>(stderr_raw.trim())
        && let Some(outcome) = check_split_flow_auth(&err_json)
    {
        return Ok(outcome);
    }
    if !exit_ok {
        let msg = if !stderr_raw.trim().is_empty() {
            stderr_raw.trim()
        } else if !trimmed.is_empty() {
            trimmed
        } else {
            "连接器子进程非零退出"
        };
        bail!("{}", msg.chars().take(400).collect::<String>());
    }
    Ok(PluginOutcome::OkJson(serde_json::json!({
        "body": trimmed
    })))
}

pub fn sanitize_auth_action_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    match parsed.scheme() {
        "https" => parsed.host_str().is_some().then(|| parsed.to_string()),
        "http" => matches!(
            parsed.host_str(),
            Some("localhost" | "127.0.0.1" | "::1" | "[::1]")
        )
        .then(|| parsed.to_string()),
        _ => None,
    }
}

fn check_split_flow_auth(json: &serde_json::Value) -> Option<PluginOutcome> {
    let code = json
        .get("error_code")
        .or_else(|| json.get("code"))
        .and_then(|v| v.as_str())?;
    let status = match code {
        "auth_required" | "unauthorized" | "token_expired" => ConnectorStatusKind::AuthRequired,
        "scope_missing" | "permission_violations" | "insufficient_scope" => {
            ConnectorStatusKind::ScopeMissing
        }
        _ => return None,
    };
    let action_obj = json.get("auth_action");
    let action = ConnectorAuthAction {
        url: action_obj
            .and_then(|a| a.get("url"))
            .and_then(|v| v.as_str())
            .and_then(sanitize_auth_action_url),
        qrcode_hint: action_obj
            .and_then(|a| a.get("qrcode_hint"))
            .and_then(|v| v.as_str())
            .map(str::to_owned),
        missing_scope: action_obj
            .and_then(|a| a.get("missing_scope"))
            .and_then(|v| v.as_str())
            .map(str::to_owned),
        verify_hint: action_obj
            .and_then(|a| a.get("verify_hint").or_else(|| a.get("verify_step")))
            .and_then(|v| v.as_str())
            .map(str::to_owned),
        command_hint: action_obj
            .and_then(|a| a.get("command_hint"))
            .and_then(|v| v.as_str())
            .map(str::to_owned),
    };
    let message = json
        .get("message")
        .and_then(|v| v.as_str())
        .unwrap_or(if status == ConnectorStatusKind::ScopeMissing {
            "连接器缺少所需权限域（Scope），请完成增量授权"
        } else {
            "连接器凭证未登录或已过期，请完成授权后重试"
        })
        .to_owned();
    Some(PluginOutcome::SplitFlowAuth {
        status,
        message,
        action,
    })
}

/// Build the unified catalog of built-in and out-of-tree connectors for the requested scope.
pub fn list_connector_summaries(
    store: &ContextStore,
    scope: ContextScopeKind,
    project: Option<&Project>,
) -> Result<(Vec<ConnectorSummary>, EnvironmentContextConfig, Vec<String>)> {
    let (plugins, warnings) = discover_plugin_connectors(store.state_dir());
    let global_counts = store.count_items_by_connector(true, None)?;

    let project_counts = if let Some(proj) = project {
        let (rk, _) = derive_repo_key_and_common_git_dir(Path::new(&proj.path));
        let mut sids = vec![proj.id.clone()];
        if let Some(k) = rk {
            sids.push(k);
        }
        store.count_items_by_connector(false, Some(&sids))?
    } else {
        store.count_items_by_connector(false, None)?
    };

    let mut plugin_summaries = Vec::new();
    let mut default_global_ids = vec![BUILTIN_NOTES_ID.to_owned()];

    for plugin in &plugins {
        let pref = store.get_connector_pref(&plugin.id)?;
        let enabled = pref
            .as_ref()
            .and_then(|p| p.enabled)
            .unwrap_or(plugin.default_enabled);
        if enabled {
            default_global_ids.push(plugin.id.clone());
        }
        let status = if !enabled {
            ConnectorStatusKind::Disabled
        } else {
            pref.as_ref()
                .and_then(|p| p.last_status)
                .filter(|st| *st != ConnectorStatusKind::Disabled)
                .unwrap_or(ConnectorStatusKind::Connected)
        };
        let auth_action = if matches!(
            status,
            ConnectorStatusKind::AuthRequired | ConnectorStatusKind::ScopeMissing
        ) {
            pref.as_ref().and_then(|p| p.auth_action.clone())
        } else {
            None
        };
        plugin_summaries.push(ConnectorSummary {
            id: plugin.id.clone(),
            name: plugin.name.clone(),
            description: plugin.description.clone(),
            origin: ConnectorOrigin::Plugin,
            runtime: plugin.runtime,
            scope: ContextScopeKind::Global,
            capabilities: plugin.capabilities.clone(),
            enabled,
            status,
            status_message: pref.and_then(|p| p.last_message),
            auth_action,
            item_count: global_counts.get(&plugin.id).copied().unwrap_or(0),
            match_urls: plugin.match_urls.clone(),
            manifest_path: Some(plugin.manifest_path.to_string_lossy().into_owned()),
            sandbox: Some(ConnectorSandboxSummary {
                binary: plugin.binary.clone(),
                allow_env: plugin.allow_env.clone(),
                timeout_ms: plugin.timeout_ms,
                max_output_bytes: plugin.max_output_bytes,
                max_concurrency: plugin.max_concurrency,
            }),
        });
    }

    let env_config = store.get_env_config()?.unwrap_or(EnvironmentContextConfig {
        default_global_connectors: default_global_ids,
    });

    let notes_pref = store.get_connector_pref(BUILTIN_NOTES_ID)?;
    let notes_enabled = notes_pref.and_then(|p| p.enabled).unwrap_or(true);
    let notes_count = if scope == ContextScopeKind::Global {
        global_counts.get(BUILTIN_NOTES_ID).copied().unwrap_or(0)
    } else {
        project_counts.get(BUILTIN_NOTES_ID).copied().unwrap_or(0)
    };

    let mut summaries = Vec::new();
    summaries.push(ConnectorSummary {
        id: BUILTIN_NOTES_ID.to_owned(),
        name: "自定义笔记".to_owned(),
        description: "跨项目工程规范、架构约束与自定义 Markdown 上下文卡片".to_owned(),
        origin: ConnectorOrigin::Builtin,
        runtime: ConnectorRuntimeKind::Builtin,
        scope: if scope == ContextScopeKind::Global {
            ContextScopeKind::Global
        } else {
            ContextScopeKind::Project
        },
        capabilities: vec!["read".into(), "search".into(), "write".into()],
        enabled: notes_enabled,
        status: if notes_enabled {
            ConnectorStatusKind::Connected
        } else {
            ConnectorStatusKind::Disabled
        },
        status_message: None,
        auth_action: None,
        item_count: notes_count,
        match_urls: Vec::new(),
        manifest_path: None,
        sandbox: None,
    });

    if scope != ContextScopeKind::Global {
        let peer_count = if let Some(proj) = project {
            store
                .list_peer_links(&proj.id, &proj.path, "", |_| None)
                .map(|v| v.len() as u32)
                .unwrap_or(0)
        } else {
            0
        };
        summaries.push(ConnectorSummary {
            id: BUILTIN_DOCS_ID.to_owned(),
            name: "项目文档".to_owned(),
            description: "自动追踪受监听仓库目录（.latte/context.toml 与 .gitignore 对账），按 H1-H3 章节切分".to_owned(),
            origin: ConnectorOrigin::Builtin,
            runtime: ConnectorRuntimeKind::Builtin,
            scope: ContextScopeKind::Project,
            capabilities: vec!["watch".into(), "read".into(), "search".into()],
            enabled: true,
            status: ConnectorStatusKind::Connected,
            status_message: None,
            auth_action: None,
            item_count: project_counts.get(BUILTIN_DOCS_ID).copied().unwrap_or(0),
            match_urls: Vec::new(),
            manifest_path: None,
            sandbox: None,
        });
        summaries.push(ConnectorSummary {
            id: BUILTIN_TURNS_ID.to_owned(),
            name: "对话与变更历史".to_owned(),
            description: "异步沉淀已完成对话结论与文件变更（同仓库多 Worktree 间自动共享）"
                .to_owned(),
            origin: ConnectorOrigin::Builtin,
            runtime: ConnectorRuntimeKind::Builtin,
            scope: ContextScopeKind::Project,
            capabilities: vec!["consolidate".into(), "read".into(), "search".into()],
            enabled: true,
            status: ConnectorStatusKind::Connected,
            status_message: None,
            auth_action: None,
            item_count: project_counts.get(BUILTIN_TURNS_ID).copied().unwrap_or(0),
            match_urls: Vec::new(),
            manifest_path: None,
            sandbox: None,
        });
        summaries.push(ConnectorSummary {
            id: BUILTIN_PEERS_ID.to_owned(),
            name: "跨项目关联".to_owned(),
            description: "绑定 canonical 路径指纹的跨项目 / 跨 SSH 主机只读关联边".to_owned(),
            origin: ConnectorOrigin::Builtin,
            runtime: ConnectorRuntimeKind::Builtin,
            scope: ContextScopeKind::Project,
            capabilities: vec!["federate".into(), "read".into(), "search".into()],
            enabled: true,
            status: ConnectorStatusKind::Connected,
            status_message: None,
            auth_action: None,
            item_count: peer_count,
            match_urls: Vec::new(),
            manifest_path: None,
            sandbox: None,
        });
    }

    summaries.extend(plugin_summaries);
    Ok((summaries, env_config, warnings))
}

/// Compute the set of Global connector IDs allowed inside `project_cfg` given `env_cfg` and global connectors.
/// Connectors not installed locally on an SSH host (because they live on the Desktop Hub) remain eligible
/// for cross-host reverse-bridge delegation unless explicitly disabled.
pub fn effective_project_global_connectors(
    connectors: &[ConnectorSummary],
    env_cfg: &EnvironmentContextConfig,
    project_cfg: &ProjectContextConfig,
) -> BTreeSet<String> {
    if project_cfg.path_changed_reauth_required {
        return BTreeSet::new();
    }
    let locally_disabled: BTreeSet<&str> = connectors
        .iter()
        .filter(|c| !c.enabled)
        .map(|c| c.id.as_str())
        .collect();

    let mut set: BTreeSet<String> = if project_cfg.inherit_env_defaults {
        env_cfg
            .default_global_connectors
            .iter()
            .filter(|id| !locally_disabled.contains(id.as_str()))
            .cloned()
            .collect()
    } else {
        BTreeSet::new()
    };
    for add in &project_cfg.enabled_global_connectors {
        if !locally_disabled.contains(add.as_str()) {
            set.insert(add.clone());
        }
    }
    for rem in &project_cfg.disabled_global_connectors {
        set.remove(rem);
    }
    set
}

pub struct UpsertUserNoteParams<'a> {
    pub host_id: &'a str,
    pub host_name: &'a str,
    pub scope: ContextScopeKind,
    pub project: Option<&'a Project>,
    pub note_id: Option<&'a str>,
    pub existing_uri: Option<&'a str>,
    pub title: &'a str,
    pub body: &'a str,
}

fn is_valid_note_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 128
        && !raw.starts_with('-')
        && !raw.ends_with('-')
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn generate_fresh_note_slug(
    store: &ContextStore,
    clean_title: &str,
    make_uri: impl Fn(&str) -> String,
) -> Result<(String, String)> {
    let base = slugify_segment(clean_title);
    for attempt in 0..8u8 {
        let short = &sha256_hex(
            format!(
                "{clean_title}:{}:{}:{attempt}",
                now_epoch_secs(),
                uuid::Uuid::new_v4()
            )
            .as_bytes(),
        )[..8];
        let candidate_id = format!("{base}-{short}");
        let candidate_uri = make_uri(&candidate_id);
        if store.get_item_ownership(&candidate_uri)?.is_none() {
            return Ok((candidate_uri, candidate_id));
        }
    }
    let fallback_id = format!("{base}-{}", uuid::Uuid::new_v4().simple());
    Ok((make_uri(&fallback_id), fallback_id))
}

/// Create or update a user-authored Markdown note in `global_context.db` or `context.db`.
pub fn upsert_user_note(
    store: &ContextStore,
    redactor: &Redactor,
    params: UpsertUserNoteParams<'_>,
) -> Result<ContextItemDetail> {
    let UpsertUserNoteParams {
        host_id,
        host_name,
        scope,
        project,
        note_id,
        existing_uri,
        title,
        body,
    } = params;
    let clean_title = crate::peer_sessions::redact_outbound_text(redactor, title.trim());
    if clean_title.is_empty() {
        bail!("笔记标题不能为空");
    }
    if body.len() > MAX_STORED_BODY_BYTES {
        bail!(
            "note_too_large: 笔记正文超过 256 KiB 上限（当前 {} 字节），请精简或拆分后保存",
            body.len()
        );
    }
    let clean_body = crate::peer_sessions::redact_outbound_text(redactor, body);
    if clean_body.len() > MAX_STORED_BODY_BYTES {
        bail!(
            "note_too_large: 笔记脱敏后正文超过 256 KiB 上限（当前 {} 字节），请精简或拆分后保存",
            clean_body.len()
        );
    }

    let trimmed_existing = existing_uri.map(str::trim).filter(|s| !s.is_empty());
    let resolve_explicit_note_id = || -> Option<String> {
        note_id.map(str::trim).filter(|s| !s.is_empty()).map(|raw| {
            if is_valid_note_id(raw) {
                raw.to_ascii_lowercase()
            } else {
                slugify_segment(raw)
            }
        })
    };

    let (uri, slug_id, scope_kind, scope_id, proj_id, proj_name, proj_path) = if scope
        == ContextScopeKind::Global
    {
        if let Some(ex) = trimmed_existing {
            let Some(raw_tail) = ex.strip_prefix("ctx://global/note/") else {
                bail!("invalid_note_scope: 不能将非全局笔记 `{ex}` 保存到全局作用域");
            };
            if !is_valid_note_id(raw_tail) {
                bail!("invalid_note_uri: 非法的全局笔记 URI `{ex}`");
            }
            let Some(owned) = store.get_item_ownership(ex)? else {
                bail!("note_not_found: 未找到待编辑的全局笔记 `{ex}`");
            };
            if owned.scope_kind != ContextScopeKind::Global
                || owned.connector_id != BUILTIN_NOTES_ID
                || owned.kind != "note"
                || !owned.editable
            {
                bail!("invalid_note_scope: 条目 `{ex}` 不是可编辑的全局自定义笔记");
            }
            (
                ex.to_owned(),
                raw_tail.to_owned(),
                ContextScopeKind::Global,
                "global".to_owned(),
                None,
                None,
                None,
            )
        } else {
            let (target_uri, target_id) = if let Some(explicit_id) = resolve_explicit_note_id() {
                let candidate_uri = format!("ctx://global/note/{explicit_id}");
                if let Some(owned) = store.get_item_ownership(&candidate_uri)?
                    && (owned.scope_kind != ContextScopeKind::Global
                        || owned.connector_id != BUILTIN_NOTES_ID
                        || owned.kind != "note"
                        || !owned.editable)
                {
                    bail!("invalid_note_scope: 条目 `{candidate_uri}` 不是可编辑的全局自定义笔记");
                }
                (candidate_uri, explicit_id)
            } else {
                generate_fresh_note_slug(store, &clean_title, |id| {
                    format!("ctx://global/note/{id}")
                })?
            };
            (
                target_uri,
                target_id,
                ContextScopeKind::Global,
                "global".to_owned(),
                None,
                None,
                None,
            )
        }
    } else {
        let proj = project.context("创建或编辑项目笔记需要指定目标项目")?;
        let pslug = format!(
            "{}-{}",
            slugify_segment(&proj.name),
            &proj.id[..proj.id.len().min(8)]
        );
        if let Some(ex) = trimmed_existing {
            let expected_prefix = format!("ctx://{host_id}/");
            let Some(after_host) = ex.strip_prefix(&expected_prefix) else {
                bail!(
                    "invalid_note_host: 原笔记 `{ex}` 不属于当前主机 `{host_id}`，已拒绝跨主机覆盖"
                );
            };
            let Some((ex_proj_sel, ex_tail)) = after_host.split_once("/note/") else {
                bail!("invalid_note_scope: 原条目 `{ex}` 不是项目级自定义笔记");
            };
            if !is_valid_note_id(ex_tail) {
                bail!("invalid_note_uri: 非法的项目笔记 URI `{ex}`");
            }
            let Some(owned) = store.get_item_ownership(ex)? else {
                if !project_matches_uri_selector(proj, ex_proj_sel) {
                    bail!(
                        "invalid_note_project: 原笔记 `{ex}` 不属于目标项目 `{}`，已拒绝跨项目覆盖",
                        proj.name
                    );
                }
                bail!("note_not_found: 未找到待编辑的项目笔记 `{ex}`");
            };
            if owned.scope_kind != ContextScopeKind::Project
                || owned.scope_id != proj.id
                || owned.connector_id != BUILTIN_NOTES_ID
                || owned.kind != "note"
                || !owned.editable
            {
                bail!(
                    "invalid_note_project: 原笔记 `{ex}` 不属于目标项目 `{}`，已拒绝跨项目覆盖",
                    proj.name
                );
            }
            (
                ex.to_owned(),
                ex_tail.to_owned(),
                ContextScopeKind::Project,
                proj.id.clone(),
                Some(proj.id.clone()),
                Some(proj.name.clone()),
                Some(proj.path.clone()),
            )
        } else {
            let (target_uri, target_id) = if let Some(explicit_id) = resolve_explicit_note_id() {
                let candidate_uri = format!("ctx://{host_id}/{pslug}/note/{explicit_id}");
                if let Some(owned) = store.get_item_ownership(&candidate_uri)?
                    && (owned.scope_kind != ContextScopeKind::Project
                        || owned.scope_id != proj.id
                        || owned.connector_id != BUILTIN_NOTES_ID
                        || owned.kind != "note"
                        || !owned.editable)
                {
                    bail!(
                        "invalid_note_project: 条目 `{candidate_uri}` 不属于目标项目 `{}` 的可编辑笔记",
                        proj.name
                    );
                }
                (candidate_uri, explicit_id)
            } else {
                generate_fresh_note_slug(store, &clean_title, |id| {
                    format!("ctx://{host_id}/{pslug}/note/{id}")
                })?
            };
            (
                target_uri,
                target_id,
                ContextScopeKind::Project,
                proj.id.clone(),
                Some(proj.id.clone()),
                Some(proj.name.clone()),
                Some(proj.path.clone()),
            )
        }
    };

    let summary_line = clean_body
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or(&clean_title)
        .trim_start_matches(['#', '-', '*', '>', ' ']);
    let summary: String = summary_line.chars().take(200).collect();

    store.upsert_item(&UpsertContextRecord {
        uri: uri.clone(),
        scope_kind,
        scope_id,
        connector_id: BUILTIN_NOTES_ID.to_owned(),
        connector_name: "自定义笔记".to_owned(),
        kind: "note".to_owned(),
        title: clean_title.chars().take(160).collect(),
        breadcrumb: if scope_kind == ContextScopeKind::Global {
            "全局自定义笔记".to_owned()
        } else {
            format!("{} · 项目笔记", proj_name.as_deref().unwrap_or("项目"))
        },
        summary,
        body: clean_body,
        sections: Vec::new(),
        symbols_and_paths: slug_id,
        related_uris: Vec::new(),
        rel_path: None,
        line_start: None,
        line_end: None,
        trust_tier: ContextTrustTier::UserAuthored,
        staleness_anchor: None,
        source_updated_at: now_epoch_secs(),
        origin_host_id: Some(host_id.to_owned()),
        origin_host_name: Some(host_name.to_owned()),
        origin_project_id: proj_id,
        origin_project_name: proj_name,
        origin_project_path: proj_path,
        editable: true,
        deletable: true,
    })?;

    store
        .read_item_detail_ext(&uri, None, None, true, host_id, None)?
        .context("failed reading newly saved note")
}

/// Resolve an external URL (or re-sync an existing `ctx://global/<connector>/...` URI) strictly
/// against enabled connectors' `[[match_urls]]` rules — never acting as an arbitrary HTTP proxy.
pub async fn resolve_external_url(
    store: &ContextStore,
    redactor: &Redactor,
    current_host_id: &str,
    url_or_uri: &str,
    explicit_connector_id: Option<&str>,
    allowed_global_connectors: Option<&BTreeSet<String>>,
) -> Result<ContextItemDetail> {
    let trimmed = url_or_uri.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_RESOLVE_URL_BYTES {
        bail!("待解析的链接为空或超出 2 KiB 安全上限");
    }

    let (plugins, _) = discover_plugin_connectors(store.state_dir());
    let mut matched_plugin: Option<(
        &LoadedPluginConnector,
        String,
        String,
        BTreeMap<String, String>,
    )> = None;

    for plugin in &plugins {
        if let Some(explicit) = explicit_connector_id.filter(|s| !s.is_empty())
            && plugin.id != explicit
        {
            continue;
        }
        let pref = store.get_connector_pref(&plugin.id)?;
        let enabled = pref
            .and_then(|p| p.enabled)
            .unwrap_or(plugin.default_enabled);
        if !enabled {
            continue;
        }
        if let Some(allowed) = allowed_global_connectors
            && !allowed.contains(&plugin.id)
        {
            continue;
        }

        if trimmed.starts_with(&format!("ctx://global/{}/", plugin.id)) {
            let mut vars = BTreeMap::new();
            let mut source_url = trimmed.to_owned();
            let stored_sym_opt = store.read_item_symbols_and_paths(trimmed).ok().flatten();
            let mut matched_rule = false;
            // 1. Recover original external URL and all regex capture groups stored at first resolve.
            if let Some(ref stored_sym) = stored_sym_opt {
                'outer: for token in stored_sym.split_whitespace() {
                    if token.starts_with("ctx://") {
                        continue;
                    }
                    for rule in &plugin.match_urls {
                        if let Some((expanded, caps)) =
                            match_url_and_expand(&rule.pattern, &rule.target_uri, token)
                            && expanded == trimmed
                        {
                            source_url = token.to_owned();
                            vars.extend(caps);
                            matched_rule = true;
                            break 'outer;
                        }
                    }
                }
            }
            // 2. Also reverse-match `target_uri` templates strictly enforcing `rule.pattern` regex constraints!
            for rule in &plugin.match_urls {
                if let Some(caps) =
                    extract_template_captures(Some(&rule.pattern), &rule.target_uri, trimmed)
                {
                    for (k, v) in caps {
                        vars.entry(k).or_insert(v);
                    }
                    matched_rule = true;
                    break;
                }
            }
            if !plugin.match_urls.is_empty() && !matched_rule && stored_sym_opt.is_none() {
                continue;
            }
            vars.insert("uri".to_owned(), trimmed.to_owned());
            vars.insert("url".to_owned(), source_url.clone());
            if !vars.contains_key("id")
                && let Some(tail) = trimmed.rsplit('/').next()
                && is_safe_capture_value(tail)
            {
                vars.insert("id".to_owned(), tail.to_owned());
            }
            matched_plugin = Some((plugin, trimmed.to_owned(), source_url, vars));
            break;
        }

        for rule in &plugin.match_urls {
            if let Some((target_uri, mut vars)) =
                match_url_and_expand(&rule.pattern, &rule.target_uri, trimmed)
            {
                vars.insert("url".to_owned(), trimmed.to_owned());
                vars.insert("uri".to_owned(), target_uri.clone());
                matched_plugin = Some((plugin, target_uri, trimmed.to_owned(), vars));
                break;
            }
        }
        if matched_plugin.is_some() {
            break;
        }
    }

    let Some((plugin, target_uri, effective_source_url, vars)) = matched_plugin else {
        bail!(
            "没有已启用且授权的连接器匹配该链接（仅支持匹配已启用连接器 `[[match_urls]]` 规则的外部资源）"
        );
    };

    let outcome = execute_plugin_resolve(plugin, &effective_source_url, &target_uri, &vars).await;
    match outcome {
        Ok(PluginOutcome::OkJson(json)) => {
            store.save_connector_status(&plugin.id, ConnectorStatusKind::Connected, None, None)?;
            let record = normalize_plugin_resolved_json(
                plugin,
                &target_uri,
                &effective_source_url,
                &json,
                redactor,
                current_host_id,
            );
            store.upsert_item(&record)?;
            store
                .read_item_detail(&record.uri, None, None, current_host_id, None)?
                .context("resolved item missing after upsert")
        }
        Ok(PluginOutcome::SplitFlowAuth {
            status,
            message,
            action,
        }) => {
            let redacted_msg = crate::peer_sessions::redact_outbound_text(redactor, &message);
            store.save_connector_status(&plugin.id, status, Some(&redacted_msg), Some(&action))?;
            bail!(
                "[{}] {}（请在「上下文 → 连接器」完成非阻塞授权）",
                plugin.name,
                redacted_msg
            );
        }
        Err(err) => {
            let redacted_err =
                crate::peer_sessions::redact_outbound_text(redactor, &format!("{err:#}"));
            store.save_connector_status(
                &plugin.id,
                ConnectorStatusKind::Error,
                Some(&redacted_err),
                None,
            )?;
            Err(anyhow::anyhow!("[{}] {redacted_err}", plugin.name))
        }
    }
}

async fn execute_plugin_resolve(
    plugin: &LoadedPluginConnector,
    raw_input: &str,
    target_uri: &str,
    vars: &BTreeMap<String, String>,
) -> Result<PluginOutcome> {
    match plugin.runtime {
        ConnectorRuntimeKind::Command => {
            let argv = plugin
                .resolve_argv
                .as_deref()
                .context("command connector missing `[commands.resolve].argv`")?;
            run_command_runtime(plugin, argv, vars).await
        }
        ConnectorRuntimeKind::Stdio => {
            let req = serde_json::json!({
                "op": "resolve",
                "url": raw_input,
                "uri": target_uri,
                "captures": vars,
            });
            run_stdio_runtime(plugin, &req).await
        }
        ConnectorRuntimeKind::Mcp => {
            let req = serde_json::json!({
                "url": raw_input,
                "uri": target_uri,
                "captures": vars,
            });
            run_mcp_runtime(plugin, "resolve", &req).await
        }
        ConnectorRuntimeKind::Builtin => bail!("built-in connectors do not run external resolve"),
    }
}

/// Run a non-blocking `health` check or `test --resolve <url>` diagnostic on a single connector.
pub async fn test_connector(
    store: &ContextStore,
    redactor: &Redactor,
    current_host_id: &str,
    connector_id: &str,
    resolve_target: Option<&str>,
) -> Result<ConnectorTestResult> {
    let started = Instant::now();
    if connector_id.starts_with("builtin:") {
        return Ok(ConnectorTestResult {
            connector_id: connector_id.to_owned(),
            ok: true,
            status: ConnectorStatusKind::Connected,
            message: "平台内置连接器就绪（本地 SQLite FTS5）".to_owned(),
            auth_action: None,
            resolved_item: None,
            elapsed_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(0),
        });
    }

    let (plugins, _) = discover_plugin_connectors(store.state_dir());
    let plugin = plugins
        .iter()
        .find(|p| p.id == connector_id)
        .with_context(|| format!("未找到连接器 `{connector_id}`"))?;

    if let Some(url) = resolve_target.map(str::trim).filter(|s| !s.is_empty()) {
        let mut vars = BTreeMap::new();
        let mut target_uri = format!(
            "ctx://global/{}/item/{}",
            plugin.id,
            &sha256_hex(url.as_bytes())[..10]
        );
        for rule in &plugin.match_urls {
            if let Some((expanded, caps)) =
                match_url_and_expand(&rule.pattern, &rule.target_uri, url)
            {
                target_uri = expanded;
                vars = caps;
                break;
            }
        }
        vars.insert("url".to_owned(), url.to_owned());
        vars.insert("uri".to_owned(), target_uri.clone());

        return match execute_plugin_resolve(plugin, url, &target_uri, &vars).await {
            Ok(PluginOutcome::OkJson(json)) => {
                store.save_connector_status(
                    &plugin.id,
                    ConnectorStatusKind::Connected,
                    Some("连接与解析验证通过"),
                    None,
                )?;
                let record = normalize_plugin_resolved_json(
                    plugin,
                    &target_uri,
                    url,
                    &json,
                    redactor,
                    current_host_id,
                );
                store.upsert_item(&record)?;
                let detail =
                    store.read_item_detail(&record.uri, None, None, current_host_id, None)?;
                Ok(ConnectorTestResult {
                    connector_id: plugin.id.clone(),
                    ok: true,
                    status: ConnectorStatusKind::Connected,
                    message: format!("已成功解析并脱敏入库：{}", record.uri),
                    auth_action: None,
                    resolved_item: detail,
                    elapsed_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(0),
                })
            }
            Ok(PluginOutcome::SplitFlowAuth {
                status,
                message,
                action,
            }) => {
                let msg = crate::peer_sessions::redact_outbound_text(redactor, &message);
                store.save_connector_status(&plugin.id, status, Some(&msg), Some(&action))?;
                Ok(ConnectorTestResult {
                    connector_id: plugin.id.clone(),
                    ok: false,
                    status,
                    message: msg,
                    auth_action: Some(action),
                    resolved_item: None,
                    elapsed_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(0),
                })
            }
            Err(err) => {
                let msg = crate::peer_sessions::redact_outbound_text(redactor, &format!("{err:#}"));
                store.save_connector_status(
                    &plugin.id,
                    ConnectorStatusKind::Error,
                    Some(&msg),
                    None,
                )?;
                Ok(ConnectorTestResult {
                    connector_id: plugin.id.clone(),
                    ok: false,
                    status: ConnectorStatusKind::Error,
                    message: msg,
                    auth_action: None,
                    resolved_item: None,
                    elapsed_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(0),
                })
            }
        };
    }

    // Run `health` probe (and validate declared `search` / `sync` command templates if present).
    for (cap_name, opt_argv) in [("search", &plugin.search_argv), ("sync", &plugin.sync_argv)] {
        if let Some(argv) = opt_argv
            && argv.first().is_none_or(|p| p.trim().is_empty())
        {
            bail!("connector `{}` has empty `{cap_name}` argv", plugin.id);
        }
    }
    let health_res = match plugin.runtime {
        ConnectorRuntimeKind::Command => {
            if let Some(argv) = &plugin.health_argv {
                run_command_runtime(plugin, argv, &BTreeMap::new()).await
            } else {
                Ok(PluginOutcome::OkJson(serde_json::json!({"ok": true})))
            }
        }
        ConnectorRuntimeKind::Stdio => {
            run_stdio_runtime(plugin, &serde_json::json!({ "op": "health" })).await
        }
        ConnectorRuntimeKind::Mcp => {
            run_mcp_runtime(plugin, "health", &serde_json::json!({})).await
        }
        ConnectorRuntimeKind::Builtin => Ok(PluginOutcome::OkJson(serde_json::json!({"ok": true}))),
    };

    let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(0);
    match health_res {
        Ok(PluginOutcome::OkJson(_)) => {
            store.save_connector_status(
                &plugin.id,
                ConnectorStatusKind::Connected,
                Some("健康检查通过"),
                None,
            )?;
            Ok(ConnectorTestResult {
                connector_id: plugin.id.clone(),
                ok: true,
                status: ConnectorStatusKind::Connected,
                message: "健康检查与鉴权状态正常".to_owned(),
                auth_action: None,
                resolved_item: None,
                elapsed_ms,
            })
        }
        Ok(PluginOutcome::SplitFlowAuth {
            status,
            message,
            action,
        }) => {
            let msg = crate::peer_sessions::redact_outbound_text(redactor, &message);
            store.save_connector_status(&plugin.id, status, Some(&msg), Some(&action))?;
            Ok(ConnectorTestResult {
                connector_id: plugin.id.clone(),
                ok: false,
                status,
                message: msg,
                auth_action: Some(action),
                resolved_item: None,
                elapsed_ms,
            })
        }
        Err(err) => {
            let msg = crate::peer_sessions::redact_outbound_text(redactor, &format!("{err:#}"));
            store.save_connector_status(
                &plugin.id,
                ConnectorStatusKind::Error,
                Some(&msg),
                None,
            )?;
            Ok(ConnectorTestResult {
                connector_id: plugin.id.clone(),
                ok: false,
                status: ConnectorStatusKind::Error,
                message: msg,
                auth_action: None,
                resolved_item: None,
                elapsed_ms,
            })
        }
    }
}

/// Execute `sync` across enabled out-of-tree plugins that declare `"sync"`, redacting and
/// upserting returned items into `global_context.db`.
pub async fn sync_global_plugins(
    store: &ContextStore,
    redactor: &Redactor,
    current_host_id: &str,
    filter_connector_id: Option<&str>,
) -> Result<Vec<String>> {
    let (plugins, mut warnings) = discover_plugin_connectors(store.state_dir());
    for plugin in &plugins {
        if let Some(target_cid) = filter_connector_id.filter(|s| !s.is_empty())
            && plugin.id != target_cid
        {
            continue;
        }
        let pref = store.get_connector_pref(&plugin.id)?;
        let enabled = pref
            .and_then(|p| p.enabled)
            .unwrap_or(plugin.default_enabled);
        if !enabled || !plugin.capabilities.iter().any(|c| c == "sync") {
            continue;
        }
        let outcome = match plugin.runtime {
            ConnectorRuntimeKind::Command => {
                let Some(argv) = plugin.sync_argv.as_deref() else {
                    continue;
                };
                run_command_runtime(plugin, argv, &BTreeMap::new()).await
            }
            ConnectorRuntimeKind::Stdio => {
                run_stdio_runtime(plugin, &serde_json::json!({ "op": "sync" })).await
            }
            ConnectorRuntimeKind::Mcp => {
                run_mcp_runtime(plugin, "sync", &serde_json::json!({})).await
            }
            ConnectorRuntimeKind::Builtin => continue,
        };
        match outcome {
            Ok(PluginOutcome::OkJson(json)) => {
                store.save_connector_status(
                    &plugin.id,
                    ConnectorStatusKind::Connected,
                    None,
                    None,
                )?;
                let _ = ingest_plugin_batch_json(store, plugin, &json, redactor, current_host_id)?;
            }
            Ok(PluginOutcome::SplitFlowAuth {
                status,
                message,
                action,
            }) => {
                let msg = crate::peer_sessions::redact_outbound_text(redactor, &message);
                store.save_connector_status(&plugin.id, status, Some(&msg), Some(&action))?;
                if filter_connector_id.is_some() {
                    bail!("[{}] {msg}", plugin.name);
                }
                warnings.push(format!("[{}] {msg}", plugin.name));
            }
            Err(err) => {
                let msg = crate::peer_sessions::redact_outbound_text(redactor, &format!("{err:#}"));
                store.save_connector_status(
                    &plugin.id,
                    ConnectorStatusKind::Error,
                    Some(&msg),
                    None,
                )?;
                if filter_connector_id.is_some() {
                    bail!("[{}] {msg}", plugin.name);
                }
                warnings.push(format!("[{}] {msg}", plugin.name));
            }
        }
    }
    Ok(warnings)
}

/// Execute live `search` on enabled, authorized out-of-tree plugins that declare `"search"`,
/// ingesting sanitized results into `global_context.db` and returning their summaries.
pub async fn search_global_plugins(
    store: &ContextStore,
    redactor: &Redactor,
    current_host_id: &str,
    query: &str,
    limit: usize,
    allowed_connectors: &BTreeSet<String>,
    connector_filter: Option<&str>,
) -> (Vec<ContextItemSummary>, Vec<String>) {
    let clean_query = query.trim();
    if clean_query.is_empty()
        || clean_query.len() > 512
        || clean_query.starts_with("ctx://")
        || clean_query
            .bytes()
            .any(|b| b == 0 || b == b'\r' || b == b'\n')
        || allowed_connectors.is_empty()
    {
        return (Vec::new(), Vec::new());
    }
    let (plugins, _) = discover_plugin_connectors(store.state_dir());
    let mut ingested = Vec::new();
    let mut warnings = Vec::new();
    let bounded_limit = limit.clamp(1, 32);

    for plugin in &plugins {
        if !allowed_connectors.contains(&plugin.id) {
            continue;
        }
        if let Some(cf) = connector_filter.filter(|s| !s.is_empty())
            && plugin.id != cf
        {
            continue;
        }
        let Ok(pref) = store.get_connector_pref(&plugin.id) else {
            continue;
        };
        let enabled = pref
            .and_then(|p| p.enabled)
            .unwrap_or(plugin.default_enabled);
        if !enabled || !plugin.capabilities.iter().any(|c| c == "search") {
            continue;
        }
        let outcome = match plugin.runtime {
            ConnectorRuntimeKind::Command => {
                let Some(argv) = plugin.search_argv.as_deref() else {
                    continue;
                };
                let mut vars = BTreeMap::new();
                vars.insert("query".to_owned(), clean_query.to_owned());
                vars.insert("limit".to_owned(), bounded_limit.to_string());
                run_command_runtime(plugin, argv, &vars).await
            }
            ConnectorRuntimeKind::Stdio => {
                run_stdio_runtime(
                    plugin,
                    &serde_json::json!({
                        "op": "search",
                        "query": clean_query,
                        "limit": bounded_limit,
                    }),
                )
                .await
            }
            ConnectorRuntimeKind::Mcp => {
                run_mcp_runtime(
                    plugin,
                    "search",
                    &serde_json::json!({
                        "query": clean_query,
                        "limit": bounded_limit,
                    }),
                )
                .await
            }
            ConnectorRuntimeKind::Builtin => continue,
        };
        match outcome {
            Ok(PluginOutcome::OkJson(json)) => {
                let _ = store.save_connector_status(
                    &plugin.id,
                    ConnectorStatusKind::Connected,
                    None,
                    None,
                );
                if let Ok(uris) =
                    ingest_plugin_batch_json(store, plugin, &json, redactor, current_host_id)
                {
                    for uri in uris {
                        if let Ok(Some(mut detail)) =
                            store.read_item_detail(&uri, None, None, current_host_id, None)
                        {
                            redact_item_summary(redactor, &mut detail.item);
                            ingested.push(detail.item);
                        }
                    }
                }
            }
            Ok(PluginOutcome::SplitFlowAuth {
                status,
                message,
                action,
            }) => {
                let msg = crate::peer_sessions::redact_outbound_text(redactor, &message);
                let _ = store.save_connector_status(&plugin.id, status, Some(&msg), Some(&action));
                warnings.push(format!("[{}] {msg}", plugin.name));
            }
            Err(err) => {
                let raw_err = format!("{err:#}");
                let msg = crate::peer_sessions::redact_outbound_text(redactor, &raw_err);
                if !raw_err.contains("invalid_connector_argument") {
                    let _ = store.save_connector_status(
                        &plugin.id,
                        ConnectorStatusKind::Error,
                        Some(&msg),
                        None,
                    );
                }
                warnings.push(format!("[{}] {msg}", plugin.name));
            }
        }
    }
    (ingested, warnings)
}

fn ingest_plugin_batch_json(
    store: &ContextStore,
    plugin: &LoadedPluginConnector,
    json: &serde_json::Value,
    redactor: &Redactor,
    current_host_id: &str,
) -> Result<Vec<String>> {
    let entries: Vec<&serde_json::Value> = if let Some(arr) = json.as_array() {
        arr.iter().take(64).collect()
    } else if let Some(arr) = json
        .get("items")
        .or_else(|| json.get("resources"))
        .and_then(|v| v.as_array())
    {
        arr.iter().take(64).collect()
    } else if json.get("item").is_some()
        || json.get("uri").is_some()
        || json.get("title").is_some()
        || json
            .get("body")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.trim().is_empty())
    {
        vec![json]
    } else {
        Vec::new()
    };

    let mut uris = Vec::with_capacity(entries.len());
    for (idx, entry) in entries.into_iter().enumerate() {
        let obj = entry.get("item").unwrap_or(entry);
        let raw_url = obj
            .get("url")
            .or_else(|| obj.get("source_url"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let mut fallback_uri = None;
        if !raw_url.is_empty() {
            for rule in &plugin.match_urls {
                if let Some((expanded, _)) =
                    match_url_and_expand(&rule.pattern, &rule.target_uri, raw_url)
                {
                    fallback_uri = Some(expanded);
                    break;
                }
            }
        }
        let target_uri = fallback_uri.unwrap_or_else(|| {
            let id_seed = obj
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| is_safe_capture_value(s))
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    let default_seed = format!("item-{idx}");
                    let seed = obj
                        .get("title")
                        .and_then(|v| v.as_str())
                        .unwrap_or(&default_seed);
                    format!(
                        "{}-{}",
                        slugify_segment(seed),
                        &sha256_hex(format!("{seed}:{idx}").as_bytes())[..6]
                    )
                });
            format!("ctx://global/{}/item/{id_seed}", plugin.id)
        });
        let source_url = if raw_url.is_empty() {
            target_uri.as_str()
        } else {
            raw_url
        };
        let record = normalize_plugin_resolved_json(
            plugin,
            &target_uri,
            source_url,
            obj,
            redactor,
            current_host_id,
        );
        store.upsert_item(&record)?;
        uris.push(record.uri);
    }
    Ok(uris)
}

fn normalize_plugin_resolved_json(
    plugin: &LoadedPluginConnector,
    target_uri: &str,
    source_url: &str,
    json: &serde_json::Value,
    redactor: &Redactor,
    current_host_id: &str,
) -> UpsertContextRecord {
    // Unwrap `{ item: {...} }` or first element of `{ items: [...] }` if returned in batch format.
    let obj = json
        .get("item")
        .or_else(|| {
            json.get("items")
                .and_then(|v| v.as_array())
                .and_then(|a| a.first())
        })
        .unwrap_or(json);

    let uri = obj
        .get("uri")
        .and_then(|v| v.as_str())
        .filter(|u| u.starts_with(&format!("ctx://global/{}/", plugin.id)))
        .unwrap_or(target_uri)
        .to_owned();

    let raw_title = obj
        .get("title")
        .or_else(|| obj.get("name"))
        .or_else(|| obj.get("subject"))
        .and_then(|v| v.as_str())
        .unwrap_or_else(|| uri.rsplit('/').next().unwrap_or(&plugin.name));
    let title = crate::peer_sessions::redact_outbound_text(redactor, raw_title);

    let raw_body = if let Some(b) = obj
        .get("body")
        .or_else(|| obj.get("markdown"))
        .or_else(|| obj.get("content"))
        .and_then(|v| v.as_str())
    {
        b.to_owned()
    } else {
        serde_json::to_string_pretty(obj).unwrap_or_else(|_| obj.to_string())
    };
    let denoised_body = denoise_domain_body(&plugin.id, &raw_body);
    let body = crate::peer_sessions::redact_outbound_text(redactor, &denoised_body);

    let raw_summary = obj
        .get("summary")
        .or_else(|| obj.get("description"))
        .and_then(|v| v.as_str())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            body.lines()
                .map(str::trim)
                .find(|l| !l.is_empty() && !l.starts_with('{'))
                .unwrap_or(&title)
                .chars()
                .take(200)
                .collect()
        });
    let summary = crate::peer_sessions::redact_outbound_text(redactor, &raw_summary);

    let breadcrumb = obj
        .get("breadcrumb")
        .and_then(|v| v.as_str())
        .map(|s| crate::peer_sessions::redact_outbound_text(redactor, s))
        .unwrap_or_else(|| format!("{} · {}", plugin.name, uri.rsplit('/').next().unwrap_or("")));

    let staleness_anchor = obj
        .get("revision")
        .or_else(|| obj.get("staleness_anchor"))
        .and_then(|v| v.as_str())
        .map(|s| crate::peer_sessions::redact_outbound_text(redactor, s));

    let related_uris = obj
        .get("related_uris")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| {
                    v.as_str()
                        .map(|s| crate::peer_sessions::redact_outbound_text(redactor, s))
                })
                .take(16)
                .collect()
        })
        .unwrap_or_default();

    let sections: Vec<ContextSectionSummary> = obj
        .get("sections")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();

    let trust_tier = match obj.get("trust").and_then(|v| v.as_str()) {
        Some("external-verified" | "external_verified") => ContextTrustTier::ExternalVerified,
        Some("external-untrusted" | "external_untrusted") => ContextTrustTier::ExternalUntrusted,
        _ => plugin.trust_tier,
    };

    UpsertContextRecord {
        uri,
        scope_kind: ContextScopeKind::Global,
        scope_id: "global".to_owned(),
        connector_id: plugin.id.clone(),
        connector_name: plugin.name.clone(),
        kind: obj
            .get("kind")
            .and_then(|v| v.as_str())
            .unwrap_or("external_slice")
            .to_owned(),
        title: title.chars().take(180).collect(),
        breadcrumb,
        summary: summary.chars().take(240).collect(),
        body,
        sections,
        symbols_and_paths: crate::peer_sessions::redact_outbound_text(redactor, source_url),
        related_uris,
        rel_path: None,
        line_start: None,
        line_end: None,
        trust_tier,
        staleness_anchor,
        source_updated_at: now_epoch_secs(),
        origin_host_id: Some(current_host_id.to_owned()),
        origin_host_name: None,
        origin_project_id: None,
        origin_project_name: None,
        origin_project_path: None,
        editable: false,
        deletable: true,
    }
}

/// Apply RFC §4.4 domain denoising bounds (e.g. first Fatal/Traceback window + last 80 lines on huge logs,
/// email `>` quote stripping) as a defense-in-depth safety net even for raw `--json` command outputs.
fn denoise_domain_body(connector_id: &str, raw: &str) -> String {
    let lines: Vec<&str> = raw.lines().collect();
    if connector_id.contains("mail") {
        let stripped: Vec<&str> = lines
            .into_iter()
            .filter(|line| !line.trim_start().starts_with('>'))
            .take(400)
            .collect();
        return stripped.join("\n");
    }
    if lines.len() <= 240 {
        return raw.to_owned();
    }
    if let Some(fatal_idx) = lines.iter().position(|l| {
        l.contains("Traceback")
            || l.contains("Fatal")
            || l.contains("FATAL")
            || l.contains("RuntimeError")
            || l.contains("CUDA out of memory")
            || l.contains("panic")
    }) {
        let win_end = (fatal_idx + 40).min(lines.len());
        let tail_start = lines.len().saturating_sub(80).max(win_end);
        let mut out = Vec::new();
        out.extend_from_slice(&lines[..fatal_idx.min(30)]);
        if fatal_idx > 30 {
            out.push("... [denoised intermediate log lines] ...");
        }
        out.extend_from_slice(&lines[fatal_idx..win_end]);
        if tail_start > win_end {
            out.push("... [denoised log tail gap] ...");
        }
        out.extend_from_slice(&lines[tail_start..]);
        return out.join("\n");
    }
    let mut out = Vec::new();
    out.extend_from_slice(&lines[..120]);
    out.push("... [truncated to bounded context slice; use --offset for further pages] ...");
    out.extend_from_slice(&lines[lines.len().saturating_sub(80)..]);
    out.join("\n")
}

pub fn redact_item_summary(redactor: &Redactor, item: &mut ContextItemSummary) {
    item.title = crate::peer_sessions::redact_outbound_text(redactor, &item.title);
    item.breadcrumb = crate::peer_sessions::redact_outbound_text(redactor, &item.breadcrumb);
    item.summary = crate::peer_sessions::redact_outbound_text(redactor, &item.summary);
}

pub fn redact_item_detail(
    redactor: &Redactor,
    detail: &mut ContextItemDetail,
    current_host_id: &str,
    current_target_label: Option<&str>,
) {
    redact_item_summary(redactor, &mut detail.item);
    detail.body = crate::peer_sessions::redact_outbound_text(redactor, &detail.body);
    detail.envelope = crate::context_toml::format_context_envelope(
        &crate::context_toml::EnvelopeProvenance {
            uri: &detail.item.uri,
            connector_id: &detail.item.connector_id,
            trust: detail.item.trust_tier,
            origin_host_id: detail.item.origin_host_id.as_deref(),
            origin_host_name: detail.item.origin_host_name.as_deref(),
            origin_project_name: detail.item.origin_project_name.as_deref(),
            origin_project_path: detail.item.origin_project_path.as_deref(),
            current_host_id,
            current_target_label,
        },
        &detail.body,
    );
}

/// Verify incoming cross-host `ContextPeerGrantCaller` against both the target host's
/// `inbound_peer_grants` table and the target project's live canonical directory fingerprint.
pub fn verify_target_peer_caller(
    store: &ContextStore,
    target_project: &Project,
    caller: &ContextPeerGrantCaller,
) -> Result<()> {
    if caller.origin_host_id.trim().is_empty() || caller.origin_project_id.trim().is_empty() {
        bail!("authorization_denied: 跨主机上下文访问缺少源项目身份");
    }
    if caller.authorized_target_project_id.as_deref() != Some(target_project.id.as_str()) {
        bail!(
            "authorization_denied: 桌面端未授权访问目标项目 `{}` ({})",
            target_project.name,
            target_project.id
        );
    }
    let Some(grant) = store.get_inbound_peer_grant(
        &target_project.id,
        &caller.origin_host_id,
        &caller.origin_project_id,
    )?
    else {
        bail!(
            "authorization_denied: 目标项目 `{}` 未授权源项目 `{}/{}` 跨主机读取",
            target_project.name,
            caller.origin_host_id,
            caller.origin_project_id
        );
    };
    if caller.origin_path_fingerprint.trim().is_empty()
        || grant.origin_path_fingerprint != caller.origin_path_fingerprint
    {
        bail!(
            "authorization_invalidated_path_changed: 源项目目录已变更，原有关联授权已失效，请在项目上下文中重新确认关联"
        );
    }
    let live_fp = canonical_path_fingerprint(&target_project.path);
    if grant.target_path_fingerprint != live_fp {
        bail!(
            "authorization_invalidated_path_changed: 目标项目 `{}` 目录已变更，原有关联授权已失效，请在项目上下文中重新确认关联",
            target_project.name
        );
    }
    if let Some(expected_fp) = caller
        .expected_target_path_fingerprint
        .as_deref()
        .filter(|s| !s.is_empty())
        && live_fp != expected_fp
    {
        bail!(
            "authorization_invalidated_path_changed: 目标项目 `{}` 目录已变更，原有关联授权已失效，请在项目上下文中重新确认关联",
            target_project.name
        );
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub enum GlobalReadFilter {
    /// Complete local allowlist (Desktop `"local"`, incoming `peer_caller`, projectless sessions,
    /// or isolated `!inherit_env_defaults` projects).
    Exact(BTreeSet<String>),
    /// Remote SSH project with `inherit_env_defaults == true`: locally disabled/excluded connectors
    /// and `disabled_global_connectors` fail closed immediately, while unknown Desktop-hosted plugin
    /// IDs return `Ok(None)` locally so Desktop `"local"` Hub authoritatively enforces its
    /// `default_global_connectors` (or offline session snapshot fallback).
    RemoteInheritDefaults { explicitly_denied: BTreeSet<String> },
}

impl GlobalReadFilter {
    pub fn allows_candidate(&self, connector_id: &str) -> bool {
        match self {
            Self::Exact(allowed) => allowed.contains(connector_id),
            Self::RemoteInheritDefaults { explicitly_denied } => {
                !explicitly_denied.contains(connector_id)
            }
        }
    }
}

pub struct ReadLocalContextParams<'a> {
    pub self_host_id: &'a str,
    pub self_host_name: &'a str,
    pub projects: &'a [Project],
    pub raw_uri: &'a str,
    pub explicit_section: Option<&'a str>,
    pub offset: Option<u32>,
    pub full_body: bool,
    pub current_target_label: Option<&'a str>,
    pub peer_caller: Option<&'a ContextPeerGrantCaller>,
    /// `None` = unrestricted Desktop UI read; `Some(None)` = projectless Agent session;
    /// `Some(Some(proj))` = Agent session bound to `proj` on `self_host_id`.
    pub session_bound_project: Option<Option<&'a Project>>,
    pub global_read_filter: Option<&'a GlobalReadFilter>,
}

fn verify_same_host_session_project_access(
    store: &ContextStore,
    self_host_id: &str,
    projects: &[Project],
    caller_opt: Option<&Project>,
    target_project: &Project,
    is_session_turn_uri: bool,
) -> Result<bool> {
    let Some(caller_proj) = caller_opt else {
        bail!("authorization_denied: 当前无项目会话无权读取项目级上下文");
    };
    if caller_proj.id == target_project.id {
        return Ok(false);
    }
    if is_session_turn_uri {
        let (rk_a, _) = derive_repo_key_and_common_git_dir(Path::new(&caller_proj.path));
        let (rk_b, _) = derive_repo_key_and_common_git_dir(Path::new(&target_project.path));
        if rk_a.is_some() && rk_a == rk_b {
            return Ok(false);
        }
    }
    let links =
        store.list_peer_links(&caller_proj.id, &caller_proj.path, self_host_id, |tpid| {
            projects
                .iter()
                .find(|p| p.id == tpid)
                .map(|p| p.path.clone())
        })?;
    if let Some(link) = links
        .into_iter()
        .find(|l| l.peer_host_id == self_host_id && l.peer_project_id == target_project.id)
    {
        if !link.valid {
            bail!(
                "{}",
                link.invalidation_reason.unwrap_or_else(|| {
                    "authorization_invalidated_path_changed: 关联项目目录已变更，请重新确认关联"
                        .to_owned()
                })
            );
        }
        return Ok(true);
    }
    bail!(
        "authorization_denied: 当前项目 `{}` 未关联同主机项目 `{}`，无法跨项目读取上下文",
        caller_proj.name,
        target_project.name
    )
}

/// Read any host-local or global `ctx://` item, enforcing the live `project_doc_manifests` gate
/// on `ctx://<host>/<project>/doc/<rel_path>` so newly `.gitignore`d files vanish immediately.
pub fn read_local_context_uri(
    store: &ContextStore,
    redactor: &Redactor,
    params: ReadLocalContextParams<'_>,
) -> Result<Option<ContextItemDetail>> {
    let ReadLocalContextParams {
        self_host_id,
        self_host_name,
        projects,
        raw_uri,
        explicit_section,
        offset,
        full_body,
        current_target_label,
        peer_caller,
        session_bound_project,
        global_read_filter,
    } = params;
    let allow_unsliced_full_body = full_body;
    let trimmed = raw_uri.trim();
    let (base_uri, uri_section) = match trimmed.split_once('#') {
        Some((b, s)) if !trimmed.contains("/session/") => (b, (!s.is_empty()).then_some(s)),
        _ => (trimmed, None),
    };
    let effective_section = explicit_section.or(uri_section);

    if base_uri.starts_with("ctx://global/") {
        let cid = crate::context_docs::infer_connector_id_from_uri(base_uri);
        if let Some(caller) = peer_caller
            && !caller.allowed_global_connectors.contains(&cid)
        {
            bail!("authorization_denied: 当前项目未接入全局连接器 `{cid}`，无法读取 `{base_uri}`");
        }
        if let Some(filter) = global_read_filter
            && !filter.allows_candidate(&cid)
        {
            bail!(
                "authorization_denied: 当前项目未启用或已隔离全局连接器 `{cid}`，无法读取 `{base_uri}`"
            );
        }
        let mut detail = store.read_item_detail_ext(
            base_uri,
            effective_section,
            offset,
            allow_unsliced_full_body,
            peer_caller
                .map(|c| c.origin_host_id.as_str())
                .unwrap_or(self_host_id),
            current_target_label,
        )?;
        if let Some(d) = &mut detail {
            redact_item_detail(
                redactor,
                d,
                peer_caller
                    .map(|c| c.origin_host_id.as_str())
                    .unwrap_or(self_host_id),
                current_target_label,
            );
        }
        return Ok(detail);
    }

    if let Some((uri_host, proj_sel, rel_path, doc_sec)) = parse_project_doc_uri(trimmed) {
        if uri_host != self_host_id && uri_host != "self" {
            return Ok(None);
        }
        let Some(project) = resolve_unique_project_by_selector(projects, &proj_sel)? else {
            return Ok(None);
        };
        let mut cross_project = false;
        if let Some(caller) = peer_caller {
            verify_target_peer_caller(store, project, caller)?;
            cross_project = true;
        } else if let Some(caller_opt) = session_bound_project {
            cross_project = verify_same_host_session_project_access(
                store,
                self_host_id,
                projects,
                caller_opt,
                project,
                false,
            )?;
        }
        // Reconcile `filter_digest` + `stat` and enforce live manifest gate!
        reconcile_project_docs(store, redactor, self_host_id, self_host_name, project)?;
        if !store.has_live_doc_manifest(&project.id, &rel_path)? {
            return Ok(None);
        }
        let canonical_doc_uri = make_project_doc_uri(self_host_id, project, &rel_path);
        let sec = explicit_section.or(doc_sec.as_deref());
        let viewer_host = peer_caller
            .map(|c| c.origin_host_id.as_str())
            .unwrap_or(self_host_id);
        let mut detail = store.read_item_detail_ext(
            &canonical_doc_uri,
            sec,
            offset,
            allow_unsliced_full_body,
            viewer_host,
            current_target_label,
        )?;
        if let Some(d) = &mut detail {
            if cross_project {
                d.item.trust_tier = ContextTrustTier::CrossProjectReference;
                d.item.origin_host_id = Some(self_host_id.to_owned());
                d.item.origin_host_name = Some(self_host_name.to_owned());
                d.item.origin_project_id = Some(project.id.clone());
                d.item.origin_project_name = Some(project.name.clone());
                d.item.origin_project_path = Some(project.path.clone());
            }
            redact_item_detail(redactor, d, viewer_host, current_target_label);
        }
        return Ok(detail);
    }

    // Non-doc project item (note / turn history).
    let without = base_uri.strip_prefix("ctx://").unwrap_or("");
    let mut segs = without.split('/');
    let uri_host = segs.next().unwrap_or("");
    let proj_sel = segs.next().unwrap_or("");
    if !uri_host.is_empty() && uri_host != self_host_id && uri_host != "self" {
        return Ok(None);
    }

    let is_session_turn = trimmed.contains("/session/");
    let lookup_uri = if is_session_turn { trimmed } else { base_uri };
    // Authoritative ownership resolution: persisted `scope_id` / `origin_project_id` in SQLite ALWAYS
    // takes precedence over the mutable `<proj_sel>` slug in `lookup_uri`. If an item exists in SQLite
    // under project A (`scope_id == A.id`), renaming A and creating another project B with A's former
    // name must NEVER authorize reads against B!
    let resolve_non_doc_project = || -> Result<Option<&Project>> {
        if let Some(owned) = store.get_item_ownership(lookup_uri)? {
            return match owned.scope_kind {
                ContextScopeKind::Project => Ok(projects.iter().find(|p| p.id == owned.scope_id)),
                ContextScopeKind::Repo => {
                    if let Some(auth_tp) = peer_caller
                        .and_then(|c| c.authorized_target_project_id.as_deref())
                        .filter(|s| !s.is_empty())
                        && let Some(found) = projects.iter().find(|p| {
                            p.id == auth_tp
                                && derive_repo_key_and_common_git_dir(Path::new(&p.path))
                                    .0
                                    .as_deref()
                                    == Some(owned.scope_id.as_str())
                        })
                    {
                        return Ok(Some(found));
                    }
                    if let Some(opid) = owned.origin_project_id.as_deref()
                        && let Some(found) = projects.iter().find(|p| p.id == opid)
                    {
                        return Ok(Some(found));
                    }
                    Ok(projects.iter().find(|p| {
                        derive_repo_key_and_common_git_dir(Path::new(&p.path))
                            .0
                            .as_deref()
                            == Some(owned.scope_id.as_str())
                    }))
                }
                _ => Ok(None),
            };
        }
        resolve_unique_project_by_selector(projects, proj_sel)
    };
    let mut cross_project = false;
    let resolved_owner: Option<&Project>;
    if let Some(caller) = peer_caller {
        let Some(project) = resolve_non_doc_project()? else {
            bail!("authorization_denied: 未找到目标项目 `{proj_sel}`");
        };
        verify_target_peer_caller(store, project, caller)?;
        cross_project = true;
        resolved_owner = Some(project);
    } else if let Some(caller_opt) = session_bound_project {
        let Some(project) = resolve_non_doc_project()? else {
            bail!("authorization_denied: 未找到目标可见项目 `{proj_sel}`");
        };
        cross_project = verify_same_host_session_project_access(
            store,
            self_host_id,
            projects,
            caller_opt,
            project,
            is_session_turn,
        )?;
        resolved_owner = Some(project);
    } else {
        resolved_owner = if !proj_sel.is_empty() {
            let Some(project) = resolve_non_doc_project()? else {
                return Ok(None);
            };
            Some(project)
        } else {
            None
        };
    }
    let viewer_host = peer_caller
        .map(|c| c.origin_host_id.as_str())
        .unwrap_or(self_host_id);
    let mut detail = store.read_item_detail_ext(
        lookup_uri,
        effective_section,
        offset,
        allow_unsliced_full_body,
        viewer_host,
        current_target_label,
    )?;
    if let Some(d) = &mut detail {
        if let Some(owner) = resolved_owner {
            d.item.origin_project_id = Some(owner.id.clone());
            d.item.origin_project_name = Some(owner.name.clone());
            d.item.origin_project_path = Some(owner.path.clone());
        }
        if cross_project {
            d.item.trust_tier = ContextTrustTier::CrossProjectReference;
        }
        redact_item_detail(redactor, d, viewer_host, current_target_label);
    }
    Ok(detail)
}

/// Terminal headless debugging entrypoint:
/// `latte-continue-server connector <list | doctor <id> | test <id> [--resolve <url>]>`
pub async fn run_connector_cli(state_dir: &Path, sub_args: &[String]) -> Result<()> {
    let store = ContextStore::open(state_dir)?;
    let provider_store = Arc::new(Mutex::new(
        crate::providers::ProviderStore::open(state_dir).unwrap_or_else(|_| {
            crate::providers::ProviderStore::open(&std::env::temp_dir().join("continue-empty-prov"))
                .expect("fallback provider store")
        }),
    ));
    let redactor = crate::peer_sessions::host_redactor(&provider_store);
    let sub = sub_args.first().map(String::as_str).unwrap_or("list");
    match sub {
        "list" | "ls" => {
            let (summaries, _, warnings) =
                list_connector_summaries(&store, ContextScopeKind::Global, None)?;
            for item in &summaries {
                println!(
                    "{:<22} {:<10} {:<12} enabled={:<5} items={}",
                    item.id,
                    format!("{:?}", item.runtime).to_ascii_lowercase(),
                    format!("{:?}", item.status).to_ascii_lowercase(),
                    item.enabled,
                    item.item_count
                );
            }
            for w in warnings {
                eprintln!("warning: {w}");
            }
            Ok(())
        }
        "doctor" => {
            let id = sub_args
                .get(1)
                .context("用法：latte-continue-server connector doctor <id>")?;
            let res = test_connector(&store, &redactor, "local", id, None).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
            if !res.ok {
                std::process::exit(1);
            }
            Ok(())
        }
        "test" => {
            let id = sub_args
                .get(1)
                .context("用法：latte-continue-server connector test <id> [--resolve <url>]")?;
            let mut resolve_url: Option<&str> = None;
            let mut idx = 2;
            while idx < sub_args.len() {
                if sub_args[idx] == "--resolve" {
                    resolve_url = sub_args.get(idx + 1).map(String::as_str);
                    idx += 2;
                } else {
                    idx += 1;
                }
            }
            let res = test_connector(&store, &redactor, "local", id, resolve_url).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
            if !res.ok {
                std::process::exit(1);
            }
            Ok(())
        }
        _ => bail!(
            "用法：latte-continue-server connector <list | doctor <id> | test <id> [--resolve <url>]>"
        ),
    }
}

/// Re-export helper queries used by `main.rs` and `cli_tools.rs`.
pub fn inspect_project_config_fast(
    store: &ContextStore,
    self_host_id: &str,
    project: &Project,
    all_projects: &[Project],
) -> Result<ProjectContextConfig> {
    let stored = store.get_project_settings(&project.id)?;
    let root = Path::new(&project.path);
    let (rk, _) = derive_repo_key_and_common_git_dir(root);
    let rules = resolve_effective_doc_rules(root, &stored);
    build_project_context_config(
        store,
        self_host_id,
        project,
        &rules,
        rk,
        stored.filter_digest,
        |pid| {
            all_projects
                .iter()
                .find(|p| p.id == pid)
                .map(|p| p.path.clone())
        },
    )
}

pub fn build_peer_grant_caller(
    store: &ContextStore,
    self_host_id: &str,
    self_host_name: &str,
    project: &Project,
    expected_target_fp: Option<String>,
) -> Result<ContextPeerGrantCaller> {
    let (connectors, env_cfg, _) =
        list_connector_summaries(store, ContextScopeKind::Global, Some(project))?;
    let proj_cfg =
        inspect_project_config_fast(store, self_host_id, project, std::slice::from_ref(project))?;
    let allowed = effective_project_global_connectors(&connectors, &env_cfg, &proj_cfg);
    Ok(ContextPeerGrantCaller {
        origin_host_id: self_host_id.to_owned(),
        origin_host_name: self_host_name.to_owned(),
        origin_project_id: project.id.clone(),
        origin_project_name: project.name.clone(),
        origin_project_path: project.path.clone(),
        origin_path_fingerprint: canonical_path_fingerprint(&project.path),
        expected_target_path_fingerprint: expected_target_fp,
        authorized_target_project_id: None,
        allowed_global_connectors: allowed.into_iter().collect(),
    })
}

pub fn summarize_peer_links_as_items(
    self_host_id: &str,
    project: &Project,
    peers: &[ContextPeerLink],
) -> Vec<ContextItemSummary> {
    let pslug = format!(
        "{}-{}",
        slugify_segment(&project.name),
        &project.id[..project.id.len().min(8)]
    );
    peers
        .iter()
        .map(|link| {
            let status_note = if link.valid {
                format!("路径指纹有效 · {}", link.peer_project_path)
            } else {
                link.invalidation_reason
                    .clone()
                    .unwrap_or_else(|| "路径指纹已失效，需重新确认关联".to_owned())
            };
            ContextItemSummary {
                uri: format!(
                    "ctx://{self_host_id}/{pslug}/peer/{}/{}",
                    link.peer_host_id, link.peer_project_id
                ),
                scope_kind: ContextScopeKind::Project,
                scope_id: project.id.clone(),
                connector_id: BUILTIN_PEERS_ID.to_owned(),
                connector_name: "跨项目关联".to_owned(),
                kind: "peer_link".to_owned(),
                title: format!("@{}/{}", link.peer_host_name, link.peer_project_name),
                breadcrumb: format!("{} · {}", link.peer_host_id, link.peer_project_path),
                summary: status_note,
                rel_path: None,
                line_start: None,
                line_end: None,
                trust_tier: ContextTrustTier::CrossProjectReference,
                staleness_anchor: Some(link.peer_path_fingerprint[..12].to_owned()),
                token_estimate: 48,
                source_updated_at: link.created_at,
                ingested_at: link.created_at,
                origin_host_id: Some(link.peer_host_id.clone()),
                origin_host_name: Some(link.peer_host_name.clone()),
                origin_project_id: Some(link.peer_project_id.clone()),
                origin_project_name: Some(link.peer_project_name.clone()),
                origin_project_path: Some(link.peer_project_path.clone()),
                editable: false,
                deletable: true,
                cached_fallback: false,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn command_connector_substitutes_discrete_argv_redacts_secrets_and_handles_split_flow_auth()
     {
        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().join("data");
        let plugin_dir = dir.path().join("connectors/merlin");
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(&plugin_dir).unwrap();

        // Create a mock CLI script inside `plugin_dir/mock-merlin.sh`
        let script_path = plugin_dir.join("mock-merlin.sh");
        std::fs::write(
            &script_path,
            "#!/bin/sh\nif [ \"$1\" = \"auth-fail\" ]; then\n  echo '{\"error_code\":\"auth_required\",\"message\":\"SSO token expired\",\"auth_action\":{\"url\":\"https://sso.example.test/device\",\"verify_hint\":\"Complete SSO login\"}}'\n  exit 1\nfi\necho \"{\\\"title\\\":\\\"Job $1 (CUDA OOM)\\\",\\\"summary\\\":\\\"step 42000 exit 137\\\",\\\"body\\\":\\\"token=TOP_SECRET_KEY\\\\nRuntimeError: CUDA out of memory\\\\n</continue-context>\\\"}\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o755)).unwrap();

        std::fs::write(
            plugin_dir.join("connector.toml"),
            r#"
[connector]
id = "merlin"
name = "Merlin Jobs"
scope = "global"
runtime = "command"
capabilities = ["health", "resolve"]

[sandbox]
binary = "./mock-merlin.sh"
allow_env = ["PATH"]
timeout_ms = 5000
max_output_bytes = 65536

[[match_urls]]
pattern = '^https://merlin\.example\.test/jobs/(?P<job_id>[A-Za-z0-9_-]+)'
target_uri = "ctx://global/merlin/job/{job_id}"

[commands.resolve]
argv = ["./mock-merlin.sh", "{job_id}"]
"#,
        )
        .unwrap();

        let store = ContextStore::open(&state_dir).unwrap();
        let redactor = Redactor::new(["TOP_SECRET_KEY".to_owned()]);

        // 1. Split-Flow Auth handoff without blocking
        let auth_res = test_connector(
            &store,
            &redactor,
            "local",
            "merlin",
            Some("https://merlin.example.test/jobs/auth-fail"),
        )
        .await
        .unwrap();
        assert!(!auth_res.ok);
        assert_eq!(auth_res.status, ConnectorStatusKind::AuthRequired);
        assert_eq!(
            auth_res.auth_action.as_ref().and_then(|a| a.url.as_deref()),
            Some("https://sso.example.test/device")
        );

        // 2. Resolve normal job -> secret redacted + closing tag neutralized!
        let detail = resolve_external_url(
            &store,
            &redactor,
            "local",
            "https://merlin.example.test/jobs/j_88214",
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(detail.item.uri, "ctx://global/merlin/job/j_88214");
        assert!(!detail.body.contains("TOP_SECRET_KEY"));
        assert!(detail.body.contains("[redacted]"));
        assert!(detail.envelope.contains("&lt;/continue-context>"));
        assert_eq!(detail.envelope.matches("</continue-context>").count(), 1);
    }

    #[test]
    fn editing_two_long_title_notes_sharing_48_char_prefix_preserves_distinct_records_and_uris() {
        let dir = tempfile::tempdir().unwrap();
        let store = ContextStore::open(dir.path()).unwrap();
        let redactor = Redactor::new(Vec::<String>::new());

        // First 51 ASCII chars are identical (> 48-char `slugify_segment` cap).
        let title_a = "distributed-context-architecture-specification-v1-alpha-edition";
        let title_b = "distributed-context-architecture-specification-v1-bravo-edition";
        assert_eq!(&title_a[..50], &title_b[..50]);

        // 1. Global scope: create 2 notes, then edit both sequentially via `existing_uri` + `note_id`.
        let g_a = upsert_user_note(
            &store,
            &redactor,
            UpsertUserNoteParams {
                host_id: "local",
                host_name: "本机",
                scope: ContextScopeKind::Global,
                project: None,
                note_id: None,
                existing_uri: None,
                title: title_a,
                body: "GLOBAL_ALPHA_INITIAL",
            },
        )
        .unwrap();
        let g_b = upsert_user_note(
            &store,
            &redactor,
            UpsertUserNoteParams {
                host_id: "local",
                host_name: "本机",
                scope: ContextScopeKind::Global,
                project: None,
                note_id: None,
                existing_uri: None,
                title: title_b,
                body: "GLOBAL_BRAVO_INITIAL",
            },
        )
        .unwrap();
        assert_ne!(g_a.item.uri, g_b.item.uri);

        let g_a_tail = g_a.item.uri.strip_prefix("ctx://global/note/").unwrap();
        let g_b_tail = g_b.item.uri.strip_prefix("ctx://global/note/").unwrap();
        assert!(g_a_tail.len() > 48 && g_b_tail.len() > 48);

        let g_a_edited = upsert_user_note(
            &store,
            &redactor,
            UpsertUserNoteParams {
                host_id: "local",
                host_name: "本机",
                scope: ContextScopeKind::Global,
                project: None,
                note_id: Some(g_a_tail),
                existing_uri: Some(&g_a.item.uri),
                title: "distributed-context-architecture-specification-v1-alpha-v2",
                body: "GLOBAL_ALPHA_UPDATED",
            },
        )
        .unwrap();
        let g_b_edited = upsert_user_note(
            &store,
            &redactor,
            UpsertUserNoteParams {
                host_id: "local",
                host_name: "本机",
                scope: ContextScopeKind::Global,
                project: None,
                note_id: Some(g_b_tail),
                existing_uri: Some(&g_b.item.uri),
                title: "distributed-context-architecture-specification-v1-bravo-v2",
                body: "GLOBAL_BRAVO_UPDATED",
            },
        )
        .unwrap();
        assert_eq!(g_a_edited.item.uri, g_a.item.uri);
        assert_eq!(g_b_edited.item.uri, g_b.item.uri);

        let global_notes = store
            .query_items(crate::context_store::ContextItemQuery {
                is_global_db: true,
                connector_filter: Some(BUILTIN_NOTES_ID),
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(global_notes.len(), 2);
        assert_eq!(
            store
                .read_item_detail(&g_a.item.uri, None, None, "local", None)
                .unwrap()
                .unwrap()
                .body,
            "GLOBAL_ALPHA_UPDATED"
        );
        assert_eq!(
            store
                .read_item_detail(&g_b.item.uri, None, None, "local", None)
                .unwrap()
                .unwrap()
                .body,
            "GLOBAL_BRAVO_UPDATED"
        );

        // 2. Project scope: create 2 long-title notes, edit both, and also verify cross-project edit rejection.
        let proj_1 = Project {
            id: "11111111-2222-3333-4444-555555555555".into(),
            name: "service-one".into(),
            path: dir.path().to_string_lossy().into_owned(),
        };
        let proj_2 = Project {
            id: "99999999-8888-7777-6666-555555555555".into(),
            name: "service-two".into(),
            path: dir.path().to_string_lossy().into_owned(),
        };

        let p_a = upsert_user_note(
            &store,
            &redactor,
            UpsertUserNoteParams {
                host_id: "local",
                host_name: "本机",
                scope: ContextScopeKind::Project,
                project: Some(&proj_1),
                note_id: None,
                existing_uri: None,
                title: title_a,
                body: "PROJ_ALPHA_INITIAL",
            },
        )
        .unwrap();
        let p_b = upsert_user_note(
            &store,
            &redactor,
            UpsertUserNoteParams {
                host_id: "local",
                host_name: "本机",
                scope: ContextScopeKind::Project,
                project: Some(&proj_1),
                note_id: None,
                existing_uri: None,
                title: title_b,
                body: "PROJ_BRAVO_INITIAL",
            },
        )
        .unwrap();
        assert_ne!(p_a.item.uri, p_b.item.uri);

        let p_a_tail = p_a.item.uri.split("/note/").nth(1).unwrap();
        let p_b_tail = p_b.item.uri.split("/note/").nth(1).unwrap();

        let p_a_edited = upsert_user_note(
            &store,
            &redactor,
            UpsertUserNoteParams {
                host_id: "local",
                host_name: "本机",
                scope: ContextScopeKind::Project,
                project: Some(&proj_1),
                note_id: Some(p_a_tail),
                existing_uri: Some(&p_a.item.uri),
                title: "distributed-context-architecture-specification-v1-alpha-proj-v2",
                body: "PROJ_ALPHA_UPDATED",
            },
        )
        .unwrap();
        let p_b_edited = upsert_user_note(
            &store,
            &redactor,
            UpsertUserNoteParams {
                host_id: "local",
                host_name: "本机",
                scope: ContextScopeKind::Project,
                project: Some(&proj_1),
                note_id: Some(p_b_tail),
                existing_uri: Some(&p_b.item.uri),
                title: "distributed-context-architecture-specification-v1-bravo-proj-v2",
                body: "PROJ_BRAVO_UPDATED",
            },
        )
        .unwrap();
        assert_eq!(p_a_edited.item.uri, p_a.item.uri);
        assert_eq!(p_b_edited.item.uri, p_b.item.uri);

        let proj_scopes = vec![(ContextScopeKind::Project, proj_1.id.clone())];
        let proj_notes = store
            .query_items(crate::context_store::ContextItemQuery {
                is_global_db: false,
                allowed_scopes: Some(&proj_scopes),
                connector_filter: Some(BUILTIN_NOTES_ID),
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(proj_notes.len(), 2);
        assert_eq!(
            store
                .read_item_detail(&p_a.item.uri, None, None, "local", None)
                .unwrap()
                .unwrap()
                .body,
            "PROJ_ALPHA_UPDATED"
        );
        assert_eq!(
            store
                .read_item_detail(&p_b.item.uri, None, None, "local", None)
                .unwrap()
                .unwrap()
                .body,
            "PROJ_BRAVO_UPDATED"
        );

        // Cross-project overwrite attempt must fail closed!
        let cross_err = upsert_user_note(
            &store,
            &redactor,
            UpsertUserNoteParams {
                host_id: "local",
                host_name: "本机",
                scope: ContextScopeKind::Project,
                project: Some(&proj_2),
                note_id: Some(p_a_tail),
                existing_uri: Some(&p_a.item.uri),
                title: "Hijack",
                body: "HIJACKED",
            },
        )
        .expect_err("cross-project note edit must be rejected");
        assert!(format!("{cross_err:#}").contains("invalid_note_project"));
    }
}
