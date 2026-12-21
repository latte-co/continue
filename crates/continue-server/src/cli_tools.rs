//! Built-in `latte-continue` CLI runtime, authenticated socket server, and watcher dispatcher.
use crate::{cron, peer_sessions, runtime::db, store};
use anyhow::{Context, Result, bail};
use chrono::{DateTime, Utc};
use continue_protocol::{
    ConnectorSummary, ContextItemDetail, ContextItemSummary, ContextPeerLink, EventKind, MAX_FRAME,
    PeerHostInfo, PeerWatchMode, ScheduleActionKind, ScheduleMisfirePolicy, ScheduleNotifyPolicy,
    ScheduleOverlapPolicy, SchedulePreview, ScheduleSessionMode, ScheduleSpec, ScheduledRun,
    ScheduledTask, ScheduledTaskInput, SessionLiveStatus, SessionOverview, SessionSearchHit,
    SessionSendOutcome, SessionSummaryItem, SessionTurnDetail, SessionWatchOutcome,
    TaskContextState, WorkspaceKind,
    peer::{Query, QueryResult},
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    ffi::OsString,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::Duration,
};
use tokio::{
    io::AsyncWriteExt,
    net::{UnixListener, UnixStream},
    time::Instant,
};
use tokio_util::codec::{FramedRead, LinesCodec};
use uuid::Uuid;

pub const ENV_SOCKET: &str = "LATTE_CONTINUE_SOCKET";
pub const ENV_TOKEN: &str = "LATTE_CONTINUE_TOKEN";
pub const ENV_CONTEXT_SOCKET: &str = "LATTE_CONTEXT_SOCKET";
pub const ENV_CONTEXT_TOKEN: &str = "LATTE_CONTEXT_TOKEN";
const SOCKET_NAME: &str = "cli.sock";
const BIN_DIR_NAME: &str = "bin";
const CLI_BINARY_NAME: &str = "latte-continue";
const CONTEXT_CLI_BINARY_NAME: &str = "latte-context";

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

fn hex_sha256(input: &str) -> String {
    format!("{:x}", Sha256::digest(input.as_bytes()))
}

pub fn sign_session_token(daemon_secret: &str, session_id: &str) -> String {
    let mac = hex_sha256(&format!("{daemon_secret}:session:{session_id}"));
    format!("{session_id}:{mac}")
}

/// Sign a strictly read-only `latte-context` capability token (`perm == "read"`).
/// Rejected by the server socket handler on `hook` or any mutation frame.
pub fn sign_context_read_token(daemon_secret: &str, session_id: &str) -> String {
    let sid = if session_id.trim().is_empty() {
        "host"
    } else {
        session_id.trim()
    };
    let mac = hex_sha256(&format!("{daemon_secret}:ctxread:{sid}"));
    format!("ctxread:{sid}:{mac}")
}

/// Sign a hook-scoped `latte-context hook` capability token for host lifecycle hooks.
#[cfg(test)]
pub fn sign_context_hook_token(daemon_secret: &str, session_id: &str) -> String {
    let sid = if session_id.trim().is_empty() {
        "host"
    } else {
        session_id.trim()
    };
    let mac = hex_sha256(&format!("{daemon_secret}:ctxhook:{sid}"));
    format!("ctxhook:{sid}:{mac}")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextTokenGrant {
    pub session_id: Option<String>,
    pub allow_hook: bool,
}

pub fn verify_context_caller_token(
    daemon_secret: &str,
    raw_token: &str,
) -> Option<ContextTokenGrant> {
    if let Some(rest) = raw_token.strip_prefix("ctxread:")
        && let Some((sid, mac)) = rest.rsplit_once(':')
        && !sid.is_empty()
    {
        let expected = hex_sha256(&format!("{daemon_secret}:ctxread:{sid}"));
        if constant_time_eq(mac.as_bytes(), expected.as_bytes()) {
            return Some(ContextTokenGrant {
                session_id: (sid != "host").then(|| sid.to_owned()),
                allow_hook: false,
            });
        }
        return None;
    }
    if let Some(rest) = raw_token.strip_prefix("ctxhook:")
        && let Some((sid, mac)) = rest.rsplit_once(':')
        && !sid.is_empty()
    {
        let expected = hex_sha256(&format!("{daemon_secret}:ctxhook:{sid}"));
        if constant_time_eq(mac.as_bytes(), expected.as_bytes()) {
            return Some(ContextTokenGrant {
                session_id: (sid != "host").then(|| sid.to_owned()),
                allow_hook: true,
            });
        }
        return None;
    }
    if constant_time_eq(raw_token.as_bytes(), daemon_secret.as_bytes()) {
        return Some(ContextTokenGrant {
            session_id: None,
            allow_hook: true,
        });
    }
    None
}

fn verify_caller_token(daemon_secret: &str, raw_token: &str) -> Option<Option<String>> {
    if let Some((session_id, mac)) = raw_token.rsplit_once(':')
        && !session_id.trim().is_empty()
    {
        let expected_mac = hex_sha256(&format!("{daemon_secret}:session:{session_id}"));
        if constant_time_eq(mac.as_bytes(), expected_mac.as_bytes()) {
            return Some(Some(session_id.to_owned()));
        }
    }
    if constant_time_eq(raw_token.as_bytes(), daemon_secret.as_bytes()) {
        return Some(None);
    }
    None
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
    Status {
        reference: String,
    },
    Wait {
        reference: String,
        timeout_secs: u64,
    },
    Send {
        reference: String,
        message: String,
    },
    Event {
        reference: String,
        text: String,
    },
    Watch {
        reference: String,
        mode: PeerWatchMode,
        note: Option<String>,
    },
    ScheduleList {
        scope: String,
        status: String,
    },
    ScheduleShow {
        task_id: String,
        runs: u32,
    },
    ScheduleRuns {
        task_id: String,
        limit: u32,
    },
    SchedulePreview {
        cron: Option<String>,
        every: Option<String>,
        at: Option<String>,
        tz: Option<String>,
        count: u32,
    },
    ScheduleCreate {
        name: Option<String>,
        prompt: String,
        cron: Option<String>,
        every: Option<String>,
        at: Option<String>,
        tz: Option<String>,
        project: String,
        session_mode: ScheduleSessionMode,
        overlap: ScheduleOverlapPolicy,
        misfire: ScheduleMisfirePolicy,
        timeout_secs: Option<u64>,
        max_runs: Option<u32>,
        paused: bool,
    },
    ScheduleUpdate {
        task_id: String,
        name: Option<String>,
        prompt: Option<String>,
        cron: Option<String>,
        every: Option<String>,
        at: Option<String>,
        tz: Option<String>,
        project: Option<String>,
        session_mode: Option<ScheduleSessionMode>,
        overlap: Option<ScheduleOverlapPolicy>,
        misfire: Option<ScheduleMisfirePolicy>,
        timeout_secs: Option<u64>,
        max_runs: Option<u32>,
    },
    SchedulePause {
        task_id: String,
    },
    ScheduleResume {
        task_id: String,
    },
    ScheduleRun {
        task_id: String,
    },
    ScheduleDelete {
        task_id: String,
    },
    ContextTask,
    ContextPeers,
    ContextSearch {
        query: String,
        scope: Option<String>,
        kind: Option<String>,
        limit: u32,
    },
    ContextRead {
        uri: String,
        section: Option<String>,
        offset: Option<u32>,
    },
    ContextResolve {
        url: String,
    },
    ContextHook {
        event: String,
        payload_json: Option<String>,
    },
}

impl CliCommand {
    fn is_context_command(&self) -> bool {
        matches!(
            self,
            Self::ContextTask
                | Self::ContextPeers
                | Self::ContextSearch { .. }
                | Self::ContextRead { .. }
                | Self::ContextResolve { .. }
                | Self::ContextHook { .. }
        )
    }

    fn is_context_hook(&self) -> bool {
        matches!(self, Self::ContextHook { .. })
    }
    fn is_schedule_command(&self) -> bool {
        matches!(
            self,
            Self::ScheduleList { .. }
                | Self::ScheduleShow { .. }
                | Self::ScheduleRuns { .. }
                | Self::SchedulePreview { .. }
                | Self::ScheduleCreate { .. }
                | Self::ScheduleUpdate { .. }
                | Self::SchedulePause { .. }
                | Self::ScheduleResume { .. }
                | Self::ScheduleRun { .. }
                | Self::ScheduleDelete { .. }
        )
    }

    fn client_timeout_secs(&self) -> u64 {
        let policy = crate::timeouts::current();
        match self {
            Self::Wait { timeout_secs, .. } => (*timeout_secs)
                .clamp(1, 300)
                .saturating_add(policy.client_control.as_secs()),
            Self::Send { .. }
            | Self::Event { .. }
            | Self::Watch { .. }
            | Self::ScheduleCreate { .. }
            | Self::ScheduleUpdate { .. }
            | Self::SchedulePause { .. }
            | Self::ScheduleResume { .. }
            | Self::ScheduleRun { .. }
            | Self::ScheduleDelete { .. } => policy.cli_mutation_timeout.as_secs(),
            _ => policy.cli_read_timeout.as_secs(),
        }
    }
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
    Status {
        self_host_id: String,
        self_host_name: String,
        status: Box<SessionLiveStatus>,
        timed_out: bool,
    },
    Delivered {
        outcome: Box<SessionSendOutcome>,
    },
    Watched {
        outcome: Box<SessionWatchOutcome>,
    },
    Schedules {
        tasks: Vec<ScheduledTask>,
    },
    ScheduleDetail {
        task: Box<ScheduledTask>,
        runs: Vec<ScheduledRun>,
    },
    ScheduleRuns {
        task_id: String,
        runs: Vec<ScheduledRun>,
        has_more: bool,
    },
    SchedulePreview {
        preview: SchedulePreview,
    },
    ScheduleMutated {
        action: ScheduleActionKind,
        task: Box<ScheduledTask>,
    },
    ScheduleRunStarted {
        task: Box<ScheduledTask>,
        run: Box<ScheduledRun>,
    },
    ContextTask {
        state: Box<TaskContextState>,
    },
    ContextPeers {
        self_host_id: String,
        self_host_name: String,
        hosts: Vec<PeerHostInfo>,
        global_connectors: Vec<ConnectorSummary>,
        peers: Vec<ContextPeerLink>,
    },
    ContextSearch {
        self_host_id: String,
        items: Vec<ContextItemSummary>,
        warnings: Vec<String>,
    },
    ContextItem {
        detail: Box<ContextItemDetail>,
    },
    ContextHookAck,
    Error {
        message: String,
    },
}

/// Provision `state_dir/bin/latte-continue` and bind the authenticated `state_dir/cli.sock`.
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

    let ctx_shim = bin_dir.join(CONTEXT_CLI_BINARY_NAME);
    if ctx_shim.symlink_metadata().is_ok() {
        std::fs::remove_file(&ctx_shim)?;
    }
    std::os::unix::fs::symlink(&exe, &ctx_shim).context("无法创建内部 latte-context 链接")?;

    let socket_path = canonical.join(SOCKET_NAME);
    if let Ok(meta) = socket_path.symlink_metadata() {
        if !std::os::unix::fs::FileTypeExt::is_socket(&meta.file_type()) {
            bail!("cli.sock 被非 socket 文件占用");
        }
        std::fs::remove_file(&socket_path)?;
    }
    let listener = UnixListener::bind(&socket_path)?;
    std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600))?;

    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    token_map()
        .lock()
        .map_err(|_| anyhow::anyhow!("内部 CLI 令牌锁异常"))?
        .insert(canonical, secret);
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

/// Returns true only when `serve()` has provisioned CLI tools in `settings_dir`.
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

/// Returns true when both `serve()` CLI tools are provisioned AND the built-in
/// `Continue Sessions` platform skill is enabled on this host.
pub fn is_sessions_tool_active(settings_dir: &Path) -> bool {
    is_provisioned(settings_dir)
        && crate::skills::is_platform_skill_enabled(
            settings_dir,
            crate::skills::BUILTIN_SESSIONS_ID,
        )
}

/// Returns true when both `serve()` CLI tools are provisioned AND the built-in
/// `Continue Schedules` platform skill is enabled on this host.
pub fn is_schedules_tool_active(settings_dir: &Path) -> bool {
    is_provisioned(settings_dir)
        && crate::skills::is_platform_skill_enabled(
            settings_dir,
            crate::skills::BUILTIN_SCHEDULES_ID,
        )
}

/// Returns true when both `serve()` CLI tools are provisioned AND the built-in
/// `Continue Context` platform skill is enabled on this host.
pub fn is_context_tool_active(settings_dir: &Path) -> bool {
    is_provisioned(settings_dir)
        && crate::skills::is_platform_skill_enabled(settings_dir, crate::skills::BUILTIN_CONTEXT_ID)
        && settings_dir
            .canonicalize()
            .ok()
            .is_some_and(|c| c.join(BIN_DIR_NAME).join(CONTEXT_CLI_BINARY_NAME).exists())
}

/// Pre-allowed `latte-continue` and read-only `latte-context` subcommands for Claude private launch settings.
/// Session access remains gated by per-session HMAC tokens and `@` grants.
/// Schedule write mutations and `latte-context hook` are intentionally excluded!
pub fn claude_allowed_tools(settings_dir: &Path) -> Vec<String> {
    let mut tools = Vec::new();
    if is_context_tool_active(settings_dir) {
        tools.extend([
            "Bash(latte-context task*)".into(),
            "Bash(latte-context peers*)".into(),
            "Bash(latte-context search*)".into(),
            "Bash(latte-context read*)".into(),
            "Bash(latte-context resolve*)".into(),
        ]);
    }
    if is_sessions_tool_active(settings_dir) {
        tools.extend([
            "Bash(latte-continue hosts*)".into(),
            "Bash(latte-continue list*)".into(),
            "Bash(latte-continue ls*)".into(),
            "Bash(latte-continue search*)".into(),
            "Bash(latte-continue show*)".into(),
            "Bash(latte-continue overview*)".into(),
            "Bash(latte-continue turn*)".into(),
            "Bash(latte-continue status*)".into(),
            "Bash(latte-continue wait*)".into(),
            "Bash(latte-continue send*)".into(),
            "Bash(latte-continue event*)".into(),
            "Bash(latte-continue notify*)".into(),
            "Bash(latte-continue watch*)".into(),
        ]);
    }
    if is_schedules_tool_active(settings_dir) {
        tools.extend([
            "Bash(latte-continue schedule list*)".into(),
            "Bash(latte-continue schedule ls*)".into(),
            "Bash(latte-continue schedule show*)".into(),
            "Bash(latte-continue schedule runs*)".into(),
            "Bash(latte-continue schedule preview*)".into(),
            "Bash(latte-continue cron list*)".into(),
            "Bash(latte-continue cron show*)".into(),
            "Bash(latte-continue cron runs*)".into(),
            "Bash(latte-continue cron preview*)".into(),
        ]);
    }
    tools
}

/// Inject `PATH` (`state_dir/bin` prepended), `LATTE_CONTINUE_SOCKET`, and a session-scoped
/// `LATTE_CONTINUE_TOKEN` into a supervised Agent child process when any Continue CLI skill is enabled.
pub fn configure_agent_command(
    command: &mut tokio::process::Command,
    settings_dir: &Path,
    session_id: &str,
) {
    let sessions_on = is_sessions_tool_active(settings_dir);
    let schedules_on = is_schedules_tool_active(settings_dir);
    let context_on = is_context_tool_active(settings_dir);
    if !sessions_on && !schedules_on && !context_on {
        return;
    }
    let Ok(canonical) = settings_dir.canonicalize() else {
        return;
    };
    let Some(secret) = token_map()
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
    let sock_path = canonical.join(SOCKET_NAME);
    if sessions_on || schedules_on {
        let session_token = if session_id.trim().is_empty() {
            secret.clone()
        } else {
            sign_session_token(&secret, session_id.trim())
        };
        command.env(ENV_SOCKET, &sock_path);
        command.env(ENV_TOKEN, session_token);
    }
    if context_on {
        let read_token = sign_context_read_token(&secret, session_id.trim());
        command.env(ENV_CONTEXT_SOCKET, &sock_path);
        command.env(ENV_CONTEXT_TOKEN, read_token);
    }
}

pub(crate) async fn handle_cli_connection(
    stream: UnixStream,
    state_dir: PathBuf,
    service: crate::Service,
) -> Result<()> {
    let secret = token_map()
        .lock()
        .ok()
        .and_then(|guard| guard.get(&state_dir).cloned())
        .context("内部 CLI 令牌未就绪")?;

    let std_stream = stream.into_std()?;
    let caller_liveness =
        peer_sessions::CallerLiveness::from_std_clone(std_stream.try_clone().ok());
    let _release_liveness = peer_sessions::ReleaseCallerLiveness(caller_liveness.clone());
    let stream = UnixStream::from_std(std_stream)?;
    let (reader, mut writer) = stream.into_split();
    let mut lines = FramedRead::new(reader, LinesCodec::new_with_max_length(128 * 1024));
    let Some(line) = tokio::time::timeout(Duration::from_secs(5), lines.next()).await? else {
        return Ok(());
    };
    let line = line?;
    let response = match serde_json::from_str::<CliWireRequest>(&line) {
        Ok(req) if req.command.is_context_command() => {
            if !crate::skills::is_platform_skill_enabled(
                &state_dir,
                crate::skills::BUILTIN_CONTEXT_ID,
            ) {
                CliWireResponse::Error {
                    message: "当前主机已在「技能 → 平台内置」中禁用 Continue Context，请重新启用后再调用此工具".into(),
                }
            } else {
                match verify_context_caller_token(&secret, &req.token) {
                    Some(grant) if req.command.is_context_hook() && !grant.allow_hook => {
                        CliWireResponse::Error {
                            message: "permission_denied: 只读上下文会话令牌（perm=read）禁止调用 `latte-context hook` 或执行写入操作".into(),
                        }
                    }
                    Some(grant) => {
                        dispatch_cli_command(
                            req.command,
                            grant.session_id.as_deref(),
                            &service,
                            &caller_liveness,
                        )
                        .await
                    }
                    None => CliWireResponse::Error {
                        message: "latte-context 会话令牌无效或已过期".into(),
                    },
                }
            }
        }
        Ok(req) => {
            let skill_enabled = if req.command.is_schedule_command() {
                crate::skills::is_platform_skill_enabled(
                    &state_dir,
                    crate::skills::BUILTIN_SCHEDULES_ID,
                )
            } else {
                crate::skills::is_platform_skill_enabled(
                    &state_dir,
                    crate::skills::BUILTIN_SESSIONS_ID,
                )
            };
            if !skill_enabled {
                let name = if req.command.is_schedule_command() {
                    "Continue Schedules"
                } else {
                    "Continue Sessions"
                };
                CliWireResponse::Error {
                    message: format!(
                        "当前主机已在「技能 → 平台内置」中禁用 {name}，请重新启用后再调用此工具"
                    ),
                }
            } else {
                match verify_caller_token(&secret, &req.token) {
                    Some(caller_session_id) => {
                        dispatch_cli_command(
                            req.command,
                            caller_session_id.as_deref(),
                            &service,
                            &caller_liveness,
                        )
                        .await
                    }
                    None => CliWireResponse::Error {
                        message: "latte-continue 会话令牌无效或已过期".into(),
                    },
                }
            }
        }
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

async fn session_status(
    service: &crate::Service,
    caller: Option<&str>,
    reference: &str,
    wait: Option<Duration>,
) -> Result<(SessionLiveStatus, bool)> {
    let deadline = Instant::now() + wait.unwrap_or_default();
    let (host, id) = peer_sessions::parse_session_ref(reference)?;
    let (self_id, name) = service.peer_hub.self_identity();
    let local = host
        .as_deref()
        .is_none_or(|h| peer_sessions::is_self_selector(h, &self_id, &name));
    let mut changes = if wait.is_some() && local {
        peer_sessions::require_session_grant(
            &service.database,
            &service.peer_hub,
            caller,
            host.as_deref(),
            &id,
        )?;
        Some(db(&service.database, |s| Ok(s.subscribe_execution(&id)))?)
    } else {
        None
    };
    loop {
        // Read the full, authorized status only on entry, a possible exit, or timeout.
        let status = peer_sessions::federated_status(service, caller, reference).await?;
        let done = (!status.agent_session_busy
            && (status.queued_messages == 0 || status.queue_paused))
            || status.pending_approval
            || status.pending_question;
        if wait.is_none() || done || Instant::now() >= deadline {
            return Ok((status, wait.is_some() && !done));
        }
        if let Some(rx) = &mut changes {
            while let Ok(Ok(())) = tokio::time::timeout_at(deadline, rx.changed()).await {
                let state = rx.borrow_and_update().clone();
                if state.is_none_or(|state| {
                    state.needs_input
                        || (state.queue_idle
                            && !service.state_hub.runtime_status(&id, &state.status).1)
                }) {
                    break;
                }
            }
        } else {
            // Existing remote bridges expose Status only.
            tokio::time::sleep_until(deadline.min(Instant::now() + Duration::from_millis(350)))
                .await;
        }
    }
}

async fn dispatch_cli_command(
    command: CliCommand,
    caller_session_id: Option<&str>,
    service: &crate::Service,
    caller_liveness: &peer_sessions::CallerLiveness,
) -> CliWireResponse {
    let (self_host_id, self_host_name) = service.peer_hub.self_identity();
    match command {
        CliCommand::Hosts => match peer_sessions::federated_hosts(service).await {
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
                service,
                caller_session_id,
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
                service,
                caller_session_id,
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
                service,
                caller_session_id,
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
            match peer_sessions::federated_turn(service, caller_session_id, &reference, turn_index)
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
        CliCommand::Status { ref reference } | CliCommand::Wait { ref reference, .. } => {
            let wait = match command {
                CliCommand::Wait { timeout_secs, .. } => {
                    Some(Duration::from_secs(timeout_secs.clamp(1, 300)))
                }
                _ => None,
            };
            match session_status(service, caller_session_id, reference, wait).await {
                Ok((status, timed_out)) => CliWireResponse::Status {
                    self_host_id,
                    self_host_name,
                    status: Box::new(status),
                    timed_out,
                },
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::Send { reference, message } => {
            let Some(caller_id) = caller_session_id else {
                return CliWireResponse::Error {
                    message: "当前调用缺少源对话身份，无法跨会话发送消息".into(),
                };
            };
            let start_deadline =
                tokio::time::Instant::now() + peer_sessions::PeerHub::MUTATION_START_BUDGET;
            let result = async {
                let (host_sel, target_sid) = peer_sessions::parse_session_ref(&reference)?;
                peer_sessions::require_session_grant(
                    &service.database,
                    &service.peer_hub,
                    Some(caller_id),
                    host_sel.as_deref(),
                    &target_sid,
                )?;
                let redactor = peer_sessions::host_redactor(&service.providers);
                let caller = db(&service.database, |store| {
                    peer_sessions::caller_provenance(
                        store,
                        &redactor,
                        &self_host_id,
                        &self_host_name,
                        caller_id,
                    )
                })?;
                if host_sel.as_deref().is_none_or(|sel| {
                    sel.eq_ignore_ascii_case("self")
                        || sel == self_host_id
                        || sel.eq_ignore_ascii_case(&self_host_name)
                }) && target_sid == caller_id
                {
                    bail!("不能向当前对话自身发送跨会话消息");
                }
                if caller_liveness.is_disconnected()
                    || tokio::time::Instant::now() >= start_deadline
                {
                    bail!("跨会话消息投递准备超时，消息未发送；请稍后重试");
                }
                let redacted_message = peer_sessions::redact_outbound_text(&redactor, &message);
                crate::deliver_caller_message(
                    service,
                    host_sel,
                    target_sid,
                    None,
                    caller,
                    redacted_message,
                    (Some(start_deadline), caller_liveness),
                )
                .await
            }
            .await;
            match result {
                Ok(outcome) => CliWireResponse::Delivered {
                    outcome: Box::new(outcome),
                },
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::Event { reference, text } => {
            let Some(caller_id) = caller_session_id else {
                return CliWireResponse::Error {
                    message: "当前调用缺少源对话身份，无法跨会话发送事件".into(),
                };
            };
            let start_deadline =
                tokio::time::Instant::now() + peer_sessions::PeerHub::MUTATION_START_BUDGET;
            match peer_sessions::federated_deliver_notice(
                &service.database,
                &service.providers,
                &service.peer_hub,
                caller_id,
                &reference,
                &text,
                (Some(start_deadline), caller_liveness),
            )
            .await
            {
                Ok(outcome) => CliWireResponse::Delivered {
                    outcome: Box::new(outcome),
                },
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::Watch {
            reference,
            mode,
            note,
        } => {
            let Some(caller_id) = caller_session_id else {
                return CliWireResponse::Error {
                    message: "当前调用缺少源对话身份，无法订阅完成通知".into(),
                };
            };
            let start_deadline =
                tokio::time::Instant::now() + peer_sessions::PeerHub::MUTATION_START_BUDGET;
            match peer_sessions::federated_watch(
                service,
                caller_id,
                &reference,
                mode,
                note,
                (Some(start_deadline), caller_liveness),
            )
            .await
            {
                Ok(outcome) => CliWireResponse::Watched {
                    outcome: Box::new(outcome),
                },
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::ScheduleList { scope, status } => {
            let include_disabled = status != "enabled";
            let res = db(&service.database, |d| {
                let (project_filter, session_filter) = match (scope.as_str(), caller_session_id) {
                    ("session", Some(sid)) => (None, Some(sid.to_owned())),
                    ("project", Some(sid)) => {
                        let sess = d.session(sid)?;
                        let kind = d.project_kind(&sess.project_id)?;
                        if kind == WorkspaceKind::Project {
                            (Some(sess.project_id), None)
                        } else {
                            (None, Some(sid.to_owned()))
                        }
                    }
                    _ => (None, None),
                };
                let mut tasks = d.list_scheduled_tasks(
                    project_filter.as_deref(),
                    session_filter.as_deref(),
                    include_disabled,
                    false,
                )?;
                if status == "paused" {
                    tasks.retain(|t| t.status != continue_protocol::ScheduledTaskStatus::Enabled);
                }
                Ok(tasks)
            });
            match res {
                Ok(tasks) => CliWireResponse::Schedules { tasks },
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::ScheduleShow { task_id, runs } => {
            let limit = usize::try_from(runs).unwrap_or(10).clamp(1, 50);
            match db(&service.database, |d| {
                let task = d.get_scheduled_task(&task_id)?;
                let (history, _) = d.list_scheduled_runs(&task_id, limit, None)?;
                Ok((task, history))
            }) {
                Ok((task, runs)) => CliWireResponse::ScheduleDetail {
                    task: Box::new(task),
                    runs,
                },
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::ScheduleRuns { task_id, limit } => {
            let limit = usize::try_from(limit).unwrap_or(20).clamp(1, 100);
            match db(&service.database, |d| {
                d.list_scheduled_runs(&task_id, limit, None)
            }) {
                Ok((runs, has_more)) => CliWireResponse::ScheduleRuns {
                    task_id,
                    runs,
                    has_more,
                },
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::SchedulePreview {
            cron: cron_expr,
            every,
            at,
            tz,
            count,
        } => {
            let timezone = tz.unwrap_or_else(|| service.scheduler.default_timezone());
            match build_schedule_spec(
                cron_expr.as_deref(),
                every.as_deref(),
                at.as_deref(),
                &timezone,
            ) {
                Ok(spec) => {
                    let preview = cron::preview_schedule(
                        &spec,
                        &timezone,
                        cron::now_secs(),
                        usize::try_from(count).unwrap_or(3),
                    );
                    CliWireResponse::SchedulePreview { preview }
                }
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::ScheduleCreate {
            name,
            prompt,
            cron: cron_expr,
            every,
            at,
            tz,
            project,
            session_mode,
            overlap,
            misfire,
            timeout_secs,
            max_runs,
            paused,
        } => {
            let timezone = tz.unwrap_or_else(|| service.scheduler.default_timezone());
            let spec = match build_schedule_spec(
                cron_expr.as_deref(),
                every.as_deref(),
                at.as_deref(),
                &timezone,
            ) {
                Ok(s) => s,
                Err(error) => {
                    return CliWireResponse::Error {
                        message: format!("{error:#}"),
                    };
                }
            };
            let created = db(&service.database, |d| {
                let caller = ensure_schedule_write_allowed(d, caller_session_id, true)?;
                let project_id = resolve_cli_project_scope(d, caller.as_ref(), &project)?;
                let target_session_id = match session_mode {
                    ScheduleSessionMode::TargetSession => caller.as_ref().map(|s| s.id.clone()),
                    _ => None,
                };
                let (agent, model, effort, permission_mode, provider_selection, provider_name) =
                    if let Some(sess) = &caller {
                        (
                            sess.agent.clone(),
                            sess.model.clone(),
                            sess.effort,
                            sess.permission_mode.clone(),
                            sess.provider_selection.clone(),
                            sess.provider_name.clone(),
                        )
                    } else {
                        ("claude".to_owned(), None, None, None, None, None)
                    };
                let input = ScheduledTaskInput {
                    project_id,
                    name: name.unwrap_or_default(),
                    prompt,
                    spec,
                    timezone,
                    agent,
                    model,
                    effort,
                    permission_mode,
                    provider_selection,
                    provider_name,
                    session_mode,
                    target_session_id,
                    overlap_policy: overlap,
                    misfire_policy: misfire,
                    timeout_secs,
                    max_runs,
                    expires_at: None,
                    max_consecutive_failures: None,
                    notify_policy: ScheduleNotifyPolicy::ErrorsAndWaiting,
                    enabled: Some(!paused),
                };
                let task = d.create_scheduled_task(
                    &service.state_dir,
                    input,
                    caller.as_ref().map(|s| s.id.clone()),
                )?;
                if let Some(sess) = &caller {
                    emit_schedule_action_event(d, &sess.id, ScheduleActionKind::Created, &task)?;
                }
                Ok(task)
            });
            match created {
                Ok(task) => {
                    service.scheduler.notify();
                    CliWireResponse::ScheduleMutated {
                        action: ScheduleActionKind::Created,
                        task: Box::new(task),
                    }
                }
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::ScheduleUpdate {
            task_id,
            name,
            prompt,
            cron: cron_expr,
            every,
            at,
            tz,
            project,
            session_mode,
            overlap,
            misfire,
            timeout_secs,
            max_runs,
        } => {
            let updated = db(&service.database, |d| {
                let caller = ensure_schedule_write_allowed(d, caller_session_id, true)?;
                let existing = d.get_scheduled_task(&task_id)?;
                if let Some(sess) = caller.as_ref() {
                    ensure_schedule_task_authorized(d, sess, &existing, true)?;
                }
                let timezone = tz.unwrap_or_else(|| existing.timezone.clone());
                let spec = if cron_expr.is_some() || every.is_some() || at.is_some() {
                    build_schedule_spec(
                        cron_expr.as_deref(),
                        every.as_deref(),
                        at.as_deref(),
                        &timezone,
                    )?
                } else {
                    existing.spec.clone()
                };
                let project_id = match project.as_deref() {
                    Some(scope) => resolve_cli_project_scope(d, caller.as_ref(), scope)?,
                    None => existing.project_id.clone(),
                };
                let new_mode = session_mode.unwrap_or(existing.session_mode);
                let target_session_id = match new_mode {
                    ScheduleSessionMode::TargetSession => {
                        if let Some(sess) = caller.as_ref() {
                            if existing.session_mode == ScheduleSessionMode::TargetSession
                                && existing.target_session_id.as_deref() == Some(sess.id.as_str())
                            {
                                existing.target_session_id.clone()
                            } else {
                                Some(sess.id.clone())
                            }
                        } else {
                            existing.target_session_id.clone()
                        }
                    }
                    ScheduleSessionMode::DedicatedSession => None,
                    ScheduleSessionMode::NewSession => None,
                };
                let input = ScheduledTaskInput {
                    project_id,
                    name: name.unwrap_or_else(|| existing.name.clone()),
                    prompt: prompt.unwrap_or_else(|| existing.prompt.clone()),
                    spec,
                    timezone,
                    agent: existing.agent.clone(),
                    model: existing.model.clone(),
                    effort: existing.effort,
                    permission_mode: existing.permission_mode.clone(),
                    provider_selection: existing.provider_selection.clone(),
                    provider_name: existing.provider_name.clone(),
                    session_mode: new_mode,
                    target_session_id,
                    overlap_policy: overlap.unwrap_or(existing.overlap_policy),
                    misfire_policy: misfire.unwrap_or(existing.misfire_policy.clone()),
                    timeout_secs: timeout_secs.or(Some(existing.timeout_secs)),
                    max_runs: max_runs.or(existing.max_runs),
                    expires_at: existing.expires_at,
                    max_consecutive_failures: Some(existing.max_consecutive_failures),
                    notify_policy: existing.notify_policy,
                    enabled: Some(
                        existing.status == continue_protocol::ScheduledTaskStatus::Enabled,
                    ),
                };
                let task = d.update_scheduled_task(&service.state_dir, &task_id, input)?;
                if let Some(sess) = &caller {
                    emit_schedule_action_event(d, &sess.id, ScheduleActionKind::Updated, &task)?;
                }
                Ok(task)
            });
            match updated {
                Ok(task) => {
                    service.scheduler.notify();
                    CliWireResponse::ScheduleMutated {
                        action: ScheduleActionKind::Updated,
                        task: Box::new(task),
                    }
                }
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::SchedulePause { task_id } => {
            let res = db(&service.database, |d| {
                let caller = ensure_schedule_write_allowed(d, caller_session_id, false)?;
                let existing = d.get_scheduled_task(&task_id)?;
                if let Some(sess) = caller.as_ref() {
                    ensure_schedule_task_authorized(d, sess, &existing, false)?;
                }
                let task = d.set_scheduled_task_enabled(&task_id, false)?;
                if let Some(sess) = &caller {
                    emit_schedule_action_event(d, &sess.id, ScheduleActionKind::Paused, &task)?;
                }
                Ok(task)
            });
            match res {
                Ok(task) => {
                    service.scheduler.notify();
                    CliWireResponse::ScheduleMutated {
                        action: ScheduleActionKind::Paused,
                        task: Box::new(task),
                    }
                }
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::ScheduleResume { task_id } => {
            let res = db(&service.database, |d| {
                let caller = ensure_schedule_write_allowed(d, caller_session_id, true)?;
                let existing = d.get_scheduled_task(&task_id)?;
                if let Some(sess) = caller.as_ref() {
                    ensure_schedule_task_authorized(d, sess, &existing, true)?;
                }
                let task = d.set_scheduled_task_enabled(&task_id, true)?;
                if let Some(sess) = &caller {
                    emit_schedule_action_event(d, &sess.id, ScheduleActionKind::Resumed, &task)?;
                }
                Ok(task)
            });
            match res {
                Ok(task) => {
                    service.scheduler.notify();
                    CliWireResponse::ScheduleMutated {
                        action: ScheduleActionKind::Resumed,
                        task: Box::new(task),
                    }
                }
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::ScheduleRun { task_id } => {
            let prep = db(&service.database, |d| {
                let caller = ensure_schedule_write_allowed(d, caller_session_id, true)?;
                let existing = d.get_scheduled_task(&task_id)?;
                if let Some(sess) = caller.as_ref() {
                    ensure_schedule_task_authorized(d, sess, &existing, true)?;
                }
                let claimed = d.prepare_manual_run(&task_id, cron::now_secs())?;
                Ok((caller, claimed))
            });
            match prep {
                Ok((caller, claimed)) => {
                    let task_snapshot = claimed.task.clone();
                    match crate::scheduler::execute_claimed_trigger(service.clone(), claimed).await
                    {
                        Ok(run) => {
                            if let Some(sess) = &caller {
                                let _ = db(&service.database, |d| {
                                    emit_schedule_action_event(
                                        d,
                                        &sess.id,
                                        ScheduleActionKind::Triggered,
                                        &task_snapshot,
                                    )
                                });
                            }
                            CliWireResponse::ScheduleRunStarted {
                                task: Box::new(task_snapshot),
                                run: Box::new(run),
                            }
                        }
                        Err(error) => CliWireResponse::Error {
                            message: format!("{error:#}"),
                        },
                    }
                }
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::ScheduleDelete { task_id } => {
            let res = db(&service.database, |d| {
                let caller = ensure_schedule_write_allowed(d, caller_session_id, true)?;
                let existing = d.get_scheduled_task(&task_id)?;
                if let Some(sess) = caller.as_ref() {
                    ensure_schedule_task_authorized(d, sess, &existing, false)?;
                }
                let task = d.delete_scheduled_task(&task_id)?;
                if let Some(sess) = &caller {
                    emit_schedule_action_event(d, &sess.id, ScheduleActionKind::Deleted, &task)?;
                }
                Ok(task)
            });
            match res {
                Ok(task) => {
                    service.scheduler.notify();
                    CliWireResponse::ScheduleMutated {
                        action: ScheduleActionKind::Deleted,
                        task: Box::new(task),
                    }
                }
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::ContextTask => {
            let sid = caller_session_id.unwrap_or("standalone");
            let project_id = db(&service.database, |d| {
                Ok(d.session(sid)
                    .ok()
                    .map(|s| s.project_id)
                    .unwrap_or_default())
            })
            .unwrap_or_default();
            match service.context_store.get_task_state(sid, &project_id) {
                Ok(state) => CliWireResponse::ContextTask {
                    state: Box::new(state),
                },
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::ContextPeers => {
            match service.federated_context_peers(caller_session_id).await {
                Ok((hosts, global_connectors, peers)) => CliWireResponse::ContextPeers {
                    self_host_id,
                    self_host_name,
                    hosts,
                    global_connectors,
                    peers,
                },
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::ContextSearch {
            query,
            scope,
            kind,
            limit,
        } => {
            match service
                .federated_context_search(
                    &query,
                    scope.as_deref(),
                    None,
                    caller_session_id,
                    None,
                    kind.as_deref(),
                    limit,
                    None,
                )
                .await
            {
                Ok((items, warnings)) => CliWireResponse::ContextSearch {
                    self_host_id,
                    items,
                    warnings,
                },
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::ContextRead {
            uri,
            section,
            offset,
        } => {
            match service
                .federated_context_read(
                    &uri,
                    None,
                    caller_session_id,
                    section.as_deref(),
                    offset,
                    false,
                    None,
                )
                .await
            {
                Ok(detail) => CliWireResponse::ContextItem {
                    detail: Box::new(detail),
                },
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::ContextResolve { url } => {
            match service
                .federated_context_resolve(&url, None, caller_session_id, None, None)
                .await
            {
                Ok(detail) => CliWireResponse::ContextItem {
                    detail: Box::new(detail),
                },
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
        CliCommand::ContextHook {
            event,
            payload_json,
        } => {
            match service.handle_context_hook_ingest(
                caller_session_id,
                &event,
                payload_json.as_deref(),
            ) {
                Ok(_) => CliWireResponse::ContextHookAck,
                Err(error) => CliWireResponse::Error {
                    message: format!("{error:#}"),
                },
            }
        }
    }
}

fn ensure_schedule_write_allowed(
    d: &store::Store,
    caller_session_id: Option<&str>,
    block_inside_scheduled_run: bool,
) -> Result<Option<continue_protocol::Session>> {
    let Some(sid) = caller_session_id else {
        return Ok(None);
    };
    if d.side_parent(sid)?.is_some() {
        bail!("侧边聊天不支持创建或修改定时任务，请在主对话中操作");
    }
    if block_inside_scheduled_run && d.is_scheduled_run_session(sid)? {
        bail!("定时任务执行期间禁止递归创建、修改、启用或触发定时任务");
    }
    Ok(Some(d.session(sid)?))
}

/// Conservative monotonic privilege rank for known permission modes across all agents.
/// Unknown non-empty modes return `None` so both caller and target fail closed.
fn known_permission_privilege_rank(mode: Option<&str>) -> Option<u8> {
    match mode.map(str::trim).filter(|s| !s.is_empty()) {
        Some("plan" | "read-only" | "readOnly" | "ask") => Some(0),
        None | Some("default" | "manual" | "on-request" | "untrusted") => Some(1),
        Some("acceptEdits" | "accept_edits" | "workspace-write" | "autoEdit" | "auto-edit") => {
            Some(2)
        }
        Some("dontAsk" | "dont_ask" | "auto") => Some(3),
        Some(
            "bypassPermissions" | "bypass_permissions" | "danger-full-access" | "full-access"
            | "yolo" | "allow-all" | "force",
        ) => Some(4),
        Some(_) => None,
    }
}

fn ensure_schedule_task_authorized(
    d: &store::Store,
    caller: &continue_protocol::Session,
    target: &continue_protocol::ScheduledTask,
    check_execution_identity: bool,
) -> Result<()> {
    let Some(caller_rank) = known_permission_privilege_rank(caller.permission_mode.as_deref())
    else {
        bail!("权限不足：当前对话权限模式未识别，禁止通过 CLI 操作定时任务");
    };
    let Some(target_rank) = known_permission_privilege_rank(target.permission_mode.as_deref())
    else {
        bail!("权限不足：目标定时任务权限模式未识别，请在桌面端定时任务页面操作");
    };
    if target_rank > caller_rank {
        bail!("权限不足：目标定时任务的执行权限高于当前对话，请在桌面端定时任务页面操作");
    }
    if let Some(task_pid) = target.project_id.as_deref() {
        let caller_is_same_project = caller.project_id == task_pid
            && d.project_kind(&caller.project_id)? == WorkspaceKind::Project;
        if !caller_is_same_project {
            bail!("权限不足：当前对话无权操作绑定到其他项目的定时任务");
        }
    }
    if target.session_mode == ScheduleSessionMode::TargetSession {
        let owns_target = target.target_session_id.as_deref() == Some(caller.id.as_str())
            || target.created_by_session_id.as_deref() == Some(caller.id.as_str());
        if !owns_target {
            bail!("权限不足：不能从其他对话操作绑定到指定对话的定时任务");
        }
    }
    if check_execution_identity {
        if target.agent != caller.agent {
            bail!(
                "权限不足：不能从当前对话修改、启用或触发使用其他 Agent（{}）的定时任务",
                target.agent
            );
        }
        if !crate::schedule_store::providers_equivalent(
            target.provider_selection.as_ref(),
            caller.provider_selection.as_ref(),
        ) {
            bail!("权限不足：目标定时任务的 Provider 与当前对话不一致，禁止借用其他 Provider 凭据");
        }
    }
    Ok(())
}

fn resolve_cli_project_scope(
    d: &store::Store,
    caller: Option<&continue_protocol::Session>,
    scope: &str,
) -> Result<Option<String>> {
    match scope.trim().to_ascii_lowercase().as_str() {
        "" | "none" => Ok(None),
        "current" => {
            let Some(sess) = caller else {
                return Ok(None);
            };
            if d.project_kind(&sess.project_id)? == WorkspaceKind::Project {
                Ok(Some(sess.project_id.clone()))
            } else {
                Ok(None)
            }
        }
        other => bail!(
            "`--project` 仅支持 `none`（默认，不绑定项目）或 `current`（当前对话所属项目），不支持 `{other}`"
        ),
    }
}

fn build_schedule_spec(
    cron_expr: Option<&str>,
    every: Option<&str>,
    at: Option<&str>,
    tz: &str,
) -> Result<ScheduleSpec> {
    let provided =
        usize::from(cron_expr.is_some()) + usize::from(every.is_some()) + usize::from(at.is_some());
    if provided == 0 {
        bail!("请指定一种触发方式：`--cron <5段表达式>`、`--every <间隔如 30m>` 或 `--at <时间>`");
    }
    if provided > 1 {
        bail!("`--cron`、`--every` 和 `--at` 只能同时指定一个");
    }
    if let Some(expr) = cron_expr {
        Ok(ScheduleSpec::Cron {
            expression: expr.trim().to_owned(),
        })
    } else if let Some(dur) = every {
        Ok(ScheduleSpec::Interval {
            every_secs: cron::parse_duration_secs(dur)?,
        })
    } else if let Some(raw_at) = at {
        Ok(ScheduleSpec::Once {
            run_at: cron::parse_once_timestamp(raw_at, tz)?,
        })
    } else {
        unreachable!()
    }
}

fn emit_schedule_action_event(
    d: &store::Store,
    session_id: &str,
    action: ScheduleActionKind,
    task: &ScheduledTask,
) -> Result<()> {
    d.event(
        session_id,
        EventKind::ScheduleAction {
            action,
            task_id: task.id.clone(),
            task_name: task.name.clone(),
            schedule_summary: task.schedule_summary.clone(),
            timezone: task.timezone.clone(),
            next_run_at: task.next_run_at,
            session_mode: task.session_mode,
            project_id: task.project_id.clone(),
            project_name: task.project_name.clone(),
            agent: Some(task.agent.clone()),
            permission_mode: task.permission_mode.clone(),
            status: task.status,
        },
    )?;
    Ok(())
}

/// Background dispatcher that settles one-shot `peer_session_watchers` when target turns complete.
pub(crate) async fn run_watcher_loop(service: crate::Service) {
    let mut reconnect = service.peer_hub.subscribe_reconnect();
    let mut targets = HashMap::<String, peer_sessions::WatchTarget>::new();
    let mut pending = std::collections::VecDeque::new();
    // A slow bridge must not serialize unrelated notices. Keep each watcher in
    // flight until its outcome is persisted, including across reconnects.
    const MAX_DELIVERIES: usize = 4;
    let mut deliveries = futures_util::stream::FuturesUnordered::new();
    let mut in_flight = std::collections::HashSet::new();
    // Storage errors must not block other targets or consume their wakeups.
    let mut retries = futures_util::stream::FuturesUnordered::new();
    let retry = |id: String| async move {
        tokio::time::sleep(Duration::from_secs(1)).await;
        id
    };
    let mut restore = true;
    loop {
        if restore {
            let reset = service.peer_hub.has_bridge();
            match crate::runtime::db_async(&service.database, move |store| {
                if reset {
                    peer_sessions::reset_watcher_backoffs(store)?;
                }
                peer_sessions::watcher_targets(store)
            })
            .await
            {
                Ok(ids) => {
                    targets.clear();
                    retries.clear();
                    pending.extend(ids);
                    restore = false;
                }
                Err(error) => {
                    tracing::warn!(%error, "failed to restore session watchers");
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    continue;
                }
            }
        }
        tokio::select! {
            biased;
            Some((id, target, result)) = deliveries.next() => {
                in_flight.remove(&id);
                if let Err(error) = result {
                    tracing::warn!(%error, "failed to persist watcher delivery");
                    retries.push(retry(target));
                } else {
                    // Re-read this target to arm backoff or pick up remaining watchers.
                    pending.push_back(target);
                }
                continue;
            }
            _ = async {
                if pending.is_empty() {
                    let mut waits = targets.iter_mut()
                        .map(|(id, target)| target.wait(&service.state_hub, id))
                        .collect::<futures_util::stream::FuturesUnordered<_>>();
                    tokio::select! {
                        Some(id) = waits.next() => pending.push_back(id),
                        Some(id) = retries.next() => pending.push_back(id),
                        ids = service.peer_hub.new_targets() => pending.extend(ids),
                        Ok(()) = reconnect.changed() => restore = true,
                    }
                }
            }, if in_flight.len() < MAX_DELIVERIES => {}
        }
        let Some(target) = pending.pop_front() else {
            continue;
        };
        let (self_id, self_name) = service.peer_hub.self_identity();
        let redactor = std::sync::Arc::new(peer_sessions::host_redactor(&service.providers));
        let (id, secrets) = (target.clone(), redactor.clone());
        let result = crate::runtime::db_async(&service.database, move |store| {
            peer_sessions::collect_ready_watchers(store, &id, &secrets, (&self_id, &self_name))
        })
        .await;
        targets.remove(&target);
        let ready = match result {
            Ok((ready, next)) => {
                if let Some(next) = next {
                    targets.insert(target, next);
                }
                ready
            }
            Err(error) => {
                tracing::warn!(%error, "failed to settle session watcher");
                retries.push(retry(target));
                continue;
            }
        };
        for item in ready {
            if in_flight.len() == MAX_DELIVERIES && !in_flight.contains(&item.id) {
                // Any delivery can free a slot, even one for a different target.
                pending.push_back(item.caller.session_id);
                break;
            }
            if in_flight.insert(item.id.clone()) {
                deliveries.push(deliver_watcher(&service, item, redactor.clone()));
            }
        }
    }
}

async fn deliver_watcher(
    service: &crate::Service,
    item: peer_sessions::ReadyWatcherNotification,
    redactor: std::sync::Arc<crate::redaction::Redactor>,
) -> (String, String, Result<()>) {
    let self_id = &item.caller.host_id;
    let sub_is_self = item.subscriber_host_id == *self_id
        || item.subscriber_host_id.eq_ignore_ascii_case("self")
        || (self_id == "local"
            && (item.subscriber_host_id.eq_ignore_ascii_case("local")
                || item.subscriber_host_id == "本机"));

    let outcome = match item.mode {
        PeerWatchMode::Notice => {
            let watcher_notice_id = format!("watcher-{}", item.id);
            if sub_is_self {
                match db(&service.database, |store| {
                    peer_sessions::deliver_local_notice_idempotent(
                        store,
                        &redactor,
                        self_id,
                        &item.subscriber_session_id,
                        &item.caller,
                        &item.summary_text,
                        (false, Some(&watcher_notice_id)),
                    )
                }) {
                    Ok(_) => peer_sessions::WatcherDelivery::Delivered,
                    Err(err) => peer_sessions::classify_delivery_error(None, &format!("{err:#}")),
                }
            } else if service.peer_hub.has_bridge() {
                match service
                    .peer_hub
                    .query(Query::DeliverNotice {
                        host_id: item.subscriber_host_id.clone(),
                        session_id: item.subscriber_session_id.clone(),
                        caller: item.caller.clone(),
                        text: item.summary_text.clone(),
                        notice_id: Some(watcher_notice_id),
                    })
                    .await
                {
                    Ok(QueryResult::Delivered { .. }) => peer_sessions::WatcherDelivery::Delivered,
                    Ok(QueryResult::Error { code, message }) => {
                        peer_sessions::classify_delivery_error(Some(&code), &message)
                    }
                    Ok(_) | Err(_) => peer_sessions::WatcherDelivery::TransientFailure,
                }
            } else {
                peer_sessions::WatcherDelivery::TransientFailure
            }
        }
        PeerWatchMode::Wake => match crate::deliver_caller_message(
            service,
            Some(item.subscriber_host_id.clone()),
            item.subscriber_session_id.clone(),
            Some(format!("watcher-{}", item.id)),
            item.caller.clone(),
            item.summary_text.clone(),
            (None, &peer_sessions::CallerLiveness::none()),
        )
        .await
        {
            Ok(_) => peer_sessions::WatcherDelivery::Delivered,
            Err(err) => peer_sessions::classify_delivery_error(None, &format!("{err:#}")),
        },
    };
    let result = db(&service.database, |store| {
        peer_sessions::record_watcher_delivery(store, &item.id, item.retries, outcome)
    });
    (item.id, item.caller.session_id, result)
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
         Continue task conversation tools (for Continue `session://` conversations attached via `@`):\n  \
         hosts                                              List connected & cached hosts\n  \
         list [--host <host|all>] [--query <q>] [--limit N] List @-authorized conversations\n  \
         search <query> [--host <host|all>] [--session REF] Search across @-authorized sessions\n  \
         show <REF> [--turn-offset N] [--turn-limit N]      Read session overview & turns\n  \
         turn <REF> <turn_index>                            Inspect a 1-based turn's tools/changes/subagents\n  \
         status <REF>                                       Query live execution, queue, and prompt state\n  \
         wait <REF> [--timeout <sec>]                       Wait for an active turn to finish or pause\n  \
         send <REF> <message>                               Send a message (wakes idle or queues if running)\n  \
         event <REF> <notice>                               Append a Notice event & mark unread without waking\n  \
         watch <REF> [--mode notice|wake] [--note <text>]   Notify or wake this session when <REF> completes\n\n\
         Continue scheduled tasks (`latte-continue schedule <subcommand>`):\n  \
         schedule list [--scope all|session|project] [--status enabled|paused|all]\n  \
         schedule show <task_id> [--runs N]\n  \
         schedule runs <task_id> [--limit N]\n  \
         schedule preview (--cron <expr> | --every <dur> | --at <time>) [--tz <iana>] [--count N]\n  \
         schedule create --prompt <text> (--cron | --every | --at) [--name <title>] [--tz <iana>] [--project none|current] [--session-mode new|dedicated|current]\n  \
         schedule update <task_id> [--name ...] [--prompt ...] [--cron | --every | --at] [--tz ...]\n  \
         schedule pause|resume|run|delete <task_id>\n\n\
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
        "status" => {
            if filtered.len() != 2 || filtered[1].starts_with('-') {
                bail!("用法：latte-continue status <REF>");
            }
            Ok((
                Some(CliCommand::Status {
                    reference: filtered[1].clone(),
                }),
                json_out,
            ))
        }
        "wait" => {
            let mut reference = None;
            let mut timeout_secs = 60u64;
            let mut i = 1;
            while i < filtered.len() {
                match filtered[i].as_str() {
                    "--timeout" | "-t" => {
                        i += 1;
                        let raw = filtered.get(i).context("--timeout 缺少参数")?;
                        let cleaned = raw.trim().trim_end_matches('s');
                        timeout_secs = cleaned
                            .parse()
                            .context("--timeout 需为正整数秒（如 30 或 30s）")?;
                    }
                    other if other.starts_with('-') => {
                        bail!("未知参数 `{other}`；运行 `latte-continue --help` 查看用法");
                    }
                    val if reference.is_none() => reference = Some(val.to_owned()),
                    other => bail!("多余的位置参数 `{other}`"),
                }
                i += 1;
            }
            let reference =
                reference.context("用法：latte-continue wait <REF> [--timeout <sec>]")?;
            Ok((
                Some(CliCommand::Wait {
                    reference,
                    timeout_secs,
                }),
                json_out,
            ))
        }
        "send" => {
            let mut reference = None;
            let mut message_parts = Vec::new();
            let mut i = 1;
            while i < filtered.len() {
                match filtered[i].as_str() {
                    "--message" | "-m" => {
                        i += 1;
                        message_parts.push(filtered.get(i).context("--message 缺少参数")?.clone());
                    }
                    "--" => {
                        message_parts.extend(filtered[i + 1..].iter().cloned());
                        break;
                    }
                    other if other.starts_with('-') && reference.is_none() => {
                        bail!("未知参数 `{other}`；运行 `latte-continue --help` 查看用法");
                    }
                    val if reference.is_none() => reference = Some(val.to_owned()),
                    word => message_parts.push(word.to_owned()),
                }
                i += 1;
            }
            let reference = reference.context("用法：latte-continue send <REF> <message>")?;
            let message = message_parts.join(" ");
            if message.trim().is_empty() {
                bail!("`latte-continue send` 需要提供要发送的消息正文");
            }
            Ok((Some(CliCommand::Send { reference, message }), json_out))
        }
        "event" | "notify" => {
            let mut reference = None;
            let mut text_parts = Vec::new();
            let mut i = 1;
            while i < filtered.len() {
                match filtered[i].as_str() {
                    "--message" | "-m" | "--text" => {
                        i += 1;
                        text_parts.push(filtered.get(i).context("--message 缺少参数")?.clone());
                    }
                    "--" => {
                        text_parts.extend(filtered[i + 1..].iter().cloned());
                        break;
                    }
                    other if other.starts_with('-') && reference.is_none() => {
                        bail!("未知参数 `{other}`；运行 `latte-continue --help` 查看用法");
                    }
                    val if reference.is_none() => reference = Some(val.to_owned()),
                    word => text_parts.push(word.to_owned()),
                }
                i += 1;
            }
            let reference = reference.context("用法：latte-continue event <REF> <notice>")?;
            let text = text_parts.join(" ");
            if text.trim().is_empty() {
                bail!("`latte-continue event` 需要提供通知事件文本");
            }
            Ok((Some(CliCommand::Event { reference, text }), json_out))
        }
        "watch" => {
            let mut reference = None;
            let mut mode = PeerWatchMode::Notice;
            let mut note = None;
            let mut i = 1;
            while i < filtered.len() {
                match filtered[i].as_str() {
                    "--mode" => {
                        i += 1;
                        let raw = filtered.get(i).context("--mode 缺少参数")?;
                        mode = match raw.to_ascii_lowercase().as_str() {
                            "notice" => PeerWatchMode::Notice,
                            "wake" => PeerWatchMode::Wake,
                            _ => bail!("`--mode` 仅支持 `notice` 或 `wake`"),
                        };
                    }
                    "--wake" => mode = PeerWatchMode::Wake,
                    "--notice" => mode = PeerWatchMode::Notice,
                    "--note" | "-m" => {
                        i += 1;
                        note = Some(filtered.get(i).context("--note 缺少参数")?.clone());
                    }
                    other if other.starts_with('-') => {
                        bail!("未知参数 `{other}`；运行 `latte-continue --help` 查看用法");
                    }
                    val if reference.is_none() => reference = Some(val.to_owned()),
                    other => bail!("多余的位置参数 `{other}`"),
                }
                i += 1;
            }
            let reference = reference
                .context("用法：latte-continue watch <REF> [--mode notice|wake] [--note <text>]")?;
            Ok((
                Some(CliCommand::Watch {
                    reference,
                    mode,
                    note,
                }),
                json_out,
            ))
        }
        "schedule" | "cron" | "sched" => {
            parse_schedule_cli_args(&filtered[1..]).map(|cmd| (cmd, json_out))
        }
        other => bail!("未知子命令 `{other}`；运行 `latte-continue --help` 查看用法"),
    }
}

fn parse_session_mode_flag(raw: &str) -> Result<ScheduleSessionMode> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "new" | "new_session" => Ok(ScheduleSessionMode::NewSession),
        "dedicated" | "dedicated_session" => Ok(ScheduleSessionMode::DedicatedSession),
        "current" | "target" | "target_session" => Ok(ScheduleSessionMode::TargetSession),
        other => bail!("`--session-mode` 仅支持 `new`、`dedicated` 或 `current`（收到 `{other}`）"),
    }
}

fn parse_overlap_flag(raw: &str) -> Result<ScheduleOverlapPolicy> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "skip" => Ok(ScheduleOverlapPolicy::Skip),
        "queue" => Ok(ScheduleOverlapPolicy::Queue),
        "allow" => Ok(ScheduleOverlapPolicy::Allow),
        other => bail!("`--overlap` 仅支持 `skip`、`queue` 或 `allow`（收到 `{other}`）"),
    }
}

fn parse_misfire_flag(raw: &str) -> Result<ScheduleMisfirePolicy> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "skip" => Ok(ScheduleMisfirePolicy::Skip),
        "run_once" | "catchup" => Ok(ScheduleMisfirePolicy::RunOnce { grace_secs: None }),
        other => bail!("`--misfire` 仅支持 `skip` 或 `run_once`（收到 `{other}`）"),
    }
}

fn parse_schedule_cli_args(args: &[String]) -> Result<Option<CliCommand>> {
    if args.is_empty() || matches!(args[0].as_str(), "-h" | "--help" | "help") {
        return Ok(None);
    }
    match args[0].as_str() {
        "list" | "ls" => {
            let mut scope = "all".to_owned();
            let mut status = "all".to_owned();
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--scope" => {
                        i += 1;
                        scope = args
                            .get(i)
                            .context("--scope 缺少参数")?
                            .to_ascii_lowercase();
                    }
                    "--status" => {
                        i += 1;
                        status = args
                            .get(i)
                            .context("--status 缺少参数")?
                            .to_ascii_lowercase();
                    }
                    other => bail!("未知参数 `{other}`"),
                }
                i += 1;
            }
            Ok(Some(CliCommand::ScheduleList { scope, status }))
        }
        "show" | "get" => {
            let mut task_id = None;
            let mut runs = 10u32;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--runs" | "-n" => {
                        i += 1;
                        runs = args
                            .get(i)
                            .context("--runs 缺少参数")?
                            .parse()
                            .context("--runs 需为正整数")?;
                    }
                    other if other.starts_with('-') => bail!("未知参数 `{other}`"),
                    val if task_id.is_none() => task_id = Some(val.to_owned()),
                    other => bail!("多余的参数 `{other}`"),
                }
                i += 1;
            }
            let task_id = task_id.context("用法：latte-continue schedule show <task_id>")?;
            Ok(Some(CliCommand::ScheduleShow { task_id, runs }))
        }
        "runs" | "history" => {
            let mut task_id = None;
            let mut limit = 20u32;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--limit" | "-n" => {
                        i += 1;
                        limit = args
                            .get(i)
                            .context("--limit 缺少参数")?
                            .parse()
                            .context("--limit 需为正整数")?;
                    }
                    other if other.starts_with('-') => bail!("未知参数 `{other}`"),
                    val if task_id.is_none() => task_id = Some(val.to_owned()),
                    other => bail!("多余的参数 `{other}`"),
                }
                i += 1;
            }
            let task_id = task_id.context("用法：latte-continue schedule runs <task_id>")?;
            Ok(Some(CliCommand::ScheduleRuns { task_id, limit }))
        }
        "preview" => {
            let mut cron_expr = None;
            let mut every = None;
            let mut at = None;
            let mut tz = None;
            let mut count = 3u32;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--cron" => {
                        i += 1;
                        cron_expr = Some(args.get(i).context("--cron 缺少参数")?.clone());
                    }
                    "--every" => {
                        i += 1;
                        every = Some(args.get(i).context("--every 缺少参数")?.clone());
                    }
                    "--at" => {
                        i += 1;
                        at = Some(args.get(i).context("--at 缺少参数")?.clone());
                    }
                    "--tz" | "--timezone" => {
                        i += 1;
                        tz = Some(args.get(i).context("--tz 缺少参数")?.clone());
                    }
                    "--count" | "-n" => {
                        i += 1;
                        count = args
                            .get(i)
                            .context("--count 缺少参数")?
                            .parse()
                            .context("--count 需为正整数")?;
                    }
                    other => bail!("未知参数 `{other}`"),
                }
                i += 1;
            }
            Ok(Some(CliCommand::SchedulePreview {
                cron: cron_expr,
                every,
                at,
                tz,
                count,
            }))
        }
        "create" | "add" => {
            let mut name = None;
            let mut prompt = None;
            let mut cron_expr = None;
            let mut every = None;
            let mut at = None;
            let mut tz = None;
            let mut project = "none".to_owned();
            let mut session_mode = ScheduleSessionMode::NewSession;
            let mut overlap = ScheduleOverlapPolicy::Skip;
            let mut misfire = ScheduleMisfirePolicy::Skip;
            let mut timeout_secs = None;
            let mut max_runs = None;
            let mut paused = false;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--name" => {
                        i += 1;
                        name = Some(args.get(i).context("--name 缺少参数")?.clone());
                    }
                    "--prompt" | "-p" | "-m" => {
                        i += 1;
                        prompt = Some(args.get(i).context("--prompt 缺少参数")?.clone());
                    }
                    "--cron" => {
                        i += 1;
                        cron_expr = Some(args.get(i).context("--cron 缺少参数")?.clone());
                    }
                    "--every" => {
                        i += 1;
                        every = Some(args.get(i).context("--every 缺少参数")?.clone());
                    }
                    "--at" => {
                        i += 1;
                        at = Some(args.get(i).context("--at 缺少参数")?.clone());
                    }
                    "--tz" | "--timezone" => {
                        i += 1;
                        tz = Some(args.get(i).context("--tz 缺少参数")?.clone());
                    }
                    "--project" => {
                        i += 1;
                        project = args.get(i).context("--project 缺少参数")?.clone();
                    }
                    "--session-mode" => {
                        i += 1;
                        session_mode = parse_session_mode_flag(
                            args.get(i).context("--session-mode 缺少参数")?,
                        )?;
                    }
                    "--overlap" => {
                        i += 1;
                        overlap = parse_overlap_flag(args.get(i).context("--overlap 缺少参数")?)?;
                    }
                    "--misfire" => {
                        i += 1;
                        misfire = parse_misfire_flag(args.get(i).context("--misfire 缺少参数")?)?;
                    }
                    "--timeout" => {
                        i += 1;
                        let v: u64 = args
                            .get(i)
                            .context("--timeout 缺少参数")?
                            .trim_end_matches('s')
                            .parse()
                            .context("--timeout 需为正整数秒")?;
                        timeout_secs = Some(v);
                    }
                    "--max-runs" => {
                        i += 1;
                        let v: u32 = args
                            .get(i)
                            .context("--max-runs 缺少参数")?
                            .parse()
                            .context("--max-runs 需为正整数")?;
                        max_runs = Some(v);
                    }
                    "--paused" => paused = true,
                    other => bail!("未知参数 `{other}`"),
                }
                i += 1;
            }
            let prompt =
                prompt.context("`latte-continue schedule create` 需要 `--prompt <指令>`")?;
            Ok(Some(CliCommand::ScheduleCreate {
                name,
                prompt,
                cron: cron_expr,
                every,
                at,
                tz,
                project,
                session_mode,
                overlap,
                misfire,
                timeout_secs,
                max_runs,
                paused,
            }))
        }
        "update" | "edit" => {
            let mut task_id = None;
            let mut name = None;
            let mut prompt = None;
            let mut cron_expr = None;
            let mut every = None;
            let mut at = None;
            let mut tz = None;
            let mut project = None;
            let mut session_mode = None;
            let mut overlap = None;
            let mut misfire = None;
            let mut timeout_secs = None;
            let mut max_runs = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--name" => {
                        i += 1;
                        name = Some(args.get(i).context("--name 缺少参数")?.clone());
                    }
                    "--prompt" | "-p" | "-m" => {
                        i += 1;
                        prompt = Some(args.get(i).context("--prompt 缺少参数")?.clone());
                    }
                    "--cron" => {
                        i += 1;
                        cron_expr = Some(args.get(i).context("--cron 缺少参数")?.clone());
                    }
                    "--every" => {
                        i += 1;
                        every = Some(args.get(i).context("--every 缺少参数")?.clone());
                    }
                    "--at" => {
                        i += 1;
                        at = Some(args.get(i).context("--at 缺少参数")?.clone());
                    }
                    "--tz" | "--timezone" => {
                        i += 1;
                        tz = Some(args.get(i).context("--tz 缺少参数")?.clone());
                    }
                    "--project" => {
                        i += 1;
                        project = Some(args.get(i).context("--project 缺少参数")?.clone());
                    }
                    "--session-mode" => {
                        i += 1;
                        session_mode = Some(parse_session_mode_flag(
                            args.get(i).context("--session-mode 缺少参数")?,
                        )?);
                    }
                    "--overlap" => {
                        i += 1;
                        overlap = Some(parse_overlap_flag(
                            args.get(i).context("--overlap 缺少参数")?,
                        )?);
                    }
                    "--misfire" => {
                        i += 1;
                        misfire = Some(parse_misfire_flag(
                            args.get(i).context("--misfire 缺少参数")?,
                        )?);
                    }
                    "--timeout" => {
                        i += 1;
                        let v: u64 = args
                            .get(i)
                            .context("--timeout 缺少参数")?
                            .trim_end_matches('s')
                            .parse()
                            .context("--timeout 需为正整数秒")?;
                        timeout_secs = Some(v);
                    }
                    "--max-runs" => {
                        i += 1;
                        let v: u32 = args
                            .get(i)
                            .context("--max-runs 缺少参数")?
                            .parse()
                            .context("--max-runs 需为正整数")?;
                        max_runs = Some(v);
                    }
                    other if other.starts_with('-') => bail!("未知参数 `{other}`"),
                    val if task_id.is_none() => task_id = Some(val.to_owned()),
                    other => bail!("多余的参数 `{other}`"),
                }
                i += 1;
            }
            let task_id =
                task_id.context("用法：latte-continue schedule update <task_id> [options]")?;
            Ok(Some(CliCommand::ScheduleUpdate {
                task_id,
                name,
                prompt,
                cron: cron_expr,
                every,
                at,
                tz,
                project,
                session_mode,
                overlap,
                misfire,
                timeout_secs,
                max_runs,
            }))
        }
        "pause" | "disable" => {
            let task_id = args
                .get(1)
                .filter(|v| !v.starts_with('-'))
                .cloned()
                .context("用法：latte-continue schedule pause <task_id>")?;
            Ok(Some(CliCommand::SchedulePause { task_id }))
        }
        "resume" | "enable" => {
            let task_id = args
                .get(1)
                .filter(|v| !v.starts_with('-'))
                .cloned()
                .context("用法：latte-continue schedule resume <task_id>")?;
            Ok(Some(CliCommand::ScheduleResume { task_id }))
        }
        "run" | "trigger" => {
            let task_id = args
                .get(1)
                .filter(|v| !v.starts_with('-'))
                .cloned()
                .context("用法：latte-continue schedule run <task_id>")?;
            Ok(Some(CliCommand::ScheduleRun { task_id }))
        }
        "delete" | "rm" | "remove" => {
            let task_id = args
                .get(1)
                .filter(|v| !v.starts_with('-'))
                .cloned()
                .context("用法：latte-continue schedule delete <task_id>")?;
            Ok(Some(CliCommand::ScheduleDelete { task_id }))
        }
        other => bail!("未知 schedule 子命令 `{other}`；运行 `latte-continue --help` 查看用法"),
    }
}

/// Client entrypoint executed when invoked as `latte-continue <subcommand> ...`.
pub async fn run_cli(args: Vec<String>) -> Result<()> {
    let (Some(command), json_out) = parse_cli_args(&args)? else {
        print_usage();
        return Ok(());
    };
    let read_timeout = Duration::from_secs(command.client_timeout_secs());
    let socket = std::env::var_os(ENV_SOCKET)
        .map(PathBuf::from)
        .context("当前环境未注入 LATTE_CONTINUE_SOCKET；此工具仅供 Continue 会话内部调用（或当前主机已禁用 Continue Sessions 技能）")?;
    let token = std::env::var(ENV_TOKEN)
        .context("当前环境未注入 LATTE_CONTINUE_TOKEN；此工具仅供 Continue 会话内部调用（或当前主机已禁用 Continue Sessions 技能）")?;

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
    let line = tokio::time::timeout(read_timeout, lines.next())
        .await
        .context("等待 Continue 会话服务响应超时")?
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

fn print_context_usage() {
    println!(
        "Usage: latte-context <subcommand> [options]\n\n\
         Read-only context commands (pre-authorized inside Continue sessions):\n  \
         task                                                 Inspect active Task Control Block & mounts\n  \
         peers                                                List authorized global connectors & linked peers\n  \
         search <query> [--in <scope>] [--kind <k>] [--limit N] Search project docs, turn history, & scopes\n  \
         read <ctx://...> [--section <slug>] [--offset <N>]   Read provenance-framed context slice\n  \
         resolve <url>                                        Unfurl external URL via matched connector\n\n\
         Lifecycle hook ingestion (host-configured hooks only; 20ms Fail-Open):\n  \
         hook <session-start|prompt|pre-tool|post-tool|pre-compact|stop> [--payload <json>]\n\n\
         Pass `--json` to emit machine-readable JSON."
    );
}

fn parse_context_cli_args(args: &[String]) -> Result<(Option<CliCommand>, bool)> {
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
        "task" => Ok((Some(CliCommand::ContextTask), json_out)),
        "peers" => Ok((Some(CliCommand::ContextPeers), json_out)),
        "search" => {
            let mut scope = None;
            let mut kind = None;
            let mut limit = 20u32;
            let mut query_parts = Vec::new();
            let mut i = 1;
            while i < filtered.len() {
                match filtered[i].as_str() {
                    "--in" | "--scope" => {
                        i += 1;
                        scope = Some(filtered.get(i).context("--in 缺少作用域参数")?.clone());
                    }
                    "--kind" => {
                        i += 1;
                        kind = Some(filtered.get(i).context("--kind 缺少类型参数")?.clone());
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
                        bail!("未知参数 `{other}`；运行 `latte-context --help` 查看用法");
                    }
                    word => query_parts.push(word.to_owned()),
                }
                i += 1;
            }
            let query = query_parts.join(" ");
            if query.trim().is_empty() {
                bail!("`latte-context search` 需要提供搜索关键词");
            }
            Ok((
                Some(CliCommand::ContextSearch {
                    query,
                    scope,
                    kind,
                    limit,
                }),
                json_out,
            ))
        }
        "read" => {
            let mut uri = None;
            let mut section = None;
            let mut offset = None;
            let mut i = 1;
            while i < filtered.len() {
                match filtered[i].as_str() {
                    "--section" | "-s" => {
                        i += 1;
                        section = Some(filtered.get(i).context("--section 缺少参数")?.clone());
                    }
                    "--offset" => {
                        i += 1;
                        offset = Some(
                            filtered
                                .get(i)
                                .context("--offset 缺少参数")?
                                .parse()
                                .context("--offset 需为非负整数")?,
                        );
                    }
                    other if other.starts_with('-') => {
                        bail!("未知参数 `{other}`；运行 `latte-context --help` 查看用法");
                    }
                    val if uri.is_none() => uri = Some(val.to_owned()),
                    other => bail!("多余的位置参数 `{other}`"),
                }
                i += 1;
            }
            let uri = uri.context("`latte-context read` 需要提供 `ctx://...` URI")?;
            Ok((
                Some(CliCommand::ContextRead {
                    uri,
                    section,
                    offset,
                }),
                json_out,
            ))
        }
        "resolve" => {
            let url = filtered
                .get(1)
                .filter(|v| !v.starts_with('-'))
                .cloned()
                .context("`latte-context resolve` 需要提供待解析 URL")?;
            Ok((Some(CliCommand::ContextResolve { url }), json_out))
        }
        "hook" => {
            let event = filtered
                .get(1)
                .filter(|v| !v.starts_with('-'))
                .cloned()
                .unwrap_or_else(|| "post-tool".into());
            let mut payload_json = None;
            let mut i = 2;
            while i < filtered.len() {
                if filtered[i] == "--payload" {
                    i += 1;
                    payload_json = filtered.get(i).cloned();
                }
                i += 1;
            }
            Ok((
                Some(CliCommand::ContextHook {
                    event,
                    payload_json,
                }),
                json_out,
            ))
        }
        other => bail!("未知子命令 `{other}`；运行 `latte-context --help` 查看用法"),
    }
}

/// Client entrypoint executed when invoked as `latte-context <subcommand> ...`.
pub async fn run_context_cli(args: Vec<String>) -> Result<()> {
    let parsed = parse_context_cli_args(&args);
    let is_hook_arg = args.first().map(String::as_str) == Some("hook");
    let (Some(command), json_out) = (match parsed {
        Ok(v) => v,
        Err(_) if is_hook_arg => return Ok(()),
        Err(e) => return Err(e),
    }) else {
        print_context_usage();
        return Ok(());
    };

    if command.is_context_hook() {
        // Strict 20ms Fail-Open latency budget for lifecycle hooks (`latte-context hook`):
        // Socket absence, timeouts, or transient I/O errors exit 0 silently so agent loops never stall.
        // Explicit `permission_denied` (e.g., an agent attempting to invoke `hook` with its read-only
        // `ctxread:` capability token) still surfaces a non-zero exit code.
        let Some(socket) = std::env::var_os(ENV_CONTEXT_SOCKET)
            .or_else(|| std::env::var_os(ENV_SOCKET))
            .map(PathBuf::from)
        else {
            return Ok(());
        };
        let Some(token) = std::env::var(ENV_CONTEXT_TOKEN)
            .ok()
            .or_else(|| std::env::var(ENV_TOKEN).ok())
        else {
            return Ok(());
        };
        let outcome = tokio::time::timeout(Duration::from_millis(20), async move {
            let stream = UnixStream::connect(&socket).await?;
            let (reader, mut writer) = stream.into_split();
            let mut req_bytes = serde_json::to_vec(&CliWireRequest { token, command })?;
            req_bytes.push(b'\n');
            writer.write_all(&req_bytes).await?;
            writer.flush().await?;
            let mut lines = FramedRead::new(reader, LinesCodec::new_with_max_length(16 * 1024));
            if let Some(Ok(line)) = lines.next().await
                && let Ok(CliWireResponse::Error { message }) = serde_json::from_str(&line)
                && message.contains("permission_denied")
            {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    message,
                ));
            }
            Ok::<_, std::io::Error>(())
        })
        .await;
        if let Ok(Err(err)) = outcome
            && err.kind() == std::io::ErrorKind::PermissionDenied
        {
            bail!("{err}");
        }
        return Ok(());
    }

    let read_timeout = Duration::from_secs(command.client_timeout_secs());
    let socket = std::env::var_os(ENV_CONTEXT_SOCKET)
        .or_else(|| std::env::var_os(ENV_SOCKET))
        .map(PathBuf::from)
        .context("当前环境未注入 LATTE_CONTEXT_SOCKET；此工具仅供 Continue 会话内部调用（或当前主机已禁用 Continue Context 技能）")?;
    let token = std::env::var(ENV_CONTEXT_TOKEN)
        .context("当前环境未注入 LATTE_CONTEXT_TOKEN；此工具仅供 Continue 会话内部调用（或当前主机已禁用 Continue Context 技能）")?;

    let stream = tokio::time::timeout(Duration::from_secs(5), UnixStream::connect(&socket))
        .await
        .context("连接 Continue 上下文服务超时")?
        .context("无法连接 Continue 上下文服务")?;
    let (reader, mut writer) = stream.into_split();
    let mut req_bytes = serde_json::to_vec(&CliWireRequest { token, command })?;
    req_bytes.push(b'\n');
    writer.write_all(&req_bytes).await?;
    writer.flush().await?;

    let mut lines = FramedRead::new(reader, LinesCodec::new_with_max_length(MAX_FRAME));
    let line = tokio::time::timeout(read_timeout, lines.next())
        .await
        .context("等待 Continue 上下文服务响应超时")?
        .context("Continue 上下文服务提前关闭连接")??;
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
                println!("No authorized @-referenced Continue task conversations found.");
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
        CliWireResponse::Status {
            self_host_id,
            self_host_name,
            status,
            timed_out,
        } => {
            let meta = &status.meta;
            let cross_note = if meta.host_id != self_host_id {
                format!(
                    " [external host; current execution host is {self_host_name} ({self_host_id})]"
                )
            } else {
                String::new()
            };
            println!(
                "<continue-session-status\n  ref=\"session://{}/{}\"\n  title={:?}\n  origin_host=\"{} ({}){}\"\n  status=\"{:?}\"\n  open=\"{}\"\n  busy=\"{}\"\n  queued=\"{}\"\n  pending_approval=\"{}\"\n  pending_question=\"{}\"\n  active_subagents=\"{}\"\n  active_background_tasks=\"{}\"\n  total_turns=\"{}\"\n  timed_out=\"{}\">",
                meta.host_id,
                meta.session_id,
                neutralize_closing_tags(&meta.title),
                neutralize_closing_tags(&meta.host_name),
                meta.host_id,
                cross_note,
                meta.status,
                status.agent_session_open,
                status.agent_session_busy,
                status.queued_messages,
                status.pending_approval,
                status.pending_question,
                status.active_subagents,
                status.active_background_tasks,
                status.total_turns,
                timed_out,
            );
            if let Some(phase) = status.phase {
                println!("Phase: {phase:?}");
            }
            if status.queue_paused {
                println!(
                    "Queue paused: {}",
                    status.queue_pause_reason.as_deref().unwrap_or("paused")
                );
            }
            if let Some(msg) = &status.status_message {
                println!("Status message: {}", neutralize_closing_tags(msg));
            }
            if let Some(reply) = &status.last_assistant_text {
                println!(
                    "Latest assistant reply:\n{}",
                    neutralize_closing_tags(reply)
                );
            }
            println!("</continue-session-status>");
        }
        CliWireResponse::Delivered { outcome } => {
            println!(
                "Delivered ({:?}, hop={}) to {}/{} ({:?}): {}",
                outcome.delivery,
                outcome.hop,
                outcome.target_host_id,
                outcome.target_session_id,
                outcome.target_title,
                outcome.message
            );
        }
        CliWireResponse::Watched { outcome } => {
            if outcome.already_settled {
                println!(
                    "Target session {}/{} ({:?}) is already settled ({:?}).",
                    outcome.target_host_id,
                    outcome.target_session_id,
                    outcome.target_title,
                    outcome.settled_status
                );
                if outcome.queue_paused == Some(true)
                    && outcome.queued_messages.unwrap_or(0) > 0
                    && !outcome
                        .summary
                        .as_deref()
                        .is_some_and(|s| s.contains("队列状态：已暂停"))
                {
                    println!(
                        "Queue paused ({} queued): {}",
                        outcome.queued_messages.unwrap_or(0),
                        neutralize_closing_tags(
                            outcome.queue_pause_reason.as_deref().unwrap_or("paused")
                        )
                    );
                }
                if let Some(summary) = &outcome.summary {
                    println!("Summary:\n{}", neutralize_closing_tags(summary));
                }
            } else {
                println!(
                    "Registered {:?} completion watcher ({}) on {}/{} ({:?}).",
                    outcome.mode,
                    outcome.watcher_id,
                    outcome.target_host_id,
                    outcome.target_session_id,
                    outcome.target_title
                );
            }
        }
        CliWireResponse::Schedules { tasks } => {
            if tasks.is_empty() {
                println!("No scheduled tasks found.");
                return;
            }
            for task in tasks {
                let next = task
                    .next_run_at
                    .map(|ts| format_ts_in_tz(ts, &task.timezone))
                    .unwrap_or_else(|| "—".to_owned());
                println!(
                    "- {} | {} | {:?} | {} ({}) | next: {}",
                    task.id, task.name, task.status, task.schedule_summary, task.timezone, next
                );
            }
        }
        CliWireResponse::ScheduleDetail { task, runs } => {
            println!("Task: {} ({})", task.name, task.id);
            println!("Status: {:?}", task.status);
            println!("Schedule: {} ({})", task.schedule_summary, task.timezone);
            if let Some(next) = task.next_run_at {
                println!("Next run: {}", format_ts_in_tz(next, &task.timezone));
            }
            println!(
                "Agent: {} | Session mode: {:?} | Project: {}",
                task.agent,
                task.session_mode,
                task.project_name.as_deref().unwrap_or("(none)")
            );
            println!("Prompt: {}", task.prompt);
            if !runs.is_empty() {
                println!("\nRecent runs ({}):", runs.len());
                for run in runs {
                    println!(
                        "- {} | {:?} | {:?} | {}",
                        run.id,
                        run.trigger,
                        run.status,
                        run.summary.as_deref().unwrap_or("")
                    );
                }
            }
        }
        CliWireResponse::ScheduleRuns {
            task_id,
            runs,
            has_more,
        } => {
            println!(
                "Runs for {} ({}{}):",
                task_id,
                runs.len(),
                if has_more { "+" } else { "" }
            );
            for run in runs {
                println!(
                    "- {} | {:?} | {:?} | session={} | {}",
                    run.id,
                    run.trigger,
                    run.status,
                    run.session_id.as_deref().unwrap_or("—"),
                    run.summary.as_deref().unwrap_or("")
                );
            }
        }
        CliWireResponse::SchedulePreview { preview } => {
            if !preview.valid {
                println!(
                    "Invalid schedule: {}",
                    preview.error.as_deref().unwrap_or("unknown error")
                );
                return;
            }
            println!("Summary: {} ({})", preview.summary, preview.timezone);
            if let Some(expr) = &preview.normalized_expr {
                println!("Expression: {expr}");
            }
            println!("Upcoming runs:");
            for ts in &preview.next_runs {
                println!("- {}", format_ts_in_tz(*ts, &preview.timezone));
            }
        }
        CliWireResponse::ScheduleMutated { action, task } => {
            let next = task
                .next_run_at
                .map(|ts| format_ts_in_tz(ts, &task.timezone))
                .unwrap_or_else(|| "—".to_owned());
            println!(
                "{:?} scheduled task '{}' ({}) | {} ({}) | next: {}",
                action, task.name, task.id, task.schedule_summary, task.timezone, next
            );
        }
        CliWireResponse::ScheduleRunStarted { task, run } => {
            println!(
                "Triggered scheduled task '{}' ({}): run={} status={:?} session={}",
                task.name,
                task.id,
                run.id,
                run.status,
                run.session_id.as_deref().unwrap_or("—")
            );
        }
        CliWireResponse::ContextTask { state } => {
            println!("Task Control Block (session={}):", state.session_id);
            println!(
                "Goal: {}",
                if state.goal.is_empty() {
                    "(not set)"
                } else {
                    &state.goal
                }
            );
            if !state.constraints.is_empty() {
                println!("Constraints:");
                for c in &state.constraints {
                    println!("  - {c}");
                }
            }
            if !state.open_loops.is_empty() {
                println!("Open loops:");
                for l in &state.open_loops {
                    println!("  - {l}");
                }
            }
            if !state.active_files.is_empty() {
                println!("Active files: {}", state.active_files.join(", "));
            }
            if state.mounts.is_empty() {
                println!("Working mounts: (none)");
            } else {
                println!("Working mounts ({}):", state.mounts.len());
                for m in &state.mounts {
                    println!(
                        "  - {} | {} ({})",
                        m.uri,
                        m.title,
                        m.trust_tier.as_envelope_str()
                    );
                }
            }
        }
        CliWireResponse::ContextPeers {
            self_host_id,
            self_host_name,
            hosts,
            global_connectors,
            peers,
        } => {
            println!("Execution host: {self_host_name} ({self_host_id})");
            println!("Visible hosts ({}):", hosts.len());
            for h in hosts {
                println!(
                    "  - {} ({}) · {}{}",
                    h.host_name,
                    h.host_id,
                    if h.connected { "connected" } else { "offline" },
                    if h.is_self { " [current]" } else { "" }
                );
            }
            println!(
                "Authorized global connectors ({}):",
                global_connectors.len()
            );
            for c in global_connectors {
                println!("  - {} ({}) · {:?}", c.id, c.name, c.status);
            }
            println!("Linked peer projects ({}):", peers.len());
            for p in peers {
                let validity = if p.valid {
                    "valid".to_owned()
                } else {
                    format!(
                        "INVALID ({})",
                        p.invalidation_reason.as_deref().unwrap_or("path changed")
                    )
                };
                println!(
                    "  - @{}/{} ({}) · {}",
                    p.peer_host_id, p.peer_project_name, p.peer_project_path, validity
                );
            }
        }
        CliWireResponse::ContextSearch {
            self_host_id,
            items,
            warnings,
        } => {
            for w in warnings {
                eprintln!("Warning: {w}");
            }
            if items.is_empty() {
                println!("No context matches found.");
                return;
            }
            for item in items {
                let loc = match (&item.rel_path, item.line_start, item.line_end) {
                    (Some(rp), Some(ls), Some(le))
                        if item.origin_host_id.as_deref() == Some(self_host_id.as_str()) =>
                    {
                        format!(" [{rp}:{ls}-{le}]")
                    }
                    _ => String::new(),
                };
                println!(
                    "- {}{} | {} | {} ({})\n  {}",
                    item.uri,
                    loc,
                    item.title,
                    item.connector_name,
                    item.trust_tier.as_envelope_str(),
                    item.summary
                );
            }
        }
        CliWireResponse::ContextItem { detail } => {
            println!("{}", detail.envelope);
            if detail.truncated
                && let Some(next) = detail.next_offset
            {
                println!(
                    "\n[truncated: run `latte-context read \"{}\" --offset {next}` for next slice]",
                    detail.item.uri
                );
            }
        }
        CliWireResponse::ContextHookAck => {}
        CliWireResponse::Error { .. } => unreachable!(),
    }
}

fn format_ts_in_tz(epoch_secs: f64, tz_raw: &str) -> String {
    let dt = DateTime::<Utc>::from_timestamp(epoch_secs.floor() as i64, 0).unwrap_or_else(Utc::now);
    match cron::parse_timezone(tz_raw) {
        Ok(tz) => dt
            .with_timezone(&tz)
            .format("%Y-%m-%d %H:%M %Z")
            .to_string(),
        Err(_) => dt.format("%Y-%m-%d %H:%M UTC").to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn completed_target(service: &crate::Service, project: &str, hosts: &[&str]) -> String {
        use continue_protocol::{PeerSessionCaller, Status};
        let redactor = peer_sessions::host_redactor(&service.providers);
        db(&service.database, |s| {
            let target = s.create_session(project.into(), "claude".into())?;
            s.state(&target.id, Status::Running, None)?;
            for &host in hosts {
                let caller = PeerSessionCaller {
                    host_id: host.into(),
                    host_name: host.into(),
                    session_id: "subscriber".into(),
                    title: "Subscriber".into(),
                    hop: 0,
                };
                peer_sessions::register_local_watcher(
                    s,
                    &redactor,
                    ("local", "Local"),
                    &target.id,
                    &caller,
                    (PeerWatchMode::Notice, None),
                )?;
            }
            s.state(&target.id, Status::Completed, None)?;
            Ok(target.id)
        })
        .unwrap()
    }

    #[tokio::test]
    async fn concurrent_watcher_delivery_bypasses_slow_peer_without_duplicate() {
        use continue_protocol::peer::WireRequest;
        let dir = tempfile::tempdir().unwrap();
        let service = crate::send_admission_tests::service(dir.path());
        let (tx, mut rx) = tokio::sync::mpsc::channel(4);
        let _bridge = service
            .peer_hub
            .register_bridge("local".into(), "Local".into(), tx)
            .unwrap();
        let project = db(&service.database, |s| s.add_project(dir.path())).unwrap();
        let register = |host: &str| completed_target(&service, &project.id, &[host]);
        let slow = register("slow");
        let task = tokio::spawn(run_watcher_loop(service.clone()));
        for expected in ["slow", "fast", "another"] {
            if expected != "slow" {
                // Leave earlier replies outstanding and signal the slow target again.
                service.peer_hub.activate_watchers(&slow);
                service.peer_hub.activate_watchers(&register(expected));
            }
            let (frame, _) = tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .expect("a slow peer blocked watcher delivery")
                .unwrap();
            let request: WireRequest = serde_json::from_slice(&frame).unwrap();
            assert!(
                matches!(request.query, Query::DeliverNotice {host_id, ..} if host_id == expected)
            );
        }
        task.abort();
    }

    #[tokio::test]
    async fn concurrent_watcher_delivery_refills_a_slot_from_another_target() {
        use continue_protocol::peer::{WireReply, WireRequest};
        let dir = tempfile::tempdir().unwrap();
        let service = crate::send_admission_tests::service(dir.path());
        let project = db(&service.database, |s| s.add_project(dir.path())).unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::channel(4);
        let _bridge = service
            .peer_hub
            .register_bridge("local".into(), "Local".into(), tx)
            .unwrap();
        let mut notice = async || {
            let (frame, _) = tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .expect("an available delivery slot went unused")
                .unwrap();
            let request: WireRequest = serde_json::from_slice(&frame).unwrap();
            let Query::DeliverNotice { host_id, .. } = request.query else {
                panic!("expected a watcher notice");
            };
            (host_id, request.peer_request_id)
        };
        for _ in 0..3 {
            completed_target(&service, &project.id, &["other"]);
        }
        let task = tokio::spawn(run_watcher_loop(service.clone()));
        let (_, peer_reply_id) = notice().await;
        assert_eq!(notice().await.0, "other");
        assert_eq!(notice().await.0, "other");

        let shared = completed_target(&service, &project.id, &["a", "b"]);
        service.peer_hub.activate_watchers(&shared);
        let (first, _) = notice().await;
        // Hold the first subscriber open and release only an unrelated delivery.
        service.peer_hub.complete_reply(WireReply {
            peer_reply_id,
            result: QueryResult::Error {
                code: "not_found".into(),
                message: "会话不存在".into(),
            },
        });
        let (second, _) = notice().await;
        assert!(matches!(
            (first.as_str(), second.as_str()),
            ("a", "b") | ("b", "a")
        ));
        task.abort();
    }

    #[tokio::test]
    async fn concurrent_watcher_resubscribe_cannot_hide_project_removal_from_local_wait() {
        let dir = tempfile::tempdir().unwrap();
        let mut service = crate::send_admission_tests::service(dir.path());
        service.read_pool = db(&service.database, |s| s.open_read_pool(1)).unwrap();
        let project = db(&service.database, |s| s.add_project(dir.path())).unwrap();
        let id = completed_target(&service, &project.id, &["remote"]);
        // The turn is complete, but the actor is still busy with background work.
        let run = crate::runtime::Run {
            control: tokio::sync::mpsc::channel(1).0,
            safe_to_close: Default::default(),
            session_open: Default::default(),
            last_client_poll: Default::default(),
            snapshot_cancel: Default::default(),
        };
        service.state_hub.attach(&id, &run);
        let redactor = peer_sessions::host_redactor(&service.providers);
        let scan = || {
            db(&service.database, |s| {
                peer_sessions::collect_ready_watchers(s, &id, &redactor, ("local", "Local"))
            })
            .unwrap()
        };
        let (ready, watch) = scan();
        assert!(ready.is_empty());
        let mut watch = watch.unwrap();
        let wait = session_status(&service, None, &id, Some(Duration::from_secs(30)));
        tokio::pin!(wait);
        assert!(futures_util::poll!(&mut wait).is_pending());
        // A second read on the only reader must follow the CLI's initial status read.
        service.read_pool.read(|_| Ok(())).await.unwrap();
        assert!(futures_util::poll!(&mut wait).is_pending());

        db(&service.database, |s| s.remove_project(&project.id)).unwrap();
        // Re-arm the watcher before the CLI consumes the same watch notification.
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), watch.wait(&service.state_hub, &id))
                .await
                .unwrap(),
            id
        );
        let (ready, next) = scan();
        assert!(
            ready.is_empty() && next.is_none(),
            "hidden target stayed armed"
        );
        let error = tokio::time::timeout(Duration::from_secs(2), wait)
            .await
            .expect("CLI waited for the busy actor")
            .unwrap_err();
        assert!(error.to_string().contains("所属项目已隐藏"), "{error:#}");
        db(&service.database, |s| {
            assert!(!peer_sessions::watcher_targets(s)?.contains(&id));
            s.publish_execution(&id);
            assert!(s.subscribe_execution(&id).borrow().is_none());
            Ok(())
        })
        .unwrap();
    }

    #[tokio::test]
    async fn local_wait_observes_completion_and_returns_current_state_on_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let service = crate::send_admission_tests::service(dir.path());
        let session = db(&service.database, |store| {
            let project = store.add_project(dir.path())?;
            let target = store.create_session(project.id, "codex".into())?;
            store.state(&target.id, continue_protocol::Status::Running, None)?;
            Ok(target.id)
        })
        .unwrap();
        let (status, timed_out) =
            session_status(&service, None, &session, Some(Duration::from_millis(5)))
                .await
                .unwrap();
        assert!(timed_out && status.agent_session_busy);
        let wait = session_status(&service, None, &session, Some(Duration::from_secs(30)));
        tokio::pin!(wait);
        assert!(futures_util::poll!(&mut wait).is_pending());
        db(&service.database, |store| {
            store.state(&session, continue_protocol::Status::Completed, None)
        })
        .unwrap();
        let (status, timed_out) = tokio::time::timeout(Duration::from_secs(2), wait)
            .await
            .unwrap()
            .unwrap();
        assert!(!timed_out && !status.agent_session_busy);
        assert_eq!(status.meta.status, continue_protocol::Status::Completed);
    }

    #[test]
    fn cli_parser_supports_status_wait_send_event_and_watch_subcommands() {
        let args = vec![
            "send".into(),
            "devbox/sess-1".into(),
            "请跑一轮回归".into(),
            "--json".into(),
        ];
        let (cmd, json_out) = parse_cli_args(&args).unwrap();
        assert!(json_out);
        assert!(matches!(
            cmd,
            Some(CliCommand::Send { reference, message })
                if reference == "devbox/sess-1" && message == "请跑一轮回归"
        ));

        let watch_args = vec![
            "watch".into(),
            "session://local/s2?h=Local".into(),
            "--mode".into(),
            "wake".into(),
            "--note".into(),
            "notify me".into(),
        ];
        let (watch_cmd, _) = parse_cli_args(&watch_args).unwrap();
        assert!(matches!(
            watch_cmd,
            Some(CliCommand::Watch {
                mode: PeerWatchMode::Wake,
                note: Some(n),
                ..
            }) if n == "notify me"
        ));

        let wait_args = vec!["wait".into(), "s3".into(), "--timeout".into(), "45s".into()];
        let (wait_cmd, _) = parse_cli_args(&wait_args).unwrap();
        assert!(matches!(
            wait_cmd,
            Some(CliCommand::Wait {
                timeout_secs: 45,
                ..
            })
        ));
    }

    #[test]
    fn session_scoped_tokens_verify_caller_identity_and_reject_tampering() {
        let secret = "super-secret-daemon-key";
        let tok_a = sign_session_token(secret, "sess-alpha");
        assert_eq!(
            verify_caller_token(secret, &tok_a),
            Some(Some("sess-alpha".into()))
        );
        let forged = format!("sess-beta:{}", tok_a.rsplit_once(':').unwrap().1);
        assert_eq!(verify_caller_token(secret, &forged), None);
    }

    #[test]
    fn schedule_cli_parser_supports_all_subcommands_and_flags() {
        let create_args: Vec<String> = [
            "schedule",
            "create",
            "--name",
            "Daily PR Check",
            "--cron",
            "0 9 * * 1-5",
            "--tz",
            "Asia/Shanghai",
            "--project",
            "current",
            "--session-mode",
            "dedicated",
            "--overlap",
            "queue",
            "--misfire",
            "run_once",
            "--prompt",
            "Summarize recent PRs",
            "--json",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let (cmd, json_out) = parse_cli_args(&create_args).unwrap();
        assert!(json_out);
        assert!(matches!(
            cmd,
            Some(CliCommand::ScheduleCreate {
                name: Some(name),
                prompt,
                cron: Some(expr),
                tz: Some(tz),
                project,
                session_mode: ScheduleSessionMode::DedicatedSession,
                overlap: ScheduleOverlapPolicy::Queue,
                misfire: ScheduleMisfirePolicy::RunOnce { .. },
                ..
            }) if name == "Daily PR Check"
                && prompt == "Summarize recent PRs"
                && expr == "0 9 * * 1-5"
                && tz == "Asia/Shanghai"
                && project == "current"
        ));

        let interval_args: Vec<String> = ["cron", "preview", "--every", "30m", "--tz", "UTC"]
            .into_iter()
            .map(String::from)
            .collect();
        let (preview_cmd, _) = parse_cli_args(&interval_args).unwrap();
        assert!(matches!(
            preview_cmd,
            Some(CliCommand::SchedulePreview {
                every: Some(ev),
                tz: Some(tz),
                ..
            }) if ev == "30m" && tz == "UTC"
        ));

        for (sub, check) in [
            (vec!["schedule", "list"], true),
            (vec!["schedule", "show", "sched_1"], true),
            (vec!["schedule", "runs", "sched_1", "--limit", "5"], true),
            (vec!["schedule", "pause", "sched_1"], true),
            (vec!["schedule", "resume", "sched_1"], true),
            (vec!["schedule", "run", "sched_1"], true),
            (vec!["schedule", "delete", "sched_1"], true),
            (vec!["schedule", "create", "--every", "5m"], false),
        ] {
            let args: Vec<String> = sub.into_iter().map(String::from).collect();
            assert_eq!(parse_cli_args(&args).is_ok(), check, "sub={args:?}");
        }
    }

    #[tokio::test]
    async fn claude_allowed_tools_grants_readonly_schedule_commands_only() {
        let dir = tempfile::Builder::new()
            .prefix("ct-cli-")
            .tempdir_in("/tmp")
            .unwrap();
        let (_listener, _sock) = provision_and_bind(dir.path()).unwrap();
        let allowed = claude_allowed_tools(dir.path());
        cleanup_socket(dir.path());
        assert!(allowed.iter().any(|r| r.contains("schedule list")));
        assert!(allowed.iter().any(|r| r.contains("schedule show")));
        assert!(allowed.iter().any(|r| r.contains("schedule runs")));
        assert!(allowed.iter().any(|r| r.contains("schedule preview")));
        assert!(!allowed.iter().any(|r| r.contains("schedule create")));
        assert!(!allowed.iter().any(|r| r.contains("schedule delete")));
        assert!(!allowed.iter().any(|r| r.contains("schedule pause")));
        assert!(!allowed.iter().any(|r| r.contains("schedule run ")));
        // Context read-only subcommands are pre-authorized; `latte-context hook` and wildcards are excluded!
        assert!(allowed.iter().any(|r| r == "Bash(latte-context task*)"));
        assert!(allowed.iter().any(|r| r == "Bash(latte-context peers*)"));
        assert!(allowed.iter().any(|r| r == "Bash(latte-context search*)"));
        assert!(allowed.iter().any(|r| r == "Bash(latte-context read*)"));
        assert!(allowed.iter().any(|r| r == "Bash(latte-context resolve*)"));
        assert!(!allowed.iter().any(|r| r.contains("latte-context hook")));
        assert!(!allowed.iter().any(|r| r == "Bash(latte-context*)"));
        assert!(!allowed.iter().any(|r| r == "Bash(latte-context *)"));
    }

    #[test]
    fn context_read_and_hook_tokens_enforce_capability_separation() {
        let secret = "daemon-context-secret";
        let read_tok = sign_context_read_token(secret, "sess-1");
        let hook_tok = sign_context_hook_token(secret, "sess-1");

        let read_grant = verify_context_caller_token(secret, &read_tok).unwrap();
        assert_eq!(read_grant.session_id.as_deref(), Some("sess-1"));
        assert!(!read_grant.allow_hook);

        let hook_grant = verify_context_caller_token(secret, &hook_tok).unwrap();
        assert_eq!(hook_grant.session_id.as_deref(), Some("sess-1"));
        assert!(hook_grant.allow_hook);

        let parsed = parse_context_cli_args(&[
            "search".into(),
            "TurnProvider".into(),
            "--in".into(),
            "local/continue".into(),
            "--limit".into(),
            "5".into(),
        ])
        .unwrap();
        assert!(matches!(
            parsed,
            (
                Some(CliCommand::ContextSearch {
                    ref query,
                    scope: Some(ref sc),
                    limit: 5,
                    ..
                }),
                false
            ) if query == "TurnProvider" && sc == "local/continue"
        ));
    }

    #[test]
    fn manual_and_unknown_permission_modes_fail_closed() {
        assert_eq!(known_permission_privilege_rank(Some("manual")), Some(1));
        assert_eq!(known_permission_privilege_rank(Some("default")), Some(1));
        assert_eq!(
            known_permission_privilege_rank(Some("bypassPermissions")),
            Some(4)
        );
        assert_eq!(
            known_permission_privilege_rank(Some("futureCustomMode")),
            None
        );

        let dir = tempfile::tempdir().unwrap();
        let store = store::Store::open(&dir.path().join("state.sqlite3")).unwrap();
        let mut caller = store
            .create_general_session(dir.path(), "claude".into(), None, None)
            .unwrap();
        caller.permission_mode = Some("manual".into());
        store.save(&caller).unwrap();

        let high_task = store
            .create_scheduled_task(
                dir.path(),
                ScheduledTaskInput {
                    name: "High Priv".into(),
                    prompt: "check".into(),
                    spec: ScheduleSpec::Interval { every_secs: 300 },
                    timezone: "UTC".into(),
                    project_id: None,
                    agent: "claude".into(),
                    model: None,
                    effort: None,
                    permission_mode: Some("bypassPermissions".into()),
                    provider_selection: None,
                    provider_name: None,
                    session_mode: ScheduleSessionMode::NewSession,
                    target_session_id: None,
                    overlap_policy: ScheduleOverlapPolicy::Skip,
                    misfire_policy: ScheduleMisfirePolicy::Skip,
                    timeout_secs: Some(600),
                    max_runs: None,
                    expires_at: None,
                    max_consecutive_failures: Some(3),
                    notify_policy: ScheduleNotifyPolicy::ErrorsAndWaiting,
                    enabled: Some(true),
                },
                None,
            )
            .unwrap();

        // Modern Claude `manual` caller MUST be blocked from mutating/running a `bypassPermissions` task.
        let err = ensure_schedule_task_authorized(&store, &caller, &high_task, true).unwrap_err();
        assert!(
            err.to_string().contains("权限不足"),
            "expected privilege denial for manual caller, got: {err}"
        );

        // Unrecognized caller permission mode MUST fail closed even against a default-permission task.
        let default_task = store
            .create_scheduled_task(
                dir.path(),
                ScheduledTaskInput {
                    name: "Normal".into(),
                    prompt: "check".into(),
                    spec: ScheduleSpec::Interval { every_secs: 300 },
                    timezone: "UTC".into(),
                    project_id: None,
                    agent: "claude".into(),
                    model: None,
                    effort: None,
                    permission_mode: Some("manual".into()),
                    provider_selection: None,
                    provider_name: None,
                    session_mode: ScheduleSessionMode::NewSession,
                    target_session_id: None,
                    overlap_policy: ScheduleOverlapPolicy::Skip,
                    misfire_policy: ScheduleMisfirePolicy::Skip,
                    timeout_secs: Some(600),
                    max_runs: None,
                    expires_at: None,
                    max_consecutive_failures: Some(3),
                    notify_policy: ScheduleNotifyPolicy::ErrorsAndWaiting,
                    enabled: Some(true),
                },
                None,
            )
            .unwrap();
        // `manual` caller CAN operate on a `manual` task.
        assert!(ensure_schedule_task_authorized(&store, &caller, &default_task, true).is_ok());

        caller.permission_mode = Some("unrecognized_future_mode".into());
        assert!(ensure_schedule_task_authorized(&store, &caller, &default_task, true).is_err());
        assert!(ensure_schedule_task_authorized(&store, &caller, &high_task, true).is_err());
    }
}
