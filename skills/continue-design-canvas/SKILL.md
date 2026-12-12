---
name: Continue Design Canvas
description: Build DESIGN.md-aligned UI prototypes, multi-artboard *.canvas.json workbenches, and interactive inline comparisons inside Continue.
---
# Continue Design Canvas & Interactive Prototypes

This skill applies only to Agent sessions launched by Continue. Use it whenever the user asks for UI/UX prototypes, interface mockups, visual layout/theme comparisons, multi-state flows, or design-system iteration.

## 1. Default to the `*.canvas.json` Protocol for UI Prototypes

When creating or iterating on file-backed UI prototypes in Continue, **default to a `*.canvas.json` manifest** rather than writing a bare standalone `.html` file:

1. **File-backed UI prototypes, pages, flows, or design reviews (default)**:
   - Write a `*.canvas.json` manifest (e.g. `design/<topic>.canvas.json`) as the primary design artifact, even for a single screen or early exploration.
   - Store each artboard's markup in sibling HTML files referenced via relative `src` paths (e.g. `design/<topic>/desktop.html`, `design/<topic>/mobile.html`, `design/<topic>/dark.html`) for clean diffs and hot-reload, or embed inline `html` for small self-contained boards.
   - Using `*.canvas.json` unlocks multi-artboard layout, per-artboard dark/light comparison, shared live CSS Token Studio overrides, `DESIGN.md` contract linking, inline thumbnail cards in chat, and one-click opening in the right-hand Design Canvas.
2. **Inline compact comparison card** (only for quick A/B options, token swatches, or tiny widget checks inside a reply):
   - Emit a fenced code block with ```` ```prototype title="..." ```` or ```` ```html preview title="..." ```` (or ```` ```canvas ```` with inline v1 JSON).
   - Do not use `height: 100vh` on `html`/`body`; let content size naturally and respond cleanly down to `340px` width.
3. **Bare standalone `.html` file** (exception only):
   - Use a standalone `.html` file without `*.canvas.json` only when the user explicitly asks for a single portable HTML page, static report, email/exportable document, or non-prototype web artifact.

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
- `title`: Human-readable canvas title shown on the workspace tab and thumbnail card.
- `designDoc` (optional): Project-relative path to `DESIGN.md` (or app design spec).
- `tokens` (optional): Map of semantic CSS custom properties (`--name` -> `#rrggbb`, length, etc.) exposed in Token Studio and applied above author `:root` defaults so live tuning overrides them immediately.
- `artboards` (required, 1–16 items): Each item must provide either `src` (relative to the `*.canvas.json` file, no `..` escape outside project root) or inline `html`, plus `id`, `title`, and optional `x`, `y`, `width` (`240–2400`), `height` (`160–2400`), and `theme` (`"dark" | "light" | "inherit"`).

## 3. Sandbox, Token & Inspection Contracts

- **Respect `DESIGN.md` first**: Before designing or editing prototypes, check for `DESIGN.md` (and stylesheets like `tokens.css`) at the project root or app directory and follow its geometry, tokens, typography, and component rules.
- **Strictly offline & self-contained**: Every artboard HTML document runs in an isolated offline sandbox (`default-src 'none'`; inline `<style>` and `<script>` allowed). Never depend on external CDNs, remote fonts/scripts, network `fetch`, or `localStorage`.
- **Expose semantic `:root` custom properties**: Define key colors, radii, and spacing as `:root { --... }` CSS variables (and reuse Continue's injected `--color-*` / `--font-*` vars when matching the host theme) so Token Studio can tune them live.
- **Add stable `data-design-id` attributes**: Tag key regions and controls with `data-design-id="..."` (e.g. `data-design-id="hero-cta"`) so spatial element inspection and annotations produce clean, resilient selectors.
- **Optional decision button**: Interactive prototypes may call `window.continuePreview?.sendDecision("...")` to stage a chosen option into the user's composer draft (never auto-sends).

## 4. Reporting & Responding to Canvas Tasks

- **Always cite the `*.canvas.json` relative path in backticks** (e.g. `` `design/checkout.canvas.json` ``) in your reply so Continue renders a scaled thumbnail preview card automatically and lets the user open the Design Canvas in one click. Do not also list every internal `src` HTML path unless discussing a specific file.
- **Apply canvas review feedback cleanly**: When the user sends a Design Canvas review task containing numbered spatial annotations (`data-design-id` / CSS selectors / coordinates / computed styles) or live token overrides (`--token: old -> new`), update the referenced `*.canvas.json` `tokens` and artboard HTML files (plus `DESIGN.md` when requested). The right-hand Design Canvas hot-reloads automatically when edits finish.
