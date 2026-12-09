// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  renderHook,
  screen,
} from "@testing-library/react";
import { Sidebar } from "./Sidebar";
import { executionStatus } from "./executionStatus";
import { renderWithStatus } from "./test/renderWithStatus";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  HOST_DISCONNECTED_EVENT,
  HostConnectionError,
} from "./connectionErrors";
import { useWorkbench } from "./useWorkbench";
import { openSideChatTab, updateWorkspace } from "./workspaceState";
import { HOST_STREAM_EVENT } from "./api";
import type { SessionStatePatch, Event, Request, Session } from "./protocol";
const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  connect: vi.fn(),
  loadHosts: vi.fn(),
}));
vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  native: true,
  localHost: { id: "local", name: "Local" },
  loadHosts: mocks.loadHosts,
  connect: mocks.connect,
  saveHosts: vi.fn().mockResolvedValue(undefined),
  disconnect: vi.fn().mockResolvedValue(undefined),
  request: mocks.request,
  message: String,
}));
let unread: boolean;
let hasMore: boolean;
let focused: boolean;
let status: Session["status"];
const session = (): Session => ({
  id: "s",
  project_id: "p",
  title: "Task",
  agent: "claude",
  native_id: null,
  model: null,
  effort: null,
  permission_mode: null,
  status,
  created_at: 1,
  custom_title: false,
  title_requested: false,
  pinned_at: null,
  unread,
  archived: false,
  agent_session_open: true,
  agent_session_busy: false,
});
beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.loadHosts.mockResolvedValue([{ id: "local", name: "Local" }]);
  mocks.connect.mockImplementation(async (host: { id: string }) => ({
    kind: "hello",
    server_id: `server-${host.id}`,
    agents: [
      {
        id: "claude",
        name: "Claude Code",
        available: true,
        detail: "fixture",
        provider_protocols: ["anthropic_messages"],
      },
    ],
  }));
  unread = true;
  hasMore = false;
  focused = false;
  status = "completed";
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  mocks.request.mockImplementation(async (_host: string, r: Request) => {
    if (r.method === "open_agent_session" || r.method === "close_agent_session")
      return { kind: "ok" };
    if (r.method === "projects")
      return {
        kind: "projects",
        projects: [{ id: "p", name: "P", path: "/p" }],
      };
    if (r.method === "sessions")
      return { kind: "sessions", sessions: [session()] };
    if (r.method === "pinned_sessions")
      return { kind: "sessions", sessions: [] };
    if (r.method === "poll")
      return {
        kind: "events",
        session: session(),
        events: [],
        has_more: hasMore,
      };
    if (r.method === "mark_session_unread") {
      unread = r.unread;
      return { kind: "session", session: session() };
    }
    throw new Error(r.method);
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function reviewFixture(
  initial: Partial<Session> = {},
  testHost = "local",
) {
  if (testHost !== "local")
    mocks.loadHosts.mockResolvedValue([
      { id: "local", name: "Local" },
      { id: testHost, name: "Devbox", target: "devbox" },
    ]);
  unread = false;
  focused = true;
  let row: Session = {
    ...session(),
    status: "completed",
    unread: false,
    ...initial,
  };
  let seq = 1;
  let lastEventSeq = 1;
  let receipts = 0;
  const base = mocks.request.getMockImplementation()!;
  mocks.connect.mockResolvedValue({
    kind: "hello",
    server_id: "fixture-srv",
    agents: [{ id: "claude", available: true }],
    history_window: true,
    event_stream: true,
    multiplexed_rpc: true,
    incremental_sync: true,
  });
  const allEvents: Event[] = [
    {
      seq: 1,
      at: 1,
      session_id: "s",
      event: { kind: "user", request_id: "old", text: "previous turn" },
    },
  ];
  const state = (reset: boolean, related: SessionStatePatch[] = []) => ({
    kind: "session_states",
    server_id: "fixture-srv",
    reset,
    state_seq: seq,
    runtime_seq: 1,
    patches: reset
      ? []
      : [
          ...related,
          {
            id: row.id,
            project_id: row.project_id,
            status: row.status,
            unread: row.unread,
            archived: row.archived,
            updated_at: seq,
            last_event_seq: lastEventSeq,
            agent_session_open: row.agent_session_open,
            agent_session_busy: row.agent_session_busy,
            ...(row.side_chat_status
              ? { side_chat_status: row.side_chat_status }
              : {}),
          },
        ],
    upserts: reset
      ? [{ session: { ...row }, last_event_seq: lastEventSeq, updated_at: seq }]
      : [],
  });
  mocks.request.mockImplementation(async (host, req: Request) => {
    if (req.method === "sessions")
      return { kind: "sessions", sessions: [{ ...row }] };
    if (req.method === "subscribe_host" || req.method === "sync_session_states")
      return state(req.method === "subscribe_host");
    if (req.method === "history")
      return {
        kind: "history",
        session: { ...row },
        events: [...allEvents],
        has_more: false,
        before: null,
        needs_earlier: false,
      };
    if (req.method === "poll" || req.method === "poll_sync")
      return {
        kind: "events",
        session: { ...row },
        events: allEvents.filter((e) => e.seq > req.after),
        has_more: false,
      };
    if (req.method === "set_focus_session") return { kind: "ok" };
    if (req.method === "session")
      return { kind: "session", session: { ...row } };
    if (req.method === "send" || req.method === "send_queued")
      return { kind: "accepted", duplicate: false };
    if (req.method === "mark_session_unread") {
      receipts++;
      row = { ...row, unread: req.unread };
      const ack = { kind: "session", session: { ...row } };
      return ack;
    }
    return base(host, req);
  });
  const hook = renderHook(useWorkbench);
  await act(async () => {});
  await act(async () =>
    hook.result.current.openSession({ ...row, hostId: testHost }),
  );
  await act(async () =>
    updateWorkspace(hook.result.current.workspaceId, {
      tabs: [],
      current: "",
      visible: false,
      expanded: false,
      conversationActive: false,
    }),
  );
  const emit = (event: object) =>
    window.dispatchEvent(
      new CustomEvent(HOST_STREAM_EVENT, {
        detail: { host_id: testHost, server_id: "fixture-srv", event },
      }),
    );
  return {
    hook,
    receipts: () => receipts,
    serverUnread: () => row.unread,
    push: async (
      changes: Partial<Session>,
      events: Event[] = [],
      related: SessionStatePatch[] = [],
    ) => {
      row = { ...row, ...changes };
      seq++;
      if (events.length) lastEventSeq = events.at(-1)!.seq;
      allEvents.push(...events);
      const focusFrame = {
        kind: "session_events",
        session_id: "s",
        session: { ...row },
        events,
        has_more: false,
        composer_prediction: null,
      };
      await act(async () => {
        emit(state(false, related));
        emit(focusFrame);
      });
    },
  };
}

it.each(["settings", "expanded workspace"] as const)(
  "does not acknowledge a new main reply hidden by %s",
  async (where) => {
    const f = await reviewFixture({
      status: "running",
      agent_session_busy: true,
    });
    const v = f.hook.result;
    if (where === "settings") {
      await act(async () => v.current.setModal("settings"));
      expect(v.current.modal).toBe("settings");
    } else {
      await act(async () => {
        openSideChatTab(v.current.workspaceId, "side-A", false);
      });
      await act(async () => {
        updateWorkspace(v.current.workspaceId, {
          visible: true,
          expanded: true,
          conversationActive: false,
        });
      });
      expect(v.current.workspace.current).toBe("sideChat:side-A");
      expect(
        v.current.workspace.expanded && !v.current.workspace.conversationActive,
      ).toBe(true);
    }
    await f.push(
      { status: "completed", unread: true, agent_session_busy: false },
      [
        {
          seq: 2,
          at: 2,
          session_id: "s",
          event: { kind: "text", text: "Done" },
        },
        {
          seq: 3,
          at: 3,
          session_id: "s",
          event: { kind: "state", status: "completed", message: null },
        },
      ],
    );
    expect([f.receipts(), f.serverUnread(), v.current.session?.unread]).toEqual(
      [0, true, true],
    );

    if (where === "settings") {
      await act(async () => v.current.setModal(null));
    } else {
      await act(async () =>
        updateWorkspace(v.current.workspaceId, { conversationActive: true }),
      );
    }
    await act(async () => {});
    expect(f.receipts()).toBe(1);
    expect(f.serverUnread()).toBe(false);
    expect(v.current.session?.unread).toBe(false);
  },
);
it("viewing blocking side chat A through its navigation action keeps hidden side B unread", async () => {
  const f = await reviewFixture();
  const v = f.hook.result;
  const base = mocks.request.getMockImplementation()!;
  mocks.request.mockImplementation(async (host, r: Request) => {
    if (r.method === "session" && r.session_id === "side-A")
      return {
        kind: "session",
        session: {
          ...session(),
          status: "completed",
          id: "side-A",
          parent_session_id: "s",
          side_write_pending: true,
        },
      };
    return base(host, r);
  });
  const child = {
    id: "side-B",
    parent_session_id: "s",
    project_id: "p",
    archived: false,
    updated_at: 2,
    last_event_seq: 2,
    unread: false,
    status: "running" as const,
  };
  await f.push({ side_chat_status: "running", unread: false }, [], [child]);
  await f.push(
    { side_chat_status: undefined, unread: true },
    [],
    [
      {
        ...child,
        updated_at: 3,
        last_event_seq: 3,
        unread: true,
        status: "completed",
      },
    ],
  );
  expect([f.receipts(), v.current.session?.unread]).toEqual([0, true]);
  await act(async () => {
    await v.current.openSideChatSession("local", "side-A");
  });
  expect(v.current.workspace.current).toBe("sideChat:side-A");
  expect([f.receipts(), f.serverUnread(), v.current.session?.unread]).toEqual([
    0,
    true,
    true,
  ]);
});
it.each(["running", "waiting"] as const)(
  "shows unconfirmed status on disconnect during a %s turn",
  async (st) => {
    const f = await reviewFixture(
      { status: st, agent_session_open: true, agent_session_busy: true },
      "devbox",
    );
    const v = f.hook.result;
    expect(v.current.hostId).toBe("devbox");
    expect(v.current.connected).toBe(true);
    mocks.connect.mockImplementation(() => new Promise(() => {}));
    const view = renderWithStatus(<Sidebar state={v.current} />);
    await act(async () => {});
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(HOST_DISCONNECTED_EVENT, {
          detail: new HostConnectionError("devbox", "network disconnected"),
        }),
      );
    });
    view.rerender(<Sidebar state={v.current} />);
    expect(v.current.connected).toBe(false);
    const sourceProject = screen
      .getAllByRole("button", { name: "P" })
      .find(
        (item) => item.getAttribute("aria-controls") === "sessions-devbox:p",
      )!;
    if (sourceProject.getAttribute("aria-expanded") === "false")
      fireEvent.click(sourceProject);
    const button = screen.getAllByRole("button", { name: "Task" })[0];
    const icon = button
      .querySelector(".row-status [role=img]")
      ?.getAttribute("aria-label");
    const body = executionStatus(
      v.current.session,
      v.current.events,
      v.current.connected,
    );
    const project = sourceProject;
    if (project.getAttribute("aria-expanded") === "true")
      fireEvent.click(project);
    const projectSignal = Array.from(project.querySelectorAll("[role=img]"))
      .map((e) => e.getAttribute("aria-label"))
      .filter((label) => label?.startsWith("项目中有"))
      .join(" ");
    expect(body).toContain("状态待确认");
    expect(icon).toBe("状态待确认");
    expect(projectSignal).toContain("项目中有对话状态待确认");
  },
);

it.each(["pin_session", "rename_session", "mark_session_unread"] as const)(
  "does not roll completion back when %s returns a stale session",
  async (method) => {
    const f = await reviewFixture({
      status: "running",
      agent_session_open: true,
      agent_session_busy: true,
    });
    const v = f.hook.result;
    let release: () => void = () => {
      throw Error("operation did not start");
    };
    const base = mocks.request.getMockImplementation()!;
    let suspendPoll = false;
    mocks.request.mockImplementation(async (host, r: Request) => {
      if (r.method === method && (!("unread" in r) || r.unread === true)) {
        const snapshot = {
          ...v.current.session!,
          ...(method === "pin_session"
            ? { pinned_at: 123 }
            : method === "rename_session"
              ? { title: "Renamed" }
              : { unread: true }),
        };
        return new Promise((resolve) => {
          release = () => resolve({ kind: "session", session: snapshot });
        });
      }
      if (suspendPoll && (r.method === "poll" || r.method === "poll_sync"))
        return new Promise(() => {});
      return base(host, r);
    });
    const action =
      method === "pin_session"
        ? { method, session_id: "s", pinned: true }
        : method === "rename_session"
          ? { method, session_id: "s", title: "Renamed" }
          : { method, session_id: "s", unread: true };
    let done: Promise<unknown>;
    await act(async () => {
      done = v.current.sessionAction("local", action);
    });
    const fields =
      method === "pin_session"
        ? { pinned_at: 123 }
        : method === "rename_session"
          ? { title: "Renamed" }
          : {};
    await f.push(
      {
        ...fields,
        status: "completed",
        agent_session_busy: false,
        unread: true,
      },
      [
        {
          seq: 2,
          at: 2,
          session_id: "s",
          event: { kind: "text", text: "Done" },
        },
        {
          seq: 3,
          at: 3,
          session_id: "s",
          event: { kind: "state", status: "completed", message: null },
        },
      ],
    );
    expect(v.current.session?.status).toBe("completed");
    suspendPoll = true;
    await act(async () => {
      release();
      await done;
    });
    expect(v.current.session?.status).toBe("completed");
    expect(v.current.events.at(-1)?.event).toMatchObject({
      kind: "state",
      status: "completed",
    });
    if (method === "pin_session") {
      expect(v.current.session?.pinned_at).toBe(123);
    } else if (method === "rename_session") {
      expect(v.current.session?.title).toBe("Renamed");
    } else {
      expect(v.current.session?.unread).toBe(true);
    }
  },
);
