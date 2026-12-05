//! GUI-independent host connection. An SSH bridge is only a transport, never an agent.
use anyhow::{Context, Result, bail};
use futures_util::StreamExt;
use latte_work_protocol::lifecycle::{RESOURCE_BATCH_LIMIT, Resource};
use latte_work_protocol::{MAX_FRAME, Request, Response, VERSION};
use std::{
    collections::HashMap,
    path::Path,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::AsyncWriteExt,
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::{mpsc, oneshot},
};
use tokio_util::codec::{FramedRead, LinesCodec};

const MAX_CONFIRMED_PROVIDER_DIGESTS: usize = 16;

#[derive(serde::Serialize)]
struct MultiplexedOutbound<'a, Q> {
    id: u64,
    request: &'a Q,
}

#[derive(serde::Deserialize)]
struct MultiplexedInbound {
    id: u64,
    response: Box<serde_json::value::RawValue>,
}

struct PendingSlotGuard {
    id: u64,
    pending: Arc<std::sync::Mutex<HashMap<u64, oneshot::Sender<String>>>>,
    disarmed: bool,
}

impl Drop for PendingSlotGuard {
    fn drop(&mut self) {
        if !self.disarmed
            && let Ok(mut map) = self.pending.lock()
        {
            map.remove(&self.id);
        }
    }
}

struct MultiplexedTransport {
    child: std::sync::Mutex<Child>,
    tx: mpsc::UnboundedSender<Vec<u8>>,
    pending: Arc<std::sync::Mutex<HashMap<u64, oneshot::Sender<String>>>>,
    next_id: AtomicU64,
    broken: Arc<AtomicBool>,
    confirmed_providers: std::sync::Mutex<Vec<String>>,
    writer_task: tokio::task::JoinHandle<()>,
    reader_task: tokio::task::JoinHandle<()>,
}

impl MultiplexedTransport {
    fn start(
        child: Child,
        mut input: ChildStdin,
        mut output: FramedRead<ChildStdout, LinesCodec>,
        server_id: String,
    ) -> Arc<Self> {
        let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let pending: Arc<std::sync::Mutex<HashMap<u64, oneshot::Sender<String>>>> =
            Arc::new(std::sync::Mutex::new(HashMap::new()));
        let broken = Arc::new(AtomicBool::new(false));

        let writer_broken = Arc::clone(&broken);
        let writer_pending = Arc::clone(&pending);
        let writer_server_id = server_id.clone();
        let writer_task = tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if let Err(err) = input.write_all(&frame).await {
                    tracing::error!(
                        target: "latte_work_client::mux",
                        server_id = %writer_server_id,
                        "multiplexed bridge write failed: {err}"
                    );
                    writer_broken.store(true, Ordering::SeqCst);
                    if let Ok(mut map) = writer_pending.lock() {
                        map.clear();
                    }
                    return;
                }
                if rx.is_empty()
                    && let Err(err) = input.flush().await
                {
                    tracing::error!(
                        target: "latte_work_client::mux",
                        server_id = %writer_server_id,
                        "multiplexed bridge flush failed: {err}"
                    );
                    writer_broken.store(true, Ordering::SeqCst);
                    if let Ok(mut map) = writer_pending.lock() {
                        map.clear();
                    }
                    return;
                }
            }
        });

        let reader_broken = Arc::clone(&broken);
        let reader_pending = Arc::clone(&pending);
        let reader_task = tokio::spawn(async move {
            while let Some(line_res) = output.next().await {
                match line_res {
                    Ok(line) => match serde_json::from_str::<MultiplexedInbound>(&line) {
                        Ok(inbound) => {
                            let sender = reader_pending
                                .lock()
                                .ok()
                                .and_then(|mut map| map.remove(&inbound.id));
                            if let Some(tx_reply) = sender {
                                let _ =
                                    tx_reply.send(Box::<str>::from(inbound.response).into_string());
                            }
                        }
                        Err(err) => {
                            tracing::error!(
                                target: "latte_work_client::mux",
                                server_id = %server_id,
                                frame_bytes = line.len(),
                                "invalid multiplexed response frame: {err}"
                            );
                            reader_broken.store(true, Ordering::SeqCst);
                            break;
                        }
                    },
                    Err(err) => {
                        tracing::error!(
                            target: "latte_work_client::mux",
                            server_id = %server_id,
                            "multiplexed bridge read error: {err}"
                        );
                        reader_broken.store(true, Ordering::SeqCst);
                        break;
                    }
                }
            }
            reader_broken.store(true, Ordering::SeqCst);
            if let Ok(mut map) = reader_pending.lock() {
                map.clear();
            }
        });

        Arc::new(Self {
            child: std::sync::Mutex::new(child),
            tx,
            pending,
            next_id: AtomicU64::new(1),
            broken,
            confirmed_providers: std::sync::Mutex::new(Vec::new()),
            writer_task,
            reader_task,
        })
    }

    fn kill_transport(&self) {
        self.broken.store(true, Ordering::SeqCst);
        if let Ok(mut map) = self.pending.lock() {
            map.clear();
        }
        if let Ok(mut child) = self.child.lock() {
            let _ = child.start_kill();
        }
    }
}

impl Drop for MultiplexedTransport {
    fn drop(&mut self) {
        self.writer_task.abort();
        self.reader_task.abort();
        if let Ok(mut child) = self.child.lock() {
            let _ = child.start_kill();
        }
    }
}

struct SequentialTransport {
    child: Child,
    input: ChildStdin,
    output: FramedRead<ChildStdout, LinesCodec>,
    confirmed_providers: Vec<String>,
}

enum ClientTransport {
    Sequential(Box<SequentialTransport>),
    Multiplexed(Arc<MultiplexedTransport>),
    Broken,
}

pub struct Client {
    transport: ClientTransport,
    stderr_tail: latte_work_log::StderrTail,
    hello: Response,
    broken: bool,
    permission_settings: bool,
    custom_agent_environment: bool,
    side_chat_inherit_permission: bool,
    incremental_sync: bool,
    binary_base64: bool,
    server_id: String,
}

pub enum SshAuthentication<'a> {
    OpenSsh,
    IdentityFile(&'a Path),
    Password { askpass: &'a Path, socket: &'a Path },
}

impl Client {
    pub async fn local(binary: &Path, state: Option<&Path>) -> Result<Self> {
        let mut command = Command::new(binary);
        command.arg("connect-local");
        if let Some(state) = state {
            command.arg("--state-dir").arg(state);
        }
        Self::spawn(command).await
    }
    /// Cleanup reaches the existing local daemon without initiating an upgrade.
    pub async fn local_cleanup(binary: &Path, state: Option<&Path>) -> Result<Self> {
        let mut command = Command::new(binary);
        command.arg("connect");
        if let Some(state) = state {
            command.arg("--state-dir").arg(state);
        }
        Self::spawn(command).await
    }
    pub async fn ssh(host: &str, binary: &str) -> Result<Self> {
        Self::ssh_with_auth(host, binary, None, SshAuthentication::OpenSsh).await
    }
    pub async fn ssh_with_auth(
        host: &str,
        binary: &str,
        port: Option<u16>,
        auth: SshAuthentication<'_>,
    ) -> Result<Self> {
        let command = ssh_command(host, binary, port, auth)?;
        Self::spawn(command).await.map_err(|err| {
            tracing::error!(
                target: "latte_work_client::ssh",
                host = host,
                port = ?port,
                "SSH transport initialization failed: {err:#}"
            );
            err.context("SSH 连接失败；请确认主机指纹已在终端验证，并检查认证方式和远程 Server")
        })
    }
    async fn spawn(mut command: Command) -> Result<Self> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|err| {
                tracing::error!(
                    target: "latte_work_client::spawn",
                    "failed to spawn host transport bridge: {err:#}"
                );
                err
            })
            .context("无法启动 Host 连接程序")?;
        let stderr_tail = child
            .stderr
            .take()
            .map(|s| {
                latte_work_log::StderrTail::spawn(s, latte_work_log::DEFAULT_STDERR_RING_BYTES)
            })
            .unwrap_or_default();
        let input = child.stdin.take().context("bridge stdin missing")?;
        let output = FramedRead::new(
            child.stdout.take().context("bridge stdout missing")?,
            LinesCodec::new_with_max_length(MAX_FRAME),
        );
        let mut client = Self {
            transport: ClientTransport::Sequential(Box::new(SequentialTransport {
                child,
                input,
                output,
                confirmed_providers: Vec::new(),
            })),
            stderr_tail,
            hello: Response::Ok,
            broken: false,
            permission_settings: false,
            custom_agent_environment: false,
            side_chat_inherit_permission: false,
            incremental_sync: false,
            binary_base64: false,
            server_id: String::new(),
        };
        let hello = match client.request(Request::Hello { version: VERSION }).await {
            Ok(resp) => resp,
            Err(err) => {
                tokio::time::sleep(Duration::from_millis(15)).await;
                let stderr = client.stderr_tail.snapshot_redacted();
                tracing::error!(
                    target: "latte_work_client::handshake",
                    stderr = %stderr,
                    "host handshake failed before Hello reply: {err:#}"
                );
                if stderr.is_empty() {
                    return Err(err);
                }
                return Err(err.context(format!("诊断摘要：{stderr}")));
            }
        };
        match &hello {
            Response::Hello {
                version: VERSION,
                permission_settings,
                custom_agent_environment,
                side_chat_inherit_permission,
                incremental_sync,
                binary_base64,
                multiplexed_rpc,
                server_id,
                ..
            } => {
                client.server_id = server_id.clone();
                client.permission_settings = *permission_settings;
                client.custom_agent_environment = *custom_agent_environment;
                client.side_chat_inherit_permission = *side_chat_inherit_permission;
                client.incremental_sync = *incremental_sync;
                client.binary_base64 = *binary_base64;
                if *multiplexed_rpc {
                    let prev = std::mem::replace(&mut client.transport, ClientTransport::Broken);
                    if let ClientTransport::Sequential(seq) = prev {
                        let SequentialTransport {
                            child,
                            input,
                            output,
                            ..
                        } = *seq;
                        client.transport = ClientTransport::Multiplexed(
                            MultiplexedTransport::start(child, input, output, server_id.clone()),
                        );
                    }
                }
                client.hello = hello;
                Ok(client)
            }
            Response::Error { code, message } if code == "version_mismatch" => {
                tracing::error!(
                    target: "latte_work_client::handshake",
                    code = %code,
                    "protocol version mismatch: {message}"
                );
                bail!(
                    "Server 与客户端不兼容，请等待任务结束并关闭终端后，更新并重启 Server：{message}"
                )
            }
            Response::Error { code, message } => {
                tracing::error!(
                    target: "latte_work_client::handshake",
                    code = %code,
                    stderr = %client.stderr_tail.snapshot_redacted(),
                    "host rejected Hello handshake: {message}"
                );
                bail!("{message}")
            }
            other => {
                tracing::error!(
                    target: "latte_work_client::handshake",
                    "incompatible Hello response variant"
                );
                bail!("不兼容的 Server: {other:?}")
            }
        }
    }
    /// Cached `Hello` response captured when this transport was established.
    pub fn hello_response(&self) -> &Response {
        &self.hello
    }
    /// A failed or cancelled exchange cannot safely reuse an un-multiplexed transport.
    pub fn is_broken(&self) -> bool {
        match &self.transport {
            ClientTransport::Sequential(_) => self.broken,
            ClientTransport::Multiplexed(mux) => self.broken || mux.broken.load(Ordering::SeqCst),
            ClientTransport::Broken => true,
        }
    }
    /// Clone a lightweight lane handle sharing the underlying multiplexed process when
    /// `Hello.multiplexed_rpc` was negotiated. Returns `None` on legacy sequential servers.
    pub fn try_clone_multiplexed(&self) -> Option<Self> {
        let ClientTransport::Multiplexed(mux) = &self.transport else {
            return None;
        };
        if self.is_broken() {
            return None;
        }
        Some(Self {
            transport: ClientTransport::Multiplexed(Arc::clone(mux)),
            stderr_tail: self.stderr_tail.clone(),
            hello: self.hello.clone(),
            broken: false,
            permission_settings: self.permission_settings,
            custom_agent_environment: self.custom_agent_environment,
            side_chat_inherit_permission: self.side_chat_inherit_permission,
            incremental_sync: self.incremental_sync,
            binary_base64: self.binary_base64,
            server_id: self.server_id.clone(),
        })
    }
    pub fn supports_binary_base64(&self) -> bool {
        self.binary_base64
    }
    pub fn supports_incremental_sync(&self) -> bool {
        self.incremental_sync
    }
    fn has_confirmed_provider(&self, digest: &str) -> bool {
        if !self.incremental_sync {
            return false;
        }
        match &self.transport {
            ClientTransport::Sequential(seq) => seq.confirmed_providers.iter().any(|d| d == digest),
            ClientTransport::Multiplexed(mux) => mux
                .confirmed_providers
                .lock()
                .map(|list| list.iter().any(|d| d == digest))
                .unwrap_or(false),
            ClientTransport::Broken => false,
        }
    }
    fn record_confirmed_provider(&mut self, digest: String) {
        if !self.incremental_sync {
            return;
        }
        match &mut self.transport {
            ClientTransport::Sequential(seq) => {
                if seq.confirmed_providers.len() < MAX_CONFIRMED_PROVIDER_DIGESTS
                    && !seq.confirmed_providers.contains(&digest)
                {
                    seq.confirmed_providers.push(digest);
                }
            }
            ClientTransport::Multiplexed(mux) => {
                if let Ok(mut list) = mux.confirmed_providers.lock()
                    && list.len() < MAX_CONFIRMED_PROVIDER_DIGESTS
                    && !list.contains(&digest)
                {
                    list.push(digest);
                }
            }
            ClientTransport::Broken => {}
        }
    }
    fn upgrade_wire_request(&self, request: Request) -> Request {
        if self.binary_base64
            && let Request::AttachmentChunk { id, offset, data } = request
        {
            use base64::Engine as _;
            return Request::AttachmentChunkBase64 {
                id,
                offset,
                data_base64: base64::engine::general_purpose::STANDARD.encode(&data),
            };
        }
        request
    }
    pub async fn request(&mut self, request: Request) -> Result<Response> {
        self.validate_request_capabilities(&request)?;
        let request = self.upgrade_wire_request(request);
        let mut response: Response = self.exchange(&request).await?;
        response
            .decode_binary_base64()
            .context("响应二进制数据解码失败")?;
        Ok(response)
    }
    /// Exchange a request and return the unparsed JSON frame when the caller only
    /// forwards the payload straight across IPC without AST inspection.
    pub async fn request_raw(
        &mut self,
        request: Request,
    ) -> Result<Box<serde_json::value::RawValue>> {
        self.validate_request_capabilities(&request)?;
        let request = self.upgrade_wire_request(request);
        self.exchange_raw(&request).await
    }
    fn validate_request_capabilities(&self, request: &Request) -> Result<()> {
        if self.is_broken() {
            bail!("连接已失效，请重新连接；任务不会自动重发");
        }
        let custom_environment = match request {
            Request::ModelsForProvider { environment, .. } => !environment.is_empty(),
            Request::Send { provider, .. }
            | Request::SendQueued { provider, .. }
            | Request::DispatchQueuedMessage { provider, .. }
            | Request::ResumeMessageQueue { provider, .. }
            | Request::OpenAgentSession { provider, .. }
            | Request::AgentCommands { provider, .. }
            | Request::SkillInfo { provider, .. }
            | Request::RenameSession { provider, .. }
            | Request::SubagentHistory { provider, .. } => matches!(
                provider,
                Some(latte_work_protocol::TurnProvider::Configured { .. })
            ),
            _ => false,
        };
        if custom_environment && !self.custom_agent_environment {
            bail!("此 Server 不支持自定义 Agent 环境变量，请更新 Server 后重新连接；请求未发送");
        }
        if matches!(
            request,
            Request::Send {
                permission_mode: Some(_),
                ..
            } | Request::SendQueued {
                permission_mode: Some(_),
                ..
            }
        ) && !self.permission_settings
        {
            bail!("此 Server 不支持权限设置，请更新 Server 后重新连接；任务未发送");
        }
        if matches!(
            request,
            Request::Send {
                permission_mode: Some(mode),
                ..
            } | Request::SendQueued {
                permission_mode: Some(mode),
                ..
            } if mode == "inherit"
        ) && !self.side_chat_inherit_permission
        {
            bail!(
                "此 Server 不支持侧边聊天跟随 Agent 权限，请切换为只读或更新 Server 后重新连接；任务未发送"
            );
        }
        Ok(())
    }
    pub fn server_id(&self) -> &str {
        &self.server_id
    }
    /// Claim before Open/Send/CreateTerminal, including ambiguous outcomes. A fresh
    /// App reclaim fences a delayed close left by an older App instance.
    pub async fn claim_resources(
        &mut self,
        owner_id: String,
        resources: Vec<latte_work_protocol::lifecycle::Resource>,
    ) -> Result<()> {
        use latte_work_protocol::lifecycle;
        let response: lifecycle::Response = self
            .exchange(&lifecycle::Request::ClaimResources {
                owner_id,
                resources,
            })
            .await?;
        match response {
            lifecycle::Response::ResourcesClaimed => Ok(()),
            lifecycle::Response::Error { message, .. } => {
                bail!("Server 需要支持资源归属，请更新 Server 后重新连接：{message}")
            }
            _ => bail!("资源归属响应不兼容"),
        }
    }
    /// Reattach to surviving remote resources without reopening a process or
    /// replaying a turn. Missing/stale owners are never recreated or taken over.
    pub async fn adopt_resources(
        &mut self,
        server_id: String,
        previous_owner_id: String,
        owner_id: String,
        resources: Vec<latte_work_protocol::lifecycle::Resource>,
    ) -> Result<Vec<latte_work_protocol::lifecycle::Resource>> {
        use latte_work_protocol::lifecycle;
        if server_id != self.server_id {
            return Ok(vec![]);
        }
        let response: lifecycle::Response = self
            .exchange(&lifecycle::Request::AdoptResources {
                server_id,
                previous_owner_id,
                owner_id,
                resources,
            })
            .await?;
        match response {
            lifecycle::Response::ResourcesAdopted { resources } => Ok(resources),
            lifecycle::Response::Error { message, .. } => bail!("{message}"),
            _ => bail!("资源恢复响应不兼容"),
        }
    }
    pub async fn close_owned_resources(
        &mut self,
        server_id: String,
        owner_id: String,
        resources: Vec<latte_work_protocol::lifecycle::Resource>,
    ) -> Result<()> {
        if let Some(message) = self
            .close_owned_batch(&server_id, &owner_id, &resources)
            .await?
        {
            bail!(message);
        }
        Ok(())
    }

    /// Bind every batch and individual retry to the original daemon and owner.
    pub fn close_owned_inventory<'a>(
        &'a mut self,
        server_id: &'a str,
        owner_id: &'a str,
        resources: &'a [Resource],
    ) -> OwnedCloses<'a> {
        OwnedCloses {
            client: self,
            server_id,
            owner_id,
            batches: resources.chunks(RESOURCE_BATCH_LIMIT),
            singles: [].iter(),
        }
    }

    /// Only a framed lifecycle rejection permits isolated retries on this bridge.
    /// Transport, decode and incompatible-response failures leave the suffix pending.
    async fn close_owned_batch(
        &mut self,
        server_id: &str,
        owner_id: &str,
        resources: &[Resource],
    ) -> Result<Option<String>> {
        use latte_work_protocol::lifecycle;
        if server_id != self.server_id {
            return Ok(None);
        }
        let response: lifecycle::Response = self
            .exchange(&lifecycle::Request::CloseOwnedResources {
                server_id: server_id.to_owned(),
                owner_id: owner_id.to_owned(),
                resources: resources.to_vec(),
            })
            .await?;
        match response {
            lifecycle::Response::ResourcesClosed => Ok(None),
            lifecycle::Response::Error { code, message } if code == "upgrade_blocked" => {
                Ok(Some(message))
            }
            lifecycle::Response::Error { message, .. } => bail!("{message}"),
            _ => bail!("资源关闭响应不兼容"),
        }
    }
    /// Native-only idle shutdown on the connected instance. Busy daemons are preserved.
    pub async fn shutdown_if_idle(&mut self) -> Result<bool> {
        use latte_work_protocol::lifecycle;
        let response: lifecycle::Response = self
            .exchange(&lifecycle::Request::PrepareUpgrade {
                server_id: self.server_id.clone(),
            })
            .await?;
        match response {
            lifecycle::Response::UpgradeReady => Ok(true),
            lifecycle::Response::Error { .. } => Ok(false),
            _ => bail!("后台退出响应不兼容"),
        }
    }
    async fn exchange<Q: serde::Serialize, R: serde::de::DeserializeOwned>(
        &mut self,
        request: &Q,
    ) -> Result<R> {
        let line = self.exchange_line(request).await?;
        Ok(serde_json::from_str::<R>(&line)?)
    }
    async fn exchange_raw<Q: serde::Serialize>(
        &mut self,
        request: &Q,
    ) -> Result<Box<serde_json::value::RawValue>> {
        let line = self.exchange_line(request).await?;
        Ok(serde_json::value::RawValue::from_string(line)?)
    }
    async fn exchange_line<Q: serde::Serialize>(&mut self, request: &Q) -> Result<String> {
        if self.is_broken() {
            bail!("连接已失效，请重新连接；任务不会自动重发");
        }
        let started = std::time::Instant::now();
        let mut method_tag = String::from("unknown");
        let mux_handle = match &self.transport {
            ClientTransport::Multiplexed(mux) => Some(Arc::clone(mux)),
            ClientTransport::Sequential(_) => None,
            ClientTransport::Broken => bail!("连接已失效，请重新连接；任务不会自动重发"),
        };
        if let Some(mux) = mux_handle {
            let id = mux.next_id.fetch_add(1, Ordering::Relaxed);
            let mut data = serde_json::to_vec(&MultiplexedOutbound { id, request })?;
            if let Ok(serde_json::Value::Object(map)) =
                serde_json::from_slice::<serde_json::Value>(&data[..data.len().min(640)])
                && let Some(m) = map
                    .get("request")
                    .and_then(|r| r.get("method"))
                    .and_then(|v| v.as_str())
            {
                method_tag = m.to_owned();
            }
            if data.len() > MAX_FRAME {
                bail!("请求过大");
            }
            data.push(b'\n');
            let (reply_tx, reply_rx) = oneshot::channel();
            {
                let mut map = mux
                    .pending
                    .lock()
                    .map_err(|_| anyhow::anyhow!("多路复用挂起表锁异常"))?;
                map.insert(id, reply_tx);
            }
            let mut slot_guard = PendingSlotGuard {
                id,
                pending: Arc::clone(&mux.pending),
                disarmed: false,
            };
            if mux.tx.send(data).is_err() {
                mux.kill_transport();
                bail!("Host 连接已关闭");
            }
            let result = tokio::time::timeout(Duration::from_secs(25), reply_rx).await;
            let elapsed_ms = started.elapsed().as_millis() as u64;
            match result {
                Ok(Ok(line)) => {
                    slot_guard.disarmed = true;
                    if elapsed_ms >= 2_000 && method_tag != "sync_session_states" {
                        tracing::warn!(
                            target: "latte_work_client::rpc",
                            server_id = %self.server_id,
                            method = %method_tag,
                            request_id = id,
                            duration_ms = elapsed_ms,
                            "slow multiplexed host RPC completed"
                        );
                    }
                    return Ok(line);
                }
                Ok(Err(_)) => {
                    mux.kill_transport();
                    let stderr = self.stderr_tail.snapshot_redacted();
                    tracing::error!(
                        target: "latte_work_client::rpc",
                        server_id = %self.server_id,
                        method = %method_tag,
                        request_id = id,
                        duration_ms = elapsed_ms,
                        stderr = %stderr,
                        "multiplexed host transport closed before reply"
                    );
                    bail!("Host 连接已关闭");
                }
                Err(_) => {
                    // Isolated per-request deadline: remove ONLY this request's slot without
                    // tearing down the shared SSH tunnel or sibling in-flight lanes.
                    let stderr = self.stderr_tail.snapshot_redacted();
                    tracing::error!(
                        target: "latte_work_client::rpc",
                        server_id = %self.server_id,
                        method = %method_tag,
                        request_id = id,
                        duration_ms = elapsed_ms,
                        stderr = %stderr,
                        "multiplexed host RPC timed out after 25s (transport preserved)"
                    );
                    bail!("Host 响应超时；请求可能已执行，请重连查看状态");
                }
            }
        }

        // Sequential legacy transport: if this future is dropped, its response may still
        // arrive without a request ID, so never reuse an ambiguous frame boundary.
        self.broken = true;
        let result = tokio::time::timeout(Duration::from_secs(25), async {
            let ClientTransport::Sequential(seq) = &mut self.transport else {
                bail!("连接已失效");
            };
            let mut data = serde_json::to_vec(request)?;
            if let Ok(serde_json::Value::Object(map)) =
                serde_json::from_slice::<serde_json::Value>(&data[..data.len().min(512)])
                && let Some(m) = map.get("method").and_then(|v| v.as_str())
            {
                method_tag = m.to_owned();
            }
            if data.len() > MAX_FRAME {
                bail!("请求过大");
            }
            data.push(b'\n');
            seq.input.write_all(&data).await?;
            seq.input.flush().await?;
            let line = seq.output.next().await.context("Host 连接已关闭")??;
            Ok::<_, anyhow::Error>(line)
        })
        .await;
        let elapsed_ms = started.elapsed().as_millis() as u64;
        match result {
            Ok(Ok(line)) => {
                self.broken = false;
                if elapsed_ms >= 2_000 {
                    tracing::warn!(
                        target: "latte_work_client::rpc",
                        server_id = %self.server_id,
                        method = %method_tag,
                        duration_ms = elapsed_ms,
                        "slow host RPC completed"
                    );
                }
                Ok(line)
            }
            other => {
                self.broken = true;
                if let ClientTransport::Sequential(seq) = &mut self.transport {
                    let _ = seq.child.start_kill();
                }
                let stderr = self.stderr_tail.snapshot_redacted();
                match other {
                    Ok(Err(error)) => {
                        tracing::error!(
                            target: "latte_work_client::rpc",
                            server_id = %self.server_id,
                            method = %method_tag,
                            duration_ms = elapsed_ms,
                            stderr = %stderr,
                            "host RPC failed and marked transport broken: {error:#}"
                        );
                        Err(error)
                    }
                    _ => {
                        tracing::error!(
                            target: "latte_work_client::rpc",
                            server_id = %self.server_id,
                            method = %method_tag,
                            duration_ms = elapsed_ms,
                            stderr = %stderr,
                            "host RPC timed out after 25s; transport terminated"
                        );
                        bail!("Host 响应超时；请求可能已执行，请重连查看状态")
                    }
                }
            }
        }
    }
}

/// Results are available before the next RPC so callers can checkpoint each receipt.
pub enum CloseReceipt<'a> {
    Closed(&'a [Resource]),
    Blocked(&'a Resource, String),
}

pub struct OwnedCloses<'a> {
    client: &'a mut Client,
    server_id: &'a str,
    owner_id: &'a str,
    batches: std::slice::Chunks<'a, Resource>,
    singles: std::slice::Iter<'a, Resource>,
}

impl<'a> OwnedCloses<'a> {
    pub async fn next_receipt(&mut self) -> Result<Option<CloseReceipt<'a>>> {
        loop {
            let Some(resources) = self
                .singles
                .next()
                .map(std::slice::from_ref)
                .or_else(|| self.batches.next())
            else {
                return Ok(None);
            };
            match self
                .client
                .close_owned_batch(self.server_id, self.owner_id, resources)
                .await?
            {
                None => return Ok(Some(CloseReceipt::Closed(resources))),
                Some(message) if resources.len() == 1 => {
                    return Ok(Some(CloseReceipt::Blocked(&resources[0], message)));
                }
                // A v1 daemon may have closed a prefix before the rejection.
                // Replay the entire batch as idempotent, ownership-guarded singles.
                Some(_) => self.singles = resources.iter(),
            }
        }
    }
}

/// Legacy Server-owned association flow for standalone clients. Desktop uses
/// `request_with_app_provider` and never connects to a local Server for configuration.
/// Secrets remain in native memory and travel only on the authenticated transport.
pub async fn request_with_provider(
    local: &tokio::sync::Mutex<Client>,
    target: &tokio::sync::Mutex<Client>,
    host_id: String,
    request: Request,
) -> Result<Response> {
    let agent = match &request {
        Request::Models { agent, .. } => agent.clone(),
        Request::Send { session_id, .. } => {
            match target
                .lock()
                .await
                .request(Request::Session {
                    session_id: session_id.clone(),
                })
                .await?
            {
                Response::Session { session } => session.agent,
                Response::Error { message, .. } => bail!("{message}"),
                _ => bail!("远程会话响应格式不匹配"),
            }
        }
        _ => bail!("此请求不接受本轮 Provider 配置"),
    };
    let (snapshot, configured) = match local
        .lock()
        .await
        .request(Request::ExportHostAgentProvider {
            host_id,
            agent: agent.clone(),
        })
        .await?
    {
        Response::ProviderSnapshot {
            snapshot,
            configured,
        } => (snapshot, configured),
        Response::Error { message, .. } => bail!("{message}"),
        _ => bail!("本机 Provider 响应格式不匹配"),
    };
    if snapshot.is_none() && !configured {
        match target.lock().await.request(Request::Providers).await? {
            Response::Providers { bindings, .. } if bindings.iter().any(|b| b.agent == agent) => {
                bail!(
                    "此主机仍有旧 Provider 关联，请在「连接与 Agent」中选择 Provider 或明确选择沿用 CLI 配置，再保存关联"
                );
            }
            Response::Providers { .. } => {}
            Response::Error { message, .. } => bail!("{message}"),
            _ => bail!("远程 Provider 响应格式不匹配"),
        }
    }
    request_with_snapshot(target, request, snapshot).await
}

/// Resolve App-owned configuration and send only to the selected host. No local
/// Server is involved, including for CLI defaults and remote session lookup.
pub async fn request_with_app_provider<F, Fut>(
    target: &tokio::sync::Mutex<Client>,
    request: Request,
    resolve: F,
) -> Result<Response>
where
    F: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Result<Option<latte_work_protocol::ProviderSnapshot>>>,
{
    request_with_app_agent_config(target, request, |agent| async move {
        Ok(resolve(agent)
            .await?
            .map(|s| latte_work_protocol::TurnProvider::Snapshot(Box::new(s)))
            .unwrap_or(latte_work_protocol::TurnProvider::Cli))
    })
    .await
}

/// Resolve both Provider and custom environment in one App configuration transaction.
pub async fn request_with_app_agent_config<F, Fut>(
    target: &tokio::sync::Mutex<Client>,
    request: Request,
    resolve: F,
) -> Result<Response>
where
    F: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Result<latte_work_protocol::TurnProvider>>,
{
    Ok(
        request_with_known_agent_config(target, None, request, resolve)
            .await?
            .0,
    )
}

/// Variant of `request_with_app_agent_config` that skips the synchronous `Request::Session`
/// lookup round-trip when the caller already cached `(host_id, session_id) -> agent`.
pub async fn request_with_known_agent_config<F, Fut>(
    target: &tokio::sync::Mutex<Client>,
    known_agent: Option<String>,
    request: Request,
    resolve: F,
) -> Result<(Response, Option<(String, String)>)>
where
    F: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Result<latte_work_protocol::TurnProvider>>,
{
    let mut learned_session_agent = None;
    let agent = match &request {
        Request::Models { agent, .. } | Request::AgentCommands { agent, .. } => agent.clone(),
        Request::Send { session_id, .. }
        | Request::SendQueued { session_id, .. }
        | Request::DispatchQueuedMessage { session_id, .. }
        | Request::ResumeMessageQueue { session_id, .. }
        | Request::OpenAgentSession { session_id, .. }
        | Request::SkillInfo { session_id, .. }
        | Request::RenameSession { session_id, .. }
        | Request::SubagentHistory { session_id, .. } => {
            if let Some(cached) = known_agent {
                cached
            } else {
                match target
                    .lock()
                    .await
                    .request(Request::Session {
                        session_id: session_id.clone(),
                    })
                    .await?
                {
                    Response::Session { session } => {
                        learned_session_agent = Some((session.id, session.agent.clone()));
                        session.agent
                    }
                    Response::Error { message, .. } => bail!("{message}"),
                    _ => bail!("会话响应格式不匹配"),
                }
            }
        }
        _ => bail!("此请求不接受本轮 Provider 配置"),
    };
    let config = resolve(agent).await?;
    let response = request_with_launch_config(target, request, config).await?;
    Ok((response, learned_session_agent))
}

async fn request_with_snapshot(
    target: &tokio::sync::Mutex<Client>,
    request: Request,
    snapshot: Option<latte_work_protocol::ProviderSnapshot>,
) -> Result<Response> {
    request_with_launch_config(
        target,
        request,
        snapshot
            .map(|s| latte_work_protocol::TurnProvider::Snapshot(Box::new(s)))
            .unwrap_or(latte_work_protocol::TurnProvider::Cli),
    )
    .await
}

fn turn_provider_digest(config: &latte_work_protocol::TurnProvider) -> Option<String> {
    use sha2::{Digest, Sha256};
    match config {
        latte_work_protocol::TurnProvider::Cli
        | latte_work_protocol::TurnProvider::Cached { .. } => None,
        latte_work_protocol::TurnProvider::Snapshot(_)
        | latte_work_protocol::TurnProvider::Configured { .. } => {
            let bytes = serde_json::to_vec(config).ok()?;
            Some(format!("{:x}", Sha256::digest(bytes)))
        }
    }
}

async fn request_with_launch_config(
    target: &tokio::sync::Mutex<Client>,
    request: Request,
    config: latte_work_protocol::TurnProvider,
) -> Result<Response> {
    let is_send = matches!(&request, Request::Send { .. } | Request::SendQueued { .. });
    let is_queue_control = matches!(
        &request,
        Request::ResumeMessageQueue { .. } | Request::DispatchQueuedMessage { .. }
    );
    let is_models = matches!(&request, Request::Models { .. });
    let is_commands = matches!(&request, Request::AgentCommands { .. });
    let is_skill_info = matches!(&request, Request::SkillInfo { .. });
    let is_open = matches!(&request, Request::OpenAgentSession { .. });
    let is_history = matches!(&request, Request::SubagentHistory { .. });
    let is_rename = matches!(&request, Request::RenameSession { .. });
    let mut client = target.lock().await;
    // Validate capabilities (e.g. `Configured` custom environment) against the resolved
    // full `config` BEFORE substituting a connection-cached digest!
    if matches!(config, latte_work_protocol::TurnProvider::Configured { .. })
        && !client.custom_agent_environment
    {
        bail!("此 Server 不支持自定义 Agent 环境变量，请更新 Server 后重新连接；请求未发送");
    }
    let config_digest = if is_models
        || (is_skill_info
            && !matches!(config, latte_work_protocol::TurnProvider::Configured { .. }))
    {
        None
    } else {
        turn_provider_digest(&config)
    };
    let wire_config = match &config_digest {
        Some(digest) if client.has_confirmed_provider(digest) => {
            latte_work_protocol::TurnProvider::Cached {
                digest: digest.clone(),
            }
        }
        _ => config.clone(),
    };
    let sent_full_provider = !matches!(
        wire_config,
        latte_work_protocol::TurnProvider::Cached { .. }
    );
    let request = match request {
        Request::AgentCommands {
            agent, project_id, ..
        } => Request::AgentCommands {
            agent,
            project_id,
            provider: Some(wire_config),
        },
        Request::SkillInfo {
            session_id, name, ..
        } => Request::SkillInfo {
            session_id,
            name,
            provider: matches!(
                &config,
                latte_work_protocol::TurnProvider::Configured { .. }
            )
            .then_some(wire_config),
        },
        Request::Models {
            agent,
            model,
            project_id,
        } => {
            let (provider, environment) = match config {
                latte_work_protocol::TurnProvider::Cli
                | latte_work_protocol::TurnProvider::Cached { .. } => (None, Default::default()),
                latte_work_protocol::TurnProvider::Snapshot(s) => {
                    (Some(s.provider), Default::default())
                }
                latte_work_protocol::TurnProvider::Configured {
                    provider,
                    environment,
                } => (provider.map(|s| s.provider), environment),
            };
            Request::ModelsForProvider {
                agent,
                model,
                project_id,
                provider,
                environment,
            }
        }
        Request::Send {
            session_id,
            request_id,
            text,
            model,
            effort,
            permission_mode,
            ..
        } => Request::Send {
            session_id,
            request_id,
            text,
            model,
            effort,
            permission_mode,
            provider: Some(wire_config),
        },
        Request::SendQueued {
            session_id,
            request_id,
            text,
            model,
            effort,
            permission_mode,
            ..
        } => Request::SendQueued {
            session_id,
            request_id,
            text,
            model,
            effort,
            permission_mode,
            provider: Some(wire_config),
        },
        Request::DispatchQueuedMessage {
            interrupt,
            session_id,
            request_id,
            revision,
            ..
        } => Request::DispatchQueuedMessage {
            interrupt,
            session_id,
            request_id,
            revision,
            provider: Some(wire_config),
        },
        Request::ResumeMessageQueue { session_id, .. } => Request::ResumeMessageQueue {
            session_id,
            provider: Some(wire_config),
        },
        Request::OpenAgentSession { session_id, .. } => Request::OpenAgentSession {
            session_id,
            provider: Some(wire_config),
        },
        Request::RenameSession {
            session_id, title, ..
        } => Request::RenameSession {
            session_id,
            title,
            provider: Some(wire_config),
        },
        Request::SubagentHistory {
            session_id,
            task_id,
            after,
            source,
            ..
        } => Request::SubagentHistory {
            session_id,
            task_id,
            after,
            source,
            provider: Some(wire_config),
        },
        _ => unreachable!(),
    };
    let response = client.request(request).await?;
    if sent_full_provider
        && let Some(digest) = config_digest
        && !matches!(
            &response,
            Response::Error { code, .. }
                if code == "invalid_request"
                    || code == "handshake_required"
                    || code == "server_upgrading"
        )
    {
        client.record_confirmed_provider(digest);
    }
    drop(client);
    match response {
        Response::Models { .. } if is_models => Ok(response),
        Response::AgentCommands { .. } if is_commands => Ok(response),
        Response::SkillInfo { .. } if is_skill_info => Ok(response),
        Response::Accepted { .. } | Response::MessageQueued { .. } if is_send => Ok(response),
        Response::MessageQueue { .. } if is_queue_control => Ok(response),
        Response::Ok if is_open => Ok(response),
        Response::SubagentHistory { .. } if is_history => Ok(response),
        Response::Session { .. } if is_rename => Ok(response),
        Response::Error { .. } => Ok(response),
        _ => bail!("远程执行响应格式不匹配"),
    }
}

#[cfg(unix)]
fn ssh_mux_socket_path(
    host: &str,
    port: Option<u16>,
    identity: Option<&Path>,
) -> Option<std::path::PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    if std::env::var_os("LATTE_WORK_TEST_SSH").is_some()
        || std::env::var("LATTE_WORK_DISABLE_SSH_MUX").as_deref() == Ok("1")
    {
        return None;
    }
    let home = std::path::PathBuf::from(std::env::var_os("HOME")?);
    let base = home.join(".latte/continue");
    if base.exists() && base.symlink_metadata().ok()?.file_type().is_symlink() {
        return None;
    }
    let mux_dir = base.join("cache/ssh-mux");
    std::fs::create_dir_all(&mux_dir).ok()?;
    if mux_dir.symlink_metadata().ok()?.file_type().is_symlink() {
        return None;
    }
    std::fs::set_permissions(&mux_dir, std::fs::Permissions::from_mode(0o700)).ok()?;
    let mut fnv: u64 = 0xcbf29ce484222325;
    for byte in host.as_bytes() {
        fnv ^= u64::from(*byte);
        fnv = fnv.wrapping_mul(0x100000001b3);
    }
    fnv ^= u64::from(port.unwrap_or(0));
    fnv = fnv.wrapping_mul(0x100000001b3);
    if let Some(id_path) = identity {
        for byte in id_path.to_string_lossy().as_bytes() {
            fnv ^= u64::from(*byte);
            fnv = fnv.wrapping_mul(0x100000001b3);
        }
    }
    let candidate = mux_dir.join(format!("lw-{fnv:016x}"));
    // macOS / BSD `sun_path` caps Unix domain socket paths around 104 bytes.
    (candidate.as_os_str().len() < 96).then_some(candidate)
}

fn ssh_command(
    host: &str,
    binary: &str,
    port: Option<u16>,
    auth: SshAuthentication<'_>,
) -> Result<Command> {
    validate_host(host)?;
    if (!binary.is_empty() && !binary.starts_with('/')) || binary.contains(['\n', '\r', '\0']) {
        bail!("远程 Server 必须是绝对路径");
    }
    let mut command = Command::new("ssh");
    command.args(["-T", "-C"]);
    if let Some(port) = port {
        if port == 0 {
            bail!("SSH 端口必须是 1–65535");
        }
        command.arg("-p").arg(port.to_string());
    }
    #[cfg(unix)]
    let mux_identity = match auth {
        SshAuthentication::OpenSsh => Some(None),
        SshAuthentication::IdentityFile(path) => Some(Some(path)),
        SshAuthentication::Password { .. } => None,
    };
    #[cfg(unix)]
    if let Some(identity_opt) = mux_identity
        && let Some(mux_socket) = ssh_mux_socket_path(host, port, identity_opt)
    {
        command.args(["-o", "ControlMaster=auto", "-o", "ControlPersist=60", "-o"]);
        command.arg(format!("ControlPath={}", mux_socket.display()));
    }
    match auth {
        SshAuthentication::OpenSsh => {
            command.args(["-o", "BatchMode=yes"]);
        }
        SshAuthentication::IdentityFile(path) => {
            validate_identity_file(path)?;
            command.args(["-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes"]);
            command.arg("-i").arg(path);
        }
        SshAuthentication::Password { askpass, socket } => {
            if !askpass.is_absolute() || !socket.is_absolute() {
                bail!("SSH 密码交互程序不可用");
            }
            command.args([
                "-o",
                "BatchMode=no",
                "-o",
                "PreferredAuthentications=password,keyboard-interactive",
                "-o",
                "PasswordAuthentication=yes",
                "-o",
                "KbdInteractiveAuthentication=yes",
                "-o",
                "PubkeyAuthentication=no",
                "-o",
                "NumberOfPasswordPrompts=1",
                "-o",
                "StrictHostKeyChecking=yes",
                "-o",
                "SendEnv=-LATTE_WORK_SSH_*",
            ]);
            command.env("SSH_ASKPASS", askpass);
            command.env("SSH_ASKPASS_REQUIRE", "force");
            command.env("DISPLAY", "latte-work");
            command.env("LATTE_WORK_SSH_ASKPASS", "1");
            command.env("LATTE_WORK_SSH_ASKPASS_SOCKET", socket);
        }
    }
    command.args([
        "-o",
        "ConnectTimeout=10",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "--",
        host,
    ]);
    let remote_command = if binary.is_empty() {
        // Noninteractive SSH often omits ~/.local/bin from PATH.
        let discover = r#"if [ -x "$HOME/.local/bin/latte-continue-server" ]; then
  exec "$HOME/.local/bin/latte-continue-server" connect
fi
candidate=$(command -v latte-continue-server 2>/dev/null || true)
if [ -n "$candidate" ] && [ -x "$candidate" ]; then
  exec "$candidate" connect
fi
printf '%s\n' '{"kind":"error","code":"server_not_found","message":"远程未找到 latte-continue-server；请先安装或填写绝对路径"}'"#;
        format!("exec /bin/sh -c {}", shell_quote(discover))
    } else {
        format!("exec {} connect", shell_quote(binary))
    };
    command.arg(remote_command);
    Ok(command)
}
pub fn validate_identity_file(path: &Path) -> Result<()> {
    if !path.is_absolute() || !path.is_file() {
        bail!("身份文件必须是本机现有文件的绝对路径");
    }
    Ok(())
}
pub fn validate_host(host: &str) -> Result<()> {
    if host.is_empty()
        || host.len() > 255
        || host.starts_with('-')
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-@:".contains(&b))
    {
        bail!("请输入有效的 SSH Host 别名或 user@hostname");
    }
    Ok(())
}
fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[tokio::test]
    async fn legacy_server_never_receives_a_permission_override() {
        let mut command = Command::new("python3");
        command.args([
            "-u",
            "-c",
            r#"
import sys,json
for line in sys.stdin:
    req=json.loads(line)
    if req['method']=='hello':
        print(json.dumps({'kind':'hello','version':1,'server_id':'legacy','agents':[]}),flush=True)
    else:
        assert req['method']=='projects', 'permission override reached legacy server'
        print(json.dumps({'kind':'projects','projects':[]}),flush=True)
"#,
        ]);
        let mut client = Client::spawn(command).await.unwrap();
        let error = client
            .request(Request::Send {
                session_id: "s".into(),
                request_id: "r".into(),
                text: "hello".into(),
                provider: None,
                model: None,
                effort: None,
                permission_mode: Some("plan".into()),
            })
            .await
            .unwrap_err();
        assert!(error.to_string().contains("不支持权限设置"));
        assert!(!client.is_broken());
        assert!(matches!(
            client.request(Request::Projects).await.unwrap(),
            Response::Projects { .. }
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn legacy_permission_server_never_receives_inherit_permission() {
        let mut command = Command::new("python3");
        command.args([
            "-u",
            "-c",
            r#"
import sys,json
for line in sys.stdin:
    req=json.loads(line)
    if req['method']=='hello':
        print(json.dumps({'kind':'hello','version':1,'permission_settings':True,'server_id':'legacy','agents':[]}),flush=True)
    else:
        assert req.get('permission_mode') != 'inherit', 'inherit reached legacy server'
        print(json.dumps({'kind':'accepted','duplicate':False}),flush=True)
"#,
        ]);
        let mut client = Client::spawn(command).await.unwrap();
        let error = client
            .request(Request::Send {
                session_id: "side".into(),
                request_id: "r1".into(),
                text: "hello".into(),
                provider: None,
                model: None,
                effort: None,
                permission_mode: Some("inherit".into()),
            })
            .await
            .unwrap_err();
        assert!(error.to_string().contains("跟随 Agent 权限"));
        assert!(!client.is_broken());
        assert!(matches!(
            client
                .request(Request::Send {
                    session_id: "side".into(),
                    request_id: "r2".into(),
                    text: "hello".into(),
                    provider: None,
                    model: None,
                    effort: None,
                    permission_mode: None,
                })
                .await
                .unwrap(),
            Response::Accepted { duplicate: false }
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancelled_request_cannot_reuse_a_stale_response() {
        let mut command = Command::new("python3");
        command.args([
            "-u",
            "-c",
            r#"
import sys,json,time
for line in sys.stdin:
    req=json.loads(line)
    if req['method']=='hello':
        print(json.dumps({'kind':'hello','version':1,'server_id':'fixture','agents':[]}),flush=True)
    else:
        time.sleep(1)
        print(json.dumps({'kind':'projects','projects':[]}),flush=True)
"#,
        ]);
        let mut client = Client::spawn(command).await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(50), client.request(Request::Projects))
                .await
                .is_err()
        );
        assert!(client.is_broken());
        assert!(
            client
                .request(Request::Projects)
                .await
                .unwrap_err()
                .to_string()
                .contains("连接已失效")
        );
    }

    #[test]
    fn prevents_ssh_options_and_shell_injection() {
        for host in ["-oProxyCommand=bad", "a;touch x", "$(id)", "a b", ""] {
            assert!(validate_host(host).is_err());
        }
        assert!(validate_host("user@devbox").is_ok());
        assert_eq!(shell_quote("/a'b/server"), "'/a'\\''b/server'");
    }
    #[test]
    fn ssh_auth_modes_keep_password_out_of_arguments() {
        let key = std::env::current_exe().unwrap();
        let args = |command: Command| {
            command
                .as_std()
                .get_args()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
        };
        let normal =
            args(ssh_command("user@devbox", "/server", None, SshAuthentication::OpenSsh).unwrap());
        assert!(normal.contains(&"BatchMode=yes".to_owned()));
        let identity = args(
            ssh_command(
                "devbox",
                "/server",
                Some(2222),
                SshAuthentication::IdentityFile(&key),
            )
            .unwrap(),
        );
        assert!(identity.windows(2).any(|pair| pair == ["-p", "2222"]));
        assert!(
            identity
                .windows(2)
                .any(|pair| pair == ["-i", key.to_str().unwrap()])
        );
        assert!(identity.contains(&"IdentitiesOnly=yes".to_owned()));
        let command = ssh_command(
            "devbox",
            "/server",
            None,
            SshAuthentication::Password {
                askpass: &key,
                socket: &key,
            },
        )
        .unwrap();
        let env = command
            .as_std()
            .get_envs()
            .map(|(name, _)| name.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert!(env.contains(&"LATTE_WORK_SSH_ASKPASS_SOCKET".to_owned()));
        assert!(!env.contains(&"LATTE_WORK_SSH_PASSWORD".to_owned()));
        let password_args = args(command);
        assert!(password_args.contains(&"StrictHostKeyChecking=yes".to_owned()));
        assert!(password_args.contains(&"NumberOfPasswordPrompts=1".to_owned()));
        assert!(password_args.contains(&"SendEnv=-LATTE_WORK_SSH_*".to_owned()));
        assert!(!password_args.iter().any(|arg| arg.contains("secret-value")));
        assert!(ssh_command("devbox", "/server", Some(0), SshAuthentication::OpenSsh).is_err());
        assert!(
            ssh_command(
                "devbox",
                "/server",
                None,
                SshAuthentication::IdentityFile(Path::new("relative"))
            )
            .is_err()
        );
    }

    #[cfg(unix)]
    #[test]
    fn empty_server_path_discovers_standard_remote_locations() {
        use std::os::unix::fs::PermissionsExt;
        use std::process::Command as StdCommand;

        let command = ssh_command("devbox", "", None, SshAuthentication::OpenSsh).unwrap();
        let remote = command.as_std().get_args().last().unwrap();
        let root = std::env::temp_dir().join(format!(
            "latte-work-ssh-discovery-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let local_bin = root.join(".local/bin");
        let path_bin = root.join("path-bin");
        std::fs::create_dir_all(&local_bin).unwrap();
        std::fs::create_dir(&path_bin).unwrap();
        let run = || {
            StdCommand::new("/bin/sh")
                .arg("-c")
                .arg(remote)
                .env("HOME", &root)
                .env("PATH", format!("{}:/usr/bin:/bin", path_bin.display()))
                .output()
                .unwrap()
        };
        let make_binary = |path: &Path, label: &str| {
            std::fs::write(
                path,
                format!("#!/bin/sh\nprintf '%s:%s\\n' '{label}' \"$1\"\n"),
            )
            .unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
        };
        let local = local_bin.join("latte-continue-server");
        let fallback = path_bin.join("latte-continue-server");
        make_binary(&local, "local");
        make_binary(&fallback, "path");
        assert_eq!(run().stdout, b"local:connect\n");
        std::fs::remove_file(&local).unwrap();
        assert_eq!(run().stdout, b"path:connect\n");
        std::fs::remove_file(&fallback).unwrap();
        let missing = run();
        let response: serde_json::Value = serde_json::from_slice(&missing.stdout).unwrap();
        assert_eq!(response["code"], "server_not_found");
        std::fs::remove_dir_all(root).unwrap();
        assert!(
            ssh_command(
                "devbox",
                "relative/server",
                None,
                SshAuthentication::OpenSsh
            )
            .is_err()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn multiplexed_cancelled_request_keeps_transport_alive_for_concurrent_lanes() {
        let mut command = Command::new("python3");
        command.args([
            "-u",
            "-c",
            r#"
import sys, json, threading, time
out_lock = threading.Lock()
def reply(obj):
    with out_lock:
        print(json.dumps(obj), flush=True)

for line in sys.stdin:
    frame = json.loads(line)
    if frame.get('method') == 'hello':
        reply({
            'kind': 'hello',
            'version': 1,
            'server_id': 'mux-srv',
            'agents': [],
            'multiplexed_rpc': True,
            'binary_base64': True,
            'incremental_sync': True,
            'custom_agent_environment': True,
        })
        continue
    req_id = frame['id']
    req = frame['request']
    method = req['method']
    if method == 'pinned_sessions':
        def delayed(rid):
            time.sleep(0.25)
            reply({'id': rid, 'response': {'kind': 'sessions', 'sessions': []}})
        threading.Thread(target=delayed, args=(req_id,), daemon=True).start()
    elif method == 'projects':
        reply({'id': req_id, 'response': {'kind': 'projects', 'projects': []}})
    elif method == 'open_agent_session':
        prov = req.get('provider')
        reply({
            'id': req_id,
            'response': {'kind': 'ok'} if prov else {'kind': 'error', 'code': 'bad', 'message': 'missing'},
        })
"#,
        ]);
        let mut primary = Client::spawn(command).await.unwrap();
        let mut control = primary.try_clone_multiplexed().expect("mux clone");
        assert!(
            tokio::time::timeout(
                Duration::from_millis(40),
                primary.request(Request::PinnedSessions)
            )
            .await
            .is_err()
        );
        assert!(!primary.is_broken());
        assert!(!control.is_broken());
        assert!(matches!(
            control.request(Request::Projects).await.unwrap(),
            Response::Projects { .. }
        ));
        tokio::time::sleep(Duration::from_millis(280)).await;
        assert!(!primary.is_broken());
        assert!(matches!(
            primary.request(Request::Projects).await.unwrap(),
            Response::Projects { .. }
        ));

        let shared = tokio::sync::Mutex::new(primary);
        let mut env_map = std::collections::BTreeMap::new();
        env_map.insert("CUSTOM_FLAG".to_owned(), "1".to_owned());
        let cfg = latte_work_protocol::TurnProvider::Configured {
            provider: None,
            environment: latte_work_protocol::AgentEnvironment(env_map),
        };
        for session_id in ["s1", "s2"] {
            let (resp, _) = request_with_known_agent_config(
                &shared,
                Some("codex".into()),
                Request::OpenAgentSession {
                    session_id: session_id.into(),
                    provider: None,
                },
                {
                    let cfg = cfg.clone();
                    move |_| async move { Ok(cfg) }
                },
            )
            .await
            .unwrap();
            assert!(matches!(resp, Response::Ok));
        }
    }
}
