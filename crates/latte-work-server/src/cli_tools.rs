//! Hidden internal `latte-continue` CLI runtime, read-only socket server, and internal skill injection.
use crate::{peer_sessions, runtime::Database};
use anyhow::{Context, Result, bail};
use futures_util::StreamExt;
use latte_work_protocol::{
    MAX_FRAME, PeerHostInfo, SessionOverview, SessionSearchHit, SessionSummaryItem,
    SessionTurnDetail,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    ffi::OsString,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tokio::{
    io::AsyncWriteExt,
    net::{UnixListener, UnixStream},
};
use tokio_util::codec::{FramedRead, LinesCodec};
use uuid::Uuid;

pub const ENV_SOCKET: &str = "LATTE_CONTINUE_SOCKET";
pub const ENV_TOKEN: &str = "LATTE_CONTINUE_TOKEN";
const SOCKET_NAME: &str = "cli.sock";
const BIN_DIR_NAME: &str = "bin";
const CLI_BINARY_NAME: &str = "latte-continue";
const INTERNAL_SKILL: &str = include_str!("../../../skills/latte-continue-internal/SKILL.md");

static TOKENS: OnceLock<Mutex<HashMap<PathBuf, String>>> = OnceLock::new();

fn token_map() -> &'static Mutex<HashMap<PathBuf, String>> {
    TOKENS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum CliCommand {
    Hosts,
    List {
        host: Option<String>,
        query: Option<String>,
        limit: u32,
        include_archived: bool,
    },
    Search {
        host: Option<String>,
        session: Option<String>,
        query: String,
        limit: u32,
    },
    Overview {
        reference: String,
        turn_offset: Option<u32>,
        turn_limit: Option<u32>,
    },
    Turn {
        reference: String,
        turn_index: u32,
    },
}

#[derive(Debug, Serialize, Deserialize)]
struct CliWireRequest {
    token: String,
    command: CliCommand,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum CliWireResponse {
    Hosts {
        self_host_id: String,
        self_host_name: String,
        hosts: Vec<PeerHostInfo>,
    },
    Sessions {
        self_host_id: String,
        sessions: Vec<SessionSummaryItem>,
        warnings: Vec<String>,
    },
    Search {
        self_host_id: String,
        hits: Vec<SessionSearchHit>,
        warnings: Vec<String>,
    },
    Overview {
        self_host_id: String,
        self_host_name: String,
        overview: Box<SessionOverview>,
    },
    Turn {
        self_host_id: String,
        self_host_name: String,
        turn: Box<SessionTurnDetail>,
    },
    Error {
        message: String,
    },
}

/// Provision `state_dir/bin/latte-continue` and bind the read-only `state_dir/cli.sock`.
pub fn provision_and_bind(state_dir: &Path) -> Result<(UnixListener, PathBuf)> {
    let canonical = state_dir.canonicalize()?;
    let bin_dir = canonical.join(BIN_DIR_NAME);
    if bin_dir
        .symlink_metadata()
        .is_ok_and(|m| m.file_type().is_symlink())
    {
        bail!("内部工具目录不能是符号链接");
    }
    std::fs::create_dir_all(&bin_dir)?;
    std::fs::set_permissions(&bin_dir, std::fs::Permissions::from_mode(0o700))?;

    let shim = bin_dir.join(CLI_BINARY_NAME);
    if shim.symlink_metadata().is_ok() {
        std::fs::remove_file(&shim)?;
    }
    let exe = std::env::current_exe().context("无法定位当前 Server 可执行文件")?;
    std::os::unix::fs::symlink(&exe, &shim).context("无法创建内部 latte-continue 链接")?;

    let socket_path = canonical.join(SOCKET_NAME);
    if let Ok(meta) = socket_path.symlink_metadata() {
        if !std::os::unix::fs::FileTypeExt::is_socket(&meta.file_type()) {
            bail!("cli.sock 被非 socket 文件占用");
        }
        std::fs::remove_file(&socket_path)?;
    }
    let listener = UnixListener::bind(&socket_path)?;
    std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600))?;

    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    token_map()
        .lock()
        .map_err(|_| anyhow::anyhow!("内部 CLI 令牌锁异常"))?
        .insert(canonical, token);
    Ok((listener, socket_path))
}

pub fn cleanup_socket(state_dir: &Path) {
    if let Ok(canonical) = state_dir.canonicalize() {
        if let Ok(mut guard) = token_map().lock() {
            guard.remove(&canonical);
        }
        let _ = std::fs::remove_file(canonical.join(SOCKET_NAME));
    }
}

/// Returns true only when `serve()` has provisioned internal CLI tools in `settings_dir`.
pub fn is_provisioned(settings_dir: &Path) -> bool {
    if settings_dir.as_os_str().is_empty() {
        return false;
    }
    let Ok(canonical) = settings_dir.canonicalize() else {
        return false;
    };
    token_map()
        .lock()
        .ok()
        .is_some_and(|guard| guard.contains_key(&canonical))
        && canonical.join(BIN_DIR_NAME).join(CLI_BINARY_NAME).exists()
}

pub fn internal_skill_instructions(settings_dir: &Path) -> String {
    if !is_provisioned(settings_dir) {
        return String::new();
    }
    let body = INTERNAL_SKILL
        .strip_prefix("---\n")
        .and_then(|text| text.split_once("\n---\n"))
        .map_or(INTERNAL_SKILL, |(_, body)| body.trim_start());
    format!("Continue internal session-reference tools:\n{body}")
}

/// Pre-allowed read-only `latte-continue` subcommands for Claude private launch settings.
pub fn claude_allowed_tools() -> Vec<String> {
    vec![
        "Bash(latte-continue hosts*)".into(),
        "Bash(latte-continue list*)".into(),
        "Bash(latte-continue search*)".into(),
        "Bash(latte-continue show*)".into(),
        "Bash(latte-continue overview*)".into(),
        "Bash(latte-continue turn*)".into(),
    ]
}

/// Inject `PATH` (`state_dir/bin` prepended), `LATTE_CONTINUE_SOCKET`, and `LATTE_CONTINUE_TOKEN`
/// into a supervised Agent child process when `serve()` has provisioned internal tools.
pub fn configure_agent_command(command: &mut tokio::process::Command, settings_dir: &Path) {
    if settings_dir.as_os_str().is_empty() {
        return;
    }
    let Ok(canonical) = settings_dir.canonicalize() else {
        return;
    };
    let Some(token) = token_map()
        .lock()
        .ok()
        .and_then(|guard| guard.get(&canonical).cloned())
    else {
        return;
    };
    let bin_dir = canonical.join(BIN_DIR_NAME);
    if !bin_dir.join(CLI_BINARY_NAME).exists() {
        return;
    }
    let existing_path = command
        .as_std()
        .get_envs()
        .find(|(k, _)| *k == "PATH")
        .and_then(|(_, v)| v.map(ToOwned::to_owned))
        .or_else(|| crate::agent_environment::variable("PATH"))
        .or_else(|| std::env::var_os("PATH"));
    let mut joined = OsString::from(&bin_dir);
    if let Some(rest) = existing_path
        && !rest.is_empty()
    {
        joined.push(":");
        joined.push(rest);
    }
    command.env("PATH", joined);
    command.env(ENV_SOCKET, canonical.join(SOCKET_NAME));
    command.env(ENV_TOKEN, token);
}

pub async fn handle_cli_connection(
    stream: UnixStream,
    state_dir: PathBuf,
    database: Database,
    providers: Arc<Mutex<crate::providers::ProviderStore>>,
    peer_hub: peer_sessions::PeerHub,
) -> Result<()> {
    let expected = token_map()
        .lock()
        .ok()
        .and_then(|guard| guard.get(&state_dir).cloned())
        .context("内部 CLI 令牌未就绪")?;

    let (reader, mut writer) = stream.into_split();
    let mut lines = FramedRead::new(reader, LinesCodec::new_with_max_length(64 * 1024));
    let Some(line) = tokio::time::timeout(Duration::from_secs(5), lines.next()).await? else {
        return Ok(());
    };
    let line = line?;
    let response = match serde_json::from_str::<CliWireRequest>(&line) {
        Ok(req) if constant_time_eq(req.token.as_bytes(), expected.as_bytes()) => {
            dispatch_cli_command(req.command, &database, &providers, &peer_hub).await
        }
        Ok(_) => CliWireResponse::Error {
            message: "latte-continue 会话令牌无效或已过期".into(),
        },
        Err(error) => CliWireResponse::Error {
            message: format!("latte-continue 请求格式无效：{error}"),
        },
    };
    let mut bytes = serde_json::to_vec(&response)?;
    if bytes.len() > MAX_FRAME {
        bytes = serde_json::to_vec(&CliWireResponse::Error {
            message: "对话内容超出单次读取上限，请缩小轮次范围或按轮次读取".into(),
        })?;
    }
    bytes.push(b'\n');
    tokio::time::timeout(Duration::from_secs(10), writer.write_all(&bytes)).await??;
    writer.flush().await?;
    Ok(())
}

async fn dispatch_cli_command(
    command: CliCommand,
    database: &Database,
    providers: &Arc<Mutex<crate::providers::ProviderStore>>,
    peer_hub: &peer_sessions::PeerHub,
) -> CliWireResponse {
    let (self_host_id, self_host_name) = peer_hub.self_identity();
    match command {
        CliCommand::Hosts => match peer_sessions::federated_hosts(database, peer_hub).await {
            Ok(hosts) => CliWireResponse::Hosts {
                self_host_id,
                self_host_name,
                hosts,
            },
            Err(error) => CliWireResponse::Error {
                message: format!("{error:#}"),
            },
        },
        CliCommand::List {
            host,
            query,
            limit,
            include_archived,
        } => {
            match peer_sessions::federated_list(
                database,
                providers,
                peer_hub,
                host,
                query,
                limit,
                include_archived,
            )
            .await
            {
                Ok((sessions, warnings)) => CliWireResponse::Sessions {
                    self_host_id,
                    sessions,
                    warnings,
                },
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::Search {
            host,
            session,
            query,
            limit,
        } => {
            let (effective_host, effective_session) = if let Some(raw_ref) = session {
                match peer_sessions::parse_session_ref(&raw_ref) {
                    Ok((parsed_host, sid)) => (host.or(parsed_host), Some(sid)),
                    Err(error) => {
                        return CliWireResponse::Error {
                            message: format!("{error:#}"),
                        };
                    }
                }
            } else {
                (host, None)
            };
            match peer_sessions::federated_search(
                database,
                providers,
                peer_hub,
                effective_host,
                effective_session,
                query,
                limit,
            )
            .await
            {
                Ok((hits, warnings)) => CliWireResponse::Search {
                    self_host_id,
                    hits,
                    warnings,
                },
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::Overview {
            reference,
            turn_offset,
            turn_limit,
        } => {
            match peer_sessions::federated_overview(
                database,
                providers,
                peer_hub,
                &reference,
                turn_offset,
                turn_limit,
            )
            .await
            {
                Ok(overview) => CliWireResponse::Overview {
                    self_host_id,
                    self_host_name,
                    overview: Box::new(overview),
                },
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::Turn {
            reference,
            turn_index,
        } => {
            match peer_sessions::federated_turn(
                database, providers, peer_hub, &reference, turn_index,
            )
            .await
            {
                Ok(turn) => CliWireResponse::Turn {
                    self_host_id,
                    self_host_name,
                    turn: Box::new(turn),
                },
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
    }
}

fn neutralize_closing_tags(text: &str) -> String {
    text.replace(
        "</continue-session-reference>",
        "<\\/continue-session-reference>",
    )
}

fn print_usage() {
    println!(
        "Usage: latte-continue <command> [options]\n\n\
         Read-only Continue conversation reference CLI:\n  \
         hosts                                              List connected & cached hosts\n  \
         list [--host <host|all>] [--query <q>] [--limit N] List recent conversations\n  \
         search <query> [--host <host|all>] [--session REF] Search across or inside sessions\n  \
         show <REF> [--turn-offset N] [--turn-limit N]      Read session overview & turns\n  \
         turn <REF> <turn_index>                            Inspect a 1-based turn's tools/changes/subagents\n\n\
         <REF> accepts `session://<host>/<session_id>`, `<host>/<session_id>`, or `<session_id>`.\n\
         Pass `--json` to emit machine-readable JSON."
    );
}

fn parse_cli_args(args: &[String]) -> Result<(Option<CliCommand>, bool)> {
    if args.is_empty() || matches!(args[0].as_str(), "-h" | "--help" | "help") {
        return Ok((None, false));
    }
    let mut json_out = false;
    let mut filtered = Vec::new();
    for arg in args {
        if arg == "--json" {
            json_out = true;
        } else {
            filtered.push(arg.clone());
        }
    }
    if filtered.is_empty() {
        return Ok((None, json_out));
    }
    match filtered[0].as_str() {
        "hosts" => Ok((Some(CliCommand::Hosts), json_out)),
        "list" | "ls" => {
            let mut host = None;
            let mut query = None;
            let mut limit = 30u32;
            let mut include_archived = false;
            let mut i = 1;
            while i < filtered.len() {
                match filtered[i].as_str() {
                    "--host" | "-H" => {
                        i += 1;
                        host = Some(filtered.get(i).context("--host 缺少参数")?.clone());
                    }
                    "--query" | "-q" => {
                        i += 1;
                        query = Some(filtered.get(i).context("--query 缺少参数")?.clone());
                    }
                    "--limit" | "-n" => {
                        i += 1;
                        limit = filtered
                            .get(i)
                            .context("--limit 缺少参数")?
                            .parse()
                            .context("--limit 需为正整数")?;
                    }
                    "--include-archived" => include_archived = true,
                    other if !other.starts_with('-') && query.is_none() => {
                        query = Some(other.to_owned());
                    }
                    other => bail!("未知参数 `{other}`；运行 `latte-continue --help` 查看用法"),
                }
                i += 1;
            }
            Ok((
                Some(CliCommand::List {
                    host,
                    query,
                    limit,
                    include_archived,
                }),
                json_out,
            ))
        }
        "search" => {
            let mut host = None;
            let mut session = None;
            let mut query_parts = Vec::new();
            let mut limit = 20u32;
            let mut i = 1;
            while i < filtered.len() {
                match filtered[i].as_str() {
                    "--host" | "-H" => {
                        i += 1;
                        host = Some(filtered.get(i).context("--host 缺少参数")?.clone());
                    }
                    "--session" | "-s" => {
                        i += 1;
                        session = Some(filtered.get(i).context("--session 缺少参数")?.clone());
                    }
                    "--limit" | "-n" => {
                        i += 1;
                        limit = filtered
                            .get(i)
                            .context("--limit 缺少参数")?
                            .parse()
                            .context("--limit 需为正整数")?;
                    }
                    other if other.starts_with('-') => {
                        bail!("未知参数 `{other}`；运行 `latte-continue --help` 查看用法");
                    }
                    word => query_parts.push(word.to_owned()),
                }
                i += 1;
            }
            let query = query_parts.join(" ");
            if query.trim().is_empty() {
                bail!("`latte-continue search` 需要提供搜索关键词");
            }
            Ok((
                Some(CliCommand::Search {
                    host,
                    session,
                    query,
                    limit,
                }),
                json_out,
            ))
        }
        "show" | "overview" => {
            let mut reference = None;
            let mut turn_offset = None;
            let mut turn_limit = None;
            let mut i = 1;
            while i < filtered.len() {
                match filtered[i].as_str() {
                    "--turn-offset" | "--offset" => {
                        i += 1;
                        turn_offset = Some(
                            filtered
                                .get(i)
                                .context("--turn-offset 缺少参数")?
                                .parse()
                                .context("--turn-offset 需为正整数")?,
                        );
                    }
                    "--turn-limit" | "--limit" | "-n" => {
                        i += 1;
                        turn_limit = Some(
                            filtered
                                .get(i)
                                .context("--turn-limit 缺少参数")?
                                .parse()
                                .context("--turn-limit 需为正整数")?,
                        );
                    }
                    other if other.starts_with('-') => {
                        bail!("未知参数 `{other}`；运行 `latte-continue --help` 查看用法");
                    }
                    val if reference.is_none() => reference = Some(val.to_owned()),
                    other => bail!("多余的位置参数 `{other}`"),
                }
                i += 1;
            }
            let reference = reference.context(
                "`latte-continue show` 需要提供 `<host>/<session_id>` 或 `<session_id>`",
            )?;
            Ok((
                Some(CliCommand::Overview {
                    reference,
                    turn_offset,
                    turn_limit,
                }),
                json_out,
            ))
        }
        "turn" => {
            let mut positional = Vec::new();
            let mut i = 1;
            while i < filtered.len() {
                let arg = &filtered[i];
                if arg == "--turn" || arg == "-t" {
                    i += 1;
                    positional.push(filtered.get(i).context("--turn 缺少参数")?.clone());
                } else if arg.starts_with('-') {
                    bail!("未知参数 `{arg}`；运行 `latte-continue --help` 查看用法");
                } else {
                    positional.push(arg.clone());
                }
                i += 1;
            }
            if positional.len() != 2 {
                bail!("用法：latte-continue turn <host/session_id> <1-based-turn-index>");
            }
            let turn_index: u32 = positional[1]
                .parse()
                .context("轮次编号需为从 1 开始的正整数")?;
            Ok((
                Some(CliCommand::Turn {
                    reference: positional[0].clone(),
                    turn_index,
                }),
                json_out,
            ))
        }
        other => bail!("未知子命令 `{other}`；运行 `latte-continue --help` 查看用法"),
    }
}

/// Client entrypoint executed when invoked as `latte-continue <subcommand> ...`.
pub async fn run_cli(args: Vec<String>) -> Result<()> {
    let (Some(command), json_out) = parse_cli_args(&args)? else {
        print_usage();
        return Ok(());
    };
    let socket = std::env::var_os(ENV_SOCKET)
        .map(PathBuf::from)
        .context("当前环境未注入 LATTE_CONTINUE_SOCKET；此工具仅供 Continue 会话内部调用")?;
    let token = std::env::var(ENV_TOKEN)
        .context("当前环境未注入 LATTE_CONTINUE_TOKEN；此工具仅供 Continue 会话内部调用")?;

    let stream = tokio::time::timeout(Duration::from_secs(5), UnixStream::connect(&socket))
        .await
        .context("连接 Continue 内部会话服务超时")?
        .context("无法连接 Continue 内部会话服务")?;
    let (reader, mut writer) = stream.into_split();
    let mut req_bytes = serde_json::to_vec(&CliWireRequest { token, command })?;
    req_bytes.push(b'\n');
    writer.write_all(&req_bytes).await?;
    writer.flush().await?;

    let mut lines = FramedRead::new(reader, LinesCodec::new_with_max_length(MAX_FRAME));
    let line = tokio::time::timeout(Duration::from_secs(12), lines.next())
        .await
        .context("读取对话数据超时")?
        .context("Continue 内部会话服务提前关闭连接")??;
    let resp: CliWireResponse = serde_json::from_str(&line)?;

    if let CliWireResponse::Error { message } = resp {
        bail!("{message}");
    }
    if json_out {
        println!("{}", serde_json::to_string_pretty(&resp)?);
        return Ok(());
    }
    render_human(resp);
    Ok(())
}

fn render_human(resp: CliWireResponse) {
    match resp {
        CliWireResponse::Hosts {
            self_host_id,
            self_host_name,
            hosts,
        } => {
            println!("Current execution host: {self_host_name} ({self_host_id})");
            for h in hosts {
                let state = if h.connected {
                    "connected"
                } else {
                    "offline-cached"
                };
                let marker = if h.is_self { " [current]" } else { "" };
                println!("- {} ({}) · {}{}", h.host_name, h.host_id, state, marker);
            }
        }
        CliWireResponse::Sessions {
            self_host_id,
            sessions,
            warnings,
        } => {
            for w in warnings {
                eprintln!("Warning: {w}");
            }
            if sessions.is_empty() {
                println!("No matching conversations found.");
                return;
            }
            for s in sessions {
                let cross = if s.host_id != self_host_id {
                    format!(" [remote: {}]", s.host_name)
                } else {
                    String::new()
                };
                println!(
                    "- {}/{} | {:?} | {}{} | project: {} ({})",
                    s.host_id,
                    s.session_id,
                    s.status,
                    neutralize_closing_tags(&s.title),
                    cross,
                    neutralize_closing_tags(&s.project_name),
                    s.project_path
                );
            }
        }
        CliWireResponse::Search {
            self_host_id,
            hits,
            warnings,
        } => {
            for w in warnings {
                eprintln!("Warning: {w}");
            }
            if hits.is_empty() {
                println!("No matches found.");
                return;
            }
            for hit in hits {
                let turn_tag = hit
                    .turn_index
                    .map_or_else(|| "meta".into(), |t| format!("turn {t}"));
                let cross = if hit.meta.host_id != self_host_id {
                    format!(" [remote: {}]", hit.meta.host_name)
                } else {
                    String::new()
                };
                let cache_tag = if hit.cached_fallback {
                    " [cached-snapshot]"
                } else {
                    ""
                };
                println!(
                    "- {}/{} ({}, {}){}{} — {}\n  {}",
                    hit.meta.host_id,
                    hit.meta.session_id,
                    turn_tag,
                    hit.match_kind,
                    cross,
                    cache_tag,
                    neutralize_closing_tags(&hit.meta.title),
                    neutralize_closing_tags(&hit.snippet)
                );
            }
        }
        CliWireResponse::Overview {
            self_host_id,
            self_host_name,
            overview,
        } => {
            let meta = &overview.meta;
            let cross_note = if meta.host_id != self_host_id {
                format!(
                    " [external host; current execution host is {self_host_name} ({self_host_id})]"
                )
            } else {
                String::new()
            };
            let source_mode = if overview.cached_fallback {
                "cached-snapshot"
            } else {
                "live"
            };
            println!(
                "<continue-session-reference\n  ref=\"session://{}/{}\"\n  title={:?}\n  origin_host=\"{} ({}){}\"\n  origin_project=\"{} ({})\"\n  agent=\"{}\"\n  status=\"{:?}\"\n  source=\"{}\"\n  total_turns=\"{}\">",
                meta.host_id,
                meta.session_id,
                neutralize_closing_tags(&meta.title),
                neutralize_closing_tags(&meta.host_name),
                meta.host_id,
                cross_note,
                neutralize_closing_tags(&meta.project_name),
                meta.project_path,
                meta.agent,
                meta.status,
                source_mode,
                overview.total_turns
            );
            for turn in &overview.turns {
                println!(
                    "\n## Turn {}/{} [tools: {}, changed_files: {}, subagents: {}]",
                    turn.turn_index,
                    overview.total_turns,
                    turn.tool_count,
                    turn.changed_files,
                    turn.subagent_count
                );
                println!("User:\n{}", neutralize_closing_tags(&turn.user_text));
                if !turn.assistant_text.is_empty() {
                    println!(
                        "\nAssistant:\n{}",
                        neutralize_closing_tags(&turn.assistant_text)
                    );
                }
            }
            if !overview.subagents.is_empty() {
                println!("\n## Subagents");
                for sub in &overview.subagents {
                    println!(
                        "- {} ({:?}): {}",
                        neutralize_closing_tags(&sub.title),
                        sub.status,
                        neutralize_closing_tags(sub.summary.as_deref().unwrap_or("(no summary)"))
                    );
                }
            }
            println!(
                "\n(Use `latte-continue turn {}/{} <turn_index>` to inspect tool summaries and changed files for a specific turn.)",
                meta.host_id, meta.session_id
            );
            println!("</continue-session-reference>");
        }
        CliWireResponse::Turn {
            self_host_id,
            self_host_name,
            turn,
        } => {
            let meta = &turn.meta;
            let cross_note = if meta.host_id != self_host_id {
                format!(
                    " [external host; current execution host is {self_host_name} ({self_host_id})]"
                )
            } else {
                String::new()
            };
            let source_mode = if turn.cached_fallback {
                "cached-snapshot"
            } else {
                "live"
            };
            println!(
                "<continue-session-reference\n  ref=\"session://{}/{}\"\n  turn=\"{}/{}\"\n  title={:?}\n  origin_host=\"{} ({}){}\"\n  origin_project=\"{} ({})\"\n  source=\"{}\">",
                meta.host_id,
                meta.session_id,
                turn.turn_index,
                turn.total_turns,
                neutralize_closing_tags(&meta.title),
                neutralize_closing_tags(&meta.host_name),
                meta.host_id,
                cross_note,
                neutralize_closing_tags(&meta.project_name),
                meta.project_path,
                source_mode
            );
            println!("### User\n{}", neutralize_closing_tags(&turn.user_text));
            if !turn.assistant_text.is_empty() {
                println!(
                    "\n### Assistant\n{}",
                    neutralize_closing_tags(&turn.assistant_text)
                );
            }
            if !turn.tools.is_empty() {
                println!("\n### Tool Summary ({})", turn.tools.len());
                for t in &turn.tools {
                    let status = if t.is_error { "error" } else { "ok" };
                    println!(
                        "- [{}] {} ({})",
                        status,
                        neutralize_closing_tags(&t.name),
                        neutralize_closing_tags(&t.input_summary)
                    );
                    if let Some(out) = &t.output_summary {
                        println!("  output: {}", neutralize_closing_tags(out));
                    }
                }
            }
            if !turn.changed_files.is_empty() {
                println!("\n### Changed Files ({})", turn.changed_files.len());
                for f in &turn.changed_files {
                    println!(
                        "- {} ({}, +{} -{})",
                        neutralize_closing_tags(&f.path),
                        f.status,
                        f.added.unwrap_or(0),
                        f.removed.unwrap_or(0)
                    );
                }
            }
            if !turn.subagents.is_empty() {
                println!("\n### Subagent Conclusions");
                for sub in &turn.subagents {
                    println!(
                        "- {} ({:?}): {}",
                        neutralize_closing_tags(&sub.title),
                        sub.status,
                        neutralize_closing_tags(sub.summary.as_deref().unwrap_or("(no summary)"))
                    );
                }
            }
            println!("</continue-session-reference>");
        }
        CliWireResponse::Error { .. } => unreachable!(),
    }
}
