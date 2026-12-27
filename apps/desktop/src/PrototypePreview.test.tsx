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
  // The nonce assertions below target the srcdoc fallback, not Blob URLs.
  vi.spyOn(URL, "createObjectURL").mockReturnValue("");
  vi.useFakeTimers();
});

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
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

    // Seamless inline preview: no permanent code-block card shell or heading bar.
    expect(
      container.querySelector(".prototype-block.is-seamless"),
    ).not.toBeNull();
    expect(container.querySelector(".code-block.prototype-block")).toBeNull();
    expect(container.querySelector(".code-block-heading")).toBeNull();
    expect(
      container.querySelector(".prototype-floating-actions"),
    ).not.toBeNull();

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
    expect(
      container.querySelector(".code-block.prototype-block.is-source"),
    ).not.toBeNull();
    expect(container.querySelector(".code-block-heading")).not.toBeNull();
    expect((container.textContent ?? "").indexOf(anchor)).toBe(beforeStart);

    fireEvent.click(screen.getByRole("button", { name: "预览" }));
    expect(
      container.querySelector(".prototype-block.is-seamless"),
    ).not.toBeNull();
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

  it("keeps .html as plain file links (left-click built-in preview, right-click multi-opener) without thumbnail cards and opens *.canvas.json in Design Canvas", () => {
    const openHtmlPreview = vi.fn();
    const openCanvasFile = vi.fn();
    const openFile = vi.fn();
    const readProjectFile = vi.fn();
    tauriMocks.invoke.mockResolvedValue(null);
    const { container } = render(
      <MessageActionsProvider
        value={{
          openHtmlPreview,
          openCanvasFile,
          openFile,
          readProjectFile,
          localHost: true,
          projectRoot: "/repo",
        }}
      >
        <MessageContent text="已生成 `design/dashboard.html` 与 `design/flow.canvas.json`。" />
      </MessageActionsProvider>,
    );

    // No auto-generated thumbnail preview cards for referenced files.
    expect(container.querySelector(".canvas-file-previews")).toBeNull();
    expect(container.querySelector(".canvas-file-card")).toBeNull();
    expect(readProjectFile).not.toHaveBeenCalled();

    // Left-clicking `.html` opens the built-in HTML preview directly (reusing tab).
    const htmlChip = screen.getByRole("button", {
      name: "打开 HTML，右键选择打开方式",
    });
    fireEvent.click(htmlChip);
    expect(openHtmlPreview).toHaveBeenCalledWith({
      path: "design/dashboard.html",
      source: "project",
      newTab: false,
    });

    // Cmd/Ctrl+left-click forces a new built-in preview tab.
    fireEvent.click(htmlChip, { metaKey: true });
    expect(openHtmlPreview).toHaveBeenLastCalledWith({
      path: "design/dashboard.html",
      source: "project",
      newTab: true,
    });

    // Right-clicking `.html` reveals Built-in Preview, Design Canvas, System Browser, and Source.
    fireEvent.contextMenu(htmlChip);
    const labels = screen
      .getAllByRole("menuitem")
      .map((item) => item.textContent?.trim());
    expect(labels.slice(0, 4)).toEqual([
      "在内置新标签页中打开",
      "在设计画布中打开",
      "在系统浏览器中打开",
      "查看源码",
    ]);

    fireEvent.click(screen.getByRole("menuitem", { name: "在设计画布中打开" }));
    expect(openCanvasFile).toHaveBeenCalledWith("design/dashboard.html");

    fireEvent.contextMenu(htmlChip);
    fireEvent.click(
      screen.getByRole("menuitem", { name: "在系统浏览器中打开" }),
    );
    expect(tauriMocks.invoke).toHaveBeenCalledWith("open_path", {
      path: "/repo/design/dashboard.html",
    });

    fireEvent.contextMenu(htmlChip);
    fireEvent.click(screen.getByRole("menuitem", { name: "查看源码" }));
    expect(openFile).toHaveBeenCalledWith("design/dashboard.html");

    // `*.canvas.json` opens directly in Design Canvas on left-click, with source on context menu.
    const canvasChip = screen.getByRole("button", {
      name: "在设计画布中打开，右键查看更多操作",
    });
    fireEvent.click(canvasChip);
    expect(openCanvasFile).toHaveBeenCalledWith("design/flow.canvas.json");

    fireEvent.contextMenu(canvasChip);
    fireEvent.click(screen.getByRole("menuitem", { name: "查看源码" }));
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

  it("renders closed prototypes containing tag-like script literals or omitted closing html/body tags", () => {
    const closedWithJsTagStrings = [
      "```prototype",
      "<!doctype html><html><body><div id='app'>Ready</div>",
      "<script>const tpl = '<style>.x{}</style><body'; document.getElementById('app').dataset.ok = tpl.length;</script>",
      "```",
    ].join("\n");
    const { container } = render(
      <MessageActionsProvider value={{}}>
        <MessageContent text={closedWithJsTagStrings} />
      </MessageActionsProvider>,
    );
    expect(container.querySelector("iframe.prototype-iframe")).not.toBeNull();
    expect(container.querySelector(".diagram-board-loading")).toBeNull();
  });

  it("mounts immediately via viewport geometry fallback even when IntersectionObserver does not fire", () => {
    const origObserver = globalThis.IntersectionObserver;
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    class SilentIntersectionObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.IntersectionObserver =
      SilentIntersectionObserver as unknown as typeof IntersectionObserver;
    HTMLElement.prototype.getBoundingClientRect = function () {
      return {
        top: 100,
        bottom: 300,
        left: 0,
        right: 600,
        width: 600,
        height: 200,
        x: 0,
        y: 100,
        toJSON: () => ({}),
      };
    };
    try {
      const { container } = render(
        <MessageActionsProvider value={{}}>
          <MessageContent
            text={
              "```prototype\n<!doctype html><html><body><button>Go</button></body></html>\n```"
            }
          />
        </MessageActionsProvider>,
      );
      expect(container.querySelector("iframe.prototype-iframe")).not.toBeNull();
      expect(container.querySelector(".diagram-board-loading")).toBeNull();
    } finally {
      globalThis.IntersectionObserver = origObserver;
      HTMLElement.prototype.getBoundingClientRect = origGetRect;
    }
  });

  it("live-loads file-backed artboard src with ?query parameters inside inline ```canvas fences", async () => {
    vi.useRealTimers();
    const readProjectFile = vi.fn(async (path: string) => {
      const bytes = new TextEncoder().encode(
        `<!doctype html><html><body><p>Loaded ${path}</p></body></html>`,
      );
      return {
        bytes,
        mime: "text/html",
        size: bytes.length,
        truncated: false,
      };
    });
    const canvasFence = [
      "```canvas",
      JSON.stringify({
        version: 1,
        title: "Inline File Canvas",
        artboards: [
          {
            id: "home",
            title: "Home",
            src: "./design/app/index.html?view=home",
          },
          {
            id: "detail",
            title: "Detail",
            src: "./design/app/index.html?view=detail#meta",
          },
        ],
      }),
      "```",
    ].join("\n");

    const { container } = render(
      <MessageActionsProvider value={{ readProjectFile }}>
        <MessageContent text={canvasFence} />
      </MessageActionsProvider>,
    );

    await waitFor(() => {
      const iframe = container.querySelector(
        "iframe.prototype-iframe",
      ) as HTMLIFrameElement | null;
      expect(iframe).not.toBeNull();
      const doc = iframe!.getAttribute("srcdoc") ?? "";
      expect(doc).toContain("Loaded design/app/index.html");
      expect(doc).toContain('var INIT_SEARCH="?view=home";');
    });
    expect(readProjectFile).toHaveBeenCalledTimes(1);
    expect(readProjectFile).toHaveBeenCalledWith(
      "design/app/index.html",
      expect.any(Function),
      expect.any(Number),
    );

    // Switching to the second artboard reuses the cached file read and applies the new query/hash.
    fireEvent.click(screen.getByRole("tab", { name: "Detail" }));
    await waitFor(() => {
      const iframe = container.querySelector(
        "iframe.prototype-iframe",
      ) as HTMLIFrameElement | null;
      expect(iframe).not.toBeNull();
      const doc = iframe!.getAttribute("srcdoc") ?? "";
      expect(doc).toContain('var INIT_SEARCH="?view=detail";');
      expect(doc).toContain('var INIT_HASH="#meta";');
    });
    expect(readProjectFile).toHaveBeenCalledTimes(1);
  });

  it("shares worktree-resolved artboard src (with query/hash) between inline preview and Open in Canvas when root and worktree both have matching files", async () => {
    vi.useRealTimers();
    const openInlineCanvas = vi.fn();
    const resolveReference = vi.fn(
      async (ref: { kind: string; path: string }) => {
        if (ref.path === "design/index.html") {
          return {
            kind: "projectPath" as const,
            path: ".worktrees/feature/design/index.html",
          };
        }
        if (ref.path === "DESIGN.md") {
          return {
            kind: "projectPath" as const,
            path: ".worktrees/feature/DESIGN.md",
          };
        }
        return { kind: "projectPath" as const, path: ref.path };
      },
    );
    const readProjectFile = vi.fn(async (path: string) => {
      const html =
        path === ".worktrees/feature/design/index.html"
          ? "<!doctype html><html><body><h1>Worktree Version</h1></body></html>"
          : "<!doctype html><html><body><h1>Root Version</h1></body></html>";
      const bytes = new TextEncoder().encode(html);
      return {
        bytes,
        mime: "text/html",
        size: bytes.length,
        truncated: false,
      };
    });

    const canvasFence = [
      "```canvas",
      JSON.stringify({
        version: 1,
        title: "Worktree Prototype",
        designDoc: "DESIGN.md",
        artboards: [
          {
            id: "overview",
            title: "Overview",
            src: "./design/index.html?tab=overview#top",
          },
          {
            id: "settings",
            title: "Settings",
            src: "design/index.html?tab=settings#prefs",
          },
        ],
      }),
      "```",
    ].join("\n");

    const { container } = render(
      <MessageActionsProvider
        value={{
          readProjectFile,
          resolveReference,
          openInlineCanvas,
          projectRoot: "/repo",
        }}
      >
        <MessageContent text={canvasFence} />
      </MessageActionsProvider>,
    );

    // Inline preview must load the worktree HTML, not the root file.
    await waitFor(() => {
      const iframe = container.querySelector<HTMLIFrameElement>(
        "iframe.prototype-iframe",
      );
      expect(iframe).not.toBeNull();
      const doc = iframe!.getAttribute("srcdoc") ?? "";
      expect(doc).toContain("Worktree Version");
      expect(doc).not.toContain("Root Version");
      expect(doc).toContain('var INIT_SEARCH="?tab=overview";');
      expect(doc).toContain('var INIT_HASH="#top";');
    });

    // Opening in right-hand Design Canvas must pass rewritten worktree paths with query/hash intact.
    fireEvent.click(screen.getByRole("button", { name: "在右侧画布中打开" }));
    await waitFor(() => {
      expect(openInlineCanvas).toHaveBeenCalledTimes(1);
    });
    const payload = openInlineCanvas.mock.calls[0][0] as {
      kind: string;
      code: string;
      focusArtboardId?: string;
    };
    expect(payload.kind).toBe("canvas");
    expect(payload.focusArtboardId).toBe("overview");
    const rewritten = JSON.parse(payload.code) as {
      designDoc?: string;
      artboards: Array<{ id: string; src: string }>;
    };
    expect(rewritten.designDoc).toBe(".worktrees/feature/DESIGN.md");
    expect(rewritten.artboards).toEqual([
      expect.objectContaining({
        id: "overview",
        src: ".worktrees/feature/design/index.html?tab=overview#top",
      }),
      expect.objectContaining({
        id: "settings",
        src: ".worktrees/feature/design/index.html?tab=settings#prefs",
      }),
    ]);
  });

  it("refuses to render truncated (> 2 MiB) artboard HTML in inline ```canvas fences and shows an explicit error", async () => {
    vi.useRealTimers();
    const readProjectFile = vi.fn(async () => {
      const bytes = new TextEncoder().encode(
        "<!doctype html><html><body><div>partial...",
      );
      return {
        bytes,
        mime: "text/html",
        size: 3 * 1024 * 1024,
        truncated: true,
      };
    });
    const canvasFence = [
      "```canvas",
      JSON.stringify({
        version: 1,
        title: "Oversized Inline Canvas",
        artboards: [{ id: "huge", title: "Huge", src: "design/huge.html" }],
      }),
      "```",
    ].join("\n");

    const { container } = render(
      <MessageActionsProvider value={{ readProjectFile }}>
        <MessageContent text={canvasFence} />
      </MessageActionsProvider>,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /超过 2 MiB 上限/ }),
      ).toBeTruthy();
    });
    expect(container.querySelector("iframe.prototype-iframe")).toBeNull();
  });

  it("caps path resolution on Open in Canvas to the first MAX_CANVAS_ARTBOARDS (16) artboards for oversized manifests", async () => {
    vi.useRealTimers();
    const openInlineCanvas = vi.fn();
    const resolveReference = vi.fn(
      async (ref: { kind: string; path: string }) => ({
        kind: "projectPath" as const,
        path: `.worktrees/feature/${ref.path}`,
      }),
    );
    const readProjectFile = vi.fn(async (path: string) => {
      const bytes = new TextEncoder().encode(
        `<!doctype html><html><body><p>${path}</p></body></html>`,
      );
      return {
        bytes,
        mime: "text/html",
        size: bytes.length,
        truncated: false,
      };
    });

    const artboards = Array.from({ length: 40 }, (_, i) => ({
      id: `board-${i + 1}`,
      title: `Board ${i + 1}`,
      src: `dir-${i + 1}/index.html?idx=${i + 1}`,
    }));
    const canvasFence = [
      "```canvas",
      JSON.stringify({
        version: 1,
        title: "Many Artboards Canvas",
        artboards,
      }),
      "```",
    ].join("\n");

    render(
      <MessageActionsProvider
        value={{
          readProjectFile,
          resolveReference,
          openInlineCanvas,
          projectRoot: "/repo",
        }}
      >
        <MessageContent text={canvasFence} />
      </MessageActionsProvider>,
    );

    // Wait for initial inline preview of board-1 so its path is cached, then click Open in Canvas.
    await waitFor(() => {
      expect(readProjectFile).toHaveBeenCalledTimes(1);
    });
    fireEvent.click(screen.getByRole("button", { name: "在右侧画布中打开" }));
    await waitFor(() => {
      expect(openInlineCanvas).toHaveBeenCalledTimes(1);
    });

    // Only the first 16 artboards (dir-1..dir-16) may trigger resolveReference; dir-17..dir-40 must never be probed.
    const resolvedInputs = resolveReference.mock.calls.map(([ref]) => ref.path);
    expect(resolvedInputs).toHaveLength(16);
    expect(resolvedInputs).toContain("dir-1/index.html");
    expect(resolvedInputs).toContain("dir-16/index.html");
    expect(resolvedInputs.some((p) => p.startsWith("dir-17/"))).toBe(false);
    expect(resolvedInputs.some((p) => p.startsWith("dir-40/"))).toBe(false);

    const payload = openInlineCanvas.mock.calls[0][0] as { code: string };
    const rewritten = JSON.parse(payload.code) as {
      artboards: Array<{ id: string; src: string }>;
    };
    expect(rewritten.artboards[0].src).toBe(
      ".worktrees/feature/dir-1/index.html?idx=1",
    );
    expect(rewritten.artboards[15].src).toBe(
      ".worktrees/feature/dir-16/index.html?idx=16",
    );
    expect(rewritten.artboards[16].src).toBe("dir-17/index.html?idx=17");
  });
});
