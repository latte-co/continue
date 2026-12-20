import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ExternalLink, RefreshCw } from "lucide-react";
import {
  Badge,
  Button,
  CardList,
  Dialog,
  Field,
  NoticeBanner,
  Select,
  SettingRow,
  Switch,
  TextArea,
  TextInput,
  Well,
} from "./ui";
import type {
  ConnectorSummary,
  ContextItemDetail,
  ContextScopeKind,
  EnvironmentContextConfig,
  Project,
  ProjectContextConfig,
} from "./protocol";
import type { Host } from "./api";
import type { HostedProject } from "./projectCatalog";

export function sanitizeSplitFlowAuthUrl(raw?: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    if (["tauri.localhost", "ipc.localhost"].includes(parsed.hostname)) {
      return null;
    }
    if (parsed.protocol === "https:") return parsed.href;
    if (
      parsed.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)
    ) {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

const MAX_NOTE_BODY_BYTES = 256 * 1024;

export function ContextNoteDialog({
  open,
  scope,
  projectName,
  editing,
  busy,
  error,
  onClose,
  onSave,
}: {
  open: boolean;
  scope: ContextScopeKind;
  projectName?: string;
  editing?: ContextItemDetail | null;
  busy: boolean;
  error?: string;
  onClose: () => void;
  onSave: (input: { noteId?: string; title: string; body: string }) => void;
}) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");

  useEffect(() => {
    if (!open) return;
    if (editing) {
      setTitle(editing.item.title);
      setBody(editing.body);
    } else {
      setTitle("");
      setBody("");
    }
  }, [open, editing]);

  const noteId = editing
    ? editing.item.uri.split("/note/")[1]?.split("#")[0]
    : undefined;
  const bodyBytes = new TextEncoder().encode(body).length;
  const bodyTooLarge = bodyBytes > MAX_NOTE_BODY_BYTES;

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      busy={busy}
      size="lg"
      title={
        editing
          ? scope === "global"
            ? "编辑全局笔记"
            : `编辑项目笔记${projectName ? ` · ${projectName}` : ""}`
          : scope === "global"
            ? "新建全局笔记"
            : `新建项目笔记${projectName ? ` · ${projectName}` : ""}`
      }
      description={
        scope === "global"
          ? "保存至本机 global_context.db，跨环境共享个人工程规范与通用约束。"
          : `保存至目标主机 context.db${projectName ? `（${projectName}）` : ""}，仅对该项目可见。`
      }
      footer={
        <div className="context-dialog-footer">
          <Button variant="subtle" size="md" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            size="md"
            disabled={busy || !title.trim() || bodyTooLarge}
            onClick={() =>
              onSave({
                noteId,
                title: title.trim(),
                body,
              })
            }
          >
            {busy ? "保存中…" : "保存笔记"}
          </Button>
        </div>
      }
    >
      <div className="context-dialog-stack">
        {(bodyTooLarge || error) && (
          <NoticeBanner tone="danger">
            {bodyTooLarge
              ? `笔记正文超过 256 KiB 上限（当前 ${(bodyBytes / 1024).toFixed(1)} KiB），请精简或拆分为多条笔记后再保存。`
              : error}
          </NoticeBanner>
        )}
        <Field label="标题" htmlFor="ctx-note-title">
          <TextInput
            id="ctx-note-title"
            size="md"
            placeholder="例如：Rust 2024 安全与错误处理约定"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </Field>
        <Field
          label="Markdown 内容"
          htmlFor="ctx-note-body"
          hint={`所有写入内容均在入库前自动执行凭据脱敏并建立 FTS5 索引（当前 ${(bodyBytes / 1024).toFixed(1)} / 256.0 KiB）。`}
        >
          <TextArea
            id="ctx-note-body"
            rows={9}
            monospace
            placeholder={
              "# 核心约定\n- 禁用 unsafe；开启 Clippy 警告拒绝\n- 优先有界 I/O 与类型化状态流转"
            }
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
        </Field>
      </div>
    </Dialog>
  );
}

export function ContextResolveUrlDialog({
  open,
  busy,
  error,
  onClose,
  onResolve,
}: {
  open: boolean;
  busy: boolean;
  error?: string;
  onClose: () => void;
  onResolve: (url: string) => void;
}) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (open) setUrl("");
  }, [open]);

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      busy={busy}
      size="md"
      title="解析外部链接"
      description="仅匹配已启用连接器的 [[match_urls]] 声明规则，对原始输出执行领域降噪与脱敏后写入全局上下文。"
      footer={
        <div className="context-dialog-footer">
          <Button variant="subtle" size="md" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            size="md"
            disabled={busy || !url.trim()}
            onClick={() => onResolve(url.trim())}
          >
            {busy ? "解析中…" : "解析并入库"}
          </Button>
        </div>
      }
    >
      <div className="context-dialog-stack">
        {error && <NoticeBanner tone="danger">{error}</NoticeBanner>}
        <Field
          label="外部资源 URL"
          htmlFor="ctx-resolve-url"
          hint="支持已安装连接器匹配的训练任务、文档、Issue 或评审链接（上限 2 KiB）。"
        >
          <TextInput
            id="ctx-resolve-url"
            size="md"
            monospace
            placeholder="https://..."
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        </Field>
      </div>
    </Dialog>
  );
}

export function ContextWatchedDocsDialog({
  open,
  config,
  busy,
  onClose,
  onSave,
}: {
  open: boolean;
  config: ProjectContextConfig | null;
  busy: boolean;
  onClose: () => void;
  onSave: (input: {
    watchedDirs: string[];
    includeGlobs: string[];
    excludeGlobs: string[];
    respectGitignore: boolean;
    clearHostOverride?: boolean;
  }) => void;
}) {
  const [dirsText, setDirsText] = useState("docs, specs, adr, skills");
  const [includeText, setIncludeText] = useState(
    "*.md, *.mdx, *.txt, *.openapi.yaml, *.proto",
  );
  const [excludeText, setExcludeText] = useState("");
  const [respectGitignore, setRespectGitignore] = useState(true);

  useEffect(() => {
    if (!open || !config) return;
    setDirsText(config.watched_dirs.join(", "));
    setIncludeText(config.include_globs.join(", "));
    setExcludeText(config.exclude_globs.join(", "));
    setRespectGitignore(config.respect_gitignore);
  }, [open, config]);

  const splitList = (raw: string) =>
    raw
      .split(/[,\n]/)
      .map((s) => s.trim())
      .filter(Boolean);

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      busy={busy}
      size="md"
      title="受监听项目文档目录"
      description="按 H1 > H2 > H3 章节建立高权重 FTS5 索引；当 .gitignore 或过滤规则变化时自动回溯驱逐失效条目。"
      footer={
        <div className="context-dialog-footer">
          {config?.has_host_override && (
            <Button
              variant="subtle"
              size="md"
              disabled={busy}
              onClick={() =>
                onSave({
                  watchedDirs: [],
                  includeGlobs: [],
                  excludeGlobs: [],
                  respectGitignore: true,
                  clearHostOverride: true,
                })
              }
            >
              恢复仓库默认
            </Button>
          )}
          <Button variant="subtle" size="md" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            size="md"
            disabled={busy}
            onClick={() =>
              onSave({
                watchedDirs: splitList(dirsText),
                includeGlobs: splitList(includeText),
                excludeGlobs: splitList(excludeText),
                respectGitignore,
              })
            }
          >
            {busy ? "对账索引中…" : "保存并立即对账"}
          </Button>
        </div>
      }
    >
      <div className="context-dialog-stack">
        {config?.has_repo_toml && (
          <NoticeBanner tone="info">
            检测到仓库内声明式 <code>.latte/context.toml</code>
            {config.has_host_override
              ? "（当前已被本机项目设置覆盖）"
              : "（当前生效中）"}
            。
          </NoticeBanner>
        )}
        <Field
          label="受监听子目录（逗号或换行分隔）"
          htmlFor="ctx-watched-dirs"
          hint="仅允许项目根目录内的相对路径，自动跳过符号链接与二进制文件。"
        >
          <TextInput
            id="ctx-watched-dirs"
            size="md"
            monospace
            value={dirsText}
            onChange={(e) => setDirsText(e.target.value)}
          />
        </Field>
        <Field label="包含模式（Include Globs）" htmlFor="ctx-include-globs">
          <TextInput
            id="ctx-include-globs"
            size="md"
            monospace
            value={includeText}
            onChange={(e) => setIncludeText(e.target.value)}
          />
        </Field>
        <Field
          label="排除模式（Exclude Globs，优先级高于包含）"
          htmlFor="ctx-exclude-globs"
        >
          <TextInput
            id="ctx-exclude-globs"
            size="md"
            monospace
            placeholder="例如：docs/archive/**, docs/drafts/**"
            value={excludeText}
            onChange={(e) => setExcludeText(e.target.value)}
          />
        </Field>
        <CardList>
          <SettingRow
            label="遵循工作树 .gitignore 与 .git/info/exclude"
            description="忽略规则新增后，即使旧文档时间戳未变也会自动从检索与 ctx:// 直读中驱逐。"
          >
            <Switch
              checked={respectGitignore}
              label="遵循工作树 gitignore"
              onChange={setRespectGitignore}
            />
          </SettingRow>
        </CardList>
      </div>
    </Dialog>
  );
}

export function ContextBindPeerDialog({
  open,
  currentHostId,
  currentProject,
  hosts,
  projects,
  busy,
  onClose,
  onBind,
}: {
  open: boolean;
  currentHostId: string;
  currentProject: Project | null;
  hosts: Host[];
  projects: HostedProject[];
  busy: boolean;
  onClose: () => void;
  onBind: (target: HostedProject, hostName: string) => void;
}) {
  const candidates = projects.filter(
    (p) => !(p.hostId === currentHostId && p.id === currentProject?.id),
  );
  const [selectedKey, setSelectedKey] = useState("");

  useEffect(() => {
    if (!open) return;
    const first = candidates[0];
    setSelectedKey(first ? `${first.hostId}::${first.id}` : "");
  }, [open, candidates.length]);

  const chosen =
    candidates.find((p) => `${p.hostId}::${p.id}` === selectedKey) ?? null;
  const chosenHostName =
    hosts.find((h) => h.id === chosen?.hostId)?.name ??
    (chosen?.hostId === "local" ? "本机" : (chosen?.hostId ?? ""));

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      busy={busy}
      size="md"
      title="关联跨项目 / 跨环境上下文"
      description="建立单管道全双工只读检索边，并绑定双方 canonical 路径 SHA-256 指纹；任一项目修改目录路径后授权自动失效。"
      footer={
        <div className="context-dialog-footer">
          <Button variant="subtle" size="md" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            size="md"
            disabled={busy || !chosen}
            onClick={() => {
              if (chosen) onBind(chosen, chosenHostName);
            }}
          >
            {busy ? "绑定中…" : "确认关联授权"}
          </Button>
        </div>
      }
    >
      <div className="context-dialog-stack">
        {candidates.length === 0 ? (
          <NoticeBanner tone="neutral">
            暂无其他可关联项目，请先在侧边栏添加本机或远端 SSH 项目。
          </NoticeBanner>
        ) : (
          <Field
            label="目标环境与项目"
            hint={
              chosen
                ? `目标路径：${chosen.path}（仅授予只读上下文检索与切片读取权限）`
                : undefined
            }
          >
            <Select
              label="选择要关联的项目"
              size="md"
              value={selectedKey}
              options={candidates.map((p) => {
                const hName =
                  hosts.find((h) => h.id === p.hostId)?.name ??
                  (p.hostId === "local" ? "本机" : p.hostId);
                return {
                  value: `${p.hostId}::${p.id}`,
                  label: `${hName} / ${p.name}`,
                  description: p.path,
                };
              })}
              onChange={setSelectedKey}
            />
          </Field>
        )}
      </div>
    </Dialog>
  );
}

export function ContextGlobalSourcesDialog({
  open,
  hostName,
  connectors,
  envConfig,
  projectConfig,
  busy,
  onClose,
  onSave,
}: {
  open: boolean;
  hostName: string;
  connectors: ConnectorSummary[];
  envConfig: EnvironmentContextConfig;
  projectConfig: ProjectContextConfig | null;
  busy: boolean;
  onClose: () => void;
  onSave: (input: {
    inheritEnvDefaults: boolean;
    enabledGlobalConnectors: string[];
    disabledGlobalConnectors: string[];
    envDefaults: string[];
  }) => void;
}) {
  const globalConnectors = connectors.filter(
    (c) => c.scope === "global" || c.id === "builtin:notes",
  );
  const [inheritEnv, setInheritEnv] = useState(true);
  const [projectAllowed, setProjectAllowed] = useState<Set<string>>(new Set());
  const [envDefaults, setEnvDefaults] = useState<Set<string>>(new Set());
  const [editEnvDefaults, setEditEnvDefaults] = useState(false);

  useEffect(() => {
    if (!open) return;
    const envSet = new Set(envConfig.default_global_connectors);
    setEnvDefaults(envSet);
    const inh = projectConfig?.inherit_env_defaults ?? true;
    setInheritEnv(inh);
    const eff = new Set<string>(inh ? envSet : []);
    for (const id of projectConfig?.enabled_global_connectors ?? []) {
      eff.add(id);
    }
    for (const id of projectConfig?.disabled_global_connectors ?? []) {
      eff.delete(id);
    }
    setProjectAllowed(eff);
    setEditEnvDefaults(false);
  }, [open, envConfig, projectConfig]);

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      busy={busy}
      size="md"
      title={`已接入全局源 · ${projectConfig?.project_name ?? hostName}`}
      description="防止内部知识源意外混入外部或开源项目：可继承当前环境默认配置，也可按单个项目独立隔离。"
      footer={
        <div className="context-dialog-footer">
          <Button variant="subtle" size="md" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            size="md"
            disabled={busy}
            onClick={() => {
              const allIds = globalConnectors.map((c) => c.id);
              const enabledList = allIds.filter((id) => projectAllowed.has(id));
              const disabledList = allIds.filter(
                (id) => !projectAllowed.has(id),
              );
              onSave({
                inheritEnvDefaults: inheritEnv,
                enabledGlobalConnectors: inheritEnv
                  ? enabledList.filter((id) => !envDefaults.has(id))
                  : enabledList,
                disabledGlobalConnectors: inheritEnv
                  ? disabledList.filter((id) => envDefaults.has(id))
                  : disabledList,
                envDefaults: Array.from(envDefaults),
              });
            }}
          >
            {busy ? "保存中…" : "保存配置"}
          </Button>
        </div>
      }
    >
      <div className="context-dialog-stack">
        <CardList>
          <SettingRow
            label={`继承「${hostName}」环境默认全局源`}
            description="关闭后，此项目默认不挂载任何全局连接器（适合开源仓库隔离）。"
          >
            <Switch
              checked={inheritEnv}
              label="继承环境默认全局源"
              onChange={(next) => {
                setInheritEnv(next);
                if (next) {
                  setProjectAllowed(new Set(envDefaults));
                } else {
                  setProjectAllowed(new Set());
                }
              }}
            />
          </SettingRow>
        </CardList>

        <Field
          label={
            editEnvDefaults
              ? `环境默认全局源（${hostName} 下新项目默认继承）`
              : "当前项目允许访问的全局源"
          }
          labelTrailing={
            <Button
              variant="subtle"
              size="sm"
              onClick={() => setEditEnvDefaults((v) => !v)}
            >
              {editEnvDefaults ? "返回项目开关" : `编辑「${hostName}」环境默认`}
            </Button>
          }
        >
          <CardList>
            {globalConnectors.map((conn) => {
              const checked = editEnvDefaults
                ? envDefaults.has(conn.id)
                : projectAllowed.has(conn.id);
              return (
                <SettingRow
                  key={conn.id}
                  label={conn.name}
                  description={conn.description}
                >
                  <Switch
                    checked={checked}
                    label={conn.name}
                    onChange={(on) => {
                      if (editEnvDefaults) {
                        const next = new Set(envDefaults);
                        if (on) next.add(conn.id);
                        else next.delete(conn.id);
                        setEnvDefaults(next);
                        if (inheritEnv) setProjectAllowed(new Set(next));
                      } else {
                        const next = new Set(projectAllowed);
                        if (on) next.add(conn.id);
                        else next.delete(conn.id);
                        setProjectAllowed(next);
                      }
                    }}
                  />
                </SettingRow>
              );
            })}
          </CardList>
        </Field>
      </div>
    </Dialog>
  );
}

export function ContextSplitFlowAuthDialog({
  open,
  connector,
  verifying,
  feedback,
  onClose,
  onVerify,
}: {
  open: boolean;
  connector: ConnectorSummary | null;
  verifying: boolean;
  feedback?: { ok: boolean; message: string } | null;
  onClose: () => void;
  onVerify: (connectorId: string) => void;
}) {
  if (!connector) return null;
  const action = connector.auth_action;
  const safeAuthUrl = sanitizeSplitFlowAuthUrl(action?.url);

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!verifying) onClose();
      }}
      busy={verifying}
      size="md"
      title={`非阻塞授权 · ${connector.name}`}
      description="连接器子进程严禁阻塞交互终端等待输入；请在浏览器或系统终端完成登录/增量 Scope 授权后点击验证。"
      footer={
        <div className="context-dialog-footer">
          <Button
            variant="subtle"
            size="md"
            disabled={verifying}
            onClick={onClose}
          >
            稍后处理
          </Button>
          <Button
            variant="primary"
            size="md"
            disabled={verifying}
            onClick={() => onVerify(connector.id)}
          >
            <RefreshCw size={14} />
            {verifying ? "正在探测健康状态…" : "我已完成授权，立即验证"}
          </Button>
        </div>
      }
    >
      <div className="context-dialog-stack">
        <NoticeBanner
          tone={connector.status === "scope_missing" ? "warning" : "info"}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <Badge
              tone={connector.status === "scope_missing" ? "warning" : "danger"}
            >
              {connector.status === "scope_missing" ? "缺少权限域" : "需要登录"}
            </Badge>
            <span>
              {connector.status_message ?? "连接器返回了 Split-Flow 授权指引。"}
            </span>
          </div>
        </NoticeBanner>

        {action?.missing_scope && (
          <Well className="context-provenance-strip">
            <span>缺失 Scope：</span>
            <code>{action.missing_scope}</code>
          </Well>
        )}

        {safeAuthUrl && (
          <Field label="授权地址" htmlFor="ctx-split-auth-url">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <TextInput
                id="ctx-split-auth-url"
                size="md"
                monospace
                readOnly
                value={safeAuthUrl}
              />
              <Button
                variant="elevated"
                size="md"
                onClick={() => {
                  void invoke("open_external_url", { url: safeAuthUrl }).catch(
                    () => undefined,
                  );
                }}
              >
                <ExternalLink size={14} />
                打开
              </Button>
            </div>
          </Field>
        )}

        {action?.command_hint && (
          <Field label="终端登录命令" htmlFor="ctx-split-auth-cmd">
            <TextInput
              id="ctx-split-auth-cmd"
              size="md"
              monospace
              readOnly
              value={action.command_hint}
            />
          </Field>
        )}

        {(action?.qrcode_hint || action?.verify_hint) && (
          <Well className="context-provenance-strip">
            <span>{action.qrcode_hint ?? action.verify_hint}</span>
          </Well>
        )}

        {feedback && (
          <NoticeBanner tone={feedback.ok ? "success" : "warning"}>
            {feedback.message}
          </NoticeBanner>
        )}
      </div>
    </Dialog>
  );
}
