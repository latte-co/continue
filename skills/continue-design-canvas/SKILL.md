---
name: Continue Design Canvas
description: Build interactive inline UI prototypes, multi-artboard design canvases, and DESIGN.md-aligned visual iterations inside Continue.
---
# Continue Design Canvas & Interactive Prototypes

This skill applies only to Agent sessions launched by Continue. Use it when the user asks for UI/UX design comparisons, interactive prototypes, visual theme/layout exploration, or design-system iteration.

## 1. Respect `DESIGN.md` First

- Before designing or modifying UI prototypes in a project, check for `DESIGN.md` (and token stylesheets such as `tokens.css`) at the project root or app directory and follow its geometry, tokens, typography, and component rules.
- When the user proposes changing visual tokens or component conventions via the Design Canvas, update the prototype files cleanly and note any corresponding `DESIGN.md` updates needed.

## 2. Choose the Right Prototype Form

1. **Inline compact comparison card** (for quick A/B options, theme swatches, micro-interaction checks inside the reply):
   - Emit a fenced code block with ```` ```html preview ```` or ```` ```prototype ```` (optional `title="..."` metadata).
   - Keep it self-contained (inline `<style>` + `<script>`, no external CDNs, no network `fetch`, no `localStorage`).
   - Do not use `height: 100vh` on `html`/`body`; let content size naturally and respond cleanly down to `340px` width.
   - Read Continue's injected `--color-*` and `--font-*` CSS variables when matching the host theme, and expose semantic `:root { --... }` custom properties for live tuning.
2. **File-backed workbench** (for full-size interactive prototypes or multi-artboard design exploration in the right-hand Design Canvas):
   - Write a standalone `.html` file (optionally splitting multiple artboards via `<section data-artboard="Title" data-width="480">`) or a `*.canvas.json` (`version: 1`, `title`, `designDoc`, `tokens`, `artboards[]`) inside the project.
   - Reference the relative file path in backticks (e.g. `` `prototypes/theme.html` `` or `` `design/home.canvas.json` ``) so the user can click the `</>` chip to open it directly in the right-hand Design Canvas.
   - Add stable `data-design-id="..."` attributes to key UI regions to make spatial inspection and annotation accurate.

## 3. Responding to Agentic Canvas Annotations

- When the user sends a **Canvas Design Review** task containing numbered spatial annotations, element selectors, computed styles, or token overrides (`--token: old -> new`), apply the requested changes directly to the referenced prototype/canvas files (and `DESIGN.md` / source code when asked). The right-hand canvas reloads automatically after file edits.
