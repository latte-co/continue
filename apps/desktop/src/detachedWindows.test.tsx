// @vitest-environment jsdom
import { StrictMode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithStatus as render } from "./test/renderWithStatus";
import { DetachedTabWindow } from "./DetachedTabWindow";
import {
  fetchDetachedWindowInit,
  findDetachedTabWindow,
  findDetachedTaskWindow,
  isDetachedWindowLabel,
  readDetachedWindowLabelFromLocation,
  resetDetachedWindowsStoreForTests,
  subscribeTauriEvent,
  type DetachedWindowSummary,
} from "./detachedWindows";
import {
  detachedTabWorkspaceKey,
  openWorkspaceResource,
  readWorkspace,
  removeWorkspace,
  restoreDockedTab,
  updateWorkspace,
} from "./workspaceState";
import { Workspace } from "./Workspace";
import { Sidebar } from "./Sidebar";
import { SessionActions } from "./SessionActions";
import type { Workbench } from "./useWorkbench";
import type { Session } from "./protocol";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  invoke: vi.fn(),
}));

vi.mock("./api", () => ({
  native: true,
  request: mocks.request,
  message: String,
  connect: vi.fn(async () => ({
    kind: "hello",
    version: 1,
    server_id: "srv-test",
    agents: [],
  })),
  loadHosts: vi.fn(async () => []),
  localHost: { id: "local", name: "本机", ssh: null, server_path: null },
  subscribeHostEvents: vi.fn(() => () => {}),
}));

const sampleSession = (): Session => ({
  id: "sess-1",
  project_id: "proj-1",
  title: "重构窗口拆分",
  agent: "claude",
  native_id: "nat-1",
  model: "claude-sonnet-4-5",
  effort: null,
  permission_mode: null,
  status: "completed",
  created_at: 100,
  custom_title: false,
  title_requested: false,
  pinned_at: null,
  unread: false,
  archived: false,
});

function installMockTauriInternals(label = "main") {
  Object.defineProperty(window, "__TAURI_INTERNALS__", {
    configurable: true,
    writable: true,
    value: {
      invoke: mocks.invoke,
      transformCallback: () => 1,
      metadata: {
        currentWindow: { label },
        currentWebview: { windowLabel: label, label },
      },
    },
  });
  Object.defineProperty(window, "__TAURI_EVENT_PLUGIN_INTERNALS__", {
    configurable: true,
    writable: true,
    value: {
      unregisterListener: () => {},
    },
  });
}

function clearMockTauriInternals() {
  delete (
    window as unknown as {
      __TAURI_INTERNALS__?: unknown;
      __TAURI_EVENT_PLUGIN_INTERNALS__?: unknown;
    }
  ).__TAURI_INTERNALS__;
  delete (
    window as unknown as {
      __TAURI_EVENT_PLUGIN_INTERNALS__?: unknown;
    }
  ).__TAURI_EVENT_PLUGIN_INTERNALS__;
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  localStorage.setItem(
    "continue.sidebar-sections.v1",
    JSON.stringify({ recent: false }),
  );
  vi.clearAllMocks();
  mocks.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "focus_detached_window") return true;
    return undefined;
  });
  mocks.request.mockImplementation(async (_hostId, req) => {
    if (req.method === "files") {
      return { kind: "files", entries: [], truncated: false };
    }
    if (req.method === "git_status") {
      return { kind: "git_status", changes: [], truncated: false };
    }
    return { kind: "ok" };
  });
  resetDetachedWindowsStoreForTests([]);
});

afterEach(async () => {
  cleanup();
  await Promise.resolve();
  await Promise.resolve();
  clearMockTauriInternals();
  resetDetachedWindowsStoreForTests([]);
});

describe("detachedWindows label validation and lookup", () => {
  it("accepts strict detached UUID labels and rejects main, browser child, and malformed labels", () => {
    const valid = "detached-11111111-2222-4333-8444-555555555555";
    expect(isDetachedWindowLabel(valid)).toBe(true);
    expect(isDetachedWindowLabel(valid.toUpperCase())).toBe(true);
    expect(isDetachedWindowLabel("main")).toBe(false);
    expect(
      isDetachedWindowLabel("browser-11111111-2222-4333-8444-555555555555"),
    ).toBe(false);
    expect(isDetachedWindowLabel("detached-../etc/passwd")).toBe(false);
    expect(isDetachedWindowLabel("detached-short")).toBe(false);
    expect(isDetachedWindowLabel(null)).toBe(false);

    expect(readDetachedWindowLabelFromLocation(`?detached=${valid}`)).toBe(
      valid,
    );
    expect(readDetachedWindowLabelFromLocation("?detached=main")).toBeNull();
    expect(
      readDetachedWindowLabelFromLocation(
        "?detached=browser-11111111-2222-4333-8444-555555555555",
      ),
    ).toBeNull();
  });

  it("matches detached task and tab summaries by exact scope", () => {
    const summaries: DetachedWindowSummary[] = [
      {
        label: "detached-11111111-2222-4333-8444-555555555555",
        kind: "task",
        hostId: "local",
        projectId: "proj-1",
        sessionId: "sess-1",
        workspaceId: "sess-1",
        title: "重构窗口拆分",
      },
      {
        label: "detached-22222222-3333-4444-8555-666666666666",
        kind: "tab",
        hostId: "local",
        projectId: "proj-1",
        sessionId: "sess-1",
        workspaceId: "sess-1",
        tabId: "files",
        tabKind: "files",
        title: "文件",
      },
    ];

    expect(findDetachedTaskWindow(summaries, "local", "sess-1")?.label).toBe(
      summaries[0].label,
    );
    expect(
      findDetachedTaskWindow(summaries, "ssh-prod", "sess-1"),
    ).toBeUndefined();
    expect(findDetachedTabWindow(summaries, "sess-1", "files")?.label).toBe(
      summaries[1].label,
    );
    expect(findDetachedTabWindow(summaries, "sess-1", "diff")).toBeUndefined();
  });

  it("deduplicates fetchDetachedWindowInit calls under React StrictMode double-mount so transient drafts survive", async () => {
    installMockTauriInternals();
    const label = "detached-12345678-1234-4234-8234-123456789abc";
    let readCount = 0;
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "detached_window_init") {
        readCount += 1;
        return {
          kind: "task",
          hostId: "local",
          hostName: "本机",
          projectId: "proj-1",
          sessionId: "sess-1",
          title: "StrictMode Draft",
          ...(readCount === 1
            ? {
                initialDraft: {
                  text: "保留草稿",
                  references: { scope: "", entries: [] },
                },
              }
            : {}),
        };
      }
      return undefined;
    });

    const [first, second] = await Promise.all([
      fetchDetachedWindowInit(label),
      fetchDetachedWindowInit(label),
    ]);
    expect(readCount).toBe(1);
    expect(first?.kind === "task" && first.initialDraft?.text).toBe("保留草稿");
    expect(second?.kind === "task" && second.initialDraft?.text).toBe(
      "保留草稿",
    );
  });

  it("binds subscribeTauriEvent listeners to EventTarget::Webview of the current window", async () => {
    const label = "detached-11111111-2222-4333-8444-555555555555";
    installMockTauriInternals(label);
    mocks.invoke.mockResolvedValue(42);

    const dispose = subscribeTauriEvent("continue:dock-tab", () => {});
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith(
        "plugin:event|listen",
        expect.objectContaining({
          event: "continue:dock-tab",
          target: { kind: "Webview", label },
        }),
        undefined,
      );
    });
    dispose();
  });
});

describe("ephemeral detached tab workspaces and cross-window storage sync", () => {
  it("keeps detached-tab:* workspaces strictly in memory and restores docked tabs cleanly", () => {
    const label = "detached-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const ephemeralKey = detachedTabWorkspaceKey(label);

    updateWorkspace(ephemeralKey, {
      tabs: [{ id: "files", kind: "files", path: "src", file: "src/App.tsx" }],
      current: "files",
      visible: true,
    });

    expect(readWorkspace(ephemeralKey).tabs).toHaveLength(1);
    expect(
      localStorage.getItem(
        `continue.conversation-workspace.v1:${ephemeralKey}`,
      ),
    ).toBeNull();

    // Global storage clear from another window must preserve live ephemeral detached-tab state.
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(readWorkspace(ephemeralKey).tabs).toHaveLength(1);

    // Docking back into the parent workspace activates and merges singleton or matching tabs.
    openWorkspaceResource("sess-parent", "diff");
    restoreDockedTab("sess-parent", {
      id: "files",
      kind: "files",
      path: "src",
      file: "src/App.tsx",
    });
    const parentWs = readWorkspace("sess-parent");
    expect(parentWs.visible).toBe(true);
    expect(parentWs.current).toBe("files");
    expect(parentWs.tabs.map((t) => t.id)).toEqual(["diff", "files"]);

    removeWorkspace(ephemeralKey);
    expect(readWorkspace(ephemeralKey).tabs).toHaveLength(0);
  });

  it("invalidates cached workspace state when another window updates localStorage", () => {
    openWorkspaceResource("sess-sync", "files", { file: "README.md" });
    expect(readWorkspace("sess-sync").tabs).toHaveLength(1);

    const storageKey = "continue.conversation-workspace.v1:sess-sync";
    const updatedJson = JSON.stringify({
      tabs: [
        { id: "files", kind: "files", file: "README.md" },
        { id: "diff", kind: "diff" },
      ],
      current: "diff",
      visible: true,
      expanded: false,
      conversationActive: false,
      width: 350,
    });
    localStorage.setItem(storageKey, updatedJson);
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: storageKey,
        newValue: updatedJson,
      }),
    );

    const reloaded = readWorkspace("sess-sync");
    expect(reloaded.current).toBe("diff");
    expect(reloaded.tabs.map((t) => t.id)).toEqual(["files", "diff"]);
  });
});

describe("Workspace tab detach triggers (toolbar, context menu, and drag tear-off)", () => {
  it("detaches via toolbar button, context menu, and drag-out while canceling on Escape", () => {
    const wsId = "sess-detach-ui";
    updateWorkspace(wsId, {
      tabs: [
        { id: "files", kind: "files", file: "README.md" },
        { id: "diff", kind: "diff" },
      ],
      current: "files",
      visible: true,
    });
    const onDetachTab = vi.fn();

    render(
      <Workspace
        workspaceId={wsId}
        hostId="local"
        hostName="本机"
        project={{ id: "proj-1", name: "continue", path: "/repo" }}
        visible
        connected
        onDetachTab={onDetachTab}
        close={() => {}}
      />,
    );

    // 1. Header pop-out button detaches active tab
    fireEvent.click(
      screen.getByRole("button", { name: "将文件拆分为独立窗口" }),
    );
    expect(onDetachTab).toHaveBeenCalledTimes(1);
    expect(onDetachTab).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "files", kind: "files" }),
      "文件",
      undefined,
    );

    // 2. Right-click context menu on a background tab detaches that specific tab
    const diffTab = screen.getByRole("tab", { name: "变更" });
    fireEvent.contextMenu(diffTab, { clientX: 120, clientY: 24 });
    const menu = screen.getByRole("menu", { name: "变更 标签操作" });
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "拆分为独立窗口" }),
    );
    expect(onDetachTab).toHaveBeenCalledTimes(2);
    expect(onDetachTab).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "diff", kind: "diff" }),
      "变更",
      undefined,
    );

    // 3. Drag-out tear-off: Escape cancels cleanly, dropping outside detaches with screen bounds
    const header = document.querySelector(".workspace-page header")!;
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue({
      x: 400,
      y: 0,
      top: 0,
      bottom: 44,
      left: 400,
      right: 900,
      width: 500,
      height: 44,
      toJSON: () => ({}),
    });

    const filesTab = screen.getByRole("tab", { name: "文件" });
    fireEvent.pointerDown(filesTab, { button: 0, clientX: 450, clientY: 20 });
    fireEvent.pointerMove(window, { clientX: 450, clientY: 140 });

    const preview = document.querySelector(".workspace-tab-drag-preview");
    expect(preview).not.toBeNull();
    expect(preview?.getAttribute("data-detach-ready")).toBe("true");
    expect(preview?.textContent).toContain("松开拆分为独立窗口");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".workspace-tab-drag-preview")).toBeNull();
    expect(onDetachTab).toHaveBeenCalledTimes(2);

    // Drag again and release outside header bounds
    fireEvent.pointerDown(filesTab, { button: 0, clientX: 450, clientY: 20 });
    fireEvent.pointerMove(window, { clientX: 260, clientY: 160 });
    const pointerUp = new MouseEvent("pointerup", {
      bubbles: true,
      clientX: 260,
      clientY: 160,
      screenX: 640,
      screenY: 222,
    });
    window.dispatchEvent(pointerUp);

    expect(onDetachTab).toHaveBeenCalledTimes(3);
    expect(onDetachTab).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "files", kind: "files" }),
      "文件",
      { x: 500, y: 200 },
    );
  });
});

describe("Sidebar and SessionActions routing for detached tasks", () => {
  it("focuses an already-detached task window on sidebar click instead of opening a duplicate view", () => {
    installMockTauriInternals();
    const detachedLabel = "detached-99999999-8888-4777-8666-555555555555";
    const sess = sampleSession();
    act(() => {
      resetDetachedWindowsStoreForTests([
        {
          label: detachedLabel,
          kind: "task",
          hostId: "local",
          projectId: "proj-1",
          sessionId: sess.id,
          workspaceId: sess.id,
          title: sess.title,
        },
      ]);
    });

    const openSession = vi.fn();
    const workbench = {
      hosts: [{ id: "local", name: "本机" }],
      hostId: "local",
      connected: true,
      projects: [
        { hostId: "local", id: "proj-1", name: "continue", path: "/repo" },
      ],
      projectId: "proj-1",
      sessions: [sess],
      sessionId: "",
      pinned: [],
      hostErrors: {},
      sidebarOpen: true,
      showArchived: false,
      openSession,
      sessionAction: vi.fn(),
    } as unknown as Workbench;

    render(<Sidebar state={workbench} />);

    // Expand the project folder first, then click the detached session row
    fireEvent.click(screen.getByRole("button", { name: "continue" }));
    const list = within(document.getElementById("sessions-local:proj-1")!);
    fireEvent.click(list.getByRole("button", { name: sess.title }));

    expect(openSession).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith(
      "focus_detached_window",
      { label: detachedLabel },
      undefined,
    );

    // SessionActions exposes "聚焦独立窗口" in the main window and "移回主窗口" inside the detached task window
    const onDockTaskBack = vi.fn();
    const { rerender } = render(
      <SessionActions
        session={{ ...sess, hostId: "local" }}
        agentState="closed"
        point={{ x: 40, y: 40 }}
        close={() => {}}
        state={workbench}
      />,
    );
    expect(screen.getByRole("menuitem", { name: "聚焦独立窗口" })).toBeTruthy();

    rerender(
      <SessionActions
        session={{ ...sess, hostId: "local" }}
        agentState="closed"
        point={{ x: 40, y: 40 }}
        isDetachedTaskWindow
        onDockTaskBack={onDockTaskBack}
        close={() => {}}
        state={workbench}
      />,
    );
    const dockItem = screen.getByRole("menuitem", { name: "移回主窗口" });
    fireEvent.click(dockItem);
    expect(onDockTaskBack).toHaveBeenCalledTimes(1);
  });
});

describe("DetachedTabWindow StrictMode resilience and Design Canvas scope isolation", () => {
  it("preserves ephemeral workspace tabs across React StrictMode effect replay and cleans up on unmount", async () => {
    const label = "detached-33333333-4444-4555-8666-777777777777";
    installMockTauriInternals(label);
    const ephemeralKey = detachedTabWorkspaceKey(label);

    const view = render(
      <StrictMode>
        <DetachedTabWindow
          windowLabel={label}
          payload={{
            kind: "tab",
            handoffId: "handoff-strict-1",
            workspaceId: "sess-1",
            hostId: "local",
            hostName: "本机",
            parentProjectId: "proj-1",
            project: { id: "proj-1", name: "continue", path: "/repo" },
            sessionId: "sess-1",
            session: sampleSession(),
            tabId: "files",
            tabKind: "files",
            tabTitle: "文件",
            tab: {
              id: "files",
              kind: "files",
              path: "",
              file: "README.md",
            },
          }}
        />
      </StrictMode>,
    );

    await waitFor(() => {
      expect(readWorkspace(ephemeralKey).tabs).toHaveLength(1);
      expect(mocks.invoke).toHaveBeenCalledWith(
        "ack_detached_window_init",
        { handoffId: "handoff-strict-1" },
        undefined,
      );
    });

    // Mutating tab state after StrictMode replay updates the preserved ephemeral workspace entry.
    act(() => {
      updateWorkspace(ephemeralKey, (state) => ({
        tabs: state.tabs.map((item) =>
          item.id === "files" && item.kind === "files"
            ? { ...item, path: "src", file: "src/App.tsx" }
            : item,
        ),
      }));
    });
    expect(readWorkspace(ephemeralKey).tabs[0]).toEqual(
      expect.objectContaining({
        id: "files",
        kind: "files",
        path: "src",
        file: "src/App.tsx",
      }),
    );

    view.unmount();
    expect(readWorkspace(ephemeralKey).tabs).toHaveLength(0);
  });

  it("enforces DesignCanvasPane contextMismatch when detached canvas project differs from parent conversation project", async () => {
    const label = "detached-44444444-5555-4666-8777-888888888888";
    installMockTauriInternals(label);

    render(
      <DetachedTabWindow
        windowLabel={label}
        payload={{
          kind: "tab",
          workspaceId: "draft:new-task-b",
          hostId: "local",
          hostName: "本机",
          parentProjectId: "proj-b",
          project: { id: "proj-b", name: "project-b", path: "/repo-b" },
          tabId: "canvas:inline-a",
          tabKind: "canvas",
          tabTitle: "Project A Design",
          tab: {
            id: "canvas:inline-a",
            kind: "canvas",
            title: "Project A Design",
            source: {
              type: "inline",
              format: "html",
              code: "<!doctype html><html><body><main>Project A</main></body></html>",
            },
            hostId: "local",
            project: { id: "proj-a", name: "project-a", path: "/repo-a" },
          },
        }}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          "此画布属于其他主机或项目，已禁止向当前对话发送任务或打开文件。",
        ),
      ).toBeTruthy();
    });
  });
});
