import { expect, test } from "@playwright/test";
import { MockWorkbenchHost } from "./mockTauri";

test.describe("Continue web-ui message queue and narrow-viewport composer stacking", () => {
  test("a timed-out first send stays with the created session across new-task navigation", async ({
    page,
  }) => {
    const host = new MockWorkbenchHost();
    const other = host.seedSession({
      id: "other",
      project_id: "proj-continue",
      title: "Other session",
    });
    host.appendEvent(other.id, {
      kind: "user",
      text: "Earlier message",
      request_id: "old",
    });
    host.delayAdmission = true;
    await host.install(page);
    await page.goto("/");
    const composer = page.getByLabel("任务输入");
    await composer.fill("message for A");
    await page.getByRole("button", { name: "发送任务" }).click();
    await expect
      .poll(() =>
        host.recordedRequests.some(
          ({ request }) => request.method === "send_queued",
        ),
      )
      .toBe(true);
    const sent = host.recordedRequests.find(
      ({ request }) => request.method === "send_queued",
    )!.request;
    if (sent.method !== "send_queued") throw new Error("Missing send");
    expect(sent.session_id).not.toBe(other.id);
    await expect(composer).toBeEnabled();
    await expect(composer).toHaveValue("message for A");
    await page.getByRole("button", { name: /新任务/ }).click();
    await expect(composer).toHaveValue("");
    await page.getByText(other.title).first().click();
    await expect(page.getByText("Earlier message")).toBeVisible();
    await expect(composer).toHaveValue("");
    await page.getByText("新对话", { exact: true }).first().click();
    await expect(composer).toHaveValue("message for A");
    host.sessions.get(sent.session_id)!.status = "running";
    host.appendEvent(sent.session_id, {
      kind: "user",
      request_id: sent.request_id,
      text: sent.text,
    });
    await expect(
      page.locator(".user-message").getByText(sent.text),
    ).toBeVisible({ timeout: 12000 });
    await expect(composer).toHaveValue("");
    await page.getByText(other.title).first().click();
    await expect(page.getByText("Earlier message")).toBeVisible();
    await expect(composer).toHaveValue("");
  });

  for (const receipt of ["user event", "queue entry"]) {
    test(`clears a timed-out send on its ${receipt} without replaying it`, async ({
      page,
    }) => {
      const host = new MockWorkbenchHost();
      const session = host.seedSession({
        id: "delayed",
        project_id: "proj-continue",
        title: "Delayed receipt",
        status: receipt === "queue entry" ? "running" : "completed",
      });
      host.delayAdmission = true;
      await host.install(page);
      await page.goto("/");
      await page.getByText(session.title).first().click();
      const composer = page.getByLabel("任务输入");
      const text = "更新后解决冲突";
      await composer.fill(text);
      await page.getByRole("button", { name: /加入队列|发送任务/ }).click();
      const sends = () =>
        host.recordedRequests.filter(
          ({ request }) => request.method === "send_queued",
        );
      await expect.poll(() => sends().length).toBe(1);
      await expect(composer).toBeEnabled();
      await expect(composer).toHaveValue(text);
      const { request } = sends()[0];
      if (request.method !== "send_queued") throw new Error("Missing request");
      if (receipt === "queue entry") {
        host.queuesBySession.set(session.id, {
          entries: [{ ...request, revision: 1, created_at: Date.now() / 1000 }],
          paused: false,
          reason: null,
        });
        await expect(
          page.getByLabel("待发送消息").getByText(text),
        ).toBeVisible();
      } else {
        session.status = "running";
        host.appendEvent(session.id, {
          kind: "user",
          request_id: request.request_id,
          text,
        });
        await expect(
          page.locator(".user-message").getByText(text),
        ).toBeVisible();
      }
      await expect(composer).toHaveValue("");
      expect(sends()).toHaveLength(1);
    });
  }

  test("queues follow-up prompts while running and cancels queued items without replaying", async ({
    page,
  }) => {
    const host = new MockWorkbenchHost();
    host.seedSession({
      id: "sess-running",
      project_id: "proj-continue",
      title: "执行中任务",
      status: "running",
      agent_session_busy: true,
    });
    host.appendEvent("sess-running", {
      kind: "user",
      request_id: "req-initial",
      text: "先运行长耗时构建",
    });
    host.appendEvent("sess-running", {
      kind: "state",
      status: "running",
      message: null,
    });
    await host.install(page);

    await page.goto("/");
    await page.getByText("执行中任务").first().click();
    await expect(page.getByText("先运行长耗时构建")).toBeVisible();

    const composer = page.getByLabel("任务输入");
    await composer.click();
    await composer.fill("构建完成后跑冒烟检查");
    await page.getByRole("button", { name: /加入队列|发送任务/ }).click();

    await expect
      .poll(() => host.queuesBySession.get("sess-running")?.entries.length ?? 0)
      .toBe(1);
    const queueRegion = page.getByLabel("待发送消息");
    await expect(queueRegion).toBeVisible();
    await expect(queueRegion.getByText("构建完成后跑冒烟检查")).toBeVisible();

    await queueRegion
      .getByRole("button", { name: "删除排队消息：构建完成后跑冒烟检查" })
      .click();
    await expect
      .poll(() => host.queuesBySession.get("sess-running")?.entries.length ?? 0)
      .toBe(0);
    await expect(queueRegion).toBeHidden();
  });

  test("keeps attachment menu above Back-to-Latest pill in narrow viewport without jumping scroll", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 720, height: 640 });
    const host = new MockWorkbenchHost();
    host.seedSession({
      id: "sess-long",
      project_id: "proj-continue",
      title: "长对话滚动验证",
      status: "completed",
    });
    for (let i = 1; i <= 18; i++) {
      host.appendEvent("sess-long", {
        kind: "user",
        request_id: `req-${i}`,
        text: `第 ${i} 轮问题：检查窄窗口滚动与浮层叠放`,
      });
      host.appendEvent("sess-long", {
        kind: "text",
        text: `第 ${i} 轮回复：${"详细架构说明与验证结果。".repeat(8)}`,
      });
    }
    await host.install(page);

    await page.goto("/");
    await page.getByText("长对话滚动验证").first().click();
    await expect(page.getByText(/第 18 轮回复/)).toBeVisible();

    // Scroll to the top of the transcript so "回到最新" surfaces above the composer.
    const scrolled = await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>(
        ".conversation-scroll, .messages, .transcript",
      );
      if (!scroller) return null;
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll"));
      return {
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight,
        scrollTop: scroller.scrollTop,
      };
    });
    expect(scrolled).not.toBeNull();
    expect(scrolled!.scrollHeight).toBeGreaterThan(scrolled!.clientHeight);

    const jumpLatest = page.getByRole("button", { name: "回到最新" });
    await expect(jumpLatest).toBeVisible();

    // Opening the composer "+" menu and selecting workspace reference must NOT trigger "回到最新".
    await page.getByRole("button", { name: "添加文件" }).click();
    const refOption = page.getByRole("menuitem", { name: /引用工作区文件/ });
    await expect(refOption).toBeVisible();
    await refOption.click();

    await expect(page.getByRole("listbox", { name: "项目引用" })).toBeVisible();
    const scrollAfter = await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>(
        ".conversation-scroll, .messages, .transcript",
      );
      return scroller?.scrollTop ?? -1;
    });
    expect(scrollAfter).toBeLessThan(120);
  });

  test("keeps long inline quote chips single-line with ellipsis inside ProseMirror instead of wrapping into two lines", async ({
    page,
  }) => {
    const host = new MockWorkbenchHost();
    const session = host.seedSession({
      id: "sess-quote-wrap",
      project_id: "proj-continue",
      title: "引用芯片单行截断验证",
      status: "completed",
    });
    const longLine =
      "URL: https://example.com/org/very-long-project-name/merge_requests/40";
    host.appendEvent(session.id, {
      kind: "user",
      request_id: "req-quote-1",
      text: "查看合并请求链接",
    });
    host.appendEvent(session.id, {
      kind: "text",
      text: longLine,
    });
    await host.install(page);

    await page.goto("/");
    await page.getByText(session.title).first().click();
    const paragraph = page.locator(".annotated-message p", {
      hasText: longLine,
    });
    await expect(paragraph).toBeVisible();

    // Select the long URL text in the assistant message and click "引用" to insert a quote chip.
    const pBox = await paragraph.boundingBox();
    expect(pBox).not.toBeNull();
    await page.mouse.move(pBox!.x + 4, pBox!.y + pBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      pBox!.x + pBox!.width - 4,
      pBox!.y + pBox!.height / 2,
      { steps: 4 },
    );
    await page.mouse.up();
    const quoteBtn = page.getByRole("menuitem", { name: "引用" });
    await expect(quoteBtn).toBeVisible();
    await quoteBtn.click();

    // Entering rich markdown / a slash command pill latches richMode (Tiptap .ProseMirror),
    // which injects `.ProseMirror [contenteditable="false"] { white-space: normal }`.
    const inlineInput = page.locator(".composer-inline-input");
    await expect(inlineInput).toBeVisible();
    await inlineInput.click();
    await page.keyboard.type(" /compact ");

    const chip = page.locator(
      ".composer-rich-input .composer-inline-reference--quote",
    );
    await expect(chip).toBeVisible();

    const metrics = await chip.evaluate((el) => {
      const nameEl = el.querySelector<HTMLElement>(
        ".composer-inline-reference-name",
      )!;
      const chipStyle = getComputedStyle(el);
      const nameStyle = getComputedStyle(nameEl);
      const rect = el.getBoundingClientRect();
      return {
        chipWhiteSpace: chipStyle.whiteSpace,
        nameWhiteSpace: nameStyle.whiteSpace,
        height: rect.height,
        width: rect.width,
        scrollWidth: nameEl.scrollWidth,
        clientWidth: nameEl.clientWidth,
      };
    });

    expect(metrics.chipWhiteSpace).toBe("nowrap");
    expect(metrics.nameWhiteSpace).toBe("nowrap");
    expect(metrics.height).toBeLessThanOrEqual(30);
    expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth);
  });
});
