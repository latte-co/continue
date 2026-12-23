// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionMenuButton } from "./SessionMenuButton";
import {
  READING_WIDTH_KEY,
  readReadingWidth,
  resetReadingWidthFallback,
} from "./readingWidthStore";
import {
  clearSideWriteConfirmation,
  sideWriteConfirmationVersion,
} from "./sideWritePrompts";
import type { Session } from "./protocol";
import type { Workbench } from "./useWorkbench";

const mocks = vi.hoisted(() => ({ copy: vi.fn() }));
vi.mock("./clipboard", () => ({ copyText: mocks.copy }));
const session: Session = {
  id: "s",
  project_id: "p",
  title: "Remote task",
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
};
let state: Workbench;
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  resetReadingWidthFallback();
  mocks.copy.mockResolvedValue(undefined);
  state = {
    hostId: "remote",
    session,
    agentSessionState: vi.fn(() => "closed"),
    sessionAction: vi.fn().mockResolvedValue(undefined),
    openSideChatSession: vi.fn().mockResolvedValue(undefined),
  } as unknown as Workbench;
});
afterEach(() => {
  clearSideWriteConfirmation("remote", "side-block-1");
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  resetReadingWidthFallback();
});
const open = () =>
  fireEvent.click(screen.getByRole("button", { name: "当前对话操作" }));

it("exposes only reading-width controls for an unsaved draft", () => {
  render(<SessionMenuButton state={{ ...state, session: undefined }} />);
  const button = screen.getByRole("button", {
    name: "当前对话操作",
  }) as HTMLButtonElement;
  expect(button.disabled).toBe(false);
  fireEvent.click(button);
  expect(screen.getByRole("menu", { name: "当前对话操作" })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: "重命名" })).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "删除…" })).toBeNull();
  const wide = screen.getByRole("menuitemradio", { name: "较宽" });
  expect(
    screen
      .getByRole("menuitemradio", { name: "默认" })
      .getAttribute("aria-checked"),
  ).toBe("true");
  fireEvent.click(wide);
  expect(wide.getAttribute("aria-checked")).toBe("true");
  expect(readReadingWidth()).toBe("wide");
  expect(localStorage.getItem(READING_WIDTH_KEY)).toBe("wide");
  expect(state.sessionAction).not.toHaveBeenCalled();
});

it("requires a second action to verify the current native close record", async () => {
  const pending = { ...session, agent_close_pending: "close-1" };
  const view = render(
    <SessionMenuButton state={{ ...state, session: pending }} />,
  );
  open();
  fireEvent.click(screen.getByRole("menuitem", { name: "核对原生会话关闭" }));
  expect(state.sessionAction).not.toHaveBeenCalled();
  const confirm = () =>
    screen.getByRole<HTMLButtonElement>("button", {
      name: "我已核对，确认关闭",
    });
  const changed = {
    ...state,
    session: { ...pending, agent_close_pending: "close-2" },
  };
  view.rerender(<SessionMenuButton state={changed} />);
  expect(confirm().disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  open();
  fireEvent.click(screen.getByRole("menuitem", { name: "核对原生会话关闭" }));
  await act(async () => fireEvent.click(confirm()));
  expect(state.sessionAction).toHaveBeenCalledExactlyOnceWith("remote", {
    method: "confirm_agent_closed",
    session_id: "s",
    close_id: "close-2",
  });
});

it("anchors the current menu to the right, supports toggling and restores keyboard focus", () => {
  render(<SessionMenuButton state={state} />);
  const button = screen.getByRole("button", { name: "当前对话操作" });
  vi.spyOn(button, "getBoundingClientRect").mockReturnValue({
    right: 600,
    bottom: 36,
  } as DOMRect);
  const measure = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return this.getAttribute("role") === "menu"
        ? ({ width: 224, height: 280 } as DOMRect)
        : measure.call(this);
    },
  );
  open();
  expect(screen.getByRole("menu").style.left).toBe("376px");
  expect(screen.getByRole("menu").style.top).toBe("40px");
  const defaultWidth = screen.getByRole("menuitemradio", { name: "默认" });
  const wideWidth = screen.getByRole("menuitemradio", { name: "较宽" });
  const fullWidth = screen.getByRole("menuitemradio", { name: "全宽" });
  expect(document.activeElement).toBe(defaultWidth);
  fireEvent.keyDown(defaultWidth, { key: "ArrowRight" });
  expect(document.activeElement).toBe(wideWidth);
  fireEvent.click(fullWidth);
  expect(fullWidth.getAttribute("aria-checked")).toBe("true");
  expect(readReadingWidth()).toBe("full");
  expect(screen.getByRole("menu")).toBeTruthy();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(button);
  open();
  fireEvent.pointerDown(button);
  fireEvent.click(button);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(state.sessionAction).not.toHaveBeenCalled();
});

it("uses the current host and follows live pin and Agent session state", async () => {
  const view = render(<SessionMenuButton state={state} />);
  open();
  expect(
    (screen.getByRole("menuitem", { name: "关闭" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  const changed = {
    ...state,
    session: { ...session, pinned_at: 2 },
    agentSessionState: () => "open" as const,
  };
  view.rerender(<SessionMenuButton state={changed} />);
  expect(
    (screen.getByRole("menuitem", { name: "关闭" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
  await act(async () =>
    fireEvent.click(screen.getByRole("menuitem", { name: "取消置顶" })),
  );
  expect(state.sessionAction).toHaveBeenCalledExactlyOnceWith("remote", {
    method: "pin_session",
    session_id: "s",
    pinned: false,
  });
  expect(screen.queryByRole("menu")).toBeNull();
});

it("dismisses both menus and dialogs when the selected host or conversation changes", () => {
  const view = render(<SessionMenuButton state={state} />);
  open();
  fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
  expect(screen.getByRole("dialog", { name: "重命名会话" })).toBeTruthy();
  view.rerender(<SessionMenuButton state={{ ...state, hostId: "local" }} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  open();
  view.rerender(
    <SessionMenuButton
      state={{ ...state, hostId: "local", session: { ...session, id: "next" } }}
    />,
  );
  expect(screen.queryByRole("menu")).toBeNull();
  expect(state.sessionAction).not.toHaveBeenCalled();
});

it("renames the current conversation and reuses the copy submenu", async () => {
  let finishRename!: () => void;
  vi.mocked(state.sessionAction).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishRename = () => resolve({ kind: "ok" });
      }),
  );
  render(<SessionMenuButton state={state} />);
  open();
  fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
  const input = screen.getByRole("textbox", { name: "会话名称" });
  const saveButton = screen.getByRole("button", {
    name: "保存",
  }) as HTMLButtonElement;
  fireEvent.change(input, { target: { value: "   " } });
  expect(saveButton.disabled).toBe(true);
  fireEvent.change(input, { target: { value: "New name" } });
  expect(saveButton.disabled).toBe(false);
  fireEvent.submit(input.closest("form")!);
  const busySave = screen.getByRole("button", {
    name: "保存中…",
  }) as HTMLButtonElement;
  expect(busySave.getAttribute("aria-busy")).toBe("true");
  expect(busySave.className).toContain("ui-btn--primary");
  expect(busySave.querySelector(".ui-btn-spinner > svg.spin")).not.toBeNull();
  expect(
    (screen.getByRole("button", { name: "取消" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  await act(async () => finishRename());
  expect(state.sessionAction).toHaveBeenCalledExactlyOnceWith("remote", {
    method: "rename_session",
    session_id: "s",
    title: "New name",
  });
  open();
  fireEvent.click(screen.getByRole("menuitem", { name: "复制…" }));
  await act(async () =>
    fireEvent.click(screen.getByRole("menuitem", { name: "复制会话 ID" })),
  );
  expect(mocks.copy).toHaveBeenCalledExactlyOnceWith("s");
});

it("exposes stop during execution and keeps archive unavailable until it finishes", async () => {
  render(
    <SessionMenuButton
      state={{ ...state, session: { ...session, status: "running" } }}
    />,
  );
  open();
  const archive = screen.getByRole("menuitem", {
    name: "归档",
  }) as HTMLButtonElement;
  expect(archive.disabled).toBe(true);
  await act(async () =>
    fireEvent.click(screen.getByRole("menuitem", { name: "停止任务" })),
  );
  expect(state.sessionAction).toHaveBeenCalledExactlyOnceWith("remote", {
    method: "cancel",
    session_id: "s",
  });
});

it("requires confirmation before permanently deleting a session and disables delete while running", async () => {
  const { rerender } = render(
    <SessionMenuButton
      state={{ ...state, session: { ...session, status: "running" } }}
    />,
  );
  open();
  expect(
    (screen.getByRole("menuitem", { name: "删除…" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  fireEvent.keyDown(window, { key: "Escape" });

  rerender(<SessionMenuButton state={state} />);
  open();
  fireEvent.click(screen.getByRole("menuitem", { name: "删除…" }));
  expect(state.sessionAction).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog", { name: "永久删除任务" })).toBeTruthy();
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "永久删除" })),
  );
  expect(state.sessionAction).toHaveBeenCalledExactlyOnceWith("remote", {
    method: "delete_session",
    session_id: "s",
  });
});

it("only mentions deleting the managed workspace directory for general sessions, not scheduled sessions", () => {
  const { rerender } = render(
    <SessionMenuButton
      state={{
        ...state,
        session: {
          ...session,
          id: "sched-s",
          project_id: "ws-schedule:task-1",
          workspace_kind: "schedule",
        },
      }}
    />,
  );
  open();
  fireEvent.click(screen.getByRole("menuitem", { name: "删除…" }));
  const scheduleDialog = screen.getByRole("dialog", { name: "永久删除任务" });
  expect(scheduleDialog.textContent).not.toContain("独立工作区目录");
  fireEvent.click(screen.getByRole("button", { name: "取消" }));

  rerender(
    <SessionMenuButton
      state={{
        ...state,
        session: {
          ...session,
          id: "gen-s",
          project_id: "ws-session:gen-s",
          workspace_kind: "general",
        },
      }}
    />,
  );
  open();
  fireEvent.click(screen.getByRole("menuitem", { name: "删除…" }));
  const generalDialog = screen.getByRole("dialog", { name: "永久删除任务" });
  expect(generalDialog.textContent).toContain("独立工作区目录");
});

it("offers side-chat inspection and triggers write confirmation when deletion is blocked by a writable side chat", async () => {
  vi.mocked(state.sessionAction).mockRejectedValueOnce(
    new Error(
      "具备写权限的侧边聊天（side-block-1）的写入结束时间待确认，请先核对并确认写入已结束后再删除",
    ),
  );
  render(<SessionMenuButton state={state} />);
  open();
  fireEvent.click(screen.getByRole("menuitem", { name: "删除…" }));
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "永久删除" })),
  );
  expect(
    sideWriteConfirmationVersion("remote", "side-block-1"),
  ).toBeGreaterThan(0);
  const inspectButton = screen.getByRole("button", { name: "核对任务分支" });
  await act(async () => fireEvent.click(inspectButton));
  expect(state.openSideChatSession).toHaveBeenCalledExactlyOnceWith(
    "remote",
    "side-block-1",
  );
  expect(screen.queryByRole("dialog")).toBeNull();
});
