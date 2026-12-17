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
    await expect.poll(() => host.isWindowInitAcked(termLabel)).toBe(true);

    // Simulate clicking the macOS red-× window close button on the Detached Side Tab Window.
    await host.requestDetachedTabClose(termLabel);

    await expect.poll(() => host.terminals.size).toBe(0);
    await expect
      .poll(() => host.closedDetachedLabels.includes(termLabel))
      .toBe(true);
    await termPage.close();
  });

  test("isolates Tauri targeted events across 3+ open windows and preserves terminal ownership when close_terminal fails", async ({
    page,
    context,
  }) => {
    const host = new MockWorkbenchHost();
    host.seedSession({
      id: "sess-multi-term",
      project_id: "proj-continue",
      title: "多终端事件隔离与关闭确认",
      status: "completed",
    });
    host.appendEvent("sess-multi-term", {
      kind: "user",
      request_id: "req-multi-1",
      text: "同时开启两个独立终端窗口",
    });
    host.appendEvent("sess-multi-term", {
      kind: "text",
      text: "准备就绪。",
    });
    await host.install(page, "main");

    await page.goto("/");
    await page.getByText("多终端事件隔离与关闭确认").first().click();
    await expect(page.getByText("准备就绪。")).toBeVisible();

    // Open Terminal 1 and detach it into standalone window A.
    await page.getByRole("button", { name: "展开工作区" }).click();
    await page.getByRole("button", { name: "终端", exact: true }).click();
    await expect.poll(() => host.terminals.size).toBe(1);
    const termTab1 = page.getByRole("tab", { name: /终端 1/ });
    await expect(termTab1).toBeVisible();
    await termTab1.click({ button: "right" });
    await page.getByRole("menuitem", { name: "拆分为独立窗口" }).click();
    await expect.poll(() => host.getDetachedSummaries().length).toBe(1);
    const labelA = host.getDetachedSummaries()[0]!.label;

    // Detaching the only workspace tab collapses the right pane; expand it again for Terminal 2.
    await page.getByRole("button", { name: "展开工作区" }).click();
    await page.getByRole("button", { name: "终端", exact: true }).click();
    await expect.poll(() => host.terminals.size).toBe(2);
    const termTab2 = page.getByRole("tab", { name: /终端 2/ });
    await expect(termTab2).toBeVisible();
    await termTab2.click({ button: "right" });
    await page.getByRole("menuitem", { name: "拆分为独立窗口" }).click();
    await expect.poll(() => host.getDetachedSummaries().length).toBe(2);
    const labelB = host
      .getDetachedSummaries()
      .find((item) => item.label !== labelA)!.label;

    const termIds = Array.from(host.terminals.keys());
    expect(termIds).toHaveLength(2);

    // Mount both detached terminal windows simultaneously alongside "main" (3 live windows).
    const termPageA = await context.newPage();
    await host.install(termPageA, labelA);
    await termPageA.goto(`/?detached=${encodeURIComponent(labelA)}`);
    await expect(termPageA.getByLabel("交互式终端")).toBeVisible();

    const termPageB = await context.newPage();
    await host.install(termPageB, labelB);
    await termPageB.goto(`/?detached=${encodeURIComponent(labelB)}`);
    await expect(termPageB.getByLabel("交互式终端")).toBeVisible();
    await expect
      .poll(
        () => host.isWindowInitAcked(labelA) && host.isWindowInitAcked(labelB),
      )
      .toBe(true);

    // P0 #1: Closing Terminal A via targeted CloseRequested must NOT trigger Terminal B's listener!
    await host.requestDetachedTabClose(labelA);
    await expect
      .poll(() => host.closedDetachedLabels.includes(labelA))
      .toBe(true);
    await termPageA.close();

    expect(host.terminals.size).toBe(1);
    expect(host.closedDetachedLabels.includes(labelB)).toBe(false);
    await expect(termPageB.getByLabel("交互式终端")).toBeVisible();

    // P1 #8: If close_terminal fails (e.g. SSH drop), Terminal B must NOT destroy its window or drop ownership.
    host.failNextCloseTerminal = true;
    await host.requestDetachedTabClose(labelB);

    await expect(
      termPageB.getByRole("button", { name: /状态提示/ }),
    ).toBeVisible();
    expect(host.terminals.size).toBe(1);
    expect(host.closedDetachedLabels.includes(labelB)).toBe(false);
    expect(host.getDetachedSummaries().map((s) => s.label)).toEqual([labelB]);

    // Once connection recovers, retrying red-× close confirms close_terminal and destroys window B.
    host.failNextCloseTerminal = false;
    await host.requestDetachedTabClose(labelB);
    await expect.poll(() => host.terminals.size).toBe(0);
    await expect
      .poll(() => host.closedDetachedLabels.includes(labelB))
      .toBe(true);
    await termPageB.close();
  });

  test("waits for SSH host resolution without local fallback, survives child browser WebViews, and keeps detached task identity pinned", async ({
    page,
    context,
  }) => {
    const host = new MockWorkbenchHost();
    const sshHostId = "3f29b1c0-1111-4222-8333-444444444444";
    host.loadHostsDelayMs = 80;
    host.remoteHosts = [
      {
        id: sshHostId,
        name: "Prod GPU",
        ssh: "dev@prod.example:2222",
        identity_file: "/Users/dev/.ssh/id_ed25519",
        server_path: null,
      },
    ];
    host.agentsByHost.set(sshHostId, [
      {
        id: "codex",
        name: "Codex Remote",
        available: true,
        provider_protocols: ["openai_responses"],
        detail: "Remote SSH Codex",
      },
    ]);
    host.projectsByHost.set(sshHostId, [
      {
        id: "proj-remote",
        name: "remote-service",
        path: "/srv/remote-service",
      },
    ]);
    host.seedSession(
      {
        id: "ssh-sess-a",
        project_id: "proj-remote",
        title: "远程部署排障 A",
        agent: "codex",
        model: "gpt-5",
        status: "completed",
      },
      sshHostId,
    );
    host.appendEvent("ssh-sess-a", {
      kind: "user",
      request_id: "req-ssh-a",
      text: "检查远程节点服务状态",
    });
    host.appendEvent("ssh-sess-a", {
      kind: "text",
      text: "远程节点 GPU 服务运行正常。",
    });
    host.seedSession(
      {
        id: "ssh-sess-b",
        project_id: "proj-remote",
        title: "远程日志审计 B",
        agent: "codex",
        model: "gpt-5",
        status: "completed",
      },
      sshHostId,
    );
    host.appendEvent("ssh-sess-b", {
      kind: "user",
      request_id: "req-ssh-b",
      text: "汇总远程审计日志",
    });
    host.appendEvent("ssh-sess-b", {
      kind: "text",
      text: "远程审计日志已归档完毕。",
    });

    await host.install(page, "main");
    await page.goto("/");

    // Open remote SSH Task A in "main" and detach it into a standalone Task Window.
    await page.getByText("远程部署排障 A").first().click();
    await expect(page.getByText("远程节点 GPU 服务运行正常。")).toBeVisible();
    await page.getByRole("button", { name: "拆分为独立窗口" }).click();
    await expect.poll(() => host.getDetachedSummaries().length).toBe(1);
    const sshTaskLabel = host.getDetachedSummaries()[0]!.label;

    const sshTaskPage = await context.newPage();
    await host.install(sshTaskPage, sshTaskLabel);
    await sshTaskPage.goto(`/?detached=${encodeURIComponent(sshTaskLabel)}`);

    await expect(
      sshTaskPage.getByText("远程节点 GPU 服务运行正常。"),
    ).toBeVisible();

    // P1 #2: Detached SSH task window must never fall back to localHost or connect with UUID as SSH target.
    const sshWindowConnections = host.connectedHostsLog.filter(
      (entry) => entry.callerLabel === sshTaskLabel,
    );
    expect(sshWindowConnections.length).toBeGreaterThan(0);
    for (const entry of sshWindowConnections) {
      expect(entry.host.id).toBe(sshHostId);
      expect(entry.host.ssh).toBe("dev@prod.example:2222");
      expect(entry.host.identity_file).toBe("/Users/dev/.ssh/id_ed25519");
    }
    const sshWindowRequests = host.recordedRequests.filter(
      (entry) =>
        entry.request.method === "history" &&
        entry.request.session_id === "ssh-sess-a",
    );
    expect(sshWindowRequests.every((entry) => entry.hostId === sshHostId)).toBe(
      true,
    );

    // P1 #3: Mount an embedded Browser child WebView (`browser-*`) inside the detached task window.
    await sshTaskPage.getByRole("button", { name: "展开工作区" }).click();
    await sshTaskPage
      .getByRole("button", { name: "浏览器", exact: true })
      .click();
    await expect
      .poll(() => host.getChildBrowserWebviews(sshTaskLabel).length)
      .toBe(1);

    // Clicking SSH Task A in main's sidebar still recognizes and focuses the window despite child `browser-*` WebView.
    const focusBefore = host.focusedWindowLabels.filter(
      (l) => l === sshTaskLabel,
    ).length;
    await page.getByText("远程部署排障 A").first().click();
    await expect
      .poll(
        () => host.focusedWindowLabels.filter((l) => l === sshTaskLabel).length,
      )
      .toBeGreaterThan(focusBefore);
    expect(host.getDetachedSummaries().map((s) => s.label)).toEqual([
      sshTaskLabel,
    ]);

    // P1 #7: Referencing & clicking another conversation (`远程日志审计 B`) inside SSH Task A's window
    // opens B in "main" while keeping SSH Task A's detached window strictly pinned to A!
    const sshComposer = sshTaskPage.getByLabel("任务输入");
    await sshComposer.click();
    await sshTaskPage.keyboard.type("@远程日志审计");
    await sshTaskPage
      .getByRole("option", { name: /远程日志审计 B/ })
      .first()
      .click();
    await sshTaskPage.locator("[data-session-reference-path]").first().click();

    await expect(page.getByText("远程审计日志已归档完毕。")).toBeVisible();
    await expect(
      sshTaskPage.getByText("远程节点 GPU 服务运行正常。"),
    ).toBeVisible();
    await expect(sshTaskPage.getByText("远程审计日志已归档完毕。")).toHaveCount(
      0,
    );
    expect(host.getDetachedSummaries()[0]?.sessionId).toBe("ssh-sess-a");

    await sshTaskPage.close();
  });

  test("preserves unconfirmed request_id across window migration and retains drafts when dock-back receiver does not ACK", async ({
    page,
    context,
  }) => {
    const host = new MockWorkbenchHost();
    host.seedSession({
      id: "sess-idempotent",
      project_id: "proj-continue",
      title: "发送请求身份迁移与归位确认",
      status: "completed",
    });
    host.appendEvent("sess-idempotent", {
      kind: "user",
      request_id: "req-base",
      text: "验证发送幂等性",
    });
    host.appendEvent("sess-idempotent", {
      kind: "text",
      text: "等待下一条幂等消息。",
    });
    await host.install(page, "main");

    await page.goto("/");
    await page.getByText("发送请求身份迁移与归位确认").first().click();
    await expect(page.getByText("等待下一条幂等消息。")).toBeVisible();

    const mainComposer = page.getByLabel("任务输入");
    await mainComposer.click();
    await mainComposer.fill("幂等迁移消息不重复执行");

    // Simulate connection loss after server may have received R1 so pendingSend retains R1.
    host.failNextSendConnectionLost = true;
    await page.keyboard.press("Enter");

    await expect
      .poll(
        () =>
          host.recordedRequests.filter(
            (r) =>
              (r.request.method === "send" ||
                r.request.method === "send_queued") &&
              r.request.session_id === "sess-idempotent",
          ).length,
      )
      .toBe(1);
    const firstSendReq = host.recordedRequests.find(
      (r) =>
        (r.request.method === "send" || r.request.method === "send_queued") &&
        r.request.session_id === "sess-idempotent",
    )!.request as Extract<
      (typeof host.recordedRequests)[number]["request"],
      { method: "send" | "send_queued" }
    >;
    const originalRequestId = firstSendReq.request_id;
    expect(originalRequestId.length).toBeGreaterThan(0);
    await expect(mainComposer).toHaveValue("幂等迁移消息不重复执行");

    // Detach the task into a standalone window; both draft AND pendingSend(R1) migrate via two-phase handoff.
    await page.getByRole("button", { name: "拆分为独立窗口" }).click();
    await expect.poll(() => host.getDetachedSummaries().length).toBe(1);
    const taskLabel = host.getDetachedSummaries()[0]!.label;

    const taskPage = await context.newPage();
    await host.install(taskPage, taskLabel);
    await taskPage.goto(`/?detached=${encodeURIComponent(taskLabel)}`);

    const detachedComposer = taskPage.getByLabel("任务输入");
    await expect(detachedComposer).toHaveValue("幂等迁移消息不重复执行");

    // P1 #4: Retrying Send inside the detached window MUST reuse originalRequestId (R1), never minting R2!
    await detachedComposer.click();
    await taskPage.keyboard.press("Enter");

    await expect(
      taskPage.getByText("已收到并完成处理：幂等迁移消息不重复执行"),
    ).toBeVisible();
    const sendRequests = host.recordedRequests
      .filter(
        (r) =>
          (r.request.method === "send" || r.request.method === "send_queued") &&
          r.request.session_id === "sess-idempotent",
      )
      .map(
        (r) =>
          (
            r.request as Extract<
              (typeof host.recordedRequests)[number]["request"],
              { method: "send" | "send_queued" }
            >
          ).request_id,
      );
    expect(sendRequests).toEqual([originalRequestId, originalRequestId]);

    // P1 #5: If "main" fails to ACK dock-back (e.g. reloading), detached window and its draft must remain intact.
    await detachedComposer.fill("归位超时保护草稿不丢失");
    host.dockTimeoutMs = 350;
    host.dropDockEvents = true;
    await taskPage.getByRole("button", { name: "移回主窗口" }).click();

    await expect(
      taskPage.getByRole("button", { name: /状态提示/ }),
    ).toBeVisible();
    expect(host.getDetachedSummaries()).toHaveLength(1);
    expect(host.closedDetachedLabels.includes(taskLabel)).toBe(false);
    await expect(detachedComposer).toHaveValue("归位超时保护草稿不丢失");

    // Re-enable receiver delivery and retry dock-back: draft arrives in "main" and detached window closes.
    host.dropDockEvents = false;
    host.dockTimeoutMs = 1500;
    await taskPage.getByRole("button", { name: "移回主窗口" }).click();
    await expect.poll(() => host.getDetachedSummaries().length).toBe(0);
    await taskPage.close();

    await expect(mainComposer).toHaveValue("归位超时保护草稿不丢失");
  });

  test("rebinds detached tabs when a New Task persists its first session, preserves StrictMode navigation, and supports project-less tasks", async ({
    page,
    context,
  }) => {
    const host = new MockWorkbenchHost();
    host.seedSession({
      id: "sess-projectless",
      project_id: "ws-session:sess-projectless",
      workspace_kind: "general",
      workspace_path: "/tmp/ws-sess-projectless",
      title: "无项目独立窗口任务",
      status: "completed",
    });
    host.appendEvent("sess-projectless", {
      kind: "user",
      request_id: "req-pless",
      text: "无项目托管工作区测试",
    });
    host.appendEvent("sess-projectless", {
      kind: "text",
      text: "托管工作区已创建。",
    });

    await host.install(page, "main");
    await page.goto("/");

    // Start on a blank New Task (`draft:*` workspace, no sessionId yet) and detach its Files tab.
    await page.getByRole("button", { name: "展开工作区" }).click();
    await page.getByRole("button", { name: "文件", exact: true }).click();
    await expect(page.getByRole("tab", { name: "文件" })).toBeVisible();
    await page.getByRole("button", { name: "将文件拆分为独立窗口" }).click();

    await expect.poll(() => host.getDetachedSummaries().length).toBe(1);
    const initialSummary = host.getDetachedSummaries()[0]!;
    expect(initialSummary.workspaceId?.startsWith("draft:")).toBe(true);
    expect(initialSummary.sessionId).toBeNull();
    const filesLabel = initialSummary.label;

    // P2 #10: Mount detached Files window (under React StrictMode), navigate into `src/App.tsx`, and verify state updates stick.
    const filesPage = await context.newPage();
    await host.install(filesPage, filesLabel);
    await filesPage.goto(`/?detached=${encodeURIComponent(filesLabel)}`);

    await expect(filesPage.getByText("README.md").first()).toBeVisible();
    await filesPage.getByText("src", { exact: true }).first().click();
    await filesPage.getByText("App.tsx", { exact: true }).first().click();
    await expect(
      filesPage.getByText("export default function App()"),
    ).toBeVisible();

    // P1 #6: Send the first prompt in "main" so the New Task persists a durable session (`sess-2`) and rebinds `draft:*`.
    const mainComposer = page.getByLabel("任务输入");
    await mainComposer.click();
    await mainComposer.fill("创建持久化会话并重绑已拆出的文件窗口");
    await page.keyboard.press("Enter");

    await expect(
      page.getByText("已收到并完成处理：创建持久化会话并重绑已拆出的文件窗口"),
    ).toBeVisible();
    await expect
      .poll(() => host.getDetachedSummaries()[0]?.sessionId ?? null)
      .not.toBeNull();
    const reboundSummary = host.getDetachedSummaries()[0]!;
    expect(reboundSummary.workspaceId).toBe(reboundSummary.sessionId);

    // Click "移回主窗口" in the detached Files window: it must dock into the new persisted session with `src/App.tsx` intact!
    await filesPage.getByRole("button", { name: "移回主窗口" }).click();
    await expect.poll(() => host.getDetachedSummaries().length).toBe(0);
    await filesPage.close();

    await expect(page.getByRole("tab", { name: "文件" })).toBeVisible();
    await expect(page.getByText("export default function App()")).toBeVisible();

    // PR #66 compatibility: Detach a project-less session (`ws-session:*`) into a standalone Task Window.
    await page.getByText("无项目独立窗口任务").first().click();
    await expect(page.getByText("托管工作区已创建。")).toBeVisible();
    await page.getByRole("button", { name: "拆分为独立窗口" }).click();
    await expect.poll(() => host.getDetachedSummaries().length).toBe(1);
    const plessLabel = host.getDetachedSummaries()[0]!.label;

    const plessPage = await context.newPage();
    await host.install(plessPage, plessLabel);
    await plessPage.goto(`/?detached=${encodeURIComponent(plessLabel)}`);

    await expect(plessPage.getByText("托管工作区已创建。")).toBeVisible();
    await plessPage.getByRole("button", { name: "展开工作区" }).click();
    await plessPage.getByRole("button", { name: "文件", exact: true }).click();
    await expect(plessPage.getByText("README.md").first()).toBeVisible();
    await plessPage.close();
  });

  test("enforces cross-project Design Canvas scope isolation when detaching from a switched New Task", async ({
    page,
    context,
  }) => {
    const host = new MockWorkbenchHost();
    host.projectsByHost.set("local", [
      { id: "proj-a", name: "project-alpha", path: "/Users/dev/alpha" },
      { id: "proj-b", name: "project-beta", path: "/Users/dev/beta" },
    ]);
    host.filesByDir.set("", [
      { name: "README.md", path: "README.md", directory: false },
      { name: "hero.html", path: "hero.html", directory: false },
    ]);
    host.fileContents.set(
      "hero.html",
      '<!doctype html><html><body><button data-design-id="hero-cta">Alpha Hero</button></body></html>',
    );
    await host.install(page, "main");
    await page.goto("/");

    // On New Task for Project Alpha, open hero.html in Design Canvas.
    await expect(
      page.getByRole("button", { name: "选择任务项目" }),
    ).toContainText("project-alpha");
    await page.getByRole("button", { name: "展开工作区" }).click();
    await page.getByRole("button", { name: "文件", exact: true }).click();
    await page.getByText("hero.html", { exact: true }).first().click();
    await page.getByRole("button", { name: "使用画布打开" }).click();

    const mismatchBannerText =
      "此画布属于其他主机或项目，已禁止向当前对话发送任务或打开文件。";
    await expect(page.getByText(mismatchBannerText)).toHaveCount(0);

    // Switch the New Task's project from Project Alpha to Project Beta before detaching the canvas.
    await page.getByRole("button", { name: "选择任务项目" }).click();
    await page.getByRole("option", { name: "project-beta" }).click();
    await expect(page.getByText(mismatchBannerText)).toBeVisible();

    // Detach the Design Canvas tab into a standalone window: P1 #9 requires scope mismatch to stay enforced!
    const canvasTab = page.getByRole("tab", { name: /Hero/i });
    await canvasTab.click({ button: "right" });
    await page.getByRole("menuitem", { name: "拆分为独立窗口" }).click();
    await expect.poll(() => host.getDetachedSummaries().length).toBe(1);
    const canvasLabel = host.getDetachedSummaries()[0]!.label;

    const canvasPage = await context.newPage();
    await host.install(canvasPage, canvasLabel);
    await canvasPage.goto(`/?detached=${encodeURIComponent(canvasLabel)}`);

    await expect(canvasPage.getByText(mismatchBannerText)).toBeVisible();

    // Switching New Task in "main" back to Project Alpha synchronizes parent context and clears the mismatch live.
    await page.getByRole("button", { name: "选择任务项目" }).click();
    await page.getByRole("option", { name: "project-alpha" }).click();
    await expect(canvasPage.getByText(mismatchBannerText)).toHaveCount(0);

    await canvasPage.close();
  });
});
