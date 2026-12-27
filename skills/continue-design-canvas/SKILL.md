---
name: Continue Design Canvas
description: Build DESIGN.md-aligned UI prototypes, multi-artboard *.canvas.json workbenches, and interactive inline comparisons inside Continue.
---
# Continue Design Canvas & Interactive Prototypes

This skill applies only to Agent sessions launched by Continue. Use it whenever the user asks for UI/UX prototypes, interface mockups, visual layout/theme comparisons, multi-state flows, or design-system iteration.

## 1. Choose the Right Artifact for the Conversation

Pick the cleanest delivery format based on what the user is doing:

1. **Seamless inline interactive widgets inside the reply** (default when the user asks to *see a prototype*, compare UI variants/color tokens, explore layout trade-offs, or inspect interactive component states):
   - Emit a fenced code block with ```` ```prototype ```` or ```` ```html preview ```` (optionally with `title="..."`, or ```` ```canvas ```` with inline v1 JSON).
   - Continue renders inline widgets **chromeless and transparent** directly inside the conversation stream — no permanent code-block card border or title bar, with hover-only controls floating above the top-right edge (Source / Refresh / Open in Canvas / Copy) and automatic content-height sizing.
   - Authoring rules for native chat-stream quality:
     - Read the repository's real theme/CSS tokens first (e.g. `tokens.css`, `appearance.ts`, `DESIGN.md`) and reproduce authentic colors, radii, and typography rather than generic placeholder palettes.
     - Keep `html` and `body` backgrounds `transparent` with `margin: 0; padding: 0;` so the widget aligns flush with the surrounding prose (no redundant outer page frame or `height: 100vh` shell).
     - Use Continue's injected host CSS variables (`--color-text`, `--color-text-secondary`, `--color-text-muted`, `--color-surface`, `--color-card`, `--color-well`, `--color-border`, `--color-border-subtle`, `--color-primary`, `--font-ui`, `--font-code`, `--radius-card`, `--radius-control`) so the widget blends naturally into both dark and light themes.
     - Make prototypes genuinely interactive: include variant tabs (e.g. Side-by-Side vs. Individual view), theme switchers when relevant, live synced inputs/buttons, and a compact token/swatch legend underneath.
     - Keep layouts responsive (`width: 100%`, clean down to `340px`) and let height expand/shrink naturally as the user toggles tabs or states.
2. **Multi-artboard workbench files (`*.canvas.json`)** (default for full-page UI prototypes, multi-screen / multi-theme reviews, and iterative spatial annotation):
   - Write a `*.canvas.json` manifest (e.g. `design/<topic>.canvas.json`) with `version: 1` and sibling HTML artboards referenced via relative `src` paths (e.g. `design/<topic>/desktop.html`, `design/<topic>/mobile.html`, or a single multi-view SPA HTML reused across boards with `?query` / `#hash` parameters such as `./app/index.html?view=dashboard&theme=light`) for clean diffs and hot-reload, or inline `html` for small self-contained boards.
   - Citing a valid `version: 1` `*.canvas.json` path in your reply automatically renders an interactive deliverable preview card in the conversation (single active artboard lazily loaded, proportionally scaled, with artboard switching and multi-turn collapse) and links one-click into the right-hand Design Canvas focused on the active artboard for pan/zoom comparison, live CSS Token Studio overrides, `DESIGN.md` contract linking, and spatial annotations.
   - Do not paste full multi-screen HTML into the chat when delivering a `*.canvas.json` workbench — cite the manifest path instead.
3. **Standalone `.html` files**:
   - Use a bare `.html` file when the user asks for a single portable HTML page, static report, email/exportable document, or standalone HTML deliverable.
   - In chat, `.html` paths render as regular inline file links (no auto-generated thumbnails): left-clicking opens the built-in HTML preview (or returns to Design Canvas if already open there), and right-clicking offers Built-in Preview, Design Canvas, System Browser, and Source Code.

## 2. `*.canvas.json` Schema (v1) & Directory Layout

Recommended layout:

```text
design/
  checkout.canvas.json
  checkout/
    desktop.html
    mobile.html
```

Manifest schema (`version: 1`, max `256 KiB`, up to `16` artboards):

```json
{
  "version": 1,
  "title": "Checkout Redesign",
  "designDoc": "DESIGN.md",
  "tokens": {
    "--bg": "#0f1115",
    "--surface": "#171a21",
    "--accent": "#d97757",
    "--radius-card": "12px"
  },
  "artboards": [
    {
      "id": "desktop-dark",
      "title": "Desktop · Dark",
      "src": "./checkout/desktop.html",
      "x": 0,
      "y": 0,
      "width": 1024,
      "height": 680,
      "theme": "dark"
    },
    {
      "id": "mobile-light",
      "title": "Mobile · Light",
      "src": "./checkout/mobile.html",
      "x": 1072,
      "y": 0,
      "width": 390,
      "height": 760,
      "theme": "light"
    }
  ]
}
```

Field rules:
- `version`: `1` (required).
- `title`: Human-readable canvas title shown on the workspace tab.
- `designDoc` (optional): Project-relative path to `DESIGN.md` (or app design spec).
- `tokens` (optional): Map of semantic CSS custom properties (`--name` -> `#rrggbb`, length, etc.) exposed in Token Studio and applied above author `:root` defaults so live tuning overrides them immediately.
- `artboards` (required, 1–16 items): Each item must provide either `src` (relative to the `*.canvas.json` file, no `..` escape outside project root; optional `?query` and `#hash` view parameters are supported so multiple artboards can reuse one SPA HTML file, e.g. `./app/index.html?view=settings&theme=dark`) or inline `html`, plus `id`, `title`, and optional `x`, `y`, `width` (`240–2400`), `height` (`160–2400`), and `theme` (`"dark" | "light" | "inherit"`).

## 3. Sandbox, Token & Inspection Contracts

- **Respect `DESIGN.md` first**: Before designing or editing prototypes, check for `DESIGN.md` (and stylesheets like `tokens.css`) at the project root or app directory and follow its geometry, tokens, typography, and component rules.
- **Strictly offline & self-contained**: Every artboard HTML document runs in an isolated offline sandbox (`default-src 'none'`; inline `<style>` and `<script>` allowed). Never depend on external CDNs, remote fonts/scripts, network `fetch`, or `localStorage`.
- **Expose semantic `:root` custom properties**: Define key colors, radii, and spacing as `:root { --... }` CSS variables (and reuse Continue's injected `--color-*` / `--font-*` vars when matching the host theme) so Token Studio can tune them live.
- **Add stable `data-design-id` attributes**: Tag key regions and controls with `data-design-id="..."` (e.g. `data-design-id="hero-cta"`) so spatial element inspection and annotations produce clean, resilient selectors.
- **Optional decision button**: Interactive prototypes may call `window.continuePreview?.sendDecision("...")` to stage a chosen option into the user's composer draft (never auto-sends).

## 4. Reporting & Responding to Canvas Tasks

- **Cite the `*.canvas.json` (or `.html`) relative path in backticks** (e.g. `` `design/checkout.canvas.json` ``) in your reply: valid `version: 1` `*.canvas.json` references automatically render an inline interactive preview card in the conversation (and open directly in Design Canvas on click); plain `.html` paths stay clean inline file links (left-click opens built-in preview; right-click offers Canvas / Built-in Preview / System Browser / Source Code). Do not spam every internal artboard `src` path unless discussing a specific file.
- **Apply canvas review feedback cleanly**: When the user sends a Design Canvas review task containing numbered spatial annotations (`data-design-id` / CSS selectors / coordinates / computed styles) or live token overrides (`--token: old -> new`), update the referenced `*.canvas.json` `tokens` and artboard HTML files (plus `DESIGN.md` when requested). The right-hand Design Canvas hot-reloads automatically when edits finish.
