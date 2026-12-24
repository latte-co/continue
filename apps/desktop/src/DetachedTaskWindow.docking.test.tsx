// @vitest-environment jsdom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DetachedTaskWindow } from "./DetachedTaskWindow";
import { exportSideAdmissionHandoff, sideDraftKey } from "./SideChat";
import type { DraftStore } from "./drafts";
import type { DockEventEnvelope } from "./detachedWindows";
import type { Session } from "./protocol";

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
  ackDock: vi.fn(),
  dockTask: vi.fn(),
  restoreTab: vi.fn(),
  drafts: undefined as DraftStore | undefined,
}));

vi.mock("./appLifecycle", () => ({ useAppLifecycle: () => {} }));
vi.mock("./useSubagents", () => ({
  useSubagents: () => ({ subagents: [], loading: false }),
}));
vi.mock("./useSchedules", () => ({
  useSchedules: () => ({
    schedules: [],
    tasksByHost: {},
    loading: false,
  }),
}));
vi.mock("./statusNotices", () => ({ useStatusNotices: () => [] }));
vi.mock("./SessionMentions", () => ({
  SessionMentionsProvider: ({ children }: { children: React.ReactNode }) =>
    children,
}));
vi.mock("./LinkHandling", () => ({
  LinkHandling: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("./Conversation", () => ({
  Conversation: ({ drafts }: { drafts: DraftStore }) => {
    mocks.drafts = drafts;
    return null;
  },
}));
vi.mock("./Workspace", () => ({ Workspace: () => null }));
vi.mock("./TaskOverview", () => ({ TaskOverview: () => null }));
vi.mock("./SessionMenuButton", () => ({ SessionMenuButton: () => null }));
vi.mock("./StatusCenter", () => ({ StatusCenter: () => null }));
vi.mock("./SettingsPage", () => ({ SettingsPage: () => null }));
vi.mock("./SshPasswordDialog", () => ({ SshPasswordDialog: () => null }));
vi.mock("./ScheduleEditorDialog", () => ({ ScheduleEditorDialog: () => null }));
vi.mock("./SideChat", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./SideChat")>()),
  SideChat: () => null,
}));
vi.mock("./SideChatRecoveryDialog", () => ({
  SideChatRecoveryDialog: () => null,
}));
vi.mock("./ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ui")>()),
  StageIsland: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("./workspaceState", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./workspaceState")>()),
  restoreDockedTab: mocks.restoreTab,
}));
vi.mock("./detachedWindows", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./detachedWindows")>()),
  useDetachedWindows: () => [],
  ackDetachedWindowInit: vi.fn(async () => {}),
  ackDockDetachedWindow: mocks.ackDock,
  dockDetachedWindow: mocks.dockTask,
  updateDetachedWindowMeta: vi.fn(async () => {}),
  subscribeTauriEvent: (event: string, handler: (payload: unknown) => void) => {
    const listeners = mocks.listeners.get(event) ?? new Set();
    listeners.add(handler);
    mocks.listeners.set(event, listeners);
    return () => listeners.delete(handler);
  },
}));

const session: Session = {
  id: "session-main",
  project_id: "project-1",
  title: "Task",
  agent: "claude",
  native_id: null,
  model: null,
  effort: null,
  permission_mode: null,
  status: "completed",
  created_at: 1,
  custom_title: false,
  title_requested: false,
  pinned_at: null,
  unread: false,
  archived: false,
  agent_session_open: true,
  agent_session_busy: false,
};

function workbenchFixture() {
  const state = {
    hosts: [],
    hostId: "local",
    host: { id: "local", name: "Local" },
    connected: true,
    connecting: false,
    projects: [],
    sessions: [session],
    session,
    events: [],
    error: "",
    setError: vi.fn(),
    panel: false,
    setPanel: vi.fn(),
    modal: null,
    workspaceId: "workspace-1",
    workspace: {
      expanded: false,
      conversationActive: true,
      current: "conversation",
      tabs: [],
      visible: false,
    },
    rightWidth: 480,
    isSendInFlight: vi.fn(() => false),
    exportPendingSend: vi.fn(() => undefined),
    adoptPendingSend: vi.fn(),
    agentSessionState: vi.fn(() => ({ status: "ready" })),
    agentSessionTransitions: {},
    hostErrors: {},
    hostConnectionStatus: vi.fn(() => "connected"),
    isHostConnected: vi.fn(() => true),
    hostSupportsSchedules: vi.fn(() => false),
    hostConnectionVersions: {},
    setPredictionVisible: vi.fn(),
    refreshHost: vi.fn(),
  };
  return new Proxy(state, {
    get(target, property) {
      if (property in target) return target[property as keyof typeof target];
      return vi.fn();
    },
  });
}

vi.mock("./useWorkbench", () => ({
  useWorkbench: () => workbenchFixture(),
}));

describe("DetachedTaskWindow child docking", () => {
  beforeEach(() => {
    mocks.listeners.clear();
    mocks.ackDock.mockReset().mockResolvedValue(undefined);
    mocks.restoreTab.mockReset();
    mocks.drafts = undefined;
  });

  it("rejects a child dock without adopting its draft while the task is docking", async () => {
    let finishTaskDock: (() => void) | undefined;
    mocks.dockTask.mockReset().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishTaskDock = resolve;
        }),
    );
    render(
      <DetachedTaskWindow
        payload={{
          kind: "task",
          hostId: "local",
          hostName: "Local",
          projectId: "project-1",
          sessionId: session.id,
          session,
          title: session.title,
        }}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "移回主窗口" }));
    await waitFor(() => expect(mocks.dockTask).toHaveBeenCalledTimes(1));

    const sideId = "side-child";
    const request: DockEventEnvelope["request"] = {
      kind: "tab",
      workspaceId: "workspace-1",
      hostId: "local",
      sessionId: session.id,
      tab: {
        id: `sideChat:${sideId}`,
        kind: "sideChat",
        title: "Child",
      },
      sideDraft: {
        text: "child draft must survive",
        references: { scope: "", entries: [] },
      },
      sideAdmission: { version: 1, generation: 9, sends: [] },
    };
    await act(async () => {
      for (const listener of mocks.listeners.get("continue:dock-tab") ?? []) {
        listener({ dockId: "dock-child", request });
      }
    });

    await waitFor(() =>
      expect(mocks.ackDock).toHaveBeenCalledWith(
        "dock-child",
        expect.stringContaining("稍后"),
      ),
    );
    expect(mocks.ackDock).not.toHaveBeenCalledWith("dock-child");
    expect(mocks.restoreTab).not.toHaveBeenCalled();
    const key = sideDraftKey("local", session.id, sideId);
    expect(mocks.drafts?.get(key).text).toBe("");
    expect(exportSideAdmissionHandoff(mocks.drafts!, key)).toMatchObject({
      generation: 0,
      sends: [],
    });

    await act(async () => {
      finishTaskDock?.();
      await Promise.resolve();
    });
  });
});
