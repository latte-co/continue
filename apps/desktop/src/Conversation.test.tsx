import { referencePrompt } from "./referenceMessage";
import {
  annotationPrompt,
  forwardedQuotePrompt,
  userMessageContent,
  type Annotation,
} from "./annotations";
// @vitest-environment jsdom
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
import { renderWithStatus } from "./test/renderWithStatus";
import { Conversation } from "./Conversation";
import {
  resetReadingWidthFallback,
  saveReadingWidth,
} from "./readingWidthStore";
import { SessionMentionsContext } from "./SessionMentions";
import {
  buildCanvasTaskMessage,
  DESIGN_CANVAS_TASK_MARKER,
  formatCanvasTaskPrompt,
  type CanvasTaskPayload,
} from "./designSystemDoc";
import {
  DraftStore,
  patchScopedCanvasTask,
  readScopedCanvasTask,
} from "./drafts";
import type { Event, Session } from "./protocol";
const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  modelPicker: vi.fn(),
  storeFile: vi.fn(),
}));
vi.mock("./api", () => ({
  request: mocks.request,
  message: String,
  chooseReferencePath: async () => "/new.txt",
}));
vi.mock("./pasteAttachments", async (original) => ({
  ...(await original<typeof import("./pasteAttachments")>()),
  storePastedFile: mocks.storeFile,
}));
vi.mock("./useAgentPreferences", () => ({
  useAgentPreferences: () => ({
    model: null,
    effort: null,
    permissionMode: null,
  }),
}));
vi.mock("./ModelPicker", async () => {
  const { useEffect } = await import("react");
  const { modelSelectionScope } = await import("./modelSelectionScope");
  return {
    ModelPicker: (props: {
      hostId: string;
      projectId?: string;
      projectPath?: string;
      agent: string;
      value: null;
      effort: null;
      providerSelection?: import("./protocol").ProviderSelection | null;
      onReadyChange: (value: { scope: string; ready: boolean }) => void;
    }) => {
      mocks.modelPicker(props);
      useEffect(
        () =>
          props.onReadyChange({
            scope: modelSelectionScope(
              props.hostId,
              props.projectId,
              props.agent,
              props.value,
              props.effort,
              props.projectPath,
              props.providerSelection ?? null,
            ),
            ready: true,
          }),
        [
          props.hostId,
          props.projectId,
          props.projectPath,
          props.agent,
          props.value,
          props.effort,
          props.providerSelection,
          props.onReadyChange,
        ],
      );
      return null;
    },
  };
});
vi.mock("./PermissionPicker", () => ({ PermissionPicker: () => null }));
vi.mock("./TaskProjectPicker", () => ({ TaskProjectPicker: () => null }));
beforeEach(() => {
  mocks.request.mockClear();
  HTMLElement.prototype.scrollTo = vi.fn();
  HTMLElement.prototype.scrollIntoView = vi.fn();
  mocks.request.mockImplementation(async (_, request) =>
    request.method === "message_queue"
      ? { kind: "message_queue", entries: [], paused: false, reason: null }
      : {
          kind: "files",
          entries: [{ name: "note.md", path: "note.md", directory: false }],
        },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it.each(["cancel", "take"])(
  "passes authoritative queued %s retirement through Conversation without sending",
  async (action) => {
    const p = props();
    const retire = vi.fn();
    const capture = vi.fn(() => retire);
    const entry = {
      request_id: "queued",
      text: "Queued instruction",
      model: null,
      effort: null,
      permission_mode: null,
      revision: 0,
      created_at: 1,
    };
    let pending = true;
    mocks.request.mockImplementation(async (_, command) => {
      if (command.method === "take_queued_message") {
        pending = false;
        return { kind: "queued_message_taken", entry };
      }
      if (command.method === "cancel_queued_message") pending = false;
      return {
        kind: "message_queue",
        entries: pending ? [entry] : [],
        paused: false,
        reason: null,
      };
    });
    render(
      <Conversation
        {...p}
        session={session("s")}
        captureQueuedPredictionRetirement={capture}
      />,
    );
    await screen.findByText("Queued instruction");
    if (action === "cancel")
      fireEvent.click(
        screen.getByRole("button", {
          name: "删除排队消息：Queued instruction",
        }),
      );
    else {
      fireEvent.click(
        screen.getByRole("button", {
          name: "排队消息更多操作：Queued instruction",
        }),
      );
      fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));
    }
    await waitFor(() => expect(retire).toHaveBeenCalledOnce());
    expect(capture).toHaveBeenCalledWith("queued");
    expect(p.send).not.toHaveBeenCalled();
  },
);
it.each(["opening", "restoring"] as const)(
  "places %s feedback in the return-to-latest slot",
  (phase) => {
    render(
      <Conversation
        {...props()}
        session={session("s")}
        agentSessionState={phase}
      />,
    );
    const label = screen.getByText(
      phase === "opening" ? "正在打开" : "正在恢复",
    );
    expect(label.closest(".composer-context")).not.toBeNull();
    expect(label.closest(".agent-session-feedback")).toBeNull();
    expect(screen.queryByRole("button", { name: "回到最新" })).toBeNull();
  },
);
const session = (id: string) =>
  ({ id, agent: "claude", status: "ready", archived: false }) as Session;
const props = () => ({
  drafts: new DraftStore(),
  hostId: "local",
  projectId: "p",
  projectName: "Test",
  projects: [],
  hosts: [],
  settingsOpen: false,
  events: [],
  connected: true,
  available: true,
  selectTaskProject: vi.fn(),
  openProject: vi.fn(),
  send: vi.fn().mockResolvedValue(true),
  cancel: vi.fn(),
  approve: vi.fn(),
});
const input = () =>
  screen.getByRole("textbox", { name: "任务输入" }) as HTMLTextAreaElement;
const inputText = () => {
  const element = screen.getByRole("textbox", { name: "任务输入" });
  return element instanceof HTMLTextAreaElement
    ? element.value
    : Array.from(element.childNodes)
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent ?? "")
        .join("");
};
const approvalEvents = (id = "a"): Event[] => [
  {
    seq: 1,
    at: 0,
    session_id: id,
    event: { kind: "user", text: "检查项目", request_id: "send" },
  },
  {
    seq: 2,
    at: 1,
    session_id: id,
    event: {
      kind: "approval",
      request_id: "approval-1",
      tool: "Bash",
      input: { command: "pwd" },
    },
  },
];
const prediction = {
  kind: "composer_prediction" as const,
  session_id: "s",
  status: "ready" as const,
  source_request_id: "source",
  generation_id: "generation",
  suggestion: "补充测试",
};
it.each(["claude", "codex", "traex"])(
  "inserts a server %s prediction into the draft without sending",
  (agent) => {
    const p = props();
    const completed = { ...session("s"), agent, status: "completed" as const };
    const view = render(
      <Conversation
        {...p}
        session={completed}
        composerPrediction={prediction}
      />,
    );
    expect(screen.getByText("Tab 插入")).toBeTruthy();
    expect(input().value).toBe("");
    fireEvent.keyDown(input(), { key: "Tab" });
    expect(p.drafts.get(JSON.stringify(["local", "s"])).text).toBe("补充测试");
    expect(p.send).not.toHaveBeenCalled();
    fireEvent.change(input(), { target: { value: "" } });
    view.rerender(
      <Conversation
        {...p}
        session={completed}
        composerPrediction={{ ...prediction, generation_id: "late-generation" }}
      />,
    );
    expect(screen.queryByText("Tab 插入")).toBeNull();
  },
);
it("keeps Escape suppression for both sources when switching conversations and returning", () => {
  const p = props();
  const first = { ...session("s"), status: "completed" as const };
  const second = { ...session("other"), status: "completed" as const };
  const view = render(
    <Conversation {...p} session={first} composerPrediction={prediction} />,
  );
  fireEvent.keyDown(input(), { key: "Escape" });
  view.rerender(
    <Conversation
      {...p}
      session={second}
      composerPrediction={{ ...prediction, session_id: "other" }}
    />,
  );
  expect(screen.getByText("Tab 插入")).toBeTruthy();
  fireEvent.keyDown(input(), { key: "Escape" });
  view.rerender(
    <Conversation
      {...p}
      session={first}
      composerPrediction={{ ...prediction }}
    />,
  );
  expect(screen.queryByText("Tab 插入")).toBeNull();
  expect(input().value).toBe("");
  view.rerender(
    <Conversation
      {...p}
      session={first}
      composerPrediction={{
        ...prediction,
        source_request_id: "new-source",
        generation_id: "new-generation",
      }}
    />,
  );
  expect(screen.getByText("Tab 插入")).toBeTruthy();
});
it.each(["opencode", "legacy", "unsupported", "failed", "none", "pending"])(
  "keeps defaults without a ready supported suggestion (%s)",
  (kind) => {
    const p = props();
    render(
      <Conversation
        {...p}
        session={{
          ...session("s"),
          agent: kind === "opencode" ? "opencode" : "claude",
          status: "completed",
        }}
        composerPrediction={
          kind === "legacy"
            ? null
            : {
                ...prediction,
                status: ["opencode", "legacy"].includes(kind)
                  ? "ready"
                  : (kind as typeof prediction.status),
                suggestion: kind === "opencode" ? "不应出现" : null,
              }
        }
      />,
    );
    expect(screen.queryByText("Tab 插入")).toBeNull();
    expect(input().placeholder).toContain("描述任务");
    expect(fireEvent.keyDown(input(), { key: "Tab" })).toBe(true);
    expect(p.send).not.toHaveBeenCalled();
  },
);
it.each(["running", "waiting", "failed", "stopped", "unknown"] as const)(
  "does not predict in %s sessions",
  (status) => {
    render(
      <Conversation
        {...props()}
        session={{ ...session("s"), status }}
        composerPrediction={prediction}
      />,
    );
    expect(screen.queryByText("Tab 插入")).toBeNull();
  },
);
it("ignores a suggestion from another session and keeps a newer nonempty draft", () => {
  const p = props();
  const completed = { ...session("s"), status: "completed" as const };
  const view = render(
    <Conversation
      {...p}
      session={completed}
      composerPrediction={{ ...prediction, session_id: "old" }}
    />,
  );
  expect(screen.queryByText("Tab 插入")).toBeNull();
  fireEvent.change(input(), { target: { value: "新的草稿" } });
  view.rerender(
    <Conversation {...p} session={completed} composerPrediction={prediction} />,
  );
  expect(input().value).toBe("新的草稿");
  expect(screen.queryByText("Tab 插入")).toBeNull();
});
it("docks approval actions above the composer while history keeps only a record", async () => {
  const p = props();
  const waiting = { ...session("a"), status: "waiting" as const };
  const events = approvalEvents();
  const view = render(
    <Conversation {...p} session={waiting} events={events} />,
  );
  const dock = await screen.findByRole("region", { name: "待审批操作" });
  const composer = view.container.querySelector(".composer-wrap")!;
  const composerContext = view.container.querySelector(".composer-context")!;
  const composerForm = view.container.querySelector(".composer")!;
  const history = view.container.querySelector(".conversation-history")!;
  expect(composer.contains(dock)).toBe(true);
  expect(
    dock.compareDocumentPosition(composerContext) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    composerContext.compareDocumentPosition(composerForm) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(history.querySelector(".approval-card")).toBeNull();
  expect(
    within(history as HTMLElement).queryByRole("button", { name: "允许一次" }),
  ).toBeNull();
  expect(within(history as HTMLElement).getByText("等待审批")).toBeTruthy();
  fireEvent.click(within(dock).getByRole("button", { name: "允许一次" }));
  await waitFor(() =>
    expect(p.approve).toHaveBeenCalledWith("approval-1", true),
  );
  view.rerender(
    <Conversation
      {...p}
      session={{ ...waiting, status: "running" }}
      events={[
        ...events,
        {
          seq: 3,
          at: 2,
          session_id: "a",
          event: {
            kind: "approval_resolved",
            request_id: "approval-1",
            allow: true,
          },
        },
      ]}
    />,
  );
  expect(screen.queryByRole("region", { name: "待审批操作" })).toBeNull();
  expect(screen.getByText("已允许")).toBeTruthy();
});
it("shows every parallel approval, disables offline decisions, and expires requests on stop", async () => {
  const p = props();
  const waiting = { ...session("a"), status: "waiting" as const };
  const events: Event[] = [
    ...approvalEvents(),
    {
      seq: 3,
      at: 2,
      session_id: "a",
      event: {
        kind: "approval",
        request_id: "approval-2",
        tool: "Read",
        input: { file_path: "README.md" },
      },
    },
  ];
  const view = render(
    <Conversation {...p} session={waiting} events={events} connected={false} />,
  );
  const dock = await screen.findByRole("region", { name: "待审批操作" });
  expect(within(dock).getByText("2 项操作等待确认")).toBeTruthy();
  for (const button of within(dock).getAllByRole("button")) {
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
  }
  expect(p.approve).not.toHaveBeenCalled();
  view.rerender(<Conversation {...p} session={waiting} events={events} />);
  fireEvent.click(within(dock).getAllByRole("button", { name: "拒绝" })[1]);
  await waitFor(() =>
    expect(p.approve).toHaveBeenCalledWith("approval-2", false),
  );
  view.rerender(
    <Conversation
      {...p}
      session={{ ...waiting, status: "stopped" }}
      events={[
        ...events,
        {
          seq: 4,
          at: 3,
          session_id: "a",
          event: { kind: "state", status: "stopped", message: null },
        },
      ]}
    />,
  );
  expect(screen.queryByRole("region", { name: "待审批操作" })).toBeNull();
  expect(screen.getAllByText("审批已过期")).toHaveLength(2);
});
it("conceals approvals until replay is ready and never carries them into another session", async () => {
  const p = props();
  const waiting = { ...session("a"), status: "waiting" as const };
  const events = approvalEvents();
  const view = render(
    <Conversation {...p} session={waiting} events={events} historyLoading />,
  );
  expect(screen.queryByRole("region", { name: "待审批操作" })).toBeNull();
  view.rerender(<Conversation {...p} session={waiting} events={events} />);
  await screen.findByRole("region", { name: "待审批操作" });
  view.rerender(
    <Conversation
      {...p}
      session={{ ...session("b"), status: "waiting" }}
      events={events}
    />,
  );
  expect(screen.queryByRole("region", { name: "待审批操作" })).toBeNull();
  view.rerender(
    <Conversation
      {...p}
      session={{ ...waiting, archived: true }}
      events={events}
    />,
  );
  expect(screen.queryByRole("region", { name: "待审批操作" })).toBeNull();
});
it("keeps approval submission scoped when switching sessions before an earlier response returns", async () => {
  const p = props();
  const finishes: (() => void)[] = [];
  p.approve.mockImplementation(
    () => new Promise<void>((resolve) => finishes.push(resolve)),
  );
  const view = render(
    <Conversation
      {...p}
      session={{ ...session("a"), status: "waiting" }}
      events={approvalEvents("a")}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "允许一次" }));
  expect(
    (screen.getByRole("button", { name: "处理中…" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  view.rerender(
    <Conversation
      {...p}
      session={{ ...session("b"), status: "waiting" }}
      events={approvalEvents("b")}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "允许一次" }));
  expect(p.approve).toHaveBeenCalledTimes(2);
  await act(async () => finishes[0]());
  expect(
    (screen.getByRole("button", { name: "处理中…" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  await act(async () => finishes[1]());
  expect(
    (screen.getByRole("button", { name: "允许一次" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
});
it("keeps independent text and references across remounts, never replaces a nonempty draft with a suggestion", async () => {
  const p = props();
  const view = render(<Conversation {...p} key="a" session={session("a")} />);
  fireEvent.change(input(), { target: { value: "keep this" } });
  expect(screen.queryByRole("button", { name: "梳理项目结构" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "添加文件" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /引用工作区文件/ }));
  fireEvent.click(await screen.findByRole("option", { name: "note.md" }));
  view.rerender(<Conversation {...p} key="b" session={session("b")} />);
  expect(input().value).toBe("");
  fireEvent.change(input(), { target: { value: "another" } });
  view.rerender(<Conversation {...p} key="a2" session={session("a")} />);
  expect(inputText()).toBe("keep this");
  expect(
    document.querySelector('[data-reference-path="note.md"]'),
  ).toBeTruthy();
  view.rerender(
    <Conversation {...p} key="remote" hostId="remote" session={session("a")} />,
  );
  expect(input().value).toBe("");
  expect(document.querySelector('[data-reference-path="note.md"]')).toBeNull();
});
it.each([true, false])(
  "handles first-send session creation without losing or duplicating a draft (accepted=%s)",
  async (accepted) => {
    const p = props();
    let finish!: (value: boolean) => void;
    p.send.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const view = render(<Conversation {...p} />);
    fireEvent.change(input(), { target: { value: "first send" } });
    fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
    act(() => p.send.mock.calls[0][6].onSessionCreated("created"));
    view.rerender(<Conversation {...p} session={session("created")} />);
    expect(input().value).toBe("");
    expect(p.drafts.get(JSON.stringify(["local", "created"])).text).toBe(
      "first send",
    );
    await act(async () => finish(accepted));
    await waitFor(() =>
      expect(input().value).toBe(accepted ? "" : "first send"),
    );
    view.rerender(<Conversation {...p} key="new" />);
    expect(input().value).toBe("");
  },
);
it.each([false, true])(
  "uses the submitted version for a late first-send receipt after adoption (retyped=%s)",
  async (retyped) => {
    const p = props();
    p.send.mockResolvedValue(false);
    const view = render(<Conversation {...p} />);
    fireEvent.change(input(), { target: { value: "first send" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
    });
    act(() => p.send.mock.calls[0][6].onSessionCreated("created"));
    view.rerender(<Conversation {...p} session={session("created")} />);
    expect(input().value).toBe("first send");
    if (retyped) {
      fireEvent.change(input(), { target: { value: "" } });
      fireEvent.change(input(), { target: { value: "first send" } });
    }
    const { onLateAdmission } = p.send.mock.calls[0][6];
    act(() => onLateAdmission("created"));
    expect(input().value).toBe(retyped ? "first send" : "");
    expect(p.drafts.get("new-task").text).toBe("");
  },
);
it("only adopts a first send into its created session after navigating away", async () => {
  const p = props();
  let finish!: (accepted: boolean) => void;
  p.send.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(<Conversation {...p} />);
  fireEvent.change(input(), { target: { value: "first send" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  view.rerender(<Conversation {...p} session={session("unrelated")} />);
  const { onSessionCreated, onLateAdmission } = p.send.mock.calls[0][6];
  act(() => onSessionCreated("created"));
  await act(async () => finish(false));
  expect(input().value).toBe("");
  expect(p.drafts.get("new-task").text).toBe("");
  view.rerender(<Conversation {...p} session={session("created")} />);
  expect(input().value).toBe("first send");
  act(() => onLateAdmission("created"));
  expect(input().value).toBe("");
});
it("aborts a retry when its late receipt clears the draft during snapshot staging", async () => {
  const p = props();
  p.send.mockResolvedValue(false);
  const key = JSON.stringify(["local", "s"]);
  p.drafts.update(key, {
    text: "send once",
    references: {
      scope: "local:p:claude",
      entries: [
        {
          path: "session://remote/other",
          name: "Other",
          directory: false,
          sessionRef: {
            hostId: "remote",
            hostName: "Remote",
            projectId: "p",
            sessionId: "other",
          },
        },
      ],
    },
  });
  let resume!: () => void;
  const stage = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resume = resolve;
        }),
    );
  render(
    <SessionMentionsContext.Provider
      value={{
        stageSessionSnapshots: stage,
        instantSessions: () => [],
        searchSessions: async () => [],
        openSessionReference: async () => {},
        resolveSessionMeta: (ref) => ref,
      }}
    >
      <Conversation {...p} session={session("s")} />
    </SessionMentionsContext.Provider>,
  );
  const submit = () =>
    fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  const original = p.drafts.get(key);
  await act(async () => {
    submit();
  });
  expect(p.send).toHaveBeenCalledOnce();
  submit();
  expect(stage).toHaveBeenCalledTimes(2);
  act(() => p.send.mock.calls[0][6].onLateAdmission("s"));
  expect(p.drafts.get(key).text).toBe("");
  // Restoring identical contents creates a new draft, not permission to resume the old retry.
  act(() => p.drafts.update(key, original));
  await act(async () => resume());
  expect(p.send).toHaveBeenCalledOnce();
  await act(async () => {
    submit();
  });
  expect(p.send).toHaveBeenCalledTimes(2);
  expect(p.send.mock.calls[1][0]).toBe(p.send.mock.calls[0][0]);
});

it.each(["reference", "upload"])(
  "keeps only the new %s when a late receipt clears the draft during file selection",
  async (kind) => {
    const p = props();
    p.send.mockResolvedValue(false);
    const key = JSON.stringify(["local", "s"]);
    p.drafts.update(key, {
      text: "already sent",
      references: {
        scope: "local:p:claude",
        entries: [
          {
            path: "/old.txt",
            name: "old.txt",
            directory: false,
            attachmentKind: "file",
          },
        ],
      },
    });
    let finish!: () => void;
    const entry = { path: "/new.txt", name: "new.txt", directory: false };
    const base = mocks.request.getMockImplementation()!;
    mocks.request.mockImplementation((host, req) =>
      req.method === "resolve_reference"
        ? new Promise((resolve) => {
            finish = () => resolve({ kind: "file_reference", entry });
          })
        : base(host, req),
    );
    mocks.storeFile.mockReset().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ ...entry, attachmentKind: "file" });
        }),
    );
    render(<Conversation {...p} session={session("s")} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "添加文件" }));
    if (kind === "reference") {
      fireEvent.click(screen.getByRole("menuitem", { name: /引用工作区文件/ }));
      fireEvent.click(screen.getByRole("button", { name: "引用本机路径…" }));
      fireEvent.click(screen.getByRole("button", { name: "选择文件并引用…" }));
    } else {
      fireEvent.click(screen.getByRole("menuitem", { name: /添加本机文件/ }));
      fireEvent.change(screen.getByLabelText("选择本机附件"), {
        target: { files: [new File(["new"], "new.txt")] },
      });
    }
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    act(() => p.send.mock.calls[0][6].onLateAdmission("s"));
    expect(p.drafts.get(key).references.entries).toEqual([]);
    await act(async () => finish());
    const current = p.drafts.get(key);
    expect(current.text).toBe("");
    expect(current.references.entries.map((item) => item.path)).toEqual([
      "/new.txt",
    ]);
    if (kind === "reference")
      expect(current.references.entries[0].inlineOffset).toBe(0);
  },
);

it("a late accepted send cannot clear a new draft written after navigation", async () => {
  const p = props();
  let finish!: (value: boolean) => void;
  p.send.mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(<Conversation {...p} key="old" session={session("a")} />);
  fireEvent.change(input(), { target: { value: "submitted" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  view.rerender(<Conversation {...p} key="return" session={session("a")} />);
  fireEvent.change(input(), { target: { value: "new draft" } });
  await act(async () => finish(true));
  expect(input().value).toBe("new draft");
});
it.each([true, false])(
  "clears only an accepted message after reference-scope synchronization (accepted=%s)",
  async (accepted) => {
    const p = props();
    let finish!: (value: boolean) => void;
    p.send.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    render(<Conversation {...p} session={session("scope-sync")} />);
    fireEvent.change(input(), { target: { value: "已发送的消息" } });
    fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
    act(() =>
      p.drafts.update(JSON.stringify(["local", "scope-sync"]), {
        references: {
          scope: p.drafts.get(JSON.stringify(["local", "scope-sync"]))
            .references.scope,
          entries: [],
        },
      }),
    );
    await act(async () => finish(accepted));
    expect(input().value).toBe(accepted ? "" : "已发送的消息");
  },
);
it("preserves a newly retyped identical message while an earlier send is awaiting confirmation", async () => {
  const p = props();
  let finish!: (value: boolean) => void;
  p.send.mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const key = JSON.stringify(["local", "retyped"]);
  render(<Conversation {...p} session={session("retyped")} />);
  fireEvent.change(input(), { target: { value: "相同的文字" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  act(() => {
    p.drafts.update(key, { text: "" });
    p.drafts.update(key, { text: "相同的文字" });
  });
  expect(input().value).toBe("相同的文字");
  await act(async () => finish(true));
  expect(input().value).toBe("相同的文字");
});
it.each([true, false])(
  "reconciles a session render that arrives after a fast send response (accepted=%s)",
  async (accepted) => {
    const p = props();
    p.send.mockImplementation(async (...args) => {
      args[6].onSessionCreated("created");
      return accepted;
    });
    const view = render(<Conversation {...p} />);
    fireEvent.change(input(), { target: { value: "fast response" } });
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "发送任务" })),
    );
    view.rerender(<Conversation {...p} session={session("created")} />);
    expect(input().value).toBe(accepted ? "" : "fast response");
  },
);

it("shows actual thinking and stop progress, restoring status when cancellation fails", async () => {
  const p = props();
  let rejectStop!: (value: boolean) => void;
  p.cancel.mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        rejectStop = resolve;
      }),
  );
  const running = { ...session("s"), status: "running" as const };
  const events = [
    {
      seq: 1,
      at: 0,
      session_id: "s",
      event: { kind: "progress" as const, phase: "thinking" as const },
    },
  ];
  const view = render(
    <Conversation {...p} session={running} events={events} />,
  );
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe("正在思考"),
  );
  fireEvent.click(screen.getByRole("button", { name: "停止任务" }));
  expect(screen.getByRole("status").textContent).toBe("正在停止");
  await act(async () => rejectStop(false));
  expect(screen.getByRole("status").textContent).toBe("正在思考");
  view.rerender(
    <Conversation
      {...p}
      session={{ ...running, status: "completed" }}
      events={events}
    />,
  );
  expect(screen.queryByRole("status")).toBeNull();
});

const repeatedEvents = (): Event[] => [
  {
    seq: 1,
    at: 0,
    session_id: "s",
    event: {
      kind: "text",
      text: Array.from(
        { length: 12 },
        (_, i) => `[${890 + i}]: (remaining tool results)\n\n`,
      ).join(""),
    },
  },
];
const repetitionWarning = "回复内容似乎在重复，可停止任务后重试。";

it("reports repetition in the status center without hiding prose or automatically stopping", async () => {
  const p = props();
  let rejectStop!: (value: boolean) => void;
  p.cancel.mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        rejectStop = resolve;
      }),
  );
  const running = { ...session("s"), status: "running" as const };
  const view = renderWithStatus(
    <Conversation {...p} session={running} events={repeatedEvents()} />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "状态提示（1）" }));
  const warning = await screen.findByText(repetitionWarning);
  expect(warning.closest(".status-center-popover")).not.toBeNull();
  expect(warning.closest(".conversation-history")).toBeNull();
  expect(screen.getByText("[890]: (remaining tool results)")).toBeTruthy();
  expect(screen.getByText("[901]: (remaining tool results)")).toBeTruthy();
  expect(p.cancel).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "停止当前任务" }));
  expect(p.cancel).toHaveBeenCalledTimes(1);
  expect(
    (screen.getByRole("button", { name: "处理中…" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  await act(async () => rejectStop(false));
  expect(await screen.findByText(repetitionWarning)).toBeTruthy();
  view.rerender(
    <Conversation
      {...p}
      session={{ ...running, status: "stopped" }}
      events={repeatedEvents()}
    />,
  );
  expect(screen.queryByText(repetitionWarning)).toBeNull();
});

it("clears repetition feedback on disconnect, history loading, completion and scope changes", async () => {
  const p = props();
  const running = { ...session("s"), status: "running" as const };
  const repeated = repeatedEvents();
  const view = renderWithStatus(
    <Conversation {...p} session={running} events={repeated} />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "状态提示（1）" }));
  expect(await screen.findByText(repetitionWarning)).toBeTruthy();
  view.rerender(
    <Conversation
      {...p}
      session={running}
      events={repeated}
      connected={false}
    />,
  );
  expect(screen.queryByText(repetitionWarning)).toBeNull();
  expect(
    (screen.getByRole("button", { name: "停止任务" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  view.rerender(
    <Conversation {...p} session={running} events={repeated} historyLoading />,
  );
  expect(screen.queryByText(repetitionWarning)).toBeNull();
  view.rerender(<Conversation {...p} session={running} events={repeated} />);
  expect(await screen.findByText(repetitionWarning)).toBeTruthy();
  view.rerender(
    <Conversation
      {...p}
      session={{ ...running, status: "completed" }}
      events={repeated}
    />,
  );
  expect(screen.queryByText(repetitionWarning)).toBeNull();
  view.rerender(
    <Conversation
      {...p}
      session={{ ...running, id: "other" }}
      events={repeated}
    />,
  );
  await waitFor(() => expect(screen.queryByText(repetitionWarning)).toBeNull());
});

it("keeps reading positions across session switches and resets only on reopening or recovery", async () => {
  const p = props();
  const positions = new Map<string, { top: number; follow: boolean }>();
  const aEvents: Event[] = [
    {
      seq: 1,
      at: 0,
      session_id: "a",
      event: { kind: "text", text: "Long history" },
    },
  ];
  const bEvents: Event[] = [{ ...aEvents[0], session_id: "b" }];
  const view = render(
    <Conversation
      {...p}
      session={session("a")}
      events={aEvents}
      readingScope="a-open-1"
      readingPositions={positions}
    />,
  );
  const el = view.container.querySelector(
    ".conversation-scroll",
  ) as HTMLDivElement;
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, value: 1500 },
    clientHeight: { configurable: true, value: 400 },
  });
  await waitFor(() => expect(el.getAttribute("aria-busy")).toBe("false"));
  el.scrollTop = 200;
  fireEvent.scroll(el);
  expect(positions.get("a-open-1")).toEqual({ top: 200, follow: false });
  view.rerender(
    <Conversation
      {...p}
      session={session("b")}
      events={bEvents}
      readingScope="b-open-1"
      readingPositions={positions}
    />,
  );
  await waitFor(() => expect(el.getAttribute("aria-busy")).toBe("false"));
  expect(el.scrollTop).toBe(1500);
  view.rerender(
    <Conversation
      {...p}
      session={session("a")}
      events={aEvents}
      readingScope="a-open-1"
      readingPositions={positions}
    />,
  );
  await waitFor(() => expect(el.getAttribute("aria-busy")).toBe("false"));
  expect(el.scrollTop).toBe(200);
  expect(screen.getByRole("button", { name: "回到最新" })).toBeTruthy();
  view.rerender(
    <Conversation
      {...p}
      session={session("a")}
      events={aEvents}
      readingScope="a-restored-2"
      readingPositions={positions}
    />,
  );
  await waitFor(() => expect(el.getAttribute("aria-busy")).toBe("false"));
  expect(el.scrollTop).toBe(1500);
  expect(screen.queryByRole("button", { name: "回到最新" })).toBeNull();
});

it("keeps connection failures in the status center, preserves drafts, and offers a concise retry after failure", () => {
  const p = props();
  const reconnect = vi.fn();
  const view = renderWithStatus(
    <Conversation
      {...p}
      connected={false}
      connecting
      reconnect={reconnect}
      session={session("a")}
    />,
  );
  expect(input().placeholder).toBe("正在准备…");
  expect(screen.queryByText("暂时无法连接")).toBeNull();
  expect(
    (screen.getByRole("button", { name: "发送任务" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  fireEvent.change(input(), { target: { value: "keep draft" } });
  expect(screen.getByText("正在准备")).toBeTruthy();
  view.rerender(
    <Conversation
      {...p}
      connected={false}
      connecting={false}
      connectionError="无法确认本机后台版本"
      reconnect={reconnect}
      session={session("a")}
    />,
  );
  expect(input().value).toBe("keep draft");
  expect(screen.queryByText("无法确认本机后台版本")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "状态提示（1）" }));
  expect(screen.getByText("无法确认本机后台版本")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "重新连接" }));
  expect(reconnect).toHaveBeenCalledOnce();
  view.rerender(
    <Conversation {...p} reconnect={reconnect} session={session("a")} />,
  );
  expect(screen.queryByText("暂时无法连接")).toBeNull();
  expect(input().value).toBe("keep draft");
});

it("keeps history concealed until it is fully loaded and positioned at the bottom", async () => {
  const p = props();
  const ready = vi.fn();
  const events = [
    {
      seq: 1,
      at: 0,
      session_id: "a",
      event: { kind: "text" as const, text: "Long final reply" },
    },
  ];
  const view = render(
    <Conversation
      {...p}
      session={session("a")}
      historyLoading
      onHistoryReady={ready}
      events={events}
    />,
  );
  const el = view.container.querySelector(
    ".conversation-scroll",
  ) as HTMLDivElement;
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, value: 2200 },
    clientHeight: { configurable: true, value: 400 },
  });
  expect(el.getAttribute("aria-busy")).toBe("true");
  expect(ready).not.toHaveBeenCalled();
  expect(screen.queryByText("正在加载")).toBeNull();
  expect(
    view.container.querySelector(".messages")?.getAttribute("aria-hidden"),
  ).toBe("true");
  view.rerender(
    <Conversation
      {...p}
      session={session("a")}
      historyLoading={false}
      onHistoryReady={ready}
      events={events}
    />,
  );
  await waitFor(() => expect(el.getAttribute("aria-busy")).toBe("false"));
  expect(el.scrollTop).toBe(2200);
  await waitFor(() => expect(ready).toHaveBeenCalledOnce());
  expect(screen.queryByText("正在加载")).toBeNull();
  expect(
    view.container.querySelector(".messages")?.getAttribute("aria-hidden"),
  ).toBe("false");
});

it("shows one reconnect action for a lost connection and preserves the draft", () => {
  const p = props();
  const reconnect = vi.fn();
  const view = renderWithStatus(<Conversation {...p} session={session("a")} />);
  fireEvent.change(input(), { target: { value: "保留未发送的消息" } });
  view.rerender(
    <Conversation
      {...p}
      session={session("a")}
      connected={false}
      connectionLost
      connectionError="连接已失效；请求可能已执行"
      reconnect={reconnect}
    />,
  );
  expect(screen.queryByText("连接已失效；请求可能已执行")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "状态提示（1）" }));
  expect(screen.getByText("连接已失效；请求可能已执行")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "重新连接" }));
  expect(reconnect).toHaveBeenCalledOnce();
  view.rerender(<Conversation {...p} session={session("a")} />);
  expect(input().value).toBe("保留未发送的消息");
  expect(p.send).not.toHaveBeenCalled();
});

const annotation: Annotation = {
  id: "first",
  quote: "原文",
  comment: "请解释",
  source: { message: 2, start: 0, end: 2 },
};
it.each(["claude", "codex", "traex", "opencode"])(
  "sends annotation-only followups for %s and preserves the draft on failure",
  async (agent) => {
    const p = props();
    p.send.mockResolvedValue(false);
    const key = JSON.stringify(["local", "a"]);
    p.drafts.update(key, { annotations: [annotation] });
    const view = render(
      <Conversation {...p} session={{ ...session("a"), agent }} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
    await waitFor(() => expect(p.send).toHaveBeenCalledTimes(1));
    expect(userMessageContent(p.send.mock.calls[0][0]).annotations).toEqual([
      annotation,
    ]);
    await screen.findByRole("button", { name: "1 条注释" });
    expect(p.drafts.get(key).annotations).toEqual([annotation]);
    view.rerender(
      <Conversation
        {...p}
        session={{ ...session("a"), agent }}
        connected={false}
      />,
    );
    expect(
      (screen.getByRole("button", { name: "发送任务" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(p.send).toHaveBeenCalledTimes(1);
  },
);

it("captures a rich-text selection, sends two annotations together, then reads them from persisted history", async () => {
  const p = props();
  const rectangle = {
    left: 100,
    right: 200,
    top: 250,
    bottom: 270,
    width: 100,
    height: 20,
  } as DOMRect;
  Range.prototype.getBoundingClientRect = () => rectangle;
  Range.prototype.getClientRects = () => [rectangle] as unknown as DOMRectList;
  const events: Event[] = [
    {
      seq: 1,
      at: 1,
      session_id: "a",
      event: { kind: "user", text: "问题", request_id: "r" },
    },
    {
      seq: 2,
      at: 2,
      session_id: "a",
      event: { kind: "text", text: "这段**原文**和另一条建议。" },
    },
    {
      seq: 3,
      at: 3,
      session_id: "a",
      event: { kind: "state", status: "completed", message: null },
    },
  ];
  const view = render(
    <Conversation {...p} session={session("a")} events={events} />,
  );
  await waitFor(() =>
    expect(
      view.container.querySelector('[data-history-loading="false"]'),
    ).toBeTruthy(),
  );
  const selected = screen.getByText("原文");
  const range = document.createRange();
  range.selectNodeContents(selected);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.mouseUp(selected);
  fireEvent.click(screen.getByRole("menuitem", { name: "添加注释" }));
  fireEvent.click(screen.getByRole("button", { name: "提交注释" }));
  const key = JSON.stringify(["local", "a"]);
  act(() =>
    p.drafts.update(key, {
      annotations: [
        ...p.drafts.get(key).annotations!,
        { ...annotation, id: "second" },
      ],
    }),
  );
  fireEvent.change(input(), { target: { value: "看看这两个问题" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  await waitFor(() => expect(p.send).toHaveBeenCalledTimes(1));
  const prompt = p.send.mock.calls[0][0];
  expect(userMessageContent(prompt).annotations.map((a) => a.comment)).toEqual([
    "",
    "请解释",
  ]);
  await waitFor(() => expect(p.drafts.get(key).annotations).toBeUndefined());
  view.rerender(
    <Conversation
      {...p}
      session={session("a")}
      events={[
        ...events,
        {
          seq: 4,
          at: 4,
          session_id: "a",
          event: { kind: "user", text: prompt, request_id: "new" },
        },
      ]}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "2 条注释" }));
  expect(screen.getByText("请解释")).toBeTruthy();
  expect(screen.getAllByText("用户评论：")).toHaveLength(1);
  expect(
    screen.queryByRole("button", { name: /编辑注释|删除注释/ }),
  ).toBeNull();
  expect(
    screen.getByText("看看这两个问题").closest(".user-message"),
  ).toBeTruthy();
});

it("keeps annotation drafts scoped and a newer edit survives an earlier acknowledgement", async () => {
  const p = props();
  const key = JSON.stringify(["local", "a"]);
  p.drafts.update(key, { annotations: [annotation] });
  let finish!: (value: boolean) => void;
  p.send.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const view = render(<Conversation {...p} session={session("a")} />);
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  expect(screen.queryByRole("button", { name: "1 条注释" })).toBeNull();
  view.rerender(<Conversation {...p} session={session("b")} />);
  expect(screen.queryByRole("button", { name: "1 条注释" })).toBeNull();
  act(() =>
    p.drafts.update(key, {
      annotations: [{ ...annotation, comment: "更新的评论" }],
    }),
  );
  await act(async () => finish(true));
  view.rerender(<Conversation {...p} session={session("a")} />);
  fireEvent.click(screen.getByRole("button", { name: "1 条注释" }));
  expect(screen.getByText("更新的评论")).toBeTruthy();
});

it("blocks native slash commands with annotations and leaves context intact", async () => {
  const p = props();
  p.drafts.update(JSON.stringify(["local", "a"]), {
    text: "/compact",
    annotations: [annotation],
  });
  render(<Conversation {...p} session={session("a")} />);
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  await screen.findByText("请先移除注释，再使用 Agent 原生命令。");
  expect(p.send).not.toHaveBeenCalled();
  expect(
    input().querySelector('[data-command-name="compact"]')?.textContent,
  ).toBe("compact");
});

it("keeps the reading anchor when older history is prepended without concealing the current transcript", async () => {
  const p = props();
  const positions = new Map<string, { top: number; follow: boolean }>();
  const latest: Event = {
    seq: 200,
    at: 0,
    session_id: "a",
    event: { kind: "text", text: "Latest" },
  };
  const view = render(
    <Conversation
      {...p}
      session={session("a")}
      events={[latest]}
      readingScope="a"
      readingPositions={positions}
    />,
  );
  const el = view.container.querySelector(
    ".conversation-scroll",
  ) as HTMLDivElement;
  let height = 1500;
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, get: () => height },
    clientHeight: { configurable: true, value: 400 },
  });
  // Commit a current layout measurement, then scroll away from the bottom.
  view.rerender(
    <Conversation
      {...p}
      session={session("a")}
      events={[latest]}
      readingScope="a"
      readingPositions={positions}
    />,
  );
  await waitFor(() => expect(el.getAttribute("aria-busy")).toBe("false"));
  el.scrollTop = 200;
  fireEvent.scroll(el);
  height = 2300;
  view.rerender(
    <Conversation
      {...p}
      session={session("a")}
      events={[
        { ...latest, seq: 100, event: { kind: "notice", text: "Earlier" } },
        latest,
      ]}
      readingScope="a"
      readingPositions={positions}
    />,
  );
  expect(el.scrollTop).toBe(1000);
  expect(positions.get("a")).toEqual({ top: 1000, follow: false });
  expect(el.getAttribute("aria-busy")).toBe("false");
});

const historyRow = (seq: number): Event => ({
  seq,
  at: 0,
  session_id: "a",
  event: { kind: "text", text: `History ${seq}` },
});

it("loads older pages serially until the visible history fills the viewport", async () => {
  const p = { ...props(), session: session("a"), hasEarlierHistory: true };
  const load = vi.fn().mockResolvedValue(undefined);
  let rows = [historyRow(300)];
  const view = render(
    <Conversation {...p} events={rows} loadEarlierHistory={load} />,
  );
  const el = view.container.querySelector(
    ".conversation-scroll",
  ) as HTMLDivElement;
  let height = 400;
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, get: () => height },
    clientHeight: { configurable: true, value: 400 },
  });
  await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  view.rerender(
    <Conversation
      {...p}
      events={rows}
      loadEarlierHistory={load}
      earlierHistoryLoading
    />,
  );
  expect(load).toHaveBeenCalledTimes(1);
  rows = [historyRow(200), ...rows];
  view.rerender(
    <Conversation {...p} events={rows} loadEarlierHistory={load} />,
  );
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  height = 700;
  rows = [historyRow(100), ...rows];
  view.rerender(
    <Conversation {...p} events={rows} loadEarlierHistory={load} />,
  );
  expect(load).toHaveBeenCalledTimes(2);
  expect(el.scrollTo).toHaveBeenLastCalledWith({ top: 700 });
  expect(screen.queryByRole("button", { name: "回到最新" })).toBeNull();
  expect(el.getAttribute("aria-busy")).toBe("false");
});

it("stops automatic filling on a failed cursor but keeps an explicit retry", async () => {
  const p = { ...props(), session: session("a"), hasEarlierHistory: true };
  const load = vi.fn().mockResolvedValue(undefined);
  const rows = [historyRow(300)];
  const view = render(
    <Conversation {...p} events={rows} loadEarlierHistory={load} />,
  );
  const el = view.container.querySelector(
    ".conversation-scroll",
  ) as HTMLDivElement;
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, value: 400 },
    clientHeight: { configurable: true, value: 400 },
  });
  await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  view.rerender(
    <Conversation
      {...p}
      events={rows}
      loadEarlierHistory={load}
      earlierHistoryLoading
    />,
  );
  // The loader reports failures through the status center and returns no new page.
  view.rerender(
    <Conversation
      {...p}
      events={[...rows, historyRow(301)]}
      loadEarlierHistory={load}
    />,
  );
  fireEvent(document, new Event("visibilitychange"));
  expect(load).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "加载之前的记录" }));
  expect(load).toHaveBeenCalledTimes(2);
  view.rerender(
    <Conversation
      {...p}
      events={[historyRow(100), ...rows]}
      loadEarlierHistory={load}
      hasEarlierHistory={false}
    />,
  );
  expect(load).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("button", { name: "加载之前的记录" })).toBeNull();
});

it.each([
  { settingsOpen: true },
  { connected: false },
  { historyLoading: true },
  { earlierHistoryLoading: true },
  { hasEarlierHistory: false },
])("does not fill an unavailable history view: %j", async (blocked) => {
  const p = {
    ...props(),
    session: session("a"),
    hasEarlierHistory: true,
    events: [historyRow(300)],
    loadEarlierHistory: vi.fn().mockResolvedValue(undefined),
  };
  const view = render(<Conversation {...p} {...blocked} />);
  const el = view.container.querySelector(
    ".conversation-scroll",
  ) as HTMLDivElement;
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, value: 400 },
    clientHeight: { configurable: true, value: 400 },
  });
  await act(async () => {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  expect(p.loadEarlierHistory).not.toHaveBeenCalled();
  view.rerender(<Conversation {...p} />);
  await waitFor(() => expect(p.loadEarlierHistory).toHaveBeenCalledTimes(1));
});

it("rechecks the viewport after resize or visibility changes and fences old observers", async () => {
  const callbacks = new Set<() => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: () => void) {
        callbacks.add(callback);
      }
      observe() {}
      disconnect() {
        callbacks.delete(this.callback);
      }
    },
  );
  const visibility = vi.spyOn(document, "visibilityState", "get");
  visibility.mockReturnValue("visible");
  try {
    const p = {
      ...props(),
      session: session("a"),
      hasEarlierHistory: true,
      events: [historyRow(300)],
      loadEarlierHistory: vi.fn().mockResolvedValue(undefined),
    };
    const view = render(<Conversation {...p} />);
    const initialObservers = callbacks.size;
    const el = view.container.querySelector(
      ".conversation-scroll",
    ) as HTMLDivElement;
    let viewport = 0;
    Object.defineProperties(el, {
      scrollHeight: { configurable: true, get: () => Math.max(600, viewport) },
      clientHeight: { configurable: true, get: () => viewport },
    });
    await act(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    await waitFor(() => {
      expect(el.getAttribute("aria-busy")).toBe("false");
      expect(callbacks.size).toBeGreaterThan(initialObservers);
    });
    expect(p.loadEarlierHistory).not.toHaveBeenCalled();
    viewport = 400;
    act(() => callbacks.forEach((callback) => callback()));
    expect(p.loadEarlierHistory).not.toHaveBeenCalled();
    visibility.mockReturnValue("hidden");
    viewport = 800;
    act(() => callbacks.forEach((callback) => callback()));
    expect(p.loadEarlierHistory).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    expect(p.loadEarlierHistory).toHaveBeenCalledTimes(1);
    act(() => callbacks.forEach((callback) => callback()));
    expect(p.loadEarlierHistory).toHaveBeenCalledTimes(1);
    const staleCallbacks = [...callbacks];
    view.rerender(
      <Conversation
        {...p}
        session={session("b")}
        events={[{ ...historyRow(200), session_id: "b" }]}
        historyLoading
      />,
    );
    act(() => staleCallbacks.forEach((callback) => callback()));
    expect(p.loadEarlierHistory).toHaveBeenCalledTimes(1);
  } finally {
    visibility.mockRestore();
  }
});

it("pauses follow when jumping to a turn and removes the old rail during a conversation switch", async () => {
  const p = props();
  const positions = new Map<string, { top: number; follow: boolean }>();
  const rows: Event[] = [
    {
      seq: 1,
      at: 0,
      session_id: "a",
      event: { kind: "user", text: "较早问题", request_id: "one" },
    },
    {
      seq: 2,
      at: 1000,
      session_id: "a",
      event: { kind: "text", text: "较早回复" },
    },
    {
      seq: 3,
      at: 2000,
      session_id: "a",
      event: { kind: "state", status: "completed", message: null },
    },
    {
      seq: 4,
      at: 3000,
      session_id: "a",
      event: { kind: "user", text: "正在处理的问题", request_id: "two" },
    },
    {
      seq: 5,
      at: 4000,
      session_id: "a",
      event: { kind: "text", text: "最新过程" },
    },
  ];
  const view = render(
    <Conversation
      {...p}
      session={session("a")}
      events={rows}
      readingScope="a"
      readingPositions={positions}
    />,
  );
  const el = view.container.querySelector<HTMLDivElement>(
    ".conversation-scroll",
  )!;
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, value: 1500 },
    clientHeight: { configurable: true, value: 400 },
  });
  await waitFor(() =>
    expect(screen.getByRole("navigation", { name: "对话轮次" })).toBeTruthy(),
  );
  const first = view.container.querySelector<HTMLElement>(
    '[data-turn-key="a:1"]',
  )!;
  first.getBoundingClientRect = () => new DOMRect(0, -el.scrollTop, 500, 500);
  el.getBoundingClientRect = () => new DOMRect(0, 0, 500, 400);
  const scrollTo = vi
    .spyOn(el, "scrollTo")
    .mockImplementation((options?: ScrollToOptions | number) => {
      if (typeof options === "object") el.scrollTop = options.top ?? 0;
    });
  fireEvent.click(screen.getByRole("button", { name: "跳转到：较早问题" }));
  expect(positions.get("a")).toEqual({ top: 0, follow: false });
  expect(screen.getByRole("button", { name: "回到最新" })).toBeTruthy();
  scrollTo.mockClear();
  view.rerender(
    <Conversation
      {...p}
      session={session("a")}
      events={[
        ...rows,
        {
          seq: 6,
          at: 5000,
          session_id: "a",
          event: { kind: "text", text: "继续输出" },
        },
      ]}
      readingScope="a"
      readingPositions={positions}
    />,
  );
  expect(scrollTo).not.toHaveBeenCalled();
  fireEvent.mouseEnter(
    screen.getByRole("button", { name: "跳转到：较早问题" }),
  );
  expect(screen.getByRole("tooltip")).toBeTruthy();
  view.rerender(
    <Conversation
      {...p}
      session={session("b")}
      events={rows}
      historyLoading
      readingScope="b"
      readingPositions={positions}
    />,
  );
  expect(screen.queryByRole("navigation", { name: "对话轮次" })).toBeNull();
  expect(screen.queryByRole("tooltip")).toBeNull();
});

it("opens the subagent panel instead of sending a chat message for list-agents", async () => {
  const state = props();
  const openSubagents = vi.fn();
  render(
    <Conversation
      {...state}
      session={session("s")}
      openSubagents={openSubagents}
    />,
  );
  fireEvent.change(input(), { target: { value: "/list-agents " } });
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(openSubagents).toHaveBeenCalledOnce();
  expect(state.send).not.toHaveBeenCalled();
  expect(input().value).toBe("");
});

it.each(["running", "waiting", "completed"] as const)(
  "opens local navigation during %s without sending or stopping the agent",
  (status) => {
    const state = props();
    const openSubagents = vi.fn();
    render(
      <Conversation
        {...state}
        session={{ ...session("s"), status }}
        openSubagents={openSubagents}
      />,
    );
    fireEvent.change(input(), { target: { value: "/agents " } });
    const button = screen.getByRole("button", { name: "打开子智能体" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    expect(openSubagents).toHaveBeenCalledOnce();
    expect(state.send).not.toHaveBeenCalled();
    expect(state.cancel).not.toHaveBeenCalled();
    expect(input().value).toBe("");
  },
);

it("opens the local panel even without a connected available agent", () => {
  const state = props();
  const openSubagents = vi.fn();
  render(
    <Conversation
      {...state}
      connected={false}
      available={false}
      agentSessionState="unknown"
      session={session("s")}
      openSubagents={openSubagents}
    />,
  );
  fireEvent.change(input(), { target: { value: "/list-agents " } });
  const button = screen.getByRole("button", { name: "打开子智能体" });
  expect((button as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(button);
  expect(openSubagents).toHaveBeenCalledOnce();
  expect(state.send).not.toHaveBeenCalled();
  expect(state.cancel).not.toHaveBeenCalled();
});

it.each([true, false])(
  "pending submission hides only its presentation and restores unaccepted content (accepted=%s)",
  async (accepted) => {
    const p = props();
    const key = JSON.stringify(["local", "pending"]);
    let finish!: (value: boolean) => void;
    p.send.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const view = render(<Conversation {...p} session={session("pending")} />);
    fireEvent.change(input(), { target: { value: "待确认的消息" } });
    fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
    view.rerender(
      <Conversation
        {...p}
        session={{ ...session("pending"), status: "running" }}
        events={[
          {
            seq: 1,
            at: 0,
            session_id: "pending",
            event: {
              kind: "user",
              request_id: "request",
              text: "待确认的消息",
            },
          },
        ]}
      />,
    );
    expect(input().value).toBe("");
    expect(p.drafts.get(key).text).toBe("待确认的消息");
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("正在发送任务"),
    );
    expect(screen.queryByText("等待响应")).toBeNull();
    expect(
      screen
        .getByRole("button", { name: "正在发送任务" })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(screen.queryByRole("button", { name: "停止任务" })).toBeNull();
    await act(async () => finish(accepted));
    expect(input().value).toBe(accepted ? "" : "待确认的消息");
    expect(p.drafts.get(key).text).toBe(accepted ? "" : "待确认的消息");
  },
);
it("restores submitted references and the skill preset after an unaccepted submission", async () => {
  const p = props();
  const key = JSON.stringify(["local", "pending-references"]);
  p.drafts.update(key, {
    text: "创建技能",
    skillCreator: true,
    references: {
      scope: "local:p:claude",
      entries: [{ name: "note.md", path: "note.md", directory: false }],
    },
  });
  let finish!: (value: boolean) => void;
  p.send.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  render(<Conversation {...p} session={session("pending-references")} />);
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  expect(input().value).toBe("");
  expect(document.querySelector('[data-reference-path="note.md"]')).toBeNull();
  expect(screen.queryByRole("group", { name: "已选择技能" })).toBeNull();
  expect(p.drafts.get(key).references.entries).toHaveLength(1);
  expect(p.drafts.get(key).skillCreator).toBe(true);
  await act(async () => finish(false));
  expect(inputText()).toBe("创建技能");
  expect(
    document.querySelector('[data-reference-path="note.md"]'),
  ).toBeTruthy();
  expect(screen.getByRole("group", { name: "已选择技能" })).toBeTruthy();
});
it("retains real reported thinking while the submission response is pending", async () => {
  const p = props();
  let finish!: (value: boolean) => void;
  p.send.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(
    <Conversation {...p} session={session("pending-thinking")} />,
  );
  fireEvent.change(input(), { target: { value: "检查项目" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  view.rerender(
    <Conversation
      {...p}
      session={{ ...session("pending-thinking"), status: "running" }}
      events={[
        {
          seq: 1,
          at: 0,
          session_id: "pending-thinking",
          event: { kind: "user", request_id: "r", text: "检查项目" },
        },
        {
          seq: 2,
          at: 1,
          session_id: "pending-thinking",
          event: { kind: "progress", phase: "thinking" },
        },
      ]}
    />,
  );
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe("正在思考"),
  );
  expect(input().value).toBe("");
  await act(async () => finish(true));
});
it("does not conceal another scope's draft during an earlier pending submission", async () => {
  const p = props();
  const nextKey = JSON.stringify(["remote", "b"]);
  p.drafts.update(nextKey, { text: "另一份草稿" });
  let finish!: (value: boolean) => void;
  p.send.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(<Conversation {...p} session={session("a")} />);
  fireEvent.change(input(), { target: { value: "已提交的草稿" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  view.rerender(<Conversation {...p} hostId="remote" session={session("b")} />);
  expect(input().value).toBe("另一份草稿");
  await act(async () => finish(true));
  expect(input().value).toBe("另一份草稿");
});
it("reveals the retained draft on disconnect without replaying an unconfirmed submission", async () => {
  const p = props();
  let finish!: (value: boolean) => void;
  p.send.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(<Conversation {...p} session={session("disconnect")} />);
  fireEvent.change(input(), { target: { value: "保留待核对的消息" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  expect(input().value).toBe("");
  view.rerender(
    <Conversation
      {...p}
      session={session("disconnect")}
      connected={false}
      connectionError="offline"
    />,
  );
  expect(input().value).toBe("保留待核对的消息");
  expect(p.send).toHaveBeenCalledTimes(1);
  await act(async () => finish(false));
  expect(input().value).toBe("保留待核对的消息");
});
it("does not hide a retargeted new-task draft behind a submission to another host and project", async () => {
  const p = props();
  let finish!: (value: boolean) => void;
  p.send.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(<Conversation {...p} />);
  fireEvent.change(input(), { target: { value: "切换目标后保留的草稿" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  expect(input().value).toBe("");
  view.rerender(<Conversation {...p} hostId="remote" projectId="other" />);
  expect(input().value).toBe("切换目标后保留的草稿");
  await act(async () => finish(true));
  expect(input().value).toBe("切换目标后保留的草稿");
});

it("keeps a pending send disabled when polling reports running, then sends the next turn once", async () => {
  const p = props();
  let finish!: (value: boolean) => void;
  p.send.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(<Conversation {...p} session={session("s")} />);
  fireEvent.change(input(), { target: { value: "first" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  view.rerender(
    <Conversation {...p} session={{ ...session("s"), status: "running" }} />,
  );
  const pending = screen.getByRole("button", {
    name: "正在发送任务",
  }) as HTMLButtonElement;
  expect(pending.disabled).toBe(true);
  fireEvent.click(pending);
  expect(p.cancel).not.toHaveBeenCalled();
  expect(p.send).toHaveBeenCalledTimes(1);
  await act(async () => finish(true));
  view.rerender(
    <Conversation {...p} session={{ ...session("s"), status: "completed" }} />,
  );
  fireEvent.change(input(), { target: { value: "second" } });
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "发送任务" })),
  );
  expect(p.send).toHaveBeenCalledTimes(2);
  expect(p.send).toHaveBeenLastCalledWith(
    "second",
    null,
    null,
    null,
    undefined,
    undefined,
    expect.objectContaining({ onLateAdmission: expect.any(Function) }),
  );
  expect(input().value).toBe("");
});
it("renders a question directly, submits once for its session and preserves panel navigation without a child summary card", async () => {
  const p = props();
  const answerQuestion = vi.fn();
  let finish!: () => void;
  answerQuestion.mockImplementation(
    () =>
      new Promise<void>((done) => {
        finish = done;
      }),
  );
  const question: Event = {
    seq: 2,
    at: 1,
    session_id: "s",
    event: {
      kind: "question",
      request_id: "question",
      tool_use_id: null,
      questions: [
        {
          id: "q0",
          text: "选择输出格式",
          header: "格式",
          multi_select: false,
          options: [
            { label: "摘要", description: "简短" },
            { label: "全文", description: "完整" },
          ],
        },
      ],
    },
  };
  const events: Event[] = [
    {
      seq: 1,
      at: 0,
      session_id: "s",
      event: { kind: "user", text: "评估项目", request_id: "send" },
    },
    question,
  ];
  const openSubagents = vi.fn();
  const view = render(
    <Conversation
      {...p}
      session={{ ...session("s"), status: "waiting" }}
      events={events}
      answerQuestion={answerQuestion}
      openSubagents={openSubagents}
    />,
  );
  expect(screen.getByText("等待你的回答")).toBeTruthy();
  expect(screen.queryByText(/是否允许/)).toBeNull();
  expect(screen.queryByRole("button", { name: "查看子智能体" })).toBeNull();
  fireEvent.click(await screen.findByRole("radio", { name: /全文/ }));
  fireEvent.click(screen.getByRole("button", { name: "提交回答" }));
  fireEvent.click(screen.getByRole("button", { name: "正在提交…" }));
  expect(answerQuestion).toHaveBeenCalledOnce();
  expect(answerQuestion).toHaveBeenCalledWith("question", [
    { question_id: "q0", option_indices: [1], text: null },
  ]);
  expect(p.approve).not.toHaveBeenCalled();
  expect(p.send).not.toHaveBeenCalled();
  view.rerender(
    <Conversation
      {...p}
      session={{ ...session("other"), status: "running" }}
      events={events}
      answerQuestion={answerQuestion}
      openSubagents={openSubagents}
    />,
  );
  await act(async () => finish());
  expect(screen.queryByRole("form", { name: "待回答问题" })).toBeNull();
});

it("can queue a follow-up while the current turn runs with a single composer action", async () => {
  const p = props();
  render(
    <Conversation
      {...p}
      session={{ ...session("a"), status: "running" }}
      events={[]}
    />,
  );
  const input = screen.getByRole("textbox", { name: "任务输入" });
  fireEvent.change(input, { target: { value: "Next task" } });
  // While a draft is present the composer offers exactly one action: queue.
  expect(screen.queryByRole("button", { name: "停止任务" })).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "加入队列" }));
  await waitFor(() =>
    expect(p.send).toHaveBeenCalledWith(
      "Next task",
      null,
      null,
      null,
      undefined,
      undefined,
      expect.objectContaining({ onLateAdmission: expect.any(Function) }),
    ),
  );
  expect(p.cancel).not.toHaveBeenCalled();
  // Clearing the draft turns the single action back into stop.
  fireEvent.change(input, { target: { value: "" } });
  expect(await screen.findByRole("button", { name: "停止任务" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "加入队列" })).toBeNull();
});

it.each([true, false])(
  "blocks queue editing while send confirmation is pending (accepted=%s)",
  async (accepted) => {
    const p = props();
    const entry = {
      request_id: "queued",
      text: "Queued instruction",
      model: null,
      effort: null,
      permission_mode: null,
      revision: 0,
      created_at: 1,
    };
    let finish!: (value: boolean) => void;
    p.send.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    mocks.request.mockImplementation(async (_, command) =>
      command.method === "message_queue"
        ? {
            kind: "message_queue",
            entries: [entry],
            paused: false,
            reason: null,
          }
        : { kind: "queued_message_taken", entry },
    );
    render(<Conversation {...p} session={session("pending-edit")} />);
    fireEvent.change(input(), { target: { value: "Submitted text" } });
    fireEvent.click(
      await screen.findByRole("button", {
        name: "排队消息更多操作：Queued instruction",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
    expect(
      (screen.getByRole("menuitem", { name: "编辑消息" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));
    expect(
      mocks.request.mock.calls.some(
        ([, r]) => r.method === "take_queued_message",
      ),
    ).toBe(false);
    await act(async () => finish(accepted));
    expect(input().value).toBe(accepted ? "" : "Submitted text");
    expect(
      (screen.getByRole("menuitem", { name: "编辑消息" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  },
);

it.each([true, false])(
  "waits for an earlier queue take before submitting and leaves another session available (taken=%s)",
  async (taken) => {
    const p = props();
    const entry = {
      request_id: "queued",
      text: "Queued instruction",
      model: null,
      effort: null,
      permission_mode: null,
      revision: 0,
      created_at: 1,
    };
    let finish!: (response: unknown) => void;
    mocks.request.mockImplementation(async (_, command) =>
      command.method === "take_queued_message"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : {
            kind: "message_queue",
            entries: command.session_id === "taking" ? [entry] : [],
            paused: false,
            reason: null,
          },
    );
    const view = render(<Conversation {...p} session={session("taking")} />);
    fireEvent.change(input(), { target: { value: "Existing draft" } });
    fireEvent.click(
      await screen.findByRole("button", {
        name: "排队消息更多操作：Queued instruction",
      }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));
    expect(input().disabled).toBe(true);
    expect(
      (screen.getByRole("button", { name: "发送任务" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
    expect(p.send).not.toHaveBeenCalled();
    view.rerender(<Conversation {...p} session={session("other")} />);
    expect(input().disabled).toBe(false);
    await act(async () =>
      finish(
        taken
          ? { kind: "queued_message_taken", entry }
          : { kind: "error", message: "未取回" },
      ),
    );
    expect(input().value).toBe("");
    view.rerender(<Conversation {...p} session={session("taking")} />);
    expect(input().disabled).toBe(false);
    expect(input().value).toBe(
      taken ? "Existing draft\n\nQueued instruction" : "Existing draft",
    );
    fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
    await waitFor(() => expect(p.send).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(input().value).toBe(""));
  },
);

it("keeps stop available while an empty composer waits for a queued message take", async () => {
  const p = props();
  const entry = {
    request_id: "queued",
    text: "Queued instruction",
    model: null,
    effort: null,
    permission_mode: null,
    revision: 0,
    created_at: 1,
  };
  let finish!: (response: unknown) => void;
  mocks.request.mockImplementation(async (_, command) =>
    command.method === "take_queued_message"
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : {
          kind: "message_queue",
          entries: [entry],
          paused: false,
          reason: null,
        },
  );
  render(
    <Conversation
      {...p}
      session={{ ...session("stop-take"), status: "running" }}
    />,
  );
  fireEvent.click(
    await screen.findByRole("button", {
      name: "排队消息更多操作：Queued instruction",
    }),
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));
  expect(input().disabled).toBe(true);
  const stop = screen.getByRole("button", {
    name: "停止任务",
  }) as HTMLButtonElement;
  expect(stop.disabled).toBe(false);
  fireEvent.click(stop);
  await waitFor(() => expect(p.cancel).toHaveBeenCalledTimes(1));
  await act(async () => finish({ kind: "queued_message_taken", entry }));
  expect(input().value).toBe("Queued instruction");
  expect(p.send).not.toHaveBeenCalled();
});

it("takes a queued message into the composer, retains existing draft, annotations and references, and resubmits it as a new queued message", async () => {
  const p = props();
  const old = { name: "existing.txt", path: "existing.txt", directory: false };
  const added = {
    name: "input.pdf",
    path: "/host/input.pdf",
    directory: false,
  };
  const entry = {
    request_id: "queued",
    text: referencePrompt(
      annotationPrompt("Queued instruction", [annotation]),
      [added],
    ),
    model: null,
    effort: null,
    permission_mode: null,
    revision: 0,
    created_at: 1,
  };
  let pending = [entry];
  mocks.request.mockImplementation(async (_, command) => {
    if (command.method === "message_queue")
      return {
        kind: "message_queue",
        entries: pending,
        paused: false,
        reason: null,
      };
    if (command.method === "take_queued_message") {
      pending = [];
      return { kind: "queued_message_taken", entry };
    }
    return { kind: "files", entries: [] };
  });
  const key = JSON.stringify(["local", "s"]);
  p.drafts.update(key, {
    text: "Existing draft",
    references: { scope: "local:p:claude", entries: [old] },
  });
  render(
    <Conversation {...p} session={{ ...session("s"), status: "running" }} />,
  );
  fireEvent.click(
    await screen.findByRole("button", {
      name: "排队消息更多操作：Queued instruction",
    }),
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));
  await waitFor(() =>
    expect(inputText()).toBe("Existing draft\n\nQueued instruction"),
  );
  expect(document.activeElement).toBe(input());
  expect(p.drafts.get(key).references.entries.map((e) => e.path)).toEqual([
    "existing.txt",
    "/host/input.pdf",
  ]);
  expect(p.send).not.toHaveBeenCalled();
  expect(p.drafts.get(key).annotations?.[0].comment).toBe(annotation.comment);
  const restoredAnnotations = p.drafts.get(key).annotations!;
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "加入队列" })),
  );
  expect(p.send).toHaveBeenCalledWith(
    referencePrompt(
      annotationPrompt(
        "Existing draft\n\nQueued instruction",
        restoredAnnotations,
      ),
      [
        { ...old, inlineOffset: 34 },
        { ...added, inlineOffset: 34 },
      ],
    ),
    null,
    null,
    null,
    undefined,
    undefined,
    expect.objectContaining({ onLateAdmission: expect.any(Function) }),
  );
});

it("retains draft and restored references when taking a queued message with an active project", async () => {
  const p = props();
  const project = {
    id: "p",
    hostId: "local",
    name: "Test",
    path: "/project",
  };
  const old = { name: "existing.txt", path: "existing.txt", directory: false };
  const queuedProjectRef = {
    name: "queued.rs",
    path: "src/queued.rs",
    directory: false,
    inlineOffset: 7,
  };
  const queuedExternalRef = {
    name: "input.pdf",
    path: "/host/input.pdf",
    directory: false,
  };
  const entry = {
    request_id: "queued",
    text: referencePrompt(
      annotationPrompt("Queued instruction", [annotation]),
      [queuedProjectRef, queuedExternalRef],
    ),
    model: null,
    effort: null,
    permission_mode: null,
    revision: 0,
    created_at: 1,
  };
  let pending = [entry];
  mocks.request.mockImplementation(async (_, command) => {
    if (command.method === "message_queue")
      return {
        kind: "message_queue",
        entries: pending,
        paused: false,
        reason: null,
      };
    if (command.method === "take_queued_message") {
      pending = [];
      return { kind: "queued_message_taken", entry };
    }
    return { kind: "files", entries: [] };
  });
  const key = JSON.stringify(["local", "s"]);
  p.drafts.update(key, {
    text: "Existing draft",
    references: { scope: "local:p:claude:/project", entries: [old] },
  });
  render(
    <Conversation
      {...p}
      project={project}
      session={{ ...session("s"), status: "running" }}
    />,
  );
  fireEvent.click(
    await screen.findByRole("button", {
      name: "排队消息更多操作：Queued instruction",
    }),
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));
  await waitFor(() =>
    expect(inputText()).toBe("Existing draft\n\nQueued instruction"),
  );
  expect(p.drafts.get(key).references.entries.map((e) => e.path)).toEqual([
    "existing.txt",
    "src/queued.rs",
    "/host/input.pdf",
  ]);
  const restoredAnnotations = p.drafts.get(key).annotations!;
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "加入队列" })),
  );
  expect(p.send).toHaveBeenCalledWith(
    referencePrompt(
      annotationPrompt(
        "Existing draft\n\nQueued instruction",
        restoredAnnotations,
      ),
      [
        { ...old, inlineOffset: 34 },
        { ...queuedProjectRef, inlineOffset: 23 },
        { ...queuedExternalRef, inlineOffset: 34 },
      ],
    ),
    null,
    null,
    null,
    undefined,
    undefined,
    expect.objectContaining({ onLateAdmission: expect.any(Function) }),
  );
});

it.each([
  { id: "traex", name: "Traex" },
  { id: "cursor", name: "Cursor Agent" },
])(
  "offers $name selection only for drafts and preserves draft text",
  ({ id, name }) => {
    const agents = [
      {
        id: "claude",
        name: "Claude Code",
        available: true,
        detail: "",
        provider_protocols: [],
      },
      {
        id,
        name,
        available: true,
        detail: "",
        provider_protocols: [],
      },
    ];
    const selectAgent = vi.fn();
    const draftProps = props();
    draftProps.drafts.update("new-task", { text: "keep my draft" });
    const view = render(
      <Conversation
        {...draftProps}
        agent={agents[0]}
        agents={agents}
        selectAgent={selectAgent}
      />,
    );
    fireEvent.click(screen.getByRole("combobox", { name: "Code Agent" }));
    fireEvent.click(screen.getByRole("option", { name }));
    expect(selectAgent).toHaveBeenCalledWith(id);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      "keep my draft",
    );
    view.rerender(
      <Conversation
        {...draftProps}
        agent={agents[1]}
        agents={agents}
        selectAgent={selectAgent}
      />,
    );
    expect(screen.getByText(`在 Test 中与 ${name} 一起工作。`)).toBeTruthy();
    view.rerender(
      <Conversation
        {...draftProps}
        agent={agents[1]}
        agents={agents}
        selectAgent={selectAgent}
        session={{ ...session("native"), agent: id }}
      />,
    );
    expect(screen.queryByRole("combobox", { name: "Code Agent" })).toBeNull();
    expect(screen.getByTitle(name)).toBeTruthy();
  },
);

it("preselects a removable Skill Creator preset without sending, and includes it only on explicit submission", async () => {
  const p = props();
  p.drafts.update("new-task", { skillCreator: true });
  render(<Conversation {...p} />);
  expect(screen.getByText("Skill Creator")).toBeTruthy();
  expect(document.activeElement).toBe(input());
  expect(p.send).not.toHaveBeenCalled();
  fireEvent.change(input(), { target: { value: "创建一个代码评审技能" } });
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(p.send).toHaveBeenCalled());
  expect(p.send.mock.calls[0][0]).toContain("~/.agents/skills/<skill-name>/");
  expect(p.send.mock.calls[0][0]).toContain("创建一个代码评审技能");
  expect(p.send.mock.calls[0][0]).toContain("不要写入项目级技能目录");
  await waitFor(() => expect(input().value).toBe(""));
  expect(screen.queryByRole("group", { name: "已选择技能" })).toBeNull();
});
it("provides an explicit working-directory action for a creator draft without a project", () => {
  const p = props();
  p.drafts.update("new-task", { skillCreator: true, text: "已有需求" });
  const view = render(
    <Conversation
      {...p}
      projectName={undefined}
      projectId={undefined}
      hostId="remote"
    />,
  );
  expect(screen.getByRole("group", { name: "已选择技能" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "选择工作目录" }));
  expect(p.openProject).toHaveBeenCalledTimes(1);
  expect(p.send).not.toHaveBeenCalled();
  expect(input().value).toBe("已有需求");
  view.rerender(<Conversation {...p} hostId="remote" />);
  expect(screen.queryByRole("button", { name: "选择工作目录" })).toBeNull();
  expect(input().value).toBe("已有需求");
  expect(document.activeElement).toBe(input());
});
it("removing Skill Creator preserves the user's draft and normal send behavior", async () => {
  const p = props();
  p.drafts.update("new-task", { skillCreator: true, text: "已有草稿" });
  render(<Conversation {...p} />);
  fireEvent.click(screen.getByRole("button", { name: "移除 Skill Creator" }));
  expect(screen.queryByText("Skill Creator")).toBeNull();
  expect(input().value).toBe("已有草稿");
  expect(document.activeElement).toBe(input());
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(p.send).toHaveBeenCalled());
  expect(p.send.mock.calls[0][0]).toBe("已有草稿");
});

it("keeps the composer empty after an accepted send once execution starts", async () => {
  const p = props();
  const key = JSON.stringify(["local", "run"]);
  let finish!: (value: boolean) => void;
  p.send.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(<Conversation {...p} session={session("run")} />);
  fireEvent.change(input(), { target: { value: "开始执行的任务" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  // Admission lands after the turn already started streaming events.
  view.rerender(
    <Conversation
      {...p}
      session={{ ...session("run"), status: "running" }}
      events={[
        {
          seq: 1,
          at: 0,
          session_id: "run",
          event: {
            kind: "user",
            request_id: "r1",
            text: "开始执行的任务",
          },
        },
        {
          seq: 2,
          at: 1,
          session_id: "run",
          event: { kind: "text", text: "正在处理…" },
        },
      ]}
    />,
  );
  await act(async () => finish(true));
  expect(input().value).toBe("");
  expect(p.drafts.get(key).text).toBe("");
  // And it stays empty as more execution events arrive.
  view.rerender(
    <Conversation
      {...p}
      session={{ ...session("run"), status: "running" }}
      events={[
        {
          seq: 1,
          at: 0,
          session_id: "run",
          event: { kind: "user", request_id: "r1", text: "开始执行的任务" },
        },
        {
          seq: 2,
          at: 1,
          session_id: "run",
          event: { kind: "text", text: "正在处理…" },
        },
        {
          seq: 3,
          at: 2,
          session_id: "run",
          event: { kind: "tool", id: "t1", name: "Bash", input: {} },
        },
        {
          seq: 4,
          at: 3,
          session_id: "run",
          event: {
            kind: "tool_result",
            id: "t1",
            content: "ok",
            is_error: false,
          },
        },
      ]}
    />,
  );
  expect(input().value).toBe("");
  expect(p.drafts.get(key).text).toBe("");
});

it("keeps the composer empty when a new-task submission migrates into its created session", async () => {
  const p = props();
  let finish!: (value: boolean) => void;
  p.send.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  // New task: no session yet.
  const view = render(<Conversation {...p} session={undefined} />);
  fireEvent.change(input(), { target: { value: "新任务的第一条消息" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  act(() => p.send.mock.calls[0][6].onSessionCreated("created"));
  // The session materializes (persistSession) and execution starts streaming.
  view.rerender(
    <Conversation
      {...p}
      session={{ ...session("created"), status: "running" }}
      events={[
        {
          seq: 1,
          at: 0,
          session_id: "created",
          event: {
            kind: "user",
            request_id: "r1",
            text: "新任务的第一条消息",
          },
        },
        {
          seq: 2,
          at: 1,
          session_id: "created",
          event: { kind: "text", text: "开始执行…" },
        },
      ]}
    />,
  );
  await act(async () => finish(true));
  expect(input().value).toBe("");
  expect(p.drafts.get("new-task").text).toBe("");
  expect(p.drafts.get(JSON.stringify(["local", "created"])).text).toBe("");
});

it("clears rich-mode text, inline references, and attachments when a new-task session resolves with a custom provider selection", async () => {
  const p = props();
  let finish!: (value: boolean) => void;
  p.send.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const scope = "local:p:claude";
  p.drafts.update("new-task", {
    text: "你看 这个主题\n1. 你需要按照这个json来配置\n2. 左侧的侧边菜单和右侧的对话岛看着层次感太强了\n3. 整体的文字颜色有点太过于强调色了？",
    references: {
      scope,
      entries: [
        {
          name: "continue",
          path: "continue",
          directory: true,
          inlineOffset: 3,
        },
        {
          name: "atom-material.json",
          path: "/tmp/atom-material.json",
          directory: false,
          attachmentKind: "file",
        },
      ],
    },
  });
  const view = render(<Conversation {...p} session={undefined} />);
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  act(() => p.send.mock.calls[0][6].onSessionCreated("created-provider"));
  // The created session materializes with a custom provider_selection (changing
  // Composer's catalogScope) while send_queued is still awaiting confirmation.
  const createdSession = {
    ...session("created-provider"),
    status: "running" as const,
    provider_selection: {
      mode: "provider" as const,
      provider_id: "relay",
    },
    provider_name: "Relay",
  };
  view.rerender(
    <Conversation
      {...p}
      session={createdSession}
      events={[
        {
          seq: 1,
          at: 0,
          session_id: "created-provider",
          event: {
            kind: "user",
            request_id: "r1",
            text: "你看 这个主题",
          },
        },
      ]}
    />,
  );
  await act(async () => finish(true));
  await act(async () => {});
  const createdKey = JSON.stringify(["local", "created-provider"]);
  expect(p.drafts.get("new-task").text).toBe("");
  expect(p.drafts.get("new-task").references.entries).toEqual([]);
  expect(p.drafts.get(createdKey).text).toBe("");
  expect(p.drafts.get(createdKey).references.entries).toEqual([]);
  expect(input().value).toBe("");
});

it("a stale IME-style input event cannot refill the composer after submission", async () => {
  const p = props();
  const key = JSON.stringify(["local", "ime"]);
  let finish!: (value: boolean) => void;
  p.send.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  render(<Conversation {...p} session={session("ime")} />);
  fireEvent.change(input(), { target: { value: "带输入法的消息" } });
  const original = input();
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  // Conceal starts: the textarea remounts, so the old node keeps no IME
  // composition state for the engine to replay after re-enabling.
  const concealed = input();
  expect(concealed).not.toBe(original);
  expect(concealed.value).toBe("");
  // An engine replaying the composition into the detached node cannot reach
  // the draft store; the same text through the live node is a no-op anyway.
  fireEvent.change(original, { target: { value: "带输入法的消息" } });
  fireEvent.change(concealed, { target: { value: "带输入法的消息" } });
  expect(p.drafts.get(key).text).toBe("带输入法的消息");
  await act(async () => finish(true));
  // The accepted submission resolves after execution started.
  await act(async () => {});
  const restored = input();
  expect(restored).not.toBe(concealed);
  expect(restored.value).toBe("");
  expect(p.drafts.get(key).text).toBe("");
});

it("keeps the selected tool image open when paging into the middle of its turn", async () => {
  URL.createObjectURL = vi.fn(() => "blob:history-image");
  URL.revokeObjectURL = vi.fn();
  const image: Event = {
    seq: 300,
    session_id: "a",
    at: 0,
    event: {
      kind: "tool_result",
      id: "image-tool",
      is_error: false,
      content: [
        { type: "image", mime_type: "image/png", data_base64: "iVBORw0KGgo=" },
      ],
    },
  };
  const p = { ...props(), session: session("a"), hasEarlierHistory: true };
  const view = render(
    <Conversation {...p} events={[image]} earlierHistoryLoading />,
  );
  const el = view.container.querySelector(".conversation-scroll")!;
  await waitFor(() => expect(el.getAttribute("aria-busy")).toBe("false"));
  fireEvent.click(
    screen.getByRole("button", { name: "放大图片 工具输出图片 1" }),
  );
  const modal = screen.getByRole("dialog");
  await within(modal).findByRole("img");
  view.rerender(<Conversation {...p} events={[historyRow(100), image]} />);
  expect(screen.queryByRole("dialog")).toBe(modal);
  await within(modal).findByRole("img");
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "放大图片 工具输出图片 1" }),
    ),
  );
});

it.each(["finish", "close", "remove", "switch", "retry"] as const)(
  "preserves a pending Markdown image dialog across history paging: %s",
  async (ending) => {
    URL.createObjectURL = vi.fn(() => "blob:markdown-history");
    URL.revokeObjectURL = vi.fn();
    const response = {
      kind: "source_preview",
      data: [137, 80, 78, 71],
      mime_type: "image/png",
      size: 4,
      next: 4,
      has_more: false,
    };
    let finish!: (value: typeof response) => void;
    let reads = 0;
    mocks.request.mockImplementation((_host, request) => {
      if (request.method !== "preview_source")
        return Promise.resolve({ kind: "files", entries: [] });
      reads++;
      return reads === 1
        ? Promise.resolve(response)
        : new Promise<typeof response>((resolve) => {
            finish = resolve;
          });
    });
    const image: Event = {
      seq: 300,
      at: 0,
      session_id: "a",
      event: { kind: "text", text: "![graph](./graph.png)" },
    };
    const notice: Event = {
      seq: 100,
      at: 0,
      session_id: "a",
      event: { kind: "notice", text: "Earlier history" },
    };
    const p = { ...props(), session: session("a"), hasEarlierHistory: true };
    const view = render(
      <Conversation {...p} events={[image]} earlierHistoryLoading />,
    );
    const trigger = await screen.findByRole("button", {
      name: "放大图片 graph",
    });
    fireEvent.click(trigger);
    const modal = screen.getByRole("dialog");
    // The replacement owner is off-screen: selection must resume its read
    // without waiting for an intersection callback.
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    view.rerender(<Conversation {...p} events={[notice, image]} />);
    expect(screen.queryByRole("dialog")).toBe(modal);
    await waitFor(() => expect(reads).toBe(2));
    expect(within(modal).getByText("正在读取图片…")).toBeTruthy();
    if (ending !== "finish" && ending !== "retry") {
      if (ending === "close") {
        const placeholder = view.container.querySelector(
          ".message-image-placeholder",
        )!.parentElement;
        fireEvent.keyDown(document.activeElement!, { key: "Escape" });
        await waitFor(() => expect(document.activeElement).toBe(placeholder));
      } else {
        view.rerender(
          <Conversation
            {...p}
            session={session(ending === "switch" ? "b" : "a")}
            events={ending === "switch" ? [notice, image] : [notice]}
          />,
        );
      }
      expect(screen.queryByRole("dialog")).toBeNull();
      await act(async () => finish(response));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:markdown-history");
      return;
    }
    await act(async () => finish(response));
    expect(screen.getByRole("dialog")).toBe(modal);
    expect(within(modal).getByRole("img").getAttribute("src")).toBe(
      "blob:markdown-history",
    );
    if (ending === "retry") {
      fireEvent.error(within(modal).getByRole("img"));
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      const retry = within(view.container).getByRole("button", {
        name: "重试",
      });
      expect(within(view.container).getByRole("alert").textContent).toContain(
        "图片格式无法解码",
      );
      expect(reads).toBe(2);
      fireEvent.click(retry);
      await waitFor(() => expect(reads).toBe(3));
      await act(async () => finish(response));
      expect(
        within(view.container).getByRole("button", { name: "放大图片 graph" }),
      ).toBeTruthy();
      expect(URL.createObjectURL).toHaveBeenCalledTimes(3);
      expect(screen.queryByRole("dialog")).toBeNull();
      return;
    }
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "放大图片 graph" }),
      ),
    );
    expect(document.activeElement).not.toBe(trigger);
    fireEvent.click(document.activeElement!);
    view.rerender(<Conversation {...p} events={[notice]} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);

it("continues filling history until upward scrolling can leave the follow threshold", async () => {
  const p = { ...props(), session: session("a"), hasEarlierHistory: true };
  const load = vi.fn().mockResolvedValue(undefined);
  let rows = [historyRow(300)];
  const view = render(
    <Conversation {...p} events={rows} loadEarlierHistory={load} />,
  );
  const el = view.container.querySelector(
    ".conversation-scroll",
  ) as HTMLDivElement;
  let height = 400;
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, get: () => height },
    clientHeight: { configurable: true, value: 400 },
  });
  await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  height = 440;
  rows = [historyRow(200), ...rows];
  view.rerender(
    <Conversation {...p} events={rows} loadEarlierHistory={load} />,
  );
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  height = 490;
  rows = [historyRow(100), ...rows];
  view.rerender(
    <Conversation {...p} events={rows} loadEarlierHistory={load} />,
  );
  expect(load).toHaveBeenCalledTimes(2);
  el.scrollTop = 0;
  fireEvent.scroll(el);
  expect(load).toHaveBeenCalledTimes(3);
  expect(screen.getByRole("button", { name: "回到最新" })).toBeTruthy();
  // Normal feed scrolling hides the manual load button and auto-chains if still near top
  expect(screen.queryByRole("button", { name: "加载之前的记录" })).toBeNull();
  height = 600;
  rows = [historyRow(50), ...rows];
  view.rerender(
    <Conversation {...p} events={rows} loadEarlierHistory={load} />,
  );
  // scrollTop became 110 (< 320px prefetch zone), so next screen prefetches automatically
  await waitFor(() => expect(load).toHaveBeenCalledTimes(4));
});

it.each([
  ["codex", "side"],
  ["claude", "side"],
  ["claude", "btw"],
])(
  "moves a %s /%s question to a separate draft while the main turn runs",
  async (agent, command) => {
    const p = props();
    const openSideChat = vi.fn().mockResolvedValue(true);
    render(
      <Conversation
        {...p}
        openSideChat={openSideChat}
        session={{ ...session("main"), agent, status: "running" }}
      />,
    );
    fireEvent.change(input(), {
      target: { value: `/${command} 这里为什么需要锁？` },
    });
    fireEvent.click(screen.getByRole("button", { name: "打开任务分支" }));
    expect(openSideChat).toHaveBeenCalledWith("这里为什么需要锁？");
    expect(p.send).not.toHaveBeenCalled();
    expect(p.cancel).not.toHaveBeenCalled();
    await waitFor(() => expect(input().value).toBe(""));
  },
);

it("quotes selected reply text and falls back to the full reply for an unrelated selection", async () => {
  const p = props();
  const openSideChat = vi.fn();
  const events: Event[] = [
    {
      seq: 1,
      at: 1,
      session_id: "main",
      event: { kind: "user", text: "用户的问题", request_id: "r" },
    },
    {
      seq: 2,
      at: 2,
      session_id: "main",
      event: { kind: "text", text: "需要锁来防止并发写入。" },
    },
    {
      seq: 3,
      at: 3,
      session_id: "main",
      event: { kind: "state", status: "completed", message: null },
    },
  ];
  render(
    <Conversation
      {...p}
      quoteInSideChat={openSideChat}
      session={{ ...session("main"), agent: "traex" }}
      events={events}
    />,
  );
  const ask = await screen.findByRole("button", { name: "在任务分支中追问" });
  const selection = window.getSelection()!;
  const reply = screen.getByText("需要锁来防止并发写入。").firstChild!;
  selection.setBaseAndExtent(reply, 2, reply, 3);
  fireEvent.click(ask);
  expect(openSideChat).toHaveBeenLastCalledWith("锁");

  const user = screen.getByText("用户的问题").firstChild!;
  selection.setBaseAndExtent(user, 0, user, 2);
  fireEvent.click(ask);
  expect(openSideChat).toHaveBeenLastCalledWith("需要锁来防止并发写入。");
  expect(p.send).not.toHaveBeenCalled();
});

it("keeps a queued retry timeout alert when earlier history backfills an older receipt", async () => {
  const p = props();
  let rejectDispatch!: (cause: Error) => void;
  let entries = [
    {
      request_id: "q",
      text: "Retry queued prompt",
      model: null,
      effort: null,
      permission_mode: null,
      revision: 4,
      created_at: 1,
    },
  ];
  mocks.request.mockImplementation(async (_, command) => {
    if (command.method === "message_queue") {
      return {
        kind: "message_queue",
        entries,
        paused: true,
        reason: "消息未被 Agent 接收，已退回队列：steering rejected",
      };
    }
    if (command.method === "dispatch_queued_message") {
      return new Promise((_, reject) => {
        rejectDispatch = reject;
      });
    }
    return { kind: "ok" };
  });
  const latestPage: Event[] = [
    {
      seq: 50,
      at: 50,
      session_id: "main",
      event: {
        kind: "notice",
        text: "消息未被 Agent 接收，已退回队列：steering rejected",
      },
    },
  ];
  const view = renderWithStatus(
    <Conversation
      {...p}
      session={{ ...session("main"), agent: "traex", status: "running" }}
      events={latestPage}
      hasEarlierHistory
    />,
  );
  fireEvent.click(
    await screen.findByRole("button", {
      name: "发送排队消息：Retry queued prompt",
    }),
  );
  await act(async () =>
    rejectDispatch(new Error("队列操作结果待确认，请刷新后核对")),
  );
  const queueRegion = screen.getByRole("region", { name: "待发送消息" });
  expect(within(queueRegion).getByRole("alert").textContent).toContain(
    "队列操作结果待确认，请刷新后核对",
  );

  // Simulate loadEarlierHistory prepending the earlier attempt's receipt (seq=10).
  const withBackfilledReceipt: Event[] = [
    {
      seq: 10,
      at: 10,
      session_id: "main",
      event: {
        kind: "queued_message_sent",
        request_id: "q",
        text: "Retry queued prompt",
      },
    },
    ...latestPage,
  ];
  view.rerender(
    <Conversation
      {...p}
      session={{ ...session("main"), agent: "traex", status: "running" }}
      events={withBackfilledReceipt}
      hasEarlierHistory={false}
    />,
  );
  await act(async () => {
    await Promise.resolve();
  });
  expect(within(queueRegion).getByRole("alert").textContent).toContain(
    "队列操作结果待确认，请刷新后核对",
  );

  // Only a genuinely newer receipt (>50) after the entry leaves revision=4 clears it.
  entries = [];
  view.rerender(
    <Conversation
      {...p}
      session={{ ...session("main"), agent: "traex", status: "running" }}
      events={[
        ...withBackfilledReceipt,
        {
          seq: 55,
          at: 55,
          session_id: "main",
          event: {
            kind: "queued_message_sent",
            request_id: "q",
            text: "Retry queued prompt",
          },
        },
      ]}
      hasEarlierHistory={false}
    />,
  );
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "待发送消息" })).toBeNull(),
  );
});

it("displays, removes, guards slash commands, and submits side-chat quotes added to the main conversation", async () => {
  const p = props();
  const currentSession = session("main");
  const draftKey = JSON.stringify(["local", "main"]);
  p.drafts.update(draftKey, {
    quotes: ["第一段侧聊结论", "第二段多余片段"],
  });
  render(<Conversation {...p} session={currentSession} />);

  expect(screen.getByLabelText("引用的文本片段")).toBeTruthy();
  expect(screen.getByText("第一段侧聊结论")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "移除文本片段 2" }));
  expect(screen.queryByText("第二段多余片段")).toBeNull();

  // Guard native slash commands while quoted snippets are attached.
  fireEvent.change(input(), { target: { value: "/compact" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  expect(
    await screen.findByText("请先移除引用的文本片段，再使用 Agent 原生命令。"),
  ).toBeTruthy();
  expect(p.send).not.toHaveBeenCalled();

  // Submitting with empty prose uses the main-conversation quote prompt and clears quotes.
  fireEvent.keyDown(input(), { key: "Backspace" });
  expect(input().value).toBe("");
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  await waitFor(() =>
    expect(p.send).toHaveBeenCalledWith(
      forwardedQuotePrompt("> 第一段侧聊结论\n\n请结合以上任务分支内容继续。", {
        count: 1,
        placement: "leading",
      }),
      null,
      null,
      null,
      undefined,
      undefined,
      expect.objectContaining({ onLateAdmission: expect.any(Function) }),
    ),
  );
  await waitFor(() => expect(p.drafts.get(draftKey).quotes).toBeUndefined());
});

it("keeps scrollTop anchored when adding or clearing annotations resizes the viewport on an idle turn", async () => {
  const resizeCallbacks = new Set<() => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: () => void) {
        resizeCallbacks.add(callback);
      }
      observe() {}
      disconnect() {
        resizeCallbacks.delete(this.callback);
      }
    },
  );
  const rectangle = {
    left: 100,
    right: 200,
    top: 250,
    bottom: 270,
    width: 100,
    height: 20,
  } as DOMRect;
  Range.prototype.getBoundingClientRect = () => rectangle;
  Range.prototype.getClientRects = () => [rectangle] as unknown as DOMRectList;

  try {
    const p = props();
    const events: Event[] = [
      {
        seq: 1,
        at: 1,
        session_id: "a",
        event: { kind: "user", text: "问题", request_id: "r" },
      },
      {
        seq: 2,
        at: 2,
        session_id: "a",
        event: { kind: "text", text: "这是一段需要**重点核对**的分析结论。" },
      },
      {
        seq: 3,
        at: 3,
        session_id: "a",
        event: { kind: "state", status: "completed", message: null },
      },
    ];
    let currentScrollHeight = 2000;
    let currentClientHeight = 600;
    let currentScrollTop = 1400;

    const view = render(
      <Conversation {...p} session={session("a")} events={events} />,
    );
    const el = view.container.querySelector(
      ".conversation-scroll",
    ) as HTMLDivElement;
    const scrollToSpy = vi.fn(({ top }: { top?: number }) => {
      if (typeof top === "number") {
        currentScrollTop = Math.min(
          top,
          Math.max(0, currentScrollHeight - currentClientHeight),
        );
      }
    });
    Object.defineProperties(el, {
      scrollHeight: { configurable: true, get: () => currentScrollHeight },
      clientHeight: { configurable: true, get: () => currentClientHeight },
      scrollTop: {
        configurable: true,
        get: () => currentScrollTop,
        set: (val: number) => {
          currentScrollTop = val;
        },
      },
      scrollTo: { configurable: true, value: scrollToSpy },
    });

    await act(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    await waitFor(() => expect(el.getAttribute("aria-busy")).toBe("false"));
    // Prime ResizeObserver baseline at (scrollHeight=2000, clientHeight=600)
    act(() => resizeCallbacks.forEach((cb) => cb()));

    // User scrolls 60px above bottom (still within FOLLOW_THRESHOLD = 90, so follow === true)
    currentScrollTop = 1340;
    fireEvent.scroll(el);
    scrollToSpy.mockClear();

    // Select text and save an annotation -> Composer grows by 34px, shrinking clientHeight 600 -> 566
    const target = screen.getByText("重点核对");
    const range = document.createRange();
    range.selectNodeContents(target);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.mouseUp(target);
    fireEvent.click(screen.getByRole("menuitem", { name: "添加注释" }));
    fireEvent.click(screen.getByRole("button", { name: "提交注释" }));
    currentClientHeight = 566;
    act(() => resizeCallbacks.forEach((cb) => cb()));

    expect(scrollToSpy).not.toHaveBeenCalled();
    expect(currentScrollTop).toBe(1340);

    // Clear annotations -> Composer shrinks back, growing clientHeight 566 -> 600
    fireEvent.click(screen.getByRole("button", { name: "移除全部注释" }));
    await act(async () => {});
    currentClientHeight = 600;
    act(() => resizeCallbacks.forEach((cb) => cb()));

    expect(scrollToSpy).not.toHaveBeenCalled();
    expect(currentScrollTop).toBe(1340);

    // Genuine message content growth (e.g. async diagram/image load) still scrolls when following
    currentScrollHeight = 2120;
    act(() => resizeCallbacks.forEach((cb) => cb()));
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 2120 });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("preserves exact user prose order when taking back a queued message with blockquotes alongside existing draft text", async () => {
  const p = props();
  const entry = {
    request_id: "queued-quote-order",
    text: "> Error: connection reset by peer\n\n为什么这段日志会报错？",
    model: null,
    effort: null,
    permission_mode: null,
    revision: 0,
    created_at: 1,
  };
  let pending = [entry];
  mocks.request.mockImplementation(async (_, command) => {
    if (command.method === "message_queue") {
      return {
        kind: "message_queue",
        entries: pending,
        paused: false,
        reason: null,
      };
    }
    if (command.method === "take_queued_message") {
      pending = [];
      return { kind: "queued_message_taken", entry };
    }
    return { kind: "files", entries: [] };
  });

  const draftKey = JSON.stringify(["local", "s"]);
  p.drafts.update(draftKey, { text: "先补充一个背景前提：" });

  render(
    <Conversation {...p} session={{ ...session("s"), status: "running" }} />,
  );
  expect(screen.queryByText(/来自任务分支/)).toBeNull();
  fireEvent.click(
    await screen.findByRole("button", {
      name: /排队消息更多操作：> Error: connection reset by peer\s+为什么这段日志会报错？/,
    }),
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));

  await waitFor(() =>
    expect(p.drafts.get(draftKey)).toMatchObject({
      text: "先补充一个背景前提：\n\n> Error: connection reset by peer\n\n为什么这段日志会报错？",
      quotes: undefined,
    }),
  );
  expect(screen.queryByLabelText("引用的文本片段")).toBeNull();
});

it("preserves Side Chat quote provenance when taking a genuinely forwarded queued message back and resending", async () => {
  const p = props();
  const entry = {
    request_id: "queued-side-quote",
    text: forwardedQuotePrompt("> 侧聊排查结论\n\n请按这个方案调整", {
      count: 1,
      placement: "leading",
    }),
    model: null,
    effort: null,
    permission_mode: null,
    revision: 0,
    created_at: 1,
  };
  let pending = [entry];
  mocks.request.mockImplementation(async (_, command) => {
    if (command.method === "message_queue") {
      return {
        kind: "message_queue",
        entries: pending,
        paused: false,
        reason: null,
      };
    }
    if (command.method === "take_queued_message") {
      pending = [];
      return { kind: "queued_message_taken", entry };
    }
    return { kind: "files", entries: [] };
  });

  const draftKey = JSON.stringify(["local", "s"]);
  render(
    <Conversation {...p} session={{ ...session("s"), status: "running" }} />,
  );
  expect(await screen.findByText(/来自任务分支/)).toBeTruthy();

  fireEvent.click(
    screen.getByRole("button", {
      name: "排队消息更多操作：请按这个方案调整",
    }),
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));

  await waitFor(() =>
    expect(p.drafts.get(draftKey)).toMatchObject({
      text: "请按这个方案调整",
      quotes: ["侧聊排查结论"],
    }),
  );
  expect(screen.getByLabelText("引用的文本片段")).toBeTruthy();

  fireEvent.change(input(), {
    target: { value: "请按这个方案调整并补测试" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "加入队列" }));
  });
  expect(p.send).toHaveBeenCalledWith(
    forwardedQuotePrompt("> 侧聊排查结论\n\n请按这个方案调整并补测试", {
      count: 1,
      placement: "leading",
    }),
    null,
    null,
    null,
    undefined,
    undefined,
    expect.objectContaining({ onLateAdmission: expect.any(Function) }),
  );
});

it("marks launch-receipt background tasks as unconfirmed instead of completed when Conversation disconnects", async () => {
  const p = props();
  const bgEvents = [
    {
      seq: 1,
      session_id: "s",
      at: 1000,
      event: { kind: "user" as const, text: "run suite", request_id: "r1" },
    },
    {
      seq: 1.5,
      session_id: "s",
      at: 1500,
      event: {
        kind: "tool" as const,
        id: "read-1",
        name: "Read",
        input: { file_path: "README.md" },
      },
    },
    {
      seq: 1.6,
      session_id: "s",
      at: 1600,
      event: {
        kind: "tool_result" as const,
        id: "read-1",
        content: "ok",
        is_error: false,
      },
    },
    {
      seq: 2,
      session_id: "s",
      at: 2000,
      event: {
        kind: "tool" as const,
        id: "bg-tool-1",
        name: "Bash",
        input: {
          description: "Run long benchmark",
          command: "python3 bench.py",
          run_in_background: true,
        },
      },
    },
    {
      seq: 3,
      session_id: "s",
      at: 3000,
      event: {
        kind: "tool_result" as const,
        id: "bg-tool-1",
        content: "Command running in background with ID: bg-bench-1",
        is_error: false,
      },
    },
    {
      seq: 4,
      session_id: "s",
      at: 4000,
      event: {
        kind: "state" as const,
        status: "running" as const,
        message: null,
      },
    },
  ];

  const view = render(
    <Conversation
      {...p}
      connected={true}
      session={{ ...session("s"), status: "running" }}
      events={bgEvents}
      subagents={{
        tasks: [],
        backgroundTasks: [
          {
            id: "bg-bench-1",
            native_id: "bg-bench-1",
            tool_use_id: "bg-tool-1",
            title: "Run long benchmark",
            command: "python3 bench.py",
            status: "running",
            summary: null,
            started_at: 2000,
            updated_at: 3000,
          },
        ],
        loading: false,
        error: "",
        truncated: false,
      }}
    />,
  );
  expect(screen.getByText(/正在探索文件并后台运行 1 条命令/)).toBeTruthy();

  // Host disconnects: `useSubagents` downgrades running background task to `unknown`;
  // `Conversation` must render the unconfirmed status rather than dropping `liveTurnTasks` and showing completed.
  view.rerender(
    <Conversation
      {...p}
      connected={false}
      session={{ ...session("s"), status: "running" }}
      events={bgEvents}
      subagents={{
        tasks: [],
        backgroundTasks: [
          {
            id: "bg-bench-1",
            native_id: "bg-bench-1",
            tool_use_id: "bg-tool-1",
            title: "Run long benchmark",
            command: "python3 bench.py",
            status: "unknown",
            summary: null,
            started_at: 2000,
            updated_at: 3000,
          },
        ],
        loading: false,
        error: "",
        truncated: false,
      }}
    />,
  );
  expect(screen.getAllByText("结果待确认").length).toBeGreaterThan(0);
  expect(screen.queryByText(/后台运行了 1 条命令/)).toBeNull();

  // Reconnecting when the background task vanished from the active list WITHOUT a settled
  // `completed` record must also stay `unconfirmed`, never falsely showing completed.
  view.rerender(
    <Conversation
      {...p}
      connected={true}
      session={{ ...session("s"), status: "completed" }}
      events={[
        ...bgEvents.slice(0, -1),
        {
          seq: 5,
          session_id: "s",
          at: 5000,
          event: { kind: "text" as const, text: "Done." },
        },
        {
          seq: 6,
          session_id: "s",
          at: 6000,
          event: {
            kind: "state" as const,
            status: "completed" as const,
            message: null,
          },
        },
      ]}
      subagents={{
        tasks: [],
        backgroundTasks: [],
        settledBackgroundTasks: [],
        loading: false,
        error: "",
        truncated: false,
      }}
    />,
  );
  expect(screen.getByText(/探索 1 处 · 1 项待确认/)).toBeTruthy();
});

it("auto-fills earlier history when an initial mid-turn window omits the latest User event", async () => {
  const load = vi.fn().mockResolvedValue(undefined);
  const midTurnTail: Event[] = [
    {
      seq: 130,
      at: 1000,
      session_id: "a",
      event: {
        kind: "tool",
        id: "t1",
        name: "Read",
        input: { file_path: "a.ts" },
      },
    },
    {
      seq: 131,
      at: 2000,
      session_id: "a",
      event: { kind: "tool_result", id: "t1", content: "ok", is_error: false },
    },
    {
      seq: 132,
      at: 3000,
      session_id: "a",
      event: { kind: "text", text: "最新一轮最终回复" },
    },
    {
      seq: 133,
      at: 4000,
      session_id: "a",
      event: { kind: "state", status: "completed", message: null },
    },
  ];
  const p = {
    ...props(),
    session: { ...session("a"), status: "completed" as const },
    hasEarlierHistory: true,
    autoFillTurnNavigator: true,
    loadEarlierHistory: load,
  };
  const view = render(<Conversation {...p} events={midTurnTail} />);
  const el = view.container.querySelector(
    ".conversation-scroll",
  ) as HTMLDivElement;
  // Tall scrollHeight ensures fillViewport does not trigger; only autoFillTurnNavigator can.
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, value: 2400 },
    clientHeight: { configurable: true, value: 600 },
  });
  await waitFor(() => expect(el.getAttribute("aria-busy")).toBe("false"));
  await waitFor(() => expect(load).toHaveBeenCalledWith(12));

  const fullHistory: Event[] = [
    {
      seq: 1,
      at: 100,
      session_id: "a",
      event: { kind: "user", text: "上一轮问题", request_id: "r1" },
    },
    {
      seq: 2,
      at: 200,
      session_id: "a",
      event: { kind: "text", text: "上一轮回复" },
    },
    {
      seq: 3,
      at: 300,
      session_id: "a",
      event: { kind: "state", status: "completed", message: null },
    },
    {
      seq: 4,
      at: 500,
      session_id: "a",
      event: { kind: "user", text: "最新一轮问题", request_id: "r2" },
    },
    ...midTurnTail,
  ];
  view.rerender(
    <Conversation {...p} events={fullHistory} hasEarlierHistory={false} />,
  );
  await waitFor(() =>
    expect(screen.getByRole("navigation", { name: "对话轮次" })).toBeTruthy(),
  );
  expect(
    screen.getByRole("button", { name: "跳转到：上一轮问题" }),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "跳转到：最新一轮问题" }),
  ).toBeTruthy();
  expect(view.container.querySelector("details.turn-process")).toBeTruthy();
  expect(screen.getByText(/探索 1 处/)).toBeTruthy();
});

it("applies the persisted reading-width preset to the conversation container live", () => {
  localStorage.clear();
  resetReadingWidthFallback();
  const view = render(<Conversation {...props()} />);
  const conversation = view.container.querySelector(".conversation")!;
  expect(conversation.getAttribute("data-reading-width")).toBe("default");

  act(() => {
    saveReadingWidth("wide");
  });
  expect(conversation.getAttribute("data-reading-width")).toBe("wide");

  act(() => {
    saveReadingWidth("full");
  });
  expect(conversation.getAttribute("data-reading-width")).toBe("full");

  act(() => {
    saveReadingWidth("default");
  });
  expect(conversation.getAttribute("data-reading-width")).toBe("default");
});

it("clears stale non-following reading positions on accepted send and return-to-latest", async () => {
  const p = props();
  const positions = new Map<string, { top: number; follow: boolean }>();
  const turn1: Event[] = [
    {
      seq: 1,
      at: 1,
      session_id: "a",
      event: { kind: "user", text: "第一轮", request_id: "r1" },
    },
    {
      seq: 2,
      at: 2,
      session_id: "a",
      event: { kind: "text", text: "第一轮答复" },
    },
    {
      seq: 3,
      at: 3,
      session_id: "a",
      event: { kind: "state", status: "completed", message: null },
    },
  ];
  const turn2: Event[] = [
    ...turn1,
    {
      seq: 4,
      at: 4,
      session_id: "a",
      event: { kind: "user", text: "第二轮", request_id: "r2" },
    },
    {
      seq: 5,
      at: 5,
      session_id: "a",
      event: { kind: "text", text: "第二轮答复" },
    },
    {
      seq: 6,
      at: 6,
      session_id: "a",
      event: { kind: "state", status: "completed", message: null },
    },
  ];
  const bEvents: Event[] = [
    {
      seq: 1,
      at: 1,
      session_id: "b",
      event: { kind: "text", text: "其他会话" },
    },
  ];
  const view = render(
    <Conversation
      {...p}
      session={{ ...session("a"), status: "completed" }}
      events={turn1}
      readingScope="a"
      readingPositions={positions}
    />,
  );
  const el = view.container.querySelector(
    ".conversation-scroll",
  ) as HTMLDivElement;
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, value: 1800 },
    clientHeight: { configurable: true, value: 400 },
  });
  await waitFor(() => expect(el.getAttribute("aria-busy")).toBe("false"));

  // User scrolls up to read Turn 1 -> saved as non-following.
  el.scrollTop = 200;
  fireEvent.scroll(el);
  expect(positions.get("a")).toEqual({ top: 200, follow: false });
  expect(screen.getByRole("button", { name: "回到最新" })).toBeTruthy();

  // User submits Turn 2 and switches away immediately before a scroll event fires.
  fireEvent.change(input(), { target: { value: "第二轮" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  await waitFor(() => expect(p.send).toHaveBeenCalledOnce());
  expect(positions.has("a")).toBe(false);

  view.rerender(
    <Conversation
      {...p}
      session={{ ...session("b"), status: "completed" }}
      events={bEvents}
      readingScope="b"
      readingPositions={positions}
    />,
  );
  await waitFor(() => expect(el.getAttribute("aria-busy")).toBe("false"));

  // Returning after Turn 2 completes follows to the latest turn instead of staying at top=200.
  view.rerender(
    <Conversation
      {...p}
      session={{ ...session("a"), status: "completed" }}
      events={turn2}
      readingScope="a"
      readingPositions={positions}
    />,
  );
  await waitFor(() => expect(el.getAttribute("aria-busy")).toBe("false"));
  expect(el.scrollTop).toBe(1800);
  expect(screen.queryByRole("button", { name: "回到最新" })).toBeNull();

  // Clicking "回到最新" also clears stale non-following state immediately.
  el.scrollTop = 150;
  fireEvent.scroll(el);
  expect(positions.get("a")).toEqual({ top: 150, follow: false });
  fireEvent.click(screen.getByRole("button", { name: "回到最新" }));
  expect(positions.has("a")).toBe(false);
});

it("keeps loading models and commands for the session's locked Provider after a failed first send even if Environment Default changes", async () => {
  const { bumpAgentModelConfigVersion } = await import("./modelConfigVersion");
  mocks.request.mockImplementation(async (_host: string, r) => {
    if (r.method === "agent_commands") {
      return { kind: "agent_commands", commands: [] };
    }
    if (r.method === "message_queue") {
      return {
        kind: "message_queue",
        entries: [],
        paused: false,
        reason: null,
      };
    }
    return { kind: "ok" };
  });

  const p = props();
  let view!: ReturnType<typeof render>;
  const lockedSession: Session = {
    ...session("s-locked"),
    model: null,
    provider_selection: { mode: "provider", provider_id: "provider-a" },
    provider_name: "Provider A",
  };
  p.send.mockImplementationOnce(async () => {
    // Simulate `persistSession` succeeding (`create_session` locked `provider-a`)
    // while `sending` is still true, followed by `send_queued` failing (`return false`).
    p.send.mock.calls[0][6].onSessionCreated(lockedSession.id);
    view.rerender(<Conversation {...p} session={lockedSession} />);
    return false;
  });

  mocks.modelPicker.mockClear();
  view = render(<Conversation {...p} />);
  fireEvent.change(input(), { target: { value: "/第一轮失败后重试" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  await waitFor(() => expect(p.send).toHaveBeenCalledTimes(1));

  // Even though `preferences.providerSelection` is unset (as in a draft following Environment Default),
  // once `session` exists Conversation binds ModelPicker and Composer slash-command loading to `provider-a`.
  expect(mocks.modelPicker).toHaveBeenLastCalledWith(
    expect.objectContaining({
      providerLocked: true,
      providerSelection: { mode: "provider", provider_id: "provider-a" },
      lockedProviderName: "Provider A",
    }),
  );

  // Environment Default changes from Provider A to Provider B before retry; opening `/` commands still queries `provider-a`.
  mocks.request.mockClear();
  act(() => {
    bumpAgentModelConfigVersion("local", "claude");
  });
  fireEvent.change(input(), { target: { value: "/help" } });

  await waitFor(() =>
    expect(
      mocks.request.mock.calls.some(
        ([, req]) => req.method === "agent_commands",
      ),
    ).toBe(true),
  );
  for (const [, req] of mocks.request.mock.calls) {
    if (req.method === "agent_commands") {
      expect(req.provider_selection).toEqual({
        mode: "provider",
        provider_id: "provider-a",
      });
    }
  }

  // Retrying submits under locked `provider-a`, never `provider-b`.
  fireEvent.change(input(), { target: { value: "第一轮失败后重试" } });
  p.send.mockResolvedValueOnce(true);
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  await waitFor(() => expect(p.send).toHaveBeenCalledTimes(2));
  expect(p.send.mock.calls[1][4]).toEqual({
    mode: "provider",
    provider_id: "provider-a",
  });
});

it("inserts an inline quote chip into the main composer at the caret, sends expanded prose, and renders it inline", async () => {
  const p = props();
  const rectangle = {
    left: 100,
    right: 260,
    top: 250,
    bottom: 270,
    width: 160,
    height: 20,
  } as DOMRect;
  const origBounding = Range.prototype.getBoundingClientRect;
  const origRects = Range.prototype.getClientRects;
  Range.prototype.getBoundingClientRect = () => rectangle;
  Range.prototype.getClientRects = () => [rectangle] as unknown as DOMRectList;
  try {
    const events: Event[] = [
      {
        seq: 1,
        at: 1,
        session_id: "a",
        event: { kind: "user", text: "现状如何", request_id: "r1" },
      },
      {
        seq: 2,
        at: 2,
        session_id: "a",
        event: {
          kind: "text",
          text: "改动保持在工作区未提交，是否需要继续提交？",
        },
      },
      {
        seq: 3,
        at: 3,
        session_id: "a",
        event: { kind: "state", status: "completed", message: null },
      },
    ];
    const view = render(
      <Conversation {...p} session={session("a")} events={events} />,
    );
    await waitFor(() =>
      expect(
        view.container.querySelector('[data-history-loading="false"]'),
      ).toBeTruthy(),
    );

    const textarea = input();
    fireEvent.change(textarea, { target: { value: "帮我处理 直接提交" } });
    textarea.setSelectionRange(5, 5);
    fireEvent.select(textarea);

    const replyNode = screen.getByText(
      "改动保持在工作区未提交，是否需要继续提交？",
    );
    const range = document.createRange();
    range.selectNodeContents(replyNode);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.mouseUp(replyNode);

    fireEvent.click(screen.getByRole("menuitem", { name: "引用" }));

    const editorChip = await waitFor(() => {
      const chip = view.container.querySelector<HTMLElement>(
        ".composer-inline-input .composer-inline-reference--quote",
      );
      expect(chip).toBeTruthy();
      return chip!;
    });
    expect(editorChip.textContent).toContain("改动保持在工作区未提交");

    fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
    await waitFor(() => expect(p.send).toHaveBeenCalledTimes(1));
    const sentPrompt = p.send.mock.calls[0][0];
    expect(sentPrompt).toContain(
      "帮我处理 「改动保持在工作区未提交，是否需要继续提交？」直接提交",
    );
    const parsed = userMessageContent(sentPrompt);
    expect(parsed.text).toBe("帮我处理 直接提交");
    expect(parsed.references).toEqual([
      expect.objectContaining({
        inlineOffset: 5,
        quoteRef: { text: "改动保持在工作区未提交，是否需要继续提交？" },
      }),
    ]);

    view.rerender(
      <Conversation
        {...p}
        session={session("a")}
        events={[
          ...events,
          {
            seq: 4,
            at: 4,
            session_id: "a",
            event: { kind: "user", text: sentPrompt, request_id: "r2" },
          },
        ]}
      />,
    );
    const bubbleChip = view.container.querySelector<HTMLElement>(
      ".user-message .composer-inline-reference--quote",
    );
    expect(bubbleChip?.textContent).toContain("改动保持在工作区未提交");
  } finally {
    Range.prototype.getBoundingClientRect = origBounding;
    Range.prototype.getClientRects = origRects;
  }
});

it("isolates staged canvas tasks on shared new-task drafts across projects and hosts", async () => {
  const p = props();
  const taskA: CanvasTaskPayload = {
    canvasId: "file:design/a.html",
    hostId: "local",
    projectId: "p-a",
    canvasTitle: "Project A Landing",
    sourcePath: "design/a.html",
    annotations: [
      {
        id: "ann-a",
        artboardId: "desktop",
        artboardTitle: "Desktop",
        x: 10,
        y: 20,
        comment: "Fix Project A header",
      },
    ],
    tokenOverrides: [],
  };
  p.drafts.update(
    "new-task",
    patchScopedCanvasTask(
      p.drafts.get("new-task"),
      "local",
      "p-a",
      taskA,
      true,
    ),
  );

  // Project A sees its staged canvas task chip.
  const view = render(
    <Conversation {...p} hostId="local" projectId="p-a" projectName="Alpha" />,
  );
  expect(screen.getByRole("button", { name: "1 条画布标注" })).toBeTruthy();

  // Switching to Project B on the same host hides Project A's canvas task and sending only sends Project B's text.
  view.rerender(
    <Conversation {...p} hostId="local" projectId="p-b" projectName="Beta" />,
  );
  expect(screen.queryByRole("button", { name: "1 条画布标注" })).toBeNull();

  // Switching to another host with the same projectId also hides Project A's canvas task.
  view.rerender(
    <Conversation {...p} hostId="ssh-2" projectId="p-a" projectName="Alpha" />,
  );
  expect(screen.queryByRole("button", { name: "1 条画布标注" })).toBeNull();

  // Submitting in Project B must NOT leak Project A's canvas task AND must preserve Project A's staged task.
  view.rerender(
    <Conversation {...p} hostId="local" projectId="p-b" projectName="Beta" />,
  );
  fireEvent.change(input(), { target: { value: "只发送给项目 B 的消息" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  await waitFor(() => expect(p.send).toHaveBeenCalledTimes(1));
  expect(p.send.mock.calls[0][0]).toBe("只发送给项目 B 的消息");
  expect(p.send.mock.calls[0][0]).not.toContain("design/a.html");

  // Switching back to Project A restores its staged canvas task intact.
  expect(
    readScopedCanvasTask(p.drafts.get("new-task"), "local", "p-a"),
  ).toEqual(taskA);
  view.rerender(
    <Conversation {...p} hostId="local" projectId="p-a" projectName="Alpha" />,
  );
  expect(screen.getByRole("button", { name: "1 条画布标注" })).toBeTruthy();
});

it("preserves both tasks when editing a queued canvas task while the draft holds a different canvas, and keeps over-limit v1 messages lossless", async () => {
  const p = props();
  const canvasA: CanvasTaskPayload = {
    canvasId: "file:design/a.html",
    hostId: "local",
    projectId: "p",
    canvasTitle: "Canvas A",
    sourcePath: "design/a.html",
    annotations: [
      {
        id: "ann-a1",
        artboardId: "desktop",
        artboardTitle: "Desktop",
        x: 10,
        y: 20,
        comment: "Keep A annotation intact",
      },
    ],
    tokenOverrides: [],
  };
  const canvasB: CanvasTaskPayload = {
    canvasId: "file:design/b.html",
    hostId: "local",
    projectId: "p",
    canvasTitle: "Canvas B",
    sourcePath: "design/b.html",
    annotations: [
      {
        id: "ann-b1",
        artboardId: "mobile",
        artboardTitle: "Mobile",
        x: 30,
        y: 40,
        comment: "Keep B annotation intact",
      },
    ],
    tokenOverrides: [],
  };

  const entryB = {
    request_id: "queued-canvas-b",
    text: buildCanvasTaskMessage("请调整页面 B", canvasB),
    model: null,
    effort: null,
    permission_mode: null,
    revision: 0,
    created_at: 1,
  };

  // Pre-existing historical v1 message with 31 multi-line annotations.
  const thirtyOneAnns = Array.from({ length: 31 }, (_, i) => ({
    id: `ann-over-${i + 1}`,
    artboardId: "desktop",
    artboardTitle: "Desktop",
    x: 10 + i,
    y: 20 + i,
    comment: `第 ${i + 1} 条第一行\n第 ${i + 1} 条第二行约束`,
  }));
  const overLimitPayload: CanvasTaskPayload = {
    canvasId: "file:design/over.html",
    hostId: "local",
    projectId: "p",
    canvasTitle: "Over Canvas",
    sourcePath: "design/over.html",
    annotations: thirtyOneAnns,
    tokenOverrides: [],
  };
  const overPrompt = formatCanvasTaskPrompt(overLimitPayload);
  const overWire = `${overPrompt}${DESIGN_CANVAS_TASK_MARKER}${JSON.stringify({
    version: 1,
    bodyLength: overPrompt.length,
    task: overLimitPayload,
  })} -->`;
  const entryOver = {
    request_id: "queued-canvas-over",
    text: overWire,
    model: null,
    effort: null,
    permission_mode: null,
    revision: 0,
    created_at: 2,
  };

  let pending = [entryB, entryOver];
  mocks.request.mockImplementation(async (_, command) => {
    if (command.method === "message_queue") {
      return {
        kind: "message_queue",
        entries: pending,
        paused: false,
        reason: null,
      };
    }
    if (command.method === "take_queued_message") {
      const taken = pending.find((e) => e.request_id === command.request_id)!;
      pending = pending.filter((e) => e.request_id !== command.request_id);
      return { kind: "queued_message_taken", entry: taken };
    }
    return { kind: "files", entries: [] };
  });

  const draftKey = JSON.stringify(["local", "s"]);
  p.drafts.update(draftKey, { canvasTask: canvasA });

  render(
    <Conversation {...p} session={{ ...session("s"), status: "running" }} />,
  );

  // Edit queued Canvas B while draft already holds Canvas A -> A stays staged as chip, B's readable prompt moves into draft.text without v1 trailer!
  fireEvent.click(
    await screen.findByRole("button", {
      name: /排队消息更多操作：请调整页面 B · 画布任务：Canvas B/,
    }),
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));

  await waitFor(() => {
    const updated = p.drafts.get(draftKey);
    expect(updated.canvasTask?.canvasTitle).toBe("Canvas A");
    expect(updated.canvasTask?.annotations[0]?.comment).toBe(
      "Keep A annotation intact",
    );
    expect(updated.text).toContain("请调整页面 B");
    expect(updated.text).toContain("Keep B annotation intact");
    expect(updated.text).not.toContain("continue-canvas-task:v1");
  });

  // Clear draft and edit the 31-annotation historical message -> stays lossless (line 2 & #31 preserved, no lossy legacy truncation).
  p.drafts.update(draftKey, { text: "", canvasTask: undefined });
  fireEvent.click(
    screen.getByRole("button", {
      name: /排队消息更多操作：请根据右侧设计画布的标注任务更新/,
    }),
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));

  await waitFor(() => {
    const updated = p.drafts.get(draftKey);
    expect(updated.canvasTask).toBeUndefined();
    expect(updated.text).toContain("第 31 条第二行约束");
    expect(updated.text).toContain("第 1 条第二行约束");
  });
});

it("does not migrate a failed new-task canvas draft into an unrelated existing session upon subsequent navigation", async () => {
  const p = props();
  const alphaTask: CanvasTaskPayload = {
    canvasId: "file:design/a.html",
    hostId: "local",
    projectId: "proj-a",
    canvasTitle: "Alpha",
    sourcePath: "design/a.html",
    annotations: [
      {
        id: "ann-alpha",
        artboardId: "desktop",
        artboardTitle: "Alpha",
        x: 1,
        y: 2,
        comment: "revise-Alpha",
      },
    ],
    tokenOverrides: [],
  };
  p.drafts.update(
    "new-task",
    patchScopedCanvasTask(
      p.drafts.get("new-task"),
      "local",
      "proj-a",
      alphaTask,
      true,
    ),
  );

  // Step 1 & 2: Send from Project A's new-task, simulate create_session failing (`return false`, onSessionCreated never called).
  p.send.mockResolvedValueOnce(false);
  const view = render(
    <Conversation
      {...p}
      hostId="local"
      projectId="proj-a"
      projectName="Alpha"
      session={undefined}
    />,
  );
  expect(screen.getByRole("button", { name: "1 条画布标注" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  await waitFor(() => expect(p.send).toHaveBeenCalledTimes(1));

  // Step 3: User navigates to an unrelated existing session in Project A and sends an unrelated question.
  view.rerender(
    <Conversation
      {...p}
      hostId="local"
      projectId="proj-a"
      projectName="Alpha"
      session={{ ...session("existing-a"), status: "completed" }}
    />,
  );
  expect(screen.queryByRole("button", { name: "1 条画布标注" })).toBeNull();
  fireEvent.change(input(), {
    target: { value: "UNRELATED EXISTING QUESTION" },
  });
  p.send.mockResolvedValueOnce(true);
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  await waitFor(() => expect(p.send).toHaveBeenCalledTimes(2));
  expect(p.send.mock.calls[1][0]).toBe("UNRELATED EXISTING QUESTION");
  expect(p.send.mock.calls[1][0]).not.toContain("revise-Alpha");

  // Navigating to Project B also must not steal or clear Project A's failed new-task draft.
  view.rerender(
    <Conversation
      {...p}
      hostId="local"
      projectId="proj-b"
      projectName="Beta"
      session={{ ...session("existing-b"), status: "completed" }}
    />,
  );
  expect(screen.queryByRole("button", { name: "1 条画布标注" })).toBeNull();

  // Returning to Project A's new-task still has the original staged canvas annotation intact.
  expect(
    readScopedCanvasTask(p.drafts.get("new-task"), "local", "proj-a"),
  ).toEqual(alphaTask);
  view.rerender(
    <Conversation
      {...p}
      hostId="local"
      projectId="proj-a"
      projectName="Alpha"
      session={undefined}
    />,
  );
  expect(screen.getByRole("button", { name: "1 条画布标注" })).toBeTruthy();
});

it("restores queued canvas tasks from a re-registered SSH hostId as visible editable text and preserves long paths and comments on resend", async () => {
  const p = props();
  const deepDir = Array.from(
    { length: 16 },
    (_, i) => `segment_${String(i + 1).padStart(2, "0")}_design_module`,
  ).join("/");
  const longPath = `${deepDir}/checkout-screen-v2.canvas.json`;
  expect(longPath.length).toBeGreaterThan(320);

  // Entry 1: pure canvas task queued under an older SSH hostId ("ssh-old") before host re-registration.
  const oldHostTask: CanvasTaskPayload = {
    canvasId: "file:design/reconfigured.html",
    hostId: "ssh-old",
    projectId: "proj-remote",
    canvasTitle: "Reconfigured Board",
    sourcePath: "design/reconfigured.html",
    annotations: [
      {
        id: "ann-ssh-old",
        artboardId: "desktop",
        artboardTitle: "Desktop",
        x: 15,
        y: 25,
        comment: "Must remain visible after SSH hostId changes",
      },
    ],
    tokenOverrides: [],
  };
  const entryOldHost = {
    request_id: "q-old-ssh-host",
    text: buildCanvasTaskMessage("", oldHostTask),
    model: null,
    effort: null,
    permission_mode: null,
    revision: 0,
    created_at: 1,
  };

  // Entry 2: same-host canvas task with a 324+ char valid relative path.
  const longPathTask: CanvasTaskPayload = {
    canvasId: `file:${longPath}`,
    hostId: "ssh-new",
    projectId: "proj-remote",
    canvasTitle: "Long Path Screen",
    sourcePath: longPath,
    annotations: [
      {
        id: "ann-long-path",
        artboardId: "desktop",
        artboardTitle: "Desktop",
        x: 10,
        y: 12,
        comment: "Preserve complete nested file path",
      },
    ],
    tokenOverrides: [],
  };
  const entryLongPath = {
    request_id: "q-long-path",
    text: buildCanvasTaskMessage("", longPathTask),
    model: null,
    effort: null,
    permission_mode: null,
    revision: 0,
    created_at: 2,
  };

  // Entry 3: historical v1 queued message with a 4,027-char comment.
  const tailLine = "\nFINAL-CONSTRAINT-MUST-NOT-TRUNCATE";
  const overComment = `${"C".repeat(4027 - tailLine.length)}${tailLine}`;
  const overCommentTask: CanvasTaskPayload = {
    canvasId: "file:design/long-comment.html",
    hostId: "ssh-new",
    projectId: "proj-remote",
    canvasTitle: "Long Comment",
    sourcePath: "design/long-comment.html",
    annotations: [
      {
        id: "ann-over-comment",
        artboardId: "desktop",
        artboardTitle: "Desktop",
        x: 5,
        y: 6,
        comment: overComment,
      },
    ],
    tokenOverrides: [],
  };
  const overPrompt = formatCanvasTaskPrompt(overCommentTask);
  const entryOverComment = {
    request_id: "q-over-comment",
    text: `${overPrompt}${DESIGN_CANVAS_TASK_MARKER}${JSON.stringify({
      version: 1,
      bodyLength: overPrompt.length,
      task: overCommentTask,
    })} -->`,
    model: null,
    effort: null,
    permission_mode: null,
    revision: 0,
    created_at: 3,
  };

  let pending = [entryOldHost, entryLongPath, entryOverComment];
  mocks.request.mockImplementation(async (_, command) => {
    if (command.method === "message_queue") {
      return {
        kind: "message_queue",
        entries: pending,
        paused: false,
        reason: null,
      };
    }
    if (command.method === "take_queued_message") {
      const taken = pending.find((e) => e.request_id === command.request_id)!;
      pending = pending.filter((e) => e.request_id !== command.request_id);
      return { kind: "queued_message_taken", entry: taken };
    }
    return { kind: "files", entries: [] };
  });

  render(
    <Conversation
      {...p}
      hostId="ssh-new"
      projectId="proj-remote"
      projectName="Remote"
      session={{ ...session("s-remote"), status: "running" }}
    />,
  );

  const remoteDraftKey = JSON.stringify(["ssh-new", "s-remote"]);

  // 1. Edit the old-SSH-hostId queued canvas message -> restored as visible text, send button enabled & resends cleanly!
  fireEvent.click(
    await screen.findByRole("button", {
      name: /排队消息更多操作：画布任务：Reconfigured Board/,
    }),
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));

  await waitFor(() => {
    const draft = p.drafts.get(remoteDraftKey);
    expect(draft.canvasTask).toBeUndefined();
    expect(draft.text).toContain(
      "Must remain visible after SSH hostId changes",
    );
    expect(draft.text).not.toContain("continue-canvas-task:v1");
    expect(screen.getByRole("textbox").textContent).toContain(
      "Must remain visible after SSH hostId changes",
    );
  });
  const enqueueBtn = screen.getByRole("button", {
    name: "加入队列",
  }) as HTMLButtonElement;
  expect(enqueueBtn.disabled).toBe(false);
  fireEvent.click(enqueueBtn);
  await waitFor(() => expect(p.send).toHaveBeenCalledTimes(1));
  expect(p.send.mock.calls[0][0]).toContain(
    "Must remain visible after SSH hostId changes",
  );

  // 2. Edit & resend the 324+ char valid relative path canvas message -> full path & filename preserved intact!
  fireEvent.click(
    screen.getByRole("button", {
      name: /排队消息更多操作：画布任务：Long Path Screen/,
    }),
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "1 条画布标注" })).toBeTruthy();
  });
  fireEvent.click(screen.getByRole("button", { name: "加入队列" }));
  await waitFor(() => expect(p.send).toHaveBeenCalledTimes(2));
  expect(p.send.mock.calls[1][0]).toContain(longPath);
  expect(p.send.mock.calls[1][0]).toContain("checkout-screen-v2.canvas.json");

  // 3. Edit & resend the historical 4,027-char comment v1 message -> tail constraint preserved without silent 4,000-char slicing!
  fireEvent.click(
    screen.getByRole("button", {
      name: /排队消息更多操作：请根据右侧设计画布的标注任务更新 `design\/long-comment\.html`/,
    }),
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑消息" }));
  await waitFor(() => {
    expect(p.drafts.get(remoteDraftKey).text).toContain(
      "FINAL-CONSTRAINT-MUST-NOT-TRUNCATE",
    );
  });
  fireEvent.click(screen.getByRole("button", { name: "加入队列" }));
  await waitFor(() => expect(p.send).toHaveBeenCalledTimes(3));
  expect(p.send.mock.calls[2][0]).toContain(
    "FINAL-CONSTRAINT-MUST-NOT-TRUNCATE",
  );
});

it("restores a deleted inline quote in DraftStore and submission after rich-editor undo", async () => {
  const p = props();
  const rectangle = {
    left: 24,
    top: 40,
    right: 184,
    bottom: 60,
    width: 160,
    height: 20,
  } as DOMRect;
  const origBounding = Range.prototype.getBoundingClientRect;
  const origRects = Range.prototype.getClientRects;
  Range.prototype.getBoundingClientRect = () => rectangle;
  Range.prototype.getClientRects = () => [rectangle] as unknown as DOMRectList;
  try {
    const quoteText = "改动保持在工作区未提交，是否需要继续提交？";
    const events: Event[] = [
      {
        seq: 1,
        at: 1,
        session_id: "a",
        event: { kind: "user", text: "现状如何", request_id: "r1" },
      },
      {
        seq: 2,
        at: 2,
        session_id: "a",
        event: { kind: "text", text: quoteText },
      },
      {
        seq: 3,
        at: 3,
        session_id: "a",
        event: { kind: "state", status: "completed", message: null },
      },
    ];
    const draftKey = JSON.stringify(["local", "a"]);
    const view = render(
      <Conversation {...p} session={session("a")} events={events} />,
    );
    await waitFor(() =>
      expect(
        view.container.querySelector('[data-history-loading="false"]'),
      ).toBeTruthy(),
    );

    // 1. Enter TipTap rich mode via an ordered list item.
    fireEvent.change(input(), { target: { value: "1. explain " } });
    const rich = await waitFor(() => {
      const box = screen.getByRole("textbox", { name: "任务输入" });
      expect(box.classList.contains("composer-rich-input")).toBe(true);
      return box;
    });

    // 2. Select assistant reply text and click Quote.
    const replyNode = screen.getByText(quoteText);
    const range = document.createRange();
    range.selectNodeContents(replyNode);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.mouseUp(replyNode);
    fireEvent.click(screen.getByRole("menuitem", { name: "引用" }));

    await waitFor(() => {
      expect(
        rich.querySelectorAll(".composer-inline-reference--quote"),
      ).toHaveLength(1);
      expect(p.drafts.get(draftKey).references.entries).toHaveLength(1);
    });

    // 3. Delete the quote chip in TipTap and confirm both editor and DraftStore drop it.
    const pmEditor = (
      rich as unknown as { editor: import("@tiptap/core").Editor }
    ).editor;
    act(() => {
      const { doc } = pmEditor.state;
      let chipPos = -1;
      doc.descendants((node, pos) => {
        if (node.type.name === "referenceChip" && chipPos === -1) {
          chipPos = pos;
          return false;
        }
        return true;
      });
      expect(chipPos).toBeGreaterThanOrEqual(0);
      pmEditor.view.dispatch(pmEditor.state.tr.delete(chipPos, chipPos + 1));
    });
    await waitFor(() => {
      expect(
        rich.querySelectorAll(".composer-inline-reference--quote"),
      ).toHaveLength(0);
      expect(p.drafts.get(draftKey).references.entries).toHaveLength(0);
    });

    // 4. Undo deletion in TipTap -> chip reappears AND DraftStore restores the quote metadata.
    act(() => {
      expect(pmEditor.commands.undo()).toBe(true);
    });
    await waitFor(() => {
      expect(
        rich.querySelectorAll(".composer-inline-reference--quote"),
      ).toHaveLength(1);
      expect(p.drafts.get(draftKey).references.entries).toHaveLength(1);
      expect(p.drafts.get(draftKey).references.entries[0]?.quoteRef?.text).toBe(
        quoteText,
      );
    });

    // 5. Continue editing and submit -> sent prompt contains the restored quote.
    act(() => {
      const endPos = pmEditor.state.doc.content.size - 2;
      pmEditor.view.dispatch(
        pmEditor.state.tr.insertText(" more", endPos, endPos),
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
    await waitFor(() => expect(p.send).toHaveBeenCalledTimes(1));
    const sentPrompt = p.send.mock.calls[0][0];
    expect(sentPrompt).toContain(`「${quoteText}」`);
    expect(sentPrompt).toContain("more");
    const parsed = userMessageContent(sentPrompt);
    expect(parsed.references).toEqual([
      expect.objectContaining({ quoteRef: { text: quoteText } }),
    ]);
  } finally {
    Range.prototype.getBoundingClientRect = origBounding;
    Range.prototype.getClientRects = origRects;
  }
});

it("rejects inserting an inline quote while the caret is inside a Markdown fenced code block", async () => {
  const { TextSelection } = await import("@tiptap/pm/state");
  const p = props();
  const rectangle = {
    left: 24,
    top: 40,
    right: 184,
    bottom: 60,
    width: 160,
    height: 20,
  } as DOMRect;
  const origBounding = Range.prototype.getBoundingClientRect;
  const origRects = Range.prototype.getClientRects;
  Range.prototype.getBoundingClientRect = () => rectangle;
  Range.prototype.getClientRects = () => [rectangle] as unknown as DOMRectList;
  try {
    const quoteText = "改动保持在工作区未提交，是否需要继续提交？";
    const events: Event[] = [
      {
        seq: 1,
        at: 1,
        session_id: "a",
        event: { kind: "user", text: "现状如何", request_id: "r1" },
      },
      {
        seq: 2,
        at: 2,
        session_id: "a",
        event: { kind: "text", text: quoteText },
      },
      {
        seq: 3,
        at: 3,
        session_id: "a",
        event: { kind: "state", status: "completed", message: null },
      },
    ];
    const draftKey = JSON.stringify(["local", "a"]);
    const view = render(
      <Conversation {...p} session={session("a")} events={events} />,
    );
    await waitFor(() =>
      expect(
        view.container.querySelector('[data-history-loading="false"]'),
      ).toBeTruthy(),
    );

    const fencedCode = "```ts\nconst a = 1;\n```";
    fireEvent.change(input(), { target: { value: fencedCode } });
    const rich = await waitFor(() => {
      const box = screen.getByRole("textbox", { name: "任务输入" });
      expect(box.querySelector("pre code")).toBeTruthy();
      return box;
    });

    // Place TipTap caret inside `const a = 1;` inside the fenced codeBlock.
    const pmEditor = (
      rich as unknown as { editor: import("@tiptap/core").Editor }
    ).editor;
    act(() => {
      let insidePos = -1;
      pmEditor.state.doc.descendants((node, pos) => {
        if (node.type.name === "codeBlock" && insidePos === -1) {
          insidePos = pos + 1 + "const".length;
          return false;
        }
        return true;
      });
      expect(insidePos).toBeGreaterThan(0);
      pmEditor.view.dispatch(
        pmEditor.state.tr.setSelection(
          TextSelection.create(pmEditor.state.doc, insidePos),
        ),
      );
    });

    // Select assistant reply and click Quote -> rejected cleanly without desyncing editor and draft.
    const replyNode = screen.getByText(quoteText);
    const range = document.createRange();
    range.selectNodeContents(replyNode);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.mouseUp(replyNode);
    fireEvent.click(screen.getByRole("menuitem", { name: "引用" }));

    expect(
      await screen.findByText(
        "代码块内暂不支持插入内联引用，请先将光标移出代码块。",
      ),
    ).toBeTruthy();
    expect(
      rich.querySelectorAll(".composer-inline-reference--quote"),
    ).toHaveLength(0);
    expect(p.drafts.get(draftKey).references.entries).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
    await waitFor(() => expect(p.send).toHaveBeenCalledTimes(1));
    expect(p.send.mock.calls[0][0]).toBe(fencedCode);
    expect(p.send.mock.calls[0][0]).not.toContain(quoteText);
  } finally {
    Range.prototype.getBoundingClientRect = origBounding;
    Range.prototype.getClientRects = origRects;
  }
});

it("shows the left turn navigation rail even when a conversation has only one turn", async () => {
  const p = props();
  const singleTurnSession = {
    id: "single-turn",
    project_id: "p1",
    title: "单轮对话",
    custom_title: false,
    title_requested: false,
    agent: "claude",
    native_id: null,
    status: "completed" as const,
    status_message: null,
    unread: false,
    pinned: false,
    pinned_at: null,
    archived: false,
    model: "claude-sonnet",
    effort: null,
    permission_mode: null,
    provider_selection: undefined,
    provider_name: undefined,
    created_at: 1,
    updated_at: 2,
    agent_session_open: true,
    agent_close_pending: undefined,
  };
  const view = renderWithStatus(
    <Conversation
      {...p}
      session={singleTurnSession}
      hasEarlierHistory={false}
      events={[
        {
          seq: 1,
          at: 1,
          session_id: "single-turn",
          event: { kind: "user", text: "第一轮提问", request_id: "req-1" },
        },
        {
          seq: 2,
          at: 2,
          session_id: "single-turn",
          event: { kind: "text", text: "第一轮回复" },
        },
      ]}
    />,
  );
  const rail = await screen.findByRole("navigation", { name: "对话轮次" });
  expect(within(rail).getAllByRole("button")).toHaveLength(1);

  // Zero turns still keeps the rail hidden.
  view.rerender(
    <Conversation
      {...p}
      session={singleTurnSession}
      hasEarlierHistory={false}
      events={[]}
    />,
  );
  expect(screen.queryByRole("navigation", { name: "对话轮次" })).toBeNull();
});

it("clears the submitted draft when a project-less new task creates a managed workspace session mid-send", async () => {
  const p = props();
  let resolveSend!: (accepted: boolean) => void;
  p.send.mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        resolveSend = resolve;
      }),
  );
  const view = renderWithStatus(
    <Conversation
      {...p}
      session={undefined}
      project={undefined}
      projectId={undefined}
      projectName={undefined}
      supportsManagedWorkspaces={true}
    />,
  );
  const input = screen.getByRole("textbox", {
    name: "任务输入",
  }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "项目外的新任务消息" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  await waitFor(() => expect(p.send).toHaveBeenCalledTimes(1));

  // Simulate persistSession creating a managed workspace session with a brand-new
  // project_id + workspace_path and re-rendering Conversation while send_queued is in flight.
  const callbacks = p.send.mock.calls[0][6];
  const createdSession = {
    id: "managed-s1",
    project_id: "managed-p1",
    workspace_kind: "general" as const,
    workspace_path: "/tmp/managed-ws",
    title: "新任务",
    custom_title: false,
    title_requested: false,
    agent: "claude",
    native_id: null,
    status: "running" as const,
    status_message: null,
    unread: false,
    pinned: false,
    pinned_at: null,
    archived: false,
    model: "claude-sonnet",
    effort: null,
    permission_mode: null,
    provider_selection: undefined,
    provider_name: undefined,
    created_at: 1,
    updated_at: 2,
    agent_session_open: true,
    agent_close_pending: undefined,
  };
  act(() =>
    callbacks.onSessionCreated(createdSession.id, {
      projectId: createdSession.project_id,
      projectPath: createdSession.workspace_path,
      agent: createdSession.agent,
    }),
  );
  view.rerender(
    <Conversation
      {...p}
      session={createdSession}
      project={{
        id: createdSession.project_id,
        name: "临时工作区",
        path: createdSession.workspace_path,
        hostId: p.hostId,
      }}
      projectId={createdSession.project_id}
      projectName="临时工作区"
      supportsManagedWorkspaces={true}
    />,
  );
  await act(async () => {
    resolveSend(true);
  });

  const sessionKey = JSON.stringify([p.hostId, createdSession.id]);
  expect(p.drafts.get("new-task").text).toBe("");
  expect(p.drafts.get(sessionKey).text).toBe("");
  expect(
    (screen.getByRole("textbox", { name: "任务输入" }) as HTMLTextAreaElement)
      .value,
  ).toBe("");
});

it("renders an inline recovery banner with reopen and environment actions when reopening an agent session fails", () => {
  const p = props();
  const reopenAgentSession = vi.fn();
  const openEnvironmentSettings = vi.fn();
  const codexSession = {
    id: "codex-s1",
    project_id: "p1",
    title: "设计 skill-optimizer 盲测方案",
    custom_title: false,
    title_requested: false,
    agent: "codex",
    native_id: "thread-1",
    status: "stopped" as const,
    status_message: null,
    unread: false,
    pinned: false,
    pinned_at: null,
    archived: false,
    model: "gpt-5.4",
    effort: null,
    permission_mode: null,
    provider_selection: undefined,
    provider_name: undefined,
    created_at: 1,
    updated_at: 2,
    agent_session_open: false,
    agent_close_pending: undefined,
  };
  const view = renderWithStatus(
    <Conversation
      {...p}
      agent={{
        id: "codex",
        name: "Codex",
        available: false,
        detail: "未找到 Codex",
        provider_protocols: ["openai_responses"],
      }}
      available={false}
      session={codexSession}
      agentSessionState="error"
      agentSessionError="Codex CLI 不可用；请确认已安装并登录"
      reopenAgentSession={reopenAgentSession}
      openEnvironmentSettings={openEnvironmentSettings}
    />,
  );
  const banner = screen.getByRole("alert");
  expect(banner.textContent).toContain("Codex CLI 不可用；请确认已安装并登录");
  fireEvent.click(
    within(banner).getByRole("button", { name: "重新检测并打开" }),
  );
  expect(reopenAgentSession).toHaveBeenCalledTimes(1);
  fireEvent.click(within(banner).getByRole("button", { name: "环境设置" }));
  expect(openEnvironmentSettings).toHaveBeenCalledTimes(1);

  // When agent is available but reopen failed (e.g. thread/resume error), shows direct "重新打开".
  view.rerender(
    <Conversation
      {...p}
      agent={{
        id: "codex",
        name: "Codex",
        available: true,
        detail: "codex-cli 0.177.3",
        provider_protocols: ["openai_responses"],
      }}
      available={true}
      session={codexSession}
      agentSessionState="error"
      agentSessionError="Agent thread/resume 失败：session not found"
      reopenAgentSession={reopenAgentSession}
      openEnvironmentSettings={openEnvironmentSettings}
    />,
  );
  const reopenBanner = screen.getByRole("alert");
  expect(reopenBanner.textContent).toContain(
    "Agent thread/resume 失败：session not found",
  );
  fireEvent.click(
    within(reopenBanner).getByRole("button", { name: "重新打开" }),
  );
  expect(reopenAgentSession).toHaveBeenCalledTimes(2);
});

it("waits until a streaming assistant message finishes before reading referenced *.canvas.json manifests", async () => {
  const manifestJson = JSON.stringify({
    version: 1,
    title: "Streamed Deliverable",
    artboards: [
      {
        id: "main",
        title: "Main",
        html: "<div>Hello Stream</div>",
        width: 480,
        height: 320,
      },
    ],
  });
  const readCalls: string[] = [];
  const manifestBytes = Array.from(new TextEncoder().encode(manifestJson));
  mocks.request.mockImplementation(
    async (_hostId: string, body: { method: string; path?: string }) => {
      if (body.method === "preview_source" && body.path) {
        readCalls.push(body.path);
        if (body.path === "design/stream.canvas.json") {
          return {
            kind: "source_preview",
            mime_type: "application/json",
            size: manifestBytes.length,
            next: manifestBytes.length,
            has_more: false,
            data: manifestBytes,
          };
        }
      }
      if (body.method === "message_queue") {
        return {
          kind: "message_queue",
          entries: [],
          paused: false,
          reason: null,
        };
      }
      return { kind: "files", entries: [] };
    },
  );

  const p = props();
  const runningSession: Session = {
    ...session("canvas-stream"),
    status: "running",
  };
  const baseEvents: Event[] = [
    {
      seq: 1,
      at: 1,
      session_id: "canvas-stream",
      event: { kind: "user", text: "画一个原型", request_id: "req-1" },
    },
    {
      seq: 2,
      at: 2,
      session_id: "canvas-stream",
      event: { kind: "text", text: "已生成 `design/stream.canvas.json`" },
    },
  ];

  const view = render(
    <Conversation {...p} session={runningSession} events={baseEvents} />,
  );

  // Append multiple incremental streaming chunks while turn is still active (`turn.finalKey` is undefined).
  view.rerender(
    <Conversation
      {...p}
      session={runningSession}
      events={[
        ...baseEvents,
        {
          seq: 3,
          at: 3,
          session_id: "canvas-stream",
          event: { kind: "text", text: "，包含主画板" },
        },
      ]}
    />,
  );
  view.rerender(
    <Conversation
      {...p}
      session={runningSession}
      events={[
        ...baseEvents,
        {
          seq: 3,
          at: 3,
          session_id: "canvas-stream",
          event: { kind: "text", text: "，包含主画板与交互说明。" },
        },
      ]}
    />,
  );

  await act(async () => {
    await Promise.resolve();
  });
  expect(readCalls.filter((x) => x === "design/stream.canvas.json")).toEqual(
    [],
  );

  // Once the turn completes, read the manifest exactly once and render the card.
  const completedSession: Session = {
    ...runningSession,
    status: "completed",
  };
  view.rerender(
    <Conversation
      {...p}
      session={completedSession}
      events={[
        ...baseEvents,
        {
          seq: 3,
          at: 3,
          session_id: "canvas-stream",
          event: { kind: "text", text: "，包含主画板与交互说明。" },
        },
        {
          seq: 4,
          at: 4,
          session_id: "canvas-stream",
          event: { kind: "state", status: "completed", message: null },
        },
      ]}
    />,
  );

  expect(await screen.findByText("Streamed Deliverable")).toBeTruthy();
  expect(
    readCalls.filter((x) => x === "design/stream.canvas.json"),
  ).toHaveLength(1);
});
