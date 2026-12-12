/**
 * Project DESIGN.md discovery, summary extraction, and structured agentic task formatting
 * for Continue's Design Canvas.
 */
import { request } from "./api";
import {
  resolveManifestRelativePath,
  type InspectedElementInfo,
} from "./prototypeSandbox";

export interface DesignSystemDocSummary {
  path: string;
  title: string;
  headings: string[];
  rules: string[];
  tokens: Record<string, string>;
  rawText: string;
}

export interface CanvasSpatialAnnotation {
  id: string;
  artboardId: string;
  artboardTitle: string;
  x: number;
  y: number;
  comment: string;
  element?: InspectedElementInfo | null;
}

export interface CanvasTokenOverride {
  name: string;
  original: string;
  value: string;
}

export const DESIGN_DOC_CANDIDATES = [
  "DESIGN.md",
  "design.md",
  "docs/DESIGN.md",
  "docs/design-system.md",
] as const;

/** Parse headings, key normative rules, and CSS token literals from a `DESIGN.md` document. */
export function parseDesignSystemDoc(
  path: string,
  markdown: string,
): DesignSystemDocSummary {
  const lines = markdown.split(/\r?\n/);
  let title = path;
  const headings: string[] = [];
  const rules: string[] = [];
  const tokens: Record<string, string> = {};

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const h1 = line.match(/^#\s+(.+)$/);
    if (h1 && title === path) {
      title = h1[1].replace(/`/g, "").trim().slice(0, 120);
      continue;
    }
    const sub = line.match(/^#{2,3}\s+(.+)$/);
    if (sub && headings.length < 12) {
      headings.push(sub[1].replace(/`/g, "").trim().slice(0, 100));
      continue;
    }
    if (
      rules.length < 8 &&
      (/^[-*]\s+\*\*[^*]+\*\*/.test(line) ||
        /^\*\*Core rule/i.test(line) ||
        /^-\s+.*(?:must|never|always|token|radius|height|contrast)/i.test(line))
    ) {
      rules.push(
        line
          .replace(/^[-*]\s+/, "")
          .replace(/\*\*/g, "")
          .trim()
          .slice(0, 180),
      );
    }
    // Extract explicit CSS custom property assignments (`--color-canvas: #121316` or `` `--radius-card`: 10px ``).
    for (const match of line.matchAll(
      /`?(--[a-zA-Z0-9_-]{2,64})`?\s*(?::|=|→|->)\s*`?((?:#[0-9a-fA-F]{3,8})|(?:\d+(?:\.\d+)?(?:px|rem|em|%)))`?/g,
    )) {
      const name = match[1];
      const val = match[2];
      if (tokens[name] === undefined && Object.keys(tokens).length < 40) {
        tokens[name] = val;
      }
    }
  }

  return {
    path,
    title,
    headings,
    rules,
    tokens,
    rawText: markdown,
  };
}

/** Probe project-relative `DESIGN.md` (starting with an optional explicit `designDoc` path). */
export async function discoverProjectDesignDoc(
  hostId: string,
  projectId: string,
  preferredPath?: string,
  valid: () => boolean = () => true,
  manifestPath?: string,
): Promise<DesignSystemDocSummary | null> {
  const candidates: string[] = [];
  if (preferredPath?.trim()) {
    const resolved = resolveManifestRelativePath(manifestPath, preferredPath);
    if (resolved) {
      candidates.push(resolved);
    }
  }
  for (const fallback of DESIGN_DOC_CANDIDATES) {
    if (!candidates.includes(fallback)) candidates.push(fallback);
  }

  for (const path of candidates) {
    if (!valid()) return null;
    try {
      const res = await request(hostId, {
        method: "read_file",
        project_id: projectId,
        path,
      });
      if (!valid()) return null;
      if (res.kind === "content" && res.text.trim()) {
        return parseDesignSystemDoc(path, res.text);
      }
    } catch {
      // Missing candidate; try the next standard location.
    }
  }
  return null;
}

/**
 * Format spatial annotations, live token overrides, and linked `DESIGN.md` context
 * into a concise, deterministic engineering task payload for the conversation Agent.
 */
export function formatCanvasTaskPrompt(options: {
  canvasTitle: string;
  sourcePath?: string;
  designDocPath?: string;
  annotations: readonly CanvasSpatialAnnotation[];
  tokenOverrides: readonly CanvasTokenOverride[];
  summaryNote?: string;
  syncDesignDoc?: boolean;
}): string {
  const lines: string[] = [];
  const headerTarget = options.sourcePath
    ? `\`${options.sourcePath}\`（${options.canvasTitle}）`
    : options.canvasTitle;
  lines.push(`请根据右侧设计画布的标注任务更新 ${headerTarget}：`);

  if (options.designDocPath) {
    lines.push(
      `- 设计规范依据：\`${options.designDocPath}\`${
        options.syncDesignDoc
          ? "（如需调整设计体系规范或 Token，请同步更新该文档）"
          : "（修改请保持与该设计规范一致）"
      }`,
    );
  }

  if (options.summaryNote?.trim()) {
    lines.push("");
    lines.push(options.summaryNote.trim());
  }

  if (options.annotations.length > 0) {
    lines.push("");
    lines.push("### 画布定点标注");
    options.annotations.forEach((item, index) => {
      const targetParts = [`画板「${item.artboardTitle}」`];
      if (item.element?.selector) {
        targetParts.push(`元素 \`${item.element.selector}\``);
      } else {
        targetParts.push(`坐标 (${Math.round(item.x)}, ${Math.round(item.y)})`);
      }
      if (item.element?.rect) {
        targetParts.push(
          `${item.element.rect.width}×${item.element.rect.height}`,
        );
      }
      lines.push(
        `${index + 1}. **${targetParts.join(" · ")}**：${item.comment.trim()}`,
      );
      if (item.element) {
        const styleSummary = [
          item.element.styles.fontSize && item.element.styles.fontWeight
            ? `font ${item.element.styles.fontSize}/${item.element.styles.fontWeight}`
            : "",
          item.element.styles.color ? `color ${item.element.styles.color}` : "",
          item.element.styles.backgroundColor &&
          item.element.styles.backgroundColor !== "rgba(0, 0, 0, 0)"
            ? `bg ${item.element.styles.backgroundColor}`
            : "",
          item.element.styles.borderRadius &&
          item.element.styles.borderRadius !== "0px"
            ? `radius ${item.element.styles.borderRadius}`
            : "",
        ]
          .filter(Boolean)
          .join(", ");
        if (styleSummary) {
          lines.push(`   - 当前样式：${styleSummary}`);
        }
        if (item.element.text) {
          lines.push(`   - 元素文本：“${item.element.text.slice(0, 80)}”`);
        }
      }
    });
  }

  if (options.tokenOverrides.length > 0) {
    lines.push("");
    lines.push("### Design Token 实时调参变更");
    for (const override of options.tokenOverrides) {
      lines.push(
        `- \`${override.name}\`: \`${override.original}\` -> \`${override.value}\``,
      );
    }
  }

  return lines.join("\n");
}
