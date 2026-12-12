// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { annotationRange } from "./annotations";
import { MessageActionsProvider, MessageContent } from "./MessageContent";
import { CANVAS_CHANNEL, CANVAS_PROTOCOL_VERSION } from "./prototypeSandbox";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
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

  it("opens .html and *.canvas.json inline file chips in Design Canvas on left-click", () => {
    const openCanvasFile = vi.fn();
    const openFile = vi.fn();
    render(
      <MessageActionsProvider value={{ openCanvasFile, openFile }}>
        <MessageContent text="已生成 `design/dashboard.html` 与 `design/flow.canvas.json`。" />
      </MessageActionsProvider>,
    );

    const chips = screen.getAllByRole("button", {
      name: "在设计画布中打开，右键查看更多操作",
    });
    expect(chips).toHaveLength(2);
    fireEvent.click(chips[0]);
    expect(openCanvasFile).toHaveBeenCalledWith("design/dashboard.html");
    expect(openFile).not.toHaveBeenCalled();

    fireEvent.contextMenu(chips[1]);
    fireEvent.click(
      screen.getByRole("menuitem", { name: "查看源码（文件树）" }),
    );
    expect(openFile).toHaveBeenCalledWith("design/flow.canvas.json");
  });
});
