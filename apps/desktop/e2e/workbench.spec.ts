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

  test("customizes primary navigation through More and persists it across reload", async ({
    page,
  }) => {
    const host = new MockWorkbenchHost();
    await host.install(page);
    await page.goto("/");

    const primary = page.getByRole("group", { name: "主导航" });
    await expect(
      primary.getByRole("button", { name: "技能", exact: true }),
    ).toBeVisible();
    const skills = primary.getByRole("button", { name: "技能", exact: true });
    const more = page.getByRole("button", { name: "更多", exact: true });
    const skillsBounds = await skills.boundingBox();
    const moreBounds = await more.boundingBox();
    expect(skillsBounds).not.toBeNull();
    expect(moreBounds).not.toBeNull();
    await page.mouse.move(
      skillsBounds!.x + skillsBounds!.width / 2,
      skillsBounds!.y + skillsBounds!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      moreBounds!.x + moreBounds!.width / 2,
      moreBounds!.y + moreBounds!.height / 2,
      { steps: 10 },
    );
    await page.mouse.up();
    await expect(page.getByRole("main", { name: "技能管理" })).toHaveCount(0);
    await expect(
      primary.getByRole("button", { name: "技能", exact: true }),
    ).toHaveCount(0);

    await page.reload();
    await expect(
      page.getByRole("button", { name: "更多", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "更多", exact: true }).click();
    const moreMenu = page.getByRole("menu", { name: "更多导航" });
    await moreMenu.waitFor();
    await moreMenu.getByRole("menuitem", { name: "技能", exact: true }).click();
    await expect(page.getByRole("main", { name: "技能管理" })).toBeVisible();
    await page.getByRole("button", { name: "返回对话" }).click();
    await expect(page.getByRole("main", { name: "技能管理" })).toHaveCount(0);

    await page.getByRole("button", { name: "更多", exact: true }).click();
    await page.getByRole("menuitem", { name: "管理导航" }).click();
    await page.getByRole("button", { name: "将技能移至主菜单" }).click();
    await page.getByRole("menuitem", { name: "完成" }).click();
    await expect(
      primary.getByRole("button", { name: "技能", exact: true }),
    ).toBeVisible();
    expect(
      await page.evaluate(() =>
        localStorage.getItem("continue.sidebar-navigation.v1"),
      ),
    ).toBe(
      JSON.stringify({ primary: ["context", "schedules", "skills"], more: [] }),
    );
  });

  test("keeps the application shell aligned with the viewport after resize", async ({
    page,
  }) => {
    const host = new MockWorkbenchHost();
    await host.install(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");

    const app = page.locator(".app");
    await expect(app).toBeVisible();
    for (const height of [760, 940, 820]) {
      await page.setViewportSize({ width: 1440, height });
      await expect
        .poll(async () => (await app.boundingBox())?.height)
        .toBe(height);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const main = document.querySelector("#conversation-panel");
            return main?.getBoundingClientRect().bottom;
          }),
        )
        .toBe(height);
    }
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
    const independentSendDialog = page
      .getByRole("dialog")
      .filter({ hasText: "可能产生第二次 Agent 任务" });
    await expect(independentSendDialog).toBeVisible();
    await page.getByRole("button", { name: "返回核对" }).click();
    await expect(independentSendDialog).toHaveCount(0);
    expect(
      host.recordedRequests.filter(
        ({ request }) =>
          request.method === "send" || request.method === "send_queued",
      ),
    ).toHaveLength(1);

    await page.getByRole("button", { name: "发送任务" }).click();
    await page.getByRole("button", { name: "确认作为新消息发送" }).click();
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
    const stroke = await marker4.evaluate((marker) => {
      const line = getComputedStyle(marker, "::after");
      return {
        width: parseFloat(line.width),
        height: parseFloat(line.height),
        left: parseFloat(line.left),
        color: line.backgroundColor,
      };
    });
    expect(stroke.width).toBe(2);
    expect(stroke.height).toBeGreaterThan(stroke.width);
    expect(stroke.height).toBeLessThan(20);
    expect(stroke.left + stroke.width).toBeLessThanOrEqual(4);
    expect(stroke.color).not.toBe("rgba(0, 0, 0, 0)");
    await marker4.hover();
    await expect(marker4).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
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

  for (const width of [360, 960]) {
    test(`keeps 7 dense single-line annotations inside message 1 without overlapping message 2 marker 8 at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      const host = new MockWorkbenchHost();
      host.seedSession({
        id: `sess-dense-ann-${width}`,
        project_id: "proj-continue",
        title: `密集批注回归-${width}`,
        status: "completed",
      });
      const words = ["甲一", "乙二", "丙三", "丁四", "戊五", "己六", "庚七"];
      host.appendEvent(`sess-dense-ann-${width}`, {
        kind: "user",
        request_id: "req-dense-1",
        text: "请输出单行七词",
      });
      host.appendEvent(`sess-dense-ann-${width}`, {
        kind: "text",
        text: words.join(" "),
      });
      host.appendEvent(`sess-dense-ann-${width}`, {
        kind: "user",
        request_id: "req-dense-2",
        text: "第二轮提问",
      });
      host.appendEvent(`sess-dense-ann-${width}`, {
        kind: "text",
        text: "第二条助手回复中的第八个目标片段",
      });
      await host.install(page);

      await page.goto("/");
      const sidebarToggle = page.getByRole("button", { name: "展开侧栏" });
      if (await sidebarToggle.isVisible()) {
        await sidebarToggle.click();
      }
      await page.getByText(`密集批注回归-${width}`).first().click();
      const collapseSidebar = page.getByRole("button", { name: "收起侧栏" });
      if (await collapseSidebar.isVisible()) {
        await collapseSidebar.click();
      }
      await expect(
        page.getByText("第二条助手回复中的第八个目标片段"),
      ).toBeVisible();

      const addAnnotationInMessage = async (
        messageIndex: number,
        needle: string,
        comment: string,
      ) => {
        await page.evaluate(
          ({ idx, target }) => {
            const bodies = document.querySelectorAll(
              ".annotated-message .annotation-body",
            );
            const body = bodies[idx];
            if (!body) throw new Error(`missing annotation-body ${idx}`);
            const walker = document.createTreeWalker(
              body,
              NodeFilter.SHOW_TEXT,
            );
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
              const text = node.textContent ?? "";
              const offset = text.indexOf(target);
              if (offset !== -1) {
                const range = document.createRange();
                range.setStart(node, offset);
                range.setEnd(node, offset + target.length);
                const sel = window.getSelection();
                sel?.removeAllRanges();
                sel?.addRange(range);
                body.dispatchEvent(
                  new MouseEvent("mouseup", { bubbles: true }),
                );
                return;
              }
            }
            throw new Error(`text not found: ${target}`);
          },
          { idx: messageIndex, target: needle },
        );
        await page.getByRole("menuitem", { name: "添加注释" }).click();
        await page.getByLabel("添加可选评论").fill(comment);
        await page.getByRole("button", { name: "提交注释" }).click();
      };

      for (let i = 0; i < words.length; i++) {
        await addAnnotationInMessage(0, words[i]!, `单行批注 ${i + 1}`);
      }
      await addAnnotationInMessage(1, "第八个目标片段", "第二条消息批注 8");

      const firstMessageBox = await page
        .locator(".annotated-message")
        .nth(0)
        .boundingBox();
      const secondMessageBox = await page
        .locator(".annotated-message")
        .nth(1)
        .boundingBox();
      const marker7 = page.getByRole("button", { name: "查看注释 7" });
      const marker8 = page.getByRole("button", { name: "查看注释 8" });
      await expect(marker7).toBeVisible();
      await expect(marker8).toBeVisible();
      const marker7Box = await marker7.boundingBox();
      const marker8Box = await marker8.boundingBox();
      expect(firstMessageBox).not.toBeNull();
      expect(secondMessageBox).not.toBeNull();
      expect(marker7Box).not.toBeNull();
      expect(marker8Box).not.toBeNull();

      // Marker 7 must remain inside message 1 and strictly above message 2 and marker 8.
      expect(marker7Box!.y + marker7Box!.height).toBeLessThanOrEqual(
        firstMessageBox!.y + firstMessageBox!.height + 2,
      );
      expect(marker7Box!.y + marker7Box!.height).toBeLessThan(
        secondMessageBox!.y,
      );
      expect(marker7Box!.y + marker7Box!.height).toBeLessThan(marker8Box!.y);

      // Clicking marker 7 at its geometric center opens dialog 7 (never dialog 8).
      await marker7.scrollIntoViewIfNeeded();
      const m7AfterScroll = (await marker7.boundingBox())!;
      await page.mouse.click(
        m7AfterScroll.x + m7AfterScroll.width / 2,
        m7AfterScroll.y + m7AfterScroll.height / 2,
      );
      await expect(page.getByRole("dialog", { name: "注释 7" })).toBeVisible();
      await page.keyboard.press("Escape");

      // Clicking marker 8 at its geometric center opens dialog 8.
      await marker8.scrollIntoViewIfNeeded();
      const m8AfterScroll = (await marker8.boundingBox())!;
      await page.mouse.click(
        m8AfterScroll.x + m8AfterScroll.width / 2,
        m8AfterScroll.y + m8AfterScroll.height / 2,
      );
      await expect(page.getByRole("dialog", { name: "注释 8" })).toBeVisible();
    });
  }

  test("keeps a line-end inline @ reference compact and geometrically stable on hover, and deletes it atomically with Backspace", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 960, height: 720 });
    const host = new MockWorkbenchHost();
    await host.install(page);

    await page.goto("/");
    const composer = page.getByLabel("任务输入");
    await composer.click();
    await page.keyboard.type("@");

    const picker = page.getByRole("listbox", { name: "项目引用" });
    await expect(picker).toBeVisible();
    await picker.getByText("README.md").click();

    const chip = composer.locator(".composer-inline-reference").first();
    await expect(chip).toBeVisible();
    await expect(chip.locator("button[data-remove-reference]")).toHaveCount(0);

    // Place caret directly before the chip (cross-platform: macOS Home scrolls instead of moving caret)
    // and insert filler text until the chip sits within 14px of wrapping off line 1.
    await page.evaluate(() => {
      const chipEl = document.querySelector<HTMLElement>(
        ".composer-inline-reference",
      );
      if (!chipEl) throw new Error("missing inline reference");
      const range = document.createRange();
      range.setStartBefore(chipEl);
      range.collapse(true);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });
    const initialY = (await chip.boundingBox())!.y;
    const composerBox = (await composer.boundingBox())!;
    for (let step = 0; step < 160; step++) {
      const box = (await chip.boundingBox())!;
      const remaining = composerBox.x + composerBox.width - (box.x + box.width);
      if (box.y > initialY + 4) {
        await page.keyboard.press("Backspace");
        break;
      }
      if (remaining <= 14) break;
      await page.keyboard.type("a");
    }

    const beforeHover = (await chip.boundingBox())!;
    expect(beforeHover.y).toBeLessThanOrEqual(initialY + 4);
    expect(
      composerBox.x + composerBox.width - (beforeHover.x + beforeHover.width),
    ).toBeLessThanOrEqual(30);

    await page.mouse.move(
      beforeHover.x + beforeHover.width / 2,
      beforeHover.y + beforeHover.height / 2,
    );

    const stability = await page.evaluate(async () => {
      const el = document.querySelector<HTMLElement>(
        ".composer-inline-reference",
      );
      if (!el) throw new Error("missing inline reference");
      const first = el.getBoundingClientRect();
      let jumps = 0;
      let maxWidthDelta = 0;
      let prevX = first.x;
      let prevY = first.y;
      for (let i = 0; i < 30; i++) {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
        const rect = el.getBoundingClientRect();
        if (Math.abs(rect.x - prevX) > 0.5 || Math.abs(rect.y - prevY) > 0.5) {
          jumps += 1;
          prevX = rect.x;
          prevY = rect.y;
        }
        maxWidthDelta = Math.max(
          maxWidthDelta,
          Math.abs(rect.width - first.width),
        );
      }
      return { jumps, maxWidthDelta };
    });

    expect(stability.jumps).toBe(0);
    expect(stability.maxWidthDelta).toBeLessThanOrEqual(0.5);

    // Place caret directly after the chip and delete it atomically with Backspace.
    await page.evaluate(() => {
      const chipEl = document.querySelector<HTMLElement>(
        ".composer-inline-reference",
      );
      if (!chipEl) throw new Error("missing inline reference");
      const range = document.createRange();
      range.setStartAfter(chipEl);
      range.collapse(true);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });
    await page.keyboard.press("Backspace");
    await expect(composer.locator(".composer-inline-reference")).toHaveCount(0);
  });

  test("quotes selected assistant text inline via menu and shortcut, previews full text on hover, deletes atomically, and renders inline in sent bubble", async ({
    page,
  }) => {
    const host = new MockWorkbenchHost();
    host.seedSession({
      id: "sess-inline-quote",
      project_id: "proj-continue",
      title: "划词内联引用回归",
      status: "completed",
    });
    host.appendEvent("sess-inline-quote", {
      kind: "user",
      request_id: "req-q-1",
      text: "帮我检查当前状态",
    });
    const quoteText =
      "改动保持在工作区未提交，是否需要我继续提交、推送并开 PR？";
    host.appendEvent("sess-inline-quote", {
      kind: "text",
      text: quoteText,
    });
    await host.install(page);

    await page.goto("/");
    await page.getByText("划词内联引用回归").first().click();
    await expect(page.getByText(quoteText)).toBeVisible();

    const selectReply = async () => {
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
      }, quoteText);
    };

    // Insert inline quote via the floating selection menu button.
    await selectReply();
    const quoteMenuItem = page.getByRole("menuitem", { name: "引用" });
    await expect(quoteMenuItem).toBeVisible();
    await quoteMenuItem.click();

    const composerQuote = page
      .locator(".composer .composer-inline-reference--quote")
      .first();
    await expect(composerQuote).toBeVisible();
    await expect(composerQuote).toContainText("改动保持在工作区未提交");

    // Hovering reveals the full quoted text tooltip.
    await composerQuote.hover();
    const tooltip = page.getByRole("tooltip");
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText(quoteText);

    // Backspace deletes the inline quote chip atomically.
    await page.keyboard.press("Backspace");
    await expect(
      page.locator(".composer .composer-inline-reference--quote"),
    ).toHaveCount(0);

    // Type surrounding prose, quote again via Cmd/Ctrl+L, and submit.
    const textarea = page.getByRole("textbox", { name: "任务输入" });
    await textarea.fill("关于 ");
    await selectReply();
    await expect(page.getByRole("menuitem", { name: "引用" })).toBeVisible();
    await page.keyboard.press("ControlOrMeta+l");

    const inlineEditor = page.locator(".composer-inline-input");
    await expect(
      inlineEditor.locator(".composer-inline-reference--quote"),
    ).toHaveCount(1);
    await page.keyboard.type(" 直接提交");
    await page.getByRole("button", { name: "发送任务" }).click();

    const sentChip = page
      .locator(".user-message .composer-inline-reference--quote")
      .first();
    await expect(sentChip).toBeVisible();
    await expect(sentChip).toContainText("改动保持在工作区未提交");
    // Clicking the quote chip opens the interactive full-quote dialog.
    await sentChip.click();
    const quoteDialog = page.getByRole("dialog", { name: "引用原文" });
    await expect(quoteDialog).toBeVisible();
    await expect(quoteDialog.locator(".quote-detail-body")).toContainText(
      quoteText,
    );
    await page.keyboard.press("Escape");
    await expect(quoteDialog).toBeHidden();
    const sends = host.recordedRequests.filter(
      (entry) =>
        entry.request.method === "send" ||
        entry.request.method === "send_queued",
    );
    expect(sends).toHaveLength(1);
    const lastSend = sends[0]!.request;
    if (lastSend.method !== "send" && lastSend.method !== "send_queued") {
      throw new Error(`unexpected method: ${lastSend.method}`);
    }
    expect(lastSend.text).toContain(`「${quoteText}」`);
  });
});
