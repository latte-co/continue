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

  it("injects base about:blank and strict CSP ahead of document head and base tags", () => {
    const withHead =
      '<!doctype html><html><head><base href="/"><img src="./chart.png"></head><body>ok</body></html>';
    const guarded = sandboxHtmlDocument(withHead);
    expect(guarded.startsWith("<!doctype html><html><head>")).toBe(true);
    expect(guarded.indexOf('<base href="about:blank">')).toBeLessThan(
      guarded.indexOf('<base href="/">'),
    );
    expect(guarded).toContain(
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:;",
    );

    const commented = '<!-- <head> --><img src="./chart.png">';
    const guardedComment = sandboxHtmlDocument(commented);
    expect(guardedComment).toBe(
      `<!-- <head> --><base href="about:blank"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:;"><img src="./chart.png">`,
    );
  });
});
