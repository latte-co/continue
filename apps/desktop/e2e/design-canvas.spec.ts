import { expect, test } from "@playwright/test";
import { MockWorkbenchHost } from "./mockTauri";

test.describe("Agentic Design Canvas E2E", () => {
  test("renders interactive inline prototype in sandboxed iframe and enforces origin isolation", async ({
    page,
  }) => {
    const host = new MockWorkbenchHost();
    host.seedSession({
      id: "sess-proto",
      project_id: "proj-continue",
      title: "交互原型验证",
      status: "completed",
    });
    host.appendEvent("sess-proto", {
      kind: "user",
      request_id: "req-1",
      text: "给我一个交互按钮原型",
    });
    host.appendEvent("sess-proto", {
      kind: "text",
      text: [
        "这是一个可以直接点击交互的原型：",
        "",
        "```html preview",
        "<!doctype html>",
        "<html><head><title>Counter Demo</title>",
        "<style>:root{--accent:#d97757;}body{padding:16px;font-family:sans-serif;}button{background:var(--accent);color:#fff;border:0;padding:8px 14px;border-radius:8px;cursor:pointer;}</style>",
        "</head><body>",
        '<button id="inc" data-design-id="counter-btn">Count: 0</button>',
        '<div id="origin-check"></div>',
        "<script>",
        "let n = 0;",
        'document.getElementById("inc").addEventListener("click", () => {',
        '  n++; document.getElementById("inc").textContent = "Count: " + n;',
        "});",
        'document.getElementById("origin-check").textContent = "origin:" + window.origin + "|tauri:" + String(Boolean(window.__TAURI__));',
        "</script>",
        "</body></html>",
        "```",
      ].join("\n"),
    });
    await host.install(page);

    await page.goto("/");
    await page.getByText("交互原型验证").first().click();

    // Seamless chat-integrated inline widget: no permanent code-block heading bar.
    await expect(
      page.locator(".prototype-block.is-seamless").first(),
    ).toBeVisible();
    await expect(
      page.locator(".prototype-block .code-block-heading"),
    ).toHaveCount(0);

    const iframe = page.locator("iframe.prototype-iframe").first();
    await expect(iframe).toBeVisible();
    await expect(iframe).toHaveAttribute("sandbox", "allow-scripts");

    const frame = page
      .locator("iframe.prototype-iframe")
      .first()
      .contentFrame();
    const btn = frame.locator("#inc");
    await expect(btn).toHaveText("Count: 0");
    await btn.click();
    await expect(btn).toHaveText("Count: 1");

    // Verify opaque null origin and zero Tauri IPC exposure inside sandbox.
    await expect(frame.locator("#origin-check")).toHaveText(
      "origin:null|tauri:false",
    );
  });

  test("opens *.canvas.json in right-hand Design Canvas, inspects DOM element, annotates with DESIGN.md contract, and stages task into conversation composer", async ({
    page,
  }) => {
    const host = new MockWorkbenchHost();
    host.fileContents.set(
      "DESIGN.md",
      [
        "# Continue Design System",
        "",
        "## Rules",
        "- **Quiet chrome**: Keep background neutral and accent intentional.",
        "- Use `--accent`: `#d97757` for primary actions.",
      ].join("\n"),
    );
    host.fileContents.set(
      "design/pricing.canvas.json",
      JSON.stringify({
        version: 1,
        title: "Pricing Canvas",
        designDoc: "DESIGN.md",
        tokens: { "--accent": "#d97757" },
        artboards: [
          {
            id: "desktop",
            title: "Desktop",
            src: "./desktop.html",
            width: 560,
            height: 360,
          },
          {
            id: "mobile",
            title: "Mobile",
            src: "./mobile.html",
            width: 340,
            height: 360,
          },
        ],
      }),
    );
    host.fileContents.set(
      "design/desktop.html",
      [
        "<!doctype html><html><head>",
        "<style>:root{--accent:#d97757;}body{margin:0;padding:32px;background:#161618;color:#fff;}button{background:var(--accent);color:#fff;border:0;padding:12px 24px;border-radius:8px;font-size:15px;}</style>",
        '</head><body><button data-design-id="upgrade-cta">Upgrade Now</button></body></html>',
      ].join(""),
    );
    host.fileContents.set(
      "design/mobile.html",
      '<!doctype html><html><body style="margin:0;background:#161618;color:#fff;"><div id="mobile-scroll" style="height:240px;overflow:auto;padding:24px;"><div data-design-id="mobile-banner">Mobile Plan</div><div style="height:600px;">Scrollable prototype content</div></div></body></html>',
    );

    host.seedSession({
      id: "sess-canvas",
      project_id: "proj-continue",
      title: "Agentic 设计画布闭环",
      status: "completed",
    });
    host.appendEvent("sess-canvas", {
      kind: "user",
      request_id: "req-canvas-1",
      text: "生成定价页对比画布",
    });
    host.appendEvent("sess-canvas", {
      kind: "text",
      text: "已创建多画板设计文件 `design/pricing.canvas.json`，点击可在右侧画布中操作。",
    });
    await host.install(page);

    await page.goto("/");
    await page.getByText("Agentic 设计画布闭环").first().click();

    // Left-click the inline `design/pricing.canvas.json` file chip -> opens Design Canvas tab.
    await page
      .getByRole("button", { name: "在设计画布中打开，右键查看更多操作" })
      .click();

    const iframes = page.locator("iframe.design-artboard-iframe");
    await expect(iframes).toHaveCount(2);

    // Verify DESIGN.md was auto-discovered and linked.
    const docChip = page.getByRole("button", { name: "DESIGN.md" });
    await expect(docChip).toBeVisible();
    await expect(docChip).toHaveClass(/is-linked/);

    // The dock stays compact: names appear in a hover/focus tooltip, not wrapped
    // into vertical labels beside every icon.
    const interactButton = page.getByRole("radio", { name: "交互" });
    await expect(interactButton.locator(".design-mode-label")).toBeHidden();
    await expect(docChip.locator(".design-doc-label")).toBeHidden();
    const interactBox = await interactButton.boundingBox();
    expect(interactBox).not.toBeNull();
    expect(interactBox!.width).toBeLessThanOrEqual(30);
    expect(interactBox!.height).toBeLessThanOrEqual(26);
    await interactButton.hover();
    await expect(page.locator(".design-dock-tooltip")).toContainText("交互");

    const zoomReadout = page.getByRole("button", { name: "适应画布" });
    const initialZoom = await zoomReadout.textContent();
    const viewport = page.locator(".design-canvas-viewport");
    const viewportBox = await viewport.boundingBox();
    expect(viewportBox).not.toBeNull();
    await page.mouse.move(
      viewportBox!.x + viewportBox!.width / 2,
      viewportBox!.y + 12,
    );
    await page.mouse.wheel(0, -120);
    await expect
      .poll(async () => zoomReadout.textContent())
      .not.toBe(initialZoom);
    await zoomReadout.click();

    // Wait until the Desktop sandbox iframe has mounted its button.
    const desktopFrame = page
      .locator("iframe.design-artboard-iframe")
      .first()
      .contentFrame();
    await expect(
      desktopFrame.locator('[data-design-id="upgrade-cta"]'),
    ).toBeVisible();

    // Wheels over the sandboxed prototype cross the frame boundary too when
    // its own document has nowhere to scroll.
    const desktopFrameElement = iframes.first();
    const frameBox = await desktopFrameElement.boundingBox();
    expect(frameBox).not.toBeNull();
    const beforeFrameWheelZoom = await zoomReadout.textContent();
    await page.mouse.move(
      frameBox!.x + frameBox!.width / 2,
      frameBox!.y + frameBox!.height / 2,
    );
    await page.mouse.wheel(0, -120);
    await expect
      .poll(async () => zoomReadout.textContent())
      .not.toBe(beforeFrameWheelZoom);
    await zoomReadout.click();

    const mobileFrame = iframes.nth(1).contentFrame();
    const mobileScroller = mobileFrame.locator("#mobile-scroll");
    await expect(mobileScroller).toBeVisible();
    const mobileBox = await iframes.nth(1).boundingBox();
    expect(mobileBox).not.toBeNull();
    await page.mouse.move(
      mobileBox!.x + mobileBox!.width / 2,
      mobileBox!.y + mobileBox!.height / 2,
    );
    await page.mouse.wheel(0, 120);
    await expect
      .poll(() => mobileScroller.evaluate((node) => node.scrollTop))
      .toBeGreaterThan(0);
    await expect(zoomReadout).toHaveText(initialZoom ?? "");

    const stage = page.locator(".design-canvas-stage");
    const beforeSpacePan = await stage.evaluate(
      (node) => getComputedStyle(node).transform,
    );
    await viewport.focus();
    await page.keyboard.down("Space");
    await expect(viewport).toHaveAttribute("data-space-panning", "true");
    await page.mouse.move(
      mobileBox!.x + mobileBox!.width / 2,
      mobileBox!.y + mobileBox!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      mobileBox!.x + mobileBox!.width / 2 + 80,
      mobileBox!.y + mobileBox!.height / 2 + 40,
      { steps: 4 },
    );
    await page.mouse.up();
    await page.keyboard.up("Space");
    await expect
      .poll(() => stage.evaluate((node) => getComputedStyle(node).transform))
      .not.toBe(beforeSpacePan);
    await zoomReadout.click();

    // Switch to Annotate mode and click directly over the Upgrade CTA button inside the Desktop artboard.
    await page.getByRole("radio", { name: /标注/ }).click();
    const shield = page.locator(
      '.design-artboard-shield[data-artboard-id="desktop"]',
    );
    await expect(shield).toBeVisible();
    const box = await shield.boundingBox();
    expect(box).not.toBeNull();
    // Button sits at logical (32..165, 32..75) inside a 560x360 artboard; click at ~15% x, ~15% y in rendered coordinates.
    await page.mouse.click(
      box!.x + box!.width * 0.14,
      box!.y + box!.height * 0.15,
    );

    const commentInput = page.getByLabel("设计修改任务描述");
    await expect(commentInput).toBeVisible();
    await commentInput.fill("将升级按钮圆角调整为 12px 并增加次级副标题");
    await page.getByRole("button", { name: "添加标注" }).click();

    // Pin #1 appears on the artboard.
    const pin1 = page.getByRole("button", {
      name: "标注 #1: 将升级按钮圆角调整为 12px 并增加次级副标题",
    });
    await expect(pin1).toBeVisible();

    // Toggle "查看源码" <-> "返回画布预览" without crashing React hooks and preserving uncommitted pin #1.
    await page.getByRole("button", { name: "查看源码" }).click();
    await expect(page.locator(".design-canvas-source")).toBeVisible();
    await page.getByRole("button", { name: "返回画布预览" }).click();
    await expect(pin1).toBeVisible();

    // Stage the structured design task back into the main conversation composer as a collapsible chip.
    await page.getByRole("button", { name: /发送到对话/ }).click();

    // Handed-off canvas annotations clear automatically so subsequent rounds do not duplicate them.
    await expect(pin1).toHaveCount(0);
    await expect(page.getByRole("button", { name: /发送到对话/ })).toHaveCount(
      0,
    );

    const taskChip = page.getByRole("button", { name: "1 条画布标注" });
    await expect(taskChip).toBeVisible();
    await taskChip.click();
    const taskDialog = page.getByRole("dialog", { name: "画布标注任务" });
    await expect(taskDialog).toContainText("design/pricing.canvas.json");
    await expect(taskDialog).toContainText("DESIGN.md");
    await expect(taskDialog).toContainText('[data-design-id="upgrade-cta"]');
    await expect(taskDialog).toContainText(
      "将升级按钮圆角调整为 12px 并增加次级副标题",
    );
    await page.keyboard.press("Escape");
    await expect(taskDialog).toHaveCount(0);
  });

  test("renders .html references as clean links (left-click built-in preview / focus open canvas, right-click multi-opener)", async ({
    page,
  }) => {
    const host = new MockWorkbenchHost();
    host.fileContents.set(
      "design/hero-card.html",
      [
        "<!doctype html><html><head><title>Hero Card</title>",
        "<style>body{margin:0;padding:24px;background:#161618;color:#fff;font-family:sans-serif;}h1{margin:0;font-size:28px;}</style>",
        "</head><body><h1>Hero Preview</h1></body></html>",
      ].join(""),
    );
    host.seedSession({
      id: "sess-html-links",
      project_id: "proj-continue",
      title: "HTML 链接与多方式打开",
      status: "completed",
    });
    host.appendEvent("sess-html-links", {
      kind: "user",
      request_id: "req-html-1",
      text: "生成一个 HTML 卡片文件",
    });
    host.appendEvent("sess-html-links", {
      kind: "text",
      text: "已写入文件 `design/hero-card.html`，可点击预览或右键选择打开方式。",
    });
    await host.install(page);

    await page.goto("/");
    await page.getByText("HTML 链接与多方式打开").first().click();

    // Referenced `.html` files stay clean inline links without scaled thumbnail cards.
    await expect(page.locator(".canvas-file-card")).toHaveCount(0);

    const htmlChip = page.getByRole("button", {
      name: "打开 HTML，右键选择打开方式",
    });
    await expect(htmlChip).toBeVisible();

    // Left-clicking `.html` opens the built-in HTML preview tab directly.
    await htmlChip.click();
    await expect(
      page.locator(".workspace-file-location", {
        hasText: "design/hero-card.html",
      }),
    ).toBeVisible();
    // Built-in preview topbar offers a one-click jump to Design Canvas.
    await expect(
      page.getByRole("button", { name: "在设计画布中打开" }),
    ).toBeVisible();

    // Right-clicking `.html` reveals the full multi-opener context menu.
    await htmlChip.click({ button: "right" });
    await expect(
      page.getByRole("menuitem", { name: "在内置新标签页中打开" }),
    ).toBeVisible();
    await expect(
      page.getByRole("menuitem", { name: "在设计画布中打开" }),
    ).toBeVisible();
    await expect(
      page.getByRole("menuitem", { name: "在系统浏览器中打开" }),
    ).toBeVisible();
    await expect(
      page.getByRole("menuitem", { name: "查看源码" }),
    ).toBeVisible();

    // Choosing "在设计画布中打开" mounts the right-hand Design Canvas tab.
    await page.getByRole("menuitem", { name: "在设计画布中打开" }).click();
    await expect(page.locator("iframe.design-artboard-iframe")).toHaveCount(1);
    await expect(
      page.getByRole("button", { name: "在浏览器中打开" }).first(),
    ).toBeVisible();

    // Switching to another tab then left-clicking the same `.html` link focuses
    // the already-open Design Canvas tab instead of opening a duplicate preview.
    await htmlChip.click({ button: "right" });
    await page.getByRole("menuitem", { name: "查看源码" }).click();
    await expect(page.locator("iframe.design-artboard-iframe")).toBeHidden();
    await htmlChip.click();
    await expect(page.locator("iframe.design-artboard-iframe")).toBeVisible();
  });

  test("applies manifest tokens over author :root rules, keeps ColorField focused during edits, and resizes artboards cleanly across iframes", async ({
    page,
  }) => {
    const host = new MockWorkbenchHost();
    host.fileContents.set(
      "design/override.canvas.json",
      JSON.stringify({
        version: 1,
        title: "Token Override Demo",
        tokens: { "--accent": "#10b981" },
        artboards: [
          {
            id: "a",
            title: "Board A",
            src: "./a.html",
            width: 480,
            height: 320,
          },
          {
            id: "b",
            title: "Board B",
            html: "<!doctype html><html><body style='margin:0;padding:16px'>B</body></html>",
            width: 420,
            height: 320,
          },
        ],
      }),
    );
    host.fileContents.set(
      "design/a.html",
      [
        "<!doctype html><html><head>",
        "<style>:root{--accent:#d97757;}body{margin:0;padding:24px;}button{background:var(--accent);color:#fff;border:0;padding:10px 18px;}</style>",
        '</head><body><button id="cta">Go</button></body></html>',
      ].join(""),
    );
    host.seedSession({
      id: "sess-tokens",
      project_id: "proj-continue",
      title: "Token 覆盖与拖拽测试",
      status: "completed",
    });
    host.appendEvent("sess-tokens", {
      kind: "text",
      text: "打开 `design/override.canvas.json` 查看效果。",
    });
    await host.install(page);

    await page.goto("/");
    await page.getByText("Token 覆盖与拖拽测试").first().click();
    await page
      .getByRole("button", { name: "在设计画布中打开，右键查看更多操作" })
      .click();

    const frameA = page
      .locator("iframe.design-artboard-iframe")
      .first()
      .contentFrame();
    const cta = frameA.locator("#cta");
    await expect(cta).toBeVisible();
    // Manifest token #10b981 (rgb(16, 185, 129)) must win over author :root #d97757.
    await expect(cta).toHaveCSS("background-color", "rgb(16, 185, 129)");

    // Open Token Studio and backspace inside ColorField without losing focus or unmounting.
    await page.getByRole("button", { name: "Design Token 实时调参" }).click();
    const hexInput = page
      .locator('.design-token-row input[type="text"]')
      .first();
    await hexInput.click();
    await page.keyboard.press("Backspace");
    await expect(hexInput).toBeFocused();
    await hexInput.fill("#3b82f6");
    await expect(cta).toHaveCSS("background-color", "rgb(59, 130, 246)");

    // Close drawer, then drag the resize handle across the adjacent iframe and release cleanly.
    await page.getByRole("button", { name: "关闭侧栏" }).click();
    const handle = page.locator(
      '.design-artboard-card[data-artboard-id="a"] .design-artboard-resize-handle',
    );
    const dimLabel = page.locator(
      '.design-artboard-card[data-artboard-id="a"] .design-artboard-dim',
    );
    await expect(dimLabel).toHaveText("480 × 320");
    const hBox = await handle.boundingBox();
    expect(hBox).not.toBeNull();
    await page.mouse.move(
      hBox!.x + hBox!.width / 2,
      hBox!.y + hBox!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      hBox!.x + hBox!.width / 2 + 80,
      hBox!.y + hBox!.height / 2,
      { steps: 4 },
    );
    await page.mouse.up();
    const resizedText = await dimLabel.textContent();
    const resizedWidth = Number(resizedText?.split("×")[0]?.trim() ?? "0");
    expect(resizedWidth).toBeGreaterThan(500);
    // Moving mouse after mouseup must NOT keep resizing (drag cleanly terminated).
    await page.mouse.move(hBox!.x + 240, hBox!.y + hBox!.height / 2);
    await expect(dimLabel).toHaveText(resizedText!);
  });

  test("renders inline deliverable preview cards for *.canvas.json with ?query/#hash artboards, collapses earlier turns, and opens right-hand canvas", async ({
    page,
  }) => {
    const host = new MockWorkbenchHost();
    host.fileContents.set(
      "design/app.canvas.json",
      JSON.stringify({
        version: 1,
        title: "Multi-View SPA Prototype",
        artboards: [
          {
            id: "dashboard-light",
            title: "Dashboard",
            src: "./app/index.html?view=dashboard&theme=light",
            width: 1280,
            height: 800,
            theme: "light",
          },
          {
            id: "providers-dark",
            title: "Providers",
            src: "./app/index.html?view=providers&theme=dark#list",
            width: 1280,
            height: 800,
            theme: "dark",
          },
        ],
      }),
    );
    host.fileContents.set(
      "design/app/index.html",
      [
        "<!doctype html><html><body style='margin:0;padding:24px;font-family:sans-serif;'>",
        "<h1 id='view-title'>Loading</h1>",
        "<script>",
        "const params = new URLSearchParams(window.location.search || (window.continuePreview && window.continuePreview.search) || '');",
        "const view = params.get('view') || 'unknown';",
        "const hash = window.location.hash || (window.continuePreview && window.continuePreview.hash) || '';",
        "document.getElementById('view-title').textContent = 'View: ' + view + hash;",
        "</script></body></html>",
      ].join(""),
    );

    host.seedSession({
      id: "sess-spa-canvas",
      project_id: "proj-continue",
      title: "多视图原型预览测试",
      status: "completed",
    });
    host.appendEvent("sess-spa-canvas", {
      kind: "user",
      request_id: "req-spa-1",
      text: "先出一版多页面原型",
    });
    host.appendEvent("sess-spa-canvas", {
      kind: "text",
      text: "第一版已生成 `design/app.canvas.json`。",
    });
    host.appendEvent("sess-spa-canvas", {
      kind: "user",
      request_id: "req-spa-2",
      text: "补上 Providers 视图",
    });
    host.appendEvent("sess-spa-canvas", {
      kind: "text",
      text: "已更新 `design/app.canvas.json`，支持 Dashboard 与 Providers 视图。",
    });
    await host.install(page);

    await page.goto("/");
    await page.getByText("多视图原型预览测试").first().click();

    const cards = page.locator(".canvas-deliverable-card");
    await expect(cards).toHaveCount(2);

    // Earlier turn card stays auto-collapsed; latest turn card renders live inline preview.
    await expect(cards.nth(0)).toHaveClass(/is-collapsed/);
    await expect(
      cards.nth(0).locator("iframe.canvas-deliverable-iframe"),
    ).toHaveCount(0);
    await expect(cards.nth(1)).toHaveClass(/is-expanded/);

    const inlineIframe = cards
      .nth(1)
      .locator("iframe.canvas-deliverable-iframe");
    await expect(inlineIframe).toHaveCount(1);
    await expect(inlineIframe.contentFrame().locator("#view-title")).toHaveText(
      "View: dashboard",
    );

    // Switch artboard inline -> updates view & hash without leaving conversation.
    await cards.nth(1).getByRole("tab", { name: "Providers" }).click();
    await expect(inlineIframe.contentFrame().locator("#view-title")).toHaveText(
      "View: providers#list",
    );

    // Click Open in Canvas -> opens right-hand Design Canvas with both ?query artboards loaded.
    await cards.nth(1).getByRole("button", { name: "在画布中打开" }).click();
    const rightIframes = page.locator("iframe.design-artboard-iframe");
    await expect(rightIframes).toHaveCount(2);
    await expect(
      rightIframes.nth(0).contentFrame().locator("#view-title"),
    ).toHaveText("View: dashboard");
    await expect(
      rightIframes.nth(1).contentFrame().locator("#view-title"),
    ).toHaveText("View: providers#list");
  });
});
