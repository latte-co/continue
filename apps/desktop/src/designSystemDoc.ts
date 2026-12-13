/**
 * Project DESIGN.md discovery, summary extraction, and structured agentic task formatting
 * for Continue's Design Canvas.
 */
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

  const { request } = await import("./api");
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

export interface CanvasTaskPayload {
  /** Stable canvas identity (e.g. `file:design/a.html` or `tab:<tabId>`). */
  canvasId?: string;
  /** Owning host ID, used to prevent staging/sending across hosts. */
  hostId?: string;
  /** Owning project ID, used to prevent staging/sending across projects. */
  projectId?: string;
  canvasTitle: string;
  sourcePath?: string;
  designDocPath?: string;
  annotations: CanvasSpatialAnnotation[];
  tokenOverrides: CanvasTokenOverride[];
  syncDesignDoc?: boolean;
}

export const DESIGN_CANVAS_TASK_MARKER = "\n\n<!-- continue-canvas-task:v1 ";
const DESIGN_CANVAS_TASK_SUFFIX = " -->";
export const MAX_CANVAS_TASK_MANIFEST_BYTES = 96 * 1024;
export const MAX_CANVAS_TASK_ANNOTATIONS = 30;
export const MAX_CANVAS_TASK_TOKENS = 64;

/** Strip an embedded v1 canvas task trailer comment while keeping the human-readable body intact. */
export function stripCanvasTaskTrailer(text: string): string {
  const markerIdx = text.lastIndexOf(DESIGN_CANVAS_TASK_MARKER);
  if (markerIdx < 0 || !text.endsWith(DESIGN_CANVAS_TASK_SUFFIX)) return text;
  return text.slice(0, markerIdx);
}

export interface ParsedCanvasTaskMessage {
  /** User-authored prose (empty when the task was sent directly without extra commentary). */
  text: string;
  /** Structured payload extracted from the collapsible canvas task block (undefined if not a canvas task). */
  task?: CanvasTaskPayload;
  /** Raw full prompt block sent to the Agent (useful for copying or fallback). */
  rawTaskPrompt?: string;
}

/** Return a stable identity key for a canvas task so distinct canvases never collide on merge. */
export function canvasTaskIdentity(task: CanvasTaskPayload): string {
  if (task.canvasId?.trim()) return task.canvasId.trim();
  if (task.sourcePath?.trim()) return `file:${task.sourcePath.trim()}`;
  return `inline:${task.canvasTitle.trim()}`;
}

/** Check whether a canvas task matches the active conversation's `(hostId, projectId)` scope. */
export function canvasTaskMatchesScope(
  task: CanvasTaskPayload | undefined,
  hostId: string,
  projectId?: string,
): boolean {
  if (!task) return true;
  if (task.hostId !== undefined && task.hostId !== hostId) return false;
  if (task.projectId !== undefined && task.projectId !== (projectId ?? "")) {
    return false;
  }
  return true;
}

/** Return a concise human-readable summary for queue rows, labels, and tooltips. */
export function formatCanvasTaskQueueSummary(task: CanvasTaskPayload): string {
  const counts: string[] = [];
  if (task.annotations.length > 0) {
    counts.push(`${task.annotations.length} 条画布标注`);
  }
  if (task.tokenOverrides.length > 0) {
    counts.push(`${task.tokenOverrides.length} 项调参`);
  }
  const target = task.sourcePath
    ? `${task.canvasTitle} (${task.sourcePath})`
    : task.canvasTitle;
  return counts.length > 0
    ? `画布任务：${target} · ${counts.join(" · ")}`
    : `画布任务：${target}`;
}

/** Validate a canvas task against shared capacity and manifest size limits. */
export function canvasTaskError(task: CanvasTaskPayload): string | null {
  if (!task.canvasTitle.trim()) {
    return "画布标题无效，无法提交画布任务。";
  }
  if (task.annotations.length === 0 && task.tokenOverrides.length === 0) {
    return "画布任务不包含标注或调参内容。";
  }
  if (task.annotations.length > MAX_CANVAS_TASK_ANNOTATIONS) {
    return `单次最多提交 ${MAX_CANVAS_TASK_ANNOTATIONS} 条画布标注（当前 ${task.annotations.length} 条），请删减后再提交。`;
  }
  if (task.tokenOverrides.length > MAX_CANVAS_TASK_TOKENS) {
    return `单次最多提交 ${MAX_CANVAS_TASK_TOKENS} 项 Token 调参（当前 ${task.tokenOverrides.length} 项），请精简后再提交。`;
  }
  const promptBlock = formatCanvasTaskPrompt(task);
  const manifestJson = JSON.stringify({
    version: 1,
    bodyLength: promptBlock.length,
    task,
  }).replace(/-->/g, "--\\u003e");
  if (
    manifestJson.length > MAX_CANVAS_TASK_MANIFEST_BYTES ||
    new TextEncoder().encode(manifestJson).length >
      MAX_CANVAS_TASK_MANIFEST_BYTES
  ) {
    return "画布标注任务总内容过长，请删减部分标注后再提交。";
  }
  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sanitizeParsedAnnotation(
  raw: unknown,
): CanvasSpatialAnnotation | null {
  if (!isPlainRecord(raw)) return null;
  if (
    typeof raw.id !== "string" ||
    !raw.id ||
    typeof raw.artboardId !== "string" ||
    typeof raw.artboardTitle !== "string" ||
    typeof raw.x !== "number" ||
    !Number.isFinite(raw.x) ||
    typeof raw.y !== "number" ||
    !Number.isFinite(raw.y) ||
    typeof raw.comment !== "string" ||
    !raw.comment.trim()
  ) {
    return null;
  }
  let element: InspectedElementInfo | null | undefined = undefined;
  if (isPlainRecord(raw.element)) {
    const el = raw.element;
    const rect = isPlainRecord(el.rect) ? el.rect : null;
    const styles = isPlainRecord(el.styles) ? el.styles : null;
    if (
      typeof el.tag === "string" &&
      typeof el.selector === "string" &&
      rect &&
      typeof rect.x === "number" &&
      typeof rect.y === "number" &&
      typeof rect.width === "number" &&
      typeof rect.height === "number"
    ) {
      element = {
        tag: el.tag.slice(0, 32),
        ...(typeof el.id === "string" ? { id: el.id.slice(0, 80) } : {}),
        ...(typeof el.designId === "string"
          ? { designId: el.designId.slice(0, 80) }
          : {}),
        selector: el.selector.slice(0, 160),
        text: typeof el.text === "string" ? el.text.slice(0, 140) : "",
        htmlSnippet:
          typeof el.htmlSnippet === "string"
            ? el.htmlSnippet.slice(0, 260)
            : "",
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        styles: {
          fontFamily:
            typeof styles?.fontFamily === "string" ? styles.fontFamily : "",
          fontSize: typeof styles?.fontSize === "string" ? styles.fontSize : "",
          fontWeight:
            typeof styles?.fontWeight === "string" ? styles.fontWeight : "",
          lineHeight:
            typeof styles?.lineHeight === "string" ? styles.lineHeight : "",
          color: typeof styles?.color === "string" ? styles.color : "",
          backgroundColor:
            typeof styles?.backgroundColor === "string"
              ? styles.backgroundColor
              : "",
          borderRadius:
            typeof styles?.borderRadius === "string" ? styles.borderRadius : "",
          padding: typeof styles?.padding === "string" ? styles.padding : "",
          border: typeof styles?.border === "string" ? styles.border : "",
        },
      };
    }
  }
  return {
    id: raw.id.slice(0, 128),
    artboardId: raw.artboardId.slice(0, 80),
    artboardTitle: raw.artboardTitle.slice(0, 120),
    x: Math.round(raw.x),
    y: Math.round(raw.y),
    comment: raw.comment.slice(0, 4000),
    ...(element ? { element } : {}),
  };
}

function sanitizeParsedToken(raw: unknown): CanvasTokenOverride | null {
  if (!isPlainRecord(raw)) return null;
  if (
    typeof raw.name !== "string" ||
    !raw.name ||
    typeof raw.original !== "string" ||
    typeof raw.value !== "string"
  ) {
    return null;
  }
  return {
    name: raw.name.slice(0, 80),
    original: raw.original.slice(0, 120),
    value: raw.value.slice(0, 120),
  };
}

export function validateCanvasTaskPayload(
  value: unknown,
): CanvasTaskPayload | null {
  if (!isPlainRecord(value)) return null;
  if (typeof value.canvasTitle !== "string" || !value.canvasTitle.trim()) {
    return null;
  }
  const rawAnns = Array.isArray(value.annotations) ? value.annotations : [];
  const rawTokens = Array.isArray(value.tokenOverrides)
    ? value.tokenOverrides
    : [];
  if (
    rawAnns.length > MAX_CANVAS_TASK_ANNOTATIONS ||
    rawTokens.length > MAX_CANVAS_TASK_TOKENS
  ) {
    return null;
  }
  const annotations: CanvasSpatialAnnotation[] = [];
  for (const item of rawAnns) {
    const clean = sanitizeParsedAnnotation(item);
    if (!clean) return null;
    annotations.push(clean);
  }
  const tokenOverrides: CanvasTokenOverride[] = [];
  for (const item of rawTokens) {
    const clean = sanitizeParsedToken(item);
    if (!clean) return null;
    tokenOverrides.push(clean);
  }
  if (annotations.length === 0 && tokenOverrides.length === 0) return null;
  return {
    ...(typeof value.canvasId === "string" && value.canvasId.trim()
      ? { canvasId: value.canvasId.trim().slice(0, 300) }
      : {}),
    ...(typeof value.hostId === "string" && value.hostId.trim()
      ? { hostId: value.hostId.trim().slice(0, 128) }
      : {}),
    ...(typeof value.projectId === "string" && value.projectId.trim()
      ? { projectId: value.projectId.trim().slice(0, 128) }
      : {}),
    canvasTitle: value.canvasTitle.trim().slice(0, 120),
    ...(typeof value.sourcePath === "string" && value.sourcePath.trim()
      ? { sourcePath: value.sourcePath.trim().slice(0, 260) }
      : {}),
    ...(typeof value.designDocPath === "string" && value.designDocPath.trim()
      ? { designDocPath: value.designDocPath.trim().slice(0, 260) }
      : {}),
    annotations,
    tokenOverrides,
    ...(value.syncDesignDoc === true ? { syncDesignDoc: true } : {}),
  };
}

export type MergeCanvasTasksResult =
  | { ok: true; task: CanvasTaskPayload }
  | {
      ok: false;
      reason: "different_canvas" | "different_scope" | "limit_exceeded";
      error: string;
    };

/**
 * Strictly merge an incoming canvas task into an existing staged task only when
 * both belong to the same `(hostId, projectId)` scope and the exact same canvas,
 * and the combined annotations/tokens stay within unified capacity limits.
 */
export function mergeCanvasTasks(
  existing: CanvasTaskPayload | undefined,
  incoming: CanvasTaskPayload,
): MergeCanvasTasksResult {
  const incomingErr = canvasTaskError(incoming);
  if (incomingErr) {
    return { ok: false, reason: "limit_exceeded", error: incomingErr };
  }
  if (!existing) {
    return { ok: true, task: incoming };
  }
  if (
    (existing.hostId !== undefined &&
      incoming.hostId !== undefined &&
      existing.hostId !== incoming.hostId) ||
    (existing.projectId !== undefined &&
      incoming.projectId !== undefined &&
      existing.projectId !== incoming.projectId)
  ) {
    return {
      ok: false,
      reason: "different_scope",
      error:
        "输入框中已存在其他主机或项目的画布任务，请先发送或移除后再添加新任务。",
    };
  }
  if (canvasTaskIdentity(existing) !== canvasTaskIdentity(incoming)) {
    const existingLabel = existing.sourcePath
      ? `${existing.canvasTitle} (${existing.sourcePath})`
      : existing.canvasTitle;
    return {
      ok: false,
      reason: "different_canvas",
      error: `输入框中已有画布「${existingLabel}」的待发送标注任务，请先发送或移除后再添加其他画布的任务。`,
    };
  }
  const annotationMap = new Map<string, CanvasSpatialAnnotation>();
  for (const ann of existing.annotations) annotationMap.set(ann.id, ann);
  for (const ann of incoming.annotations) annotationMap.set(ann.id, ann);
  const mergedAnnotations = Array.from(annotationMap.values());
  const tokenMap = new Map<string, CanvasTokenOverride>();
  for (const token of existing.tokenOverrides) tokenMap.set(token.name, token);
  for (const token of incoming.tokenOverrides) tokenMap.set(token.name, token);
  const mergedTokens = Array.from(tokenMap.values());
  const merged: CanvasTaskPayload = {
    ...(incoming.canvasId
      ? { canvasId: incoming.canvasId }
      : existing.canvasId
        ? { canvasId: existing.canvasId }
        : {}),
    ...(incoming.hostId !== undefined
      ? { hostId: incoming.hostId }
      : existing.hostId !== undefined
        ? { hostId: existing.hostId }
        : {}),
    ...(incoming.projectId !== undefined
      ? { projectId: incoming.projectId }
      : existing.projectId !== undefined
        ? { projectId: existing.projectId }
        : {}),
    canvasTitle: incoming.canvasTitle,
    ...(incoming.sourcePath ? { sourcePath: incoming.sourcePath } : {}),
    ...(incoming.designDocPath
      ? { designDocPath: incoming.designDocPath }
      : {}),
    annotations: mergedAnnotations,
    tokenOverrides: mergedTokens,
    ...(incoming.syncDesignDoc === true ? { syncDesignDoc: true } : {}),
  };
  const mergedErr = canvasTaskError(merged);
  if (mergedErr) {
    return { ok: false, reason: "limit_exceeded", error: mergedErr };
  }
  return { ok: true, task: merged };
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

/**
 * Append a structured design-canvas task block to a user message with a compact JSON
 * trailer so the UI collapses it into an expandable chip (just like inline annotations)
 * while the Agent still receives the complete human-readable markdown specification.
 */
export function buildCanvasTaskMessage(
  userText: string,
  task: CanvasTaskPayload | undefined,
): string {
  if (
    !task ||
    (task.annotations.length === 0 && task.tokenOverrides.length === 0)
  ) {
    return userText;
  }
  const error = canvasTaskError(task);
  if (error) {
    throw new Error(error);
  }
  const promptBlock = formatCanvasTaskPrompt(task);
  const trimmedUser = userText.trim();
  const body = trimmedUser ? `${trimmedUser}\n\n${promptBlock}` : promptBlock;
  // Compact manifest avoids HTML comment closing sequences (`-->`).
  const safeJson = JSON.stringify({
    version: 1,
    bodyLength: promptBlock.length,
    task,
  }).replace(/-->/g, "--\\u003e");
  return `${body}${DESIGN_CANVAS_TASK_MARKER}${safeJson}${DESIGN_CANVAS_TASK_SUFFIX}`;
}

/**
 * Parse a persisted user message that carries a collapsible canvas task trailer, or
 * fallback-detect a legacy plain-text canvas prompt produced before v1 trailers.
 */
export function parseCanvasTaskMessage(text: string): ParsedCanvasTaskMessage {
  const markerIdx = text.lastIndexOf(DESIGN_CANVAS_TASK_MARKER);
  if (markerIdx >= 0 && text.endsWith(DESIGN_CANVAS_TASK_SUFFIX)) {
    const rawJson = text.slice(
      markerIdx + DESIGN_CANVAS_TASK_MARKER.length,
      text.length - DESIGN_CANVAS_TASK_SUFFIX.length,
    );
    if (
      rawJson.length <= MAX_CANVAS_TASK_MANIFEST_BYTES &&
      new TextEncoder().encode(rawJson).length <= MAX_CANVAS_TASK_MANIFEST_BYTES
    ) {
      try {
        const parsed = JSON.parse(rawJson) as {
          version?: unknown;
          bodyLength?: unknown;
          task?: unknown;
        };
        const validTask =
          parsed && parsed.version === 1
            ? validateCanvasTaskPayload(parsed.task)
            : null;
        if (validTask) {
          const beforeMarker = text.slice(0, markerIdx);
          const bodyLen =
            typeof parsed.bodyLength === "number" &&
            Number.isSafeInteger(parsed.bodyLength) &&
            parsed.bodyLength > 0 &&
            parsed.bodyLength <= beforeMarker.length
              ? parsed.bodyLength
              : 0;
          if (bodyLen > 0) {
            const promptStart = beforeMarker.length - bodyLen;
            const prefix = beforeMarker.slice(0, promptStart);
            const rawTaskPrompt = beforeMarker.slice(promptStart);
            if (!prefix || prefix.endsWith("\n\n")) {
              return {
                text: prefix.replace(/\n\n$/, ""),
                task: validTask,
                rawTaskPrompt,
              };
            }
          }
          // Fallback: strip from the canonical header line if bodyLength didn't match.
          const headerIdx =
            beforeMarker.lastIndexOf("请根据右侧设计画布的标注任务更新 ");
          if (headerIdx >= 0) {
            return {
              text: beforeMarker.slice(0, headerIdx).replace(/\n+$/, ""),
              task: validTask,
              rawTaskPrompt: beforeMarker.slice(headerIdx),
            };
          }
        }
      } catch {
        // Malformed v1 trailer: preserve original raw text intact (never fall back to lossy legacy parser).
      }
    }
    // Any message with an explicit v1 trailer that failed validation must stay lossless as raw text.
    return { text };
  }

  // Legacy plain-text canvas task (sent prior to trailer support): parse cleanly so old transcripts also collapse!
  const legacyPrefix = "请根据右侧设计画布的标注任务更新 ";
  const legacyIdx = text.indexOf(legacyPrefix);
  if (
    legacyIdx >= 0 &&
    (text.includes("\n### 画布定点标注\n") ||
      text.includes("\n### Design Token 实时调参变更\n"))
  ) {
    const rawBlock = text.slice(legacyIdx);
    const parsedLegacy = parseLegacyCanvasTaskPrompt(rawBlock);
    if (parsedLegacy) {
      return {
        text: text.slice(0, legacyIdx).replace(/\n+$/, ""),
        task: parsedLegacy,
        rawTaskPrompt: rawBlock,
      };
    }
  }

  return { text };
}

function parseLegacyCanvasTaskPrompt(block: string): CanvasTaskPayload | null {
  const lines = block.split(/\r?\n/);
  const first = lines[0] ?? "";
  const headerMatch = first.match(
    /^请根据右侧设计画布的标注任务更新 (?:`([^`]+)`（([^）]+)）|(.+))：$/,
  );
  if (!headerMatch) return null;
  const sourcePath = headerMatch[1]?.trim();
  const canvasTitle = (headerMatch[2] ?? headerMatch[3] ?? "").trim();
  if (!canvasTitle) return null;

  let designDocPath: string | undefined;
  let syncDesignDoc = false;
  const annotations: CanvasSpatialAnnotation[] = [];
  const tokenOverrides: CanvasTokenOverride[] = [];
  let section: "none" | "annotations" | "tokens" = "none";

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("- 设计规范依据：")) {
      const m = line.match(/`([^`]+)`/);
      if (m) designDocPath = m[1];
      if (line.includes("同步更新该文档")) syncDesignDoc = true;
      continue;
    }
    if (line === "### 画布定点标注") {
      section = "annotations";
      continue;
    }
    if (line === "### Design Token 实时调参变更") {
      section = "tokens";
      continue;
    }
    if (section === "annotations") {
      const itemMatch = line.match(/^\d+\.\s+\*\*(.+?)\*\*：(.*)$/);
      if (itemMatch) {
        const meta = itemMatch[1];
        const comment = itemMatch[2].trim();
        const boardMatch = meta.match(/画板「([^」]+)」/);
        const selMatch = meta.match(/元素 `([^`]+)`/);
        const coordMatch = meta.match(/坐标 \((\d+),\s*(\d+)\)/);
        const dimMatch = meta.match(/(\d+)×(\d+)/);
        const artboardTitle = boardMatch?.[1] ?? canvasTitle;
        const ann: CanvasSpatialAnnotation = {
          id: `legacy-${annotations.length + 1}`,
          artboardId: artboardTitle,
          artboardTitle,
          x: coordMatch ? Number(coordMatch[1]) : 0,
          y: coordMatch ? Number(coordMatch[2]) : 0,
          comment: comment || "设计修改",
          ...(selMatch
            ? {
                element: {
                  tag: "element",
                  selector: selMatch[1],
                  text: "",
                  htmlSnippet: "",
                  rect: {
                    x: 0,
                    y: 0,
                    width: dimMatch ? Number(dimMatch[1]) : 0,
                    height: dimMatch ? Number(dimMatch[2]) : 0,
                  },
                  styles: {
                    fontFamily: "",
                    fontSize: "",
                    fontWeight: "",
                    lineHeight: "",
                    color: "",
                    backgroundColor: "",
                    borderRadius: "",
                    padding: "",
                    border: "",
                  },
                },
              }
            : {}),
        };
        annotations.push(ann);
        continue;
      }
      const last = annotations[annotations.length - 1];
      if (last) {
        if (line.startsWith("   - 元素文本：“")) {
          const tm = line.match(/元素文本：“(.*)”$/);
          if (tm && last.element) last.element.text = tm[1];
          continue;
        }
        if (line.startsWith("   - 当前样式：")) {
          continue;
        }
        if (line.trim()) {
          last.comment = last.comment ? `${last.comment}\n${line}` : line;
        }
      }
    } else if (section === "tokens") {
      const tokMatch = line.match(
        /^- `([^`]+)`:\s*`([^`]*)`\s*->\s*`([^`]*)`$/,
      );
      if (tokMatch) {
        tokenOverrides.push({
          name: tokMatch[1],
          original: tokMatch[2],
          value: tokMatch[3],
        });
      }
    }
  }

  if (
    (annotations.length === 0 && tokenOverrides.length === 0) ||
    annotations.length > MAX_CANVAS_TASK_ANNOTATIONS ||
    tokenOverrides.length > MAX_CANVAS_TASK_TOKENS
  ) {
    return null;
  }
  const candidate: CanvasTaskPayload = {
    canvasTitle,
    ...(sourcePath ? { sourcePath } : {}),
    ...(designDocPath ? { designDocPath } : {}),
    annotations,
    tokenOverrides,
    ...(syncDesignDoc ? { syncDesignDoc: true } : {}),
  };
  return canvasTaskError(candidate) ? null : candidate;
}
