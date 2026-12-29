import { useEffect, useRef, useState } from "react";
import { Plus, Server, Trash2 } from "lucide-react";
import {
  localHost,
  message,
  providerRequest,
  fetchProviderModels,
  type Host,
  type ProviderRequest,
} from "./api";
import {
  formatProviderScopeLabel,
  isScopeEnabledForHost,
  normalizeProviderScope,
} from "./providerScope";
import { SettingsPane } from "./SettingsPane";
import type {
  Provider,
  ProviderDraft,
  ProviderEnvironmentScope,
  ProviderProtocol,
  Response,
} from "./protocol";
import {
  Badge,
  Button,
  Card,
  CardList,
  Checkbox,
  ChoiceGroup,
  DataTable,
  EmptyState,
  Field,
  IconButton,
  ItemRow,
  NoticeBanner,
  Select,
  TextInput,
} from "./ui";

type Catalog = Extract<Response, { kind: "providers" }>;

export const protocols: Record<ProviderProtocol, string> = {
  anthropic_messages: "Anthropic Messages",
  openai_chat: "OpenAI Chat Completions",
  openai_responses: "OpenAI Responses",
};

const empty = (): ProviderDraft => ({
  id: null,
  name: "",
  protocol: "anthropic_messages",
  base_url: "",
  model: "",
  models: [],
  model_labels: {},
  models_1m: [],
  auth: "none",
  credential: null,
  environments: { mode: "all" },
});

function normalizeEnvironmentHosts(hosts?: Host[]): Host[] {
  const list = hosts ?? [];
  const hasLocal = list.some((host) => host.id === "local");
  return hasLocal ? list : [localHost, ...list];
}

export function ProviderSettings({
  active,
  hosts,
  onBusy,
  onClose,
  closeDisabled = false,
}: {
  active: boolean;
  hosts?: Host[];
  onBusy: (busy: boolean) => void;
  onClose?: () => void;
  closeDisabled?: boolean;
}) {
  const environmentHosts = normalizeEnvironmentHosts(hosts);
  const [catalog, setCatalog] = useState<Catalog>();
  const [draft, setDraft] = useState<ProviderDraft | null>(null);
  const [error, setError] = useState("");
  const baseline = useRef<string>("");
  const [notice, setNotice] = useState("");
  const dirty = !!draft && JSON.stringify(draft) !== baseline.current;
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState<string | null>(null);
  const generation = useRef(0);

  useEffect(() => {
    if (!active) {
      setBusy(false);
      return;
    }
    setError("");
    const current = ++generation.current;
    setBusy(true);
    void providerRequest({ method: "providers" })
      .then((result) => {
        if (result.kind !== "providers") throw new Error("Provider 响应不匹配");
        if (current === generation.current) setCatalog(result);
      })
      .catch((e) => {
        if (current === generation.current) setError(message(e));
      })
      .finally(() => {
        if (current === generation.current) setBusy(false);
      });
    return () => {
      generation.current++;
    };
  }, [active]);

  async function mutate(value: ProviderRequest) {
    const current = generation.current;
    setBusy(true);
    onBusy(true);
    setError("");
    try {
      const result = await providerRequest(value);
      if (result.kind !== "providers") throw new Error("Provider 响应不匹配");
      if (current === generation.current) {
        setCatalog(result);
        setDraft(null);
        setRemove(null);
        setNotice(
          value.method === "save_provider"
            ? "Provider 已保存；下次发送时生效。"
            : "Provider 已移除。",
        );
      }
    } catch (e) {
      if (current === generation.current) setError(message(e));
    } finally {
      onBusy(false);
      if (current === generation.current) setBusy(false);
    }
  }

  async function fetchModels() {
    if (!draft || busy) return;
    const current = generation.current;
    setBusy(true);
    onBusy(true);
    setError("");
    setNotice("");
    try {
      const models = await fetchProviderModels(draft);
      if (current !== generation.current) return;
      const ids = Array.from(
        new Set([
          ...draft.models.filter((id) => id.trim()),
          ...models.map((m) => m.id),
        ]),
      );
      if (ids.length > 256) throw new Error("模型配置最多支持 256 个模型");
      const labels = { ...draft.model_labels };
      for (const model of models)
        if (!labels[model.id]?.trim()) labels[model.id] = model.name;
      setDraft({ ...draft, models: ids, model_labels: labels });
      setNotice(
        models.length
          ? `已获取 ${models.length} 个模型，保存后生效。`
          : "后端未返回可用模型。",
      );
    } catch (e) {
      if (current === generation.current) setError(message(e));
    } finally {
      onBusy(false);
      if (current === generation.current) setBusy(false);
    }
  }

  function startAdd() {
    const next = empty();
    baseline.current = JSON.stringify(next);
    setDraft(next);
    setNotice("");
    setRemove(null);
    setError("");
  }

  function edit(p: Provider) {
    const next: ProviderDraft = {
      id: p.id,
      name: p.name,
      protocol: p.protocol,
      base_url: p.base_url,
      model: p.model,
      models: Array.from(new Set([p.model, ...p.models])),
      model_labels: p.model_labels ?? {},
      models_1m: p.models_1m ?? [],
      auth: p.auth,
      credential: null,
      environments: normalizeProviderScope(p.environments),
    };
    baseline.current = JSON.stringify(next);
    setDraft(next);
    setNotice("");
    setRemove(null);
    setError("");
  }

  if (draft) {
    return (
      <SettingsPane
        title="模型提供商"
        className="provider-settings"
        onClose={onClose}
        closeDisabled={closeDisabled || busy}
        subview={{
          parentTitle: "模型提供商",
          title: draft.id
            ? `编辑 ${draft.name || "Provider"}`
            : "添加 Provider",
          backDisabled: busy,
          onBack: () => {
            setDraft(null);
            setError("");
          },
          status: busy
            ? "正在保存…"
            : dirty
              ? "有未保存的修改 · 离开设置后保留"
              : draft.id
                ? "已保存"
                : "填写服务信息",
          footer: (
            <>
              <Button
                variant="subtle"
                size="md"
                disabled={busy}
                onClick={() => {
                  setDraft(null);
                  setError("");
                }}
              >
                取消
              </Button>
              <Button
                type="submit"
                form="provider-edit-form"
                variant="primary"
                size="md"
                busy={busy}
                disabled={!dirty || busy}
              >
                {busy ? "正在保存…" : "保存 Provider"}
              </Button>
            </>
          ),
        }}
      >
        {error && <NoticeBanner tone="danger">{error}</NoticeBanner>}
        {notice && <NoticeBanner tone="success">{notice}</NoticeBanner>}

        <Card>
          <form
            id="provider-edit-form"
            onSubmit={(e) => {
              e.preventDefault();
              const models = Array.from(
                new Set(draft.models.map((id) => id.trim()).filter(Boolean)),
              );
              if (!models.length) {
                setError("请至少添加一个模型");
                return;
              }
              if (dirty && !busy)
                void mutate({
                  method: "save_provider",
                  provider: {
                    ...draft,
                    models,
                    model: models.includes(draft.model)
                      ? draft.model
                      : models[0],
                    models_1m: Array.from(
                      new Set(
                        (draft.models_1m ?? [])
                          .map((id) => id.trim())
                          .filter(
                            (id) =>
                              models.includes(id) &&
                              !id.toLowerCase().endsWith("[1m]"),
                          ),
                      ),
                    ),
                    model_labels: Object.fromEntries(
                      Object.entries(draft.model_labels ?? {}).filter(
                        ([id, label]) => models.includes(id) && label?.trim(),
                      ),
                    ),
                    environments: normalizeProviderScope(draft.environments),
                  },
                });
            }}
          >
            <fieldset disabled={busy} className="settings-subview-form">
              <div className="settings-form-grid">
                <Field label="名称" htmlFor="provider-name">
                  <TextInput
                    id="provider-name"
                    autoFocus
                    required
                    maxLength={80}
                    placeholder="例如：团队模型服务"
                    value={draft.name}
                    onChange={(e) =>
                      setDraft({ ...draft, name: e.target.value })
                    }
                  />
                </Field>
                <Field label="接口协议">
                  <Select
                    label="接口协议"
                    size="lg"
                    value={draft.protocol}
                    options={Object.entries(protocols).map(
                      ([value, label]) => ({ value, label }),
                    )}
                    disabled={busy}
                    onChange={(value) =>
                      setDraft({
                        ...draft,
                        protocol: value as ProviderProtocol,
                        models_1m:
                          value === "anthropic_messages" ? draft.models_1m : [],
                        auth:
                          draft.auth === "none"
                            ? "none"
                            : value === "anthropic_messages"
                              ? "api_key"
                              : "bearer",
                      })
                    }
                  />
                </Field>
              </div>

              <Field label="Base URL" htmlFor="provider-base-url">
                <TextInput
                  id="provider-base-url"
                  type="url"
                  required
                  monospace
                  placeholder={
                    draft.protocol === "anthropic_messages"
                      ? "https://api.example.com"
                      : "https://api.example.com/v1"
                  }
                  value={draft.base_url}
                  onChange={(e) =>
                    setDraft({ ...draft, base_url: e.target.value })
                  }
                />
              </Field>

              <Field label="API Key" htmlFor="provider-api-key">
                <TextInput
                  id="provider-api-key"
                  type="password"
                  autoComplete="new-password"
                  spellCheck={false}
                  placeholder={
                    draft.id && draft.auth !== "none"
                      ? "已保存，留空保持不变"
                      : "留空则无需认证"
                  }
                  value={draft.credential ?? ""}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      credential: e.target.value || null,
                      auth: e.target.value
                        ? draft.id && draft.auth !== "none"
                          ? draft.auth
                          : draft.protocol === "anthropic_messages"
                            ? "api_key"
                            : "bearer"
                        : draft.id &&
                            JSON.parse(baseline.current).auth !== "none"
                          ? draft.auth
                          : "none",
                    })
                  }
                />
              </Field>

              {draft.id && draft.auth !== "none" && (
                <div>
                  <Button
                    variant="subtle"
                    size="sm"
                    onClick={() =>
                      setDraft({ ...draft, auth: "none", credential: null })
                    }
                  >
                    清除 API Key，改为无需认证
                  </Button>
                </div>
              )}

              <section
                className="provider-models-field"
                aria-label="模型配置"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <div className="provider-model-heading" style={{ margin: 0 }}>
                  <span className="ui-field-label">模型配置</span>
                  <Button
                    variant="subtle"
                    size="sm"
                    busy={busy}
                    disabled={busy || !draft.base_url.trim()}
                    onClick={() => void fetchModels()}
                  >
                    {busy ? "正在获取…" : "获取可用模型"}
                  </Button>
                </div>
                <DataTable className="provider-model-table">
                  <thead>
                    <tr>
                      <th>模型 ID</th>
                      <th>显示名称</th>
                      {draft.protocol === "anthropic_messages" && (
                        <th style={{ width: 108 }}>Claude Code</th>
                      )}
                      <th style={{ width: 44 }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {draft.models.map((model, index) => (
                      <tr key={index}>
                        <td>
                          <TextInput
                            size="sm"
                            monospace
                            aria-label={`模型 ID ${index + 1}`}
                            maxLength={256}
                            placeholder="服务端提供的完整模型 ID"
                            value={model}
                            onChange={(e) =>
                              setDraft({
                                ...draft,
                                models_1m: (draft.models_1m ?? []).map((id) =>
                                  id === model ? e.target.value : id,
                                ),
                                model_labels: {
                                  ...draft.model_labels,
                                  [e.target.value]:
                                    draft.model_labels?.[model] ?? "",
                                },
                                models: draft.models.map((value, i) =>
                                  i === index ? e.target.value : value,
                                ),
                              })
                            }
                          />
                        </td>
                        <td>
                          <TextInput
                            size="sm"
                            aria-label={`显示名称 ${index + 1}`}
                            maxLength={80}
                            placeholder="可选，默认显示模型 ID"
                            value={draft.model_labels?.[model] ?? ""}
                            onChange={(e) =>
                              setDraft({
                                ...draft,
                                model_labels: {
                                  ...draft.model_labels,
                                  [model]: e.target.value,
                                },
                              })
                            }
                          />
                        </td>
                        {draft.protocol === "anthropic_messages" && (
                          <td>
                            <Checkbox
                              ariaLabel={`模型 ${index + 1} 支持 1M 上下文`}
                              label="支持 1M"
                              checked={
                                model.toLowerCase().endsWith("[1m]") ||
                                (draft.models_1m ?? []).includes(model)
                              }
                              disabled={
                                !model.trim() ||
                                model.toLowerCase().endsWith("[1m]")
                              }
                              onChange={(checked) =>
                                setDraft({
                                  ...draft,
                                  models_1m: checked
                                    ? [...(draft.models_1m ?? []), model]
                                    : (draft.models_1m ?? []).filter(
                                        (id) => id !== model,
                                      ),
                                })
                              }
                            />
                          </td>
                        )}
                        <td>
                          <IconButton
                            label={`删除模型 ${index + 1}`}
                            size="sm"
                            variant="ghost"
                            intent="danger"
                            onClick={() =>
                              setDraft({
                                ...draft,
                                models: draft.models.filter(
                                  (_, i) => i !== index,
                                ),
                                models_1m: (draft.models_1m ?? []).filter(
                                  (id) =>
                                    id !== model ||
                                    draft.models.some(
                                      (value, i) => i !== index && value === id,
                                    ),
                                ),
                              })
                            }
                          >
                            <Trash2 size={14} />
                          </IconButton>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </DataTable>
                {draft.protocol === "anthropic_messages" && (
                  <p className="ui-field-hint" style={{ margin: 0 }}>
                    勾选声明模型支持 1M；使用 Claude Code
                    时，选择该模型将自动使用 1M 上下文（可在模型菜单切回
                    200K）。请以模型服务的实际能力为准。
                  </p>
                )}
                <div>
                  <Button
                    variant="subtle"
                    size="sm"
                    leading={<Plus size={14} />}
                    onClick={() =>
                      setDraft({ ...draft, models: [...draft.models, ""] })
                    }
                  >
                    添加模型
                  </Button>
                </div>
              </section>

              {(() => {
                const scope = normalizeProviderScope(draft.environments);
                const selectedIds =
                  scope.mode === "selected" ? scope.host_ids : [];
                const remoteEnabled =
                  scope.mode === "all" ||
                  selectedIds.some((id) => id !== "local");
                const removedBoundHosts = draft.id
                  ? Array.from(
                      new Set(
                        (catalog?.bindings ?? [])
                          .filter(
                            (b) =>
                              b.provider_id === draft.id &&
                              !isScopeEnabledForHost(
                                scope,
                                b.host_id ?? "local",
                              ),
                          )
                          .map((b) => {
                            const hid = b.host_id ?? "local";
                            if (hid === "local") return "本机";
                            return (
                              environmentHosts.find((h) => h.id === hid)
                                ?.name ?? hid
                            );
                          }),
                      ),
                    )
                  : [];
                const extraSelectedIds = selectedIds.filter(
                  (id) => !environmentHosts.some((h) => h.id === id),
                );
                const toggleHost = (hostId: string, checked: boolean) => {
                  const nextIds = checked
                    ? Array.from(new Set([...selectedIds, hostId])).sort()
                    : selectedIds.filter((id) => id !== hostId);
                  setDraft({
                    ...draft,
                    environments: { mode: "selected", host_ids: nextIds },
                  });
                };
                return (
                  <section
                    className="provider-environments-field"
                    aria-label="生效环境"
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 10,
                    }}
                  >
                    <Field label="生效环境">
                      <ChoiceGroup<"all" | "selected">
                        label="生效环境"
                        layout="inline"
                        value={scope.mode}
                        disabled={busy}
                        onChange={(nextMode) => {
                          const nextScope: ProviderEnvironmentScope =
                            nextMode === "all"
                              ? { mode: "all" }
                              : {
                                  mode: "selected",
                                  host_ids:
                                    scope.mode === "selected"
                                      ? scope.host_ids
                                      : environmentHosts
                                          .map((h) => h.id)
                                          .sort(),
                                };
                          setDraft({ ...draft, environments: nextScope });
                        }}
                        options={[
                          { value: "all", label: "全部环境" },
                          { value: "selected", label: "指定环境" },
                        ]}
                      />
                    </Field>
                    {scope.mode === "selected" && (
                      <div
                        role="group"
                        aria-label="选择生效环境"
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          gap: "8px 16px",
                          padding: "10px 12px",
                          borderRadius: "var(--radius-control)",
                          background: "var(--color-well)",
                          border: "1px solid var(--color-border-subtle)",
                        }}
                      >
                        {environmentHosts.map((host) => {
                          const label =
                            host.id === "local"
                              ? "本机"
                              : host.ssh
                                ? `${host.name} (${host.ssh})`
                                : host.name;
                          return (
                            <Checkbox
                              key={host.id}
                              label={label}
                              checked={selectedIds.includes(host.id)}
                              disabled={busy}
                              onChange={(checked) =>
                                toggleHost(host.id, checked)
                              }
                            />
                          );
                        })}
                        {extraSelectedIds.map((id) => (
                          <Checkbox
                            key={id}
                            label={id}
                            checked
                            disabled={busy}
                            onChange={(checked) => toggleHost(id, checked)}
                          />
                        ))}
                      </div>
                    )}
                    <p className="ui-field-hint" style={{ margin: 0 }}>
                      {remoteEnabled
                        ? "已生效的 SSH 主机连接时将自动同步此 Provider 凭据至该主机私有目录（0600），桌面端离线后定时任务与同主机对话仍可继续运行。"
                        : "仅在本机生效（或未启用任何环境），不会向任何 SSH 主机同步此 Provider 凭据。"}
                    </p>
                    {removedBoundHosts.length > 0 && (
                      <NoticeBanner tone="warning">
                        保存后将自动解除以下环境的默认 Agent 绑定：
                        {removedBoundHosts.join("、")}。
                      </NoticeBanner>
                    )}
                  </section>
                );
              })()}
            </fieldset>
          </form>
        </Card>
      </SettingsPane>
    );
  }

  return (
    <SettingsPane
      title="模型提供商"
      description="配置模型提供商服务，并在「智能体」中关联使用。"
      className="provider-settings"
      onClose={onClose}
      closeDisabled={closeDisabled || busy}
      actions={
        <Button
          variant="elevated"
          size="sm"
          leading={<Plus size={14} />}
          aria-label="添加 Provider"
          disabled={busy || !catalog}
          onClick={startAdd}
        >
          添加
        </Button>
      }
    >
      {error && <NoticeBanner tone="danger">{error}</NoticeBanner>}
      {notice && <NoticeBanner tone="success">{notice}</NoticeBanner>}
      {busy && !catalog && (
        <NoticeBanner tone="neutral">正在加载…</NoticeBanner>
      )}

      {catalog &&
        (catalog.providers.length === 0 ? (
          <EmptyState
            icon={<Server size={22} />}
            title="还没有 Provider"
            description="点击右上角「添加」配置一个模型服务开始使用。"
          />
        ) : (
          <CardList label="已配置的模型服务">
            {catalog.providers.map((p) => {
              const modelCount = new Set([p.model, ...p.models].filter(Boolean))
                .size;
              const scopeLabel = formatProviderScopeLabel(
                p.environments,
                environmentHosts,
              );
              return (
                <ItemRow
                  key={p.id}
                  title={p.name}
                  badge={
                    <>
                      <Badge>{`${modelCount} 个模型`}</Badge>
                      <Badge>{scopeLabel}</Badge>
                    </>
                  }
                  subtitle={
                    remove === p.id ? (
                      <span
                        role="status"
                        style={{ color: "var(--color-danger)" }}
                      >
                        删除后将解除所有 Agent 关联。
                      </span>
                    ) : (
                      `${protocols[p.protocol]} · ${p.model} · ${p.base_url}`
                    )
                  }
                  actions={
                    remove === p.id ? (
                      <>
                        <Button
                          variant="subtle"
                          size="sm"
                          disabled={busy}
                          onClick={() => setRemove(null)}
                        >
                          取消
                        </Button>
                        <Button
                          variant="danger"
                          size="sm"
                          disabled={busy}
                          onClick={() =>
                            void mutate({
                              method: "delete_provider",
                              id: p.id,
                            })
                          }
                        >
                          确认删除
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => edit(p)}
                        >
                          编辑
                        </Button>
                        <IconButton
                          label="删除"
                          variant="ghost"
                          intent="danger"
                          size="sm"
                          disabled={busy}
                          onClick={() => setRemove(p.id)}
                        >
                          <Trash2 size={14} />
                        </IconButton>
                      </>
                    )
                  }
                />
              );
            })}
          </CardList>
        ))}
    </SettingsPane>
  );
}
