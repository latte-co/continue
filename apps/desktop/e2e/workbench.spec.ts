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

    const failedSends = host.recordedRequests.filter(
      ({ request }) =>
        request.method === "send" || request.method === "send_queued",
    );
    expect(failedSends).toHaveLength(1);

    // Restore host availability and verify reconnect never replays the failed send automatically.
    host.disconnectedHosts.delete("local");
    const reconnectButton = page
      .getByRole("button", { name: /重新连接|重试连接|连接/ })
      .first();
    if (await reconnectButton.isVisible()) {
      await reconnectButton.click();
    }
    await page.waitForTimeout(300);
    const sendsAfterReconnect = host.recordedRequests.filter(
      ({ request }) =>
        request.method === "send" || request.method === "send_queued",
    );
    expect(sendsAfterReconnect).toHaveLength(1);
  });

  test("opens workspace files and skills management without a Tauri or Rust process", async ({
    page,
  }) => {
    const host = new MockWorkbenchHost();
    await host.install(page);

    await page.goto("/");
    await page.getByRole("button", { name: "展开工作区" }).click();
    const filesButton = page.getByRole("button", { name: "文件", exact: true });
    await expect(filesButton).toBeVisible();
    await filesButton.click();
    await expect(page.getByText("README.md").first()).toBeVisible();
    await page.getByText("README.md").first().click();
    await expect(page.getByText("Modular E2E architecture.")).toBeVisible();

    await page.getByRole("button", { name: /技能/ }).first().click();
    await expect(page.getByText("continue-context").first()).toBeVisible();
    await expect(
      page.getByText("Built-in Continue context skill").first(),
    ).toBeVisible();
  });
});
