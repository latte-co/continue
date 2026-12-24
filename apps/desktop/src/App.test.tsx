// @vitest-environment jsdom
import type { DraftStore } from "./drafts";
import type { ReactNode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "./App";
import * as api from "./api";
import * as detachedWindows from "./detachedWindows";
import { adoptSideAdmission, sideDraftKey } from "./SideChat";
import type { AssistantDetailPayload } from "./protocol";
import type { Workbench } from "./useWorkbench";
const mocks = vi.hoisted(() => ({
  state: {} as Workbench,
  drafts: undefined as DraftStore | undefined,
  openConversationFile: undefined as ((path: string) => void) | undefined,
  selectAssistant: undefined as
    ((hostId: string, assistantId: string) => void) | undefined,
  workspaceSideChat: vi.fn(),
  detachTab: undefined as
    | ((tab: { id: string; kind: "sideChat" }, title: string) => Promise<void>)
    | undefined,
  queuedPredictionCapture: undefined as
    Workbench["captureQueuedPredictionRetirement"] | undefined,
}));
vi.mock("./useWorkbench", () => ({ useWorkbench: () => mocks.state }));
vi.mock("./appLifecycle", () => ({ useAppLifecycle: () => {} }));
vi.mock("./useSubagents", () => ({
  useSubagents: () => ({ tasks: [], loading: false, error: "" }),
}));
vi.mock("./Sidebar", () => ({
  Sidebar: ({
    statusCenter,
    onSelectAssistant,
  }: {
    statusCenter: ReactNode;
    onSelectAssistant?: (hostId: string, assistantId: string) => void;
  }) => {
    mocks.selectAssistant = onSelectAssistant;
    return (
      <aside id="project-sidebar" hidden={!mocks.state.sidebarOpen}>
        <div className="window-drag">{statusCenter}</div>
        <button>侧栏项目</button>
        <button id="sidebar-more">更多</button>
      </aside>
    );
  },
}));
vi.mock("./Conversation", () => ({
  Conversation: ({
    drafts,
    openFile,
    captureQueuedPredictionRetirement,
  }: {
    drafts: DraftStore;
    openFile?: (path: string) => void;
    captureQueuedPredictionRetirement?: Workbench["captureQueuedPredictionRetirement"];
  }) => {
    mocks.drafts = drafts;
    mocks.openConversationFile = openFile;
    mocks.queuedPredictionCapture = captureQueuedPredictionRetirement;
    return null;
  },
}));
vi.mock("./TaskOverview", () => ({ TaskOverview: () => null }));
vi.mock("./Workspace", () => ({
  Workspace: ({
    statusCenter,
    conversationActions,
    canOpenSideChat,
    onDetachTab,
  }: {
    statusCenter: ReactNode;
    conversationActions: ReactNode;
    canOpenSideChat?: boolean;
    onDetachTab?: (
      tab: { id: string; kind: "sideChat" },
      title: string,
    ) => Promise<void>;
  }) => {
    mocks.workspaceSideChat(canOpenSideChat);
    mocks.detachTab = onDetachTab;
    return mocks.state.panel && mocks.state.workspace.expanded ? (
      <header data-testid="merged-header">
        {statusCenter}
        {conversationActions}
      </header>
    ) : null;
  },
}));
vi.mock("./SkillsPage", () => ({
  SkillsPage: ({
    active,
    controls,
    onClose,
    onCreate,
  }: {
    onCreate: (hostId: string) => void;
    active: boolean;
    controls: ReactNode;
    onClose: () => void;
  }) => (
    <main aria-label="技能管理" hidden={!active}>
      {controls}
      <button onClick={onClose}>返回对话</button>
      <button onClick={() => onCreate("remote")}>创建技能</button>
    </main>
  ),
}));
vi.mock("./SettingsPage", () => ({ SettingsPage: () => null }));
vi.mock("./HostDialogs", () => ({ HostDialogs: () => null }));
vi.mock("./SshPasswordDialog", () => ({ SshPasswordDialog: () => null }));
beforeEach(() => {
  mocks.state = {
    hosts: [
      { id: "local", name: "本机" },
      { id: "remote", name: "Devbox" },
    ],
    hostId: "local",
    host: { id: "local", name: "本机" },
    connected: true,
    connecting: false,
    composerPrediction: null,
    setPredictionVisible: vi.fn(),
    hostErrors: { remote: "SSH 连接已关闭" },
    hostConnectionStatus: (id: string) =>
      id === "local" ? "connected" : "failed",
    events: [],
    projects: [],
    sessions: [],
    projectId: "",
    sessionId: "",
    workspaceId: "test",
    historyScope: "test",
    workspace: {
      expanded: false,
      conversationActive: true,
      current: "files",
      tabs: [],
    },
    error: "",
    setError: vi.fn(),
    refreshHost: vi.fn(),
    sidebarOpen: true,
    toggleSidebar: vi.fn(),
    panel: false,
    setPanel: vi.fn(),
    modal: null,
    setModal: vi.fn(),
    setSettingsTab: vi.fn(),
    leftWidth: 260,
    rightWidth: 480,
  } as unknown as Workbench;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
it("routes the Workbench queue retirement capture factory to Conversation", () => {
  const capture = vi.fn(() => vi.fn());
  mocks.state = { ...mocks.state, captureQueuedPredictionRetirement: capture };
  render(<App />);
  expect(mocks.queuedPredictionCapture).toBe(capture);
});
it("offers Claude side chat through the workspace without adding a title bar button", () => {
  mocks.state = {
    ...mocks.state,
    session: {
      id: "main",
      agent: "claude",
      native_id: "native",
      archived: false,
    } as Workbench["session"],
    supportsSideChat: true,
    supportsClaudeSideChat: false,
    agentSessionState: vi.fn(),
    agentSessionTransitions: {},
  };
  const view = render(<App />);
  expect(mocks.workspaceSideChat).toHaveBeenLastCalledWith(false);
  mocks.state = { ...mocks.state, supportsClaudeSideChat: true };
  view.rerender(<App />);
  expect(mocks.workspaceSideChat).toHaveBeenLastCalledWith(true);
  expect(screen.queryByRole("button", { name: "打开任务分支" })).toBeNull();
});
it("transfers a nonzero SideChat send generation even after all admissions settle", async () => {
  mocks.state = {
    ...mocks.state,
    session: { id: "main", project_id: "p", agent: "claude" },
    workspace: {
      ...mocks.state.workspace,
      expanded: true,
      current: "sideChat:side-empty-generation",
      tabs: [
        {
          id: "sideChat:side-empty-generation",
          kind: "sideChat",
          title: "Branch",
        },
      ],
    },
    resolveAndOpenSession: vi.fn(),
    agentSessionState: vi.fn(),
    agentSessionTransitions: {},
    supportsSideChat: true,
  } as unknown as Workbench;
  const opened = vi
    .spyOn(detachedWindows, "openDetachedWindow")
    .mockResolvedValue({
      label: "detached-test",
      reused: false,
      handoffId: "handoff-generation",
      windows: [],
    });
  render(<App />);
  const drafts = mocks.drafts!;
  const key = sideDraftKey("local", "main", "side-empty-generation");
  adoptSideAdmission(drafts, key, drafts.get(key), {
    version: 1,
    generation: 4,
    sends: [],
  });

  await act(async () => {
    await mocks.detachTab?.(
      { id: "sideChat:side-empty-generation", kind: "sideChat" },
      "Branch",
    );
  });

  expect(opened).toHaveBeenCalledWith(
    expect.objectContaining({
      initialSideAdmission: {
        version: 1,
        generation: 4,
        sends: [],
      },
    }),
    undefined,
  );
});

it("keeps one status entry accessible with the sidebar collapsed and when the workspace is merged", () => {
  const view = render(<App />);
  expect(screen.getAllByRole("button", { name: "状态提示（1）" })).toHaveLength(
    1,
  );
  expect(
    screen.getByRole("button", { name: "状态提示（1）" }).closest("aside")?.id,
  ).toBe("project-sidebar");
  expect(
    document.querySelector(".topbar-actions .status-center-trigger"),
  ).toBeNull();
  expect(screen.queryByText("本机")).toBeNull();
  expect(screen.queryByText("SSH 连接已关闭")).toBeNull();
  expect(screen.getAllByRole("button", { name: "当前对话操作" })).toHaveLength(
    1,
  );
  expect(document.querySelectorAll(".topbar .titlebar-divider")).toHaveLength(
    1,
  );
  mocks.state = { ...mocks.state, sidebarOpen: false };
  view.rerender(<App />);
  expect(document.querySelectorAll(".topbar .titlebar-divider")).toHaveLength(
    2,
  );
  expect(screen.getAllByRole("button", { name: "状态提示（1）" })).toHaveLength(
    1,
  );
  expect(
    screen
      .getByRole("button", { name: "状态提示（1）" })
      .closest(".topbar-controls"),
  ).toBeTruthy();
  expect(
    within(document.querySelector(".topbar-controls")!).getAllByRole("button"),
  ).toEqual([
    screen.getByRole("button", { name: "状态提示（1）" }),
    screen.getByRole("button", { name: "展开侧栏" }),
    screen.getByRole("button", { name: "新任务" }),
  ]);
  mocks.state = {
    ...mocks.state,
    panel: true,
    workspace: { ...mocks.state.workspace, expanded: true },
  };
  view.rerender(<App />);
  expect(screen.getAllByRole("button", { name: "状态提示（1）" })).toHaveLength(
    1,
  );
  expect(
    within(screen.getByTestId("merged-header")).getByRole("button", {
      name: "状态提示（1）",
    }),
  ).toBeTruthy();
  expect(screen.getAllByRole("button", { name: "当前对话操作" })).toHaveLength(
    1,
  );
  expect(
    within(screen.getByTestId("merged-header")).getByRole("button", {
      name: "当前对话操作",
    }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "状态提示（1）" }));
  expect(screen.getByText("Devbox 暂时无法连接")).toBeTruthy();
  fireEvent.keyDown(window, { key: "Escape" });
  mocks.state = { ...mocks.state, sidebarOpen: true };
  view.rerender(<App />);
  expect(screen.getAllByRole("button", { name: "状态提示（1）" })).toHaveLength(
    1,
  );
  expect(
    screen.getByRole("button", { name: "状态提示（1）" }).closest("aside")?.id,
  ).toBe("project-sidebar");
});
it("does not reveal the collapsed sidebar on hover and toggles only on explicit click", () => {
  vi.useFakeTimers();
  mocks.state = { ...mocks.state, sidebarOpen: false };
  render(<App />);
  const trigger = screen.getByRole("button", { name: "展开侧栏" });
  fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
  act(() => vi.advanceTimersByTime(500));
  const sidebar = document.getElementById("project-sidebar")!;
  expect(sidebar.hidden).toBe(true);
  expect(mocks.state.toggleSidebar).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  expect(mocks.state.toggleSidebar).toHaveBeenCalledOnce();
});
it("clears a background host failure after recovery and only reconnects on an explicit click", async () => {
  const view = render(<App />);
  expect(mocks.state.refreshHost).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "状态提示（1）" }));
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "重新连接" })),
  );
  expect(mocks.state.refreshHost).toHaveBeenCalledWith(mocks.state.hosts[1]);
  mocks.state = {
    ...mocks.state,
    hostErrors: {},
    hostConnectionStatus: () => "connected",
  };
  view.rerender(<App />);
  expect(screen.getByRole("button", { name: "状态提示" })).toBeTruthy();
  expect(screen.queryByText("SSH 连接已关闭")).toBeNull();
  expect(screen.getByRole("dialog").textContent).toContain("当前没有状态提示");
});

it("shows Skills in the main content area while preserving the sidebar and hiding conversation/workspace", async () => {
  mocks.state = {
    ...mocks.state,
    modal: "skills",
    panel: true,
    workspace: { ...mocks.state.workspace, expanded: true },
  };
  const view = render(<App />);
  expect(screen.getByRole("main", { name: "技能管理" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "侧栏项目" })).toBeTruthy();
  expect(document.getElementById("conversation-panel")?.hidden).toBe(true);
  expect(document.querySelector(".app.workspace-visible")).toBeNull();
  expect(screen.queryByRole("tablist", { name: "设置分类" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "返回对话" }));
  mocks.state = { ...mocks.state, modal: null };
  view.rerender(<App />);
  await act(async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
  });
  expect(document.activeElement).toBe(document.getElementById("sidebar-more"));
  expect(screen.queryByRole("main", { name: "技能管理" })).toBeNull();
  expect(document.getElementById("conversation-panel")?.hidden).toBe(false);
});

it("opens a creator draft on the requested host and preserves unsent text without sending", async () => {
  mocks.state.modal = "skills";
  mocks.state.createSession = vi.fn().mockResolvedValue(undefined);
  mocks.state.selectProject = vi.fn();
  render(<App />);
  mocks.drafts!.update("new-task", { text: "保留已有草稿" });
  fireEvent.click(screen.getByRole("button", { name: "创建技能" }));
  await act(async () => {
    await Promise.resolve();
  });
  expect(mocks.state.createSession).toHaveBeenCalledWith(undefined, "remote");
  expect(mocks.state.selectProject).not.toHaveBeenCalled();
  expect(mocks.drafts!.get("new-task")).toMatchObject({
    text: "保留已有草稿",
    skillCreator: true,
  });
});

it("requests Markdown preview mode only when opening Markdown files from the conversation", async () => {
  const { readWorkspace } = await import("./workspaceState");
  const workspaceId = crypto.randomUUID();
  mocks.state = { ...mocks.state, workspaceId };
  render(<App />);
  act(() => mocks.openConversationFile?.("docs/Spec.MD"));
  const mdTab = readWorkspace(workspaceId).tabs.find(
    (tab) => tab.id === "files",
  );
  expect(mdTab).toMatchObject({
    kind: "files",
    file: "docs/Spec.MD",
  });
  expect(
    mdTab?.kind === "files" ? typeof mdTab.markdownPreviewRequest : "none",
  ).toBe("number");

  act(() => mocks.openConversationFile?.("src/lib.rs"));
  const codeTab = readWorkspace(workspaceId).tabs.find(
    (tab) => tab.id === "files",
  );
  expect(codeTab).toMatchObject({
    kind: "files",
    file: "src/lib.rs",
  });
  expect(
    codeTab?.kind === "files" ? codeTab.markdownPreviewRequest : undefined,
  ).toBeUndefined();
});

it("hides the main topbar workspace toggle when the right workspace panel is open", () => {
  const view = render(<App />);
  const expandBtn = screen.getByRole("button", { name: "展开工作区" });
  expect(expandBtn.closest(".topbar-actions")).toBeTruthy();
  expect(document.querySelectorAll(".topbar .titlebar-divider")).toHaveLength(
    1,
  );
  fireEvent.click(expandBtn);
  expect(mocks.state.setPanel).toHaveBeenCalledWith(true);

  mocks.state = { ...mocks.state, panel: true };
  view.rerender(<App />);
  expect(
    within(document.querySelector(".topbar-actions")!).queryByRole("button", {
      name: /工作区/,
    }),
  ).toBeNull();
  expect(document.querySelectorAll(".topbar .titlebar-divider")).toHaveLength(
    0,
  );
});

it("discards late get_assistant responses from an unmounted AssistantStage without clearing current workspace memory edits", async () => {
  mocks.state = {
    ...mocks.state,
    isHostConnected: (id: string) => id === "local",
    hostSupportsAssistants: () => true,
    hostAgents: () => [
      {
        id: "claude",
        name: "Claude Code",
        detail: "2.0",
        available: true,
        provider_protocols: ["anthropic_messages"],
      },
    ],
    hostConnectionVersions: { local: 1 },
  } as unknown as Workbench;

  const makeTestDetail = (
    id: string,
    name: string,
  ): AssistantDetailPayload => ({
    summary: {
      id,
      name,
      status: "armed_idle",
      autonomy_mode: "plan_confirm",
      provider_id: "prov-1",
      provider_name: "Anthropic",
      provider_protocol: "anthropic_messages",
      interactive_model: "claude-sonnet-4-5-20250929",
      default_worker_agent: "claude",
      worker_credential_mode: "cli",
      allow_general_workspace: true,
      lease_state: "unprovisioned",
      lease_epoch: 0,
      authorized_project_ids: [],
      invalidated_project_ids: [],
      running_task_count: 0,
      queued_task_count: 0,
      waiting_decision_count: 0,
      unread: false,
      created_at: 1700000000,
      updated_at: 1700000001,
    },
    config: {
      name,
      authorized_projects: [],
      allow_general_workspace: true,
      provider_id: "prov-1",
      provider_name: "Anthropic",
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
    },
    active_tasks: [],
    pending_decisions: [],
    total_task_count: 0,
    memory_workspace_path: `/tmp/ws-${id}`,
    memory_files: ["INSTRUCTIONS.md", "MEMORY.md"],
  });

  const detailA = makeTestDetail("asst-a", "旧助理 A");
  const detailB = makeTestDetail("asst-b", "新助理 B");

  let resolveSlowA: (() => void) | null = null;
  const slowGateA = new Promise<void>((resolve) => {
    resolveSlowA = resolve;
  });

  vi.spyOn(api, "providerRequest").mockResolvedValue({
    kind: "providers",
    providers: [],
    bindings: [],
  });
  vi.spyOn(api, "request").mockImplementation(async (_hostId, req) => {
    if (req.method === "list_assistants") {
      return {
        kind: "assistants",
        assistants: [detailA.summary, detailB.summary],
      };
    }
    if (req.method === "get_assistant") {
      if (req.assistant_id === "asst-a") {
        await slowGateA;
        return { kind: "assistant_detail", detail: detailA };
      }
      return { kind: "assistant_detail", detail: detailB };
    }
    if (req.method === "assistant_history") {
      if (req.assistant_id === "asst-a") {
        await slowGateA;
        return {
          kind: "assistant_events",
          summary: detailA.summary,
          events: [],
          has_more: false,
        };
      }
      return {
        kind: "assistant_events",
        summary: detailB.summary,
        events: [],
        has_more: false,
      };
    }
    if (req.method === "list_assistant_tasks") {
      return { kind: "assistant_tasks", tasks: [] };
    }
    if (req.method === "read_assistant_memory") {
      return {
        kind: "assistant_memory_file",
        rel_path: req.rel_path,
        content: `# ${req.assistant_id} 初始指令`,
        sha256: "sha-initial-b",
        read_only: false,
      };
    }
    if (req.method === "poll_assistant_sync") {
      await new Promise((r) => setTimeout(r, 80));
      return {
        kind: "assistant_events",
        summary:
          req.assistant_id === "asst-a" ? detailA.summary : detailB.summary,
        events: [],
        has_more: false,
      };
    }
    return { kind: "ok" };
  });

  render(<App />);

  // 1. Select Assistant A (whose `get_assistant` stays in flight).
  act(() => {
    mocks.selectAssistant?.("local", "asst-a");
  });

  // 2. Switch to Assistant B — React unmounts AssistantStage(A) by key and mounts AssistantStage(B) + AssistantWorkspace(B).
  act(() => {
    mocks.selectAssistant?.("local", "asst-b");
  });
  await waitFor(() => expect(screen.getByText("新助理 B")).toBeTruthy());

  // 3. Open Assistant B's Memory tab and begin an unsaved edit.
  fireEvent.click(screen.getByText(/记忆/));
  await waitFor(() => expect(screen.getByText(/asst-b 初始指令/)).toBeTruthy());
  fireEvent.click(screen.getByText("编辑"));
  const editor = screen.getByLabelText(
    "编辑记忆文档内容",
  ) as HTMLTextAreaElement;
  fireEvent.change(editor, {
    target: { value: "B 正在编辑且尚未保存的草稿内容" },
  });
  expect(editor.value).toBe("B 正在编辑且尚未保存的草稿内容");

  // 4. Resolve Assistant A's slow `get_assistant` response; B's detail and unsaved memory draft MUST remain intact!
  await act(async () => {
    resolveSlowA!();
    await new Promise((r) => setTimeout(r, 40));
  });

  expect(screen.queryByText("旧助理 A")).toBeNull();
  expect(screen.getByText("新助理 B")).toBeTruthy();
  expect(
    (screen.getByLabelText("编辑记忆文档内容") as HTMLTextAreaElement).value,
  ).toBe("B 正在编辑且尚未保存的草稿内容");
});
