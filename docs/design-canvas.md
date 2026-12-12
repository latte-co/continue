# Agentic Design Canvas & Inline Prototype Preview

This document specifies Continue's **Agentic Design Canvas** and **Inline Interactive Prototype Preview** subsystem: an end-to-end human-agent visual design workflow spanning the conversation transcript, the right-hand workspace canvas, project-owned `DESIGN.md` design system contracts, and Continue's platform skill layer.

---

## 1. Goals and Non-Goals

### Goals

1. **In-conversation interactive preview (`MessageContent`)**: Render self-contained interactive prototypes (A/B variant switchers, dark/light comparisons, micro-interaction cards, design canvas summaries) directly inside assistant replies without breaking strict WebView CSP, Tauri IPC boundaries, or `AnnotationUI` prose character offsets.
2. **Zero-chrome Agentic Design Canvas (`Workspace` `kind: "canvas"`)**: Provide a first-class right-hand workspace tab (`</> <Title>`) with:
   - Single-prototype full-bleed mode and multi-artboard infinite canvas mode (pan, zoom, fit-to-view, responsive width resize).
   - **Interact** mode (normal clicks/hover/state inside the prototype), **Annotate** mode (cross-sandbox element picking, computed style inspection, spatial numbered pins, and direct CSS custom property / token tuning), and **Pan** mode (grab-to-pan across multi-artboard canvases).
   - **Agentic feedback loop**: Batch spatial design annotations + live token overrides + optional `DESIGN.md` contract references and dispatch them directly back to the main conversation composer (stage into `DraftStore` or explicitly send when connected) so the Agent can apply targeted edits and trigger live canvas hot-reload via `TurnChanges`.
3. **First-class `DESIGN.md` integration**: Automatically discover project `DESIGN.md` (and `tokens.css` when present), surface a design-system contract badge/drawer inside the Design Canvas, attach `DESIGN.md` context to dispatched design review tasks, and guide agents through a built-in platform skill (`platform:continue-design-canvas`) to align prototypes with `DESIGN.md` rules and tokens.
4. **Local and SSH protocol parity**: Every file-backed `.html` prototype, `*.canvas.json` multi-artboard manifest, and `DESIGN.md` contract is loaded through Continue's existing bounded host RPCs (`read_file`, `files`, `preview_source`) over the `0600` Unix socket / OpenSSH bridge. No public TCP server, no remote HTTP daemon, and no `unsafe` Rust are introduced.

### Non-Goals

- Replacing vector CAD tools (pen tool, boolean paths, arbitrary SVG path editing). The Agent writes and edits real HTML/CSS/JS; the human compares, inspects, tunes tokens, pins spatial tasks, and approves.
- Allowing untrusted prototype code to execute arbitrary external network requests, access `window.__TAURI_INTERNALS__`, or mutate project files directly from inside the sandbox.
- Auto-sending prompts from inside untrusted prototype code (`window.continuePreview.sendDecision` only stages a draft into the composer; direct sending is strictly an explicit host-UI toolbar action).

---

## 2. System Architecture

```
Agent (Claude / Codex / Traex / OpenCode / Cursor)
  │  guided by platform:continue-design-canvas + project DESIGN.md
  │
  ├── Inline compact prototype:  ```prototype  /  ```html preview  /  ```canvas
  └── File-backed workbench:     *.html  /  *.canvas.json  (referenced inline in chat)
                                      │
                                      ▼
               Unified Sandbox & Protocol Core (prototypeSandbox.ts)
      ┌───────────────────────────────┴───────────────────────────────┐
      │                                                               │
      ▼                                                               ▼
Conversation Inline Card                                Right-Hand Workspace Tab
(PrototypePreview.tsx in MessageContent)                (DesignCanvasPane.tsx, kind: "canvas")
  • Compact, auto-height (120px–720px)                    • Zero-chrome full-bleed or multi-artboard
  • Streaming guard (deferred mount until complete)       • Infinite pan / zoom / fit / width resize
  • Mode toggle: Preview / Source / Open in Canvas        • Interact / Annotate / Pan modes
  • Light-DOM textContent invariant for AnnotationUI      • DOM Inspector overlay + computed styles
  • Inline `</>` chip for *.html & *.canvas.json          • Numbered spatial annotation pins
                                                          • Live CSS Token Studio (ColorField / Slider)
                                                          • DESIGN.md contract drawer & link
                                                          • TurnChanges auto hot-reload
                                                                      │
                                                                      ▼
                                                        Agentic Task Dispatch
                                                        (DraftStore -> Composer -> Send)
                                                        Structured Markdown + DESIGN.md + Token Diff
```

---

## 3. Data Formats & Discovery Contracts

All design artifacts live as ordinary, Git-friendly text files inside the project root (or inline fenced blocks inside conversation events). No proprietary binary format or extra SQLite schema is required.

### 3.1 Inline Markdown Fences

| Fence Syntax | Default Inline Behavior | Right-Hand Canvas Action |
| --- | --- | --- |
| ```` ```prototype ```` or ```` ```html preview ```` or ```` ```html prototype ```` | Renders `<PrototypePreview variant="inline" />` automatically once complete. Supports optional fence title metadata (e.g. ```` ```html preview title="Theme A/B" ````). | **Open in Canvas** promotes the inline HTML into a `kind: "canvas"` workspace tab (`source.type = "inline"`). |
| ```` ```canvas ```` | Parses a JSON `DesignCanvasManifest` inline and renders a compact interactive multi-artboard summary card with clickable artboard switcher. | **Open in Canvas** opens the full multi-artboard `DesignCanvasPane`, centered on the active artboard (`focusArtboardId`). |
| ```` ```html ```` (plain, without `preview`/`prototype` meta) | Stays a normal source code block (avoiding noisy auto-execution for code snippets), with an opt-in **Preview** toggle in the code block header. | Clicking **Open in Canvas** promotes it when previewed. |

### 3.2 File-Backed Single-File Prototypes (`*.html`, `*.htm`)

- Inline file references in assistant messages (`` `path/to/proto.html` `` or Markdown links) render with the `</>` (`Code2`) icon when `openCanvasFile` is wired.
- **Inline thumbnail preview strip (`CanvasFilePreviewStrip`)**: When an assistant reply mentions local `.html` or `*.canvas.json` project paths, Continue lazily reads up to 4 unique referenced files (bounded by `MAX_INLINE_PROTOTYPE_BYTES` / `MAX_CANVAS_MANIFEST_BYTES`, skipping missing/binary/oversized files silently) and renders compact scaled-down sandboxed thumbnail cards directly beneath the message. All visible card labels render via CSS `attr(data-label)` so `AnnotationUI` light-DOM `textContent` offsets stay unchanged.
- **Multi-option opener for `.html` files**:
  - **Left-click** on an `.html` inline chip or Markdown link opens a compact anchored chooser menu right below the chip with **Open in Canvas (使用画布打开)**, **Open in Browser (在浏览器中打开)** (local host via Tauri `open_path`), and **Open Source (打开源码)**, plus VS Code / Save As / Copy actions.
  - **Thumbnail cards** expose matching quick buttons (`画布`, `浏览器` on local host, `源码`), and both `WorkspaceFiles` and the active `DesignCanvasPane` topbar also expose **Open in Browser** for local file-backed `.html` documents.
  - **`*.canvas.json` manifests** keep direct one-click opening into the right-hand Design Canvas (with **Open Source** on right-click and on the thumbnail card).
- Inside a single `.html` file, an author or Agent may declare multiple artboards using `<section data-artboard="Option A" data-width="480" data-height="420">` (or `data-artboard-title`). When 2+ `data-artboard` markers are present, the canvas automatically switches into multi-artboard mode while preserving shared `<style>` and `<script>` blocks.
- Note on HTML compatibility: any self-contained HTML file (inline CSS/JS, data/blob images) renders in Design Canvas; HTML files relying on external relative scripts/stylesheets, `fetch()` API calls, CDN fonts/scripts, or navigation cannot load external resources under the offline `connect-src 'none'` / `script-src 'unsafe-inline'` sandbox CSP, which is why **Open in Browser** is offered alongside **Open in Canvas**.

### 3.3 Collapsible Canvas Task Chips (`CanvasTaskSummary`)

- Spatial annotations and token diffs staged from `DesignCanvasPane` into the main conversation Composer (or sent directly) are stored as a structured `CanvasTaskPayload` in `DraftStore` and serialized on the wire via `buildCanvasTaskMessage()` (human-readable Markdown specification for the Agent + bounded `<!-- continue-canvas-task:v1 {...} -->` trailer).
- Both the Composer and persisted `UserMessage` bubbles collapse the verbose Markdown block into a compact chip (`N 条画布标注 · M 项调参`) with an expandable `AnnotationPopover` matching Continue's text annotation (`AnnotationSummary`) and forwarded quote (`ForwardedQuoteSummary`) UX. Legacy plain-text canvas task prompts without the trailer are also parsed and collapsed automatically, while **Copy Message** preserves the full original prompt verbatim.

### 3.4 Multi-Artboard Canvas Manifest (`*.canvas.json`)

```json
{
  "version": 1,
  "title": "Continue Theme & Subbar Design",
  "designDoc": "DESIGN.md",
  "tokens": {
    "--color-canvas": "#161514",
    "--color-text": "#F2F0EC",
    "--radius-card": "10px"
  },
  "artboards": [
    {
      "id": "current",
      "title": "Current Continue",
      "src": "./boards/current.html",
      "x": 0,
      "y": 0,
      "width": 520,
      "height": 440,
      "theme": "dark"
    },
    {
      "id": "scheme-d",
      "title": "Option D - Flat Borderless",
      "html": "<!doctype html>...",
      "x": 580,
      "y": 0,
      "width": 520,
      "height": 440,
      "theme": "dark"
    }
  ]
}
```

Field rules:
- `version`: Must be `1`.
- `title`: Displayed in the workspace tab and inline summary card.
- `designDoc` (optional): Project-relative path (or manifest-relative path such as `./DESIGN.md`) to the governing design specification (defaults to auto-discovered `DESIGN.md` / `design.md` if present at project root).
- `tokens` (optional): Shared CSS custom properties injected directly onto `document.documentElement.style` in every artboard and editable live in the Token Studio.
- `artboards` (1 to 16 entries): Each artboard supplies either `src` (project-relative `.html` resolved relative to the manifest directory; `..` escaping project root and URI schemes are rejected) or inline `html`, plus optional `x`, `y`, `width` (clamped `240..2400`), `height` (clamped `160..2400`), and `theme` (`"dark" | "light" | "inherit"`).

### 3.5 `DESIGN.md` Integration

`DESIGN.md` is treated as the authoritative design-system contract for a repository:

1. **Auto-discovery**: When opening any `kind: "canvas"` tab for a project (or when a `*.canvas.json` declares `designDoc`), Continue resolves `designDoc` (relative to the manifest directory first, falling back to project-root `DESIGN.md`, `design.md`, or `docs/DESIGN.md` via read-only `read_file`).
2. **Token & Rule Extraction (`designSystemDoc.ts`)**:
   - Extracts declared CSS custom properties (hex colors, radii, heights, font tokens) and key headings/constraints from `DESIGN.md`.
   - Displays a compact **`DESIGN.md`** status pill in the canvas floating toolbar showing whether the project contract is linked, with a one-click drawer preview and **Open DESIGN.md** jump to the file tab.
3. **Contract-aware Agentic Dispatch**:
   - When the user dispatches spatial annotations or token adjustments back to the conversation, the structured task payload explicitly cites the linked `DESIGN.md` path (and optional rule summary / token diff) so the Agent keeps every revision compliant with the repository's design system, and can also propose updates back to `DESIGN.md` when the sync toggle is checked.

---

## 4. Security & Sandboxing Model

### 4.1 CSP & WebView Isolation

- Main WebView CSP (`apps/desktop/src-tauri/tauri.conf.json`) keeps `script-src 'self'` and `object-src 'none'` strictly intact, relaxing only `frame-src` to `'self' continue-sandbox: http://continue-sandbox.localhost https://continue-sandbox.localhost blob:` so sandboxed `<iframe>` previews can mount isolated documents without enabling `eval`, inline scripts in the main window, or remote frames.
- **Desktop custom URI scheme (`continue-sandbox://`)**: Per W3C CSP3, `blob:` and `srcdoc` iframes inherit their parent document's CSP, which would cause the main WebView's `script-src 'self'` to block inline prototype scripts and the `continue-canvas` bridge in production WKWebView/WebKitGTK/WebView2. To keep the main WebView's strict CSP intact while enabling interactive prototypes, the Tauri shell (`apps/desktop/src-tauri/src/prototype_sandbox.rs`) registers an ephemeral in-memory custom protocol `continue-sandbox` (`continue-sandbox://localhost/<uuid>` on macOS/Linux, `http://continue-sandbox.localhost/<uuid>` on Windows) backed by a bounded LRU/FIFO store (`64` entries, `3 MiB` per document, `32 MiB` total, cleared on main page reload) and serves each document over `GET` with its own standalone offline `Content-Security-Policy` HTTP header. Standalone browser dev/E2E environments without Tauri fall back cleanly to Blob URLs / `srcDoc`.
- Every prototype `<iframe>` is mounted strictly with:
  ```html
  <iframe
    sandbox="allow-scripts"
    referrerpolicy="no-referrer"
  />
  ```
  - **No `allow-same-origin`**: Forces an opaque (`null`) origin. The sandboxed document cannot access `window.parent`, `window.top`, `localStorage`, cookies, or `window.__TAURI_INTERNALS__`.
  - **No `allow-top-navigation`**, **no `allow-popups`**, **no `allow-modals`**, **no `allow-downloads`**.
- **Document-level strict CSP enforcement**: In addition to the HTTP `Content-Security-Policy` header served by `continue-sandbox://`, `prototypeSandbox.ts` parses the HTML with the HTML5 `DOMParser` (preventing HTML-comment `<head>` spoofing, quoted `>` attribute bypasses, and `String.prototype.replace` `$`-metacharacter expansion), strips all author-supplied `<meta http-equiv="Content-Security-Policy">`, `<meta http-equiv="refresh">`, and `<base>` elements, sanitizes injected CSS custom property values, and prepends:
  ```html
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'">
  ```
  This guarantees zero external or local network exfiltration (`fetch`, `XMLHttpRequest`, `WebSocket`, `http://ipc.localhost/`, `continue-sandbox://` re-reads, and external `<img>`/`<script>`/`<link>` are all blocked by the browser engine) while still permitting rich local CSS, inline SVG, Canvas 2D, system fonts (`PingFang SC`, `SF Pro`), and interactive ES6 JavaScript. Verified end-to-end in real macOS `WKWebView` by `scripts/test-prototype-sandbox.py`.

### 4.2 Authenticated Bridge Protocol (`continue-canvas` v1)

All communication between the host React app and each sandboxed `<iframe>` uses a versioned `postMessage` envelope authenticated by a per-mount cryptographic `nonce` (`crypto.randomUUID()`):

- Host verifies `event.source === iframe.contentWindow` AND `event.data?.channel === "continue-canvas"` AND `event.data?.version === 1` AND `event.data?.nonce === instanceNonce`.
- The bridge IIFE captures `window.parent.postMessage` early and immediately removes its own `<script id="__continue_bridge__">` node via `document.currentScript` so untrusted prototype scripts cannot read the nonce from the DOM.
- **Sandbox → Host messages** (runtime schema-validated and bounded in `parseSandboxMessage`):
  - `ready`: Reports parsed `<title>`, detected CSS custom properties (`tokens`), and initial intrinsic size.
  - `resize`: Debounced `ResizeObserver` height updates (clamped to `120..720px` in inline cards; rate-limited to avoid feedback loops).
  - `inspect-result`: Response to `inspect-at` containing validated hit element bounding box (in artboard logical coordinates), tag name, compact CSS selector, `data-design-id`, truncated text/HTML snippet, and key computed styles (`fontFamily`, `fontSize`, `fontWeight`, `lineHeight`, `color`, `backgroundColor`, `borderRadius`, `padding`, `border`).
  - `runtime-error`: Captured `window.onerror` / `unhandledrejection` string (clipped to 512 chars) surfaced as a calm inline `NoticeBanner`.
  - `decision`: Explicit opt-in prototype action (`window.continuePreview.sendDecision(text)`), host rate-limited and deduplicated, which **only stages a draft** in the conversation composer (never auto-submits).
- **Host → Sandbox messages**:
  - `theme`: Synchronizes Continue's live theme (`dark` / `light`) and CSS variable palette snapshot whenever `APPEARANCE_EVENT` fires.
  - `tokens`: Applies live CSS custom property overrides from the Token Studio (`document.documentElement.style.setProperty(k, v)`).
  - `inspect-at`: Asks the sandbox `DesignInspector` to resolve `document.elementFromPoint(x, y)` without needing `allow-same-origin`.

### 4.3 Resource & Performance Bounds

- **Source size limits**: Inline fence max `512 KiB`; file-backed prototype max `2 MiB`; `*.canvas.json` manifest max `256 KiB` with at most `16` artboards.
- **Active sandbox cap (LRU)**: At most `6` inline conversation iframes stay mounted simultaneously; offscreen cards mount lazily via `IntersectionObserver` (disconnected once mounted) and gracefully release registered custom-protocol documents / Blob URLs on unmount or LRU eviction (with one-click reactivation).
- **Context fencing (cross-project / cross-host isolation)**: Canvas tabs remember their originating `(hostId, project)` pair. If the user switches the conversation to a different project or host while an older canvas tab remains open, Continue fences task dispatch (`onDispatchTask`, `onDirectSendTask`, sandbox `decision` drafts), file opening (`onOpenFile`), and `TurnChanges` auto-reload until the active conversation matches the tab's `(hostId, project)`, surfacing a clear warning banner instead of routing tasks into the wrong Agent.
- **Transactional task dispatch & non-destructive reload**: Direct-send snapshots the submitted annotation IDs and token diffs before awaiting send completion, removing only confirmed annotations so edits added mid-flight are preserved. Auto-reload prunes only token overrides that match previously submitted values and never wipes uncommitted token tweaks.
- **Light-DOM `textContent` invariance**: Inline `<PrototypePreview>` keeps the raw code `<pre hidden>` in the light DOM, renders chrome labels via CSS `attr(data-label)` / `aria-label`, and excludes interactive chrome containers in `annotations.ts`, preserving exact character offsets for `AnnotationUI.tsx`.

---

## 5. Agentic Design Loop (Canvas → Conversation → Hot Reload)

The right-hand Design Canvas is an **Agentic Canvas**: every design review action feeds structured, actionable engineering tasks back to the conversation Agent.

### 5.1 Spatial Annotations & Element Picking

1. User switches the canvas mode pill to **Annotate** (or **Pan** for multi-artboard canvas dragging).
2. A transparent `CanvasInteractionShield` covers artboard iframes so pointer move, click, wheel-zoom, and space-drag are handled reliably by the host canvas without iframe event capture.
3. Moving the cursor sends throttled `inspect-at` coordinates to the hovered artboard; the host renders crisp bounding-box highlights and dimension/font readouts on top of the artboard (flipping the tag below the box when near the top edge).
4. Clicking an element (or any canvas point) opens an annotation composer popover docked above the floating bottom toolbar:
   - Shows target metadata (Artboard title, selector, size, key computed styles).
   - User types a concise revision task (e.g. *"Raise secondary label contrast to #C8C8CC and remove 1px border"*).
   - Global sequential pins `#1`, `#2`, ... render directly over the target coordinates on each artboard and stay anchored across pan/zoom.

### 5.2 Live Token Studio

- Automatically lists CSS custom properties discovered in the active artboard(s), `*.canvas.json`, and linked `DESIGN.md`.
- Uses Continue's shared `ColorField` (for `#RGB`/`#RRGGBB` tokens) and `Slider` / `TextInput` (for `px`/`rem`/unitless tokens) from `apps/desktop/src/ui/Form.tsx`, classifying widgets from each token's baseline value so input controls stay stably mounted while editing.
- Every edit immediately updates all live artboards via `postMessage("tokens")` so the user can visually dial in colors, radii, and spacing in real time.
- Modified tokens are tracked as a clean `before -> after` diff table (`TokenOverride[]`) with one-click reset.

### 5.3 Dispatching Tasks to the Conversation (`DraftStore` Integration)

Clicking **Stage into Composer** builds a compact, deterministic Markdown design-review task block containing:
- Target canvas/prototype file path(s) (or inline block label)
- Linked `DESIGN.md` contract reference (when present)
- Numbered spatial annotations (artboard name, element selector, computed styles, coordinates, and user comment)
- Live token overrides (`--token: old -> new`)

By default, Continue stages this task into the active session's `DraftStore` (same mechanism as SideChat's `addToMainChat`, focusing the main composer and switching `conversationActive: true` if expanded) so the user can review, add extra context, or press Enter immediately. An explicit **Send Now** action is also available when the conversation is connected and the session is not archived.

### 5.4 Auto Hot-Reload via `TurnChanges`

When the Agent completes a turn (`lastTurnVersion` / `events` changes) and `TurnChanges` or file-write tool results touch the open prototype `.html`, any artboard `src` (for both file-backed and inline `canvas` manifests), `*.canvas.json`, or linked `DESIGN.md`, `DesignCanvasPane` automatically reloads the updated files over the host RPC channel while preserving the user's pan/zoom camera and active mode.

---

## 6. Built-in Platform Skill (`platform:continue-design-canvas`)

Registered in `crates/continue-server/src/skills.rs` alongside `platform:continue-context` and `platform:latte-continue-sessions` (togglable per host in the Skills view):

- Source: `skills/continue-design-canvas/SKILL.md`
- Instructs Agents:
  1. To default to the `*.canvas.json` v1 manifest protocol (`design/<topic>.canvas.json` + relative `./<topic>/*.html` artboards) for file-backed UI prototypes, reserving inline ```` ```prototype ```` / ```` ```html preview ```` fences for compact in-chat comparisons and bare standalone `.html` files for explicit non-prototype HTML artifacts.
  2. Complete `*.canvas.json` v1 schema (`version`, `title`, `designDoc`, `tokens`, `artboards[].{id,title,src|html,x,y,width,height,theme}`) and bounds (`256 KiB`, `1–16` artboards).
  3. To read and respect the repository's `DESIGN.md` (and design token files) before creating prototypes, write self-contained offline HTML/CSS/SVG/ES6 (no external CDN dependencies), expose semantic `:root { --... }` custom properties for live Token Studio overrides, add stable `data-design-id` attributes, and cite the `*.canvas.json` path in backticks so Continue renders the inline thumbnail preview strip.
  4. How to interpret incoming design-canvas review task payloads from the Agentic Design Canvas and update `*.canvas.json` tokens and artboard files cleanly so the canvas hot-reloads.

---

## 7. Verification Plan

1. **Unit tests (`vitest`)**:
   - `prototypeSandbox.test.ts`: CSP stripping/injection, `<base>` & refresh removal, `<title>` & CSS token extraction, `data-artboard` splitting, `*.canvas.json` validation & bounds, nonce envelope verification, and `DESIGN.md` parser (`designSystemDoc.ts`).
   - `PrototypePreview.test.tsx`: Inline fence rendering (`prototype`, `html preview`, plain `html` opt-in), streaming stabilization, preview/source toggle, `AnnotationUI` character-offset invariance, and `</>` chip navigation.
   - `DesignCanvasPane.test.tsx`: Single/multi-artboard rendering, pan/zoom/fit controls, Interact vs Inspect/Annotate modes, spatial pin creation & deletion, Token Studio live override diff, `DESIGN.md` discovery & drawer, and task dispatch formatting into `DraftStore`.
   - `workspaceState.test.ts`: `kind: "canvas"` serialization/validation, deduplicated opening by file path, and legacy state compatibility.
2. **Rust tests (`cargo test`)**:
   - `skills.rs` unit tests and `traex` / server E2E suites verifying `platform:continue-design-canvas` listing, toggling, and instruction injection.
3. **Browser E2E (`Playwright`)**:
   - Real Chromium verification of interactive A/B button switching inside the sandboxed `<iframe>`, opaque-origin isolation (`window.parent` access blocked, external fetch blocked by CSP), clicking a `</>` `.html` chip to open the right-hand Design Canvas tab, switching to Annotate mode to pick an element and pin a task, adjusting a CSS token, dispatching back to the main composer, and `TurnChanges` auto-reload.
4. **Full local gate**: `make ci` (formatting, typecheck, Clippy, Rust & frontend unit tests, E2E suites, web build, and Rustdoc).
