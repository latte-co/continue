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
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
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
  // These tests inspect the srcdoc bridge nonce; force the browser fallback
  // instead of accepting jsdom's optional Blob URL implementation.
  vi.spyOn(URL, "createObjectURL").mockReturnValue("");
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
  vi.restoreAllMocks();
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
    const dispatched = onDispatchTask.mock.calls[0][0] as {
      canvasTitle: string;
      sourcePath?: string;
      designDocPath?: string;
      annotations: Array<{
        artboardTitle: string;
        element?: { selector: string } | null;
        comment: string;
      }>;
      tokenOverrides: Array<{ name: string; original: string; value: string }>;
      syncDesignDoc?: boolean;
    };
    expect(dispatched.sourcePath).toBe("design/pricing.canvas.json");
    expect(dispatched.designDocPath).toBe("DESIGN.md");
    expect(dispatched.tokenOverrides).toEqual([
      { name: "--color-accent", original: "#d97757", value: "#38bdf8" },
    ]);
    expect(dispatched.annotations).toHaveLength(1);
    expect(dispatched.annotations[0].element?.selector).toBe(
      '[data-design-id="cta"]',
    );
    expect(dispatched.annotations[0].comment).toBe(
      "Make CTA button slightly taller",
    );

    // Staging clears handed-off annotations and pending badge while keeping the live token preview active until reload.
    expect(
      screen.queryByRole("button", {
        name: "标注 #1: Make CTA button slightly taller",
      }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /发送到对话/ })).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Design Token 实时调参" }),
    );
    const accentInputAfterStage = container.querySelector(
      '.design-token-row input[type="text"]',
    ) as HTMLInputElement;
    expect(accentInputAfterStage.value).toBe("#38bdf8");

    // Modifying the token again or adding a new annotation re-enables staging for only the new delta.
    fireEvent.change(accentInputAfterStage, { target: { value: "#22c55e" } });
    expect(screen.getByRole("button", { name: "发送到对话 (1)" })).toBeTruthy();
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

  it("toggles repeatedly between canvas and source view without React hook count crashes while preserving annotations", async () => {
    const tab: CanvasTab = {
      id: "canvas:view-toggle",
      kind: "canvas",
      title: "Pricing",
      source: { type: "file", path: "design/desktop.html" },
    };
    const props = {
      hostId: "local",
      project: sampleProject,
      tab,
      active: true,
      connected: true,
      reloadTrigger: 0,
    };

    const { container, rerender } = render(
      <DesignCanvasPane {...props} viewMode="canvas" />,
    );
    await waitFor(() => {
      expect(
        container.querySelector("iframe.design-artboard-iframe"),
      ).not.toBeNull();
    });

    // Add an annotation before switching to source view.
    fireEvent.click(screen.getByRole("radio", { name: /标注/ }));
    const shield = container.querySelector(
      ".design-artboard-shield",
    ) as HTMLDivElement;
    const iframe = container.querySelector(
      "iframe.design-artboard-iframe",
    ) as HTMLIFrameElement;
    const nonce =
      (iframe.getAttribute("srcdoc") ?? "").match(/var NONCE="([^"]+)"/)?.[1] ??
      "";
    fireEvent.click(shield, { clientX: 40, clientY: 40 });
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          data: {
            channel: CANVAS_CHANNEL,
            version: CANVAS_PROTOCOL_VERSION,
            nonce,
            type: "inspect-result",
            requestId: 1,
            element: null,
          },
        }),
      );
    });
    fireEvent.change(await screen.findByLabelText("设计修改任务描述"), {
      target: { value: "Keep across source toggle" },
    });
    fireEvent.click(screen.getByRole("button", { name: "添加标注" }));
    expect(
      screen.getByRole("button", {
        name: "标注 #1: Keep across source toggle",
      }),
    ).toBeTruthy();

    // Repeatedly toggle canvas <-> source (previously crashed with "Rendered fewer hooks than expected.").
    for (let i = 0; i < 3; i++) {
      rerender(<DesignCanvasPane {...props} viewMode="source" />);
      expect(container.querySelector(".design-canvas-source")).not.toBeNull();
      rerender(<DesignCanvasPane {...props} viewMode="canvas" />);
      expect(
        screen.getByRole("button", {
          name: "标注 #1: Keep across source toggle",
        }),
      ).toBeTruthy();
    }
  });

  it("preserves annotations added mid-flight during direct send and keeps uncommitted token edits across reloads", async () => {
    let resolveSend!: (ok: boolean) => void;
    const onDirectSendTask = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const tab: CanvasTab = {
      id: "canvas:transactional",
      kind: "canvas",
      title: "Transactional",
      source: { type: "file", path: "design/desktop.html" },
    };

    const { container, rerender } = render(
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
        onDirectSendTask={onDirectSendTask}
      />,
    );
    await waitFor(() => {
      expect(
        container.querySelector("iframe.design-artboard-iframe"),
      ).not.toBeNull();
    });

    const addPin = async (comment: string) => {
      const shield = container.querySelector(
        ".design-artboard-shield",
      ) as HTMLDivElement;
      const iframe = container.querySelector(
        "iframe.design-artboard-iframe",
      ) as HTMLIFrameElement;
      const nonce =
        (iframe.getAttribute("srcdoc") ?? "").match(
          /var NONCE="([^"]+)"/,
        )?.[1] ?? "";
      fireEvent.click(shield, { clientX: 40, clientY: 40 });
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: iframe.contentWindow,
            data: {
              channel: CANVAS_CHANNEL,
              version: CANVAS_PROTOCOL_VERSION,
              nonce,
              type: "inspect-result",
              requestId: 1,
              element: null,
            },
          }),
        );
      });
      const input = await screen.findByLabelText("设计修改任务描述");
      fireEvent.change(input, { target: { value: comment } });
      fireEvent.click(screen.getByRole("button", { name: "添加标注" }));
    };

    // Add pin #1 and edit a token, then trigger direct send without resolving yet.
    fireEvent.click(screen.getByRole("radio", { name: /标注/ }));
    await addPin("Submitted first pin");
    fireEvent.click(
      screen.getByRole("button", { name: "Design Token 实时调参" }),
    );
    const hexInputs = container.querySelectorAll(
      '.design-token-row input[type="text"]',
    ) as NodeListOf<HTMLInputElement>;
    // Edit `--accent` before send (submitted) and leave it for post-reload prune.
    fireEvent.change(hexInputs[1], { target: { value: "#11aa22" } });
    fireEvent.click(screen.getByRole("button", { name: "直接发送给 Agent" }));
    expect(onDirectSendTask).toHaveBeenCalledTimes(1);

    // While direct send is in-flight, user adds pin #2 and edits another uncommitted token `--color-accent`.
    await addPin("Added mid-flight pin");
    fireEvent.change(hexInputs[0], { target: { value: "#ff00aa" } });

    await act(async () => {
      resolveSend(true);
    });

    // Pin #1 is cleared; mid-flight pin #2 MUST survive!
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: /Submitted first pin/ }),
      ).toBeNull();
    });
    expect(
      screen.getByRole("button", { name: /Added mid-flight pin/ }),
    ).toBeTruthy();

    // Now simulate an unrelated DESIGN.md auto-reload: submitted `--accent` prunes,
    // while uncommitted `--color-accent` MUST survive.
    const reloadTurn: Event = {
      seq: 30,
      at: 5,
      session_id: "s-1",
      event: {
        kind: "turn_changes",
        changes: {
          request_id: "req-reload",
          interrupted: false,
          background_pending: false,
          summary: {
            unavailable: null,
            baseline_at: 1,
            added: 2,
            removed: 0,
            binary_files: 0,
            truncated: false,
            entries: [{ path: "DESIGN.md", status: "M", added: 2, removed: 0 }],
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
        events={[reloadTurn]}
        lastTurnVersion="t-2"
        viewMode="canvas"
        reloadTrigger={0}
        onDirectSendTask={onDirectSendTask}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Design Token 实时调参" }),
    );
    await waitFor(() => {
      const inputsAfterReload = container.querySelectorAll(
        '.design-token-row input[type="text"]',
      ) as NodeListOf<HTMLInputElement>;
      // Uncommitted `--color-accent` preserved:
      expect(inputsAfterReload[0].value).toBe("#ff00aa");
      // Submitted `--accent` pruned back to disk baseline:
      expect(inputsAfterReload[1].value).toBe("#d97757");
    });
  });

  it("reloads on first-time creation after initial load failure and on paginated TurnChanges beyond page 1", async () => {
    let created = false;
    mocks.request.mockImplementation(
      async (_hostId: string, body: { method: string; path?: string }) => {
        if (body.path === "design/new-board.html") {
          if (!created) throw new Error("ENOENT: missing");
          return { kind: "content", text: desktopHtml, truncated: false };
        }
        throw new Error("missing");
      },
    );

    const tab: CanvasTab = {
      id: "canvas:create-and-paginated",
      kind: "canvas",
      title: "New Board",
      source: { type: "file", path: "design/new-board.html" },
    };

    const { container, rerender } = render(
      <DesignCanvasPane
        hostId="local"
        project={sampleProject}
        tab={tab}
        active
        connected
        events={[]}
        lastTurnVersion="t-0"
        viewMode="canvas"
        reloadTrigger={0}
      />,
    );

    // Initial load fails with ENOENT.
    await waitFor(() => {
      expect(screen.getByText(/ENOENT/)).toBeTruthy();
    });

    // Agent creates `design/new-board.html` and reports it in TurnChanges -> must auto-reload!
    created = true;
    const creationTurn: Event = {
      seq: 1,
      at: 1,
      session_id: "s-1",
      event: {
        kind: "turn_changes",
        changes: {
          request_id: "req-create",
          interrupted: false,
          background_pending: false,
          summary: {
            unavailable: null,
            baseline_at: 1,
            added: 10,
            removed: 0,
            binary_files: 0,
            truncated: false,
            entries: [
              {
                path: "design/new-board.html",
                status: "A",
                added: 10,
                removed: 0,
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
        events={[creationTurn]}
        lastTurnVersion="t-1"
        viewMode="canvas"
        reloadTrigger={0}
      />,
    );
    await waitFor(() => {
      expect(
        container.querySelector("iframe.design-artboard-iframe"),
      ).not.toBeNull();
    });

    const readsBeforePaginated = mocks.request.mock.calls.filter(
      (call) => call[1].path === "design/new-board.html",
    ).length;

    // Now report a paginated TurnChanges summary (page 1 has unrelated files, next_offset=64, total_files=80).
    const paginatedTurn: Event = {
      seq: 2,
      at: 2,
      session_id: "s-1",
      event: {
        kind: "turn_changes",
        changes: {
          request_id: "req-paginated",
          interrupted: false,
          background_pending: false,
          summary: {
            unavailable: null,
            baseline_at: 1,
            added: 80,
            removed: 0,
            binary_files: 0,
            truncated: false,
            total_files: 80,
            next_offset: 64,
            entries: [
              { path: "src/unrelated.ts", status: "M", added: 1, removed: 0 },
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
        events={[paginatedTurn]}
        lastTurnVersion="t-2"
        viewMode="canvas"
        reloadTrigger={0}
      />,
    );
    await waitFor(() => {
      const readsAfterPaginated = mocks.request.mock.calls.filter(
        (call) => call[1].path === "design/new-board.html",
      ).length;
      expect(readsAfterPaginated).toBeGreaterThan(readsBeforePaginated);
    });
  });

  it("bounds chunked prototype reads via loadSource maxBytes and enforces the 256 KiB cap on *.canvas.json manifests", async () => {
    mocks.request.mockImplementation(
      async (_hostId: string, body: { method: string; path?: string }) => {
        if (body.path === "design/big.html") {
          return {
            kind: "content",
            text: "x".repeat(512 * 1024),
            truncated: true,
          };
        }
        if (body.path === "design/huge.canvas.json") {
          return {
            kind: "content",
            text: " ".repeat(300 * 1024),
            truncated: false,
          };
        }
        throw new Error("missing");
      },
    );
    mocks.loadSource.mockResolvedValue({
      bytes: new TextEncoder().encode("<html><body>Bounded</body></html>"),
      mime: "text/html",
      size: 4 * 1024 * 1024,
      truncated: true,
    });

    const bigHtmlTab: CanvasTab = {
      id: "canvas:big-html",
      kind: "canvas",
      title: "Big HTML",
      source: { type: "file", path: "design/big.html" },
    };
    const { unmount } = render(
      <DesignCanvasPane
        hostId="local"
        project={sampleProject}
        tab={bigHtmlTab}
        active
        connected
        viewMode="canvas"
        reloadTrigger={0}
      />,
    );
    await waitFor(() => {
      expect(mocks.loadSource).toHaveBeenCalledWith(
        "local",
        "proj-1",
        undefined,
        "design/big.html",
        expect.any(Function),
        true,
        "preview_source",
        2 * 1024 * 1024,
      );
    });
    expect(screen.getByText(/超过 2 MiB 上限/)).toBeTruthy();
    unmount();

    // Oversized *.canvas.json (> 256 KiB) must be rejected without calling loadSource for 2 MiB.
    mocks.loadSource.mockClear();
    const hugeManifestTab: CanvasTab = {
      id: "canvas:huge-manifest",
      kind: "canvas",
      title: "Huge Manifest",
      source: { type: "file", path: "design/huge.canvas.json" },
    };
    render(
      <DesignCanvasPane
        hostId="local"
        project={sampleProject}
        tab={hugeManifestTab}
        active
        connected
        viewMode="canvas"
        reloadTrigger={0}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText(/256 KiB 上限/)).toBeTruthy();
    });
    expect(mocks.loadSource).not.toHaveBeenCalled();
  });

  it("blocks task dispatch, file open, and sandbox decision events when contextMismatch is true", async () => {
    const onDispatchTask = vi.fn();
    const onDirectSendTask = vi.fn();
    const onOpenFile = vi.fn();
    const tab: CanvasTab = {
      id: "canvas:mismatch",
      kind: "canvas",
      title: "Project A",
      source: { type: "file", path: "design/desktop.html" },
    };

    const { container } = render(
      <DesignCanvasPane
        hostId="local"
        project={sampleProject}
        tab={tab}
        active
        connected
        contextMismatch
        viewMode="canvas"
        reloadTrigger={0}
        onDispatchTask={onDispatchTask}
        onDirectSendTask={onDirectSendTask}
        onOpenFile={onOpenFile}
      />,
    );

    await waitFor(() => {
      expect(
        container.querySelector("iframe.design-artboard-iframe"),
      ).not.toBeNull();
    });
    expect(screen.getByText(/属于其他主机或项目/)).toBeTruthy();

    // Sandbox decision postMessage must be dropped when mismatched.
    const iframe = container.querySelector(
      "iframe.design-artboard-iframe",
    ) as HTMLIFrameElement;
    const nonce =
      (iframe.getAttribute("srcdoc") ?? "").match(/var NONCE="([^"]+)"/)?.[1] ??
      "";
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          data: {
            channel: CANVAS_CHANNEL,
            version: CANVAS_PROTOCOL_VERSION,
            nonce,
            type: "decision",
            text: "Should not route to Project B",
          },
        }),
      );
    });
    expect(onDispatchTask).not.toHaveBeenCalled();

    // Opening DESIGN.md must not be offered when mismatched.
    fireEvent.click(screen.getByRole("button", { name: "DESIGN.md" }));
    expect(screen.queryByRole("button", { name: /打开 DESIGN.md/ })).toBeNull();

    // Editing a token must not expose stage or direct-send buttons when mismatched.
    fireEvent.click(
      screen.getByRole("button", { name: "Design Token 实时调参" }),
    );
    const hexInput = container.querySelector(
      '.design-token-row input[type="text"]',
    ) as HTMLInputElement;
    fireEvent.change(hexInput, { target: { value: "#3366ff" } });
    expect(screen.queryByRole("button", { name: /发送到对话/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /填入对话/ })).toBeNull();
    expect(
      screen.queryByRole("button", { name: /直接发送给 Agent/ }),
    ).toBeNull();
    expect(onDirectSendTask).not.toHaveBeenCalled();
  });

  it("enforces the 30-annotation limit, populates ownership scope metadata, and surfaces stage rejection without closing the drawer", async () => {
    const onDispatchTask = vi.fn(() => "输入框中已有其他画布的待发送标注任务");
    const tab: CanvasTab = {
      id: "canvas:cap-and-error",
      kind: "canvas",
      title: "Page B",
      source: { type: "file", path: "design/desktop.html" },
    };

    const { container } = render(
      <DesignCanvasPane
        hostId="ssh-1"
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
      expect(
        container.querySelector("iframe.design-artboard-iframe"),
      ).not.toBeNull();
    });

    fireEvent.click(screen.getByRole("radio", { name: /标注/ }));
    const shield = container.querySelector(
      ".design-artboard-shield",
    ) as HTMLDivElement;
    const iframe = container.querySelector(
      "iframe.design-artboard-iframe",
    ) as HTMLIFrameElement;
    const nonce =
      (iframe.getAttribute("srcdoc") ?? "").match(/var NONCE="([^"]+)"/)?.[1] ??
      "";

    for (let i = 1; i <= 30; i++) {
      fireEvent.click(shield, { clientX: 20 + i, clientY: 20 + i });
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: iframe.contentWindow,
            data: {
              channel: CANVAS_CHANNEL,
              version: CANVAS_PROTOCOL_VERSION,
              nonce,
              type: "inspect-result",
              requestId: i,
              element: null,
            },
          }),
        );
      });
      const input = await screen.findByLabelText("设计修改任务描述");
      fireEvent.change(input, { target: { value: `标注 #${i}` } });
      fireEvent.click(screen.getByRole("button", { name: "添加标注" }));
    }

    // Attempting to add a 31st annotation is blocked with clear user feedback.
    fireEvent.click(shield, { clientX: 80, clientY: 80 });
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          data: {
            channel: CANVAS_CHANNEL,
            version: CANVAS_PROTOCOL_VERSION,
            nonce,
            type: "inspect-result",
            requestId: 31,
            element: null,
          },
        }),
      );
    });
    expect(screen.getByText(/单次最多添加 30 条画布标注/)).toBeTruthy();
    expect(screen.queryByLabelText("设计修改任务描述")).toBeNull();

    // Open tasks drawer -> shows (30/30) and clicking stage sends canvasId/hostId/projectId.
    fireEvent.click(screen.getByRole("button", { name: "标注任务清单" }));
    expect(screen.getByText("标注任务 (30/30)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /填入对话/ }));

    expect(onDispatchTask).toHaveBeenCalledTimes(1);
    expect(onDispatchTask).toHaveBeenCalledWith(
      expect.objectContaining({
        canvasId: "file:design/desktop.html",
        hostId: "ssh-1",
        projectId: "proj-1",
        sourcePath: "design/desktop.html",
        annotations: expect.arrayContaining([
          expect.objectContaining({ comment: "标注 #30" }),
        ]),
      }),
    );
    // Error string returned by onDispatchTask stays visible and drawer remains open with annotations intact.
    expect(
      screen.getByText("输入框中已有其他画布的待发送标注任务"),
    ).toBeTruthy();
    expect(screen.getByText("标注任务 (30/30)")).toBeTruthy();
  });

  it("rejects single annotations exceeding the 4,000-character limit with clear feedback instead of silently truncating", async () => {
    const tab: CanvasTab = {
      id: "canvas:comment-cap",
      kind: "canvas",
      title: "Comment Cap",
      source: { type: "file", path: "design/desktop.html" },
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
        onDispatchTask={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        container.querySelector("iframe.design-artboard-iframe"),
      ).not.toBeNull();
    });

    fireEvent.click(screen.getByRole("radio", { name: /标注/ }));
    const shield = container.querySelector(
      ".design-artboard-shield",
    ) as HTMLDivElement;
    const iframe = container.querySelector(
      "iframe.design-artboard-iframe",
    ) as HTMLIFrameElement;
    const nonce =
      (iframe.getAttribute("srcdoc") ?? "").match(/var NONCE="([^"]+)"/)?.[1] ??
      "";
    fireEvent.click(shield, { clientX: 30, clientY: 30 });
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          data: {
            channel: CANVAS_CHANNEL,
            version: CANVAS_PROTOCOL_VERSION,
            nonce,
            type: "inspect-result",
            requestId: 1,
            element: null,
          },
        }),
      );
    });

    const textarea = (await screen.findByLabelText(
      "设计修改任务描述",
    )) as HTMLTextAreaElement;
    // Do not set native `maxLength`: browsers/WebKit silently truncate pasted text before React sees it.
    expect(textarea.hasAttribute("maxlength")).toBe(false);
    const overComment = `${"x".repeat(4022)}\n末行约束`;
    expect(overComment.length).toBe(4027);
    fireEvent.change(textarea, {
      target: { value: overComment },
    });
    expect(textarea.value).toBe(overComment);
    fireEvent.click(screen.getByRole("button", { name: "添加标注" }));
    expect(screen.getByText(/单条画布标注说明最多 4000 字符/)).toBeTruthy();
    // Popover stays open with full unclipped text so user can edit without losing text, and no truncated annotation was added.
    expect(
      (screen.getByLabelText("设计修改任务描述") as HTMLTextAreaElement).value,
    ).toBe(overComment);
    expect(screen.queryByRole("button", { name: /发送到对话/ })).toBeNull();
  });

  it("zooms on a plain wheel gesture and leaves dock scrolling and pan-mode gestures alone", async () => {
    const tab: CanvasTab = {
      id: "canvas:wheel",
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
      />,
    );

    const viewport = await waitFor(() => {
      const element = container.querySelector<HTMLDivElement>(
        ".design-canvas-viewport",
      );
      expect(element).not.toBeNull();
      return element!;
    });
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1000,
      bottom: 600,
      width: 1000,
      height: 600,
      toJSON: () => ({}),
    } as DOMRect);
    const readout = () => screen.getByRole("button", { name: "适应画布" });
    const initialScale = readout().querySelector("span")!.textContent;

    const zoomEvent = new WheelEvent("wheel", {
      deltaY: -100,
      deltaMode: 0,
      clientX: 300,
      clientY: 200,
      bubbles: true,
      cancelable: true,
    });
    act(() => viewport.dispatchEvent(zoomEvent));
    expect(zoomEvent.defaultPrevented).toBe(true);
    await waitFor(() =>
      expect(readout().querySelector("span")!.textContent).not.toBe(
        initialScale,
      ),
    );

    const zoomedScale = readout().querySelector("span")!.textContent;
    const dockEvent = new WheelEvent("wheel", {
      deltaY: -100,
      bubbles: true,
      cancelable: true,
    });
    act(() => screen.getByRole("toolbar").dispatchEvent(dockEvent));
    expect(dockEvent.defaultPrevented).toBe(false);
    expect(readout().querySelector("span")!.textContent).toBe(zoomedScale);

    const iframe = container.querySelector("iframe")!;
    vi.spyOn(iframe, "getBoundingClientRect").mockReturnValue({
      x: 100,
      y: 50,
      left: 100,
      top: 50,
      right: 660,
      bottom: 410,
      width: 560,
      height: 360,
      toJSON: () => ({}),
    } as DOMRect);
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: iframe.contentWindow,
          data: {
            channel: CANVAS_CHANNEL,
            version: CANVAS_PROTOCOL_VERSION,
            nonce: iframe
              .getAttribute("srcdoc")
              ?.match(/var NONCE="([^"]+)"/)?.[1],
            type: "wheel",
            deltaX: 0,
            deltaY: -100,
            deltaMode: 0,
            ctrlKey: false,
            metaKey: false,
            anchorX: 0.5,
            anchorY: 0.5,
          },
        }),
      );
    });
    await waitFor(() =>
      expect(readout().querySelector("span")!.textContent).not.toBe(
        zoomedScale,
      ),
    );
    const frameZoomScale = readout().querySelector("span")!.textContent;

    fireEvent.click(screen.getByRole("radio", { name: "平移" }));
    const stage = container.querySelector<HTMLDivElement>(
      ".design-canvas-stage",
    )!;
    const beforePan = stage.style.transform;
    const panEvent = new WheelEvent("wheel", {
      deltaX: 20,
      deltaY: 40,
      bubbles: true,
      cancelable: true,
    });
    act(() => viewport.dispatchEvent(panEvent));
    expect(panEvent.defaultPrevented).toBe(true);
    expect(readout().querySelector("span")!.textContent).toBe(frameZoomScale);
    await waitFor(() => expect(stage.style.transform).not.toBe(beforePan));

    const beforeHorizontalPan = stage.style.transform;
    const horizontalEvent = new WheelEvent("wheel", {
      deltaX: 30,
      deltaY: 0,
      bubbles: true,
      cancelable: true,
    });
    act(() => viewport.dispatchEvent(horizontalEvent));
    expect(horizontalEvent.defaultPrevented).toBe(true);
    await waitFor(() =>
      expect(stage.style.transform).not.toBe(beforeHorizontalPan),
    );
    expect(readout().querySelector("span")!.textContent).toBe(frameZoomScale);

    fireEvent.keyDown(viewport, { code: "Space" });
    expect(viewport.getAttribute("data-space-panning")).toBe("true");
    fireEvent.keyUp(window, { code: "Space" });
    expect(viewport.hasAttribute("data-space-panning")).toBe(false);
  });

  it("loads *.canvas.json artboards sharing one SPA HTML with ?query/#hash via deduplicated reads and propagates suffixes to continue-sandbox URLs", async () => {
    const readCounts = new Map<string, number>();
    const spaHtml =
      "<!doctype html><html><body><main>Shared Multi-View SPA</main></body></html>";
    const manifestJson = JSON.stringify({
      version: 1,
      title: "Multi-View App",
      artboards: [
        {
          id: "dashboard-light",
          title: "Dashboard · Light",
          src: "./app/index.html?view=dashboard&theme=light#overview",
          width: 1280,
          height: 800,
          theme: "light",
        },
        {
          id: "providers-dark",
          title: "Providers · Dark",
          src: "./app/index.html?view=providers&theme=dark",
          width: 1280,
          height: 800,
          theme: "dark",
        },
        {
          id: "settings-mobile",
          title: "Settings · Mobile",
          src: "./app/index.html?view=settings#prefs",
          width: 390,
          height: 760,
          theme: "light",
        },
      ],
    });
    mocks.request.mockImplementation(
      async (_hostId: string, body: { method: string; path?: string }) => {
        if (body.method !== "read_file") {
          throw new Error(`unexpected method ${body.method}`);
        }
        const target = body.path ?? "";
        readCounts.set(target, (readCounts.get(target) ?? 0) + 1);
        if (target === "design/spa.canvas.json") {
          return {
            kind: "content",
            text: manifestJson,
            truncated: false,
          };
        }
        if (target === "design/app/index.html") {
          return {
            kind: "content",
            text: spaHtml,
            truncated: false,
          };
        }
        throw new Error(`Not found: ${target}`);
      },
    );

    const registeredIds: string[] = [];
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    mocks.invoke.mockReset();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "prototype_sandbox_register") {
        const idx = registeredIds.length + 1;
        const id = `00000000-0000-4000-8000-00000000000${idx}`;
        registeredIds.push(id);
        return { id, url: `continue-sandbox://localhost/${id}` };
      }
      return null;
    });

    try {
      const tab: CanvasTab = {
        id: "canvas:spa-query",
        kind: "canvas",
        title: "spa",
        source: { type: "file", path: "design/spa.canvas.json" },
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
        const iframes = container.querySelectorAll<HTMLIFrameElement>(
          "iframe.design-artboard-iframe",
        );
        expect(iframes).toHaveLength(3);
        const srcs = Array.from(iframes).map((f) => f.getAttribute("src"));
        expect(srcs).toEqual([
          "continue-sandbox://localhost/00000000-0000-4000-8000-000000000001?view=dashboard&theme=light#overview",
          "continue-sandbox://localhost/00000000-0000-4000-8000-000000000002?view=providers&theme=dark",
          "continue-sandbox://localhost/00000000-0000-4000-8000-000000000003?view=settings#prefs",
        ]);
      });

      // The shared SPA HTML file must be read only once across all 3 artboards,
      // and never requested with a raw `?query` suffix.
      expect(readCounts.get("design/app/index.html")).toBe(1);
      expect(Array.from(readCounts.keys()).some((k) => k.includes("?"))).toBe(
        false,
      );
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    }
  });

  it("waits for async onDispatchTask confirmation before clearing annotations, keeps them on conflict or IPC failure, and preserves mid-flight pins", async () => {
    let resolveStage!: (err?: string | void) => void;
    let rejectStage!: (cause: Error) => void;
    const onDispatchTask = vi.fn(
      () =>
        new Promise<string | void>((resolve, reject) => {
          resolveStage = resolve;
          rejectStage = reject;
        }),
    );
    const tab: CanvasTab = {
      id: "canvas:async-stage",
      kind: "canvas",
      title: "Async Stage",
      source: { type: "file", path: "design/desktop.html" },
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
        onDispatchTask={onDispatchTask}
      />,
    );
    await waitFor(() => {
      expect(
        container.querySelector("iframe.design-artboard-iframe"),
      ).not.toBeNull();
    });

    const addPin = async (comment: string) => {
      const shield = container.querySelector(
        ".design-artboard-shield",
      ) as HTMLDivElement;
      const iframe = container.querySelector(
        "iframe.design-artboard-iframe",
      ) as HTMLIFrameElement;
      const nonce =
        (iframe.getAttribute("srcdoc") ?? "").match(
          /var NONCE="([^"]+)"/,
        )?.[1] ?? "";
      fireEvent.click(shield, { clientX: 40, clientY: 40 });
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: iframe.contentWindow,
            data: {
              channel: CANVAS_CHANNEL,
              version: CANVAS_PROTOCOL_VERSION,
              nonce,
              type: "inspect-result",
              requestId: 1,
              element: null,
            },
          }),
        );
      });
      const input = await screen.findByLabelText("设计修改任务描述");
      fireEvent.change(input, { target: { value: comment } });
      fireEvent.click(screen.getByRole("button", { name: "添加标注" }));
    };

    fireEvent.click(screen.getByRole("radio", { name: /标注/ }));
    await addPin("Detached pin #1");

    // 1) Parent window rejects due to cross-canvas conflict -> pin MUST remain intact.
    fireEvent.click(screen.getByRole("button", { name: "发送到对话 (1)" }));
    expect(onDispatchTask).toHaveBeenCalledTimes(1);
    // While awaiting ack, pin #1 must still be visible.
    expect(
      screen.getByRole("button", { name: "标注 #1: Detached pin #1" }),
    ).toBeTruthy();

    await act(async () => {
      resolveStage("输入框中已有画布「A」的待发送标注任务");
    });
    expect(
      screen.getByText("输入框中已有画布「A」的待发送标注任务"),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "标注 #1: Detached pin #1" }),
    ).toBeTruthy();

    // 2) Cross-window IPC fails -> pin MUST remain intact and error is surfaced.
    fireEvent.click(screen.getByRole("button", { name: "发送到对话 (1)" }));
    expect(onDispatchTask).toHaveBeenCalledTimes(2);
    await act(async () => {
      rejectStage(new Error("主窗口尚未就绪，未能确认接收画布标注"));
    });
    expect(
      screen.getByText("主窗口尚未就绪，未能确认接收画布标注"),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "标注 #1: Detached pin #1" }),
    ).toBeTruthy();

    // 3) Parent window confirms -> pin #1 clears while a mid-flight pin #2 survives.
    fireEvent.click(screen.getByRole("button", { name: "发送到对话 (1)" }));
    expect(onDispatchTask).toHaveBeenCalledTimes(3);
    await addPin("Mid-flight pin #2");
    await act(async () => {
      resolveStage(undefined);
    });
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: /Detached pin #1/ }),
      ).toBeNull();
    });
    expect(
      screen.getByRole("button", { name: /Mid-flight pin #2/ }),
    ).toBeTruthy();
  });
});
