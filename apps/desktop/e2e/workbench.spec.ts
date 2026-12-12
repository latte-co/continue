import { expect, test } from "@playwright/test";
import { MockWorkbenchHost } from "./mockTauri";

test.describe("Continue web-ui standalone browser E2E", () => {
  test("creates a task, approves a gated Bash tool once, and renders completed transcript", async ({
    page,
  }) => {
    const host = new MockWorkbenchHost();
    host.nextTurnMode = "approval";
    await host.install(page);

    await page.goto("/");
    await expect(
      page.getByText("continue", { exact: true }).first(),
    ).toBeVisible();

    const composer = page.getByLabel("任务输入");
    await composer.click();
    await composer.fill("运行协议契约检查");
    await page.getByRole("button", { name: "发送任务" }).click();

    await expect(page.getByText("是否允许运行以下命令？")).toBeVisible();
    await expect(
      page
        .getByRole("region", { name: "待审批操作" })
        .getByText("cargo test -p continue-protocol", { exact: true }),
    ).toBeVisible();

    await page.getByRole("button", { name: "允许一次" }).click();
    await expect(page.getByText("命令审批通过，测试全部绿灯。")).toBeVisible();

    const approvals = host.recordedRequests.filter(
      ({ request }) => request.method === "approve",
    );
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.request).toMatchObject({
      method: "approve",
      request_id: "approval-1",
      allow: true,
    });
  });

  test("attaches @ workspace file references into the outgoing user manifest", async ({
    page,
  }) => {
    const host = new MockWorkbenchHost();
    await host.install(page);

    await page.goto("/");
    const composer = page.getByLabel("任务输入");
    await composer.click();
    await page.keyboard.type("请审阅 @");

    const picker = page.getByRole("listbox", { name: "项目引用" });
    await expect(picker).toBeVisible();
    await picker.getByText("README.md").click();

    await page.keyboard.type(" 的结构说明");
    await page.getByRole("button", { name: "发送任务" }).click();

    await expect(page.getByText(/已收到并完成处理/)).toBeVisible();
    const sends = host.recordedRequests.filter(
      ({ request }) =>
        request.method === "send" || request.method === "send_queued",
    );
    expect(sends).toHaveLength(1);
    const sendReq = sends[0]!.request;
    if (sendReq.method !== "send" && sendReq.method !== "send_queued")
      throw new Error("expected send request");
    expect(sendReq.text).toContain("README.md");
  });

  test("surfaces HOST_CONNECTION_LOST without auto-replaying prompts and recovers on reconnect", async ({
    page,
  }) => {
    const host = new MockWorkbenchHost();
    host.seedSession({
      id: "sess-existing",
      project_id: "proj-continue",
      title: "稳定性回归",
      status: "completed",
    });
    host.appendEvent("sess-existing", {
      kind: "user",
      request_id: "req-seed",
      text: "检查主机连接恢复",
    });
    host.appendEvent("sess-existing", {
      kind: "text",
      text: "连接正常，随时可以继续。",
    });
    await host.install(page);

    await page.goto("/");
    await page.getByText("稳定性回归").first().click();
    await expect(page.getByText("连接正常，随时可以继续。")).toBeVisible();

    // Simulate broken daemon transport before sending a new turn.
    host.disconnectedHosts.add("local");
    const composer = page.getByLabel("任务输入");
    await composer.click();
    await composer.fill("断连期间不应自动重发的请求");
    await page.getByRole("button", { name: "发送任务" }).click();

    await expect
      .poll(
        () =>
          host.recordedRequests.filter(
            ({ request }) =>
              request.method === "send" || request.method === "send_queued",
          ).length,
      )
      .toBe(1);

    // StatusCenter must visibly report the disconnect and expose an explicit reconnect action.
    const statusTrigger = page.getByRole("button", {
      name: /^状态提示（\d+）$/,
    });
    await expect(statusTrigger).toBeVisible();
    await statusTrigger.click();
    const statusDialog = page.getByRole("dialog", { name: "状态提示" });
    await expect(statusDialog).toBeVisible();
    await expect(statusDialog.getByText("与主机的连接已断开")).toBeVisible();
    const reconnectButton = statusDialog.getByRole("button", {
      name: "重新连接",
    });
    await expect(reconnectButton).toBeVisible();

    // While the host remains unreachable, clicking reconnect must keep the host disconnected.
    const failedConnectsBefore = host.connectAttempts;
    await reconnectButton.click();
    await expect
      .poll(() => host.connectAttempts)
      .toBeGreaterThan(failedConnectsBefore);
    await expect(statusDialog.getByText(/本机 连接不可用/)).toBeVisible();
    await expect(reconnectButton).toBeVisible();

    // Restore host availability and verify explicit reconnect recovers without auto-replaying.
    host.disconnectedHosts.delete("local");
    const connectsBefore = host.connectAttempts;
    await reconnectButton.click();
    await expect
      .poll(() => host.connectAttempts)
      .toBeGreaterThan(connectsBefore);
    await expect(statusDialog.getByText("当前没有状态提示")).toBeVisible();
    await statusDialog.getByRole("button", { name: "关闭状态提示" }).click();

    const sendsAfterReconnect = host.recordedRequests.filter(
      ({ request }) =>
        request.method === "send" || request.method === "send_queued",
    );
    expect(sendsAfterReconnect).toHaveLength(1);

    // Sending a fresh prompt after recovery succeeds and never replays the failed prompt.
    await composer.click();
    await composer.fill("重连后手动发送的新任务");
    await page.getByRole("button", { name: "发送任务" }).click();
    await expect(
      page.getByText("已收到并完成处理：重连后手动发送的新任务"),
    ).toBeVisible();
    const finalSends = host.recordedRequests.filter(
      ({ request }) =>
        request.method === "send" || request.method === "send_queued",
    );
    expect(finalSends).toHaveLength(2);
    const secondSend = finalSends[1]!.request;
    if (secondSend.method !== "send" && secondSend.method !== "send_queued") {
      throw new Error("expected send request");
    }
    expect(secondSend.text).toBe("重连后手动发送的新任务");
  });

  test("keeps consecutive-line annotation markers inside the owning message and clickable in a 360px viewport", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 720 });
    const host = new MockWorkbenchHost();
    host.seedSession({
      id: "sess-annotations",
      project_id: "proj-continue",
      title: "批注定位回归",
      status: "completed",
    });
    host.appendEvent("sess-annotations", {
      kind: "user",
      request_id: "req-ann-1",
      text: "请输出四行正文",
    });
    const lines = [
      "第一行批注测试",
      "第二行批注测试",
      "第三行批注测试",
      "第四行批注测试",
    ];
    host.appendEvent("sess-annotations", {
      kind: "text",
      text: lines.join("  \n"),
    });
    host.appendEvent("sess-annotations", {
      kind: "user",
      request_id: "req-ann-2",
      text: "紧跟在助手回复后的下一条用户消息",
    });
    await host.install(page);

    await page.goto("/");
    const sidebarToggle = page.getByRole("button", { name: "展开侧栏" });
    if (await sidebarToggle.isVisible()) {
      await sidebarToggle.click();
    }
    await page.getByText("批注定位回归").first().click();
    const collapseSidebar = page.getByRole("button", { name: "收起侧栏" });
    if (await collapseSidebar.isVisible()) {
      await collapseSidebar.click();
    }
    await expect(page.getByText(lines[3])).toBeVisible();
    await expect(
      page.getByText("紧跟在助手回复后的下一条用户消息"),
    ).toBeVisible();

    for (let i = 0; i < lines.length; i++) {
      const target = lines[i]!;
      await page.evaluate((needle) => {
        const body = document.querySelector(
          ".annotated-message .annotation-body",
        );
        if (!body) throw new Error("missing annotation-body");
        const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = node.textContent ?? "";
          const offset = text.indexOf(needle);
          if (offset !== -1) {
            const range = document.createRange();
            range.setStart(node, offset);
            range.setEnd(node, offset + needle.length);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
            body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
            return;
          }
        }
        throw new Error(`text not found: ${needle}`);
      }, target);
      await page.getByRole("menuitem", { name: "添加注释" }).click();
      const input = page.getByLabel("添加可选评论");
      await input.fill(`第 ${i + 1} 行评论`);
      await page.getByRole("button", { name: "提交注释" }).click();
    }

    const message = page.locator(".annotated-message").first();
    const messageBox = await message.boundingBox();
    expect(messageBox).not.toBeNull();
    const marker4 = page.getByRole("button", { name: "查看注释 4" });
    await expect(marker4).toBeVisible();
    const marker4Box = await marker4.boundingBox();
    expect(marker4Box).not.toBeNull();
    // Marker 4 must stay within its owning assistant message bounds, never spilling onto the next user message.
    expect(marker4Box!.y + marker4Box!.height).toBeLessThanOrEqual(
      messageBox!.y + messageBox!.height + 2,
    );

    // Click marker 4 at its geometric center (raw pointer coordinates, not forced) and verify dialog 4 opens.
    await page.mouse.click(
      marker4Box!.x + marker4Box!.width / 2,
      marker4Box!.y + marker4Box!.height / 2,
    );
    await expect(page.getByRole("dialog", { name: "注释 4" })).toBeVisible();
  });
});
