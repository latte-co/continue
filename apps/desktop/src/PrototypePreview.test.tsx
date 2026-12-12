// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { annotationRange } from "./annotations";
import { MessageActionsProvider, MessageContent } from "./MessageContent";
import { CANVAS_CHANNEL, CANVAS_PROTOCOL_VERSION } from "./prototypeSandbox";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauriMocks.invoke,
}));

beforeEach(() => {
  tauriMocks.invoke.mockReset();
  vi.useFakeTimers();
});

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.useRealTimers();
  cleanup();
});

describe("PrototypePreview in MessageContent", () => {
  it("renders sandboxed iframe for ```prototype fences and switches to source view without altering textContent offsets", () => {
    const openInlineCanvas = vi.fn();
    const stageDesignTask = vi.fn();
    const markdown = [
      "Before preview text.",
      "",
      "```prototype",
      "<!doctype html><html><head><title>Pricing Card</title></head><body><button>Upgrade</button></body></html>",
      "```",
      "",
      "After preview anchor phrase.",
    ].join("\n");

    const { container } = render(
      <MessageActionsProvider value={{ openInlineCanvas, stageDesignTask }}>
        <MessageContent text={markdown} />
      </MessageActionsProvider>,
    );

    act(() => {
      vi.advanceTimersByTime(350);
    });

    const iframe = container.querySelector(
      "iframe.prototype-iframe",
    ) as HTMLIFrameElement | null;
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe!.getAttribute("referrerpolicy")).toBe("no-referrer");

    // Capture AnnotationUI offset before toggling Preview <-> Code.
    const anchor = "After preview anchor phrase.";
    const beforeStart = (container.textContent ?? "").indexOf(anchor);
    expect(beforeStart).toBeGreaterThan(0);
    const beforeRange = annotationRange(container, {
      id: "a1",
      quote: anchor,
      comment: "note",
      source: {
        message: 1,
        start: beforeStart,
        end: beforeStart + anchor.length,
      },
    });
    expect(beforeRange).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "源码" }));
    expect(container.querySelector("iframe.prototype-iframe")).toBeNull();
    expect((container.textContent ?? "").indexOf(anchor)).toBe(beforeStart);

    fireEvent.click(screen.getByRole("button", { name: "预览" }));
    expect((container.textContent ?? "").indexOf(anchor)).toBe(beforeStart);

    // Promote to right-hand Design Canvas.
    fireEvent.click(screen.getByRole("button", { name: "在右侧画布中打开" }));
    expect(openInlineCanvas).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "html",
        title: "Pricing Card",
      }),
    );
  });

  it("supports ```html preview meta flag and opt-in preview on plain ```html fences", () => {
    const previewFlagged =
      "```html preview\n<title>Flagged</title><div>Hi</div>\n```";
    const { container, unmount } = render(
      <MessageActionsProvider value={{}}>
        <MessageContent text={previewFlagged} />
      </MessageActionsProvider>,
    );
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(container.querySelector("iframe.prototype-iframe")).not.toBeNull();
    unmount();

    const plainHtml = "```html\n<div>Plain snippet</div>\n```";
    const plain = render(
      <MessageActionsProvider value={{}}>
        <MessageContent text={plainHtml} />
      </MessageActionsProvider>,
    );
    expect(plain.container.querySelector("iframe.prototype-iframe")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "预览" }));
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(
      plain.container.querySelector("iframe.prototype-iframe"),
    ).not.toBeNull();
  });

  it("renders ```canvas multi-artboard inline switcher and handles nonce-authenticated decision messages", () => {
    const stageDesignTask = vi.fn();
    const canvasFence = [
      "```canvas",
      JSON.stringify({
        version: 1,
        title: "Login Variants",
        artboards: [
          { id: "a", title: "Variant A", html: "<div>Variant A</div>" },
          { id: "b", title: "Variant B", html: "<div>Variant B</div>" },
        ],
      }),
      "```",
    ].join("\n");

    const { container } = render(
      <MessageActionsProvider value={{ stageDesignTask }}>
        <MessageContent text={canvasFence} />
      </MessageActionsProvider>,
    );
    act(() => {
      vi.advanceTimersByTime(350);
    });

    const boardTabs = screen.getAllByRole("tab");
    expect(boardTabs).toHaveLength(2);
    expect(boardTabs[0].getAttribute("aria-selected")).toBe("true");
    fireEvent.click(boardTabs[1]);
    expect(boardTabs[1].getAttribute("aria-selected")).toBe("true");

    // Extract injected nonce from srcDoc so we can verify nonce-checked postMessage handling.
    const iframe = container.querySelector(
      "iframe.prototype-iframe",
    ) as HTMLIFrameElement;
    const srcDoc = iframe.getAttribute("srcdoc") ?? "";
    const nonceMatch = srcDoc.match(/var NONCE="([^"]+)"/);
    expect(nonceMatch).not.toBeNull();
    const nonce = nonceMatch![1];

    // Forged message with wrong nonce must be ignored.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          data: {
            channel: CANVAS_CHANNEL,
            version: CANVAS_PROTOCOL_VERSION,
            nonce: "forged",
            type: "decision",
            text: "Ignored",
          },
        }),
      );
    });
    expect(stageDesignTask).not.toHaveBeenCalled();

    // Valid nonce + matching source stages decision into the composer.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          data: {
            channel: CANVAS_CHANNEL,
            version: CANVAS_PROTOCOL_VERSION,
            nonce,
            type: "decision",
            text: "Use Variant B for production",
          },
        }),
      );
    });
    expect(stageDesignTask).toHaveBeenCalledWith(
      "Use Variant B for production",
    );
  });

  it("offers multi-option chooser on .html chips (canvas/browser/source) and opens *.canvas.json directly in Design Canvas", () => {
    const openCanvasFile = vi.fn();
    const openFile = vi.fn();
    tauriMocks.invoke.mockResolvedValue(null);
    render(
      <MessageActionsProvider
        value={{
          openCanvasFile,
          openFile,
          localHost: true,
          projectRoot: "/repo",
        }}
      >
        <MessageContent text="已生成 `design/dashboard.html` 与 `design/flow.canvas.json`。" />
      </MessageActionsProvider>,
    );

    // Clicking `.html` opens the chooser menu with Canvas, System Browser, and Source options.
    const htmlChip = screen.getByRole("button", {
      name: "点击选择打开方式（画布、预览、浏览器或源码）",
    });
    fireEvent.click(htmlChip);
    expect(screen.getByRole("menuitem", { name: "使用画布打开" })).toBeTruthy();
    expect(
      screen.getByRole("menuitem", { name: "在系统浏览器中打开" }),
    ).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "查看源码" })).toBeTruthy();

    fireEvent.click(screen.getByRole("menuitem", { name: "使用画布打开" }));
    expect(openCanvasFile).toHaveBeenCalledWith("design/dashboard.html");

    // Re-open menu and choose "在系统浏览器中打开".
    fireEvent.click(htmlChip);
    fireEvent.click(
      screen.getByRole("menuitem", { name: "在系统浏览器中打开" }),
    );
    expect(tauriMocks.invoke).toHaveBeenCalledWith("open_path", {
      path: "/repo/design/dashboard.html",
    });

    // Re-open menu and choose "查看源码".
    fireEvent.click(htmlChip);
    fireEvent.click(screen.getByRole("menuitem", { name: "查看源码" }));
    expect(openFile).toHaveBeenCalledWith("design/dashboard.html");

    // `*.canvas.json` still opens directly in Design Canvas on left-click, with source on context menu.
    const canvasChip = screen.getByRole("button", {
      name: "在设计画布中打开，右键查看更多操作",
    });
    fireEvent.click(canvasChip);
    expect(openCanvasFile).toHaveBeenCalledWith("design/flow.canvas.json");

    fireEvent.contextMenu(canvasChip);
    fireEvent.click(screen.getByRole("menuitem", { name: "查看源码" }));
    expect(openFile).toHaveBeenCalledWith("design/flow.canvas.json");
  });

  it("renders scaled thumbnail preview cards for referenced .html and *.canvas.json files without shifting textContent", async () => {
    vi.useRealTimers();
    const openCanvasFile = vi.fn();
    const openFile = vi.fn();
    tauriMocks.invoke.mockResolvedValue(null);
    const htmlSource =
      "<!doctype html><html><head><title>Hero Card</title></head><body><h1>Hello</h1></body></html>";
    const manifestSource = JSON.stringify({
      version: 1,
      title: "Flow Deck",
      artboards: [
        { id: "a", title: "Step A", html: "<div>A</div>" },
        { id: "b", title: "Step B", html: "<div>B</div>" },
      ],
    });
    const readProjectFile = vi.fn(async (path: string) => {
      const encoder = new TextEncoder();
      if (path === "design/hero.html") {
        const bytes = encoder.encode(htmlSource);
        return {
          bytes,
          mime: "text/html",
          size: bytes.length,
          truncated: false,
        };
      }
      if (path === "design/flow.canvas.json") {
        const bytes = encoder.encode(manifestSource);
        return {
          bytes,
          mime: "application/json",
          size: bytes.length,
          truncated: false,
        };
      }
      throw new Error("not found");
    });

    const markdown =
      "已生成 `design/hero.html`、`design/flow.canvas.json` 与不存在的 `design/missing.html`。";

    const baseline = render(
      <MessageActionsProvider value={{ openCanvasFile, openFile }}>
        <MessageContent text={markdown} />
      </MessageActionsProvider>,
    );
    const baselineText = baseline.container.textContent;
    baseline.unmount();

    const view = render(
      <MessageActionsProvider
        value={{
          openCanvasFile,
          openFile,
          readProjectFile,
          localHost: true,
          projectRoot: "/repo",
        }}
      >
        <MessageContent text={markdown} />
      </MessageActionsProvider>,
    );

    await waitFor(() => {
      expect(view.container.querySelectorAll(".canvas-file-card")).toHaveLength(
        2,
      );
      expect(
        view.container.querySelectorAll("iframe.canvas-file-card-iframe"),
      ).toHaveLength(2);
    });
    // Zero extra light-DOM text nodes: AnnotationUI textContent offsets stay identical.
    expect(view.container.textContent).toBe(baselineText);

    fireEvent.click(
      screen.getByRole("button", { name: "使用画布打开 design/hero.html" }),
    );
    expect(openCanvasFile).toHaveBeenCalledWith("design/hero.html");

    fireEvent.click(
      screen.getByRole("button", { name: "在浏览器中打开 design/hero.html" }),
    );
    expect(tauriMocks.invoke).toHaveBeenCalledWith("open_path", {
      path: "/repo/design/hero.html",
    });

    fireEvent.click(
      screen.getByRole("button", { name: "打开源码 design/flow.canvas.json" }),
    );
    expect(openFile).toHaveBeenCalledWith("design/flow.canvas.json");
  });

  it("keeps incomplete streaming prototypes unmounted even after long pauses until closing tags arrive", () => {
    const partialMarkdown = [
      "```prototype",
      "<!doctype html><html><body><button>Hi</button><script>const n = ",
      "```",
    ].join("\n");
    const { container, rerender } = render(
      <MessageActionsProvider value={{}}>
        <MessageContent text={partialMarkdown} />
      </MessageActionsProvider>,
    );

    // Even after advancing well beyond the old 280ms timer, an unclosed <script> must stay in loading state.
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.querySelector("iframe.prototype-iframe")).toBeNull();
    expect(container.querySelector(".diagram-board-loading")).not.toBeNull();

    // Once the closing tags arrive, the iframe mounts cleanly.
    const completedMarkdown = [
      "```prototype",
      "<!doctype html><html><body><button>Hi</button><script>const n = 1;</script></body></html>",
      "```",
    ].join("\n");
    rerender(
      <MessageActionsProvider value={{}}>
        <MessageContent text={completedMarkdown} />
      </MessageActionsProvider>,
    );
    expect(container.querySelector("iframe.prototype-iframe")).not.toBeNull();
  });

  it("mounts via Tauri continue-sandbox:// protocol when running inside desktop WebView and releases on unmount", async () => {
    vi.useRealTimers();
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    tauriMocks.invoke.mockImplementation(
      async (cmd: string, args?: { id?: string }) => {
        if (cmd === "prototype_sandbox_register") {
          return {
            id: "11111111-2222-4333-8444-555555555555",
            url: "continue-sandbox://localhost/11111111-2222-4333-8444-555555555555",
          };
        }
        if (cmd === "prototype_sandbox_release") {
          return args?.id ?? null;
        }
        return null;
      },
    );

    const { container, unmount } = render(
      <MessageActionsProvider value={{}}>
        <MessageContent
          text={
            "```prototype\n<!doctype html><html><body><p>Desktop</p></body></html>\n```"
          }
        />
      </MessageActionsProvider>,
    );

    await waitFor(() => {
      const iframe = container.querySelector(
        "iframe.prototype-iframe",
      ) as HTMLIFrameElement | null;
      expect(iframe).not.toBeNull();
      expect(iframe!.getAttribute("src")).toBe(
        "continue-sandbox://localhost/11111111-2222-4333-8444-555555555555",
      );
      expect(iframe!.getAttribute("srcdoc")).toBeNull();
    });
    expect(tauriMocks.invoke).toHaveBeenCalledWith(
      "prototype_sandbox_register",
      expect.objectContaining({
        html: expect.stringContaining("<p>Desktop</p>"),
      }),
    );

    unmount();
    await waitFor(() => {
      expect(tauriMocks.invoke).toHaveBeenCalledWith(
        "prototype_sandbox_release",
        { id: "11111111-2222-4333-8444-555555555555" },
      );
    });
  });
});
