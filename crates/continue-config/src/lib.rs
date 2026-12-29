//! App-owned Provider configuration. No Server connection or Agent installation is required.
pub mod discovery;
mod environment;
mod validation;
use anyhow::{Context, Result, bail};
use continue_protocol::{
    AgentEnvironment, AgentProviderBinding, AssistantConfigInput, AssistantWorkerCredentialMode,
    HostOfflineProviderBundle, Provider, ProviderDraft, ProviderEnvironmentScope,
    ProviderSelection, ProviderSnapshot, Response, TurnProvider,
};
pub use environment::validate_agent_environment;
#[doc(hidden)]
pub use reqwest;
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
pub use validation::validate_provider;
const MAX_CONFIG: u64 = 128 * 1024;
const SESSION_GRANTS_FILE: &str = "host-session-providers.json";
const MAX_SESSION_GRANTS_BYTES: u64 = 16 * 1024 * 1024;
/// Bounded read cap permitted only when migrating an existing `providers.json` that still
/// contains inline `host_session_providers` from intermediate builds; stripped `providers.json`
/// must still serialize within `MAX_CONFIG`.
const MAX_LEGACY_INLINE_CONFIG: u64 = 4 * 1024 * 1024;

type SessionGrantsMap = BTreeMap<String, BTreeMap<String, ProviderSelection>>;
type AssistantGrantsMap = BTreeMap<String, BTreeMap<String, AssistantProviderGrant>>;

/// Locally recorded Desktop user authorization binding an Assistant on `host_id` to App Providers.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AssistantProviderGrant {
    pub control_provider_id: String,
    pub worker_agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_provider_id: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct LegacyHostSessionProvider {
    session_id: String,
    selection: ProviderSelection,
}

#[derive(Serialize, Deserialize)]
struct SessionGrantsDisk {
    schema: u32,
    /// `host_id -> (session_id -> "" for Cli | "<provider_id>" for Provider)`
    #[serde(default)]
    hosts: BTreeMap<String, BTreeMap<String, String>>,
    /// `host_id -> (assistant_id -> AssistantProviderGrant)`
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    assistants: AssistantGrantsMap,
}

// Keep schema 2 readable so existing App installations migrate without dropping associations.
#[derive(Clone, Serialize, Deserialize)]
struct Record {
    #[serde(default)]
    synced: bool,
    metadata: Provider,
    credential: String,
}
impl Record {
    /// Produces a host-scoped snapshot with `environments` stripped to `All` so remote hosts
    /// never learn other host IDs and per-turn request fingerprints stay invariant across
    /// unrelated environment scope edits.
    fn to_wire_snapshot(&self) -> ProviderSnapshot {
        let mut provider = self.metadata.clone();
        provider.environments = ProviderEnvironmentScope::All;
        ProviderSnapshot {
            provider,
            credential: self.credential.clone(),
        }
    }
}
#[derive(Clone, Serialize, Deserialize)]
struct Config {
    schema: u32,
    #[serde(default)]
    bindings: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    active_id: Option<String>,
    #[serde(default)]
    host_bindings: BTreeMap<String, BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    host_authorized_providers: BTreeMap<String, BTreeSet<String>>,
    #[serde(rename = "host_session_providers", default, skip_serializing)]
    legacy_host_session_providers: BTreeMap<String, Vec<LegacyHostSessionProvider>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    agent_environments: BTreeMap<String, BTreeMap<String, AgentEnvironment>>,
    providers: Vec<Record>,
}
impl Default for Config {
    fn default() -> Self {
        Self {
            schema: 2,
            bindings: BTreeMap::new(),
            active_id: None,
            host_bindings: BTreeMap::new(),
            host_authorized_providers: BTreeMap::new(),
            legacy_host_session_providers: BTreeMap::new(),
            agent_environments: BTreeMap::new(),
            providers: vec![],
        }
    }
}
/// Short-lived transaction: holds an OS lock and reloads configuration for every operation.
/// Intentionally not Debug/Serialize: credentials must never reach the WebView or logs.
pub struct ProviderStore {
    path: PathBuf,
    grants_path: PathBuf,
    config: Config,
    session_grants: Arc<SessionGrantsMap>,
    assistant_grants: Arc<AssistantGrantsMap>,
    _lock: File,
}

/// Lock-free in-memory snapshot of validated Provider configuration.
/// Holds no OS file descriptor or lock, making it safe to cache across read operations.
/// Intentionally not Debug/Serialize: credentials must never reach the WebView or logs.
#[derive(Clone)]
pub struct ProviderView {
    config: Config,
    session_grants: Arc<SessionGrantsMap>,
    assistant_grants: Arc<AssistantGrantsMap>,
}
fn regular(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(meta) if meta.is_file() => Ok(true),
        Ok(_) => bail!("Provider 配置路径必须是普通文件"),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}
fn read_config(path: &Path, allow_legacy_inline_grants: bool) -> Result<Config> {
    regular(path)?;
    let read_limit = if allow_legacy_inline_grants {
        MAX_LEGACY_INLINE_CONFIG
    } else {
        MAX_CONFIG
    };
    let mut bytes = vec![];
    File::open(path)?
        .take(read_limit + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > read_limit {
        bail!("Provider 配置超出大小限制");
    }
    let mut config: Config =
        serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!("Provider 配置文件格式无效"))?;
    if bytes.len() as u64 > MAX_CONFIG && config.legacy_host_session_providers.is_empty() {
        bail!("Provider 配置超出大小限制");
    }
    if config.schema == 1 {
        config.schema = 2;
        // Schema 1's global selection only applied to Claude when compatible.
        // Preserve that legacy behavior without consulting any installed Agent.
        if let Some(id) = config.active_id.take()
            && config.providers.iter().any(|record| {
                record.metadata.id == id
                    && record.metadata.protocol
                        == continue_protocol::ProviderProtocol::AnthropicMessages
            })
        {
            config.bindings.insert("claude".into(), id);
        }
        for record in &mut config.providers {
            if record.metadata.revision.is_empty() {
                record.metadata.revision = uuid::Uuid::new_v4().to_string();
            }
        }
    }
    validate_config(&config)?;
    Ok(config)
}
fn read_grants_file(path: &Path) -> Result<(SessionGrantsMap, AssistantGrantsMap)> {
    if !regular(path)? {
        return Ok((BTreeMap::new(), BTreeMap::new()));
    }
    #[cfg(unix)]
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    let mut bytes = vec![];
    File::open(path)?
        .take(MAX_SESSION_GRANTS_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_SESSION_GRANTS_BYTES {
        bail!("会话 Provider 授权记录超出大小限制");
    }
    let disk: SessionGrantsDisk = serde_json::from_slice(&bytes)
        .map_err(|_| anyhow::anyhow!("会话 Provider 授权文件格式无效"))?;
    if disk.schema != 1 {
        bail!("会话 Provider 授权文件版本无效");
    }
    if disk.hosts.len() > 256 || disk.assistants.len() > 256 {
        bail!("会话授权主机数量超出限制");
    }
    let mut out = SessionGrantsMap::new();
    for (host, sessions) in disk.hosts {
        validate_id(&host)?;
        if host == "local" {
            bail!("本机会话无需单独保存远程主机授权");
        }
        let mut mapped = BTreeMap::new();
        for (session_id, raw_provider) in sessions {
            validate_id(&session_id)?;
            let selection = if raw_provider.is_empty() {
                ProviderSelection::Cli
            } else {
                validate_id(&raw_provider)?;
                ProviderSelection::Provider {
                    provider_id: raw_provider,
                }
            };
            mapped.insert(session_id, selection);
        }
        if !mapped.is_empty() {
            out.insert(host, mapped);
        }
    }
    let mut assistants = AssistantGrantsMap::new();
    for (host, entries) in disk.assistants {
        validate_id(&host)?;
        let mut mapped = BTreeMap::new();
        for (assistant_id, grant) in entries {
            validate_id(&assistant_id)?;
            validate_id(&grant.control_provider_id)?;
            validate_id(&grant.worker_agent)?;
            if let Some(wpid) = &grant.worker_provider_id {
                validate_id(wpid)?;
            }
            mapped.insert(assistant_id, grant);
        }
        if !mapped.is_empty() {
            assistants.insert(host, mapped);
        }
    }
    Ok((out, assistants))
}
fn write_grants_file(
    path: &Path,
    grants: &SessionGrantsMap,
    assistant_grants: &AssistantGrantsMap,
) -> Result<()> {
    if grants.len() > 256 || assistant_grants.len() > 256 {
        bail!("会话授权主机数量超出限制");
    }
    let mut hosts = BTreeMap::new();
    for (host, sessions) in grants {
        validate_id(host)?;
        if host == "local" {
            bail!("本机会话无需单独保存远程主机授权");
        }
        if sessions.is_empty() {
            continue;
        }
        let mut encoded = BTreeMap::new();
        for (session_id, selection) in sessions {
            validate_id(session_id)?;
            let value = match selection {
                ProviderSelection::Cli => String::new(),
                ProviderSelection::Provider { provider_id } => {
                    validate_id(provider_id)?;
                    provider_id.clone()
                }
            };
            encoded.insert(session_id.clone(), value);
        }
        hosts.insert(host.clone(), encoded);
    }
    let mut assistants = AssistantGrantsMap::new();
    for (host, entries) in assistant_grants {
        validate_id(host)?;
        if entries.is_empty() {
            continue;
        }
        for (assistant_id, grant) in entries {
            validate_id(assistant_id)?;
            validate_id(&grant.control_provider_id)?;
            validate_id(&grant.worker_agent)?;
            if let Some(wpid) = &grant.worker_provider_id {
                validate_id(wpid)?;
            }
        }
        assistants.insert(host.clone(), entries.clone());
    }
    if hosts.is_empty() && assistants.is_empty() && !path.exists() {
        return Ok(());
    }
    let bytes = serde_json::to_vec(&SessionGrantsDisk {
        schema: 1,
        hosts,
        assistants,
    })?;
    if bytes.len() as u64 > MAX_SESSION_GRANTS_BYTES {
        bail!("会话 Provider 授权记录超出大小限制");
    }
    let mut file = tempfile::NamedTempFile::new_in(path.parent().context("会话授权配置路径无效")?)?;
    #[cfg(unix)]
    file.as_file()
        .set_permissions(std::fs::Permissions::from_mode(0o600))?;
    file.write_all(&bytes)?;
    file.as_file().sync_all()?;
    file.persist(path)
        .map_err(|_| anyhow::anyhow!("无法保存会话 Provider 授权配置"))?;
    Ok(())
}
impl Config {
    fn bindings(&self, host: &str) -> Option<&BTreeMap<String, String>> {
        if host == "local" {
            Some(&self.bindings)
        } else {
            self.host_bindings.get(host)
        }
    }
    fn catalog_filtered<'a>(
        &self,
        host_filter: Option<&str>,
        bindings: impl Iterator<Item = (&'a str, &'a String, &'a String)>,
    ) -> Response {
        Response::Providers {
            providers: self
                .providers
                .iter()
                .filter(|r| host_filter.is_none_or(|host| r.metadata.environments.includes(host)))
                .map(|r| r.metadata.clone())
                .collect(),
            bindings: bindings
                .filter(|(host, _, id)| {
                    self.providers
                        .iter()
                        .find(|r| &r.metadata.id == *id)
                        .is_some_and(|r| r.metadata.environments.includes(host))
                })
                .map(|(host, agent, id)| AgentProviderBinding {
                    host_id: Some(host.to_owned()),
                    agent: agent.clone(),
                    provider_id: id.clone(),
                    provider_revision: self
                        .providers
                        .iter()
                        .find(|r| &r.metadata.id == id)
                        .expect("validated binding")
                        .metadata
                        .revision
                        .clone(),
                })
                .collect(),
        }
    }
    fn list(&self) -> Response {
        self.catalog_filtered(
            None,
            self.bindings
                .iter()
                .map(|(agent, id)| ("local", agent, id))
                .chain(self.host_bindings.iter().flat_map(|(host, b)| {
                    b.iter().map(move |(agent, id)| (host.as_str(), agent, id))
                })),
        )
    }
    fn list_for_host(&self, host: &str) -> Result<Response> {
        validate_id(host)?;
        Ok(self.catalog_filtered(
            Some(host),
            self.bindings(host)
                .into_iter()
                .flat_map(|b| b.iter().map(move |(agent, id)| (host, agent, id))),
        ))
    }
    fn is_provider_enabled_for_host(&self, host: &str, provider_id: &str) -> bool {
        self.providers
            .iter()
            .any(|r| r.metadata.id == provider_id && r.metadata.environments.includes(host))
    }
    fn offline_bundle_for_host(&self, host: &str) -> Result<HostOfflineProviderBundle> {
        validate_id(host)?;
        let providers = self
            .providers
            .iter()
            .filter(|r| r.metadata.environments.includes(host))
            .map(Record::to_wire_snapshot)
            .collect();
        let agent_environments = self
            .agent_environments
            .get(host)
            .map(|agents| {
                agents
                    .iter()
                    .filter(|(_, env)| !env.is_empty() && validate_agent_environment(env).is_ok())
                    .map(|(agent, env)| (agent.clone(), env.clone()))
                    .collect()
            })
            .unwrap_or_default();
        Ok(HostOfflineProviderBundle {
            providers,
            agent_environments,
        }
        .normalized())
    }
    fn snapshot_for_host(&self, host: &str, agent: &str) -> Result<Option<ProviderSnapshot>> {
        validate_id(host)?;
        validate_id(agent)?;
        self.bindings(host)
            .and_then(|b| b.get(agent))
            .map(|id| {
                let record = self
                    .providers
                    .iter()
                    .find(|r| &r.metadata.id == id)
                    .context("关联的 Provider 不存在")?;
                if !record.metadata.environments.includes(host) {
                    bail!(
                        "Provider「{}」未在当前环境启用，已拒绝下发凭据",
                        record.metadata.name
                    );
                }
                Ok(record.to_wire_snapshot())
            })
            .transpose()
    }
    fn environments_for_host(&self, host: &str) -> Result<BTreeMap<String, AgentEnvironment>> {
        validate_id(host)?;
        Ok(self
            .agent_environments
            .get(host)
            .cloned()
            .unwrap_or_default())
    }
    fn session_provider<'a>(
        session_grants: &'a SessionGrantsMap,
        host: &str,
        session_id: &str,
    ) -> Option<&'a ProviderSelection> {
        session_grants.get(host)?.get(session_id)
    }
    fn is_host_provider_authorized(
        &self,
        _session_grants: &SessionGrantsMap,
        host: &str,
        provider_id: &str,
    ) -> bool {
        self.is_provider_enabled_for_host(host, provider_id)
    }
    fn resolve_new_session_selection(
        &self,
        host: &str,
        agent: &str,
        selection: Option<&ProviderSelection>,
        provider_name_hint: Option<&str>,
    ) -> Result<(ProviderSelection, Option<String>)> {
        validate_id(host)?;
        validate_id(agent)?;
        match selection {
            Some(ProviderSelection::Cli) => Ok((ProviderSelection::Cli, None)),
            Some(ProviderSelection::Provider { provider_id }) => {
                validate_id(provider_id)?;
                let record = self
                    .providers
                    .iter()
                    .find(|r| &r.metadata.id == provider_id)
                    .with_context(|| {
                        match provider_name_hint.map(str::trim).filter(|s| !s.is_empty()) {
                            Some(name) => format!("所选 Provider「{name}」不存在或已删除"),
                            None => "所选 Provider 不存在或已删除".into(),
                        }
                    })?;
                if !record.metadata.environments.includes(host) {
                    bail!(
                        "当前主机未获授权使用所选 Provider 凭据（Provider「{}」未在当前环境启用）",
                        record.metadata.name
                    );
                }
                Ok((
                    ProviderSelection::Provider {
                        provider_id: provider_id.clone(),
                    },
                    Some(record.metadata.name.clone()),
                ))
            }
            None => match self.snapshot_for_host(host, agent)? {
                Some(snapshot) => Ok((
                    ProviderSelection::Provider {
                        provider_id: snapshot.provider.id,
                    },
                    Some(snapshot.provider.name),
                )),
                None => Ok((ProviderSelection::Cli, None)),
            },
        }
    }
    fn launch_for_host(
        &self,
        session_grants: &SessionGrantsMap,
        host: &str,
        agent: &str,
    ) -> Result<TurnProvider> {
        self.launch_for_host_session(session_grants, host, None, agent, None, None)
    }
    fn launch_for_host_selection(
        &self,
        session_grants: &SessionGrantsMap,
        host: &str,
        agent: &str,
        selection: Option<&ProviderSelection>,
        provider_name_hint: Option<&str>,
    ) -> Result<TurnProvider> {
        self.launch_for_host_session(
            session_grants,
            host,
            None,
            agent,
            selection,
            provider_name_hint,
        )
    }
    fn launch_for_host_session(
        &self,
        session_grants: &SessionGrantsMap,
        host: &str,
        session_id: Option<&str>,
        agent: &str,
        selection: Option<&ProviderSelection>,
        provider_name_hint: Option<&str>,
    ) -> Result<TurnProvider> {
        validate_id(host)?;
        validate_id(agent)?;
        let authorized_selection = if let Some(sid) = session_id {
            validate_id(sid)?;
            if let Some(recorded) = Self::session_provider(session_grants, host, sid) {
                if selection != Some(recorded) {
                    bail!("远端主机回传的会话 Provider 与本地授权记录不一致，已拒绝下发凭据");
                }
                Some(recorded)
            } else {
                selection
            }
        } else {
            selection
        };
        let provider = match authorized_selection {
            None => self.snapshot_for_host(host, agent)?,
            Some(ProviderSelection::Cli) => None,
            Some(ProviderSelection::Provider { provider_id }) => {
                let record = self
                    .providers
                    .iter()
                    .find(|r| &r.metadata.id == provider_id)
                    .with_context(|| {
                        match provider_name_hint.map(str::trim).filter(|s| !s.is_empty()) {
                            Some(name) => {
                                format!("当前对话锁定的 Provider「{name}」已删除或不可用")
                            }
                            None => "所选 Provider 不存在或已删除".into(),
                        }
                    })?;
                if !record.metadata.environments.includes(host) {
                    bail!(
                        "主机「{host}」未获授权使用 Provider「{}」（未在当前环境启用），已拒绝下发凭据",
                        record.metadata.name
                    );
                }
                Some(record.to_wire_snapshot())
            }
        };
        let environment = self
            .agent_environments
            .get(host)
            .and_then(|agents| agents.get(agent))
            .cloned()
            .unwrap_or_default();
        // Keep existing identities byte-for-byte when no overrides are configured.
        if environment.0.is_empty() {
            Ok(provider
                .map(|p| TurnProvider::Snapshot(Box::new(p)))
                .unwrap_or(TurnProvider::Cli))
        } else {
            validate_agent_environment(&environment)?;
            Ok(TurnProvider::Configured {
                provider: provider.map(Box::new),
                environment,
            })
        }
    }
    fn model_endpoint(&self, draft: ProviderDraft) -> Result<discovery::ModelEndpoint> {
        let old = draft
            .id
            .as_ref()
            .and_then(|id| self.providers.iter().find(|p| &p.metadata.id == id));
        let credential = if draft.auth == continue_protocol::ProviderAuth::None {
            String::new()
        } else if let Some(value) = draft.credential {
            value
        } else {
            let old = old.context("请填写 API Key")?;
            if old.metadata.base_url.trim_end_matches('/') != draft.base_url.trim_end_matches('/')
                || old.metadata.auth != draft.auth
                || old.metadata.protocol != draft.protocol
            {
                bail!("地址或协议已更改，请重新填写 API Key 后获取模型");
            }
            old.credential.clone()
        };
        discovery::ModelEndpoint::new(draft.base_url, draft.protocol, draft.auth, credential)
    }
    fn prepare_assistant_config(
        &self,
        host: &str,
        input: &mut AssistantConfigInput,
    ) -> Result<AssistantProviderGrant> {
        validate_id(host)?;
        validate_id(&input.provider_id)?;
        validate_id(&input.default_worker_agent)?;
        let record = self
            .providers
            .iter()
            .find(|r| r.metadata.id == input.provider_id)
            .context("所选模型提供商不存在或已删除")?;
        if !record.metadata.environments.includes(host) {
            bail!("所选模型提供商「{}」未在当前环境启用", record.metadata.name);
        }
        let interactive = input.interactive_model.trim();
        if interactive.is_empty() {
            bail!("请选择助理的主对话与规划模型");
        }
        let model_allowed = |m: &str| {
            record.metadata.model == m || record.metadata.models.iter().any(|item| item == m)
        };
        if !model_allowed(interactive) {
            bail!(
                "所选主模型「{interactive}」不在提供商「{}」的模型列表中",
                record.metadata.name
            );
        }
        if let Some(patrol) = input
            .patrol_model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
        {
            if !model_allowed(patrol) {
                bail!(
                    "所选巡检模型「{patrol}」不在提供商「{}」的模型列表中",
                    record.metadata.name
                );
            }
            input.patrol_model = Some(patrol.to_owned());
        } else {
            input.patrol_model = None;
        }
        input.interactive_model = interactive.to_owned();
        input.provider_name = record.metadata.name.clone();
        input.provider_protocol = record.metadata.protocol.clone();
        let worker_provider_id = (input.worker_credential_mode
            == AssistantWorkerCredentialMode::SharedProvider)
            .then(|| record.metadata.id.clone());
        Ok(AssistantProviderGrant {
            control_provider_id: record.metadata.id.clone(),
            worker_agent: input.default_worker_agent.clone(),
            worker_provider_id,
        })
    }
    fn assistant_snapshots(
        &self,
        assistant_grants: &AssistantGrantsMap,
        host: &str,
        assistant_id: &str,
    ) -> Result<(Box<ProviderSnapshot>, Option<TurnProvider>)> {
        validate_id(host)?;
        validate_id(assistant_id)?;
        let grant = assistant_grants
            .get(host)
            .and_then(|entries| entries.get(assistant_id))
            .with_context(|| {
                format!(
                    "主机「{host}」上的助理未在本地授权使用模型提供商凭据，请在设置中重新保存该助理"
                )
            })?;
        let control_record = self
            .providers
            .iter()
            .find(|r| r.metadata.id == grant.control_provider_id)
            .context("助理绑定的模型提供商已删除或不可用")?;
        if !control_record.metadata.environments.includes(host) {
            bail!(
                "助理绑定的模型提供商「{}」未在当前环境启用",
                control_record.metadata.name
            );
        }
        let control_snapshot = Box::new(control_record.to_wire_snapshot());
        let worker_provider = if let Some(wpid) = &grant.worker_provider_id {
            let worker_record = self
                .providers
                .iter()
                .find(|r| &r.metadata.id == wpid)
                .context("助理托管任务绑定的模型提供商已删除或不可用")?;
            if !worker_record.metadata.environments.includes(host) {
                bail!(
                    "助理托管任务绑定的模型提供商「{}」未在当前环境启用",
                    worker_record.metadata.name
                );
            }
            let snap = worker_record.to_wire_snapshot();
            let environment = self
                .agent_environments
                .get(host)
                .and_then(|agents| agents.get(&grant.worker_agent))
                .cloned()
                .unwrap_or_default();
            if environment.0.is_empty() {
                Some(TurnProvider::Snapshot(Box::new(snap)))
            } else {
                validate_agent_environment(&environment)?;
                Some(TurnProvider::Configured {
                    provider: Some(Box::new(snap)),
                    environment,
                })
            }
        } else {
            let environment = self
                .agent_environments
                .get(host)
                .and_then(|agents| agents.get(&grant.worker_agent))
                .cloned()
                .unwrap_or_default();
            if environment.0.is_empty() {
                Some(TurnProvider::Cli)
            } else {
                validate_agent_environment(&environment)?;
                Some(TurnProvider::Configured {
                    provider: None,
                    environment,
                })
            }
        };
        Ok((control_snapshot, worker_provider))
    }
}

impl ProviderView {
    /// Opens `ProviderStore` under its short-lived OS lock, validates/initializes
    /// disk state, and immediately releases `providers.lock` before returning.
    pub fn open(directory: &Path, legacy: Option<&Path>) -> Result<Self> {
        Ok(ProviderStore::open(directory, legacy)?.into_view())
    }
    pub fn list(&self) -> Response {
        self.config.list()
    }
    pub fn list_for_host(&self, host: &str) -> Result<Response> {
        self.config.list_for_host(host)
    }
    pub fn is_provider_enabled_for_host(&self, host: &str, provider_id: &str) -> bool {
        self.config.is_provider_enabled_for_host(host, provider_id)
    }
    pub fn offline_bundle_for_host(&self, host: &str) -> Result<HostOfflineProviderBundle> {
        self.config.offline_bundle_for_host(host)
    }
    pub fn snapshot_for_host(&self, host: &str, agent: &str) -> Result<Option<ProviderSnapshot>> {
        self.config.snapshot_for_host(host, agent)
    }
    pub fn environments_for_host(&self, host: &str) -> Result<BTreeMap<String, AgentEnvironment>> {
        self.config.environments_for_host(host)
    }
    pub fn session_provider(&self, host: &str, session_id: &str) -> Option<&ProviderSelection> {
        Config::session_provider(&self.session_grants, host, session_id)
    }
    pub fn resolve_new_session_selection(
        &self,
        host: &str,
        agent: &str,
        selection: Option<&ProviderSelection>,
        provider_name_hint: Option<&str>,
    ) -> Result<(ProviderSelection, Option<String>)> {
        self.config
            .resolve_new_session_selection(host, agent, selection, provider_name_hint)
    }
    pub fn launch_for_host(&self, host: &str, agent: &str) -> Result<TurnProvider> {
        self.config
            .launch_for_host(&self.session_grants, host, agent)
    }
    pub fn launch_for_host_selection(
        &self,
        host: &str,
        agent: &str,
        selection: Option<&ProviderSelection>,
        provider_name_hint: Option<&str>,
    ) -> Result<TurnProvider> {
        self.config.launch_for_host_selection(
            &self.session_grants,
            host,
            agent,
            selection,
            provider_name_hint,
        )
    }
    pub fn launch_for_host_session(
        &self,
        host: &str,
        session_id: Option<&str>,
        agent: &str,
        selection: Option<&ProviderSelection>,
        provider_name_hint: Option<&str>,
    ) -> Result<TurnProvider> {
        self.config.launch_for_host_session(
            &self.session_grants,
            host,
            session_id,
            agent,
            selection,
            provider_name_hint,
        )
    }
    pub fn model_endpoint(&self, draft: ProviderDraft) -> Result<discovery::ModelEndpoint> {
        self.config.model_endpoint(draft)
    }
    pub fn prepare_assistant_config(
        &self,
        host: &str,
        input: &mut AssistantConfigInput,
    ) -> Result<AssistantProviderGrant> {
        self.config.prepare_assistant_config(host, input)
    }
    pub fn assistant_grant(
        &self,
        host: &str,
        assistant_id: &str,
    ) -> Option<&AssistantProviderGrant> {
        self.assistant_grants.get(host)?.get(assistant_id)
    }
    pub fn assistant_snapshots(
        &self,
        host: &str,
        assistant_id: &str,
    ) -> Result<(Box<ProviderSnapshot>, Option<TurnProvider>)> {
        self.config
            .assistant_snapshots(&self.assistant_grants, host, assistant_id)
    }
}

impl ProviderStore {
    /// Migrate once by reading the legacy file directly, without starting its daemon.
    /// The legacy file is never modified. Invalid configuration fails closed.
    pub fn open(directory: &Path, legacy: Option<&Path>) -> Result<Self> {
        std::fs::create_dir_all(directory)?;
        if !directory.symlink_metadata()?.is_dir() {
            bail!("Provider 配置目录无效");
        }
        #[cfg(unix)]
        std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700))?;
        let lock_path = directory.join("providers.lock");
        regular(&lock_path)?;
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        options.mode(0o600);
        let lock = options.open(lock_path)?;
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            match lock.try_lock() {
                Ok(()) => break,
                Err(std::fs::TryLockError::WouldBlock) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(10))
                }
                Err(_) => bail!("Provider 配置正被其他窗口使用，请重试"),
            }
        }
        let path = directory.join("providers.json");
        let grants_path = directory.join(SESSION_GRANTS_FILE);
        let exists = regular(&path)?;
        let mut config = if exists {
            read_config(&path, true)?
        } else if let Some(legacy) = legacy.filter(|p| p != &path) {
            if regular(legacy)? {
                read_config(legacy, false)?
            } else {
                Config::default()
            }
        } else {
            Config::default()
        };
        let (mut grants, assistant_grants) = read_grants_file(&grants_path)?;
        let migrated_inline_grants = !config.legacy_host_session_providers.is_empty();
        if migrated_inline_grants {
            for (host, entries) in std::mem::take(&mut config.legacy_host_session_providers) {
                let host_map = grants.entry(host).or_default();
                for entry in entries {
                    host_map.entry(entry.session_id).or_insert(entry.selection);
                }
            }
            if serde_json::to_vec_pretty(&config)?.len() as u64 > MAX_CONFIG {
                bail!("Provider 配置超出大小限制");
            }
            write_grants_file(&grants_path, &grants, &assistant_grants)?;
        }
        let mut store = Self {
            path,
            grants_path,
            config,
            session_grants: Arc::new(grants),
            assistant_grants: Arc::new(assistant_grants),
            _lock: lock,
        };
        if !exists || migrated_inline_grants {
            store.persist(store.config.clone())?;
        } else {
            #[cfg(unix)]
            std::fs::set_permissions(&store.path, std::fs::Permissions::from_mode(0o600))?;
        }
        Ok(store)
    }
    /// Drops the exclusive OS file lock immediately and returns a lock-free read view.
    pub fn into_view(self) -> ProviderView {
        ProviderView {
            config: self.config,
            session_grants: self.session_grants,
            assistant_grants: self.assistant_grants,
        }
    }
    /// Clones a lock-free read view from the store's current validated state.
    pub fn view(&self) -> ProviderView {
        ProviderView {
            config: self.config.clone(),
            session_grants: Arc::clone(&self.session_grants),
            assistant_grants: Arc::clone(&self.assistant_grants),
        }
    }
    /// Includes every association so a Provider in use cannot be offered for deletion.
    pub fn list(&self) -> Response {
        self.config.list()
    }
    pub fn list_for_host(&self, host: &str) -> Result<Response> {
        self.config.list_for_host(host)
    }
    pub fn is_provider_enabled_for_host(&self, host: &str, provider_id: &str) -> bool {
        self.config.is_provider_enabled_for_host(host, provider_id)
    }
    pub fn offline_bundle_for_host(&self, host: &str) -> Result<HostOfflineProviderBundle> {
        self.config.offline_bundle_for_host(host)
    }
    pub fn snapshot_for_host(&self, host: &str, agent: &str) -> Result<Option<ProviderSnapshot>> {
        self.config.snapshot_for_host(host, agent)
    }
    pub fn environments_for_host(&self, host: &str) -> Result<BTreeMap<String, AgentEnvironment>> {
        self.config.environments_for_host(host)
    }
    pub fn save_environment(
        &mut self,
        host: &str,
        agent: &str,
        environment: AgentEnvironment,
    ) -> Result<AgentEnvironment> {
        validate_id(host)?;
        validate_id(agent)?;
        validate_agent_environment(&environment)?;
        let mut next = self.config.clone();
        if environment.0.is_empty() {
            if let Some(agents) = next.agent_environments.get_mut(host) {
                agents.remove(agent);
                if agents.is_empty() {
                    next.agent_environments.remove(host);
                }
            }
        } else {
            next.agent_environments
                .entry(host.into())
                .or_default()
                .insert(agent.into(), environment.clone());
        }
        self.persist(next)?;
        Ok(environment)
    }
    pub fn session_provider(&self, host: &str, session_id: &str) -> Option<&ProviderSelection> {
        Config::session_provider(&self.session_grants, host, session_id)
    }
    pub fn resolve_new_session_selection(
        &self,
        host: &str,
        agent: &str,
        selection: Option<&ProviderSelection>,
        provider_name_hint: Option<&str>,
    ) -> Result<(ProviderSelection, Option<String>)> {
        self.config
            .resolve_new_session_selection(host, agent, selection, provider_name_hint)
    }
    pub fn authorize_host_provider(&mut self, host: &str, provider_id: &str) -> Result<()> {
        validate_id(host)?;
        validate_id(provider_id)?;
        let record = self
            .config
            .providers
            .iter()
            .find(|r| r.metadata.id == provider_id)
            .context("Provider 不存在")?;
        if !record.metadata.environments.includes(host) {
            bail!("所选 Provider 未在当前环境启用");
        }
        if host == "local" {
            return Ok(());
        }
        if self
            .config
            .host_authorized_providers
            .get(host)
            .is_some_and(|set| set.contains(provider_id))
        {
            return Ok(());
        }
        let mut next = self.config.clone();
        next.host_authorized_providers
            .entry(host.into())
            .or_default()
            .insert(provider_id.into());
        self.persist(next)?;
        Ok(())
    }
    pub fn record_host_session_provider(
        &mut self,
        host: &str,
        session_id: &str,
        selection: ProviderSelection,
    ) -> Result<()> {
        validate_id(host)?;
        validate_id(session_id)?;
        if let ProviderSelection::Provider { provider_id } = &selection {
            validate_id(provider_id)?;
            if !self
                .config
                .is_host_provider_authorized(&self.session_grants, host, provider_id)
            {
                bail!("当前主机未获授权使用所选 Provider 凭据");
            }
            if !self
                .config
                .providers
                .iter()
                .any(|r| &r.metadata.id == provider_id)
            {
                bail!("Provider 不存在");
            }
        }
        if host == "local" {
            return Ok(());
        }
        if let Some(existing) = Config::session_provider(&self.session_grants, host, session_id) {
            if existing == &selection {
                return Ok(());
            }
            bail!("当前对话已存在锁定的本地 Provider 授权记录，不能覆盖");
        }
        let mut next_grants = (*self.session_grants).clone();
        next_grants
            .entry(host.into())
            .or_default()
            .insert(session_id.into(), selection);
        write_grants_file(&self.grants_path, &next_grants, &self.assistant_grants)?;
        self.session_grants = Arc::new(next_grants);
        Ok(())
    }
    pub fn prepare_assistant_config(
        &self,
        host: &str,
        input: &mut AssistantConfigInput,
    ) -> Result<AssistantProviderGrant> {
        self.config.prepare_assistant_config(host, input)
    }
    pub fn assistant_grant(
        &self,
        host: &str,
        assistant_id: &str,
    ) -> Option<&AssistantProviderGrant> {
        self.assistant_grants.get(host)?.get(assistant_id)
    }
    pub fn assistant_snapshots(
        &self,
        host: &str,
        assistant_id: &str,
    ) -> Result<(Box<ProviderSnapshot>, Option<TurnProvider>)> {
        self.config
            .assistant_snapshots(&self.assistant_grants, host, assistant_id)
    }
    pub fn record_assistant_grant(
        &mut self,
        host: &str,
        assistant_id: &str,
        grant: AssistantProviderGrant,
    ) -> Result<()> {
        validate_id(host)?;
        validate_id(assistant_id)?;
        validate_id(&grant.control_provider_id)?;
        validate_id(&grant.worker_agent)?;
        if !self
            .config
            .providers
            .iter()
            .any(|r| r.metadata.id == grant.control_provider_id)
        {
            bail!("Provider 不存在");
        }
        if let Some(wpid) = &grant.worker_provider_id {
            validate_id(wpid)?;
            if !self.config.providers.iter().any(|r| &r.metadata.id == wpid) {
                bail!("Provider 不存在");
            }
            if host != "local" {
                self.authorize_host_provider(host, wpid)?;
            }
        }
        let mut next = (*self.assistant_grants).clone();
        next.entry(host.into())
            .or_default()
            .insert(assistant_id.into(), grant);
        write_grants_file(&self.grants_path, &self.session_grants, &next)?;
        self.assistant_grants = Arc::new(next);
        Ok(())
    }
    pub fn remove_assistant_grant(&mut self, host: &str, assistant_id: &str) -> Result<()> {
        validate_id(host)?;
        validate_id(assistant_id)?;
        let mut next = (*self.assistant_grants).clone();
        let mut changed = false;
        if let Some(entries) = next.get_mut(host) {
            changed = entries.remove(assistant_id).is_some();
            if entries.is_empty() {
                next.remove(host);
            }
        }
        if changed {
            write_grants_file(&self.grants_path, &self.session_grants, &next)?;
            self.assistant_grants = Arc::new(next);
        }
        Ok(())
    }
    pub fn launch_for_host(&self, host: &str, agent: &str) -> Result<TurnProvider> {
        self.config
            .launch_for_host(&self.session_grants, host, agent)
    }
    pub fn launch_for_host_selection(
        &self,
        host: &str,
        agent: &str,
        selection: Option<&ProviderSelection>,
        provider_name_hint: Option<&str>,
    ) -> Result<TurnProvider> {
        self.config.launch_for_host_selection(
            &self.session_grants,
            host,
            agent,
            selection,
            provider_name_hint,
        )
    }
    pub fn launch_for_host_session(
        &self,
        host: &str,
        session_id: Option<&str>,
        agent: &str,
        selection: Option<&ProviderSelection>,
        provider_name_hint: Option<&str>,
    ) -> Result<TurnProvider> {
        self.config.launch_for_host_session(
            &self.session_grants,
            host,
            session_id,
            agent,
            selection,
            provider_name_hint,
        )
    }
    pub fn bind(&mut self, host: &str, agent: &str, id: Option<String>) -> Result<Response> {
        validate_id(host)?;
        validate_id(agent)?;
        if let Some(provider_id) = &id {
            let record = self
                .config
                .providers
                .iter()
                .find(|r| &r.metadata.id == provider_id)
                .context("关联的 Provider 不存在")?;
            if !record.metadata.environments.includes(host) {
                bail!("所选 Provider 未在当前环境启用");
            }
        }
        let mut next = self.config.clone();
        let bindings = if host == "local" {
            &mut next.bindings
        } else {
            next.host_bindings.entry(host.into()).or_default()
        };
        if let Some(id) = id {
            bindings.insert(agent.into(), id);
        } else {
            bindings.remove(agent);
        }
        self.persist(next)?;
        self.list_for_host(host)
    }
    pub fn forget_host(&mut self, host: &str) -> Result<()> {
        validate_id(host)?;
        let mut next = self.config.clone();
        let mut next_sessions = (*self.session_grants).clone();
        let mut next_assistants = (*self.assistant_grants).clone();
        let mut grants_changed = next_assistants.remove(host).is_some();
        if host == "local" {
            next.bindings.clear();
        } else {
            next.host_bindings.remove(host);
            next.host_authorized_providers.remove(host);
            for record in &mut next.providers {
                if let ProviderEnvironmentScope::Selected { host_ids } =
                    &mut record.metadata.environments
                {
                    host_ids.retain(|id| id != host);
                }
            }
            if next_sessions.remove(host).is_some() {
                grants_changed = true;
            }
        }
        if grants_changed {
            write_grants_file(&self.grants_path, &next_sessions, &next_assistants)?;
            self.session_grants = Arc::new(next_sessions);
            self.assistant_grants = Arc::new(next_assistants);
        }
        next.agent_environments.remove(host);
        self.persist(next)?;
        Ok(())
    }
    fn bound(&self, id: &str) -> bool {
        self.config
            .bindings
            .values()
            .chain(self.config.host_bindings.values().flat_map(|b| b.values()))
            .any(|value| value == id)
    }
    pub fn delete(&mut self, id: &str) -> Result<Response> {
        let mut next = self.config.clone();
        next.providers.retain(|r| r.metadata.id != id);
        next.bindings.retain(|_, provider| provider != id);
        for bindings in next.host_bindings.values_mut() {
            bindings.retain(|_, provider| provider != id);
        }
        next.host_bindings
            .retain(|_, bindings| !bindings.is_empty());
        for authorized in next.host_authorized_providers.values_mut() {
            authorized.remove(id);
        }
        next.host_authorized_providers
            .retain(|_, authorized| !authorized.is_empty());
        if next.active_id.as_deref() == Some(id) {
            next.active_id = None;
        }
        self.persist(next)
    }
    fn persist(&mut self, config: Config) -> Result<Response> {
        validate_config(&config)?;
        let bytes = serde_json::to_vec_pretty(&config)?;
        if bytes.len() as u64 > MAX_CONFIG {
            bail!("Provider 配置超出大小限制");
        }
        let mut file =
            tempfile::NamedTempFile::new_in(self.path.parent().context("Provider 配置路径无效")?)?;
        #[cfg(unix)]
        file.as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600))?;
        file.write_all(&bytes)?;
        file.as_file().sync_all()?;
        file.persist(&self.path)
            .map_err(|_| anyhow::anyhow!("无法保存 Provider 配置"))?;
        self.config = config;
        Ok(self.list())
    }
    pub fn model_endpoint(&self, draft: ProviderDraft) -> Result<discovery::ModelEndpoint> {
        self.config.model_endpoint(draft)
    }
    pub fn save(&mut self, mut draft: ProviderDraft) -> Result<Response> {
        draft.name = draft.name.trim().to_owned();
        draft.base_url = draft.base_url.trim().trim_end_matches('/').to_owned();
        draft.model = draft.model.trim().to_owned();
        draft.models = draft
            .models
            .into_iter()
            .map(|m| m.trim().to_owned())
            .filter(|m| !m.is_empty())
            .collect();
        draft.models.sort();
        draft.models.dedup();
        draft.models_1m = draft
            .models_1m
            .into_iter()
            .map(|m| m.trim().to_owned())
            .collect();
        draft.models_1m.sort();
        draft.models_1m.dedup();
        draft.environments = match draft.environments {
            ProviderEnvironmentScope::All => ProviderEnvironmentScope::All,
            ProviderEnvironmentScope::Selected { host_ids } => {
                let mut normalized: Vec<String> = host_ids
                    .into_iter()
                    .map(|id| id.trim().to_owned())
                    .filter(|id| !id.is_empty())
                    .collect();
                normalized.sort();
                normalized.dedup();
                ProviderEnvironmentScope::Selected {
                    host_ids: normalized,
                }
            }
        };
        let existing = match &draft.id {
            Some(id) => Some(
                self.config
                    .providers
                    .iter()
                    .find(|r| &r.metadata.id == id)
                    .context("Provider 不存在")?,
            ),
            None => None,
        };
        if let Some(old) = existing
            && draft.auth != continue_protocol::ProviderAuth::None
            && draft.credential.is_none()
            && (old.metadata.base_url != draft.base_url || old.metadata.auth != draft.auth)
        {
            bail!("更改地址或认证方式时，请重新填写凭据");
        }
        if let Some(old) = existing
            && old.metadata.protocol != draft.protocol
            && self.bound(&old.metadata.id)
        {
            bail!("请先解除 Provider 关联，再更改接口协议");
        }
        let credential = if draft.auth == continue_protocol::ProviderAuth::None {
            String::new()
        } else {
            draft
                .credential
                .take()
                .or_else(|| existing.map(|r| r.credential.clone()))
                .context("请填写 Provider 凭据")?
        };
        let metadata = Provider {
            models_1m: draft.models_1m,
            id: draft.id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            name: draft.name,
            protocol: draft.protocol,
            base_url: draft.base_url,
            model: draft.model,
            models: draft.models,
            model_labels: draft.model_labels,
            auth: draft.auth,
            has_credential: !credential.is_empty(),
            revision: uuid::Uuid::new_v4().to_string(),
            environments: draft.environments,
        };
        validate_provider(&metadata, &credential)?;
        let mut next = self.config.clone();
        let provider_id = metadata.id.clone();
        let environments = metadata.environments.clone();
        let record = Record {
            synced: false,
            metadata,
            credential,
        };
        if let Some(old) = next
            .providers
            .iter_mut()
            .find(|r| r.metadata.id == record.metadata.id)
        {
            *old = record;
        } else {
            next.providers.push(record);
        }
        // Automatically unbind any environments that were removed from this Provider's scope.
        if !environments.includes("local") {
            next.bindings.retain(|_, id| id != &provider_id);
        }
        for (host, bindings) in &mut next.host_bindings {
            if !environments.includes(host) {
                bindings.retain(|_, id| id != &provider_id);
            }
        }
        next.host_bindings
            .retain(|_, bindings| !bindings.is_empty());
        for (host, authorized) in &mut next.host_authorized_providers {
            if !environments.includes(host) {
                authorized.remove(&provider_id);
            }
        }
        next.host_authorized_providers
            .retain(|_, authorized| !authorized.is_empty());
        self.persist(next)
    }
}
fn validate_id(id: &str) -> Result<()> {
    if id.is_empty() || id.len() > 255 || id.chars().any(char::is_control) {
        bail!("主机或 Agent ID 无效");
    }
    Ok(())
}
fn validate_config(config: &Config) -> Result<()> {
    if config.schema != 2 || config.providers.len() > 16 {
        bail!("Provider 配置版本或数量无效（最多 16 个）");
    }
    let mut ids = std::collections::HashSet::new();
    for record in &config.providers {
        validate_provider(&record.metadata, &record.credential)?;
        if !ids.insert(&record.metadata.id) {
            bail!("Provider ID 重复");
        }
    }
    if config.host_bindings.len() > 256 {
        bail!("主机关联数量超出限制");
    }
    for host in config.host_bindings.keys() {
        validate_id(host)?;
        if host == "local" {
            bail!("本机关联应使用 bindings 字段");
        }
    }
    for (agent, id) in config
        .bindings
        .iter()
        .chain(config.host_bindings.values().flat_map(|b| b.iter()))
    {
        validate_id(agent)?;
        if !ids.contains(id) {
            bail!("关联的 Provider 不存在");
        }
    }
    if config.agent_environments.len() > 256 {
        bail!("环境变量配置的主机数量超出限制");
    }
    for (host, agents) in &config.agent_environments {
        validate_id(host)?;
        if agents.len() > 64 {
            bail!("环境变量配置的 Agent 数量超出限制");
        }
        for (agent, environment) in agents {
            validate_id(agent)?;
            environment::validate_stored_agent_environment(environment)?;
        }
    }
    if config.host_authorized_providers.len() > 256 {
        bail!("授权主机数量超出限制");
    }
    for (host, authorized) in &config.host_authorized_providers {
        validate_id(host)?;
        if host == "local" {
            bail!("本机关联无需单独保存远程主机授权");
        }
        for id in authorized {
            validate_id(id)?;
            if !ids.contains(id) {
                bail!("授权的 Provider 不存在");
            }
        }
    }
    if config.legacy_host_session_providers.len() > 256 {
        bail!("会话授权主机数量超出限制");
    }
    for (host, sessions) in &config.legacy_host_session_providers {
        validate_id(host)?;
        if host == "local" {
            bail!("本机会话无需单独保存远程主机授权");
        }
        let mut seen = std::collections::HashSet::with_capacity(sessions.len());
        for entry in sessions {
            validate_id(&entry.session_id)?;
            if !seen.insert(&entry.session_id) {
                bail!("会话 Provider 授权记录重复");
            }
            if let ProviderSelection::Provider { provider_id } = &entry.selection {
                validate_id(provider_id)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
