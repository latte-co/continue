import { useEffect, useMemo, useRef, useState } from "react";
import { Bot, Pause, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import { message, providerRequest, request, type Host } from "./api";
import { isProviderEnabledForHost } from "./providerScope";
import type { HostedProject } from "./projectCatalog";
import type {
  AgentInfo,
  AssistantAutonomyMode,
  AssistantConfigInput,
  AssistantSummary,
  AssistantWorkerCredentialMode,
  Provider,
  ProviderProtocol,
} from "./protocol";
import { SettingsPane } from "./SettingsPane";
import {
  assistantStatusBadgeTone,
  assistantStatusLabel,
  resolveAssistantSignal,
  type AssistantsState,
  type HostedAssistantSummary,
} from "./useAssistants";
import { detectBrowserTimezone } from "./useSchedules";
import {
  Badge,
  Button,
  Card,
  CardList,
  Checkbox,
  EmptyState,
  Field,
  IconButton,
  ItemRow,
  NoticeBanner,
  Select,
  SettingRow,
  StatusSignal,
  Switch,
  TextArea,
  TextInput,
} from "./ui";

export interface AssistantDraftState {
  hostId: string;
  name: string;
  providerId: string;
  providerName: string;
  providerProtocol: ProviderProtocol;
  interactiveModel: string;
  defaultWorkerAgent: string;
  workerCredentialMode: AssistantWorkerCredentialMode;
  autonomyMode: AssistantAutonomyMode;
  projectIds: string[];
  allowGeneralWorkspace: boolean;
  initialInstructions: string;
}

export function createDefaultAssistantDraft(
  hostId: string,
  providers: Provider[],
  hostAgents: AgentInfo[],
  hostProjects: HostedProject[],
): AssistantDraftState {
  const scopedProviders = providers.filter((p) =>
    isProviderEnabledForHost(p, hostId),
  );
  const firstProvider = scopedProviders[0];
  const firstModel =
    firstProvider?.model ||
    firstProvider?.models[0] ||
    "claude-sonnet-4-5-20250929";
  const firstAgent =
    hostAgents.find((a) => a.available)?.id ?? hostAgents[0]?.id ?? "claude";
  return {
    hostId,
    name: "",
    providerId: firstProvider?.id ?? "",
    providerName: firstProvider?.name ?? "",
    providerProtocol: firstProvider?.protocol ?? "anthropic_messages",
    interactiveModel: firstModel,
    defaultWorkerAgent: firstAgent,
    workerCredentialMode: "cli",
    autonomyMode: "plan_confirm",
    projectIds: hostProjects.slice(0, 1).map((p) => p.id),
    allowGeneralWorkspace: true,
    initialInstructions: "",
  };
}

export function assistantSummaryToDraft(
  hostId: string,
  assistant: AssistantSummary,
): AssistantDraftState {
  return {
    hostId,
    name: assistant.name,
    providerId: assistant.provider_id,
    providerName: assistant.provider_name,
    providerProtocol: assistant.provider_protocol,
    interactiveModel: assistant.interactive_model,
    defaultWorkerAgent: assistant.default_worker_agent,
    workerCredentialMode: assistant.worker_credential_mode,
    autonomyMode: assistant.autonomy_mode,
    projectIds: [...assistant.authorized_project_ids],
    allowGeneralWorkspace: assistant.allow_general_workspace ?? false,
    initialInstructions: "",
  };
}

export function assistantConfigToDraft(
  hostId: string,
  config: AssistantConfigInput,
): AssistantDraftState {
  return {
    hostId,
    name: config.name,
    providerId: config.provider_id,
    providerName: config.provider_name,
    providerProtocol: config.provider_protocol,
    interactiveModel: config.interactive_model,
    defaultWorkerAgent: config.default_worker_agent,
    workerCredentialMode: config.worker_credential_mode,
    autonomyMode: config.autonomy_mode,
    projectIds: config.authorized_projects.map((p) => p.project_id),
    allowGeneralWorkspace: config.allow_general_workspace,
    initialInstructions: config.instructions_markdown ?? "",
  };
}

export function draftToConfigInput(
  draft: AssistantDraftState,
  providers: Provider[],
  isCreate: boolean,
  baseConfig?: AssistantConfigInput | null,
): AssistantConfigInput {
  const name = draft.name.trim();
  if (!name) throw new Error("请输入助理名称");
  if (!draft.providerId) {
    throw new Error("请先选择大脑模型提供商（HTTP API Provider）");
  }
  const matchedProvider = providers.find((p) => p.id === draft.providerId);
  const interactiveModel = draft.interactiveModel.trim();
  if (!interactiveModel) {
    throw new Error("请输入或选择大脑交互模型 ID");
  }
  if (!draft.defaultWorkerAgent.trim()) {
    throw new Error("请选择默认执行 Agent");
  }
  if (draft.projectIds.length === 0 && !draft.allowGeneralWorkspace) {
    throw new Error("请至少授权一个项目，或开启通用工作区任务权限");
  }
  const existingScopes = new Map(
    (baseConfig?.authorized_projects ?? []).map((scope) => [
      scope.project_id,
      scope,
    ]),
  );
  return {
    name,
    authorized_projects: draft.projectIds.map((pid) => {
      const prev = existingScopes.get(pid);
      return prev
        ? { ...prev }
        : {
            project_id: pid,
            auth_state: "valid",
            watch_git: "off",
            watch_doc_globs: [],
          };
    }),
    allow_general_workspace: draft.allowGeneralWorkspace,
    provider_id: draft.providerId,
    provider_name: matchedProvider?.name || draft.providerName || "Provider",
    provider_protocol: matchedProvider?.protocol ?? draft.providerProtocol,
    interactive_model: interactiveModel,
    ...(baseConfig?.patrol_model
      ? { patrol_model: baseConfig.patrol_model }
      : {}),
    ...(baseConfig?.effort ? { effort: baseConfig.effort } : {}),
    default_worker_agent: draft.defaultWorkerAgent,
    ...(baseConfig?.default_worker_permission_mode
      ? {
          default_worker_permission_mode:
            baseConfig.default_worker_permission_mode,
        }
      : {}),
    worker_credential_mode: draft.workerCredentialMode,
    autonomy_mode: draft.autonomyMode,
    budget_policy: baseConfig?.budget_policy ?? {
      max_autonomous_wakes_per_hour: 20,
      max_autonomous_tasks_per_day: 12,
    },
    ...(baseConfig?.patrol_schedule
      ? { patrol_schedule: baseConfig.patrol_schedule }
      : {}),
    timezone: baseConfig?.timezone || detectBrowserTimezone(),
    ...(baseConfig?.quiet_hours ? { quiet_hours: baseConfig.quiet_hours } : {}),
    ...(isCreate && draft.initialInstructions.trim()
      ? { instructions_markdown: draft.initialInstructions.trim() }
      : {}),
  };
}

export function AssistantEditorForm({
  mode,
  draft,
  onChange,
  editingAssistant,
  hosts,
  projects,
  providers,
  hostAgents,
  hostSupportsAssistants,
  busy = false,
  onOpenProviders,
  onReauthorizeProject,
}: {
  mode: "create" | "edit";
  draft: AssistantDraftState;
  onChange: (next: AssistantDraftState) => void;
  editingAssistant?: AssistantSummary | null;
  hosts: Host[];
  projects: HostedProject[];
  providers: Provider[];
  hostAgents: (hostId: string) => AgentInfo[];
  hostSupportsAssistants?: (hostId: string) => boolean;
  busy?: boolean;
  onOpenProviders?: () => void;
  onReauthorizeProject?: (projectId: string) => void;
}) {
  const scopedProviders = useMemo(
    () => providers.filter((p) => isProviderEnabledForHost(p, draft.hostId)),
    [providers, draft.hostId],
  );
  const selectedProvider = scopedProviders.find(
    (p) => p.id === draft.providerId,
  );
  const providerModels = useMemo(() => {
    if (!selectedProvider) return [];
    return Array.from(
      new Set(
        [selectedProvider.model, ...selectedProvider.models].filter((m) =>
          Boolean(m && m.trim()),
        ),
      ),
    );
  }, [selectedProvider]);

  const hostProjects = useMemo(
    () => projects.filter((p) => p.hostId === draft.hostId),
    [projects, draft.hostId],
  );

  const availableAgents = useMemo(() => {
    const list = hostAgents(draft.hostId);
    if (list.length > 0) return list;
    return [
      {
        id: "claude",
        name: "Claude Code",
        available: true,
        provider_protocols: ["anthropic_messages" as const],
      },
      {
        id: "codex",
        name: "Codex",
        available: true,
        provider_protocols: ["openai_responses" as const],
      },
    ];
  }, [hostAgents, draft.hostId]);

  const hostOptions = useMemo(() => {
    const eligible = hosts.filter(
      (h) =>
        hostSupportsAssistants === undefined || hostSupportsAssistants(h.id),
    );
    const list = eligible.length > 0 ? eligible : hosts;
    return list.map((h) => ({
      value: h.id,
      label: h.id === "local" ? "本机" : h.name,
    }));
  }, [hosts, hostSupportsAssistants]);

  const invalidatedSet = useMemo(
    () => new Set(editingAssistant?.invalidated_project_ids ?? []),
    [editingAssistant?.invalidated_project_ids],
  );

  const currentHostName =
    hosts.find((h) => h.id === draft.hostId)?.name ??
    (draft.hostId === "local" ? "本机" : draft.hostId);

  return (
    <div className="assistant-form-grid">
      {scopedProviders.length === 0 && (
        <NoticeBanner
          tone="warning"
          action={
            onOpenProviders ? (
              <Button size="xs" variant="subtle" onClick={onOpenProviders}>
                前往模型提供商
              </Button>
            ) : undefined
          }
        >
          <strong>当前环境尚未启用可用的模型提供商。</strong> 助理大脑通过直连
          HTTP API（Anthropic / OpenAI）运行，不会长驻占用 CLI
          进程，请先添加或为该环境启用一个提供商。
        </NoticeBanner>
      )}

      <Field
        label="驻留环境"
        hint={
          mode === "create"
            ? "助理记忆、授权项目路径与托管任务会话都驻留在该环境。"
            : "助理记忆与托管任务绑定在创建时的环境，不支持跨主机迁移。"
        }
      >
        {mode === "create" ? (
          <Select
            label="驻留环境"
            value={draft.hostId}
            disabled={busy}
            options={hostOptions}
            onChange={(nextHostId) => {
              const nextProjects = projects.filter(
                (p) => p.hostId === nextHostId,
              );
              const nextAgents = hostAgents(nextHostId);
              const nextScoped = providers.filter((p) =>
                isProviderEnabledForHost(p, nextHostId),
              );
              const keepCurrent = nextScoped.some(
                (p) => p.id === draft.providerId,
              );
              const fallbackProvider = keepCurrent ? undefined : nextScoped[0];
              onChange({
                ...draft,
                hostId: nextHostId,
                projectIds: nextProjects.slice(0, 1).map((p) => p.id),
                defaultWorkerAgent:
                  nextAgents.find((a) => a.available)?.id ??
                  nextAgents[0]?.id ??
                  draft.defaultWorkerAgent,
                ...(keepCurrent
                  ? {}
                  : {
                      providerId: fallbackProvider?.id ?? "",
                      providerName: fallbackProvider?.name ?? "",
                      providerProtocol:
                        fallbackProvider?.protocol ?? draft.providerProtocol,
                      interactiveModel:
                        fallbackProvider?.model ||
                        fallbackProvider?.models[0] ||
                        draft.interactiveModel,
                    }),
              });
            }}
          />
        ) : (
          <div>
            <Badge>{draft.hostId === "local" ? "本机" : currentHostName}</Badge>
          </div>
        )}
      </Field>

      <Field label="助理名称" hint="显示在侧边栏「助理」分组与托管任务横幅中。">
        <TextInput
          aria-label="助理名称"
          placeholder="例如：前端架构管家 / 远端构建助理"
          value={draft.name}
          disabled={busy}
          maxLength={80}
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
        />
      </Field>

      <Field
        label="大脑模型提供商"
        hint="负责理解目标、检查项目只读摘要、起草任务计划并汇总结果。"
      >
        <Select
          label="大脑模型提供商"
          value={draft.providerId}
          disabled={busy || scopedProviders.length === 0}
          placeholder="选择 HTTP API 提供商"
          options={scopedProviders.map((p) => ({
            value: p.id,
            label: `${p.name} (${p.protocol})`,
          }))}
          onChange={(nextProviderId) => {
            const nextProvider = scopedProviders.find(
              (p) => p.id === nextProviderId,
            );
            const nextModel =
              nextProvider?.model ||
              nextProvider?.models[0] ||
              draft.interactiveModel;
            onChange({
              ...draft,
              providerId: nextProviderId,
              providerName: nextProvider?.name ?? draft.providerName,
              providerProtocol:
                nextProvider?.protocol ?? draft.providerProtocol,
              interactiveModel: nextModel,
            });
          }}
        />
      </Field>

      <Field label="交互模型 ID">
        {providerModels.length > 1 ? (
          <Select
            label="交互模型 ID"
            value={draft.interactiveModel}
            disabled={busy}
            options={providerModels.map((m) => ({
              value: m,
              label: selectedProvider?.model_labels?.[m]
                ? `${selectedProvider.model_labels[m]} (${m})`
                : m,
            }))}
            onChange={(nextModel) =>
              onChange({ ...draft, interactiveModel: nextModel })
            }
          />
        ) : (
          <TextInput
            aria-label="交互模型 ID"
            placeholder="例如：claude-sonnet-4-5-20250929 / gpt-5"
            value={draft.interactiveModel}
            disabled={busy}
            onChange={(e) =>
              onChange({ ...draft, interactiveModel: e.target.value })
            }
          />
        )}
      </Field>

      <Field
        label="默认执行 Agent"
        hint="派发具体编码或命令任务时启动的 Worker CLI，任务完成后空闲自动回收。"
      >
        <Select
          label="默认执行 Agent"
          value={draft.defaultWorkerAgent}
          disabled={busy}
          options={availableAgents.map((a) => ({
            value: a.id,
            label: a.available ? a.name : `${a.name}（未检测到 CLI）`,
          }))}
          onChange={(nextAgent) =>
            onChange({ ...draft, defaultWorkerAgent: nextAgent })
          }
        />
      </Field>

      <Field label="执行凭据策略">
        <Select
          label="执行凭据策略"
          value={draft.workerCredentialMode}
          disabled={busy}
          options={[
            {
              value: "cli",
              label: "沿用主机 Agent CLI 登录态（推荐）",
            },
            {
              value: "shared_provider",
              label: "共享当前大脑 API 提供商凭据",
            },
          ]}
          onChange={(next) =>
            onChange({
              ...draft,
              workerCredentialMode: next as AssistantWorkerCredentialMode,
            })
          }
        />
      </Field>

      <Field
        label="自治模式"
        hint="V1 默认「计划先确认」，所有写操作任务均先生成计划卡片由你勾选批准。"
      >
        <Select
          label="自治模式"
          value={draft.autonomyMode}
          disabled={busy}
          options={[
            {
              value: "plan_confirm",
              label: "计划先确认（推荐）",
            },
            {
              value: "auto_dispatch",
              label: "自动派发（无需逐批确认计划）",
            },
            {
              value: "observe_only",
              label: "仅观察与汇报（禁止写任务）",
            },
          ]}
          onChange={(next) =>
            onChange({
              ...draft,
              autonomyMode: next as AssistantAutonomyMode,
            })
          }
        />
      </Field>

      <Field
        label="授权项目范围"
        hint="助理仅允许检视已勾选的项目目录，并在其中派发任务。"
      >
        {hostProjects.length === 0 ? (
          <div className="assistant-project-checklist">
            <span className="assistant-project-path">
              当前环境暂无已添加项目，可先开启下方「通用工作区任务」。
            </span>
          </div>
        ) : (
          <div className="assistant-project-checklist">
            {hostProjects.map((proj) => {
              const checked = draft.projectIds.includes(proj.id);
              const invalidated = invalidatedSet.has(proj.id);
              return (
                <div key={proj.id} className="assistant-project-check-row">
                  <Checkbox
                    checked={checked}
                    disabled={busy}
                    label={
                      <span>
                        <strong>{proj.name}</strong>{" "}
                        <span className="assistant-project-path">
                          {proj.path}
                        </span>
                      </span>
                    }
                    onChange={(nextChecked) => {
                      const nextIds = nextChecked
                        ? Array.from(new Set([...draft.projectIds, proj.id]))
                        : draft.projectIds.filter((id) => id !== proj.id);
                      onChange({ ...draft, projectIds: nextIds });
                    }}
                  />
                  {invalidated && onReauthorizeProject && (
                    <Button
                      size="xs"
                      variant="subtle"
                      disabled={busy}
                      leading={<RefreshCw size={12} />}
                      onClick={() => onReauthorizeProject(proj.id)}
                    >
                      重新授权路径
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Field>

      <Card>
        <SettingRow
          label="允许通用工作区任务"
          description="允许助理在不绑定特定仓库时，于环境托管通用工作区中创建临时任务。"
        >
          <Switch
            label="允许通用工作区任务"
            checked={draft.allowGeneralWorkspace}
            disabled={busy}
            onChange={(next) =>
              onChange({ ...draft, allowGeneralWorkspace: next })
            }
          />
        </SettingRow>
      </Card>

      {mode === "create" && (
        <Field
          label="初始行为指令（可选）"
          hint="写入 INSTRUCTIONS.md（仅你可修改，助理只读遵守）。"
        >
          <TextArea
            aria-label="初始行为指令"
            rows={4}
            placeholder="例如：管理此环境下的前端与 Rust 服务，修改前先对比测试影响，按仓库拆分任务。"
            value={draft.initialInstructions}
            disabled={busy}
            onChange={(e) =>
              onChange({ ...draft, initialInstructions: e.target.value })
            }
          />
        </Field>
      )}
    </div>
  );
}

export function AssistantSettings({
  active,
  hosts,
  projects,
  hostAgents,
  isHostConnected,
  hostSupportsAssistants,
  assistants,
  onBusy,
  onClose,
  closeDisabled = false,
  onOpenProviders,
  onSelectAssistant,
}: {
  active: boolean;
  hosts: Host[];
  projects: HostedProject[];
  hostAgents: (hostId: string) => AgentInfo[];
  isHostConnected?: (hostId: string) => boolean;
  hostSupportsAssistants?: (hostId: string) => boolean;
  assistants?: AssistantsState;
  onBusy: (busy: boolean) => void;
  onClose?: () => void;
  closeDisabled?: boolean;
  onOpenProviders?: () => void;
  onSelectAssistant?: (hostId: string, assistantId: string) => void;
}) {
  const [providers, setProviders] = useState<Provider[]>([]);
  const [subview, setSubview] = useState<
    | { mode: "create"; draft: AssistantDraftState }
    | {
        mode: "edit";
        assistant: HostedAssistantSummary;
        baseConfig: AssistantConfigInput | null;
        loadingDetail: boolean;
        draft: AssistantDraftState;
      }
    | null
  >(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const genRef = useRef(0);
  const editLoadGenRef = useRef(0);

  useEffect(() => {
    return () => {
      genRef.current += 1;
      editLoadGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!active) {
      setBusy(false);
      return;
    }
    const gen = ++genRef.current;
    setError("");
    void providerRequest({ method: "providers" })
      .then((res) => {
        if (gen !== genRef.current) return;
        if (res.kind === "providers") {
          setProviders(res.providers);
          const first = res.providers[0];
          if (first) {
            setSubview((prev) => {
              if (!prev || prev.mode !== "create" || prev.draft.providerId) {
                return prev;
              }
              return {
                ...prev,
                draft: {
                  ...prev.draft,
                  providerId: first.id,
                  providerName: first.name,
                  providerProtocol: first.protocol,
                  interactiveModel:
                    first.model ||
                    first.models[0] ||
                    prev.draft.interactiveModel,
                },
              };
            });
          }
        }
      })
      .catch((err) => {
        if (gen === genRef.current) setError(message(err));
      });
    return () => {
      genRef.current++;
    };
  }, [active]);

  const startCreate = () => {
    const defaultHost =
      hosts.find(
        (h) =>
          (isHostConnected?.(h.id) ?? true) &&
          (hostSupportsAssistants?.(h.id) ?? true),
      )?.id ??
      hosts[0]?.id ??
      "local";
    setError("");
    setNotice("");
    setSubview({
      mode: "create",
      draft: createDefaultAssistantDraft(
        defaultHost,
        providers,
        hostAgents(defaultHost),
        projects.filter((p) => p.hostId === defaultHost),
      ),
    });
  };

  const startEdit = (item: HostedAssistantSummary) => {
    const loadGen = ++editLoadGenRef.current;
    setError("");
    setNotice("");
    setSubview({
      mode: "edit",
      assistant: item,
      baseConfig: null,
      loadingDetail: true,
      draft: assistantSummaryToDraft(item.hostId, item),
    });
    void request(item.hostId, {
      method: "get_assistant",
      assistant_id: item.id,
    })
      .then((resp) => {
        if (loadGen !== editLoadGenRef.current) return;
        if (resp.kind === "assistant_detail") {
          setSubview((prev) => {
            if (
              !prev ||
              prev.mode !== "edit" ||
              prev.assistant.hostId !== item.hostId ||
              prev.assistant.id !== item.id
            ) {
              return prev;
            }
            return {
              ...prev,
              assistant: { ...prev.assistant, ...resp.detail.summary },
              baseConfig: resp.detail.config,
              loadingDetail: false,
              draft: assistantConfigToDraft(item.hostId, resp.detail.config),
            };
          });
        } else {
          setSubview((prev) =>
            prev && prev.mode === "edit"
              ? { ...prev, loadingDetail: false }
              : prev,
          );
        }
      })
      .catch((err) => {
        if (loadGen !== editLoadGenRef.current) return;
        setError(message(err));
        setSubview(null);
      });
  };

  const handleSave = async () => {
    if (
      !subview ||
      !assistants ||
      busy ||
      (subview.mode === "edit" && subview.loadingDetail)
    ) {
      return;
    }
    setError("");
    setNotice("");
    let input: AssistantConfigInput;
    try {
      input = draftToConfigInput(
        subview.draft,
        providers,
        subview.mode === "create",
        subview.mode === "edit" ? subview.baseConfig : null,
      );
    } catch (err) {
      setError(message(err));
      return;
    }
    setBusy(true);
    onBusy(true);
    try {
      if (subview.mode === "create") {
        await assistants.createAssistant(subview.draft.hostId, input);
        setNotice("助理已创建。");
      } else {
        await assistants.updateAssistant(
          subview.assistant.hostId,
          subview.assistant.id,
          input,
        );
        setNotice("助理配置已更新。");
      }
      setSubview(null);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
      onBusy(false);
    }
  };

  const allAssistants = assistants?.allAssistants ?? [];

  return (
    <SettingsPane
      title="助理"
      description="按环境驻留的任务协调管家，空闲零进程开销，按计划派发并跟踪多个 Worker 会话。"
      onClose={onClose}
      closeDisabled={closeDisabled || busy}
      actions={
        !subview ? (
          <Button
            variant="elevated"
            size="sm"
            leading={<Plus size={14} />}
            disabled={busy || !assistants}
            onClick={startCreate}
          >
            新建助理
          </Button>
        ) : undefined
      }
      subview={
        subview
          ? {
              parentTitle: "助理",
              title:
                subview.mode === "create"
                  ? "新建助理"
                  : `编辑「${subview.assistant.name}」`,
              onBack: () => {
                if (!busy) {
                  editLoadGenRef.current++;
                  setError("");
                  setSubview(null);
                }
              },
              backDisabled: busy,
              footer: (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      editLoadGenRef.current++;
                      setError("");
                      setSubview(null);
                    }}
                  >
                    取消
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    busy={
                      busy || (subview.mode === "edit" && subview.loadingDetail)
                    }
                    disabled={subview.mode === "edit" && subview.loadingDetail}
                    onClick={() => void handleSave()}
                  >
                    {subview.mode === "create" ? "创建助理" : "保存配置"}
                  </Button>
                </>
              ),
            }
          : undefined
      }
    >
      {error && <NoticeBanner tone="danger">{error}</NoticeBanner>}
      {notice && !subview && (
        <NoticeBanner tone="success">{notice}</NoticeBanner>
      )}

      {subview ? (
        <AssistantEditorForm
          mode={subview.mode}
          draft={subview.draft}
          editingAssistant={
            subview.mode === "edit" ? subview.assistant : undefined
          }
          onChange={(nextDraft) => setSubview({ ...subview, draft: nextDraft })}
          hosts={hosts}
          projects={projects}
          providers={providers}
          hostAgents={hostAgents}
          hostSupportsAssistants={hostSupportsAssistants}
          busy={busy || (subview.mode === "edit" && subview.loadingDetail)}
          onOpenProviders={onOpenProviders}
          onReauthorizeProject={
            subview.mode === "edit" && assistants
              ? (projectId) => {
                  void assistants
                    .reauthorizeProject(
                      subview.assistant.hostId,
                      subview.assistant.id,
                      projectId,
                    )
                    .then((detail) => {
                      setSubview({
                        ...subview,
                        assistant: {
                          ...subview.assistant,
                          ...detail.summary,
                        },
                        baseConfig: detail.config,
                      });
                      setNotice("已重新确认项目当前路径授权。");
                    })
                    .catch((err) => setError(message(err)));
                }
              : undefined
          }
        />
      ) : allAssistants.length === 0 ? (
        <EmptyState
          icon={<Bot size={22} />}
          title="尚未创建助理"
          description="为本机或 SSH 环境创建一个常驻助理，统一拆解目标、确认任务计划并汇总多个会话进展。"
          action={
            assistants ? (
              <Button
                variant="primary"
                size="sm"
                leading={<Plus size={14} />}
                onClick={startCreate}
              >
                新建助理
              </Button>
            ) : undefined
          }
        />
      ) : (
        <CardList>
          {allAssistants.map((item) => {
            const hostConnected = isHostConnected?.(item.hostId) ?? true;
            const sig = resolveAssistantSignal(item, hostConnected);
            const isDeleting = confirmDeleteId === `${item.hostId}:${item.id}`;
            const isPaused = item.status === "paused";
            return (
              <ItemRow
                key={`${item.hostId}:${item.id}`}
                icon={
                  sig?.kind === "signal" ? (
                    <StatusSignal status={sig.status} title={sig.label} />
                  ) : (
                    <Bot size={16} />
                  )
                }
                title={item.name}
                badge={
                  <>
                    <Badge>{item.hostName}</Badge>
                    <Badge tone={assistantStatusBadgeTone(item.status)}>
                      {assistantStatusLabel(item.status)}
                    </Badge>
                  </>
                }
                subtitle={`${item.provider_name} (${item.interactive_model}) · 默认 ${item.default_worker_agent} · 已授权 ${item.authorized_project_ids.length} 个项目`}
                actions={
                  isDeleting ? (
                    <>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        取消
                      </Button>
                      <Button
                        size="xs"
                        variant="danger"
                        intent="danger"
                        busy={busy}
                        onClick={() => {
                          if (!assistants) return;
                          setBusy(true);
                          onBusy(true);
                          void assistants
                            .deleteAssistant(item.hostId, item.id)
                            .then(() => {
                              setConfirmDeleteId(null);
                              setNotice(`已移除助理「${item.name}」。`);
                            })
                            .catch((err) => setError(message(err)))
                            .finally(() => {
                              setBusy(false);
                              onBusy(false);
                            });
                        }}
                      >
                        确认移除
                      </Button>
                    </>
                  ) : (
                    <>
                      {onSelectAssistant && (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => {
                            onSelectAssistant(item.hostId, item.id);
                            onClose?.();
                          }}
                        >
                          打开对话
                        </Button>
                      )}
                      <Button
                        size="xs"
                        variant="subtle"
                        disabled={busy}
                        onClick={() => startEdit(item)}
                      >
                        编辑
                      </Button>
                      <IconButton
                        size="sm"
                        label={isPaused ? "恢复助理" : "暂停助理"}
                        title={isPaused ? "恢复助理" : "暂停助理"}
                        disabled={busy || !assistants}
                        onClick={() => {
                          if (!assistants) return;
                          void assistants
                            .setPaused(item.hostId, item.id, !isPaused)
                            .catch((err) => setError(message(err)));
                        }}
                      >
                        {isPaused ? <Play size={14} /> : <Pause size={14} />}
                      </IconButton>
                      <IconButton
                        size="sm"
                        label={`移除 ${item.name}`}
                        title="移除助理"
                        disabled={busy}
                        onClick={() =>
                          setConfirmDeleteId(`${item.hostId}:${item.id}`)
                        }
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
      )}
    </SettingsPane>
  );
}
