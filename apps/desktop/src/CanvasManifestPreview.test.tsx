// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeScaledStageMetrics,
  extractCanvasManifestReferences,
} from "./canvasManifestRefs";
import { CanvasManifestPreviews } from "./CanvasManifestPreview";
import { MessageActionsProvider } from "./MessageContent";
import { resetInlineSandboxRegistryForTests } from "./PrototypePreview";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauriMocks.invoke,
}));

function encodeSource(text: string, truncated = false) {
  const bytes = new TextEncoder().encode(text);
  return {
    bytes,
    mime: "text/plain",
    size: bytes.length,
    truncated,
  };
}

describe("canvasManifestRefs helpers", () => {
  it("extracts *.canvas.json from inline code and markdown links while ignoring fenced code blocks and plain html/json", () => {
    const markdown = [
      "已生成 `design/app.canvas.json` 与 [移动端画布](./design/mobile.canvas.json)。",
      "另外有普通页面 `design/index.html` 与 `package.json`。",
      "重复引用 `design/app.canvas.json` 应去重。",
      "```json",
      '{"example": "`design/ignored-in-fence.canvas.json`"}',
      "```",
      "![图片](./design/ignored-image.canvas.json)",
    ].join("\n");

    const refs = extractCanvasManifestReferences(markdown);
    expect(refs).toMatchObject([
      { kind: "projectPath", path: "design/app.canvas.json" },
      { kind: "projectPath", path: "./design/mobile.canvas.json" },
    ]);
  });

  it("scales desktop artboards proportionally and centers narrow mobile artboards with bounded height", () => {
    expect(computeScaledStageMetrics(1280, 800, 640)).toEqual({
      scale: 0.5,
      scaledWidth: 640,
      viewportHeight: 400,
      iframeWidth: 1280,
      iframeHeight: 800,
      centered: false,
    });

    expect(computeScaledStageMetrics(390, 760, 640)).toEqual({
      scale: 1,
      scaledWidth: 390,
      viewportHeight: 480,
      iframeWidth: 390,
      iframeHeight: 480,
      centered: true,
    });
  });
});

describe("CanvasManifestPreviews", () => {
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    resetInlineSandboxRegistryForTests();
    tauriMocks.invoke.mockReset();
    (URL as unknown as { createObjectURL?: unknown }).createObjectURL =
      undefined;
    (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL =
      undefined;
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    (URL as unknown as { createObjectURL?: unknown }).createObjectURL =
      origCreateObjectURL;
    (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL =
      origRevokeObjectURL;
  });

  it("renders a live scaled preview card for valid version:1 *.canvas.json, deduplicates shared SPA reads, and focuses the active artboard on Open in Canvas", async () => {
    const manifest = JSON.stringify({
      version: 1,
      title: "Workbench Prototype",
      tokens: { "--accent": "#d97757" },
      artboards: [
        {
          id: "dashboard",
          title: "Dashboard",
          src: "./app/index.html?view=dashboard&theme=light",
          width: 1280,
          height: 800,
          theme: "light",
        },
        {
          id: "providers",
          title: "Providers",
          src: "./app/index.html?view=providers&theme=dark#list",
          width: 1280,
          height: 800,
          theme: "dark",
        },
      ],
    });
    const spaHtml =
      "<!doctype html><html><body><h1>SPA Preview</h1></body></html>";
    const readProjectFile = vi.fn(async (path: string) => {
      if (path === ".worktrees/proto/design/app.canvas.json") {
        return encodeSource(manifest);
      }
      if (path === ".worktrees/proto/design/app/index.html") {
        return encodeSource(spaHtml);
      }
      throw new Error(`Not found: ${path}`);
    });
    const resolveReference = vi.fn(async () => ({
      kind: "projectPath" as const,
      path: ".worktrees/proto/design/app.canvas.json",
    }));
    const openCanvasFile = vi.fn();

    const { container } = render(
      <MessageActionsProvider
        value={{
          readProjectFile,
          resolveReference,
          openCanvasFile,
        }}
      >
        <CanvasManifestPreviews
          text="已生成 `design/app.canvas.json`，支持多视图切换。"
          messageKey="msg-2"
          latestCanvasMessageByPath={
            new Map([["design/app.canvas.json", "msg-2"]])
          }
        />
      </MessageActionsProvider>,
    );

    expect(await screen.findByText("Workbench Prototype")).toBeTruthy();
    expect(screen.getByText("2 个画板")).toBeTruthy();

    await waitFor(() => {
      const iframe = container.querySelector<HTMLIFrameElement>(
        "iframe.canvas-deliverable-iframe",
      );
      expect(iframe).not.toBeNull();
      const doc = iframe!.getAttribute("srcdoc") ?? "";
      expect(doc).toContain("SPA Preview");
      expect(doc).toContain('var INIT_SEARCH="?view=dashboard&theme=light";');
      // Scaled proportionally for 1280px board inside default 640px stage.
      expect(iframe!.style.width).toBe("1280px");
      expect(iframe!.style.transform).toBe("scale(0.5)");
    });

    // Switch to the second artboard -> reuses cached HTML file (no duplicate read).
    fireEvent.click(screen.getByRole("tab", { name: "Providers" }));
    await waitFor(() => {
      const iframe = container.querySelector<HTMLIFrameElement>(
        "iframe.canvas-deliverable-iframe",
      );
      expect(iframe).not.toBeNull();
      const doc = iframe!.getAttribute("srcdoc") ?? "";
      expect(doc).toContain('var INIT_SEARCH="?view=providers&theme=dark";');
      expect(doc).toContain('var INIT_HASH="#list";');
    });

    const htmlReads = readProjectFile.mock.calls.filter(
      ([path]) => path === ".worktrees/proto/design/app/index.html",
    );
    expect(htmlReads).toHaveLength(1);

    // Clicking Open in Canvas passes the resolved worktree manifest path AND active artboard id.
    fireEvent.click(screen.getByRole("button", { name: "在画布中打开" }));
    expect(openCanvasFile).toHaveBeenCalledWith(
      ".worktrees/proto/design/app.canvas.json",
      "providers",
    );
  });

  it("stays silent (renders null) for non-Continue *.canvas.json files lacking version:1 or valid artboards", async () => {
    const readProjectFile = vi.fn(async (path: string) => {
      if (path === "data/third-party.canvas.json") {
        return encodeSource(JSON.stringify({ nodes: [], edges: [] }));
      }
      if (path === "data/unversioned.canvas.json") {
        return encodeSource(
          JSON.stringify({
            title: "Missing version",
            artboards: [{ id: "a", title: "A", html: "<div>A</div>" }],
          }),
        );
      }
      throw new Error("missing");
    });

    const { container } = render(
      <MessageActionsProvider value={{ readProjectFile }}>
        <CanvasManifestPreviews
          text="参考 `data/third-party.canvas.json`、`data/unversioned.canvas.json` 和 `data/missing.canvas.json`。"
          messageKey="msg-1"
          latestCanvasMessageByPath={new Map()}
        />
      </MessageActionsProvider>,
    );

    await waitFor(() => {
      expect(readProjectFile).toHaveBeenCalledTimes(3);
    });
    expect(container.querySelector(".canvas-deliverable-card")).toBeNull();
  });

  it("auto-collapses earlier messages referencing the same *.canvas.json and expands on user click", async () => {
    const manifest = JSON.stringify({
      version: 1,
      title: "Checkout Canvas",
      artboards: [
        {
          id: "v1",
          title: "V1",
          html: "<div>Checkout V1</div>",
          width: 480,
          height: 320,
        },
      ],
    });
    const readProjectFile = vi.fn(async () => encodeSource(manifest));

    const { container } = render(
      <MessageActionsProvider value={{ readProjectFile }}>
        <CanvasManifestPreviews
          text="第一版 `design/checkout.canvas.json`。"
          messageKey="msg-1"
          latestCanvasMessageByPath={
            new Map([["design/checkout.canvas.json", "msg-2"]])
          }
        />
      </MessageActionsProvider>,
    );

    expect(await screen.findByText("Checkout Canvas")).toBeTruthy();
    expect(
      container.querySelector("iframe.canvas-deliverable-iframe"),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "展开预览" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "展开预览" }));
    await waitFor(() => {
      expect(
        container.querySelector("iframe.canvas-deliverable-iframe"),
      ).not.toBeNull();
    });
  });

  it("waits until streaming settles before reading manifest and avoids duplicate RPCs on subsequent text updates", async () => {
    const manifest = JSON.stringify({
      version: 1,
      title: "Streaming Canvas",
      artboards: [
        {
          id: "main",
          title: "Main",
          html: "<div>Settled</div>",
          width: 480,
          height: 320,
        },
      ],
    });
    const readProjectFile = vi.fn(async () => encodeSource(manifest));

    const { rerender } = render(
      <MessageActionsProvider value={{ readProjectFile }}>
        <CanvasManifestPreviews
          text="已创建 `design/stream.canvas.json`"
          messageKey={10}
          latestCanvasMessageByPath={
            new Map([["design/stream.canvas.json", 10]])
          }
          streaming
        />
      </MessageActionsProvider>,
    );

    // Additional streaming chunks while `streaming` is true must trigger zero reads.
    rerender(
      <MessageActionsProvider value={{ readProjectFile }}>
        <CanvasManifestPreviews
          text="已创建 `design/stream.canvas.json`，正在补充说明"
          messageKey={10}
          latestCanvasMessageByPath={
            new Map([["design/stream.canvas.json", 10]])
          }
          streaming
        />
      </MessageActionsProvider>,
    );
    rerender(
      <MessageActionsProvider value={{ readProjectFile }}>
        <CanvasManifestPreviews
          text="已创建 `design/stream.canvas.json`，正在补充说明，包含三个核心页面。"
          messageKey={10}
          latestCanvasMessageByPath={
            new Map([["design/stream.canvas.json", 10]])
          }
          streaming
        />
      </MessageActionsProvider>,
    );
    expect(readProjectFile).not.toHaveBeenCalled();

    // Once streaming completes, read the manifest exactly once.
    rerender(
      <MessageActionsProvider value={{ readProjectFile }}>
        <CanvasManifestPreviews
          text="已创建 `design/stream.canvas.json`，正在补充说明，包含三个核心页面。"
          messageKey={10}
          latestCanvasMessageByPath={
            new Map([["design/stream.canvas.json", 10]])
          }
          streaming={false}
        />
      </MessageActionsProvider>,
    );
    expect(await screen.findByText("Streaming Canvas")).toBeTruthy();
    expect(readProjectFile).toHaveBeenCalledTimes(1);

    // Further non-streaming text updates citing the same path must not re-read the manifest.
    rerender(
      <MessageActionsProvider value={{ readProjectFile }}>
        <CanvasManifestPreviews
          text="已创建 `design/stream.canvas.json`，补充尾注。"
          messageKey={10}
          latestCanvasMessageByPath={
            new Map([["design/stream.canvas.json", 10]])
          }
          streaming={false}
        />
      </MessageActionsProvider>,
    );
    expect(readProjectFile).toHaveBeenCalledTimes(1);
  });

  it("refuses to render truncated (> 2 MiB) artboard HTML and shows an explicit error notice", async () => {
    const manifest = JSON.stringify({
      version: 1,
      title: "Oversized Board Canvas",
      artboards: [
        {
          id: "huge",
          title: "Huge Board",
          src: "./huge.html",
          width: 800,
          height: 600,
        },
      ],
    });
    const readProjectFile = vi.fn(async (path: string) => {
      if (path === "design/oversized.canvas.json") {
        return encodeSource(manifest);
      }
      const bytes = new TextEncoder().encode(
        "<!doctype html><html><body>partial",
      );
      return {
        bytes,
        mime: "text/html",
        size: 3 * 1024 * 1024,
        truncated: true,
      };
    });

    const { container } = render(
      <MessageActionsProvider value={{ readProjectFile }}>
        <CanvasManifestPreviews
          text="查看 `design/oversized.canvas.json`。"
          messageKey="msg-huge"
          latestCanvasMessageByPath={
            new Map([["design/oversized.canvas.json", "msg-huge"]])
          }
        />
      </MessageActionsProvider>,
    );

    expect(await screen.findByText("Oversized Board Canvas")).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText(/超过 2 MiB 上限/)).toBeTruthy();
    });
    expect(
      container.querySelector("iframe.canvas-deliverable-iframe"),
    ).toBeNull();
  });
});
