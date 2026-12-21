// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ArchivedChats } from "./ArchivedChats";
import { clearSideWriteConfirmation } from "./sideWritePrompts";
import type { Request, Response, Session } from "./protocol";
import type { Workbench } from "./useWorkbench";
const mocks = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("./api", () => ({ request: mocks.request, message: String }));
afterEach(() => {
  clearSideWriteConfirmation("remote", "side-arch-1");
  cleanup();
  vi.clearAllMocks();
});
const state = () =>
  ({
    projects: [{ id: "p", hostId: "remote", name: "Project", path: "/p" }],
    hosts: [{ id: "remote", name: "Remote" }],
    isHostConnected: () => true,
    closeStandaloneSideChat: vi.fn(),
    sessionAction: vi.fn().mockResolvedValue(undefined),
  }) as unknown as Workbench;
it("searches only archives and restores through the owning host", async () => {
  mocks.request.mockResolvedValue({
    kind: "sessions",
    sessions: [
      { id: "s", project_id: "p", title: "Archived task", archived: true },
      { id: "live", title: "Live task", archived: false },
    ],
  });
  const s = state();
  render(<ArchivedChats state={s} active onBusy={vi.fn()} />);
  expect(await screen.findByText("Archived task")).toBeTruthy();
  expect(screen.queryByText("Live task")).toBeNull();
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "missing" },
  });
  expect(screen.getByText("没有匹配的已归档聊天")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
  fireEvent.click(
    screen.getByRole("button", { name: "取消归档 Archived task" }),
  );
  await waitFor(() =>
    expect(s.sessionAction).toHaveBeenCalledWith("remote", {
      method: "archive_session",
      session_id: "s",
      archived: false,
    }),
  );
  await screen.findByText("还没有已归档的聊天");
});
it("keeps failed restores visible and reports offline projects instead of empty success", async () => {
  mocks.request.mockRejectedValueOnce(new Error("主机未连接"));
  const s = state();
  render(<ArchivedChats state={s} active onBusy={vi.fn()} />);
  await screen.findByText("Error: 主机未连接");
  expect(screen.queryByText("还没有已归档的聊天")).toBeNull();
  mocks.request.mockResolvedValue({
    kind: "sessions",
    sessions: [{ id: "s", project_id: "p", title: "Keep me", archived: true }],
  });
  fireEvent.click(screen.getByText("重试"));
  await screen.findByText("Keep me");
  vi.mocked(s.sessionAction).mockRejectedValue(new Error("恢复失败"));
  fireEvent.click(screen.getByRole("button", { name: "取消归档 Keep me" }));
  await screen.findByText("Error: 恢复失败");
  expect(screen.getByText("Keep me")).toBeTruthy();
});

it("permanently deletes an archived chat only after explicit confirmation", async () => {
  mocks.request.mockResolvedValue({
    kind: "sessions",
    sessions: [
      { id: "s", project_id: "p", title: "Obsolete task", archived: true },
    ],
  });
  const s = state();
  render(<ArchivedChats state={s} active onBusy={vi.fn()} />);
  expect(await screen.findByText("Obsolete task")).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "永久删除 Obsolete task" }),
  );
  expect(s.sessionAction).not.toHaveBeenCalled();
  expect(
    screen.getByRole("dialog", { name: "永久删除已归档任务" }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "永久删除" }));
  await waitFor(() =>
    expect(s.sessionAction).toHaveBeenCalledWith("remote", {
      method: "delete_session",
      session_id: "s",
    }),
  );
  await screen.findByText("还没有已归档的聊天");
});

it("omits the managed workspace directory warning when deleting a scheduled task session", async () => {
  mocks.request.mockResolvedValue({
    kind: "sessions",
    sessions: [
      {
        id: "s-sched",
        project_id: "ws-schedule:sched-1",
        workspace_kind: "schedule",
        title: "Daily Digest",
        archived: true,
      },
    ],
  });
  const s = state();
  render(<ArchivedChats state={s} active onBusy={vi.fn()} />);
  expect(await screen.findByText("Daily Digest")).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "永久删除 Daily Digest" }),
  );
  const dialog = screen.getByRole("dialog", { name: "永久删除已归档任务" });
  expect(dialog.textContent).not.toContain("独立工作区目录");
});

it("guides the user to inspect and confirm a blocking writable side chat before completing archived deletion", async () => {
  let pendingWrite: string | undefined = "side-req-arch";
  const sideSession = (): Session => ({
    id: "side-arch-1",
    project_id: "p",
    parent_session_id: "s-parent",
    title: "归档分支",
    agent: "codex",
    native_id: "native-side-arch-1",
    model: null,
    effort: null,
    permission_mode: "inherit",
    status: "completed",
    created_at: 2,
    custom_title: false,
    title_requested: false,
    pinned_at: null,
    unread: false,
    archived: false,
    side_write_pending: pendingWrite,
  });

  mocks.request.mockImplementation(
    async (_hostId: string, req: Request): Promise<Response> => {
      if (req.method === "sessions") {
        return {
          kind: "sessions",
          sessions: [
            {
              id: "s-parent",
              project_id: "p",
              title: "Archived with side write",
              agent: "codex",
              native_id: "native-parent",
              model: null,
              effort: null,
              permission_mode: null,
              status: "completed",
              created_at: 1,
              custom_title: false,
              title_requested: false,
              pinned_at: null,
              unread: false,
              archived: true,
            },
          ],
        };
      }
      if (req.method === "session" && req.session_id === "side-arch-1") {
        return { kind: "session", session: sideSession() };
      }
      if (req.method === "poll" && req.session_id === "side-arch-1") {
        return {
          kind: "events",
          session: sideSession(),
          events:
            req.after === 0
              ? [
                  {
                    seq: 1,
                    at: 1,
                    session_id: "side-arch-1",
                    event: {
                      kind: "user",
                      request_id: "side-req-arch",
                      text: "修改测试文件",
                    },
                  },
                  {
                    seq: 2,
                    at: 2,
                    session_id: "side-arch-1",
                    event: { kind: "text", text: "已完成修改" },
                  },
                ]
              : [],
          has_more: false,
        };
      }
      if (req.method === "confirm_side_writes_ended") {
        expect(req.session_id).toBe("side-arch-1");
        expect(req.request_id).toBe("side-req-arch");
        pendingWrite = undefined;
        return { kind: "session", session: sideSession() };
      }
      throw new Error(`unexpected request: ${req.method}`);
    },
  );

  const s = state();
  vi.mocked(s.sessionAction).mockImplementation(async (_hostId, action) => {
    if (action.method === "delete_session" && pendingWrite) {
      throw new Error(
        "具备写权限的侧边聊天（side-arch-1）的写入结束时间待确认，请先核对并确认写入已结束后再删除",
      );
    }
    return { kind: "ok" };
  });

  render(<ArchivedChats state={s} active onBusy={vi.fn()} />);
  expect(await screen.findByText("Archived with side write")).toBeTruthy();

  fireEvent.click(
    screen.getByRole("button", { name: "永久删除 Archived with side write" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "永久删除" }));

  // Deletion is blocked and surfaces the side-chat inspection action.
  const inspectButton = await screen.findByRole("button", {
    name: "核对任务分支",
  });
  fireEvent.click(inspectButton);

  // SideChatRecoveryDialog loads the completed writable side chat and allows confirmation.
  expect(await screen.findByText("已完成修改")).toBeTruthy();
  const confirmStart = await screen.findByRole("button", {
    name: "核对后台写入已结束",
  });
  await waitFor(() => expect(confirmStart).toHaveProperty("disabled", false));
  fireEvent.click(confirmStart);

  const confirmFinal = await screen.findByRole("button", {
    name: "我已核对，确认结束",
  });
  fireEvent.click(confirmFinal);

  await waitFor(() => expect(pendingWrite).toBeUndefined());
  const doneButton = await screen.findByRole("button", { name: "完成" });
  fireEvent.click(doneButton);

  // Closing the recovery dialog returns to the delete confirmation dialog; retry succeeds.
  expect(
    await screen.findByRole("dialog", { name: "永久删除已归档任务" }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "永久删除" }));

  await waitFor(() =>
    expect(s.sessionAction).toHaveBeenLastCalledWith("remote", {
      method: "delete_session",
      session_id: "s-parent",
    }),
  );
  await screen.findByText("还没有已归档的聊天");
});
