// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
  startFocused = true,
) {
  if (testHost !== "local")
    mocks.loadHosts.mockResolvedValue([
      { id: "local", name: "Local" },
      { id: testHost, name: "Devbox", target: "devbox" },
    ]);
  unread = false;
  focused = startFocused;
  let row: Session = {
    ...session(),
    status: "completed",
    unread: false,
    ...initial,
  };
  let seq = 1;
  let lastEventSeq = 1;
  let backgroundUnreadSeq = 0;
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
  const state = (
    reset: boolean,
    related: SessionStatePatch[] = [],
    includeParent = true,
  ) => ({
    kind: "session_states",
    server_id: "fixture-srv",
    reset,
    state_seq: seq,
    runtime_seq: 1,
    patches: reset
      ? []
      : [
          ...related,
          ...(includeParent
            ? [
                {
                  id: row.id,
                  project_id: row.project_id,
                  status: row.status,
                  unread: row.unread,
                  archived: row.archived,
                  updated_at: seq,
                  last_event_seq: lastEventSeq,
                  background_unread_seq: backgroundUnreadSeq,
                  agent_session_open: row.agent_session_open,
                  agent_session_busy: row.agent_session_busy,
                  ...(row.side_chat_status
                    ? { side_chat_status: row.side_chat_status }
                    : {}),
                },
              ]
            : []),
        ],
    upserts: reset
      ? [
          {
            session: { ...row },
            last_event_seq: lastEventSeq,
            background_unread_seq: backgroundUnreadSeq,
            updated_at: seq,
          },
        ]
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
        if (hook.result.current.sessionId === row.id) emit(focusFrame);
      });
    },
    combined: async (
      changes: Partial<Session>,
      events: Event[],
      related: SessionStatePatch[] = [],
    ) => {
      row = { ...row, ...changes };
      seq += 3;
      backgroundUnreadSeq = seq;
      if (events.length) {
        lastEventSeq = events.at(-1)!.seq;
        allEvents.push(...events);
      }
      await act(async () => {
        emit(state(false, related));
        if (hook.result.current.sessionId === row.id)
          emit({
            kind: "session_events",
            session_id: "s",
            session: { ...row },
            events,
            has_more: false,
            composer_prediction: null,
          });
      });
    },
    stateWithoutEvents: async (changes: Partial<Session>, latest: number) => {
      row = { ...row, ...changes };
      seq++;
      lastEventSeq = latest;
      await act(async () => {
        emit(state(false));
      });
    },
    emitSessionEvents: async (changes: Partial<Session>, events: Event[]) => {
      row = { ...row, ...changes };
      if (events.length) lastEventSeq = events.at(-1)!.seq;
      allEvents.push(...events);
      await act(async () => {
        emit({
          kind: "session_events",
          session_id: "s",
          session: { ...row },
          events,
          has_more: false,
          composer_prediction: null,
        });
      });
    },
    pushChildState: async (patch: SessionStatePatch) => {
      seq++;
      await act(async () => {
        emit(state(false, [patch], false));
      });
    },
  };
}

async function flushReadRecovery() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

const childPatch = (
  st: "running" | "completed",
  unreadValue: boolean,
  seq: number,
): SessionStatePatch => ({
  id: "side-B",
  parent_session_id: "s",
  project_id: "p",
  archived: false,
  updated_at: seq,
  last_event_seq: seq,
  unread_seq: seq,
  unread: unreadValue,
  status: st,
});
async function fullSide(
  f: Awaited<ReturnType<typeof reviewFixture>>,
  id: string,
) {
  const v = f.hook.result;
  await act(async () => {
    openSideChatTab(v.current.workspaceId, id, false);
    updateWorkspace(v.current.workspaceId, {
      visible: true,
      expanded: true,
      conversationActive: false,
    });
  });
}
async function moveToOther(f: Awaited<ReturnType<typeof reviewFixture>>) {
  const v = f.hook.result;
  const other: Session = {
    ...v.current.session!,
    id: "other",
    title: "Other",
    status: "completed",
    unread: false,
  };
  const before = mocks.request.getMockImplementation()!;
  mocks.request.mockImplementation(async (h, r: Request) => {
    if ("session_id" in r && r.session_id === "other") {
      if (r.method === "history")
        return {
          kind: "history",
          session: other,
          events: [],
          has_more: false,
          before: null,
          needs_earlier: false,
        };
      if (r.method === "poll" || r.method === "poll_sync")
        return { kind: "events", session: other, events: [], has_more: false };
      if (r.method === "session") return { kind: "session", session: other };
    }
    if (r.method === "sessions") {
      const response = await before(h, r);
      return { ...response, sessions: [...response.sessions, other] };
    }
    return before(h, r);
  });
  await act(async () => {
    v.current.openSession({ ...other, hostId: "local" });
  });
  expect(v.current.sessionId).toBe("other");
}
it.each([
  "same background source",
  "same side source",
  "new side while parent unselected",
] as const)(
  "does not expand a manual click over an unseen completion from %s",
  async (which) => {
    const f = await reviewFixture();
    const v = f.hook.result;
    await fullSide(f, "side-A");
    if (which === "same background source") {
      await f.push({ agent_session_busy: true, unread: false });
      await f.push({ agent_session_busy: false, unread: true });
    } else {
      await f.push(
        { side_chat_status: "running", unread: false },
        [],
        [childPatch("running", false, 2)],
      );
      await f.push(
        { side_chat_status: undefined, unread: true },
        [],
        [childPatch("completed", true, 3)],
      );
    }
    expect([f.serverUnread(), f.receipts()]).toEqual([true, 0]);
    if (which === "new side while parent unselected") await moveToOther(f);
    const base = mocks.request.getMockImplementation()!;
    const stateCuts: number[] = [];
    let seq = 0;
    let syncs = 0;
    mocks.request.mockImplementation(async (h, r: Request) => {
      if (
        r.method === "mark_session_unread" &&
        r.session_id === "s" &&
        !r.unread
      ) {
        stateCuts.push(r.expected_state_seq ?? 0);
        if (stateCuts.length === 1) seq = stateCuts[0] + 4;
        if ((r.expected_state_seq ?? 0) < seq)
          return {
            kind: "session",
            session: {
              ...session(),
              id: "s",
              status: "completed",
              unread: true,
            },
          };
        return base(h, r);
      }
      if (r.method === "sync_session_states" && seq) {
        syncs++;
        const parent: SessionStatePatch = {
          id: "s",
          project_id: "p",
          archived: false,
          status: "completed",
          unread: true,
          updated_at: seq,
          last_event_seq: 1,
          background_unread_seq: which === "same background source" ? seq : 0,
          agent_session_open: true,
          agent_session_busy: false,
        };
        const side = {
          ...childPatch("completed", true, 8),
          id: which === "same side source" ? "side-B" : "side-C",
        };
        return {
          kind: "session_states",
          server_id: "fixture-srv",
          reset: false,
          state_seq: seq,
          runtime_seq: 1,
          patches:
            which === "same background source" ? [parent] : [side, parent],
          upserts: [],
        };
      }
      return base(h, r);
    });
    await act(async () => {
      await v.current.sessionAction("local", {
        method: "mark_session_unread",
        session_id: "s",
        unread: false,
      });
      await flushReadRecovery();
    });
    expect(syncs).toBe(1);
    expect([stateCuts.length, f.serverUnread()]).toEqual([1, true]);
  },
);
it("does not recreate a consumed side reminder when reopening a main reply", async () => {
  const f = await reviewFixture();
  const v = f.hook.result;
  await act(async () => {
    openSideChatTab(v.current.workspaceId, "side-B", false);
    updateWorkspace(v.current.workspaceId, {
      visible: true,
      expanded: false,
      conversationActive: false,
    });
  });
  await f.push(
    { side_chat_status: "running", unread: false },
    [],
    [childPatch("running", false, 2)],
  );
  await f.push(
    { side_chat_status: undefined, unread: true },
    [],
    [childPatch("completed", true, 3)],
  );
  await act(async () => {
    await flushReadRecovery();
  });
  expect([f.receipts(), f.serverUnread()]).toEqual([1, false]);
  await act(async () =>
    updateWorkspace(v.current.workspaceId, {
      visible: false,
      expanded: false,
      conversationActive: true,
    }),
  );
  await moveToOther(f);
  await f.push({ status: "running", unread: false, agent_session_busy: true }, [
    {
      seq: 2,
      at: 2,
      session_id: "s",
      event: { kind: "user", request_id: "new", text: "new main turn" },
    },
  ]);
  await f.push(
    { status: "completed", unread: true, agent_session_busy: false },
    [
      {
        seq: 3,
        at: 3,
        session_id: "s",
        event: { kind: "text", text: "new main reply" },
      },
      {
        seq: 4,
        at: 4,
        session_id: "s",
        event: { kind: "state", status: "completed", message: null },
      },
    ],
  );
  expect([f.receipts(), f.serverUnread()]).toEqual([1, true]);
  const parent = await mocks.request("local", {
    method: "session",
    session_id: "s",
  });
  await act(async () => {
    v.current.openSession({ ...parent.session, hostId: "local" });
    await flushReadRecovery();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2200);
  });
  expect(v.current.sessionId).toBe("s");
  expect(v.current.events.at(-1)?.seq).toBe(4);
  expect(v.current.workspace.visible).toBe(false);
  const before = [f.receipts(), f.serverUnread(), v.current.session?.unread];
  await fullSide(f, "side-B");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(100);
  });
  expect(before).toEqual([2, false, false]);
});
it("never acknowledges an automatic read beyond the transcript when a state hint arrives first", async () => {
  const f = await reviewFixture({
    status: "running",
    unread: false,
    agent_session_busy: true,
  });
  const v = f.hook.result;
  expect(v.current.events.at(-1)?.seq).toBe(1);
  const base = mocks.request.getMockImplementation()!;
  const sent: Array<[number | undefined, number | undefined]> = [];
  mocks.request.mockImplementation(async (h, r: Request) => {
    if (
      r.method === "history" ||
      r.method === "poll" ||
      r.method === "poll_sync"
    )
      return new Promise(() => {});
    if (r.method === "mark_session_unread" && !r.unread) {
      sent.push([r.expected_last_event_seq, r.expected_state_seq]);
      if ((r.expected_last_event_seq ?? 0) < 3)
        return {
          kind: "session",
          session: { ...v.current.session!, status: "completed", unread: true },
        };
    }
    return base(h, r);
  });
  await f.stateWithoutEvents(
    { status: "completed", unread: true, agent_session_busy: false },
    3,
  );
  expect(v.current.session?.unread).toBe(true);
  expect(v.current.events.at(-1)?.seq).toBe(1);
  await act(async () => {
    v.current.openSession({ ...v.current.session!, hostId: "local" });
    await flushReadRecovery();
  });
  expect(f.serverUnread()).toBe(true);
  expect(sent.every(([event]) => (event ?? 0) <= 1)).toBe(true);
});
it("preserves a hidden background completion when it shares a sync frame with the main completion", async () => {
  const f = await reviewFixture({
    status: "running",
    unread: false,
    agent_session_busy: true,
  });
  const v = f.hook.result;
  await f.combined(
    { status: "completed", agent_session_busy: false, unread: true },
    [
      {
        seq: 2,
        at: 2,
        session_id: "s",
        event: { kind: "text", text: "main done" },
      },
      {
        seq: 3,
        at: 3,
        session_id: "s",
        event: { kind: "state", status: "completed", message: null },
      },
    ],
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2100);
  });
  expect(v.current.events.at(-1)?.seq).toBe(3);
  expect(v.current.workspace.visible).toBe(false);
  const before = [f.receipts(), f.serverUnread()];
  await act(async () => {
    updateWorkspace(v.current.workspaceId, {
      visible: true,
      expanded: true,
      conversationActive: false,
      current: "subagents",
      tabs: [{ id: "subagents", kind: "subagents" }],
    });
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(100);
  });
  expect(before).toEqual([0, true]);
  expect([f.receipts(), f.serverUnread()]).toEqual([1, false]);
});
it("preserves a hidden background completion when it shares a sync frame with a side completion", async () => {
  const f = await reviewFixture();
  const v = f.hook.result;
  await fullSide(f, "side-A");
  await f.push(
    { side_chat_status: "running", unread: false },
    [],
    [childPatch("running", false, 2)],
  );
  await f.push(
    { side_chat_status: undefined, unread: true },
    [],
    [childPatch("completed", true, 3)],
  );
  await f.push(
    { side_chat_status: "running", unread: true },
    [],
    [{ ...childPatch("running", false, 4), id: "side-C" }],
  );
  await f.combined(
    { side_chat_status: undefined, unread: true },
    [],
    [{ ...childPatch("completed", true, 8), id: "side-C" }],
  );
  expect([f.receipts(), f.serverUnread()]).toEqual([0, true]);
  await fullSide(f, "side-B");
  await fullSide(f, "side-C");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  const before = [f.receipts(), f.serverUnread()];
  await act(async () => {
    updateWorkspace(v.current.workspaceId, {
      visible: true,
      expanded: true,
      conversationActive: false,
      current: "subagents",
      tabs: [{ id: "subagents", kind: "subagents" }],
    });
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(100);
  });
  expect(before).toEqual([0, true]);
  expect([f.receipts(), f.serverUnread()]).toEqual([1, false]);
});

it("retries read receipt when real server unread_seq advances alongside already-delivered main turn events", async () => {
  const f = await reviewFixture({
    status: "running",
    unread: false,
    agent_session_busy: true,
  });
  const v = f.hook.result;
  // Seed real-server parent unread_seq from an earlier sync frame (as store.rs always emits).
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent(HOST_STREAM_EVENT, {
        detail: {
          host_id: "local",
          server_id: "fixture-srv",
          event: {
            kind: "session_states",
            server_id: "fixture-srv",
            state_seq: 2,
            runtime_seq: 1,
            reset: false,
            upserts: [],
            patches: [
              {
                id: "s",
                project_id: "p",
                status: "running",
                unread: false,
                archived: false,
                updated_at: 2,
                last_event_seq: 1,
                unread_seq: 1,
                background_unread_seq: 0,
                agent_session_open: true,
                agent_session_busy: true,
              },
            ],
          },
        },
      }),
    );
  });
  const base = mocks.request.getMockImplementation()!;
  const sent: Array<[number | undefined, number | undefined]> = [];
  let durableUnread = true;
  let syncCalls = 0;
  mocks.request.mockImplementation(async (h, r: Request) => {
    if (r.method === "mark_session_unread" && !r.unread) {
      sent.push([r.expected_last_event_seq, r.expected_state_seq]);
      if (
        (r.expected_last_event_seq ?? 0) >= 3 &&
        (r.expected_state_seq ?? 0) >= 5
      ) {
        durableUnread = false;
      }
      return {
        kind: "session",
        session: {
          ...v.current.session!,
          status: "completed",
          agent_session_busy: false,
          unread: durableUnread,
        },
      };
    }
    if (r.method === "sync_session_states") {
      syncCalls++;
      return {
        kind: "session_states",
        server_id: "fixture-srv",
        state_seq: 6,
        runtime_seq: 2,
        reset: false,
        upserts: [],
        patches: [
          {
            id: "s",
            project_id: "p",
            status: "completed",
            unread: durableUnread,
            archived: false,
            updated_at: 6,
            last_event_seq: 3,
            unread_seq: 5,
            background_unread_seq: 0,
            agent_session_open: true,
            agent_session_busy: false,
          },
        ],
      };
    }
    return base(h, r);
  });
  await f.emitSessionEvents(
    { status: "completed", unread: true, agent_session_busy: false },
    [
      {
        seq: 2,
        at: 2,
        session_id: "s",
        event: { kind: "text", text: "Latest turn reply" },
      },
      {
        seq: 3,
        at: 3,
        session_id: "s",
        event: { kind: "state", status: "completed", message: null },
      },
    ],
  );
  await act(async () => {
    await flushReadRecovery();
  });
  expect(syncCalls).toBe(1);
  expect(sent).toEqual([
    [3, 2],
    [3, 6],
  ]);
  expect(durableUnread).toBe(false);
  expect(v.current.session?.unread).toBe(false);
});

it("blocks read-receipt recovery when unread_seq advances without new delivered main events", async () => {
  const f = await reviewFixture({ status: "completed", unread: false });
  const v = f.hook.result;
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent(HOST_STREAM_EVENT, {
        detail: {
          host_id: "local",
          server_id: "fixture-srv",
          event: {
            kind: "session_states",
            server_id: "fixture-srv",
            state_seq: 2,
            runtime_seq: 1,
            reset: false,
            upserts: [],
            patches: [
              {
                id: "s",
                project_id: "p",
                status: "completed",
                unread: true,
                archived: false,
                updated_at: 2,
                last_event_seq: 1,
                unread_seq: 2,
                background_unread_seq: 0,
                agent_session_open: true,
                agent_session_busy: false,
              },
            ],
          },
        },
      }),
    );
  });
  const base = mocks.request.getMockImplementation()!;
  const sent: Array<[number | undefined, number | undefined]> = [];
  let durableUnread = true;
  let syncCalls = 0;
  mocks.request.mockImplementation(async (h, r: Request) => {
    if (r.method === "mark_session_unread" && !r.unread) {
      sent.push([r.expected_last_event_seq, r.expected_state_seq]);
      if ((r.expected_state_seq ?? 0) >= 5) {
        durableUnread = false;
      }
      return {
        kind: "session",
        session: { ...v.current.session!, unread: durableUnread },
      };
    }
    if (r.method === "sync_session_states") {
      syncCalls++;
      return {
        kind: "session_states",
        server_id: "fixture-srv",
        state_seq: 6,
        runtime_seq: 1,
        reset: false,
        upserts: [],
        patches: [
          {
            id: "s",
            project_id: "p",
            status: "completed",
            unread: true,
            archived: false,
            updated_at: 6,
            last_event_seq: 1,
            unread_seq: 5,
            background_unread_seq: 0,
            agent_session_open: true,
            agent_session_busy: false,
          },
        ],
      };
    }
    return base(h, r);
  });
  await act(async () => {
    await v.current.sessionAction("local", {
      method: "mark_session_unread",
      session_id: "s",
      unread: false,
    });
    await flushReadRecovery();
  });
  expect(syncCalls).toBe(1);
  expect(sent).toEqual([[1, 2]]);
  expect(durableUnread).toBe(true);
});

it("clears unread when opening a completed session in an unfocused window that then gains focus", async () => {
  const f = await reviewFixture({ status: "completed", unread: false });
  const v = f.hook.result;
  await moveToOther(f);
  await f.push(
    { status: "completed", unread: true, agent_session_busy: true },
    [
      {
        seq: 2,
        at: 2,
        session_id: "s",
        event: { kind: "text", text: "Done while away" },
      },
      {
        seq: 3,
        at: 3,
        session_id: "s",
        event: { kind: "state", status: "completed", message: null },
      },
    ],
  );
  expect(f.serverUnread()).toBe(true);
  focused = false;
  await act(async () => {
    v.current.openSession({
      ...session(),
      id: "s",
      status: "completed",
      unread: true,
      agent_session_busy: true,
      hostId: "local",
    });
    await flushReadRecovery();
  });
  expect(v.current.sessionId).toBe("s");
  expect(v.current.events.at(-1)?.seq).toBe(3);
  expect(f.serverUnread()).toBe(true);
  focused = true;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await flushReadRecovery();
  });
  expect(f.serverUnread()).toBe(false);
  expect(v.current.session?.unread).toBe(false);
});

it("still acknowledges read when a runtime update lands while poll_sync is in flight", async () => {
  const f = await reviewFixture({
    status: "running",
    unread: false,
    agent_session_busy: true,
  });
  const v = f.hook.result;
  const base = mocks.request.getMockImplementation()!;
  let releasePoll!: () => void;
  const waitPoll = new Promise<void>((resolve) => {
    releasePoll = resolve;
  });
  let interceptPoll = true;
  const latestEvents: Event[] = [
    {
      seq: 2,
      at: 2,
      session_id: "s",
      event: { kind: "text", text: "Completed reply" },
    },
    {
      seq: 3,
      at: 3,
      session_id: "s",
      event: { kind: "state", status: "completed", message: null },
    },
  ];
  mocks.request.mockImplementation(async (h, r: Request) => {
    if (interceptPoll && (r.method === "poll_sync" || r.method === "poll")) {
      interceptPoll = false;
      await waitPoll;
      return {
        kind: "events",
        session: {
          ...session(),
          id: "s",
          status: "completed",
          unread: true,
          agent_session_busy: true,
        },
        events: latestEvents,
        has_more: false,
      };
    }
    return base(h, r);
  });
  await f.stateWithoutEvents(
    { status: "completed", unread: true, agent_session_busy: true },
    3,
  );
  // Advance past push grace timer so poll_sync starts and awaits waitPoll.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500);
  });
  // While poll_sync is in flight, a runtime_seq update clears agent_session_busy.
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent(HOST_STREAM_EVENT, {
        detail: {
          host_id: "local",
          server_id: "fixture-srv",
          event: {
            kind: "session_states",
            server_id: "fixture-srv",
            state_seq: 10,
            runtime_seq: 5,
            reset: false,
            upserts: [],
            patches: [
              {
                id: "s",
                project_id: "p",
                status: "completed",
                unread: true,
                archived: false,
                updated_at: 10,
                last_event_seq: 3,
                unread_seq: 9,
                background_unread_seq: 0,
                agent_session_open: true,
                agent_session_busy: false,
              },
            ],
          },
        },
      }),
    );
  });
  await act(async () => {
    releasePoll();
    await flushReadRecovery();
  });
  expect(v.current.events.at(-1)?.seq).toBe(3);
  expect(f.serverUnread()).toBe(false);
  expect(v.current.session?.unread).toBe(false);
});

it("does not clear unread when clicking an uncached session again before initial history loads", async () => {
  const f = await reviewFixture({ status: "completed", unread: false });
  const v = f.hook.result;
  const base = mocks.request.getMockImplementation()!;
  let releaseHistory!: () => void;
  const waitHistory = new Promise<void>((resolve) => {
    releaseHistory = resolve;
  });
  let serverUnread = true;
  const sentReceipts: Array<number | undefined> = [];
  const latestEvents: Event[] = [
    {
      seq: 1,
      at: 1,
      session_id: "uncached",
      event: { kind: "user", text: "Hi", request_id: "req-1" },
    },
    {
      seq: 2,
      at: 2,
      session_id: "uncached",
      event: { kind: "text", text: "Reply" },
    },
    {
      seq: 3,
      at: 3,
      session_id: "uncached",
      event: { kind: "state", status: "completed", message: null },
    },
  ];
  mocks.request.mockImplementation(async (h, r: Request) => {
    if (r.method === "history" && r.session_id === "uncached") {
      await waitHistory;
      return {
        kind: "history",
        session: {
          ...session(),
          id: "uncached",
          status: "completed",
          unread: serverUnread,
        },
        events: latestEvents,
        has_more: false,
        before: null,
        needs_earlier: false,
      };
    }
    if (
      r.method === "mark_session_unread" &&
      r.session_id === "uncached" &&
      !r.unread
    ) {
      sentReceipts.push(r.expected_last_event_seq);
      if (
        r.expected_last_event_seq === undefined ||
        r.expected_last_event_seq >= 3
      ) {
        serverUnread = false;
      }
      return {
        kind: "session",
        session: {
          ...session(),
          id: "uncached",
          status: "completed",
          unread: serverUnread,
        },
      };
    }
    return base(h, r);
  });

  const target = {
    ...session(),
    id: "uncached",
    status: "completed" as const,
    unread: true,
    hostId: "local",
  };
  await act(async () => {
    v.current.openSession(target);
  });
  // Clicking the same session again before initial history returns must not send an unguarded read receipt.
  await act(async () => {
    v.current.openSession(target);
    await flushReadRecovery();
  });
  expect(sentReceipts).toEqual([]);
  expect(serverUnread).toBe(true);

  await act(async () => {
    releaseHistory();
    await flushReadRecovery();
  });
  expect(sentReceipts).toEqual([3]);
  expect(serverUnread).toBe(false);
});

it("does not let a historical settled side chat on baseline reset block parent read receipts", async () => {
  const f = await reviewFixture({ status: "completed", unread: false });
  const v = f.hook.result;
  // Simulate a reconnect/app-launch baseline reset containing an already-viewed
  // child side chat (durable unread=true, unread_seq=5) whose parent has a newer
  // main unread turn (unread=true, unread_seq=12, last_event_seq=2).
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent(HOST_STREAM_EVENT, {
        detail: {
          host_id: "local",
          server_id: "fixture-srv",
          event: {
            kind: "session_states",
            server_id: "fixture-srv",
            state_seq: 12,
            runtime_seq: 3,
            reset: true,
            upserts: [
              {
                session: {
                  ...session(),
                  id: "s",
                  status: "completed",
                  unread: true,
                },
                updated_at: 12,
                last_event_seq: 2,
                unread_seq: 12,
                background_unread_seq: 0,
              },
              {
                session: {
                  ...session(),
                  id: "side-old",
                  parent_session_id: "s",
                  status: "completed",
                  unread: true,
                },
                updated_at: 5,
                last_event_seq: 1,
                unread_seq: 5,
                background_unread_seq: 0,
              },
            ],
            patches: [],
          },
        },
      }),
    );
    await flushReadRecovery();
  });
  await f.emitSessionEvents({ status: "completed", unread: true }, [
    {
      seq: 2,
      at: 2,
      session_id: "s",
      event: { kind: "text", text: "New main turn reply" },
    },
  ]);
  await act(async () => {
    await flushReadRecovery();
  });
  expect(v.current.session?.unread).toBe(false);
  expect(f.serverUnread()).toBe(false);
});

it("preserves background unread reminder across a parent-only baseline reset until the tasks pane is opened", async () => {
  const f = await reviewFixture({ status: "completed", unread: false });
  const v = f.hook.result;
  const base = mocks.request.getMockImplementation()!;
  let durableUnread = true;
  let ackCount = 0;
  mocks.request.mockImplementation(async (h, r: Request) => {
    if (r.method === "mark_session_unread" && !r.unread) {
      ackCount++;
      durableUnread = false;
      return {
        kind: "session",
        session: {
          ...session(),
          id: "s",
          status: "completed",
          unread: false,
        },
      };
    }
    return base(h, r);
  });

  // Lose focus before a background task completes with no new main transcript
  // event (`last_event_seq` stays at 1). Server delivers a real parent-only
  // baseline snapshot (`reset: true`, no side chats) per `store.rs`.
  focused = false;
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent(HOST_STREAM_EVENT, {
        detail: {
          host_id: "local",
          server_id: "fixture-srv",
          event: {
            kind: "session_states",
            server_id: "fixture-srv",
            state_seq: 12,
            runtime_seq: 3,
            reset: true,
            upserts: [
              {
                session: {
                  ...session(),
                  id: "s",
                  status: "completed",
                  unread: true,
                },
                updated_at: 12,
                last_event_seq: 1,
                unread_seq: 12,
                background_unread_seq: 0,
              },
            ],
            patches: [],
          },
        },
      }),
    );
    await flushReadRecovery();
  });

  // Regaining window focus on the main conversation alone must NOT clear the
  // unseen background task reminder.
  focused = true;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await flushReadRecovery();
  });
  expect(ackCount).toBe(0);
  expect(durableUnread).toBe(true);
  expect(v.current.session?.unread).toBe(true);

  // Opening the tasks (`subagents`) pane consumes the deferred background
  // reminder and acknowledges read exactly once.
  await act(async () => {
    updateWorkspace(v.current.workspaceId, {
      visible: true,
      current: "subagents",
      tabs: [{ id: "subagents", kind: "subagents" }],
    });
    await flushReadRecovery();
  });
  expect(ackCount).toBe(1);
  expect(durableUnread).toBe(false);
  expect(v.current.session?.unread).toBe(false);
});

it.each(["incremental-then-reset", "reset-then-reset"] as const)(
  "preserves background unread reminder across %s on the same server until tasks pane is opened",
  async (sequence) => {
    const f = await reviewFixture({ status: "completed", unread: false });
    const v = f.hook.result;
    const base = mocks.request.getMockImplementation()!;
    let durableUnread = true;
    let ackCount = 0;
    mocks.request.mockImplementation(async (h, r: Request) => {
      if (r.method === "mark_session_unread" && !r.unread) {
        ackCount++;
        durableUnread = false;
        return {
          kind: "session",
          session: {
            ...session(),
            id: "s",
            status: "completed",
            unread: false,
          },
        };
      }
      return base(h, r);
    });

    focused = false;
    const emitSync = async (reset: boolean, stateSeq: number) => {
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent(HOST_STREAM_EVENT, {
            detail: {
              host_id: "local",
              server_id: "fixture-srv",
              event: {
                kind: "session_states",
                server_id: "fixture-srv",
                state_seq: stateSeq,
                runtime_seq: 3,
                reset,
                upserts: reset
                  ? [
                      {
                        session: {
                          ...session(),
                          id: "s",
                          status: "completed",
                          unread: true,
                        },
                        updated_at: 12,
                        last_event_seq: 1,
                        unread_seq: 12,
                        background_unread_seq: 0,
                      },
                    ]
                  : [],
                patches: reset
                  ? []
                  : [
                      {
                        id: "s",
                        project_id: "p",
                        status: "completed",
                        unread: true,
                        archived: false,
                        updated_at: 12,
                        last_event_seq: 1,
                        unread_seq: 12,
                        background_unread_seq: 0,
                      },
                    ],
              },
            },
          }),
        );
        await flushReadRecovery();
      });
    };

    // First unread notification (incremental or reset) followed by another full reset.
    await emitSync(sequence === "reset-then-reset", 12);
    await emitSync(true, 13);

    // Returning via both visibilitychange and focus on the main conversation must
    // still send 0 read receipts while the tasks pane remains closed.
    focused = true;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
      await flushReadRecovery();
    });
    expect(ackCount).toBe(0);
    expect(durableUnread).toBe(true);
    expect(v.current.session?.unread).toBe(true);

    // Opening the tasks (`subagents`) pane consumes the preserved reminder once.
    await act(async () => {
      updateWorkspace(v.current.workspaceId, {
        visible: true,
        current: "subagents",
        tabs: [{ id: "subagents", kind: "subagents" }],
      });
      await flushReadRecovery();
    });
    expect(ackCount).toBe(1);
    expect(durableUnread).toBe(false);
    expect(v.current.session?.unread).toBe(false);
  },
);

it("clears preserved background unread reminder when a same-server reset explicitly reports unread=false", async () => {
  const f = await reviewFixture({ status: "completed", unread: false });
  const v = f.hook.result;
  focused = false;
  // Background completion marks session unread via incremental patch.
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent(HOST_STREAM_EVENT, {
        detail: {
          host_id: "local",
          server_id: "fixture-srv",
          event: {
            kind: "session_states",
            server_id: "fixture-srv",
            state_seq: 12,
            runtime_seq: 3,
            reset: false,
            upserts: [],
            patches: [
              {
                id: "s",
                project_id: "p",
                status: "completed",
                unread: true,
                archived: false,
                updated_at: 12,
                last_event_seq: 1,
                unread_seq: 12,
                background_unread_seq: 0,
              },
            ],
          },
        },
      }),
    );
    await flushReadRecovery();
  });
  // Peer acknowledges read; same-server reset explicitly returns unread=false.
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent(HOST_STREAM_EVENT, {
        detail: {
          host_id: "local",
          server_id: "fixture-srv",
          event: {
            kind: "session_states",
            server_id: "fixture-srv",
            state_seq: 13,
            runtime_seq: 3,
            reset: true,
            upserts: [
              {
                session: {
                  ...session(),
                  id: "s",
                  status: "completed",
                  unread: false,
                },
                updated_at: 13,
                last_event_seq: 1,
                unread_seq: 12,
                background_unread_seq: 0,
              },
            ],
            patches: [],
          },
        },
      }),
    );
    await flushReadRecovery();
  });
  expect(v.current.session?.unread).toBe(false);

  // Subsequent normal main turn completion must clear cleanly on focus without
  // any stale background reminder blocking it.
  focused = true;
  await f.push({ status: "completed", unread: true }, [
    {
      seq: 2,
      at: 2,
      session_id: "s",
      event: { kind: "state", status: "completed", message: null },
    },
  ]);
  await act(async () => {
    await flushReadRecovery();
  });
  expect(v.current.session?.unread).toBe(false);
  expect(f.serverUnread()).toBe(false);
});

it("applies confirmed read receipt when unrelated metadata advances state_seq in flight", async () => {
  const f = await reviewFixture({ status: "running", unread: false });
  const v = f.hook.result;
  const base = mocks.request.getMockImplementation()!;
  let releaseRead!: () => void;
  const waitRead = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  let serverUnread = true;
  let readIntercepted = false;
  mocks.request.mockImplementation(async (h, r: Request) => {
    if (r.method === "mark_session_unread" && !r.unread && !readIntercepted) {
      readIntercepted = true;
      await waitRead;
      serverUnread = false;
      return {
        kind: "session",
        session: {
          ...v.current.session!,
          status: "completed",
          unread: false,
        },
      };
    }
    return base(h, r);
  });

  await act(async () => {
    await f.emitSessionEvents({ status: "completed", unread: true }, [
      {
        seq: 2,
        at: 2,
        session_id: "s",
        event: { kind: "state", status: "completed", message: null },
      },
    ]);
  });
  expect(readIntercepted).toBe(true);
  // While the read receipt is in flight, an async title update bumps state_seq
  // without advancing unread_seq, background_unread_seq, or last_event_seq.
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent(HOST_STREAM_EVENT, {
        detail: {
          host_id: "local",
          server_id: "fixture-srv",
          event: {
            kind: "session_states",
            server_id: "fixture-srv",
            state_seq: 9,
            runtime_seq: 2,
            reset: false,
            upserts: [
              {
                session: {
                  ...session(),
                  id: "s",
                  title: "Generated Title",
                  status: "completed",
                  unread: true,
                },
                updated_at: 9,
                last_event_seq: 2,
                unread_seq: 1,
                background_unread_seq: 0,
              },
            ],
            patches: [],
          },
        },
      }),
    );
  });

  await act(async () => {
    releaseRead();
    await flushReadRecovery();
  });

  expect(serverUnread).toBe(false);
  expect(v.current.session?.title).toBe("Generated Title");
  expect(v.current.session?.unread).toBe(false);
});

it("acknowledges main unread on window focus even when a child side chat is still running", async () => {
  const f = await reviewFixture({ status: "running", unread: false });
  const v = f.hook.result;
  focused = false;
  await f.push(
    { status: "completed", unread: true, side_chat_status: "running" },
    [
      {
        seq: 2,
        at: 2,
        session_id: "s",
        event: { kind: "state", status: "completed", message: null },
      },
    ],
  );
  expect(f.serverUnread()).toBe(true);
  expect(v.current.session?.unread).toBe(true);

  focused = true;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await flushReadRecovery();
  });

  expect(f.serverUnread()).toBe(false);
  expect(v.current.session?.unread).toBe(false);
});

it("acknowledges a settled unread conversation when closing a modal reveals main", async () => {
  const f = await reviewFixture({ status: "running", unread: false });
  const v = f.hook.result;
  await act(async () => {
    v.current.setModal("settings");
  });
  await f.push({ status: "completed", unread: true }, [
    {
      seq: 2,
      at: 2,
      session_id: "s",
      event: { kind: "state", status: "completed", message: null },
    },
  ]);
  expect(f.serverUnread()).toBe(true);
  expect(v.current.session?.unread).toBe(true);

  await act(async () => {
    v.current.setModal(null);
    await flushReadRecovery();
  });

  expect(f.serverUnread()).toBe(false);
  expect(v.current.session?.unread).toBe(false);
});
