//! Host-local offline cache of Desktop-synced App Providers and custom Agent ENV overrides.
//!
//! Only App Providers whose `environments` scope includes this host are synced here by Desktop.
//! Stored atomically at `<state_dir>/offline_providers.json` with `0o600` permissions and
//! protected by `files::is_protected_internal_path`.
use anyhow::{Context, Result, bail};
use continue_protocol::{
    AgentEnvironment, HostOfflineProviderBundle, ProviderEnvironmentScope, ProviderSelection,
    ProviderSnapshot, TurnProvider,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs::OpenOptions;
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

pub const OFFLINE_PROVIDERS_FILENAME: &str = "offline_providers.json";
const MAX_OFFLINE_PROVIDERS_BYTES: u64 = 256 * 1024;
const SCHEMA_VERSION: u32 = 1;

#[derive(Clone, Serialize, Deserialize)]
struct DiskOfflineProviders {
    schema: u32,
    #[serde(default)]
    providers: Vec<ProviderSnapshot>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    agent_environments: BTreeMap<String, AgentEnvironment>,
}

/// Intentionally does not derive `Debug` or `Serialize` so credentials never leak into logs.
pub struct OfflineProviderStore {
    path: PathBuf,
    bundle: HostOfflineProviderBundle,
    digest: Option<String>,
}

impl OfflineProviderStore {
    pub fn open(state_dir: &Path) -> Self {
        let path = state_dir.join(OFFLINE_PROVIDERS_FILENAME);
        let mut store = Self {
            path,
            bundle: HostOfflineProviderBundle::default(),
            digest: None,
        };
        if let Err(err) = store.load_existing() {
            tracing::warn!(
                target: "continue_server::offline_providers",
                "failed loading offline provider cache (failing closed with empty cache): {err:#}"
            );
            store.bundle = HostOfflineProviderBundle::default();
            store.digest = None;
        }
        store
    }

    pub fn digest(&self) -> Option<&str> {
        self.digest.as_deref()
    }

    pub fn replace(&mut self, bundle: HostOfflineProviderBundle) -> Result<Option<String>> {
        let normalized = validate_and_normalize(bundle)?;
        if normalized.is_empty() {
            match std::fs::remove_file(&self.path) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(err).context("无法移除离线 Provider 缓存文件"),
            }
            self.bundle = normalized;
            self.digest = None;
            return Ok(None);
        }
        let digest = compute_digest(&normalized)?;
        let disk = DiskOfflineProviders {
            schema: SCHEMA_VERSION,
            providers: normalized.providers.clone(),
            agent_environments: normalized.agent_environments.clone(),
        };
        let bytes = serde_json::to_vec(&disk)?;
        if bytes.len() as u64 > MAX_OFFLINE_PROVIDERS_BYTES {
            bail!("离线 Provider 缓存超出 256 KiB 大小上限");
        }
        write_atomic_private(&self.path, &bytes)?;
        register_bundle_secrets(&normalized);
        self.bundle = normalized;
        self.digest = digest.clone();
        Ok(digest)
    }

    /// Resolves a `TurnProvider` from the synced offline bundle for autonomous host execution.
    ///
    /// Returns `Ok(None)` when a `ProviderSelection::Provider` is not present in the synced
    /// bundle; callers must fail closed and never downgrade to `TurnProvider::Cli`.
    pub fn resolve_turn_provider(
        &self,
        agent: &str,
        selection: Option<&ProviderSelection>,
    ) -> Result<Option<TurnProvider>> {
        let env = self
            .bundle
            .agent_environments
            .get(agent)
            .cloned()
            .unwrap_or_default();
        if !env.is_empty() {
            continue_config::validate_agent_environment(&env)?;
        }
        match selection {
            None | Some(ProviderSelection::Cli) => {
                if env.is_empty() {
                    Ok(Some(TurnProvider::Cli))
                } else {
                    Ok(Some(TurnProvider::Configured {
                        provider: None,
                        environment: env,
                    }))
                }
            }
            Some(ProviderSelection::Provider { provider_id }) => {
                let Some(snapshot) = self
                    .bundle
                    .providers
                    .iter()
                    .find(|entry| entry.provider.id == *provider_id)
                    .cloned()
                else {
                    return Ok(None);
                };
                if env.is_empty() {
                    Ok(Some(TurnProvider::Snapshot(Box::new(snapshot))))
                } else {
                    Ok(Some(TurnProvider::Configured {
                        provider: Some(Box::new(snapshot)),
                        environment: env,
                    }))
                }
            }
        }
    }

    fn load_existing(&mut self) -> Result<()> {
        let meta = match std::fs::symlink_metadata(&self.path) {
            Ok(meta) => meta,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(err.into()),
        };
        if meta.file_type().is_symlink()
            || !meta.is_file()
            || meta.len() > MAX_OFFLINE_PROVIDERS_BYTES
        {
            bail!("离线 Provider 缓存文件类型或大小异常");
        }
        let raw = std::fs::read(&self.path)?;
        let parsed: DiskOfflineProviders =
            serde_json::from_slice(&raw).context("离线 Provider 缓存 JSON 格式损坏")?;
        if parsed.schema != SCHEMA_VERSION {
            bail!("离线 Provider 缓存版本不受支持");
        }
        let normalized = validate_and_normalize(HostOfflineProviderBundle {
            providers: parsed.providers,
            agent_environments: parsed.agent_environments,
        })?;
        let digest = compute_digest(&normalized)?;
        register_bundle_secrets(&normalized);
        self.bundle = normalized;
        self.digest = digest;
        Ok(())
    }
}

fn validate_and_normalize(bundle: HostOfflineProviderBundle) -> Result<HostOfflineProviderBundle> {
    let normalized = bundle.normalized();
    if normalized.providers.len() > 16 {
        bail!("离线同步的 Provider 数量超出上限（最多 16 个）");
    }
    let mut seen_ids = HashSet::with_capacity(normalized.providers.len());
    for snap in &normalized.providers {
        if !matches!(snap.provider.environments, ProviderEnvironmentScope::All) {
            bail!("离线同步的 Provider 快照不应携带跨主机范围信息");
        }
        continue_config::validate_provider(&snap.provider, &snap.credential)?;
        if !seen_ids.insert(snap.provider.id.as_str()) {
            bail!("离线同步的 Provider ID 重复");
        }
    }
    if normalized.agent_environments.len() > 64 {
        bail!("离线同步的 Agent 环境变量配置超出上限（最多 64 个）");
    }
    for (agent, env) in &normalized.agent_environments {
        if agent.is_empty() || agent.len() > 255 || agent.chars().any(char::is_control) {
            bail!("离线同步的 Agent ID 无效");
        }
        continue_config::validate_agent_environment(env)?;
    }
    Ok(normalized)
}

fn compute_digest(bundle: &HostOfflineProviderBundle) -> Result<Option<String>> {
    Ok(bundle
        .canonical_json_bytes()?
        .map(|bytes| format!("{:x}", Sha256::digest(bytes))))
}

fn register_bundle_secrets(bundle: &HostOfflineProviderBundle) {
    let mut provider_credentials = Vec::new();
    for snap in &bundle.providers {
        if !snap.credential.is_empty() {
            provider_credentials.push(snap.credential.clone());
        }
    }
    let mut env_secrets = Vec::new();
    for env in bundle.agent_environments.values() {
        for (key, value) in &env.0 {
            if value.is_empty() {
                continue;
            }
            let upper = key.to_ascii_uppercase();
            if upper.contains("TOKEN")
                || upper.contains("KEY")
                || upper.contains("SECRET")
                || upper.contains("PASSWORD")
                || upper.contains("CREDENTIAL")
                || upper.contains("AUTH")
                || (value.contains("://") && value.contains('@'))
            {
                env_secrets.push(value.clone());
            }
        }
    }
    crate::peer_sessions::remember_offline_bundle_secrets(&provider_credentials, &env_secrets);
}

fn write_atomic_private(target: &Path, bytes: &[u8]) -> Result<()> {
    let parent = target.parent().context("离线 Provider 缓存目录无效")?;
    let tmp = parent.join(format!(
        ".{OFFLINE_PROVIDERS_FILENAME}.tmp.{}",
        uuid::Uuid::new_v4()
    ));
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600);
    let write_res = (|| -> Result<()> {
        let mut file = opts.open(&tmp).context("无法创建离线 Provider 临时文件")?;
        file.write_all(bytes)?;
        file.sync_all()?;
        std::fs::rename(&tmp, target).context("无法原子替换离线 Provider 缓存文件")?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    write_res
}

#[cfg(test)]
mod tests {
    use super::*;
    use continue_protocol::{Provider, ProviderAuth, ProviderProtocol};

    fn sample_snapshot(id: &str, name: &str, cred: &str) -> ProviderSnapshot {
        ProviderSnapshot {
            provider: Provider {
                id: id.into(),
                name: name.into(),
                protocol: ProviderProtocol::AnthropicMessages,
                base_url: "https://api.example.com".into(),
                model: "claude-sonnet-4-5".into(),
                models: vec!["claude-sonnet-4-5".into()],
                model_labels: BTreeMap::new(),
                models_1m: vec![],
                auth: ProviderAuth::ApiKey,
                has_credential: true,
                revision: "rev-1".into(),
                environments: ProviderEnvironmentScope::Selected {
                    host_ids: vec!["local".into(), "other-host".into()],
                },
            },
            credential: cred.into(),
        }
    }

    #[test]
    fn offline_store_roundtrip_strips_scope_computes_deterministic_digest_and_clears_on_empty() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = OfflineProviderStore::open(dir.path());
        assert!(store.digest().is_none());

        let mut env = BTreeMap::new();
        env.insert("HTTPS_PROXY".into(), "http://127.0.0.1:7890".into());
        let bundle = HostOfflineProviderBundle {
            providers: vec![
                sample_snapshot("p-b", "B", "sk-secret-b"),
                sample_snapshot("p-a", "A", "sk-secret-a"),
            ],
            agent_environments: BTreeMap::from([("claude".into(), AgentEnvironment(env))]),
        };
        let digest = store
            .replace(bundle.clone())
            .unwrap()
            .expect("non-empty digest");
        let client_digest = continue_client::offline_provider_bundle_digest(&bundle)
            .unwrap()
            .expect("client digest");
        assert_eq!(digest, client_digest);

        let disk_raw =
            std::fs::read_to_string(dir.path().join(OFFLINE_PROVIDERS_FILENAME)).unwrap();
        assert!(
            !disk_raw.contains("other-host"),
            "cross-host scope metadata must never persist to remote offline cache"
        );

        let reopened = OfflineProviderStore::open(dir.path());
        assert_eq!(reopened.digest(), Some(digest.as_str()));
        match reopened
            .resolve_turn_provider(
                "claude",
                Some(&ProviderSelection::Provider {
                    provider_id: "p-a".into(),
                }),
            )
            .unwrap()
        {
            Some(TurnProvider::Configured {
                provider: Some(snap),
                environment,
            }) => {
                assert_eq!(snap.provider.id, "p-a");
                assert_eq!(snap.credential, "sk-secret-a");
                assert_eq!(environment.0["HTTPS_PROXY"], "http://127.0.0.1:7890");
            }
            other => panic!("expected configured provider snapshot, got {other:?}"),
        }
        assert!(
            reopened
                .resolve_turn_provider(
                    "claude",
                    Some(&ProviderSelection::Provider {
                        provider_id: "p-missing".into(),
                    }),
                )
                .unwrap()
                .is_none(),
            "unsynced provider must fail closed"
        );

        // Clearing removes the disk file cleanly.
        assert!(
            store
                .replace(HostOfflineProviderBundle::default())
                .unwrap()
                .is_none()
        );
        assert!(!dir.path().join(OFFLINE_PROVIDERS_FILENAME).exists());
    }
}
