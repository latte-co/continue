// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LinkHandling } from "./LinkHandling";
import { MessageActionsProvider } from "./MessageContent";
import { UserMessage } from "./UserMessage";
import { forwardedQuotePrompt } from "./annotations";
import {
  buildCanvasTaskMessage,
  formatCanvasTaskPrompt,
  type CanvasTaskPayload,
} from "./designSystemDoc";
import { legacyReferenceMarker, referencePrompt } from "./referenceMessage";
import { readWorkspace } from "./workspaceState";
const mocks = vi.hoisted(() => ({ copyText: vi.fn(), load: vi.fn() }));
vi.mock("./clipboard", () => ({ copyText: mocks.copyText }));
vi.mock("./sourceLoader", () => ({ loadSource: mocks.load }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("uses the persisted timestamp and copies the exact original message", async () => {
  mocks.copyText.mockResolvedValue(undefined);
  const at = Date.parse("2026-09-30T09:35:00Z");
  const text = "第一行\n第二行  ";
  const view = render(<UserMessage text={text} at={at} />);
  const time = view.container.querySelector("time")!;
  expect(time.dateTime).toBe("2026-09-30T09:35:00.000Z");
  expect(time.textContent).toMatch(/ \d{2}:35$/);
  expect(time.textContent).not.toContain("星期");
  expect(time.title).toContain("2026");
  fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "已复制" })).toBeTruthy(),
  );
  expect(mocks.copyText).toHaveBeenCalledWith(text);
});

it("reports copy failure and does not show a success indicator", async () => {
  mocks.copyText.mockRejectedValue(new Error("Clipboard unavailable"));
  render(<UserMessage text="继续" at={Date.now()} />);
  fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Clipboard unavailable",
  );
  expect(screen.queryByRole("button", { name: "已复制" })).toBeNull();
});

it("keeps copying available without inventing a timestamp for invalid input", () => {
  const view = render(<UserMessage text="继续" at={NaN} />);
  expect(view.container.querySelector("time")).toBeNull();
  expect(screen.getByRole("button", { name: "复制消息" })).toBeTruthy();
});

it("shows persisted legacy image attachments as thumbnails and keeps paths only in hover hints", async () => {
  URL.createObjectURL = vi.fn(() => "blob:image");
  URL.revokeObjectURL = vi.fn();
  mocks.load.mockResolvedValue({
    bytes: new Uint8Array([137, 80, 78, 71]),
    mime: "image/png",
    size: 4,
    truncated: false,
  });
  mocks.copyText.mockResolvedValue(undefined);
  const path = "/remote/cache/image.png";
  const text = `怎么看这张图？${legacyReferenceMarker}${JSON.stringify([{ name: "image.png", path, type: "file", kind: "image", mime_type: "image/png" }], null, 2)}`;
  const view = render(
    <UserMessage
      text={text}
      at={Date.now()}
      hostId="ssh"
      projectId="p"
      sessionId="s"
      connected
    />,
  );
  await screen.findByRole("img", { name: "image.png" });
  expect(screen.getByRole("button", { name: "预览图片 image.png" }).title).toBe(
    path,
  );
  expect(view.container.textContent).toContain("怎么看这张图？");
  expect(view.container.textContent).not.toContain(path);
  expect(view.container.textContent).not.toContain("mime_type");
  expect(mocks.load).toHaveBeenCalledWith(
    "ssh",
    "p",
    "s",
    path,
    expect.any(Function),
  );
  fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
  await waitFor(() => expect(mocks.copyText).toHaveBeenCalledWith(text));
});

it("renders Markdown links as compact globe pills, preserves soft line breaks, opens via LinkHandling, and copies raw text", async () => {
  mocks.copyText.mockResolvedValue(undefined);
  const urlA =
    "https://seed.bytedance.net/evaluation/arena/5e9pwrtkqs6acf5f5b?evaluation_task_sid=fw9m9yatxf6b0d7273&tab=evaluation_task&task_tab=instance_detail";
  const urlB =
    "https://seed.bytedance.net/evaluation/arena/5e9pwrtkqs6acf5f5b?evaluation_task_sid=u913teqdm6b0d70b7&tab=evaluation_task&task_tab=instance_detail";
  const text = `carbon: [${urlA}](${urlA})\n对照6.2-astra: [${urlB}](${urlB})\n\n但为什么两个模型表现不一样呢？ astra 你也看看`;
  const workspaceId = "user-msg-link-test";
  const view = render(
    <LinkHandling workspaceId={workspaceId}>
      <UserMessage text={text} at={Date.now()} />
    </LinkHandling>,
  );

  const bubble = view.container.querySelector(".user-message")!;
  expect(bubble.classList.contains("user-message-markdown")).toBe(true);
  const links = view.container.querySelectorAll<HTMLAnchorElement>(
    "a.user-message-link",
  );
  expect(links).toHaveLength(2);
  expect(links[0].getAttribute("href")).toBe(urlA);
  expect(links[0].querySelector("svg")).toBeTruthy();
  expect(links[0].querySelector(".user-message-link-label")?.textContent).toBe(
    urlA,
  );
  expect(links[1].getAttribute("href")).toBe(urlB);
  // Raw `[url](url)` brackets must not leak into rendered text
  expect(bubble.textContent).not.toContain(`](${urlA})`);
  // Single newline between `carbon:` and `对照6.2-astra:` becomes `<br>`
  expect(bubble.querySelectorAll("br")).toHaveLength(1);

  fireEvent.click(links[0]);
  expect(readWorkspace(workspaceId).tabs).toMatchObject([
    {
      kind: "browser",
      url: urlA,
    },
  ]);

  fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
  await waitFor(() => expect(mocks.copyText).toHaveBeenCalledWith(text));
});

it("renders bare URLs adjacent to Chinese punctuation and lightweight Markdown while keeping plain text unwrapped", () => {
  const plainView = render(<UserMessage text={"普通纯文本\n第二行"} at={1} />);
  const plainBubble = plainView.container.querySelector(".user-message")!;
  expect(plainBubble.classList.contains("user-message-markdown")).toBe(false);
  cleanup();

  const wikiUrl = "https://en.wikipedia.org/wiki/Rust_(programming_language)";
  const richText = [
    `链接：https://example.com/arena?id=42，请参考 (${wikiUrl})。`,
    "",
    "1. 检查 **重点逻辑** 与 `config.toml`",
    "```ts",
    "const x = 1;",
    "```",
  ].join("\n");
  const view = render(<UserMessage text={richText} at={2} />);
  const links = view.container.querySelectorAll<HTMLAnchorElement>(
    "a.user-message-link",
  );
  expect(links).toHaveLength(2);
  expect(links[0].getAttribute("href")).toBe("https://example.com/arena?id=42");
  expect(links[1].getAttribute("href")).toBe(wikiUrl);
  expect(view.container.textContent).toContain("，请参考 (");
  expect(view.container.querySelector("strong")?.textContent).toBe("重点逻辑");
  expect(view.container.querySelector("ol li")).toBeTruthy();
  const codeBlock = view.container.querySelector<HTMLElement>(
    "pre.user-message-codeblock",
  );
  expect(codeBlock?.dataset.language).toBe("ts");
  expect(codeBlock?.textContent).toBe("const x = 1;");
});

it("renders @ file and directory references inline inside the user message bubble while keeping uploaded images in attachments", async () => {
  const openFile = vi.fn();
  const prefix = "\n现在需要对 gemini genai stream 协议的实现与 ";
  const suffix = " 做一轮真实的测试。";
  const prompt = referencePrompt(`${prefix}${suffix}`, [
    {
      name: "game-policy-bench",
      path: "game-policy-bench",
      directory: true,
      inlineOffset: 0,
    },
    {
      name: "app.ts",
      path: "src/app.ts",
      directory: false,
      inlineOffset: prefix.length,
    },
  ]);

  const view = render(
    <MessageActionsProvider value={{ openFile }}>
      <UserMessage text={prompt} at={Date.now()} />
    </MessageActionsProvider>,
  );

  expect(view.container.querySelector(".user-message-attachments")).toBeNull();
  const bubble = view.container.querySelector(".user-message")!;
  const chips = bubble.querySelectorAll<HTMLElement>(".user-inline-reference");
  expect(chips).toHaveLength(2);
  expect(chips[0].textContent).toBe("game-policy-bench");
  expect(chips[1].textContent).toBe("app.ts");
  expect(bubble.querySelectorAll("br")).toHaveLength(1);
  expect(bubble.textContent).toBe(
    "game-policy-bench\n现在需要对 gemini genai stream 协议的实现与 app.ts 做一轮真实的测试。",
  );

  fireEvent.click(chips[1]);
  expect(openFile).toHaveBeenCalledWith("src/app.ts");
  cleanup();

  URL.createObjectURL = vi.fn(() => "blob:shot");
  URL.revokeObjectURL = vi.fn();
  mocks.load.mockResolvedValue({
    bytes: new Uint8Array([137, 80, 78, 71]),
    mime: "image/png",
    size: 4,
    truncated: false,
  });
  const mixedPrompt = referencePrompt("请对比  和截图", [
    {
      name: "shot.png",
      path: "/host/cache/shot.png",
      directory: false,
      attachmentKind: "image",
      mimeType: "image/png",
    },
    {
      name: "config.ts",
      path: "src/config.ts",
      directory: false,
      inlineOffset: 4,
    },
  ]);
  const mixedView = render(
    <UserMessage
      text={mixedPrompt}
      at={Date.now()}
      hostId="local"
      projectId="p"
      sessionId="s"
      connected
    />,
  );
  await screen.findByRole("img", { name: "shot.png" });
  expect(
    mixedView.container.querySelector(".user-message-attachments"),
  ).toBeTruthy();
  expect(
    mixedView.container
      .querySelector(".user-message")
      ?.querySelectorAll(".user-inline-reference"),
  ).toHaveLength(1);
});

it("collapses forwarded quotes from side chat and main chat into an annotation-style origin chip", async () => {
  const longQuote =
    "上轮的同一行冒号反例已修复；还剩 1 个 Must fix。\n\n准入建议: Request changes。";
  const mainMessage = forwardedQuotePrompt(
    `${longQuote
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n")}\n\n继续修复`,
    { count: 1, placement: "leading" },
  );

  const mainView = render(
    <UserMessage text={mainMessage} at={1} quoteSource="side" />,
  );
  expect(mainView.container.querySelector(".user-message")?.textContent).toBe(
    "继续修复",
  );
  expect(mainView.container.querySelector("blockquote")).toBeNull();

  const sideChip = screen.getByRole("button", { name: "来自任务分支" });
  fireEvent.click(sideChip);
  const sideDialog = await screen.findByRole("dialog", {
    name: "来自任务分支的引用",
  });
  expect(sideDialog.textContent).toContain("上轮的同一行冒号反例已修复");
  fireEvent.keyDown(sideDialog, { key: "Escape" });
  expect(
    screen.queryByRole("dialog", { name: "来自任务分支的引用" }),
  ).toBeNull();
  cleanup();

  const sideMessage = forwardedQuotePrompt(
    "> 第一处主对话上下文\n\n> 第二处主对话上下文\n\n为什么这里会触发超时？",
    { count: 2, placement: "leading" },
  );
  const sideView = render(
    <UserMessage text={sideMessage} at={2} quoteSource="main" />,
  );
  expect(sideView.container.querySelector(".user-message")?.textContent).toBe(
    "为什么这里会触发超时？",
  );
  const mainChip = screen.getByRole("button", { name: "来自主任务 · 2 条" });
  fireEvent.click(mainChip);
  const mainDialog = await screen.findByRole("dialog", {
    name: "来自主任务的引用",
  });
  expect(
    Array.from(
      mainDialog.querySelectorAll(".annotation-eyebrow .annotation-index"),
    ).map((node) => node.textContent),
  ).toEqual(["1", "2"]);
  expect(mainDialog.textContent).toContain("第一处主对话上下文");
  expect(mainDialog.textContent).toContain("第二处主对话上下文");
  cleanup();

  // Handwritten Markdown blockquotes in Main Chat or Side Chat render as normal Markdown, never labelled as forwarded
  const handwritten = render(
    <UserMessage
      text={"> Error: ECONNRESET\n\n为什么这段手写引用报错？"}
      at={3}
      quoteSource="side"
    />,
  );
  expect(screen.queryByRole("button", { name: /来自任务分支/ })).toBeNull();
  expect(
    handwritten.container.querySelector("blockquote")?.textContent,
  ).toContain("Error: ECONNRESET");
});

it("renders inline quote chips inside user message prose and reveals full text on hover", async () => {
  const fullQuote =
    "改动保持在工作区未提交，\n是否需要我继续提交、推送并开 PR？";
  const text = referencePrompt("关于  直接提交", [
    {
      path: "quote://q1",
      name: "改动保持在工作区未提交， 是否需要我继续提交、推送并开 PR？",
      directory: false,
      inlineOffset: 3,
      quoteRef: { text: fullQuote },
    },
  ]);

  const view = render(<UserMessage text={text} at={10} />);
  const bubble = view.container.querySelector(".user-message");
  expect(bubble?.textContent).toContain("关于");
  expect(bubble?.textContent).toContain("直接提交");
  expect(bubble?.textContent).not.toContain("continue-inline-quotes");

  const chip = view.container.querySelector<HTMLElement>(
    ".composer-inline-reference--quote.user-inline-reference",
  );
  expect(chip).toBeTruthy();
  expect(chip?.querySelector(".composer-inline-quote-icon")).toBeNull();
  expect(chip?.textContent).toContain("改动保持在工作区未提交");

  fireEvent.mouseEnter(chip!);
  const tooltip = await screen.findByRole("tooltip");
  expect(tooltip.textContent).toContain(fullQuote);
  expect(tooltip.textContent).toContain("点击查看全文");
  fireEvent.mouseLeave(chip!);
  expect(screen.queryByRole("tooltip")).toBeNull();
});

it("keeps image-extension inline quotes as inline quote chips instead of image attachments", () => {
  const quoteText = "预览 demo.png";
  const text = referencePrompt("请核对  说明", [
    {
      path: "quote://img-ext",
      name: quoteText,
      directory: false,
      inlineOffset: 4,
      quoteRef: { text: quoteText },
    },
  ]);

  const view = render(
    <UserMessage
      text={text}
      at={11}
      hostId="ssh"
      projectId="p"
      sessionId="s"
      connected
    />,
  );

  expect(view.container.querySelector(".user-message-attachments")).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
  expect(mocks.load).not.toHaveBeenCalled();

  const chip = view.container.querySelector<HTMLButtonElement>(
    "button.composer-inline-reference--quote.user-inline-reference",
  );
  expect(chip).toBeTruthy();
  expect(chip?.textContent).toContain(quoteText);
});

it("opens a scrollable full-quote dialog when clicking a long inline quote chip", async () => {
  mocks.copyText.mockResolvedValue(undefined);
  const longQuote = Array.from(
    { length: 20 },
    (_, i) => `第 ${i + 1} 行：完整保留的引用原文内容`,
  ).join("\n");
  const text = referencePrompt("请逐行核对 ", [
    {
      path: "quote://long",
      name: "第 1 行：完整保留的引用原文内容",
      directory: false,
      inlineOffset: 6,
      quoteRef: { text: longQuote },
    },
  ]);

  const view = render(<UserMessage text={text} at={12} />);
  const chip = view.container.querySelector<HTMLButtonElement>(
    "button.composer-inline-reference--quote",
  )!;
  expect(chip).toBeTruthy();

  fireEvent.click(chip);
  const dialog = await screen.findByRole("dialog", { name: "引用原文" });
  const body = dialog.querySelector(".quote-detail-body")!;
  expect(body.textContent).toBe(longQuote);
  expect(body.textContent).toContain("第 20 行：完整保留的引用原文内容");

  fireEvent.click(screen.getByRole("button", { name: "复制引用原文" }));
  await waitFor(() => expect(mocks.copyText).toHaveBeenCalledWith(longQuote));

  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "引用原文" })).toBeNull();
});

it("collapses structured and legacy canvas annotation tasks into an expandable chip while keeping full prompt copyable", async () => {
  mocks.copyText.mockResolvedValue(undefined);
  const payload: CanvasTaskPayload = {
    canvasTitle: "Agentic Canvas Demo",
    sourcePath: "design/agentic-canvas-demo.html",
    designDocPath: "DESIGN.md",
    annotations: [
      {
        id: "ann-1",
        artboardId: "board-1",
        artboardTitle: "桌面端总览",
        x: 344,
        y: 353,
        comment: "这里的标注显示的内容太多了，请精简间距",
        element: {
          tag: "div",
          selector: "div.bar-fill",
          text: "Primary bar",
          htmlSnippet: '<div class="bar-fill"></div>',
          rect: { x: 10, y: 20, width: 120, height: 12 },
          styles: {
            fontFamily: "Inter",
            fontSize: "13px",
            fontWeight: "500",
            lineHeight: "18px",
            color: "#e2e2e5",
            backgroundColor: "#d97757",
            borderRadius: "4px",
            padding: "0px",
            border: "0px",
          },
        },
      },
    ],
    tokenOverrides: [
      { name: "--color-accent", original: "#d97757", value: "#38bdf8" },
    ],
    syncDesignDoc: true,
  };

  const wireMessage = buildCanvasTaskMessage("请按画布意见同步修改。", payload);
  const view = render(<UserMessage text={wireMessage} at={10} />);

  // Raw verbose Markdown task block is collapsed out of the chat bubble.
  const bubble = view.container.querySelector(".user-message")!;
  expect(bubble.textContent).toBe("请按画布意见同步修改。");
  expect(bubble.textContent).not.toContain("画布标注修改任务");
  expect(bubble.textContent).not.toContain("continue-canvas-task:v1");

  // Compact annotation-style chip expands to show all annotations and token diffs.
  const chip = screen.getByRole("button", {
    name: "1 条画布标注 · 1 项调参",
  });
  fireEvent.click(chip);
  const dialog = await screen.findByRole("dialog", { name: "画布标注任务" });
  expect(dialog.textContent).toContain("Agentic Canvas Demo");
  expect(dialog.textContent).toContain("design/agentic-canvas-demo.html");
  expect(dialog.textContent).toContain("div.bar-fill");
  expect(dialog.textContent).toContain(
    "这里的标注显示的内容太多了，请精简间距",
  );
  expect(dialog.textContent).toContain("--color-accent");
  expect(dialog.textContent).toContain("#d97757");
  expect(dialog.textContent).toContain("#38bdf8");

  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "画布标注任务" })).toBeNull();

  // Copy action still copies the exact persisted wire prompt.
  fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
  await waitFor(() => expect(mocks.copyText).toHaveBeenCalledWith(wireMessage));
  cleanup();

  // Legacy plain-text canvas task prompts saved before v1 trailer also collapse cleanly.
  const legacyPrompt = formatCanvasTaskPrompt(payload);
  const legacyView = render(<UserMessage text={legacyPrompt} at={11} />);
  expect(legacyView.container.querySelector(".user-message")).toBeNull();
  const legacyChip = screen.getByRole("button", {
    name: "1 条画布标注 · 1 项调参",
  });
  fireEvent.click(legacyChip);
  const legacyDialog = await screen.findByRole("dialog", {
    name: "画布标注任务",
  });
  expect(legacyDialog.textContent).toContain(
    "这里的标注显示的内容太多了，请精简间距",
  );
  expect(legacyDialog.textContent).toContain("--color-accent");
});

it("keeps inline reference chip DOM nodes mounted across parent re-renders without layout thrash", async () => {
  const fullQuote = "worktree 里 Flink 的 4 个改动尚未提交到远端";
  const text = referencePrompt("先提交到远程。 ", [
    {
      path: "quote://stable-chip",
      name: fullQuote,
      directory: false,
      inlineOffset: 7,
      quoteRef: { text: fullQuote },
    },
  ]);

  const view = render(
    <UserMessage
      text={text}
      at={10}
      active
      connected
      onScheduleMessage={() => {}}
    />,
  );
  const chipBefore = view.container.querySelector<HTMLButtonElement>(
    "button.composer-inline-reference--quote.user-inline-reference",
  );
  expect(chipBefore).toBeTruthy();

  fireEvent.click(chipBefore!);
  expect(await screen.findByRole("dialog", { name: "引用原文" })).toBeTruthy();

  // Force UserMessage and its UserMessageMarkdown subtree to re-render with
  // fresh non-content props (mirroring Conversation updates during live turns).
  view.rerender(
    <UserMessage
      text={text}
      at={10}
      active={false}
      connected={false}
      onScheduleMessage={() => {}}
    />,
  );

  const chipAfter = view.container.querySelector<HTMLButtonElement>(
    "button.composer-inline-reference--quote.user-inline-reference",
  );
  expect(chipAfter).toBe(chipBefore);
  expect(screen.getByRole("dialog", { name: "引用原文" })).toBeTruthy();
});
