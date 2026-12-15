// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sandboxHtmlDocument } from "./FileTextView";
import { HtmlPreviewPane } from "./HtmlPreviewPane";
import { renderWithStatus as render } from "./test/renderWithStatus";

const mocks = vi.hoisted(() => ({ request: vi.fn(), invoke: vi.fn() }));
vi.mock("./api", () => ({ request: mocks.request, message: String }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
});

describe("HtmlPreviewPane", () => {
  it("renders a project HTML file in a sandboxed iframe and toggles source view", async () => {
    const html = "<!doctype html><html><body><h1>Prototype</h1></body></html>";
    mocks.request.mockResolvedValue({
      kind: "content",
      text: html,
      truncated: false,
    });
    mocks.invoke.mockResolvedValue(undefined);

    const onOpenInCanvas = vi.fn();

    render(
      <HtmlPreviewPane
        hostId="local"
        project={{ id: "p1", name: "Repo", path: "/repo" }}
        tab={{
          id: "11111111-1111-4111-8111-111111111111",
          kind: "htmlPreview",
          path: "docs/prototype.html",
          title: "prototype.html",
          source: "project",
        }}
        active
        onOpenInCanvas={onOpenInCanvas}
      />,
    );

    const frame = await screen.findByTitle("HTML 预览");
    expect(frame.tagName).toBe("IFRAME");
    expect(frame.getAttribute("sandbox")).toBe("");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("srcdoc")).toBe(sandboxHtmlDocument(html));
    expect(frame.getAttribute("srcdoc")).toContain('<base href="about:blank">');
    expect(frame.getAttribute("srcdoc")).toContain("Content-Security-Policy");
    expect(
      screen.getByRole("button", { name: "自动换行" }).hasAttribute("disabled"),
    ).toBe(true);

    // One-click jump from built-in HTML preview to Design Canvas.
    fireEvent.click(screen.getByRole("button", { name: "在设计画布中打开" }));
    expect(onOpenInCanvas).toHaveBeenCalledTimes(1);

    // Toggle to source view without re-reading the file.
    const readCount = mocks.request.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "查看源码" }));
    expect(screen.queryByTitle("HTML 预览")).toBeNull();
    expect(
      screen.getByRole("region", { name: "文件内容" }).textContent,
    ).toContain("<h1>Prototype</h1>");
    expect(mocks.request).toHaveBeenCalledTimes(readCount);
    expect(
      screen.getByRole("button", { name: "自动换行" }).hasAttribute("disabled"),
    ).toBe(false);

    // Open in system browser uses the resolved local absolute path.
    fireEvent.click(screen.getByRole("button", { name: "在系统浏览器中打开" }));
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("open_path", {
        path: "/repo/docs/prototype.html",
      }),
    );

    // Toggle back to rendered HTML preview.
    fireEvent.click(screen.getByRole("button", { name: "预览 HTML" }));
    expect(screen.getByTitle("HTML 预览").getAttribute("srcdoc")).toBe(
      sandboxHtmlDocument(html),
    );
  });

  it("loads local external HTML files through read_local_text", async () => {
    const html = "<main>External demo</main>";
    mocks.invoke.mockImplementation(async (cmd) => {
      if (cmd === "read_local_text") return html;
      return undefined;
    });

    render(
      <HtmlPreviewPane
        hostId="local"
        tab={{
          id: "22222222-2222-4222-8222-222222222222",
          kind: "htmlPreview",
          path: "/tmp/demo.html",
          title: "demo.html",
          source: "local",
        }}
        active
      />,
    );

    const frame = await screen.findByTitle("HTML 预览");
    expect(frame.getAttribute("srcdoc")).toBe(sandboxHtmlDocument(html));
    expect(mocks.invoke).toHaveBeenCalledWith("read_local_text", {
      path: "/tmp/demo.html",
    });
    expect(mocks.request).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "在系统浏览器中打开" }));
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("open_path", {
        path: "/tmp/demo.html",
      }),
    );
  });

  it("renders remote project HTML files without exposing local system browser open", async () => {
    mocks.request.mockResolvedValue({
      kind: "content",
      text: "<p>Remote HTML</p>",
      truncated: false,
    });

    render(
      <HtmlPreviewPane
        hostId="ssh-host"
        project={{ id: "p1", name: "Repo", path: "/srv/repo" }}
        tab={{
          id: "33333333-3333-4333-8333-333333333333",
          kind: "htmlPreview",
          path: "report.html",
          title: "report.html",
          source: "project",
        }}
        active
      />,
    );

    const frame = await screen.findByTitle("HTML 预览");
    expect(frame.getAttribute("srcdoc")).toBe(
      sandboxHtmlDocument("<p>Remote HTML</p>"),
    );
    expect(
      screen.queryByRole("button", { name: "在系统浏览器中打开" }),
    ).toBeNull();
  });

  it("always serializes base about:blank and strict CSP as the first direct children of head across arbitrary HTML headers", () => {
    const cases = [
      {
        name: "standard doctype with author base",
        html: '<!doctype html><html><head><base href="/" target="_top"><style>body > p { color: red; }</style></head><body><p>ok</p><img src="./chart.png"></body></html>',
        expectStandardsMode: true,
      },
      {
        name: "quoted > inside html and head attributes",
        html: '<!doctype html><html data-expr="a>b"><head data-note="x>y"><link rel="stylesheet" href="app.css"></head><body><p>ok</p></body></html>',
        expectStandardsMode: true,
      },
      {
        name: "XML declaration before doctype",
        html: '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html><html><head><link rel="stylesheet" href="app.css"></head><body><p>ok</p></body></html>',
        expectStandardsMode: true,
      },
      {
        name: "custom hyphenated elements matching head/html prefixes",
        html: '<head-banner>Title</head-banner><html-shell><p>ok</p><img src="./chart.png"></html-shell>',
        expectStandardsMode: false,
      },
      {
        name: "html without head tag starting with metadata elements",
        html: '<!doctype html><html><base href="/"><title>Report</title><style>p { margin: 0; }</style><p>ok</p></html>',
        expectStandardsMode: true,
      },
      {
        name: "comment containing fake head tag and bare fragment",
        html: '<!-- <head> --><img src="./chart.png"><p>ok</p>',
        expectStandardsMode: false,
      },
      {
        name: "frameset document without body",
        html: '<!doctype html><html><frameset><frame src="./frame.html"></frameset></html>',
        expectStandardsMode: true,
      },
      {
        name: "leading text before html tag",
        html: 'hello<html><head><link rel="stylesheet" href="app.css"></head><body><p>ok</p></body></html>',
        expectStandardsMode: false,
      },
    ];

    for (const entry of cases) {
      const guarded = sandboxHtmlDocument(entry.html);
      const reparsed = new DOMParser().parseFromString(guarded, "text/html");
      expect(reparsed.head, entry.name).not.toBeNull();
      const first = reparsed.head.children[0];
      const second = reparsed.head.children[1];
      expect(first?.tagName, entry.name).toBe("BASE");
      expect(first?.getAttribute("href"), entry.name).toBe("about:blank");
      expect(reparsed.querySelectorAll("base"), entry.name).toHaveLength(1);
      expect(second?.tagName, entry.name).toBe("META");
      expect(second?.parentElement, entry.name).toBe(reparsed.head);
      expect(second?.getAttribute("http-equiv"), entry.name).toBe(
        "Content-Security-Policy",
      );
      expect(second?.getAttribute("content"), entry.name).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:;",
      );
      if (entry.expectStandardsMode) {
        expect(guarded.startsWith("<!DOCTYPE html>"), entry.name).toBe(true);
      }
    }

    // Inline CSS child combinators inside <style> must stay unescaped.
    const guardedStyle = sandboxHtmlDocument(cases[0].html);
    expect(guardedStyle).toContain("body > p { color: red; }");
  });
});
