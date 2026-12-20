// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "./api";
import { AppearanceProvider } from "./AppearanceProvider";
import { AssistantSettings } from "./AssistantSettings";
import { AssistantStage, ManagedTaskCard } from "./AssistantStage";
import type {
  AssistantConfigInput,
  AssistantDetailPayload,
  AssistantSummary,
  ManagedTaskRecord,
  Provider,
} from "./protocol";
import {
  isManagedWorkspaceProjectId,
  isManagedWorkspaceSession,
} from "./sessionNavigation";
import {
  attributionStateLabel,
  resolveAssistantSignal,
  type AssistantsState,
} from "./useAssistants";

beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeAssistantSummary(
  overrides: Partial<AssistantSummary> = {},
): AssistantSummary {
  return {
    id: "asst-1",
    name: "前端架构管家",
    status: "armed_idle",
    lease_state: "unprovisioned",
    lease_epoch: 0,
    autonomy_mode: "plan_confirm",
    provider_id: "prov-1",
    provider_name: "Anthropic Official",
    provider_protocol: "anthropic_messages",
    interactive_model: "claude-sonnet-4-5-20250929",
    default_worker_agent: "claude",
    worker_credential_mode: "cli",
    allow_general_workspace: true,
    authorized_project_ids: ["p1"],
    invalidated_project_ids: [],
    running_task_count: 0,
    queued_task_count: 0,
    waiting_decision_count: 0,
    unread: false,
    created_at: 1700000000,
    updated_at: 1700000000,
    ...overrides,
  };
}

function makeAssistantConfig(): AssistantConfigInput {
  return {
    name: "前端架构管家",
    authorized_projects: [
      {
        project_id: "p1",
        auth_state: "valid",
        watch_git: "off",
        watch_doc_globs: [],
      },
    ],
    allow_general_workspace: true,
    provider_id: "prov-1",
    provider_name: "Anthropic Official",
    provider_protocol: "anthropic_messages",
    interactive_model: "claude-sonnet-4-5-20250929",
    default_worker_agent: "claude",
    worker_credential_mode: "cli",
    autonomy_mode: "plan_confirm",
    budget_policy: {
      max_autonomous_wakes_per_hour: 20,
      max_autonomous_tasks_per_day: 12,
    },
    timezone: "Asia/Shanghai",
  };
}

function makeDetail(
  overrides: Partial<AssistantDetailPayload> = {},
): AssistantDetailPayload {
  return {
    summary: makeAssistantSummary(),
    config: makeAssistantConfig(),
    active_tasks: [],
    pending_decisions: [],
    total_task_count: 0,
    memory_workspace_path: "/tmp/ws-assistant-1",
    memory_files: ["INSTRUCTIONS.md", "MEMORY.md"],
    ...overrides,
  };
}

function makeManagedTask(
  overrides: Partial<ManagedTaskRecord> = {},
): ManagedTaskRecord {
  return {
    session_id: "sess-worker-1",
    assistant_id: "asst-1",
    project_id: "p1",
    project_name: "continue",
    agent: "claude",
    title: "重构按钮组件并补齐测试",
    done_when: "测试全部通过",
    status: "accepted",
    stewardship_mode: "assistant_managed",
    stewardship_epoch: 1,
    acceptance_round: 0,
    max_acceptance_rounds: 2,
    attribution_state: "isolated_root",
    changed_files: 2,
    added_lines: 34,
    removed_lines: 8,
    last_verdict: "已完成 Button.tsx 重构与测试。",
    created_at: 1700000000,
    updated_at: 1700000050,
    ...overrides,
  };
}

function makeAssistantsState(
  list: AssistantSummary[] = [makeAssistantSummary()],
): AssistantsState {
  const hosted = list.map((a) => ({
    ...a,
    hostId: "local",
    hostName: "本机",
    hostIsRemote: false,
  }));
  return {
    allAssistants: hosted,
    assistantsByHost: { local: list },
    loadingByHost: {},
    errorsByHost: {},
    refreshHost: vi.fn(async () => undefined),
    refreshAll: vi.fn(async () => undefined),
    createAssistant: vi.fn(async (_h, input) =>
      makeDetail({ summary: makeAssistantSummary({ name: input.name }) }),
    ),
    updateAssistant: vi.fn(async (_h, _id, input) =>
      makeDetail({ summary: makeAssistantSummary({ name: input.name }) }),
    ),
    deleteAssistant: vi.fn(async () => undefined),
    setPaused: vi.fn(async (_h, _id, paused) =>
      makeDetail({
        summary: makeAssistantSummary({
          status: paused ? "paused" : "armed_idle",
        }),
      }),
    ),
    wakeNow: vi.fn(async () => undefined),
    markUnread: vi.fn(async () => undefined),
    reauthorizeProject: vi.fn(async () =>
      makeDetail({
        summary: makeAssistantSummary({ invalidated_project_ids: [] }),
      }),
    ),
    adoptSession: vi.fn(async () => ({
      id: "sess-worker-1",
      project_id: "p1",
      title: "Worker",
      custom_title: false,
      title_requested: false,
      agent: "claude",
      native_id: null,
      model: null,
      effort: null,
      permission_mode: null,
      status: "completed" as const,
      unread: false,
      pinned_at: null,
      archived: false,
      created_at: 1700000000,
    })),
    setStewardship: vi.fn(async () => ({
      id: "sess-worker-1",
      project_id: "p1",
      title: "Worker",
      custom_title: false,
      title_requested: false,
      agent: "claude",
      native_id: null,
      model: null,
      effort: null,
      permission_mode: null,
      status: "completed" as const,
      unread: false,
      pinned_at: null,
      archived: false,
      created_at: 1700000000,
    })),
  };
}

describe("Assistant navigation & signal priority", () => {
  it("recognizes ws-assistant: managed workspaces", () => {
    expect(isManagedWorkspaceProjectId("ws-assistant:asst-1")).toBe(true);
    expect(
      isManagedWorkspaceSession({
        id: "s1",
        project_id: "ws-assistant:asst-1",
        workspace_kind: "assistant",
        title: "Scratch",
        custom_title: false,
        title_requested: false,
        agent: "claude",
        native_id: null,
        model: null,
        effort: null,
        permission_mode: null,
        status: "ready",
        unread: false,
        pinned_at: null,
        archived: false,
        created_at: 1,
      }),
    ).toBe(true);
  });

  it("enforces strict single-signal priority: waiting > failed > unknown > running > background > unread > silence", () => {
    expect(
      resolveAssistantSignal(
        makeAssistantSummary({
          status: "waiting_decision",
          lease_state: "auth_failed",
          unread: true,
        }),
        false,
      ),
    ).toEqual({
      kind: "signal",
      status: "waiting",
      label: "等待用户确认计划",
    });

    expect(
      resolveAssistantSignal(
        makeAssistantSummary({
          invalidated_project_ids: ["p1"],
          running_task_count: 2,
          unread: true,
        }),
        true,
      ),
    ).toEqual({
      kind: "signal",
      status: "failed",
      label: "授权项目路径已变更，需重新确认",
    });

    expect(
      resolveAssistantSignal(
        makeAssistantSummary({ status: "waking", unread: true }),
        false,
      ),
    ).toEqual({
      kind: "signal",
      status: "unknown",
      label: "主机连接已断开，远端状态待确认",
    });

    expect(
      resolveAssistantSignal(
        makeAssistantSummary({
          status: "armed_idle",
          running_task_count: 2,
          queued_task_count: 1,
          unread: true,
        }),
        true,
      ),
    ).toEqual({
      kind: "signal",
      status: "background",
      label: "3 个托管任务执行中",
    });

    expect(
      resolveAssistantSignal(makeAssistantSummary({ unread: true }), true),
    ).toEqual({
      kind: "unread",
      label: "有未读的助理进展",
    });
    expect(
      resolveAssistantSignal(makeAssistantSummary({ unread: false }), true),
    ).toBeNull();
  });
});

describe("ManagedTaskCard & TaskPlanApprovalCard", () => {
  it("renders ManagedTaskCard with diff stats, warning badges for incomplete attribution, and navigation callbacks", () => {
    const onOpenSession = vi.fn();
    const onInspectChanges = vi.fn();
    render(
      <AppearanceProvider>
        <ManagedTaskCard
          task={makeManagedTask({
            attribution_state: "shared_or_incomplete",
            stewardship_mode: "human_takeover",
          })}
          projectName="continue"
          onOpenSession={onOpenSession}
          onInspectChanges={onInspectChanges}
        />
      </AppearanceProvider>,
    );

    expect(screen.getByText("重构按钮组件并补齐测试")).toBeTruthy();
    expect(screen.getByText("已人工接管")).toBeTruthy();
    expect(
      screen.getByText(attributionStateLabel("shared_or_incomplete")!),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "查看会话变更" }));
    expect(onInspectChanges).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /进入任务会话/ }));
    expect(onOpenSession).toHaveBeenCalledTimes(1);
  });

  it("renders pending TaskPlan in AssistantStage and dispatches DecideAssistantPlan with pre-allocated session UUIDs", async () => {
    const detail = makeDetail({
      summary: makeAssistantSummary({
        status: "waiting_decision",
        waiting_decision_count: 1,
      }),
      pending_decisions: [
        {
          kind: "task_plan",
          decision_id: "dec-plan-1",
          title: "拆分前后端重构任务",
          items: [
            {
              item_id: "step-1",
              title: "更新协议层字段",
              project_id: "p1",
              agent: "claude",
              goal_prompt: "修改 crates/continue-protocol",
              done_when: "编译通过",
            },
            {
              item_id: "step-2",
              title: "更新桌面侧栏组件",
              project_id: "p1",
              agent: "claude",
              goal_prompt: "修改 apps/desktop/src/Sidebar.tsx",
              done_when: "单测通过",
              depends_on_item_id: "step-1",
            },
          ],
        },
      ],
    });

    const providers: Provider[] = [
      {
        id: "prov-1",
        name: "Anthropic Official",
        protocol: "anthropic_messages",
        base_url: "https://api.anthropic.com",
        model: "claude-sonnet-4-5-20250929",
        models: ["claude-sonnet-4-5-20250929"],
        model_labels: {},
        models_1m: [],
        auth: "api_key",
        has_credential: true,
        revision: "rev-1",
      },
    ];
    vi.spyOn(api, "providerRequest").mockResolvedValue({
      kind: "providers",
      providers,
      bindings: [],
    });

    const requestSpy = vi
      .spyOn(api, "request")
      .mockImplementation(async (_hostId, req) => {
        if (req.method === "get_assistant") {
          return { kind: "assistant_detail", detail };
        }
        if (req.method === "assistant_history") {
          return {
            kind: "assistant_events",
            summary: detail.summary,
            events: [
              {
                seq: 1,
                assistant_id: "asst-1",
                segment_id: "seg-1",
                at: 1700000005,
                event: {
                  kind: "user_message",
                  request_id: "r1",
                  text: "帮我拆解重构计划",
                },
              },
            ],
            has_more: false,
          };
        }
        if (req.method === "decide_assistant_plan") {
          return {
            kind: "assistant_detail",
            detail: {
              ...detail,
              summary: { ...detail.summary, status: "armed_idle" },
              pending_decisions: [],
            },
          };
        }
        if (req.method === "poll_assistant_sync") {
          await new Promise((r) => setTimeout(r, 50));
          return {
            kind: "assistant_events",
            summary: detail.summary,
            events: [],
            has_more: false,
          };
        }
        return { kind: "ok" };
      });

    render(
      <AppearanceProvider>
        <AssistantStage
          selection={{ mode: "view", hostId: "local", assistantId: "asst-1" }}
          hosts={[{ id: "local", name: "本机", ssh: null, server_path: null }]}
          projects={[
            {
              id: "p1",
              name: "continue",
              path: "/workspace/continue",
              hostId: "local",
            },
          ]}
          hostAgents={() => [
            {
              id: "claude",
              name: "Claude Code",
              detail: "2.0",
              available: true,
              provider_protocols: ["anthropic_messages"],
            },
          ]}
          assistants={makeAssistantsState([detail.summary])}
          workspaceVisible
          onToggleWorkspace={vi.fn()}
          onInspectWorkspaceTab={vi.fn()}
          onSelectAssistant={vi.fn()}
          onCancelCreate={vi.fn()}
          onOpenWorkerSession={vi.fn()}
          onOpenProviderSettings={vi.fn()}
        />
      </AppearanceProvider>,
    );

    await waitFor(() =>
      expect(screen.getByText("拆分前后端重构任务")).toBeTruthy(),
    );
    expect(screen.getByText(/#1 更新协议层字段/)).toBeTruthy();
    expect(screen.getByText(/#2 更新桌面侧栏组件/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "批准并派发 (2)" }));

    await waitFor(() => {
      const decideCall = requestSpy.mock.calls.find(
        ([, r]) => r.method === "decide_assistant_plan",
      );
      expect(decideCall).toBeTruthy();
      const payload = decideCall![1];
      if (payload.method === "decide_assistant_plan") {
        expect(payload.approved).toBe(true);
        expect(payload.approved_launches).toHaveLength(2);
        expect(payload.approved_launches[0].item_id).toBe("step-1");
        expect(payload.approved_launches[1].item_id).toBe("step-2");
      }
    });
  });
});

describe("AssistantSettings in-place drill-down", () => {
  it("lists configured assistants and drills into create subview without modal stacking", async () => {
    vi.spyOn(api, "providerRequest").mockResolvedValue({
      kind: "providers",
      providers: [
        {
          id: "prov-1",
          name: "Anthropic",
          protocol: "anthropic_messages",
          base_url: "https://api.anthropic.com",
          model: "claude-sonnet-4-5-20250929",
          models: ["claude-sonnet-4-5-20250929"],
          model_labels: {},
          models_1m: [],
          auth: "api_key",
          has_credential: true,
          revision: "rev-1",
        },
      ],
      bindings: [],
    });

    const assistants = makeAssistantsState();
    render(
      <AppearanceProvider>
        <AssistantSettings
          active
          hosts={[{ id: "local", name: "本机", ssh: null, server_path: null }]}
          projects={[
            {
              id: "p1",
              name: "continue",
              path: "/workspace/continue",
              hostId: "local",
            },
          ]}
          hostAgents={() => [
            {
              id: "claude",
              name: "Claude Code",
              detail: "2.0",
              available: true,
              provider_protocols: ["anthropic_messages"],
            },
          ]}
          assistants={assistants}
          onBusy={vi.fn()}
        />
      </AppearanceProvider>,
    );

    expect(screen.getByText("前端架构管家")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "新建助理" }));
    await waitFor(() => expect(screen.getByLabelText("助理名称")).toBeTruthy());

    fireEvent.change(screen.getByLabelText("助理名称"), {
      target: { value: "后端巡检管家" },
    });
    fireEvent.click(screen.getByRole("button", { name: "创建助理" }));

    await waitFor(() =>
      expect(assistants.createAssistant).toHaveBeenCalledTimes(1),
    );
  });

  it("preserves allow_general_workspace=false and full AssistantDetail.config fields when renaming an assistant", async () => {
    vi.spyOn(api, "providerRequest").mockResolvedValue({
      kind: "providers",
      providers: [
        {
          id: "prov-1",
          name: "Anthropic",
          protocol: "anthropic_messages",
          base_url: "https://api.anthropic.com",
          model: "claude-sonnet-4-5-20250929",
          models: ["claude-sonnet-4-5-20250929"],
          model_labels: {},
          models_1m: [],
          auth: "api_key",
          has_credential: true,
          revision: "rev-1",
        },
      ],
      bindings: [],
    });

    const restrictedSummary = makeAssistantSummary({
      id: "asst-restricted",
      name: "严格受限管家",
      allow_general_workspace: false,
      authorized_project_ids: ["p1"],
    });
    const restrictedDetail = makeDetail({
      summary: restrictedSummary,
      config: {
        ...makeAssistantConfig(),
        name: "严格受限管家",
        allow_general_workspace: false,
        patrol_model: "claude-haiku-4-5",
        timezone: "UTC",
        authorized_projects: [
          {
            project_id: "p1",
            auth_state: "valid",
            watch_git: "ambient",
            watch_doc_globs: ["docs/**/*.md"],
          },
        ],
      },
    });
    vi.spyOn(api, "request").mockImplementation(async (_hostId, req) => {
      if (
        req.method === "get_assistant" &&
        req.assistant_id === "asst-restricted"
      ) {
        return { kind: "assistant_detail", detail: restrictedDetail };
      }
      return { kind: "ok" };
    });

    const assistants = makeAssistantsState([restrictedSummary]);
    render(
      <AppearanceProvider>
        <AssistantSettings
          active
          hosts={[{ id: "local", name: "本机", ssh: null, server_path: null }]}
          projects={[
            {
              id: "p1",
              name: "continue",
              path: "/workspace/continue",
              hostId: "local",
            },
          ]}
          hostAgents={() => [
            {
              id: "claude",
              name: "Claude Code",
              detail: "2.0",
              available: true,
              provider_protocols: ["anthropic_messages"],
            },
          ]}
          assistants={assistants}
          onBusy={vi.fn()}
        />
      </AppearanceProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    await waitFor(() =>
      expect(
        (screen.getByLabelText("助理名称") as HTMLInputElement).disabled,
      ).toBe(false),
    );

    const generalSwitch = screen.getByRole("switch", {
      name: "允许通用工作区任务",
    });
    expect(generalSwitch.getAttribute("aria-checked")).toBe("false");

    fireEvent.change(screen.getByLabelText("助理名称"), {
      target: { value: "严格受限管家 v2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));

    await waitFor(() =>
      expect(assistants.updateAssistant).toHaveBeenCalledTimes(1),
    );
    const [, updatedId, savedInput] = (
      assistants.updateAssistant as ReturnType<typeof vi.fn>
    ).mock.calls[0];
    expect(updatedId).toBe("asst-restricted");
    expect(savedInput.name).toBe("严格受限管家 v2");
    expect(savedInput.allow_general_workspace).toBe(false);
    expect(savedInput.patrol_model).toBe("claude-haiku-4-5");
    expect(savedInput.timezone).toBe("UTC");
    expect(savedInput.authorized_projects[0].watch_git).toBe("ambient");
    expect(savedInput.authorized_projects[0].watch_doc_globs).toEqual([
      "docs/**/*.md",
    ]);
  });

  it("isolates AssistantStage composer/messages across (hostId, assistantId) switches and discards late responses", async () => {
    vi.spyOn(api, "providerRequest").mockResolvedValue({
      kind: "providers",
      providers: [],
      bindings: [],
    });

    const summaryA = makeAssistantSummary({ id: "asst-a", name: "本地助理 A" });
    const detailA = makeDetail({
      summary: summaryA,
      config: { ...makeAssistantConfig(), name: "本地助理 A" },
    });
    const summaryB = makeAssistantSummary({ id: "asst-b", name: "远端助理 B" });
    const detailB = makeDetail({
      summary: summaryB,
      config: { ...makeAssistantConfig(), name: "远端助理 B" },
    });

    let resolveLateA: (() => void) | null = null;
    const lateGateA = new Promise<void>((resolve) => {
      resolveLateA = resolve;
    });

    const requestSpy = vi
      .spyOn(api, "request")
      .mockImplementation(async (hostId, req) => {
        if (req.method === "get_assistant") {
          if (hostId === "local" && req.assistant_id === "asst-a") {
            await lateGateA;
            return { kind: "assistant_detail", detail: detailA };
          }
          return { kind: "assistant_detail", detail: detailB };
        }
        if (req.method === "assistant_history") {
          if (hostId === "local" && req.assistant_id === "asst-a") {
            await lateGateA;
            return {
              kind: "assistant_events",
              summary: summaryA,
              events: [
                {
                  seq: 1,
                  assistant_id: "asst-a",
                  segment_id: "seg-a",
                  at: 1700000001,
                  event: {
                    kind: "assistant_text",
                    turn_id: "t-a",
                    text: "来自 A 的迟到旧回复",
                  },
                },
              ],
              has_more: false,
            };
          }
          return {
            kind: "assistant_events",
            summary: summaryB,
            events: [
              {
                seq: 1,
                assistant_id: "asst-b",
                segment_id: "seg-b",
                at: 1700000002,
                event: {
                  kind: "assistant_text",
                  turn_id: "t-b",
                  text: "来自 B 的当前回复",
                },
              },
            ],
            has_more: false,
          };
        }
        if (req.method === "poll_assistant_sync") {
          await new Promise((r) => setTimeout(r, 80));
          return {
            kind: "assistant_events",
            summary: req.assistant_id === "asst-a" ? summaryA : summaryB,
            events: [],
            has_more: false,
          };
        }
        return { kind: "accepted", duplicate: false };
      });

    const hosts = [
      { id: "local", name: "本机", ssh: null, server_path: null },
      { id: "ssh-1", name: "SSH 生产机", ssh: "prod", server_path: null },
    ];
    const assistantsState = makeAssistantsState([summaryA, summaryB]);

    const { rerender } = render(
      <AppearanceProvider>
        <AssistantStage
          selection={{ mode: "view", hostId: "local", assistantId: "asst-a" }}
          hosts={hosts}
          projects={[]}
          hostAgents={() => []}
          assistants={assistantsState}
          workspaceVisible={false}
          onToggleWorkspace={vi.fn()}
          onInspectWorkspaceTab={vi.fn()}
          onSelectAssistant={vi.fn()}
          onCancelCreate={vi.fn()}
          onOpenWorkerSession={vi.fn()}
          onOpenProviderSettings={vi.fn()}
        />
      </AppearanceProvider>,
    );

    const composer = screen.getByLabelText(
      "向助理发送指令",
    ) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "给 A 的未发送草稿" } });
    expect(composer.value).toBe("给 A 的未发送草稿");

    rerender(
      <AppearanceProvider>
        <AssistantStage
          selection={{ mode: "view", hostId: "ssh-1", assistantId: "asst-b" }}
          hosts={hosts}
          projects={[]}
          hostAgents={() => []}
          assistants={assistantsState}
          workspaceVisible={false}
          onToggleWorkspace={vi.fn()}
          onInspectWorkspaceTab={vi.fn()}
          onSelectAssistant={vi.fn()}
          onCancelCreate={vi.fn()}
          onOpenWorkerSession={vi.fn()}
          onOpenProviderSettings={vi.fn()}
        />
      </AppearanceProvider>,
    );

    await waitFor(() =>
      expect(screen.getByText("来自 B 的当前回复")).toBeTruthy(),
    );
    expect(
      (screen.getByLabelText("向助理发送指令") as HTMLTextAreaElement).value,
    ).toBe("");

    // Now let Assistant A's delayed responses resolve; they MUST NOT overwrite Assistant B!
    resolveLateA!();
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.queryByText("来自 A 的迟到旧回复")).toBeNull();
    expect(screen.getByText("来自 B 的当前回复")).toBeTruthy();
    expect(screen.getByText("远端助理 B")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("向助理发送指令"), {
      target: { value: "发送给 B 的指令" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => {
      const sendCall = requestSpy.mock.calls.find(
        ([, r]) => r.method === "send_assistant_message",
      );
      expect(sendCall).toBeTruthy();
      expect(sendCall![0]).toBe("ssh-1");
      if (sendCall![1].method === "send_assistant_message") {
        expect(sendCall![1].assistant_id).toBe("asst-b");
        expect(sendCall![1].text).toBe("发送给 B 的指令");
      }
    });
  });
});
