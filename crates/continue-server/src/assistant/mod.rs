//! Assistant Supervisor: sleep-wake HTTP Brain control loop, connection-scoped V1 credentials,
//! V2 `0600` lease management, and host-wide FIFO Worker task supervision.
pub(crate) mod http_llm;
pub(crate) mod tools;

use crate::{
    DispatchFrameContext, Service, admission, agent_workdir,
    assistant_store::{QueuedTaskReadiness, SubmissionOrigin},
    peer_sessions,
    redaction::Redactor,
    runtime,
    runtime::db,
    upgrade, workspaces,
};
use anyhow::{Context, Result, bail};
use continue_config::reqwest;
use continue_protocol::{
    AssistantConfigInput, AssistantDecisionItem, AssistantEventKind, AssistantLeasePayload,
    AssistantLeaseState, AssistantStatus, AssistantWakeSource, AssistantWorkerCredentialMode,
    ChangeAttributionState, ManagedTaskStatus, ProjectAuthorizationState, ProviderProtocol,
    ProviderSelection, ProviderSnapshot, Request, Response, Status, TurnProvider,
};
use http_llm::{BrainTurnMessage, HttpAuthFailed, complete_control_step};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    os::unix::fs::PermissionsExt,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{Notify, watch};
use tools::{execute_brain_tool, v1_tool_specs};
use uuid::Uuid;

pub(crate) const MAX_CONTROL_STEPS: usize = 12;
const BRAIN_TURN_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_LEASE_BYTES: usize = 64 * 1024;

#[derive(Clone, PartialEq, Eq)]
struct AssistantCredentialConfigStamp {
    provider_id: String,
    provider_protocol: ProviderProtocol,
    worker_credential_mode: AssistantWorkerCredentialMode,
    default_worker_agent: String,
}

impl AssistantCredentialConfigStamp {
    fn from_config(cfg: &AssistantConfigInput) -> Self {
        Self {
            provider_id: cfg.provider_id.clone(),
            provider_protocol: cfg.provider_protocol.clone(),
            worker_credential_mode: cfg.worker_credential_mode,
            default_worker_agent: cfg.default_worker_agent.clone(),
        }
    }
}

#[derive(Clone)]
struct ConnectionAssistantCredentials {
    config_stamp: AssistantCredentialConfigStamp,
    control_provider: Option<Box<ProviderSnapshot>>,
    worker_provider: Option<TurnProvider>,
}

fn turn_provider_matches_config(wp: &TurnProvider, cfg: &AssistantConfigInput) -> bool {
    match cfg.worker_credential_mode {
        AssistantWorkerCredentialMode::SharedProvider => match wp {
            TurnProvider::Snapshot(snap) => {
                snap.provider.id == cfg.provider_id
                    && snap.provider.protocol == cfg.provider_protocol
            }
            TurnProvider::Configured {
                provider: Some(snap),
                ..
            } => {
                snap.provider.id == cfg.provider_id
                    && snap.provider.protocol == cfg.provider_protocol
            }
            TurnProvider::Cli
            | TurnProvider::Configured { provider: None, .. }
            | TurnProvider::Cached { .. } => false,
        },
        AssistantWorkerCredentialMode::Cli => matches!(
            wp,
            TurnProvider::Cli | TurnProvider::Configured { provider: None, .. }
        ),
    }
}

#[derive(Serialize, Deserialize)]
struct PersistedLeaseDisk {
    lease_epoch: u64,
    control_provider: Box<ProviderSnapshot>,
    #[serde(default)]
    worker_launch: Option<TurnProvider>,
    #[serde(default)]
    worker_agent: Option<String>,
}

struct AssistantWakeSlot {
    cancel_tx: watch::Sender<bool>,
    pending: VecDeque<AssistantWakeSource>,
}

fn wake_source_carries_user_input(source: &AssistantWakeSource) -> bool {
    matches!(
        source,
        AssistantWakeSource::UserMessage { .. }
            | AssistantWakeSource::ManualPatrol {
                request_id: Some(_),
            }
    )
}

fn push_or_coalesce_wake_source(
    queue: &mut VecDeque<AssistantWakeSource>,
    source: AssistantWakeSource,
) {
    if wake_source_carries_user_input(&source) {
        queue.push_back(source);
        return;
    }
    if let Some(back) = queue.back_mut()
        && !wake_source_carries_user_input(back)
    {
        *back = source;
        return;
    }
    queue.push_back(source);
}

#[derive(Clone)]
pub(crate) struct AssistantHub {
    http_client: reqwest::Client,
    next_conn_id: Arc<AtomicU64>,
    ephemeral_creds: Arc<Mutex<HashMap<String, HashMap<u64, ConnectionAssistantCredentials>>>>,
    launching_sessions: Arc<Mutex<HashSet<String>>>,
    wake_slots: Arc<Mutex<HashMap<String, AssistantWakeSlot>>>,
    deferred_wakes: Arc<Mutex<HashMap<String, VecDeque<AssistantWakeSource>>>>,
    pub(crate) supervisor_notify: Arc<Notify>,
}

struct LaunchingSessionGuard {
    launching: Arc<Mutex<HashSet<String>>>,
    session_id: String,
}

impl Drop for LaunchingSessionGuard {
    fn drop(&mut self) {
        if let Ok(mut set) = self.launching.lock() {
            set.remove(&self.session_id);
        }
    }
}

pub(crate) struct AssistantConnectionGuard {
    hub: AssistantHub,
    pub(crate) connection_id: u64,
}

impl Drop for AssistantConnectionGuard {
    fn drop(&mut self) {
        self.hub.clear_connection_credentials(self.connection_id);
    }
}

impl AssistantHub {
    pub(crate) fn new() -> Result<Self> {
        let http_client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .build()
            .context("无法初始化助理 HTTP 客户端")?;
        Ok(Self {
            http_client,
            next_conn_id: Arc::new(AtomicU64::new(1)),
            ephemeral_creds: Arc::default(),
            launching_sessions: Arc::default(),
            wake_slots: Arc::default(),
            deferred_wakes: Arc::default(),
            supervisor_notify: Arc::new(Notify::new()),
        })
    }

    fn begin_launching_session(&self, session_id: &str) -> LaunchingSessionGuard {
        if let Ok(mut set) = self.launching_sessions.lock() {
            set.insert(session_id.to_owned());
        }
        LaunchingSessionGuard {
            launching: self.launching_sessions.clone(),
            session_id: session_id.to_owned(),
        }
    }

    fn is_session_launching(&self, session_id: &str) -> bool {
        self.launching_sessions
            .lock()
            .is_ok_and(|set| set.contains(session_id))
    }

    pub(crate) fn register_connection(&self) -> AssistantConnectionGuard {
        let id = self.next_conn_id.fetch_add(1, Ordering::Relaxed);
        AssistantConnectionGuard {
            hub: self.clone(),
            connection_id: id,
        }
    }

    pub(crate) fn clear_connection_credentials(&self, connection_id: u64) {
        if let Ok(mut guard) = self.ephemeral_creds.lock() {
            guard.retain(|_, by_conn| {
                by_conn.remove(&connection_id);
                !by_conn.is_empty()
            });
        }
    }

    pub(crate) fn invalidate_incompatible_credentials(
        &self,
        assistant_id: &str,
        cfg: &AssistantConfigInput,
    ) {
        let expected = AssistantCredentialConfigStamp::from_config(cfg);
        if let Ok(mut guard) = self.ephemeral_creds.lock() {
            let remove_all = if let Some(by_conn) = guard.get_mut(assistant_id) {
                by_conn.retain(|_, entry| {
                    entry.config_stamp == expected
                        && entry.control_provider.as_ref().is_none_or(|cp| {
                            cp.provider.id == cfg.provider_id
                                && cp.provider.protocol == cfg.provider_protocol
                        })
                        && entry
                            .worker_provider
                            .as_ref()
                            .is_none_or(|wp| turn_provider_matches_config(wp, cfg))
                });
                by_conn.is_empty()
            } else {
                false
            };
            if remove_all {
                guard.remove(assistant_id);
            }
        }
    }

    pub(crate) fn cache_connection_credentials(
        &self,
        service: &Service,
        connection_id: u64,
        assistant_id: &str,
        control_provider: Option<Box<ProviderSnapshot>>,
        worker_provider: Option<TurnProvider>,
    ) {
        if control_provider.is_none() && worker_provider.is_none() {
            return;
        }
        let Ok((cfg, _)) = db(&service.database, |d| {
            d.get_assistant_config(&service.state_dir, assistant_id)
        }) else {
            return;
        };
        let stamp = AssistantCredentialConfigStamp::from_config(&cfg);
        let valid_control = control_provider.filter(|cp| {
            cp.provider.id == cfg.provider_id && cp.provider.protocol == cfg.provider_protocol
        });
        let valid_worker = worker_provider.filter(|wp| turn_provider_matches_config(wp, &cfg));
        if valid_control.is_none() && valid_worker.is_none() {
            return;
        }
        if let Ok(mut guard) = self.ephemeral_creds.lock() {
            let by_conn = guard.entry(assistant_id.to_owned()).or_default();
            match by_conn.get_mut(&connection_id) {
                Some(existing) if existing.config_stamp == stamp => {
                    if let Some(cp) = valid_control {
                        existing.control_provider = Some(cp);
                    }
                    if let Some(wp) = valid_worker {
                        existing.worker_provider = Some(wp);
                    }
                }
                _ => {
                    by_conn.insert(
                        connection_id,
                        ConnectionAssistantCredentials {
                            config_stamp: stamp,
                            control_provider: valid_control,
                            worker_provider: valid_worker,
                        },
                    );
                }
            }
        }
    }

    pub(crate) fn cancel_turn(&self, assistant_id: &str) -> bool {
        if let Ok(guard) = self.wake_slots.lock()
            && let Some(slot) = guard.get(assistant_id)
        {
            let _ = slot.cancel_tx.send(true);
            return true;
        }
        false
    }

    pub(crate) fn cancel_all_turns(&self) {
        if let Ok(mut guard) = self.wake_slots.lock() {
            for slot in guard.values_mut() {
                slot.pending.clear();
                let _ = slot.cancel_tx.send(true);
            }
        }
    }

    fn write_lease_file(
        state_dir: &Path,
        assistant_id: &str,
        lease_epoch: u64,
        worker_agent: Option<String>,
        payload: &AssistantLeasePayload,
    ) -> Result<()> {
        let dir = workspaces::assistant_private_state_dir(state_dir, assistant_id)?;
        let disk = PersistedLeaseDisk {
            lease_epoch,
            control_provider: payload.control_provider.clone(),
            worker_launch: payload.worker_launch.clone(),
            worker_agent,
        };
        let bytes = serde_json::to_vec(&disk)?;
        if bytes.len() > MAX_LEASE_BYTES {
            bail!("离线值守凭据超过 64 KiB 上限");
        }
        let target = dir.join("lease.json");
        let tmp = dir.join("lease.json.tmp");
        std::fs::write(&tmp, &bytes)?;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
        if let Ok(file) = std::fs::File::open(&tmp) {
            let _ = file.sync_all();
        }
        std::fs::rename(&tmp, &target)?;
        Ok(())
    }

    fn read_lease_file(
        state_dir: &Path,
        assistant_id: &str,
        expected_epoch: u64,
        expected_provider_id: &str,
    ) -> Result<PersistedLeaseDisk> {
        let dir = workspaces::assistant_private_state_dir(state_dir, assistant_id)?;
        let path = dir.join("lease.json");
        let meta = std::fs::symlink_metadata(&path).context("离线凭据文件不存在")?;
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_LEASE_BYTES as u64 {
            bail!("离线凭据文件状态异常");
        }
        let raw = std::fs::read(&path)?;
        let parsed: PersistedLeaseDisk =
            serde_json::from_slice(&raw).context("离线凭据文件格式损坏")?;
        if parsed.lease_epoch != expected_epoch
            || parsed.control_provider.provider.id != expected_provider_id
        {
            bail!("离线凭据代数或关联提供商不匹配");
        }
        Ok(parsed)
    }

    fn resolve_brain_snapshot(
        &self,
        service: &Service,
        assistant_id: &str,
    ) -> Result<Option<(Box<ProviderSnapshot>, bool)>> {
        db(&service.database, |d| {
            let summary = d.get_assistant_summary(assistant_id)?;
            let (cfg, _) = d.get_assistant_config(&service.state_dir, assistant_id)?;
            self.resolve_brain_snapshot_in_store(
                &service.state_dir,
                d,
                assistant_id,
                &summary,
                &cfg,
            )
        })
    }

    fn resolve_brain_snapshot_in_store(
        &self,
        state_dir: &Path,
        store: &crate::store::Store,
        assistant_id: &str,
        summary: &continue_protocol::AssistantSummary,
        cfg: &AssistantConfigInput,
    ) -> Result<Option<(Box<ProviderSnapshot>, bool)>> {
        let expected = AssistantCredentialConfigStamp::from_config(cfg);
        if let Ok(guard) = self.ephemeral_creds.lock()
            && let Some(by_conn) = guard.get(assistant_id)
        {
            let mut conn_ids: Vec<u64> = by_conn.keys().copied().collect();
            conn_ids.sort_unstable_by(|a, b| b.cmp(a));
            for cid in conn_ids {
                if let Some(entry) = by_conn.get(&cid)
                    && entry.config_stamp == expected
                    && let Some(cp) = &entry.control_provider
                    && cp.provider.id == cfg.provider_id
                    && cp.provider.protocol == cfg.provider_protocol
                {
                    return Ok(Some((cp.clone(), false)));
                }
            }
        }
        if summary.lease_state == AssistantLeaseState::Active {
            match Self::read_lease_file(
                state_dir,
                assistant_id,
                summary.lease_epoch,
                &cfg.provider_id,
            ) {
                Ok(disk) => return Ok(Some((disk.control_provider, true))),
                Err(err) => {
                    let _ = store.db.execute(
                        "UPDATE assistants
                         SET lease_state = 'auth_failed',
                             status = CASE WHEN pause_reason IS NOT NULL THEN 'paused' ELSE 'lease_error' END,
                             state_seq = state_seq + 1
                         WHERE id = ?1",
                        [assistant_id],
                    );
                    store.state_hub().bump_assistants();
                    return Err(err);
                }
            }
        }
        Ok(None)
    }

    fn resolve_worker_provider(
        &self,
        service: &Service,
        assistant_id: &str,
    ) -> Result<Option<TurnProvider>> {
        let (summary, (cfg, _)) = db(&service.database, |d| {
            Ok((
                d.get_assistant_summary(assistant_id)?,
                d.get_assistant_config(&service.state_dir, assistant_id)?,
            ))
        })?;
        self.resolve_worker_provider_with_loaded_config(
            &service.state_dir,
            assistant_id,
            &summary,
            &cfg,
        )
    }

    fn resolve_worker_provider_with_loaded_config(
        &self,
        state_dir: &Path,
        assistant_id: &str,
        summary: &continue_protocol::AssistantSummary,
        cfg: &AssistantConfigInput,
    ) -> Result<Option<TurnProvider>> {
        let expected = AssistantCredentialConfigStamp::from_config(cfg);
        if let Ok(guard) = self.ephemeral_creds.lock()
            && let Some(by_conn) = guard.get(assistant_id)
        {
            let mut conn_ids: Vec<u64> = by_conn.keys().copied().collect();
            conn_ids.sort_unstable_by(|a, b| b.cmp(a));
            for cid in conn_ids {
                if let Some(entry) = by_conn.get(&cid)
                    && entry.config_stamp == expected
                    && let Some(wp) = &entry.worker_provider
                    && turn_provider_matches_config(wp, cfg)
                {
                    return Ok(Some(wp.clone()));
                }
            }
        }
        if summary.lease_state == AssistantLeaseState::Active
            && let Ok(disk) = Self::read_lease_file(
                state_dir,
                assistant_id,
                summary.lease_epoch,
                &cfg.provider_id,
            )
        {
            let agent_matches = disk
                .worker_agent
                .as_deref()
                .is_none_or(|a| a == cfg.default_worker_agent);
            if agent_matches
                && let Some(wp) = disk.worker_launch
                && turn_provider_matches_config(&wp, cfg)
            {
                return Ok(Some(wp));
            }
            if cfg.worker_credential_mode == AssistantWorkerCredentialMode::SharedProvider
                && disk.control_provider.provider.id == cfg.provider_id
                && disk.control_provider.provider.protocol == cfg.provider_protocol
            {
                return Ok(Some(TurnProvider::Snapshot(disk.control_provider)));
            }
        }
        if cfg.worker_credential_mode == AssistantWorkerCredentialMode::Cli {
            return Ok(Some(TurnProvider::Cli));
        }
        Ok(None)
    }

    fn resolve_worker_provider_for_session(
        &self,
        service: &Service,
        assistant_id: &str,
        session: &continue_protocol::Session,
    ) -> Result<std::result::Result<Option<TurnProvider>, String>> {
        let (summary, (cfg, _)) = db(&service.database, |d| {
            Ok((
                d.get_assistant_summary(assistant_id)?,
                d.get_assistant_config(&service.state_dir, assistant_id)?,
            ))
        })?;
        if session.agent != cfg.default_worker_agent {
            return Ok(Err(format!(
                "助理默认托管执行器已变更为「{}」，与该排队任务锁定的「{}」会话不兼容；请重新生成计划",
                cfg.default_worker_agent, session.agent
            )));
        }
        match (cfg.worker_credential_mode, &session.provider_selection) {
            (AssistantWorkerCredentialMode::Cli, None | Some(ProviderSelection::Cli)) => {}
            (AssistantWorkerCredentialMode::Cli, Some(ProviderSelection::Provider { .. })) => {
                return Ok(Err(
                    "助理已切换为沿用 CLI 凭据，与该排队任务锁定的共享提供商会话不兼容；请重新生成计划"
                        .into(),
                ));
            }
            (AssistantWorkerCredentialMode::SharedProvider, None) => {}
            (
                AssistantWorkerCredentialMode::SharedProvider,
                Some(ProviderSelection::Provider { provider_id }),
            ) if provider_id == &cfg.provider_id => {}
            (
                AssistantWorkerCredentialMode::SharedProvider,
                Some(ProviderSelection::Provider { .. }),
            ) => {
                return Ok(Err(
                    "助理绑定的提供商已变更，与该排队任务锁定的提供商不兼容；请重新生成计划".into(),
                ));
            }
            (AssistantWorkerCredentialMode::SharedProvider, Some(ProviderSelection::Cli)) => {
                return Ok(Err(
                    "助理已切换为共享提供商凭据，与该排队任务锁定的 CLI 会话不兼容；请重新生成计划"
                        .into(),
                ));
            }
        }
        let Some(wp) = self.resolve_worker_provider_with_loaded_config(
            &service.state_dir,
            assistant_id,
            &summary,
            &cfg,
        )?
        else {
            return Ok(Ok(None));
        };
        let wp_compatible_with_session = match &session.provider_selection {
            None => true,
            Some(ProviderSelection::Cli) => matches!(
                wp,
                TurnProvider::Cli | TurnProvider::Configured { provider: None, .. }
            ),
            Some(ProviderSelection::Provider { provider_id }) => match &wp {
                TurnProvider::Snapshot(snap) => &snap.provider.id == provider_id,
                TurnProvider::Configured {
                    provider: Some(snap),
                    ..
                } => &snap.provider.id == provider_id,
                _ => false,
            },
        };
        if !wp_compatible_with_session {
            return Ok(Ok(None));
        }
        Ok(Ok(Some(wp)))
    }

    pub(crate) fn trigger_wake(
        &self,
        service: &Service,
        assistant_id: String,
        source: AssistantWakeSource,
    ) -> Result<()> {
        type SpawnArgs = (
            AssistantConfigInput,
            AssistantWakeSource,
            Box<ProviderSnapshot>,
            bool,
            watch::Receiver<bool>,
        );
        let spawn_args: Option<SpawnArgs> = db(&service.database, |d| {
            let summary = d.get_assistant_summary(&assistant_id)?;
            let is_paused =
                summary.status == AssistantStatus::Paused || summary.pause_reason.is_some();
            if is_paused && !matches!(source, AssistantWakeSource::UserMessage { .. }) {
                return Ok(None);
            }
            if let AssistantWakeSource::ManagedTaskEvent { session_id, .. } = &source
                && !d.is_session_authorized_for_assistant_brain(&assistant_id, session_id)?
            {
                return Ok(None);
            }

            // Lock hierarchy: `service.database` -> `wake_slots` / `deferred_wakes` / `ephemeral_creds`.
            // Neither `wake_slots` nor `deferred_wakes` ever acquires `service.database`.
            let mut slots = self
                .wake_slots
                .lock()
                .map_err(|_| anyhow::anyhow!("助理唤醒调度锁异常"))?;
            if let Some(slot) = slots.get_mut(&assistant_id) {
                push_or_coalesce_wake_source(&mut slot.pending, source);
                let _ = d.set_assistant_status(&assistant_id, AssistantStatus::Waking, None, false);
                return Ok(None);
            }

            let (cfg, _) = d.get_assistant_config(&service.state_dir, &assistant_id)?;
            let Some((snapshot, from_lease)) = self.resolve_brain_snapshot_in_store(
                &service.state_dir,
                d,
                &assistant_id,
                &summary,
                &cfg,
            )?
            else {
                if let Ok(mut deferred) = self.deferred_wakes.lock() {
                    let queue = deferred.entry(assistant_id.clone()).or_default();
                    push_or_coalesce_wake_source(queue, source);
                }
                let _ = d.set_assistant_status(
                    &assistant_id,
                    AssistantStatus::AwaitingCredentials,
                    None,
                    true,
                );
                return Ok(None);
            };

            let mark_unread = !wake_source_carries_user_input(&source);
            // Commit `AssistantStatus::Waking` synchronously before releasing `service.database`
            // so callers observing `Response::Accepted` never read a stale `ArmedIdle` snapshot.
            d.set_assistant_status(&assistant_id, AssistantStatus::Waking, None, mark_unread)?;
            let (cancel_tx, cancel_rx) = watch::channel(false);
            slots.insert(
                assistant_id.clone(),
                AssistantWakeSlot {
                    cancel_tx,
                    pending: VecDeque::new(),
                },
            );
            Ok(Some((cfg, source, snapshot, from_lease, cancel_rx)))
        })?;

        if let Some((cfg, first_source, snapshot, from_lease, cancel_rx)) = spawn_args {
            let srv = service.clone();
            tokio::spawn(async move {
                run_brain_wake_worker(
                    srv,
                    assistant_id,
                    cfg,
                    first_source,
                    snapshot,
                    from_lease,
                    cancel_rx,
                )
                .await;
            });
        }
        Ok(())
    }

    pub(crate) fn resume_if_awaiting_credentials(&self, service: &Service, assistant_id: &str) {
        let can_brain = self
            .resolve_brain_snapshot(service, assistant_id)
            .ok()
            .flatten()
            .is_some();
        let can_worker = self
            .resolve_worker_provider(service, assistant_id)
            .ok()
            .flatten()
            .is_some();

        let deferred_list: Vec<AssistantWakeSource> = if can_brain {
            self.deferred_wakes
                .lock()
                .ok()
                .and_then(|mut map| map.remove(assistant_id))
                .map(Vec::from)
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        if !deferred_list.is_empty() {
            for src in deferred_list {
                let _ = self.trigger_wake(service, assistant_id.to_owned(), src);
            }
        }
        let still_has_deferred = self
            .deferred_wakes
            .lock()
            .is_ok_and(|map| map.get(assistant_id).is_some_and(|q| !q.is_empty()));
        let has_active_wake = self
            .wake_slots
            .lock()
            .is_ok_and(|slots| slots.contains_key(assistant_id));
        let has_ready_queued_worker = db(&service.database, |d| {
            let sids = d.queued_managed_task_session_ids()?;
            for sid in sids {
                if matches!(
                    d.evaluate_queued_managed_task_readiness(&sid)?,
                    QueuedTaskReadiness::Ready { assistant_id: ref aid } if aid == assistant_id
                ) {
                    return Ok(true);
                }
            }
            Ok(false)
        })
        .unwrap_or(false);
        let needs_status_heal = !has_active_wake
            && !still_has_deferred
            && (!has_ready_queued_worker || can_worker)
            && db(&service.database, |d| {
                Ok(d.get_assistant_summary(assistant_id)
                    .is_ok_and(|s| s.status == AssistantStatus::AwaitingCredentials))
            })
            .unwrap_or(false);
        if needs_status_heal {
            let _ = db(&service.database, |d| {
                let open_decisions = !d.list_open_assistant_decisions(assistant_id, 1)?.is_empty();
                d.set_assistant_status(
                    assistant_id,
                    if open_decisions {
                        AssistantStatus::WaitingDecision
                    } else {
                        AssistantStatus::ArmedIdle
                    },
                    None,
                    false,
                )
            });
        }
        if can_worker {
            self.supervisor_notify.notify_one();
        }
    }
}

enum NextWakeStep {
    RunNext {
        cfg: Box<AssistantConfigInput>,
        source: AssistantWakeSource,
        snapshot: Box<ProviderSnapshot>,
        from_lease: bool,
        cancel_rx: watch::Receiver<bool>,
    },
    Finish,
}

async fn run_brain_wake_worker(
    service: Service,
    assistant_id: String,
    mut cfg: AssistantConfigInput,
    mut source: AssistantWakeSource,
    mut snapshot: Box<ProviderSnapshot>,
    mut from_lease: bool,
    mut cancel_rx: watch::Receiver<bool>,
) {
    loop {
        let turn_id = Uuid::new_v4().to_string();
        let redactor = Redactor::new([snapshot.credential.clone()]);
        let mark_unread = !wake_source_carries_user_input(&source);

        let wake_logged = db(&service.database, |d| {
            d.set_assistant_status(&assistant_id, AssistantStatus::Waking, None, mark_unread)?;
            d.append_assistant_event(
                &assistant_id,
                Some(&turn_id),
                &AssistantEventKind::WakeStarted {
                    turn_id: turn_id.clone(),
                    source: source.clone(),
                    model: cfg.interactive_model.clone(),
                },
            )?;
            Ok(())
        });

        let outcome: Result<()> = async {
            wake_logged?;
            let (static_system, dynamic_system, mut messages) =
                build_brain_prompt_context(&service, &assistant_id, &source)?;
            let tools = v1_tool_specs();
            let deadline = Instant::now() + BRAIN_TURN_TIMEOUT;
            let mut concluded = false;

            for _step in 0..MAX_CONTROL_STEPS {
                if *cancel_rx.borrow() {
                    bail!("已取消当前助理推理轮次");
                }
                let remaining = deadline
                    .checked_duration_since(Instant::now())
                    .context("助理单轮推理超时（180s）")?;

                let step_fut = complete_control_step(
                    &service.assistants.http_client,
                    &snapshot,
                    &cfg.interactive_model,
                    cfg.effort,
                    &static_system,
                    &dynamic_system,
                    &tools,
                    &messages,
                    remaining,
                );
                let step_resp = tokio::select! {
                    res = step_fut => res?,
                    _ = cancel_rx.changed() => {
                        bail!("已取消当前助理推理轮次");
                    }
                };

                if step_resp.tool_calls.is_empty() {
                    let text = redactor.text(step_resp.text.trim());
                    if text.is_empty() {
                        bail!("模型返回了空响应（未包含任何有效回复或控制工具调用）");
                    }
                    db(&service.database, |d| {
                        d.append_assistant_event(
                            &assistant_id,
                            Some(&turn_id),
                            &AssistantEventKind::AssistantText {
                                turn_id: turn_id.clone(),
                                text,
                            },
                        )
                    })?;
                    concluded = true;
                    break;
                }

                let mut results = Vec::with_capacity(step_resp.tool_calls.len());
                let mut turn_done = false;
                for call in &step_resp.tool_calls {
                    let exec =
                        execute_brain_tool(&service, &assistant_id, &turn_id, call, &redactor)
                            .await;
                    let _ = db(&service.database, |d| {
                        d.append_assistant_event(
                            &assistant_id,
                            Some(&turn_id),
                            &AssistantEventKind::ControlTool {
                                turn_id: turn_id.clone(),
                                tool_call_id: call.id.clone(),
                                name: call.name.clone(),
                                summary: exec.ui_summary.clone(),
                                is_error: exec.is_error,
                            },
                        )
                    });
                    results.push((call.id.clone(), exec.tool_output, exec.is_error));
                    if exec.concludes_turn {
                        turn_done = true;
                        break;
                    }
                }

                messages.push(BrainTurnMessage::Assistant {
                    text: redactor.text(&step_resp.text),
                    tool_calls: step_resp.tool_calls,
                });
                messages.push(BrainTurnMessage::ToolResults { results });

                if turn_done {
                    concluded = true;
                    break;
                }
            }

            if !concluded {
                db(&service.database, |d| {
                    d.append_assistant_event(
                        &assistant_id,
                        Some(&turn_id),
                        &AssistantEventKind::AssistantText {
                            turn_id: turn_id.clone(),
                            text: format!(
                                "已达到单轮控制步数上限（{MAX_CONTROL_STEPS} 步），已暂停进一步探查；如需继续请发送指令。"
                            ),
                        },
                    )
                })?;
            }
            Ok(())
        }
        .await;

        let step = db(&service.database, |d| {
            let mut lease_auth_failed = false;
            match &outcome {
                Ok(()) => {
                    d.db.execute(
                        "UPDATE assistants SET consecutive_failures = 0 WHERE id = ?1",
                        [&assistant_id],
                    )?;
                    d.append_assistant_event(
                        &assistant_id,
                        Some(&turn_id),
                        &AssistantEventKind::TurnState {
                            turn_id: turn_id.clone(),
                            failed: false,
                            message: None,
                        },
                    )?;
                }
                Err(err) => {
                    lease_auth_failed = err.is::<HttpAuthFailed>() && from_lease;
                    let clean_msg = redactor.text(&err.to_string());
                    if lease_auth_failed {
                        d.db.execute(
                            "UPDATE assistants SET lease_state = 'auth_failed' WHERE id = ?1",
                            [&assistant_id],
                        )?;
                    }
                    d.append_assistant_event(
                        &assistant_id,
                        Some(&turn_id),
                        &AssistantEventKind::TurnState {
                            turn_id: turn_id.clone(),
                            failed: true,
                            message: Some(clean_msg),
                        },
                    )?;
                }
            }

            let summary = d.get_assistant_summary(&assistant_id)?;
            let is_paused =
                summary.status == AssistantStatus::Paused || summary.pause_reason.is_some();

            let mut slots = service
                .assistants
                .wake_slots
                .lock()
                .map_err(|_| anyhow::anyhow!("助理唤醒调度锁异常"))?;
            let next_queued = if let Some(slot) = slots.get_mut(&assistant_id) {
                loop {
                    let Some(candidate) = slot.pending.pop_front() else {
                        break None;
                    };
                    if is_paused && !matches!(candidate, AssistantWakeSource::UserMessage { .. }) {
                        continue;
                    }
                    if let AssistantWakeSource::ManagedTaskEvent { session_id, .. } = &candidate
                        && !d
                            .is_session_authorized_for_assistant_brain(&assistant_id, session_id)
                            .unwrap_or(false)
                    {
                        continue;
                    }
                    break Some(candidate);
                }
            } else {
                None
            };

            if let Some(next_source) = next_queued {
                let (next_cfg, _) = d.get_assistant_config(&service.state_dir, &assistant_id)?;
                match service.assistants.resolve_brain_snapshot_in_store(
                    &service.state_dir,
                    d,
                    &assistant_id,
                    &summary,
                    &next_cfg,
                ) {
                    Ok(Some((next_snapshot, next_from_lease))) => {
                        let (new_tx, new_rx) = watch::channel(false);
                        if let Some(slot) = slots.get_mut(&assistant_id) {
                            slot.cancel_tx = new_tx;
                        }
                        let next_unread = !wake_source_carries_user_input(&next_source);
                        d.set_assistant_status(
                            &assistant_id,
                            AssistantStatus::Waking,
                            None,
                            next_unread,
                        )?;
                        return Ok(NextWakeStep::RunNext {
                            cfg: Box::new(next_cfg),
                            source: next_source,
                            snapshot: next_snapshot,
                            from_lease: next_from_lease,
                            cancel_rx: new_rx,
                        });
                    }
                    Ok(None) => {
                        let mut leftover = VecDeque::new();
                        leftover.push_back(next_source);
                        if let Some(removed_slot) = slots.remove(&assistant_id) {
                            for item in removed_slot.pending {
                                leftover.push_back(item);
                            }
                        }
                        if let Ok(mut deferred) = service.assistants.deferred_wakes.lock() {
                            let queue = deferred.entry(assistant_id.clone()).or_default();
                            for item in leftover {
                                push_or_coalesce_wake_source(queue, item);
                            }
                        }
                        d.set_assistant_status(
                            &assistant_id,
                            AssistantStatus::AwaitingCredentials,
                            None,
                            true,
                        )?;
                        return Ok(NextWakeStep::Finish);
                    }
                    Err(_) => {
                        slots.remove(&assistant_id);
                        return Ok(NextWakeStep::Finish);
                    }
                }
            }

            // No pending wake remains: release `wake_slots` and transition to the resting status
            // atomically under the same `service.database` lock.
            slots.remove(&assistant_id);
            if lease_auth_failed {
                d.db.execute(
                    "UPDATE assistants
                     SET status = CASE WHEN pause_reason IS NOT NULL THEN 'paused' ELSE 'lease_error' END,
                         unread = 1,
                         state_seq = state_seq + 1
                     WHERE id = ?1",
                    [&assistant_id],
                )?;
                d.state_hub().bump_assistants();
            } else {
                let has_open_decision = !d
                    .list_open_assistant_decisions(&assistant_id, 1)?
                    .is_empty();
                let next_status = if summary.pause_reason.is_some() {
                    AssistantStatus::Paused
                } else if has_open_decision {
                    AssistantStatus::WaitingDecision
                } else {
                    AssistantStatus::ArmedIdle
                };
                d.set_assistant_status(
                    &assistant_id,
                    next_status,
                    summary.pause_reason.as_deref(),
                    outcome.is_err() || has_open_decision,
                )?;
            }
            Ok(NextWakeStep::Finish)
        });

        match step {
            Ok(NextWakeStep::RunNext {
                cfg: next_cfg,
                source: next_source,
                snapshot: next_snapshot,
                from_lease: next_from_lease,
                cancel_rx: next_cancel_rx,
            }) => {
                cfg = *next_cfg;
                source = next_source;
                snapshot = next_snapshot;
                from_lease = next_from_lease;
                cancel_rx = next_cancel_rx;
            }
            Ok(NextWakeStep::Finish) | Err(_) => {
                if step.is_err()
                    && let Ok(mut slots) = service.assistants.wake_slots.lock()
                {
                    slots.remove(&assistant_id);
                }
                break;
            }
        }
    }
}

fn build_brain_prompt_context(
    service: &Service,
    assistant_id: &str,
    source: &AssistantWakeSource,
) -> Result<(String, String, Vec<BrainTurnMessage>)> {
    db(&service.database, |d| {
        let detail = d.get_assistant_detail(&service.state_dir, assistant_id)?;
        let instructions = match d.read_assistant_memory_file(
            &service.state_dir,
            assistant_id,
            "INSTRUCTIONS.md",
            true,
        )? {
            Response::AssistantMemoryFile { content, .. } => content,
            _ => String::new(),
        };
        let memory = match d.read_assistant_memory_file(
            &service.state_dir,
            assistant_id,
            "MEMORY.md",
            true,
        )? {
            Response::AssistantMemoryFile { content, .. } => content,
            _ => String::new(),
        };

        let mut projects_desc = Vec::new();
        for scope in &detail.config.authorized_projects {
            if scope.auth_state == ProjectAuthorizationState::Valid {
                if let Ok(p) = d.project(&scope.project_id) {
                    projects_desc.push(format!(
                        "- `{}` (project_id: `{}`, path: `{}`, auth_state: `Valid`)",
                        p.name, p.id, p.path
                    ));
                }
            } else {
                projects_desc.push(format!(
                    "- (project_id: `{}`, auth_state: `{:?}`，目录授权已失效，待用户重新确认)",
                    scope.project_id, scope.auth_state
                ));
            }
        }

        let static_system = format!(
            "你是 Continue 环境助理「{}」（Control-Plane Steward）。\n\
             你负责理解用户目标、只读探查已授权项目（`project_inspect` / `task_inspect`）、维护长期项目记忆（`memory_read` / `memory_update`），\n\
             并将具体编码、构建与测试工作拆解为可核对的执行任务计划（`propose_task_plan`），或用 `post_to_user` 向用户汇报清晰结论。\n\
             重要边界：\n\
             1. 你自身不直接修改代码或运行任意 Shell；所有代码改动必须通过 `propose_task_plan` 交由原生执行 Agent（默认 `{}`）完成。\n\
             2. 当前自治级别为 `{:?}`：涉及执行新任务时请调用 `propose_task_plan` 提交结构化计划等待用户确认；纯问答、进度汇总或记忆查询请直接调用 `post_to_user`。\n\
             3. 评估任务变更时务必结合 `attribution_state`（当为 `ExternalWorkdir` 或 `SharedOrIncomplete` 时，不得仅凭根目录 `changed_files` 推断任务成功）。\n\n\
             ## 用户指令（INSTRUCTIONS.md，只读）\n{}\n\n\
             ## 持久项目记忆（MEMORY.md）\n{}",
            detail.summary.name,
            detail.config.default_worker_agent,
            detail.summary.autonomy_mode,
            instructions.trim(),
            memory.trim(),
        );

        let mut active_lines = Vec::new();
        for t in &detail.active_tasks {
            if !d.is_session_authorized_for_assistant_brain(assistant_id, &t.session_id)? {
                continue;
            }
            active_lines.push(format!(
                "- [{:?}] `{}` (session_id: `{}`, agent: `{}`, stewardship: `{:?}`, attribution: `{:?}`)",
                t.status,
                t.title,
                t.session_id,
                t.agent,
                t.stewardship_mode,
                t.attribution_state
            ));
        }
        let recent_settled = d.list_authorized_settled_tasks_for_brain(assistant_id, 8)?;
        for t in &recent_settled {
            active_lines.push(format!(
                "- [已结束 {:?}] `{}` (session_id: `{}`, files: {:?}, +{:0}/-{:0}, attribution: `{:?}`, verdict: {})",
                t.status,
                t.title,
                t.session_id,
                t.changed_files.unwrap_or(0),
                t.added_lines.unwrap_or(0),
                t.removed_lines.unwrap_or(0),
                t.attribution_state,
                t.last_verdict.as_deref().unwrap_or("无")
            ));
        }

        let dynamic_system = format!(
            "## 已授权项目列表\n{}\n\n## 当前与最近托管任务\n{}",
            if projects_desc.is_empty() {
                format!(
                    "（当前无已授权项目，允许通用工作区：{}）",
                    detail.config.allow_general_workspace
                )
            } else {
                projects_desc.join("\n")
            },
            if active_lines.is_empty() {
                "（暂无已授权范围内的托管任务）".to_owned()
            } else {
                active_lines.join("\n")
            }
        );

        let active_user_req_id = match source {
            AssistantWakeSource::UserMessage { request_id } => Some(request_id.as_str()),
            AssistantWakeSource::ManualPatrol {
                request_id: Some(request_id),
            } => Some(request_id.as_str()),
            _ => None,
        };
        let mut trailing_active_user_text = match active_user_req_id {
            Some(req_id) => Some(
                d.assistant_user_message_text(assistant_id, req_id)?
                    .with_context(|| format!("未找到请求 {req_id} 对应的用户消息记录"))?,
            ),
            None => None,
        };

        let (handoff_opt, seg_events) =
            d.active_segment_history_for_prompt(assistant_id, 48, active_user_req_id)?;
        let mut messages = Vec::new();
        if let Some(handoff) = handoff_opt {
            messages.push(BrainTurnMessage::User {
                text: format!("【前序上下文摘要】\n{handoff}"),
            });
            messages.push(BrainTurnMessage::Assistant {
                text: "已加载前序上下文摘要。".into(),
                tool_calls: Vec::new(),
            });
        }

        for ev in seg_events {
            match ev.event {
                AssistantEventKind::UserMessage { text, .. } => {
                    messages.push(BrainTurnMessage::User { text });
                }
                AssistantEventKind::AssistantText { text, .. } => {
                    messages.push(BrainTurnMessage::Assistant {
                        text,
                        tool_calls: Vec::new(),
                    });
                }
                AssistantEventKind::DecisionRequested { decision } => {
                    if let AssistantDecisionItem::TaskPlan { title, items, .. } = *decision {
                        messages.push(BrainTurnMessage::Assistant {
                            text: format!(
                                "已提交任务计划「{title}」（共 {} 项子任务）。",
                                items.len()
                            ),
                            tool_calls: Vec::new(),
                        });
                    }
                }
                AssistantEventKind::DecisionResolved { resolution, .. } => {
                    messages.push(BrainTurnMessage::User {
                        text: format!("【用户计划确认结果】{resolution}"),
                    });
                }
                _ => {}
            }
        }

        if matches!(source, AssistantWakeSource::UserMessage { .. })
            && let Some(active_text) = trailing_active_user_text.take()
        {
            messages.push(BrainTurnMessage::User { text: active_text });
        }

        // Ensure the turn ends with a concrete user-role prompt describing the wake trigger.
        let wake_prompt = match source {
            AssistantWakeSource::UserMessage { .. } => None,
            AssistantWakeSource::ManagedTaskEvent {
                session_id,
                task_title,
                detail,
            } => {
                if !d.is_session_authorized_for_assistant_brain(assistant_id, session_id)? {
                    bail!("关联项目或工作区授权已撤销，已中止自动任务汇总唤醒");
                }
                Some(format!(
                    "【托管任务状态更新】任务「{task_title}」（session_id: `{session_id}`）已结束：{detail}\n\
                     请调用 `task_inspect` 核对结果（注意检查 `attribution_state`），并调用 `post_to_user` 向用户汇总进展与下一步建议。"
                ))
            }
            AssistantWakeSource::ManualPatrol { request_id } => {
                if request_id.is_some() {
                    let note_text = trailing_active_user_text
                        .take()
                        .context("未找到手动巡检备注对应的消息记录")?;
                    Some(format!(
                        "【手动巡检触发】请严格遵循以下巡检备注与范围约束检查当前已授权项目与托管任务状态，并用 `post_to_user` 汇报简明进展：\n{note_text}"
                    ))
                } else {
                    Some(
                        "【手动巡检触发】请检查当前已授权项目与托管任务状态，并用 `post_to_user` 汇报简明进展。"
                            .into(),
                    )
                }
            }
            other => Some(format!(
                "【后台事件唤醒】触发源：{other:?}，请检查状态并处理。"
            )),
        };
        if let Some(prompt) = wake_prompt {
            messages.push(BrainTurnMessage::User { text: prompt });
        } else if !matches!(messages.last(), Some(BrainTurnMessage::User { .. })) {
            messages.push(BrainTurnMessage::User {
                text: "请处理当前请求。".into(),
            });
        }

        Ok((static_system, dynamic_system, messages))
    })
}

/// Handle Assistant RPCs dispatched from `main.rs`.
pub(crate) async fn handle_request(
    service: &Service,
    connection_id: u64,
    request: Request,
) -> Result<Response> {
    match request {
        Request::ListAssistants => {
            let assistants = service.read_pool.read(|d| d.list_assistants()).await?;
            Ok(Response::Assistants { assistants })
        }
        Request::GetAssistant {
            assistant_id,
            control_provider,
            worker_provider,
        } => {
            let supplied_any = control_provider.is_some() || worker_provider.is_some();
            service.assistants.cache_connection_credentials(
                service,
                connection_id,
                &assistant_id,
                control_provider,
                worker_provider,
            );
            if supplied_any {
                service
                    .assistants
                    .resume_if_awaiting_credentials(service, &assistant_id);
            }
            let state_dir = service.state_dir.clone();
            let detail = service
                .read_pool
                .read(move |d| d.get_assistant_detail(&state_dir, &assistant_id))
                .await?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::ListAssistantTasks {
            assistant_id,
            filter,
            limit,
            before,
        } => {
            let (tasks, next) = service
                .read_pool
                .read(move |d| {
                    d.list_assistant_tasks(&assistant_id, filter, limit, before.as_ref())
                })
                .await?;
            Ok(Response::AssistantTasks { tasks, next })
        }
        Request::CreateAssistant { input } => {
            let state_dir = service.state_dir.clone();
            let detail = db(&service.database, |d| {
                d.create_assistant(&state_dir, &input)
            })?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::UpdateAssistant {
            assistant_id,
            input,
        } => {
            let state_dir = service.state_dir.clone();
            let detail = db(&service.database, |d| {
                d.update_assistant(&state_dir, &assistant_id, &input)
            })?;
            service
                .assistants
                .invalidate_incompatible_credentials(&assistant_id, &detail.config);
            service.assistants.supervisor_notify.notify_one();
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::GrantAssistantLease {
            assistant_id,
            lease,
        } => {
            let (epoch, worker_agent) = db(&service.database, |d| {
                let (epoch, _) = d.grant_assistant_lease_meta(&assistant_id)?;
                let (cfg, _) = d.get_assistant_config(&service.state_dir, &assistant_id)?;
                Ok((epoch, cfg.default_worker_agent))
            })?;
            AssistantHub::write_lease_file(
                &service.state_dir,
                &assistant_id,
                epoch,
                Some(worker_agent),
                &lease,
            )?;
            service
                .assistants
                .resume_if_awaiting_credentials(service, &assistant_id);
            let detail = db(&service.database, |d| {
                d.get_assistant_detail(&service.state_dir, &assistant_id)
            })?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::RefreshAssistantLease {
            assistant_id,
            expected_lease_epoch,
            lease,
        } => {
            let (summary, worker_agent) = db(&service.database, |d| {
                let summary =
                    d.refresh_assistant_lease_meta(&assistant_id, expected_lease_epoch)?;
                let (cfg, _) = d.get_assistant_config(&service.state_dir, &assistant_id)?;
                Ok((summary, cfg.default_worker_agent))
            })?;
            AssistantHub::write_lease_file(
                &service.state_dir,
                &assistant_id,
                summary.lease_epoch,
                Some(worker_agent),
                &lease,
            )?;
            let detail = db(&service.database, |d| {
                d.get_assistant_detail(&service.state_dir, &assistant_id)
            })?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::RevokeAssistantLease { assistant_id } => {
            let _ = db(&service.database, |d| {
                d.revoke_assistant_lease_meta(&service.state_dir, &assistant_id)
            })?;
            let detail = db(&service.database, |d| {
                d.get_assistant_detail(&service.state_dir, &assistant_id)
            })?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::ReauthorizeAssistantProject {
            assistant_id,
            project_id,
        } => {
            let detail = db(&service.database, |d| {
                d.reauthorize_assistant_project(&service.state_dir, &assistant_id, &project_id)
            })?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::SetAssistantPaused {
            assistant_id,
            paused,
        } => {
            let _ = db(&service.database, |d| {
                d.set_assistant_paused(&assistant_id, paused, None)
            })?;
            if !paused {
                service.assistants.supervisor_notify.notify_one();
            }
            let detail = db(&service.database, |d| {
                d.get_assistant_detail(&service.state_dir, &assistant_id)
            })?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::WakeAssistantNow {
            assistant_id,
            note,
            control_provider,
        } => {
            if let Some(raw) = &note
                && raw.trim().len() > 128 * 1024
            {
                bail!("巡检备注内容不能超过 128 KiB");
            }
            let supplied_control = control_provider.is_some();
            service.assistants.cache_connection_credentials(
                service,
                connection_id,
                &assistant_id,
                control_provider,
                None,
            );
            let patrol_req_id = db(&service.database, |d| {
                let summary = d.get_assistant_summary(&assistant_id)?;
                if summary.status == AssistantStatus::Paused || summary.pause_reason.is_some() {
                    bail!("助理当前处于暂停状态，请先恢复运行后再触发手动巡检");
                }
                if let Some(text) = note.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    let req_id = format!("patrol:{}", Uuid::new_v4());
                    d.append_assistant_event(
                        &assistant_id,
                        None,
                        &AssistantEventKind::UserMessage {
                            request_id: req_id.clone(),
                            text: format!("【手动巡检备注】{text}"),
                        },
                    )?;
                    return Ok(Some(req_id));
                }
                Ok(None)
            })?;
            if supplied_control {
                service
                    .assistants
                    .resume_if_awaiting_credentials(service, &assistant_id);
            }
            service.assistants.trigger_wake(
                service,
                assistant_id,
                AssistantWakeSource::ManualPatrol {
                    request_id: patrol_req_id,
                },
            )?;
            Ok(Response::Accepted { duplicate: false })
        }
        Request::DeleteAssistant { assistant_id } => {
            if let Ok(mut slots) = service.assistants.wake_slots.lock()
                && let Some(mut slot) = slots.remove(&assistant_id)
            {
                slot.pending.clear();
                let _ = slot.cancel_tx.send(true);
            }
            if let Ok(mut deferred) = service.assistants.deferred_wakes.lock() {
                deferred.remove(&assistant_id);
            }
            let managed_sessions = db(&service.database, |d| {
                d.delete_assistant(&service.state_dir, &assistant_id)
            })?;
            for sid in managed_sessions {
                let _ = service.lifecycle.release_assistant_owner(&sid);
            }
            if let Ok(mut creds) = service.assistants.ephemeral_creds.lock() {
                creds.remove(&assistant_id);
            }
            Ok(Response::Ok)
        }
        Request::SendAssistantMessage {
            assistant_id,
            request_id,
            text,
            control_provider,
        } => {
            let trimmed = text.trim();
            if trimmed.is_empty() || trimmed.len() > 128 * 1024 {
                bail!("消息内容不能为空且不能超过 128 KiB");
            }
            if request_id.trim().is_empty() || request_id.len() > 128 {
                bail!("无效的请求 ID");
            }
            service.assistants.cache_connection_credentials(
                service,
                connection_id,
                &assistant_id,
                control_provider,
                None,
            );
            let duplicate = db(&service.database, |d| {
                if d.assistant_user_message_already_accepted(&assistant_id, &request_id)? {
                    return Ok(true);
                }
                d.append_assistant_event(
                    &assistant_id,
                    None,
                    &AssistantEventKind::UserMessage {
                        request_id: request_id.clone(),
                        text: trimmed.to_owned(),
                    },
                )?;
                Ok(false)
            })?;
            if duplicate {
                return Ok(Response::Accepted { duplicate: true });
            }
            service.assistants.trigger_wake(
                service,
                assistant_id,
                AssistantWakeSource::UserMessage { request_id },
            )?;
            Ok(Response::Accepted { duplicate: false })
        }
        Request::CancelAssistantTurn { assistant_id } => {
            let _ = service.assistants.cancel_turn(&assistant_id);
            Ok(Response::Ok)
        }
        Request::MarkAssistantUnread {
            assistant_id,
            unread,
            expected_last_event_seq,
        } => {
            let _ = db(&service.database, |d| {
                d.mark_assistant_unread(&assistant_id, unread, expected_last_event_seq)
            })?;
            Ok(Response::Ok)
        }
        Request::AssistantHistory {
            assistant_id,
            before_seq,
            limit,
        } => {
            let (summary, events, has_more) = service
                .read_pool
                .read(move |d| d.assistant_history(&assistant_id, before_seq, limit))
                .await?;
            Ok(Response::AssistantEvents {
                summary: Box::new(summary),
                events,
                has_more,
            })
        }
        Request::PollAssistantSync {
            assistant_id,
            after_seq,
            wait_ms,
        } => {
            let wait = Duration::from_millis(wait_ms.unwrap_or(0).min(10_000));
            let deadline = tokio::time::Instant::now() + wait;
            loop {
                let notified = service.state_hub.notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();

                let aid = assistant_id.clone();
                let (summary, events, has_more) = service
                    .read_pool
                    .read(move |d| d.assistant_events_after(&aid, after_seq, 64))
                    .await?;
                if !events.is_empty() || wait.is_zero() || tokio::time::Instant::now() >= deadline {
                    return Ok(Response::AssistantEvents {
                        summary: Box::new(summary),
                        events,
                        has_more,
                    });
                }
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                if remaining.is_zero() {
                    return Ok(Response::AssistantEvents {
                        summary: Box::new(summary),
                        events,
                        has_more,
                    });
                }
                let _ = tokio::time::timeout(remaining, notified).await;
            }
        }
        Request::DecideAssistantPlan {
            assistant_id,
            decision_id,
            approved,
            approved_launches,
            control_provider,
            worker_provider,
        } => {
            service.assistants.cache_connection_credentials(
                service,
                connection_id,
                &assistant_id,
                control_provider,
                worker_provider,
            );
            let created = db(&service.database, |d| {
                d.decide_assistant_plan_atomic(
                    &service.state_dir,
                    &assistant_id,
                    &decision_id,
                    approved,
                    &approved_launches,
                )
            })?;
            for task in &created {
                let _ = service
                    .lifecycle
                    .bind_assistant_owner(&task.session_id, &assistant_id);
            }
            if !created.is_empty() {
                service.assistants.supervisor_notify.notify_one();
            }
            let detail = db(&service.database, |d| {
                d.get_assistant_detail(&service.state_dir, &assistant_id)
            })?;
            Ok(Response::AssistantDetail {
                detail: Box::new(detail),
            })
        }
        Request::AdoptManagedSession {
            assistant_id,
            session_id,
            done_when,
        } => {
            let _ = db(&service.database, |d| {
                d.adopt_managed_session(&assistant_id, &session_id, done_when.as_deref())
            })?;
            let _ = service
                .lifecycle
                .bind_assistant_owner(&session_id, &assistant_id);
            let session = db(&service.database, |d| {
                let mut s = d.session(&session_id)?;
                d.project_session_recovery(&mut s)?;
                Ok(s)
            })?;
            Ok(Response::Session { session })
        }
        Request::SetSessionStewardship { session_id, mode } => {
            let session = db(&service.database, |d| {
                d.set_session_stewardship(&session_id, mode)
            })?;
            match (session.assistant_id.as_deref(), session.stewardship_mode) {
                (Some(aid), Some(continue_protocol::StewardshipMode::AssistantManaged)) => {
                    let _ = service.lifecycle.bind_assistant_owner(&session_id, aid);
                }
                _ => {
                    let _ = service.lifecycle.release_assistant_owner(&session_id);
                }
            }
            service.assistants.supervisor_notify.notify_one();
            Ok(Response::Session { session })
        }
        Request::CompactAssistantSegment {
            assistant_id,
            control_provider,
        } => {
            service.assistants.cache_connection_credentials(
                service,
                connection_id,
                &assistant_id,
                control_provider,
                None,
            );
            let summary_text = summarize_segment_for_compaction(service, &assistant_id).await?;
            let _ = db(&service.database, |d| {
                d.rotate_assistant_segment(&assistant_id, &summary_text)
            })?;
            let (summary, events, has_more) = db(&service.database, |d| {
                d.assistant_history(&assistant_id, None, Some(24))
            })?;
            Ok(Response::AssistantEvents {
                summary: Box::new(summary),
                events,
                has_more,
            })
        }
        Request::ReadAssistantMemory {
            assistant_id,
            rel_path,
        } => {
            let state_dir = service.state_dir.clone();
            service
                .read_pool
                .read(move |d| {
                    d.read_assistant_memory_file(&state_dir, &assistant_id, &rel_path, false)
                })
                .await
        }
        Request::WriteAssistantMemory {
            assistant_id,
            rel_path,
            content,
            expected_sha256,
        } => db(&service.database, |d| {
            d.write_assistant_memory_file(
                &service.state_dir,
                &assistant_id,
                &rel_path,
                &content,
                expected_sha256.as_deref(),
                false,
            )
        }),
        _ => bail!("未知的助理请求"),
    }
}

async fn summarize_segment_for_compaction(service: &Service, assistant_id: &str) -> Result<String> {
    let (_, events) = db(&service.database, |d| {
        d.active_segment_events_for_prompt(assistant_id, 64)
    })?;
    if events.is_empty() {
        return Ok("当前上下文分段为空，已开启新分段。".into());
    }
    if let Ok(Some((snapshot, _))) = service
        .assistants
        .resolve_brain_snapshot(service, assistant_id)
    {
        let cfg = db(&service.database, |d| {
            Ok(d.get_assistant_config(&service.state_dir, assistant_id)?.0)
        })?;
        let mut transcript = String::new();
        for ev in &events {
            match &ev.event {
                AssistantEventKind::UserMessage { text, .. } => {
                    transcript.push_str(&format!("用户：{}\n", continue_log::clip_utf8(text, 600)));
                }
                AssistantEventKind::AssistantText { text, .. } => {
                    transcript.push_str(&format!("助理：{}\n", continue_log::clip_utf8(text, 600)));
                }
                AssistantEventKind::DecisionResolved { resolution, .. } => {
                    transcript.push_str(&format!("决策：{resolution}\n"));
                }
                _ => {}
            }
        }
        if let Ok(resp) = complete_control_step(
            &service.assistants.http_client,
            &snapshot,
            &cfg.interactive_model,
            None,
            "请将以下助理会话历史压缩为 200 字以内的结构化交接摘要，保留用户核心目标、已完成任务、未决事项与关键约束。",
            "",
            &[],
            &[BrainTurnMessage::User { text: transcript }],
            Duration::from_secs(30),
        )
        .await
            && !resp.text.trim().is_empty()
        {
            return Ok(continue_log::clip_utf8(resp.text.trim(), 4096));
        }
    }
    Ok(format!(
        "已归档前序分段（共 {} 条助理事件），托管任务与 MEMORY.md 状态已完整保留。",
        events.len()
    ))
}

/// Background task supervisor loop: settles completed Worker sessions, retires idle CLI processes,
/// promotes FIFO `Queued` tasks across projects, and wakes the Assistant Brain for summaries.
pub(crate) async fn run_supervisor_loop(service: Service) {
    loop {
        let state_notified = service.state_hub.notify.notified();
        let sup_notified = service.assistants.supervisor_notify.notified();
        let drain_notified = service.lifecycle.drain_wake.notified();
        tokio::pin!(state_notified);
        tokio::pin!(sup_notified);
        tokio::pin!(drain_notified);
        state_notified.as_mut().enable();
        sup_notified.as_mut().enable();
        drain_notified.as_mut().enable();

        if *service.lifecycle.draining.read().await {
            return;
        }

        let _ = reconcile_active_managed_tasks(&service).await;
        let _ = pump_queued_managed_tasks(&service).await;

        tokio::select! {
            _ = state_notified => {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            _ = sup_notified => {}
            _ = tokio::time::sleep(Duration::from_secs(2)) => {}
            _ = drain_notified => {
                if *service.lifecycle.draining.read().await {
                    return;
                }
            }
        }
    }
}

async fn reconcile_active_managed_tasks(service: &Service) -> Result<()> {
    let active_rows: Vec<(String, String, Option<String>, String, String, u64)> = db(
        &service.database,
        |d| {
            let mut stmt = d.db.prepare_cached(
                "SELECT session_id, assistant_id, project_id, status, stewardship_mode, stewardship_epoch
                 FROM assistant_managed_tasks
                 WHERE status IN ('running', 'waiting_approval', 'reviewing')",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        u64::try_from(r.get::<_, i64>(5)?.max(0)).unwrap_or(1),
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        },
    )?;

    for (sid, assistant_id, user_project_id, cur_task_status, mode, epoch) in active_rows {
        let Ok(session) = db(&service.database, |d| d.session(&sid)) else {
            continue;
        };
        match session.status {
            Status::Waiting => {
                if cur_task_status != "waiting_approval" {
                    let _ = db(&service.database, |d| {
                        d.revert_managed_task_to_queued_or_failed(
                            &sid,
                            ManagedTaskStatus::WaitingApproval,
                            None,
                        )
                    });
                }
            }
            Status::Running => {
                if cur_task_status == "waiting_approval" {
                    let _ = db(&service.database, |d| {
                        d.revert_managed_task_to_queued_or_failed(
                            &sid,
                            ManagedTaskStatus::Running,
                            None,
                        )
                    });
                }
            }
            Status::Ready => {
                if !service.assistants.is_session_launching(&sid)
                    && let Ok(Some(record)) = db(&service.database, |d| {
                        d.reconcile_ready_session_managed_task(&sid)
                    })
                {
                    let _ = db(&service.database, |d| {
                        d.append_assistant_event(
                            &assistant_id,
                            None,
                            &AssistantEventKind::ManagedTaskCard {
                                task: Box::new(record),
                            },
                        )
                    });
                    let _ = service.lifecycle.release_assistant_owner(&sid);
                }
            }
            Status::Completed | Status::Failed | Status::Stopped | Status::Unknown => {
                let target_status = match session.status {
                    Status::Completed => ManagedTaskStatus::Accepted,
                    Status::Stopped => ManagedTaskStatus::Stopped,
                    Status::Failed | Status::Unknown => ManagedTaskStatus::Failed,
                    _ => unreachable!(),
                };
                let can_read_session = db(&service.database, |d| {
                    d.is_session_authorized_for_assistant_brain(&assistant_id, &sid)
                })
                .unwrap_or(false);
                let verdict = if can_read_session {
                    extract_latest_session_summary(
                        service,
                        &assistant_id,
                        &sid,
                        session.status.clone(),
                    )
                } else {
                    Some("关联项目或工作区授权已变更或撤销，未读取会话输出".into())
                };
                if mode == "human_takeover" {
                    let takeover_status = match session.status {
                        Status::Failed | Status::Unknown => ManagedTaskStatus::Failed,
                        Status::Completed | Status::Stopped => ManagedTaskStatus::Stopped,
                        _ => unreachable!(),
                    };
                    if let Ok(Some(record)) = db(&service.database, |d| {
                        d.settle_human_takeover_task(&sid, takeover_status, verdict.as_deref())
                    }) {
                        let _ = db(&service.database, |d| {
                            d.append_assistant_event(
                                &assistant_id,
                                None,
                                &AssistantEventKind::ManagedTaskCard {
                                    task: Box::new(record),
                                },
                            )
                        });
                    }
                    let _ = service.lifecycle.release_assistant_owner(&sid);
                    continue;
                }

                let attribution = if can_read_session {
                    compute_task_attribution(service, &sid, user_project_id.as_deref()).await
                } else {
                    ChangeAttributionState::SharedOrIncomplete
                };
                let settled = db(&service.database, |d| {
                    d.settle_managed_task_from_worker(
                        &sid,
                        epoch,
                        target_status,
                        attribution,
                        verdict.as_deref(),
                    )
                })?;
                let Some(record) = settled else {
                    continue;
                };

                let _ = db(&service.database, |d| {
                    d.append_assistant_event(
                        &assistant_id,
                        None,
                        &AssistantEventKind::ManagedTaskCard {
                            task: Box::new(record.clone()),
                        },
                    )
                });

                // Retire idle Worker CLI process under the 64-session host cap unless actively focused.
                let _ = service.lifecycle.release_assistant_owner(&sid);
                if !service.state_hub.is_session_focused(&sid) {
                    let _ = runtime::close(&service.database, &service.runs, &sid, true).await;
                }

                let remaining_active: u32 = db(&service.database, |d| {
                    Ok(d.db.query_row(
                        "SELECT COUNT(*) FROM assistant_managed_tasks
                         WHERE assistant_id = ?1
                           AND stewardship_mode = 'assistant_managed'
                           AND status IN ('queued', 'running', 'waiting_approval', 'reviewing')",
                        [&assistant_id],
                        |r| r.get(0),
                    )?)
                })
                .unwrap_or(0);

                if can_read_session {
                    if remaining_active == 0 || target_status == ManagedTaskStatus::Failed {
                        let detail = format!(
                            "状态={:?}, 归属={:?}, 摘要={}",
                            record.status,
                            record.attribution_state,
                            record.last_verdict.as_deref().unwrap_or("无")
                        );
                        let _ = service.assistants.trigger_wake(
                            service,
                            assistant_id,
                            AssistantWakeSource::ManagedTaskEvent {
                                session_id: sid,
                                task_title: record.title,
                                detail,
                            },
                        );
                    }
                } else if remaining_active == 0
                    && let Ok(Some(sibling)) = db(&service.database, |d| {
                        d.find_authorized_settled_sibling_in_plan(&assistant_id, &sid)
                    })
                {
                    let detail = format!(
                        "状态={:?}, 归属={:?}, 摘要={}",
                        sibling.status,
                        sibling.attribution_state,
                        sibling.last_verdict.as_deref().unwrap_or("无")
                    );
                    let _ = service.assistants.trigger_wake(
                        service,
                        assistant_id,
                        AssistantWakeSource::ManagedTaskEvent {
                            session_id: sibling.session_id,
                            task_title: sibling.title,
                            detail,
                        },
                    );
                }
            }
        }
    }
    Ok(())
}

async fn compute_task_attribution(
    service: &Service,
    session_id: &str,
    user_project_id: Option<&str>,
) -> ChangeAttributionState {
    if let Some(pid) = user_project_id
        && let Ok(project) = db(&service.database, |d| d.project(pid))
        && let Ok(canonical_proj) = tokio::fs::canonicalize(&project.path).await
        && let Some(resolved_cwd) =
            agent_workdir::resolve_terminal_cwd(service, &project, Some(session_id), None).await
    {
        let canonical_cwd = tokio::fs::canonicalize(&resolved_cwd)
            .await
            .unwrap_or(resolved_cwd);
        if !canonical_cwd.starts_with(&canonical_proj) {
            return ChangeAttributionState::ExternalWorkdir;
        }
    }

    let snapshot_clean = db(&service.database, |d| {
        use rusqlite::OptionalExtension;
        let raw: Option<String> =
            d.db.query_row(
                "SELECT data FROM turn_changes
                 WHERE session_id = ?1 AND data IS NOT NULL
                 ORDER BY rowid DESC LIMIT 1",
                [session_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(json_str) = raw else {
            return Ok(false);
        };
        let v: serde_json::Value = serde_json::from_str(&json_str)?;
        let summary = v
            .get("changes")
            .and_then(|c| c.get("summary"))
            .unwrap_or(&v);
        let unavailable = summary.get("unavailable").is_some_and(|u| !u.is_null());
        let truncated = summary
            .get("truncated")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        Ok(!unavailable && !truncated)
    })
    .unwrap_or(false);

    if snapshot_clean {
        ChangeAttributionState::IsolatedRoot
    } else {
        ChangeAttributionState::SharedOrIncomplete
    }
}

fn extract_latest_session_summary(
    service: &Service,
    assistant_id: &str,
    session_id: &str,
    session_status: Status,
) -> Option<String> {
    db(&service.database, |d| {
        if !d.is_session_authorized_for_assistant_brain(assistant_id, session_id)? {
            return Ok(None);
        }
        Ok(d.latest_session_turn_digest(session_id, session_status)?
            .summary_verdict)
    })
    .ok()
    .flatten()
}

async fn pump_queued_managed_tasks(service: &Service) -> Result<()> {
    let queued_sids = db(&service.database, |d| d.queued_managed_task_session_ids())?;
    for sid in queued_sids {
        // 1. Evaluate pause state, dependencies, live project authorization, and project locks
        // BEFORE resolving credentials so `Paused` is never overwritten and blocked tasks never
        // trigger `AwaitingCredentials` write loops.
        let readiness = db(&service.database, |d| {
            d.evaluate_queued_managed_task_readiness(&sid)
        })?;
        let assistant_id = match readiness {
            QueuedTaskReadiness::Ready { assistant_id } => assistant_id,
            QueuedTaskReadiness::NotRunnable
            | QueuedTaskReadiness::Blocked
            | QueuedTaskReadiness::Aborted => continue,
        };

        let session = match db(&service.database, |d| d.session(&sid)) {
            Ok(s) => s,
            Err(err) => {
                let msg = err.to_string();
                let _ = db(&service.database, |d| {
                    d.abort_queued_task_and_dependents(&sid, ManagedTaskStatus::Failed, &msg)
                });
                continue;
            }
        };

        let worker_provider = match service.assistants.resolve_worker_provider_for_session(
            service,
            &assistant_id,
            &session,
        )? {
            Ok(Some(wp)) => wp,
            Ok(None) => {
                let _ = db(&service.database, |d| {
                    d.set_assistant_status(
                        &assistant_id,
                        AssistantStatus::AwaitingCredentials,
                        None,
                        true,
                    )
                });
                continue;
            }
            Err(reason) => {
                let _ = db(&service.database, |d| {
                    d.abort_queued_task_and_dependents(&sid, ManagedTaskStatus::Failed, &reason)
                });
                continue;
            }
        };

        // Mark session as in-flight launch before transitioning `ManagedTask -> running` so the
        // supervisor's `Status::Ready` reconciliation never races a live `dispatch_reserved_at`.
        let _launch_guard = service.assistants.begin_launching_session(&sid);
        let claimed = db(&service.database, |d| {
            d.try_claim_queued_managed_task_for_launch(&sid)
        })?;
        let Some((record, goal_prompt, epoch)) = claimed else {
            continue;
        };

        let _ = service
            .lifecycle
            .bind_assistant_owner(&sid, &record.assistant_id);

        let req_id = format!("asst-launch:{sid}:{epoch}");
        let guard = match admission::Guard::reserve(&service.database, &req_id) {
            Ok(g) => g,
            Err(_) => {
                let _ = service.lifecycle.release_assistant_owner(&sid);
                let _ = db(&service.database, |d| {
                    d.revert_managed_task_to_queued_or_failed(&sid, ManagedTaskStatus::Queued, None)
                });
                continue;
            }
        };
        let send_req = Request::Send {
            provider: Some(worker_provider),
            session_id: sid.clone(),
            request_id: req_id,
            text: goal_prompt,
            model: session.model.clone(),
            effort: session.effort,
            permission_mode: session.permission_mode.clone(),
        };
        let claims = Mutex::new(upgrade::ConnectionClaims::default());
        let liveness = peer_sessions::CallerLiveness::none();
        let origin = SubmissionOrigin::AssistantSteward {
            assistant_id: record.assistant_id.clone(),
            expected_epoch: epoch,
        };
        let dispatch_res = crate::dispatch_reserved_at(
            service,
            send_req,
            &claims,
            Some(guard),
            DispatchFrameContext {
                allow_queue: false,
                received_at: tokio::time::Instant::now(),
                hello_anchor: None,
                send_start_deadline: None,
                caller_liveness: &liveness,
                origin: &origin,
                connection_id: 0,
            },
        )
        .await;

        match dispatch_res {
            Ok(Response::Accepted { .. }) => {}
            Ok(Response::Error { message, .. }) => {
                let _ = service.lifecycle.release_assistant_owner(&sid);
                let _ = runtime::close(&service.database, &service.runs, &sid, true).await;
                let _ = db(&service.database, |d| {
                    d.revert_managed_task_to_queued_or_failed(
                        &sid,
                        ManagedTaskStatus::Failed,
                        Some(&message),
                    )
                });
            }
            Err(error) => {
                let _ = service.lifecycle.release_assistant_owner(&sid);
                let _ = runtime::close(&service.database, &service.runs, &sid, true).await;
                let msg = error.to_string();
                let _ = db(&service.database, |d| {
                    d.revert_managed_task_to_queued_or_failed(
                        &sid,
                        ManagedTaskStatus::Failed,
                        Some(&msg),
                    )
                });
            }
            _ => {}
        }
    }
    Ok(())
}
