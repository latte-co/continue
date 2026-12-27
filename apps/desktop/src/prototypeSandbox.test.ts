// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  buildSandboxedPrototypeDocument,
  CANVAS_CHANNEL,
  CANVAS_PROTOCOL_VERSION,
  classifyTokenValue,
  detectPrototypeFence,
  extractCssCustomProperties,
  extractHtmlTitle,
  formatDesignTitleFromPath,
  isCanvasOpenableFile,
  isDesignCanvasFile,
  isPrototypeHtmlFile,
  isPrototypeSourceLikelyComplete,
  normalizeHexColor,
  parseDesignCanvasManifest,
  parseManifestSrcTarget,
  parseSandboxMessage,
  resolveManifestRelativePath,
  SANDBOX_DOCUMENT_CSP,
  splitHtmlArtboards,
  stripDangerousMetaTags,
} from "./prototypeSandbox";
import {
  buildCanvasTaskMessage,
  canvasTaskError,
  canvasTaskMatchesScope,
  DESIGN_CANVAS_TASK_MARKER,
  discoverProjectDesignDoc,
  formatCanvasTaskPrompt,
  formatCanvasTaskQueueSummary,
  MAX_CANVAS_TASK_ANNOTATIONS,
  MAX_CANVAS_TASK_COMMENT,
  MAX_CANVAS_TASK_PATH,
  MAX_CANVAS_TASK_TOKENS,
  mergeCanvasTasks,
  parseCanvasTaskMessage,
  parseDesignSystemDoc,
  type CanvasSpatialAnnotation,
  type CanvasTaskPayload,
} from "./designSystemDoc";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
}));

vi.mock("./api", () => ({
  request: mocks.request,
}));

describe("prototypeSandbox", () => {
  it("detects inline prototype, preview-flagged html, canvas, and plain html fences", () => {
    expect(detectPrototypeFence("<div>hi</div>", "prototype", "")).toEqual({
      kind: "prototype",
      autoPreview: true,
      title: undefined,
    });
    expect(
      detectPrototypeFence("<div>hi</div>", "html", 'preview title="Hero"'),
    ).toEqual({
      kind: "prototype",
      autoPreview: true,
      title: "Hero",
    });
    expect(
      detectPrototypeFence("<div>hi</div>", "html", "interactive"),
    ).toEqual({
      kind: "prototype",
      autoPreview: true,
      title: undefined,
    });
    expect(detectPrototypeFence('{"artboards":[]}', "canvas", "")).toEqual({
      kind: "canvas",
      autoPreview: true,
      title: undefined,
    });
    expect(detectPrototypeFence("<div>plain</div>", "html", "")).toEqual({
      kind: "html",
      autoPreview: false,
      title: undefined,
    });
    expect(detectPrototypeFence("const x = 1;", "typescript", "")).toBeNull();
    expect(detectPrototypeFence("graph TD; A-->B;", "mermaid", "")).toBeNull();
  });

  it("recognizes file paths openable in Design Canvas and formats clean titles", () => {
    expect(isPrototypeHtmlFile("design/mock.html")).toBe(true);
    expect(isPrototypeHtmlFile("design/mock.HTM")).toBe(true);
    expect(isPrototypeHtmlFile("design/mock.canvas.json")).toBe(false);
    expect(isDesignCanvasFile("design/flow.canvas.json")).toBe(true);
    expect(isDesignCanvasFile("package.json")).toBe(false);
    expect(isCanvasOpenableFile("design/flow.canvas.json")).toBe(true);
    expect(isCanvasOpenableFile("design/hero.html")).toBe(true);
    expect(isCanvasOpenableFile("src/index.ts")).toBe(false);

    expect(formatDesignTitleFromPath("design/checkout-flow.canvas.json")).toBe(
      "Checkout Flow",
    );
    expect(formatDesignTitleFromPath("mockups/pricing_table.html")).toBe(
      "Pricing Table",
    );
  });

  it("guards streaming completeness so unclosed scripts/styles stay buffered", () => {
    expect(isPrototypeSourceLikelyComplete("<div>hello</div>")).toBe(true);
    expect(isPrototypeSourceLikelyComplete("<div><script>const x = 1")).toBe(
      false,
    );
    expect(isPrototypeSourceLikelyComplete("<style>body { color: red;")).toBe(
      false,
    );
    expect(
      isPrototypeSourceLikelyComplete("<!doctype html><html><body>Hi"),
    ).toBe(false);
    // Tag-like literals inside script/style/comments must not deadlock rendering.
    expect(
      isPrototypeSourceLikelyComplete(
        '<div><script>const s = "<style>.a{}</style>"; const h = "<html";</script ></div>',
      ),
    ).toBe(true);
    expect(
      isPrototypeSourceLikelyComplete(
        "<!-- <script> --><div><style>/* <script> */ .a{}</style >Hi</div>",
      ),
    ).toBe(true);
    // Closed fences allow omitted optional </body>/</html> or trailing text while still blocking unclosed scripts.
    expect(
      isPrototypeSourceLikelyComplete(
        "<!doctype html><html><body><div>Hi</div>",
        {
          fenceClosed: true,
        },
      ),
    ).toBe(true);
    expect(
      isPrototypeSourceLikelyComplete("<div>Hi</div> trailing note", {
        fenceClosed: true,
      }),
    ).toBe(true);
    expect(
      isPrototypeSourceLikelyComplete("<div><script>const x = ", {
        fenceClosed: true,
      }),
    ).toBe(false);
  });

  it("strips dangerous CSP, refresh, and base tags before injecting Continue CSP", () => {
    const hostile = [
      "<!doctype html>",
      "<html><head>",
      '<meta http-equiv="Content-Security-Policy" content="default-src *">',
      '<meta http-equiv="refresh" content="0;url=https://evil.example">',
      '<base href="https://evil.example/">',
      "<title>Demo App</title>",
      "</head><body><h1>Hello</h1></body></html>",
    ].join("");
    const stripped = stripDangerousMetaTags(hostile);
    expect(stripped).not.toMatch(/content-security-policy/i);
    expect(stripped).not.toMatch(/http-equiv="refresh"/i);
    expect(stripped).not.toMatch(/<base/i);
    expect(extractHtmlTitle(stripped)).toBe("Demo App");

    const wrapped = buildSandboxedPrototypeDocument({
      html: hostile,
      nonce: "nonce-123",
      theme: { theme: "dark", vars: { "--color-accent": "#d97757" } },
      mode: "inline",
      tokenOverrides: { "--radius-card": "12px" },
    });
    expect(wrapped).toContain(
      `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_DOCUMENT_CSP}">`,
    );
    expect(wrapped).toContain("--color-accent:#d97757;");
    expect(wrapped).toContain("--radius-card:12px;");
    expect(wrapped).toContain('var NONCE="nonce-123"');
    expect(wrapped).toContain('data-theme="dark"');
    expect(wrapped).toContain("color-scheme:dark;");
    expect(wrapped).toContain("background:transparent;");
    expect(wrapped).not.toContain("https://evil.example");
  });

  it("wraps HTML fragments into complete standalone sandboxed documents", () => {
    const wrapped = buildSandboxedPrototypeDocument({
      html: '<button data-design-id="cta">Click</button>',
      nonce: "frag-1",
      theme: { theme: "light", vars: {} },
      mode: "workspace",
    });
    expect(wrapped.startsWith("<!doctype html>")).toBe(true);
    expect(wrapped).toContain('data-theme="light"');
    expect(wrapped).toContain("background:var(--color-canvas,transparent);");
    expect(wrapped).toContain('data-design-id="cta"');
    expect(wrapped).toContain("window.continuePreview=");
  });

  it("validates sandbox postMessage frames strictly against source and nonce", () => {
    const fakeWin = {} as Window;
    const otherWin = {} as Window;
    const validEvent = {
      source: fakeWin,
      data: {
        channel: CANVAS_CHANNEL,
        version: CANVAS_PROTOCOL_VERSION,
        nonce: "n-1",
        type: "resize",
        height: 420,
      },
    } as unknown as MessageEvent;
    expect(parseSandboxMessage(validEvent, fakeWin, "n-1")).toEqual({
      channel: CANVAS_CHANNEL,
      version: CANVAS_PROTOCOL_VERSION,
      nonce: "n-1",
      type: "resize",
      height: 420,
    });
    expect(parseSandboxMessage(validEvent, otherWin, "n-1")).toBeNull();
    expect(parseSandboxMessage(validEvent, fakeWin, "wrong-nonce")).toBeNull();

    const decisionEvent = {
      source: fakeWin,
      data: {
        channel: CANVAS_CHANNEL,
        version: CANVAS_PROTOCOL_VERSION,
        nonce: "n-1",
        type: "decision",
        text: "  Adopt Variant B  ",
      },
    } as unknown as MessageEvent;
    expect(parseSandboxMessage(decisionEvent, fakeWin, "n-1")).toMatchObject({
      type: "decision",
      text: "Adopt Variant B",
    });

    const inspectEvent = {
      source: fakeWin,
      data: {
        channel: CANVAS_CHANNEL,
        version: CANVAS_PROTOCOL_VERSION,
        nonce: "n-1",
        type: "inspect-result",
        requestId: 7,
        element: {
          tag: "button",
          designId: "cta",
          selector: '[data-design-id="cta"]',
          text: "Continue",
          htmlSnippet: '<button data-design-id="cta">Continue</button>',
          rect: { x: 10, y: 20, width: 120, height: 36 },
          styles: {
            fontFamily: "Inter",
            fontSize: "14px",
            fontWeight: "600",
            lineHeight: "20px",
            color: "rgb(255, 255, 255)",
            backgroundColor: "rgb(217, 119, 87)",
            borderRadius: "8px",
            padding: "8px 14px",
            border: "0px none",
          },
        },
      },
    } as unknown as MessageEvent;
    expect(parseSandboxMessage(inspectEvent, fakeWin, "n-1")).toMatchObject({
      type: "inspect-result",
      requestId: 7,
      element: { selector: '[data-design-id="cta"]', designId: "cta" },
    });
  });

  it("validates and bounds forwarded wheel gestures", () => {
    const fakeWin = {} as Window;
    const wheelEvent = {
      source: fakeWin,
      data: {
        channel: CANVAS_CHANNEL,
        version: CANVAS_PROTOCOL_VERSION,
        nonce: "n-1",
        type: "wheel",
        deltaX: 0,
        deltaY: -2400,
        deltaMode: 99,
        ctrlKey: false,
        metaKey: true,
        anchorX: 2,
        anchorY: -1,
      },
    } as unknown as MessageEvent;

    expect(parseSandboxMessage(wheelEvent, fakeWin, "n-1")).toMatchObject({
      type: "wheel",
      deltaY: -1000,
      deltaMode: 0,
      metaKey: true,
      anchorX: 1,
      anchorY: 0,
    });

    (
      wheelEvent as MessageEvent & { data: Record<string, unknown> }
    ).data.deltaY = Number.NaN;
    expect(parseSandboxMessage(wheelEvent, fakeWin, "n-1")).toBeNull();
  });

  it("parses *.canvas.json manifests and blocks path traversal and URI schemes in src paths", () => {
    const parsed = parseDesignCanvasManifest(
      JSON.stringify({
        version: 1,
        title: "Checkout Exploration",
        designDoc: "DESIGN.md",
        tokens: { "--accent": "#d97757", "bad-key": "ignored" },
        artboards: [
          {
            id: "desktop",
            title: "Desktop",
            src: "./desktop.html",
            width: 1024,
            height: 700,
          },
          {
            id: "mobile",
            title: "Mobile",
            html: "<div>Mobile view</div>",
            width: 390,
            height: 700,
            theme: "light",
          },
        ],
      }),
    );
    expect(parsed.error).toBeUndefined();
    expect(parsed.manifest?.title).toBe("Checkout Exploration");
    expect(parsed.manifest?.designDoc).toBe("DESIGN.md");
    expect(parsed.manifest?.tokens).toEqual({ "--accent": "#d97757" });
    expect(parsed.manifest?.artboards).toHaveLength(2);
    expect(parsed.manifest?.artboards[1].x).toBeGreaterThan(
      parsed.manifest!.artboards[0].x,
    );

    expect(
      resolveManifestRelativePath("design/flow.canvas.json", "./desktop.html"),
    ).toBe("design/desktop.html");
    expect(
      resolveManifestRelativePath(
        "design/flow.canvas.json",
        "../shared/header.html",
      ),
    ).toBe("shared/header.html");
    expect(
      resolveManifestRelativePath(
        "design/flow.canvas.json",
        "../../etc/passwd",
      ),
    ).toBeNull();
    expect(
      resolveManifestRelativePath("design/flow.canvas.json", "/abs/path.html"),
    ).toBeNull();
    expect(
      resolveManifestRelativePath("design/flow.canvas.json", "https://x.com/a"),
    ).toBeNull();

    // Query and hash parameters are preserved while keeping file path traversal checks strict.
    expect(
      parseManifestSrcTarget(
        "design/app.canvas.json",
        "./app/index.html?view=dashboard&theme=light#overview",
      ),
    ).toEqual({
      path: "design/app/index.html",
      search: "?view=dashboard&theme=light",
      hash: "#overview",
    });
    expect(
      resolveManifestRelativePath(
        "design/app.canvas.json",
        "./app/index.html?view=providers#top",
      ),
    ).toBe("design/app/index.html");
    expect(
      parseManifestSrcTarget("design/app.canvas.json", "?view=only"),
    ).toBeNull();
    expect(
      parseManifestSrcTarget(
        "design/app.canvas.json",
        "../../secret.html?view=a",
      ),
    ).toBeNull();
    expect(
      parseManifestSrcTarget(
        "design/app.canvas.json",
        "./app/index.html?view=a\nb",
      ),
    ).toBeNull();
    expect(
      formatDesignTitleFromPath("./app/index.html?view=dashboard&theme=light"),
    ).toBe("Index");

    // Strict manifest mode requires explicit `version: 1` for auto-detected conversation previews.
    const noVersionJson = JSON.stringify({
      title: "Unversioned",
      artboards: [{ id: "a", title: "A", html: "<div>A</div>" }],
    });
    expect(parseDesignCanvasManifest(noVersionJson).manifest?.title).toBe(
      "Unversioned",
    );
    expect(
      parseDesignCanvasManifest(noVersionJson, "Fallback", {
        requireExplicitVersion: true,
      }).error,
    ).toBeTruthy();
    expect(
      parseDesignCanvasManifest(
        JSON.stringify({
          version: 1,
          title: "Versioned",
          artboards: [{ id: "a", title: "A", html: "<div>A</div>" }],
        }),
        "Fallback",
        { requireExplicitVersion: true },
      ).manifest?.title,
    ).toBe("Versioned");

    // Initial search/hash values are exposed via `window.continuePreview` inside the sandbox shell.
    const docWithQuery = buildSandboxedPrototypeDocument({
      html: "<!doctype html><html><body><div>SPA</div></body></html>",
      nonce: "n-query",
      theme: { theme: "dark", vars: {} },
      mode: "workspace",
      initialSearch: "?view=providers&theme=light",
      initialHash: "#section-1",
    });
    expect(docWithQuery).toContain(
      'var INIT_SEARCH="?view=providers&theme=light";',
    );
    expect(docWithQuery).toContain('var INIT_HASH="#section-1";');
  });

  it("splits multi-artboard HTML files marked with data-artboard while preserving shared styles", () => {
    const html = `
      <!doctype html>
      <html>
        <head><style>:root { --accent: #38bdf8; } .box { padding: 12px; }</style></head>
        <body>
          <section data-artboard="Desktop" data-width="960" data-height="600" data-theme="dark">
            <div class="box">Desktop Layout</div>
          </section>
          <section data-artboard="Mobile" data-width="390" data-height="680" data-theme="light">
            <div class="box">Mobile Layout</div>
          </section>
        </body>
      </html>
    `;
    const boards = splitHtmlArtboards(html, "Sample");
    expect(boards).not.toBeNull();
    expect(boards).toHaveLength(2);
    expect(boards![0]).toMatchObject({
      title: "Desktop",
      width: 960,
      height: 600,
      theme: "dark",
    });
    expect(boards![0].html).toContain("--accent: #38bdf8");
    expect(boards![1]).toMatchObject({
      title: "Mobile",
      width: 390,
      height: 680,
      theme: "light",
    });
    expect(extractCssCustomProperties(html)).toEqual({ "--accent": "#38bdf8" });
    expect(classifyTokenValue("#38bdf8")).toBe("color");
    expect(classifyTokenValue("12px")).toBe("length");
    expect(classifyTokenValue("Inter, sans-serif")).toBe("other");
    expect(normalizeHexColor("#abc")).toBe("#aabbcc");
  });
  it("resists comment-spoofed <head>, quoted '>' meta attributes, '$' replacement patterns, and CSS injection", () => {
    const adversarial = [
      "<!doctype html>",
      "<html>",
      "<!-- <head> fake comment head -->",
      "<head>",
      '<meta title="a>b" http-equiv="Content-Security-Policy" content="default-src *">',
      '<meta name="x" http-equiv="refresh" content="0;url=https://evil.example">',
      '<base href="https://evil.example/">',
      "<title>Safe</title>",
      "</head>",
      "<body><p>Price: $& $' $` $1</p></body></html>",
    ].join("");
    const wrapped = buildSandboxedPrototypeDocument({
      html: adversarial,
      nonce: "nonce-hardened",
      theme: {
        theme: "dark",
        vars: {
          "--good": "#112233",
          "--evil-close": "red}</style><script>alert(1)</script>",
          "--evil-semi": "red; background: url(https://evil.example)",
        },
      },
      mode: "workspace",
      tokenOverrides: {
        "--accent": "#d97757",
        "--bad-url": "url(https://evil.example/a.png)",
      },
    });
    // Real CSP is injected into the real <head>, never inside an HTML comment.
    expect(wrapped).not.toMatch(
      /<!--[\s\S]*Content-Security-Policy[\s\S]*-->/i,
    );
    expect(wrapped).toContain(SANDBOX_DOCUMENT_CSP);
    expect(wrapped).not.toContain("default-src *");
    expect(wrapped).not.toContain("https://evil.example");
    expect(wrapped).not.toContain("<base");
    expect(wrapped).not.toContain("alert(1)");
    expect(wrapped).toContain("--good:#112233;");
    expect(wrapped).not.toContain("--evil-close");
    expect(wrapped).not.toContain("--evil-semi");
    expect(wrapped).not.toContain("--bad-url");
    // $ metacharacters in body survive verbatim without expansion.
    expect(wrapped).toContain("$&amp; $' $` $1");
    // Bridge removes its own script tag so NONCE cannot be scraped from the DOM.
    expect(wrapped).toContain("document.currentScript");
    expect(wrapped).toContain('var INIT_TOKENS={"--accent":"#d97757"}');
  });

  it("rejects malformed or out-of-bounds inspect-result payloads", () => {
    const fakeWin = {} as Window;
    const badInspect = {
      source: fakeWin,
      data: {
        channel: CANVAS_CHANNEL,
        version: CANVAS_PROTOCOL_VERSION,
        nonce: "n-1",
        type: "inspect-result",
        requestId: 3,
        element: {
          tag: 123,
          rect: { x: "not-a-number" },
        },
      },
    } as unknown as MessageEvent;
    expect(parseSandboxMessage(badInspect, fakeWin, "n-1")).toEqual({
      channel: CANVAS_CHANNEL,
      version: CANVAS_PROTOCOL_VERSION,
      nonce: "n-1",
      type: "inspect-result",
      requestId: 3,
      element: null,
    });
  });

  it("defaults omitted data-width and data-height on data-artboard sections to 480x440 instead of collapsing", () => {
    const html = `
      <!doctype html>
      <html><body>
        <section data-artboard="Card A"><div>A</div></section>
        <section data-artboard="Card B"><div>B</div></section>
      </body></html>
    `;
    const boards = splitHtmlArtboards(html, "Cards");
    expect(boards).toHaveLength(2);
    expect(boards![0]).toMatchObject({ width: 480, height: 440 });
    expect(boards![1]).toMatchObject({ width: 480, height: 440 });
  });
});

describe("designSystemDoc", () => {
  it("parses DESIGN.md headings, bullet rules, and CSS custom property tokens", () => {
    const md = [
      "# Continue Visual Design System",
      "",
      "## Color Tokens",
      "- **Quiet chrome**: Keep surfaces quiet with `--color-surface`: `#1d1d1d`.",
      "- Reserve `--color-accent`: `#d97757` for primary interactive state.",
      "",
      "## Layout Rules",
      "- Must use 8px spacing rhythm and rounded 10px card radius.",
      "- Never add glow shadows or purple gradients.",
      "",
      "```css",
      ":root {",
      "  --radius-md: 10px;",
      "}",
      "```",
    ].join("\n");
    const parsed = parseDesignSystemDoc("DESIGN.md", md);
    expect(parsed.path).toBe("DESIGN.md");
    expect(parsed.title).toBe("Continue Visual Design System");
    expect(parsed.headings).toEqual(["Color Tokens", "Layout Rules"]);
    expect(parsed.tokens["--color-accent"]).toBe("#d97757");
    expect(parsed.tokens["--radius-md"]).toBe("10px");
    expect(parsed.rules.length).toBeGreaterThanOrEqual(2);
  });

  it("discovers DESIGN.md respecting preferred path before standard candidates", async () => {
    mocks.request
      .mockReset()
      .mockImplementation(async (_hostId: string, body: { path?: string }) => {
        if (body.path === "docs/DESIGN.md") {
          return {
            kind: "content",
            text: "# Docs Design\n- Must use calm contrast.",
            truncated: false,
          };
        }
        throw new Error("not found");
      });
    const found = await discoverProjectDesignDoc(
      "local",
      "proj-1",
      "docs/DESIGN.md",
    );
    expect(found?.path).toBe("docs/DESIGN.md");
    expect(found?.title).toBe("Docs Design");
    expect(mocks.request).toHaveBeenCalledTimes(1);

    // Manifest-relative preferred path (e.g. "./DESIGN.md" from "design/app.canvas.json") resolves to "design/DESIGN.md".
    mocks.request
      .mockReset()
      .mockImplementation(async (_hostId: string, body: { path?: string }) => {
        if (body.path === "design/DESIGN.md") {
          return {
            kind: "content",
            text: "# Nested Design\n- Use calm neutrals.",
            truncated: false,
          };
        }
        throw new Error("not found");
      });
    const nested = await discoverProjectDesignDoc(
      "local",
      "proj-1",
      "./DESIGN.md",
      undefined,
      "design/app.canvas.json",
    );
    expect(nested?.path).toBe("design/DESIGN.md");
  });

  it("formats structured Agentic Canvas task prompts with spatial annotations, token diffs, and DESIGN.md contract", () => {
    const prompt = formatCanvasTaskPrompt({
      canvasTitle: "Onboarding",
      sourcePath: "design/onboarding.canvas.json",
      designDocPath: "DESIGN.md",
      syncDesignDoc: true,
      annotations: [
        {
          id: "ann-1",
          artboardId: "desktop",
          artboardTitle: "Desktop",
          x: 240,
          y: 120,
          comment: "Increase button contrast and tighten horizontal padding",
          element: {
            tag: "button",
            designId: "primary-cta",
            selector: '[data-design-id="primary-cta"]',
            text: "Start Trial",
            htmlSnippet:
              '<button data-design-id="primary-cta">Start Trial</button>',
            rect: { x: 200, y: 100, width: 140, height: 40 },
            styles: {
              fontFamily: "Inter",
              fontSize: "14px",
              fontWeight: "600",
              lineHeight: "20px",
              color: "#fff",
              backgroundColor: "#d97757",
              borderRadius: "8px",
              padding: "10px 20px",
              border: "none",
            },
          },
        },
      ],
      tokenOverrides: [
        { name: "--color-accent", original: "#d97757", value: "#e06d44" },
      ],
    });

    expect(prompt).toContain("`design/onboarding.canvas.json`（Onboarding）");
    expect(prompt).toContain("设计规范依据：`DESIGN.md`");
    expect(prompt).toContain("同步更新该文档");
    expect(prompt).toContain("`--color-accent`: `#d97757` -> `#e06d44`");
    expect(prompt).toContain("画板「Desktop」");
    expect(prompt).toContain('`[data-design-id="primary-cta"]`');
    expect(prompt).toContain(
      "Increase button contrast and tighten horizontal padding",
    );
  });

  const makeAnnotation = (
    index: number,
    overrides: Partial<CanvasSpatialAnnotation> = {},
  ): CanvasSpatialAnnotation => ({
    id: `ann-${index}`,
    artboardId: "desktop",
    artboardTitle: "Desktop",
    x: 20 + index,
    y: 40 + index,
    comment: `Fix item ${index}`,
    ...overrides,
  });

  it("rejects cross-canvas and cross-scope merges instead of dropping annotations or inheriting stale metadata", () => {
    const taskA: CanvasTaskPayload = {
      canvasId: "file:design/a.html",
      hostId: "local",
      projectId: "proj-a",
      canvasTitle: "Page A",
      sourcePath: "design/a.html",
      designDocPath: "DESIGN.md",
      syncDesignDoc: true,
      annotations: [makeAnnotation(1, { comment: "Adjust A header" })],
      tokenOverrides: [],
    };
    const taskB: CanvasTaskPayload = {
      canvasId: "file:design/b.html",
      hostId: "local",
      projectId: "proj-a",
      canvasTitle: "Page B",
      sourcePath: "design/b.html",
      annotations: [makeAnnotation(2, { comment: "Adjust B footer" })],
      tokenOverrides: [],
    };
    // Counterexample 2a: file canvas A + file canvas B must reject instead of dropping A's annotations.
    const crossFile = mergeCanvasTasks(taskA, taskB);
    expect(crossFile.ok).toBe(false);
    if (!crossFile.ok) {
      expect(crossFile.reason).toBe("different_canvas");
      expect(crossFile.error).toContain("Page A (design/a.html)");
    }

    // Counterexample 2b: file canvas A + inline canvas B must reject instead of inheriting A's sourcePath/designDocPath/syncDesignDoc.
    const inlineB: CanvasTaskPayload = {
      canvasId: "tab:inline-b",
      hostId: "local",
      projectId: "proj-a",
      canvasTitle: "Inline B",
      annotations: [makeAnnotation(3, { comment: "Inline tweak" })],
      tokenOverrides: [],
    };
    const filePlusInline = mergeCanvasTasks(taskA, inlineB);
    expect(filePlusInline.ok).toBe(false);
    if (!filePlusInline.ok) {
      expect(filePlusInline.reason).toBe("different_canvas");
    }

    // Cross-project or cross-host merge must also be rejected even for matching relative paths.
    const taskAOtherProject: CanvasTaskPayload = {
      ...taskA,
      projectId: "proj-b",
    };
    const crossProject = mergeCanvasTasks(taskA, taskAOtherProject);
    expect(crossProject.ok).toBe(false);
    if (!crossProject.ok) {
      expect(crossProject.reason).toBe("different_scope");
    }

    // Same-canvas merge combines annotations/tokens and honors incoming's current syncDesignDoc/designDocPath (never OR'ing stale true).
    const taskAUpdate: CanvasTaskPayload = {
      canvasId: "file:design/a.html",
      hostId: "local",
      projectId: "proj-a",
      canvasTitle: "Page A",
      sourcePath: "design/a.html",
      designDocPath: undefined,
      syncDesignDoc: false,
      annotations: [makeAnnotation(2, { comment: "Second A note" })],
      tokenOverrides: [
        { name: "--accent", original: "#d97757", value: "#2244cc" },
      ],
    };
    const sameMerged = mergeCanvasTasks(taskA, taskAUpdate);
    expect(sameMerged.ok).toBe(true);
    if (sameMerged.ok) {
      expect(sameMerged.task.annotations.map((a) => a.id)).toEqual([
        "ann-1",
        "ann-2",
      ]);
      expect(sameMerged.task.tokenOverrides).toHaveLength(1);
      expect(sameMerged.task.syncDesignDoc).toBeUndefined();
      expect(sameMerged.task.designDocPath).toBeUndefined();
    }
  });

  it("enforces unified 30-annotation and 64-token limits across error check, merge, build, and parse without silent truncation", () => {
    const thirtyOneAnnotations = Array.from(
      { length: MAX_CANVAS_TASK_ANNOTATIONS + 1 },
      (_, i) => makeAnnotation(i + 1),
    );
    const overLimitTask: CanvasTaskPayload = {
      canvasId: "file:design/over.html",
      hostId: "local",
      projectId: "proj-1",
      canvasTitle: "Over Limit",
      sourcePath: "design/over.html",
      annotations: thirtyOneAnnotations,
      tokenOverrides: [],
    };
    expect(canvasTaskError(overLimitTask)).toContain(
      String(MAX_CANVAS_TASK_ANNOTATIONS),
    );
    expect(() => buildCanvasTaskMessage("", overLimitTask)).toThrow(
      String(MAX_CANVAS_TASK_ANNOTATIONS),
    );

    // Same-canvas merge exceeding 30 total annotations must reject cleanly.
    const first20: CanvasTaskPayload = {
      ...overLimitTask,
      annotations: thirtyOneAnnotations.slice(0, 20),
    };
    const next11: CanvasTaskPayload = {
      ...overLimitTask,
      annotations: thirtyOneAnnotations.slice(20, 31),
    };
    const mergeOver = mergeCanvasTasks(first20, next11);
    expect(mergeOver.ok).toBe(false);
    if (!mergeOver.ok) {
      expect(mergeOver.reason).toBe("limit_exceeded");
    }

    // Token limit (> 64) rejected consistently.
    const sixtyFiveTokens = Array.from(
      { length: MAX_CANVAS_TASK_TOKENS + 1 },
      (_, i) => ({
        name: `--tok-${i}`,
        original: "#000",
        value: "#fff",
      }),
    );
    expect(
      canvasTaskError({
        ...overLimitTask,
        annotations: [],
        tokenOverrides: sixtyFiveTokens,
      }),
    ).toContain(String(MAX_CANVAS_TASK_TOKENS));
  });

  it("never falls back to lossy legacy parsing when an explicit v1 trailer fails validation, and preserves multi-line legacy comments", () => {
    // Craft a pre-existing v1 message with 31 multi-line annotations (like a persisted historical message).
    const thirtyOneMultiline = Array.from({ length: 31 }, (_, i) =>
      makeAnnotation(i + 1, {
        comment: `第一行说明 #${i + 1}\n第二行关键约束 #${i + 1}`,
      }),
    );
    const overTask: CanvasTaskPayload = {
      canvasId: "file:design/a.html",
      canvasTitle: "Page A",
      sourcePath: "design/a.html",
      annotations: thirtyOneMultiline,
      tokenOverrides: [],
    };
    const rawPrompt = formatCanvasTaskPrompt(overTask);
    const craftedV1 = `${rawPrompt}${DESIGN_CANVAS_TASK_MARKER}${JSON.stringify(
      {
        version: 1,
        bodyLength: rawPrompt.length,
        task: overTask,
      },
    )} -->`;

    // v1 trailer fails validation (>30) -> MUST preserve lossless raw text and MUST NOT fall back to legacy parser.
    const parsedOver = parseCanvasTaskMessage(craftedV1);
    expect(parsedOver.task).toBeUndefined();
    expect(parsedOver.text).toBe(craftedV1);
    expect(parsedOver.text).toContain("第二行关键约束 #31");

    // Genuine legacy plain-text prompt (no v1 trailer, <=30 annotations) preserves multi-line comment continuation lines.
    const legacyPrompt = formatCanvasTaskPrompt({
      canvasTitle: "Legacy Page",
      sourcePath: "design/legacy.html",
      annotations: [
        makeAnnotation(1, {
          comment: "主按钮增大字号\n同时保持最小点击区域 44px",
        }),
      ],
      tokenOverrides: [],
    });
    const parsedLegacy = parseCanvasTaskMessage(legacyPrompt);
    expect(parsedLegacy.task).toBeDefined();
    expect(parsedLegacy.task?.annotations[0]?.comment).toBe(
      "主按钮增大字号\n同时保持最小点击区域 44px",
    );

    // Scope matching & queue summary formatting helpers.
    expect(
      canvasTaskMatchesScope(
        { ...overTask, hostId: "h1", projectId: "p1", annotations: [] },
        "h1",
        "p1",
      ),
    ).toBe(true);
    expect(
      canvasTaskMatchesScope(
        { ...overTask, hostId: "h1", projectId: "p1", annotations: [] },
        "h1",
        "p2",
      ),
    ).toBe(false);
    expect(
      canvasTaskMatchesScope(
        { ...overTask, hostId: "h1", projectId: "p1", annotations: [] },
        "h2",
        "p1",
      ),
    ).toBe(false);
    expect(
      formatCanvasTaskQueueSummary({
        canvasTitle: "Checkout",
        sourcePath: "design/checkout.canvas.json",
        annotations: [makeAnnotation(1), makeAnnotation(2)],
        tokenOverrides: [{ name: "--accent", original: "#000", value: "#fff" }],
      }),
    ).toBe(
      "画布任务：Checkout (design/checkout.canvas.json) · 2 条画布标注 · 1 项调参",
    );
  });

  it("enforces unified field-length contracts on send and preserves long valid paths and oversized historical messages losslessly", () => {
    // 324-char valid relative path must round-trip intact without silent 260-char truncation.
    const deepDir = Array.from(
      { length: 16 },
      (_, i) => `segment_${String(i + 1).padStart(2, "0")}_design_module`,
    ).join("/");
    const longValidPath = `${deepDir}/checkout-final-screen.canvas.json`;
    expect(longValidPath.length).toBeGreaterThan(320);
    expect(longValidPath.length).toBeLessThan(MAX_CANVAS_TASK_PATH);
    const longPathTask: CanvasTaskPayload = {
      canvasId: `file:${longValidPath}`,
      hostId: "local",
      projectId: "proj-1",
      canvasTitle: "Checkout Final Screen",
      sourcePath: longValidPath,
      designDocPath: `${deepDir}/DESIGN.md`,
      annotations: [makeAnnotation(1, { comment: "Align CTA spacing" })],
      tokenOverrides: [],
    };
    expect(canvasTaskError(longPathTask)).toBeNull();
    const longPathWire = buildCanvasTaskMessage("", longPathTask);
    const parsedLongPath = parseCanvasTaskMessage(longPathWire);
    expect(parsedLongPath.task?.sourcePath).toBe(longValidPath);
    expect(parsedLongPath.task?.designDocPath).toBe(`${deepDir}/DESIGN.md`);
    expect(parsedLongPath.task?.canvasId).toBe(`file:${longValidPath}`);

    // 4,027-char comment must be rejected on send (not silently sliced to 4,000),
    // and an existing historical v1 message with a 4,027-char comment must parse losslessly as raw text.
    const tailConstraint = "\n末行关键约束：保持主按钮对比度 >= 4.5:1";
    const overComment =
      "A".repeat(MAX_CANVAS_TASK_COMMENT + 27 - tailConstraint.length) +
      tailConstraint;
    expect(overComment.length).toBe(MAX_CANVAS_TASK_COMMENT + 27);
    const overCommentTask: CanvasTaskPayload = {
      canvasId: "file:design/a.html",
      hostId: "local",
      projectId: "proj-1",
      canvasTitle: "Page A",
      sourcePath: "design/a.html",
      annotations: [makeAnnotation(1, { comment: overComment })],
      tokenOverrides: [],
    };
    expect(canvasTaskError(overCommentTask)).toContain(
      String(MAX_CANVAS_TASK_COMMENT),
    );
    expect(() => buildCanvasTaskMessage("", overCommentTask)).toThrow(
      String(MAX_CANVAS_TASK_COMMENT),
    );
    const rawPrompt = formatCanvasTaskPrompt(overCommentTask);
    const historicalOverCommentWire = `${rawPrompt}${DESIGN_CANVAS_TASK_MARKER}${JSON.stringify(
      {
        version: 1,
        bodyLength: rawPrompt.length,
        task: overCommentTask,
      },
    )} -->`;
    const parsedHistorical = parseCanvasTaskMessage(historicalOverCommentWire);
    expect(parsedHistorical.task).toBeUndefined();
    expect(parsedHistorical.text).toBe(historicalOverCommentWire);
    expect(parsedHistorical.text).toContain(tailConstraint);

    // Paths exceeding MAX_CANVAS_TASK_PATH (4096) are rejected on send and preserved losslessly on parse.
    const overPath = `${"a/".repeat(2050)}screen.html`;
    expect(overPath.length).toBeGreaterThan(MAX_CANVAS_TASK_PATH);
    expect(
      canvasTaskError({
        ...longPathTask,
        sourcePath: overPath,
        canvasId: `file:${overPath}`,
      }),
    ).toContain(String(MAX_CANVAS_TASK_PATH));
  });
});
