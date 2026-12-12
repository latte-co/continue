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
import { DesignCanvasPane, type CanvasTab } from "./DesignCanvasPane";
import { CANVAS_CHANNEL, CANVAS_PROTOCOL_VERSION } from "./prototypeSandbox";
import type { Event, Project } from "./protocol";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  loadSource: vi.fn(),
}));

vi.mock("./api", () => ({
  request: mocks.request,
  message: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

vi.mock("./sourceLoader", () => ({
  loadSource: mocks.loadSource,
}));

const sampleProject: Project = {
  id: "proj-1",
  name: "continue",
  path: "/repo/continue",
};

const sampleDesignMd = [
  "# Continue Design System",
  "",
  "## Rules",
  "- **Quiet chrome**: Keep surfaces quiet and high-contrast.",
  "- Use `--color-accent`: `#d97757` sparingly.",
].join("\n");

const sampleCanvasManifest = JSON.stringify({
  version: 1,
  title: "Pricing Exploration",
  designDoc: "DESIGN.md",
  tokens: {
    "--accent": "#d97757",
    "--card-radius": "10px",
  },
  artboards: [
    {
      id: "desktop",
      title: "Desktop",
      src: "./desktop.html",
      width: 960,
      height: 640,
    },
    {
      id: "mobile",
      title: "Mobile",
      src: "./mobile.html",
      width: 390,
      height: 640,
    },
  ],
});

const desktopHtml =
  '<!doctype html><html><head><style>:root{--accent:#d97757;--card-radius:10px;}</style></head><body><button data-design-id="cta">Upgrade</button></body></html>';
const mobileHtml =
  '<!doctype html><html><body><div data-design-id="mobile-card">Mobile</div></body></html>';

beforeEach(() => {
  mocks.request.mockReset();
  mocks.loadSource.mockReset();
  mocks.request.mockImplementation(
    async (_hostId: string, body: { method: string; path?: string }) => {
      if (body.method !== "read_file") {
        throw new Error(`unexpected method ${body.method}`);
      }
      if (body.path === "design/pricing.canvas.json") {
        return {
          kind: "content",
          text: sampleCanvasManifest,
          truncated: false,
        };
      }
      if (body.path === "design/desktop.html") {
        return { kind: "content", text: desktopHtml, truncated: false };
      }
      if (body.path === "design/mobile.html") {
        return { kind: "content", text: mobileHtml, truncated: false };
      }
      if (body.path === "DESIGN.md") {
        return { kind: "content", text: sampleDesignMd, truncated: false };
      }
      throw new Error(`missing ${body.path}`);
    },
  );
});

afterEach(() => {
  cleanup();
});

describe("DesignCanvasPane", () => {
  it("loads multi-artboard *.canvas.json, discovers DESIGN.md, records spatial annotations and token diffs, and dispatches a structured task", async () => {
    const onDispatchTask = vi.fn();
    const onTitleResolved = vi.fn();
    const tab: CanvasTab = {
      id: "canvas:pricing",
      kind: "canvas",
      title: "pricing",
      source: { type: "file", path: "design/pricing.canvas.json" },
    };

    const { container } = render(
      <DesignCanvasPane
        hostId="local"
        project={sampleProject}
        tab={tab}
        active
        connected
        viewMode="canvas"
        reloadTrigger={0}
        onTitleResolved={onTitleResolved}
        onDispatchTask={onDispatchTask}
      />,
    );

    await waitFor(() => {
      expect(
        container.querySelectorAll("iframe.design-artboard-iframe"),
      ).toHaveLength(2);
    });
    expect(onTitleResolved).toHaveBeenCalledWith("Pricing Exploration");

    // DESIGN.md drawer reflects discovered contract.
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "DESIGN.md" }).className,
      ).toContain("is-linked");
    });
    fireEvent.click(screen.getByRole("button", { name: "DESIGN.md" }));
    expect(screen.getByText("Continue Design System")).toBeTruthy();
    expect(
      screen.getByText("DESIGN.md", { selector: ".ui-badge" }),
    ).toBeTruthy();

    // Open Token Studio and modify a CSS custom property.
    fireEvent.click(
      screen.getByRole("button", { name: "Design Token 实时调参" }),
    );
    const hexInput = container.querySelector(
      '.design-token-row input[type="text"]',
    ) as HTMLInputElement;
    expect(hexInput).not.toBeNull();
    fireEvent.change(hexInput, { target: { value: "#38bdf8" } });

    // Switch to Annotate mode and click on the Desktop artboard shield.
    fireEvent.click(screen.getByRole("radio", { name: /标注/ }));
    const desktopShield = container.querySelector(
      '.design-artboard-shield[data-artboard-id="desktop"]',
    ) as HTMLDivElement;
    expect(desktopShield).not.toBeNull();
    const desktopIframe = container.querySelectorAll(
      "iframe.design-artboard-iframe",
    )[0] as HTMLIFrameElement;
    const srcDoc = desktopIframe.getAttribute("srcdoc") ?? "";
    const nonce = srcDoc.match(/var NONCE="([^"]+)"/)?.[1] ?? "";
    expect(nonce).toBeTruthy();

    // Click triggers inspect-at; respond with an inspect-result immediately via postMessage.
    fireEvent.click(desktopShield, { clientX: 80, clientY: 60 });
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: desktopIframe.contentWindow,
          data: {
            channel: CANVAS_CHANNEL,
            version: CANVAS_PROTOCOL_VERSION,
            nonce,
            type: "inspect-result",
            requestId: 1,
            element: {
              tag: "button",
              designId: "cta",
              selector: '[data-design-id="cta"]',
              text: "Upgrade",
              htmlSnippet: '<button data-design-id="cta">Upgrade</button>',
              rect: { x: 40, y: 40, width: 120, height: 36 },
              styles: {
                fontFamily: "Inter",
                fontSize: "14px",
                fontWeight: "600",
                lineHeight: "20px",
                color: "#fff",
                backgroundColor: "#d97757",
                borderRadius: "8px",
                padding: "8px 16px",
                border: "none",
              },
            },
          },
        }),
      );
    });

    const commentBox = await screen.findByLabelText("设计修改任务描述");
    fireEvent.change(commentBox, {
      target: { value: "Make CTA button slightly taller" },
    });
    fireEvent.click(screen.getByRole("button", { name: "添加标注" }));

    // Numbered pin appears on artboard.
    expect(
      screen.getByRole("button", {
        name: "标注 #1: Make CTA button slightly taller",
      }),
    ).toBeTruthy();

    // Dispatch combined annotations + token diffs to main conversation composer.
    fireEvent.click(screen.getByRole("button", { name: /发送到对话/ }));
    expect(onDispatchTask).toHaveBeenCalledTimes(1);
    const dispatched = onDispatchTask.mock.calls[0][0] as string;
    expect(dispatched).toContain("`design/pricing.canvas.json`");
    expect(dispatched).toContain("设计规范依据：`DESIGN.md`");
    expect(dispatched).toContain("`--color-accent`: `#d97757` -> `#38bdf8`");
    expect(dispatched).toContain('`[data-design-id="cta"]`');
    expect(dispatched).toContain("Make CTA button slightly taller");
  });

  it("auto hot-reloads tracked canvas files when TurnChanges reports an Agent edit", async () => {
    const tab: CanvasTab = {
      id: "canvas:single",
      kind: "canvas",
      title: "hero",
      source: { type: "file", path: "design/desktop.html" },
    };

    const { rerender } = render(
      <DesignCanvasPane
        hostId="local"
        project={sampleProject}
        tab={tab}
        active
        connected
        events={[]}
        lastTurnVersion="turn-1"
        viewMode="canvas"
        reloadTrigger={0}
      />,
    );

    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith("local", {
        method: "read_file",
        project_id: "proj-1",
        path: "design/desktop.html",
      });
    });
    const readsBefore = mocks.request.mock.calls.filter(
      (call) => call[1].path === "design/desktop.html",
    ).length;

    const turnEvent: Event = {
      seq: 10,
      at: 2,
      session_id: "s-1",
      event: {
        kind: "turn_changes",
        changes: {
          request_id: "req-2",
          interrupted: false,
          background_pending: false,
          summary: {
            unavailable: null,
            baseline_at: 1,
            added: 4,
            removed: 1,
            binary_files: 0,
            truncated: false,
            entries: [
              {
                path: "design/desktop.html",
                status: "M",
                added: 4,
                removed: 1,
              },
            ],
          },
          undo: "ready",
        },
      },
    };

    rerender(
      <DesignCanvasPane
        hostId="local"
        project={sampleProject}
        tab={tab}
        active
        connected
        events={[turnEvent]}
        lastTurnVersion="turn-2"
        viewMode="canvas"
        reloadTrigger={0}
      />,
    );

    await waitFor(() => {
      const readsAfter = mocks.request.mock.calls.filter(
        (call) => call[1].path === "design/desktop.html",
      ).length;
      expect(readsAfter).toBeGreaterThan(readsBefore);
    });
  });

  it("offers a shortcut to draft DESIGN.md when the project does not have one yet", async () => {
    mocks.request.mockImplementation(
      async (_hostId: string, body: { method: string; path?: string }) => {
        if (body.path === "design/desktop.html") {
          return { kind: "content", text: desktopHtml, truncated: false };
        }
        throw new Error("not found");
      },
    );
    const onDispatchTask = vi.fn();
    const tab: CanvasTab = {
      id: "canvas:no-doc",
      kind: "canvas",
      title: "desktop",
      source: { type: "file", path: "design/desktop.html" },
    };

    render(
      <DesignCanvasPane
        hostId="local"
        project={sampleProject}
        tab={tab}
        active
        connected
        viewMode="canvas"
        reloadTrigger={0}
        onDispatchTask={onDispatchTask}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "DESIGN.md" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "DESIGN.md" }));
    fireEvent.click(
      screen.getByRole("button", { name: "让 Agent 起草 DESIGN.md" }),
    );
    expect(onDispatchTask).toHaveBeenCalledWith(
      expect.stringContaining("DESIGN.md"),
    );
  });

  it("auto-discovers a newly created DESIGN.md when TurnChanges reports its creation", async () => {
    let designDocCreated = false;
    mocks.request.mockImplementation(
      async (_hostId: string, body: { method: string; path?: string }) => {
        if (body.path === "design/desktop.html") {
          return { kind: "content", text: desktopHtml, truncated: false };
        }
        if (body.path === "DESIGN.md" && designDocCreated) {
          return { kind: "content", text: sampleDesignMd, truncated: false };
        }
        throw new Error("not found");
      },
    );
    const tab: CanvasTab = {
      id: "canvas:new-doc",
      kind: "canvas",
      title: "desktop",
      source: { type: "file", path: "design/desktop.html" },
    };

    const { rerender } = render(
      <DesignCanvasPane
        hostId="local"
        project={sampleProject}
        tab={tab}
        active
        connected
        events={[]}
        lastTurnVersion="t-1"
        viewMode="canvas"
        reloadTrigger={0}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "DESIGN.md" }).className,
      ).not.toContain("is-linked");
    });

    designDocCreated = true;
    const turnEvent: Event = {
      seq: 20,
      at: 3,
      session_id: "s-1",
      event: {
        kind: "turn_changes",
        changes: {
          request_id: "req-doc",
          interrupted: false,
          background_pending: false,
          summary: {
            unavailable: null,
            baseline_at: 1,
            added: 12,
            removed: 0,
            binary_files: 0,
            truncated: false,
            entries: [
              { path: "DESIGN.md", status: "A", added: 12, removed: 0 },
            ],
          },
          undo: "ready",
        },
      },
    };

    rerender(
      <DesignCanvasPane
        hostId="local"
        project={sampleProject}
        tab={tab}
        active
        connected
        events={[turnEvent]}
        lastTurnVersion="t-2"
        viewMode="canvas"
        reloadTrigger={0}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "DESIGN.md" }).className,
      ).toContain("is-linked");
    });
  });

  it("keeps ColorField mounted while editing partial hex strings and uses global pin numbering across artboards", async () => {
    const tab: CanvasTab = {
      id: "canvas:tokens-pins",
      kind: "canvas",
      title: "Pricing",
      source: { type: "file", path: "design/pricing.canvas.json" },
    };

    const { container } = render(
      <DesignCanvasPane
        hostId="local"
        project={sampleProject}
        tab={tab}
        active
        connected
        viewMode="canvas"
        reloadTrigger={0}
      />,
    );

    await waitFor(() => {
      expect(
        container.querySelectorAll("iframe.design-artboard-iframe"),
      ).toHaveLength(2);
    });

    // Open Token Studio and clear the color input partway (e.g. Backspace to "#d977").
    fireEvent.click(
      screen.getByRole("button", { name: "Design Token 实时调参" }),
    );
    const hexInputBefore = container.querySelector(
      '.design-token-row input[type="text"]',
    ) as HTMLInputElement;
    expect(hexInputBefore).not.toBeNull();
    fireEvent.change(hexInputBefore, { target: { value: "#d97" } });
    // The exact same ColorField text input node must remain mounted (not remounted as plain TextInput).
    const hexInputAfter = container.querySelector(
      '.design-token-row input[type="text"]',
    ) as HTMLInputElement;
    expect(hexInputAfter).toBe(hexInputBefore);
    expect(
      container.querySelector('.design-token-row input[type="color"]'),
    ).not.toBeNull();

    // Add pin #1 on Desktop and pin #2 on Mobile -> Mobile pin must display "#2", not "#1".
    fireEvent.click(screen.getByRole("radio", { name: /标注/ }));
    const shields = container.querySelectorAll(".design-artboard-shield");
    const iframes = container.querySelectorAll(
      "iframe.design-artboard-iframe",
    ) as NodeListOf<HTMLIFrameElement>;
    const desktopNonce =
      (iframes[0].getAttribute("srcdoc") ?? "").match(
        /var NONCE="([^"]+)"/,
      )?.[1] ?? "";
    const mobileNonce =
      (iframes[1].getAttribute("srcdoc") ?? "").match(
        /var NONCE="([^"]+)"/,
      )?.[1] ?? "";

    fireEvent.click(shields[0], { clientX: 50, clientY: 50 });
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframes[0].contentWindow,
          data: {
            channel: CANVAS_CHANNEL,
            version: CANVAS_PROTOCOL_VERSION,
            nonce: desktopNonce,
            type: "inspect-result",
            requestId: 1,
            element: null,
          },
        }),
      );
    });
    fireEvent.change(await screen.findByLabelText("设计修改任务描述"), {
      target: { value: "Desktop fix" },
    });
    fireEvent.click(screen.getByRole("button", { name: "添加标注" }));

    fireEvent.click(shields[1], { clientX: 50, clientY: 50 });
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframes[1].contentWindow,
          data: {
            channel: CANVAS_CHANNEL,
            version: CANVAS_PROTOCOL_VERSION,
            nonce: mobileNonce,
            type: "inspect-result",
            requestId: 1,
            element: null,
          },
        }),
      );
    });
    fireEvent.change(await screen.findByLabelText("设计修改任务描述"), {
      target: { value: "Mobile fix" },
    });
    fireEvent.click(screen.getByRole("button", { name: "添加标注" }));

    expect(
      screen.getByRole("button", { name: "标注 #1: Desktop fix" }).textContent,
    ).toBe("1");
    expect(
      screen.getByRole("button", { name: "标注 #2: Mobile fix" }).textContent,
    ).toBe("2");
  });

  it("preserves explicit inline titles, resets state when tab changes, and reports direct-send failures", async () => {
    const onTitleResolved = vi.fn();
    const onDirectSendTask = vi.fn().mockResolvedValue(false);
    const tabA: CanvasTab = {
      id: "canvas:inline-a",
      kind: "canvas",
      title: "Custom Fence Title",
      explicitTitle: true,
      source: {
        type: "inline",
        format: "html",
        code: "<!doctype html><html><head><title>Doc Title</title><style>:root{--accent:#d97757;}</style></head><body>Hi</body></html>",
      },
    };
    const { container, rerender } = render(
      <DesignCanvasPane
        hostId="local"
        project={sampleProject}
        tab={tabA}
        active
        connected
        viewMode="canvas"
        reloadTrigger={0}
        onTitleResolved={onTitleResolved}
        onDirectSendTask={onDirectSendTask}
      />,
    );

    await waitFor(() => {
      expect(
        container.querySelectorAll("iframe.design-artboard-iframe"),
      ).toHaveLength(1);
    });
    expect(onTitleResolved).not.toHaveBeenCalled();

    // Tweak token and trigger Direct Send -> returns false -> toast reports failure and overrides stay intact.
    fireEvent.click(
      screen.getByRole("button", { name: "Design Token 实时调参" }),
    );
    const hexInput = container.querySelector(
      '.design-token-row input[type="text"]',
    ) as HTMLInputElement;
    fireEvent.change(hexInput, { target: { value: "#00aa88" } });
    fireEvent.click(screen.getByRole("button", { name: "直接发送给 Agent" }));
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain(
        "当前对话暂不可直接发送",
      );
    });
    // Token override is preserved on failed send (reset button still present).
    expect(screen.getByRole("button", { name: "重置" })).toBeTruthy();

    // Switching to another tab clears overrides from tabA.
    const tabB: CanvasTab = {
      id: "canvas:inline-b",
      kind: "canvas",
      title: "Second Board",
      source: {
        type: "inline",
        format: "html",
        code: "<!doctype html><html><head><title>Second Doc</title><style>:root{--accent:#111111;}</style></head><body>Two</body></html>",
      },
    };
    rerender(
      <DesignCanvasPane
        hostId="local"
        project={sampleProject}
        tab={tabB}
        active
        connected
        viewMode="canvas"
        reloadTrigger={0}
        onTitleResolved={onTitleResolved}
        onDirectSendTask={onDirectSendTask}
      />,
    );
    await waitFor(() => {
      expect(onTitleResolved).toHaveBeenCalledWith("Second Doc");
    });
    expect(screen.queryByRole("button", { name: "重置" })).toBeNull();
  });
});
