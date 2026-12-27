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
import { DraftStore } from "./drafts";
import {
  adoptSideAdmission,
  clearSideAdmissionIfRequest,
  exportSideAdmission,
  exportSideAdmissionHandoff,
  sideDraftKey,
} from "./SideChat";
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
  loadHosts: vi.fn(async () => [
    { id: "local", name: "本机", ssh: null, server_path: null },
  ]),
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

  it("binds SideChat admission exports strictly to the submitted draft version and rejects post-timeout edits", () => {
    const sourceDrafts = new DraftStore();
    const key = sideDraftKey("local", "sess-parent", "side-1");
    sourceDrafts.update(key, { text: "初稿消息 A" });
    const submittedA = sourceDrafts.get(key);

    adoptSideAdmission(sourceDrafts, key, submittedA, {
      method: "send",
      session_id: "side-1",
      request_id: "req-side-a",
      text: "初稿消息 A",
      model: "claude-sonnet-4-5",
      effort: null,
      permission_mode: null,
    });

    // Unedited draft exports the original request_id for idempotent retry across windows.
    expect(exportSideAdmission(sourceDrafts, key)?.request_id).toBe(
      "req-side-a",
    );

    // Editing the draft after a send timeout invalidates the old admission export so B never sends A.
    sourceDrafts.update(key, { text: "修改后的新草稿 B" });
    expect(exportSideAdmission(sourceDrafts, key)).toBeUndefined();

    // Post-migration edit inside destination window must also survive a late receipt for R1.
    const destDrafts = new DraftStore();
    const received = destDrafts.receiveHandoff(key, submittedA);
    expect(received.ok).toBe(true);
    if (!received.ok) return;
    destDrafts.update(key, { text: "迁移后修改为 B" });
    destDrafts.clear(key, received.draft);
    expect(destDrafts.get(key).text).toBe("迁移后修改为 B");
  });

  it("preserves per-request draft ownership when multiple admissions change windows", () => {
    const drafts = new DraftStore();
    const key = sideDraftKey("local", "sess-parent", "side-ownership");
    const request = (requestId: string) => ({
      method: "send" as const,
      session_id: "side-ownership",
      request_id: requestId,
      text: requestId,
      model: null,
      effort: null,
      permission_mode: null,
    });
    const transfer = {
      version: 1 as const,
      generation: 3,
      sends: [
        {
          request: request("req-preserved-draft"),
          clearDraftOnAdmission: false,
          retryable: false,
        },
        {
          request: request("req-submitted-draft"),
          clearDraftOnAdmission: true,
          retryable: true,
        },
      ],
    };

    adoptSideAdmission(drafts, key, drafts.get(key), transfer);
    const exported = exportSideAdmissionHandoff(drafts, key);
    expect(exported).toMatchObject({
      generation: 3,
      sends: [
        {
          id: "req-preserved-draft",
          clearDraftOnAdmission: false,
          retryable: false,
        },
        {
          request: { request_id: "req-submitted-draft" },
          clearDraftOnAdmission: true,
          retryable: true,
        },
      ],
    });

    const destination = new DraftStore();
    adoptSideAdmission(destination, key, destination.get(key), exported);
    const clearDraft = vi.fn(() => false);
    expect(
      clearSideAdmissionIfRequest(destination, key, exported, clearDraft),
    ).toBe(false);
    expect(clearDraft).toHaveBeenCalledTimes(1);
    expect(
      clearSideAdmissionIfRequest(destination, key, exported, () => true),
    ).toBe(true);
    expect(exportSideAdmissionHandoff(destination, key)).toMatchObject({
      sends: [],
    });
  });

  it("overwrites empty leftover draft records on handoff while rejecting conflicting non-empty drafts", () => {
    const drafts = new DraftStore();
    const key = JSON.stringify(["local", "sess-1"]);

    // User typed and deleted text in "main" (or Composer synced empty reference scope), leaving an empty record.
    drafts.update(key, { text: "临时输入" });
    drafts.update(key, { text: "" });
    expect(drafts.get(key).text).toBe("");

    const accepted = drafts.receiveHandoff(key, {
      text: "独立窗口新未发送草稿",
      references: { scope: "", entries: [] },
    });
    expect(accepted.ok).toBe(true);
    expect(drafts.get(key).text).toBe("独立窗口新未发送草稿");

    // Non-empty conflicting draft in target window refuses silent overwrite so neither draft is lost.
    const conflict = drafts.receiveHandoff(key, {
      text: "另一份不同内容的草稿",
      references: { scope: "", entries: [] },
    });
    expect(conflict.ok).toBe(false);
    expect(drafts.get(key).text).toBe("独立窗口新未发送草稿");
  });

  it("preserves multiple draft-independent SideChat admissions through initial adoption and dock-back", async () => {
    const label = "detached-66666666-7777-4888-8999-aaaaaaaaaaaa";
    installMockTauriInternals(label);
    const parentSess = sampleSession();
    const sideId = "side-admission-only";
    const send = (requestId: string, text: string) => ({
      method: "send" as const,
      session_id: sideId,
      request_id: requestId,
      text,
      model: null,
      effort: null,
      permission_mode: null,
    });
    const { connect } = await import("./api");
    vi.mocked(connect).mockResolvedValue({
      kind: "hello",
      version: 1,
      server_id: "srv-test",
      agents: [],
      side_chat_controls: true,
      claude_side_chat: true,
    } as never);

    render(
      <DetachedTabWindow
        windowLabel={label}
        payload={{
          kind: "tab",
          workspaceId: parentSess.id,
          hostId: "local",
          hostName: "本机",
          parentProjectId: "proj-1",
          project: { id: "proj-1", name: "continue", path: "/repo" },
          sessionId: parentSess.id,
          session: parentSess,
          tabId: `sideChat:${sideId}`,
          tabKind: "sideChat",
          tabTitle: "仅待确认请求",
          tab: {
            id: `sideChat:${sideId}`,
            kind: "sideChat",
            draft: false,
            title: "仅待确认请求",
          },
          initialSideAdmission: {
            version: 1,
            generation: 2,
            sends: [send("req-a", "A"), send("req-b", "B")],
          },
        }}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "移回主窗口" }));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith(
        "dock_detached_window",
        {
          request: expect.objectContaining({
            kind: "tab",
            sideAdmission: expect.objectContaining({
              sends: [
                expect.objectContaining({
                  request: expect.objectContaining({ request_id: "req-a" }),
                }),
                expect.objectContaining({
                  request: expect.objectContaining({ request_id: "req-b" }),
                }),
              ],
            }),
          }),
        },
        undefined,
      );
    });
    const dockCall = mocks.invoke.mock.calls.find(
      ([cmd]) => cmd === "dock_detached_window",
    );
    const request = dockCall?.[1]?.request;
    expect(request.sideDraft).toBeUndefined();
  });

  it("transfers SideChat generation on dock-back when no admissions remain", async () => {
    const label = "detached-77777777-8888-4999-9aaa-bbbbbbbbbbbb";
    installMockTauriInternals(label);
    const parentSess = sampleSession();
    const sideId = "side-empty-generation";
    const { connect } = await import("./api");
    vi.mocked(connect).mockResolvedValue({
      kind: "hello",
      version: 1,
      server_id: "srv-test",
      agents: [],
      side_chat_controls: true,
      claude_side_chat: true,
    } as never);

    render(
      <DetachedTabWindow
        windowLabel={label}
        payload={{
          kind: "tab",
          workspaceId: parentSess.id,
          hostId: "local",
          hostName: "本机",
          parentProjectId: "proj-1",
          project: { id: "proj-1", name: "continue", path: "/repo" },
          sessionId: parentSess.id,
          session: parentSess,
          tabId: `sideChat:${sideId}`,
          tabKind: "sideChat",
          tabTitle: "已确认消息分支",
          tab: {
            id: `sideChat:${sideId}`,
            kind: "sideChat",
            draft: false,
            title: "已确认消息分支",
          },
          initialSideAdmission: {
            version: 1,
            generation: 4,
            sends: [],
          },
        }}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "移回主窗口" }));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith(
        "dock_detached_window",
        {
          request: expect.objectContaining({
            kind: "tab",
            sideAdmission: {
              version: 1,
              generation: 4,
              sends: [],
            },
          }),
        },
        undefined,
      );
    });
  });

  it("routes internal Markdown web links from a detached SideChat to the parent workspace without mutating single-tab identity", async () => {
    const label = "detached-55555555-6666-4777-8888-999999999999";
    installMockTauriInternals(label);
    const ephemeralKey = detachedTabWorkspaceKey(label);
    const parentSess = sampleSession();
    const sideId = "side-branch-1";

    mocks.request.mockImplementation(async (_hostId, req) => {
      if (req.method === "hello" || req.method === "history") {
        return {
          kind: "history",
          session: parentSess,
          events: [],
          has_more: false,
          needs_earlier: false,
          before: null,
        };
      }
      if (req.method === "poll" && req.session_id === sideId) {
        return {
          kind: "events",
          session: {
            ...parentSess,
            id: sideId,
            parent_session_id: parentSess.id,
            title: "文档分支",
            status: "completed",
          },
          events: [
            {
              seq: 1,
              session_id: sideId,
              at: 101,
              event: {
                kind: "user",
                request_id: "r-side-1",
                text: "给出参考链接",
              },
            },
            {
              seq: 2,
              session_id: sideId,
              at: 102,
              event: {
                kind: "text",
                text: "请阅读 [架构指南](https://example.com/arch) 了解详情。",
              },
            },
          ],
          has_more: false,
        };
      }
      if (req.method === "models" || req.method === "models_for_provider") {
        return {
          kind: "models",
          models: ["claude-sonnet-4-5"],
          provider: null,
          default_model: "claude-sonnet-4-5",
          effort_levels: ["medium"],
          model_labels: {},
        };
      }
      if (req.method === "agent_permissions") {
        return { kind: "agent_permissions", modes: [] };
      }
      if (req.method === "agent_commands") {
        return { kind: "agent_commands", commands: [] };
      }
      if (req.method === "side_chat_history") {
        return { kind: "side_chat_history", sessions: [], next: null };
      }
      return { kind: "ok" };
    });

    const { connect } = await import("./api");
    vi.mocked(connect).mockResolvedValue({
      kind: "hello",
      version: 1,
      server_id: "srv-test",
      agents: [
        {
          id: "claude",
          name: "Claude Code",
          available: true,
          provider_protocols: [],
          detail: "test",
        },
      ],
      side_chat_controls: true,
      claude_side_chat: true,
    } as never);

    render(
      <DetachedTabWindow
        windowLabel={label}
        payload={{
          kind: "tab",
          workspaceId: parentSess.id,
          hostId: "local",
          hostName: "本机",
          parentProjectId: "proj-1",
          project: { id: "proj-1", name: "continue", path: "/repo" },
          sessionId: parentSess.id,
          session: parentSess,
          tabId: `sideChat:${sideId}`,
          tabKind: "sideChat",
          tabTitle: "文档分支",
          tab: {
            id: `sideChat:${sideId}`,
            kind: "sideChat",
            draft: false,
            title: "文档分支",
          },
        }}
      />,
    );

    const link = await screen.findByRole("link", { name: "架构指南" });
    fireEvent.click(link);

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith(
        "dispatch_detached_parent_action",
        {
          payload: expect.objectContaining({
            workspaceId: parentSess.id,
            sessionId: parentSess.id,
            focusParent: true,
            action: {
              type: "openBrowser",
              url: "https://example.com/arch",
            },
          }),
        },
        undefined,
      );
    });

    // Detached tab window MUST remain strictly single-tabbed on its SideChat identity.
    const ws = readWorkspace(ephemeralKey);
    expect(ws.tabs).toHaveLength(1);
    expect(ws.tabs[0]?.id).toBe(`sideChat:${sideId}`);
    expect(ws.current).toBe(`sideChat:${sideId}`);
    expect(
      mocks.request.mock.calls.some(
        ([, req]) => req.method === "close_agent_session",
      ),
    ).toBe(false);
  });

  it("DetachedTabWindow waits for parent ack before clearing Design Canvas annotations on conflict or IPC failure", async () => {
    const label = "detached-00000000-0000-4000-8000-000000000079";
    installMockTauriInternals(label);
    const parentSess = sampleSession();

    mocks.request.mockImplementation(
      async (_host: string, req: { method: string; path?: string }) => {
        if (req.method === "read_file" && req.path === "design/b.html") {
          return {
            kind: "content",
            text: "<!doctype html><html><body><button data-design-id='cta'>B</button></body></html>",
            truncated: false,
          };
        }
        if (req.method === "history") {
          return {
            kind: "history",
            session: parentSess,
            events: [],
            has_more: false,
            needs_earlier: false,
            before: null,
          };
        }
        if (req.method === "sessions") {
          return { kind: "sessions", sessions: [parentSess] };
        }
        return { kind: "ok" };
      },
    );

    const { connect } = await import("./api");
    vi.mocked(connect).mockResolvedValue({
      kind: "hello",
      version: 1,
      server_id: "srv-test",
      agents: [],
    } as never);

    let dispatchCallCount = 0;
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "list_detached_windows") return [];
      if (cmd === "dispatch_detached_parent_action") {
        dispatchCallCount += 1;
        if (dispatchCallCount === 1) {
          throw "输入框中已有画布「A」的待发送标注任务，请先发送或移除后再添加其他画布的任务。";
        }
        if (dispatchCallCount === 2) {
          throw new Error("主窗口尚未就绪，未能确认接收画布标注，请稍后重试");
        }
        return null;
      }
      return null;
    });

    const { container } = render(
      <DetachedTabWindow
        windowLabel={label}
        payload={{
          kind: "tab",
          workspaceId: parentSess.id,
          hostId: "local",
          hostName: "本机",
          parentProjectId: "proj-1",
          project: { id: "proj-1", name: "continue", path: "/repo" },
          sessionId: parentSess.id,
          session: parentSess,
          tabId: "canvas:file:design/b.html",
          tabKind: "canvas",
          tabTitle: "Canvas B",
          tab: {
            id: "canvas:file:design/b.html",
            kind: "canvas",
            title: "Canvas B",
            source: { type: "file", path: "design/b.html" },
          },
        }}
      />,
    );

    const iframe = await waitFor(() => {
      const el = container.querySelector<HTMLIFrameElement>(
        "iframe.design-artboard-iframe",
      );
      expect(el).not.toBeNull();
      return el!;
    });

    // Switch to Annotate mode and add one spatial annotation.
    fireEvent.click(screen.getByRole("radio", { name: /标注/ }));
    const shield = container.querySelector(
      ".design-artboard-shield",
    ) as HTMLDivElement;
    const nonce =
      (iframe.getAttribute("srcdoc") ?? "").match(/var NONCE="([^"]+)"/)?.[1] ??
      "";
    fireEvent.click(shield, { clientX: 30, clientY: 30 });
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          data: {
            channel: "continue-canvas",
            version: 1,
            nonce,
            type: "inspect-result",
            requestId: 1,
            element: null,
          },
        }),
      );
    });
    const input = await screen.findByLabelText("设计修改任务描述");
    fireEvent.change(input, { target: { value: "Keep me on conflict" } });
    fireEvent.click(screen.getByRole("button", { name: "添加标注" }));

    // 1) Cross-canvas conflict rejected by parent -> annotation MUST NOT be lost.
    fireEvent.click(screen.getByRole("button", { name: "发送到对话 (1)" }));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith(
        "dispatch_detached_parent_action",
        {
          payload: expect.objectContaining({
            awaitAck: true,
            action: expect.objectContaining({ type: "stageCanvasTask" }),
          }),
        },
        undefined,
      );
    });
    await waitFor(() => {
      expect(
        screen.getAllByText(/输入框中已有画布「A」/).length,
      ).toBeGreaterThan(0);
    });
    expect(
      screen.getByRole("button", { name: "标注 #1: Keep me on conflict" }),
    ).toBeTruthy();

    // 2) IPC failure / timeout -> annotation MUST remain intact.
    fireEvent.click(screen.getByRole("button", { name: "发送到对话 (1)" }));
    await waitFor(() => {
      expect(screen.getAllByText(/主窗口尚未就绪/).length).toBeGreaterThan(0);
    });
    expect(
      screen.getByRole("button", { name: "标注 #1: Keep me on conflict" }),
    ).toBeTruthy();

    // 3) Parent ack succeeds -> annotation clears cleanly.
    fireEvent.click(screen.getByRole("button", { name: "发送到对话 (1)" }));
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: /Keep me on conflict/ }),
      ).toBeNull();
    });
  });
});
