import { expect, test } from "@playwright/test";
import { MockWorkbenchHost } from "./mockTauri";

test.describe("Continue multi-window detached Tasks and Side Tabs", () => {
  test("detaches an active Task with its unsent draft, focuses it from sidebar, and re-docks or closes without deleting history", async ({
    page,
    context,
  }) => {
    const host = new MockWorkbenchHost();
    host.seedSession({
      id: "sess-detach-task",
      project_id: "proj-continue",
      title: "独立窗口任务链路",
      status: "completed",
    });
    host.appendEvent("sess-detach-task", {
      kind: "user",
      request_id: "req-init",
      text: "梳理多窗口状态同步边界",
    });
    host.appendEvent("sess-detach-task", {
      kind: "text",
      text: "已整理完主窗口与独立窗口同步机制。",
    });
    await host.install(page, "main");

    await page.goto("/");
    await page.getByText("独立窗口任务链路").first().click();
    await expect(
      page.getByText("已整理完主窗口与独立窗口同步机制。"),
    ).toBeVisible();

    const mainComposer = page.getByLabel("任务输入");
    await mainComposer.click();
    await mainComposer.fill("草稿随任务迁移到独立窗口");

    await page.getByRole("button", { name: "拆分为独立窗口" }).click();

    await expect.poll(() => host.getDetachedSummaries().length).toBe(1);
    const summary = host.getDetachedSummaries()[0]!;
    expect(summary.kind).toBe("task");
    expect(summary.sessionId).toBe("sess-detach-task");
    const taskLabel = summary.label;

    // Main window transitions cleanly to a blank New Task after detaching the active task.
    await expect(
      page.getByText("已整理完主窗口与独立窗口同步机制。"),
    ).toHaveCount(0);
    await expect(mainComposer).toHaveValue("");

    // Mount the detached task window in a sibling Page within the same BrowserContext.
    const taskPage = await context.newPage();
    await host.install(taskPage, taskLabel);
    await taskPage.goto(`/?detached=${encodeURIComponent(taskLabel)}`);

    // Focused Task Window keeps Main Conversation + Right Workspace without the left project sidebar.
    await expect(taskPage.locator("#project-sidebar")).toHaveCount(0);
    await expect(
      taskPage.getByText("已整理完主窗口与独立窗口同步机制。"),
    ).toBeVisible();
    await expect(
      taskPage.getByRole("button", { name: "展开工作区" }),
    ).toBeVisible();

    const detachedComposer = taskPage.getByLabel("任务输入");
    await expect(detachedComposer).toHaveValue("草稿随任务迁移到独立窗口");

    // Clicking the already-detached task in the main window's sidebar focuses its standalone window instead of duplicating it.
    const focusCountBefore = host.focusedWindowLabels.filter(
      (l) => l === taskLabel,
    ).length;
    await page.getByText("独立窗口任务链路").first().click();
    await expect
      .poll(
        () => host.focusedWindowLabels.filter((l) => l === taskLabel).length,
      )
      .toBeGreaterThan(focusCountBefore);
    await expect(
      page.getByText("已整理完主窗口与独立窗口同步机制。"),
    ).toHaveCount(0);

    // Edit draft inside the detached task window and click "移回主窗口" to dock back.
    await detachedComposer.click();
    await detachedComposer.fill("从独立窗口移回主窗口的最新草稿");
    await taskPage.getByRole("button", { name: "移回主窗口" }).click();
    await taskPage.close();

    await expect.poll(() => host.getDetachedSummaries().length).toBe(0);
    await expect(
      page.getByText("已整理完主窗口与独立窗口同步机制。"),
    ).toBeVisible();
    await expect(mainComposer).toHaveValue("从独立窗口移回主窗口的最新草稿");

    // Detach again and simulate native OS red-× close: only closes the window without deleting or archiving the durable task.
    await page.getByRole("button", { name: "拆分为独立窗口" }).click();
    await expect.poll(() => host.getDetachedSummaries().length).toBe(1);
    const secondTaskLabel = host.getDetachedSummaries()[0]!.label;
    await host.closeDetachedTaskWindow(secondTaskLabel);

    expect(host.sessions.get("sess-detach-task")?.archived).toBe(false);
    await page.getByText("独立窗口任务链路").first().click();
    await expect(
      page.getByText("已整理完主窗口与独立窗口同步机制。"),
    ).toBeVisible();
  });

  test("tears off a Side Tab by dragging out, re-docks via 移回主窗口, and terminates PTY on red-× window close", async ({
    page,
    context,
  }) => {
    const host = new MockWorkbenchHost();
    host.seedSession({
      id: "sess-detach-tab",
      project_id: "proj-continue",
      title: "侧边标签独立窗口测试",
      status: "completed",
    });
    host.appendEvent("sess-detach-tab", {
      kind: "user",
      request_id: "req-tab-init",
      text: "打开右侧工作区检查文件与终端",
    });
    host.appendEvent("sess-detach-tab", {
      kind: "text",
      text: "工作区已就绪。",
    });
    await host.install(page, "main");

    await page.goto("/");
    await page.getByText("侧边标签独立窗口测试").first().click();
    await expect(page.getByText("工作区已就绪。")).toBeVisible();

    // Open the Files tab in the right workspace.
    await page.getByRole("button", { name: "展开工作区" }).click();
    await page.getByRole("button", { name: "文件", exact: true }).click();
    const filesTab = page.getByRole("tab", { name: "文件" });
    await expect(filesTab).toBeVisible();
    await expect(page.getByText("README.md").first()).toBeVisible();

    // Tear off the Files tab by dragging it downward out of the workspace header strip.
    const box = await filesTab.boundingBox();
    expect(box).not.toBeNull();
    const startX = box!.x + box!.width / 2;
    const startY = box!.y + box!.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX, startY + 130, { steps: 6 });

    await expect(
      page.locator(".workspace-tab-drag-preview[data-detach-ready='true']"),
    ).toContainText("松开拆分为独立窗口");
    await page.mouse.up();

    // Tab disappears from parent workspace and registers a standalone "tab" window.
    await expect(filesTab).toHaveCount(0);
    await expect.poll(() => host.getDetachedSummaries().length).toBe(1);
    const filesSummary = host.getDetachedSummaries()[0]!;
    expect(filesSummary.kind).toBe("tab");
    expect(filesSummary.tabKind).toBe("files");
    const filesLabel = filesSummary.label;

    // Open the detached single-tab window and assert pure single-tab chrome (no sidebar, no conversation).
    const tabPage = await context.newPage();
    await host.install(tabPage, filesLabel);
    await tabPage.goto(`/?detached=${encodeURIComponent(filesLabel)}`);

    await expect(tabPage.locator("#project-sidebar")).toHaveCount(0);
    await expect(tabPage.locator("#conversation-panel")).toHaveCount(0);
    await expect(tabPage.getByText("README.md").first()).toBeVisible();

    // Click "移回主窗口" and confirm the Files tab docks back into the main window's right workspace.
    await tabPage.getByRole("button", { name: "移回主窗口" }).click();
    await tabPage.close();

    await expect.poll(() => host.getDetachedSummaries().length).toBe(0);
    await expect(page.getByRole("tab", { name: "文件" })).toBeVisible();

    // Open a Terminal tab, detach it via right-click context menu, and verify red-× window close terminates its PTY.
    await page.getByRole("button", { name: "添加工作区标签" }).click();
    await page.getByRole("menuitem", { name: "终端" }).click();
    await expect.poll(() => host.terminals.size).toBe(1);

    const terminalTab = page.getByRole("tab", { name: /终端 1/ });
    await expect(terminalTab).toBeVisible();
    await terminalTab.click({ button: "right" });
    await page.getByRole("menuitem", { name: "拆分为独立窗口" }).click();

    await expect(terminalTab).toHaveCount(0);
    // Live PTY must remain alive on the server while detached into its standalone window.
    expect(host.terminals.size).toBe(1);
    await expect.poll(() => host.getDetachedSummaries().length).toBe(1);
    const termSummary = host.getDetachedSummaries()[0]!;
    expect(termSummary.tabKind).toBe("terminal");
    const termLabel = termSummary.label;

    const termPage = await context.newPage();
    await host.install(termPage, termLabel);
    await termPage.goto(`/?detached=${encodeURIComponent(termLabel)}`);

    await expect(termPage.locator("#project-sidebar")).toHaveCount(0);
    await expect(termPage.locator("#conversation-panel")).toHaveCount(0);
    await expect(termPage.getByLabel("交互式终端")).toBeVisible();

    // Simulate clicking the macOS red-× window close button on the Detached Side Tab Window.
    await host.requestDetachedTabClose(termLabel);

    await expect.poll(() => host.terminals.size).toBe(0);
    await expect
      .poll(() => host.closedDetachedLabels.includes(termLabel))
      .toBe(true);
    await termPage.close();
  });
});
