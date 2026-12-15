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
export const MAX_CANVAS_TASK_COMMENT = 4000;
export const MAX_CANVAS_TASK_PATH = 4096;
export const MAX_CANVAS_TASK_CANVAS_ID = MAX_CANVAS_TASK_PATH + 32;
export const MAX_CANVAS_TASK_TITLE = 256;
export const MAX_CANVAS_TASK_ID = 256;
export const MAX_CANVAS_TASK_TOKEN_NAME = 128;
export const MAX_CANVAS_TASK_TOKEN_VALUE = 512;
export const MAX_CANVAS_TASK_ELEMENT_TAG = 64;
export const MAX_CANVAS_TASK_ELEMENT_ID = 256;
export const MAX_CANVAS_TASK_ELEMENT_SELECTOR = 512;
export const MAX_CANVAS_TASK_ELEMENT_TEXT = 512;
export const MAX_CANVAS_TASK_ELEMENT_HTML = 1024;
export const MAX_CANVAS_TASK_STYLE_VALUE = 512;

/** Strip an embedded v1 canvas task trailer comment while keeping the human-readable body intact. */
export function stripCanvasTaskTrailer(text: string): string {
  const markerIdx = text.lastIndexOf(DESIGN_CANVAS_TASK_MARKER);
  if (markerIdx < 0) return text;
  const suffixIdx = text.indexOf(
    DESIGN_CANVAS_TASK_SUFFIX,
    markerIdx + DESIGN_CANVAS_TASK_MARKER.length,
  );
  if (suffixIdx < 0) return text;
  return (
    text.slice(0, markerIdx) +
    text.slice(suffixIdx + DESIGN_CANVAS_TASK_SUFFIX.length)
  );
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

function validateElementField(
  raw: unknown,
): { ok: true; element?: InspectedElementInfo } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true };
  if (!isPlainRecord(raw)) {
    return { ok: false, error: "画布标注包含无效的元素信息。" };
  }
  const rect = isPlainRecord(raw.rect) ? raw.rect : null;
  const styles = isPlainRecord(raw.styles) ? raw.styles : null;
  if (
    typeof raw.tag !== "string" ||
    !raw.tag ||
    raw.tag.length > MAX_CANVAS_TASK_ELEMENT_TAG ||
    typeof raw.selector !== "string" ||
    raw.selector.length > MAX_CANVAS_TASK_ELEMENT_SELECTOR ||
    !rect ||
    typeof rect.x !== "number" ||
    !Number.isFinite(rect.x) ||
    typeof rect.y !== "number" ||
    !Number.isFinite(rect.y) ||
    typeof rect.width !== "number" ||
    !Number.isFinite(rect.width) ||
    typeof rect.height !== "number" ||
    !Number.isFinite(rect.height)
  ) {
    return { ok: false, error: "画布标注元素选择器或坐标超出允许范围。" };
  }
  if (
    raw.id !== undefined &&
    (typeof raw.id !== "string" || raw.id.length > MAX_CANVAS_TASK_ELEMENT_ID)
  ) {
    return { ok: false, error: "画布标注元素 ID 超出允许长度。" };
  }
  if (
    raw.designId !== undefined &&
    (typeof raw.designId !== "string" ||
      raw.designId.length > MAX_CANVAS_TASK_ELEMENT_ID)
  ) {
    return { ok: false, error: "画布标注元素标识超出允许长度。" };
  }
  if (
    raw.text !== undefined &&
    (typeof raw.text !== "string" ||
      raw.text.length > MAX_CANVAS_TASK_ELEMENT_TEXT)
  ) {
    return { ok: false, error: "画布标注元素文本超出允许长度。" };
  }
  if (
    raw.htmlSnippet !== undefined &&
    (typeof raw.htmlSnippet !== "string" ||
      raw.htmlSnippet.length > MAX_CANVAS_TASK_ELEMENT_HTML)
  ) {
    return { ok: false, error: "画布标注元素片段超出允许长度。" };
  }
  const styleKeys = [
    "fontFamily",
    "fontSize",
    "fontWeight",
    "lineHeight",
    "color",
    "backgroundColor",
    "borderRadius",
    "padding",
    "border",
  ] as const;
  const parsedStyles: InspectedElementInfo["styles"] = {
    fontFamily: "",
    fontSize: "",
    fontWeight: "",
    lineHeight: "",
    color: "",
    backgroundColor: "",
    borderRadius: "",
    padding: "",
    border: "",
  };
  if (styles) {
    for (const key of styleKeys) {
      const val = styles[key];
      if (val === undefined) continue;
      if (typeof val !== "string" || val.length > MAX_CANVAS_TASK_STYLE_VALUE) {
        return { ok: false, error: "画布标注样式属性超出允许长度。" };
      }
      parsedStyles[key] = val;
    }
  }
  return {
    ok: true,
    element: {
      tag: raw.tag,
      ...(typeof raw.id === "string" ? { id: raw.id } : {}),
      ...(typeof raw.designId === "string" ? { designId: raw.designId } : {}),
      selector: raw.selector,
      text: typeof raw.text === "string" ? raw.text : "",
      htmlSnippet: typeof raw.htmlSnippet === "string" ? raw.htmlSnippet : "",
      rect: {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      },
      styles: parsedStyles,
    },
  };
}

function validateParsedAnnotation(
  raw: unknown,
  index: number,
):
  | { ok: true; annotation: CanvasSpatialAnnotation }
  | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: `第 ${index + 1} 条画布标注格式无效。` };
  }
  if (
    typeof raw.id !== "string" ||
    !raw.id ||
    raw.id.length > MAX_CANVAS_TASK_ID
  ) {
    return { ok: false, error: `第 ${index + 1} 条画布标注标识无效。` };
  }
  if (
    typeof raw.artboardId !== "string" ||
    raw.artboardId.length > MAX_CANVAS_TASK_ID ||
    typeof raw.artboardTitle !== "string" ||
    raw.artboardTitle.length > MAX_CANVAS_TASK_TITLE
  ) {
    return {
      ok: false,
      error: `第 ${index + 1} 条画布标注的画板名称超出限制。`,
    };
  }
  if (
    typeof raw.x !== "number" ||
    !Number.isFinite(raw.x) ||
    typeof raw.y !== "number" ||
    !Number.isFinite(raw.y)
  ) {
    return { ok: false, error: `第 ${index + 1} 条画布标注坐标无效。` };
  }
  if (typeof raw.comment !== "string" || !raw.comment.trim()) {
    return { ok: false, error: `第 ${index + 1} 条画布标注缺少修改说明。` };
  }
  if (raw.comment.length > MAX_CANVAS_TASK_COMMENT) {
    return {
      ok: false,
      error: `第 ${index + 1} 条画布标注说明超过 ${MAX_CANVAS_TASK_COMMENT} 字符上限（当前 ${raw.comment.length} 字符），请精简后再提交。`,
    };
  }
  const elResult = validateElementField(raw.element);
  if (!elResult.ok) return elResult;
  return {
    ok: true,
    annotation: {
      id: raw.id,
      artboardId: raw.artboardId,
      artboardTitle: raw.artboardTitle,
      x: raw.x,
      y: raw.y,
      comment: raw.comment,
      ...(elResult.element ? { element: elResult.element } : {}),
    },
  };
}

function validateParsedToken(
  raw: unknown,
  index: number,
): { ok: true; token: CanvasTokenOverride } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: `第 ${index + 1} 项 Token 调参格式无效。` };
  }
  if (
    typeof raw.name !== "string" ||
    !raw.name ||
    raw.name.length > MAX_CANVAS_TASK_TOKEN_NAME
  ) {
    return { ok: false, error: `第 ${index + 1} 项 Token 名称无效或过长。` };
  }
  if (
    typeof raw.original !== "string" ||
    raw.original.length > MAX_CANVAS_TASK_TOKEN_VALUE ||
    typeof raw.value !== "string" ||
    raw.value.length > MAX_CANVAS_TASK_TOKEN_VALUE
  ) {
    return {
      ok: false,
      error: `Token「${raw.name}」的取值超过 ${MAX_CANVAS_TASK_TOKEN_VALUE} 字符上限，请精简后再提交。`,
    };
  }
  return {
    ok: true,
    token: {
      name: raw.name,
      original: raw.original,
      value: raw.value,
    },
  };
}

function validateCanvasTaskRecord(
  value: unknown,
): { ok: true; task: CanvasTaskPayload } | { ok: false; error: string } {
  if (!isPlainRecord(value)) {
    return { ok: false, error: "画布任务数据无效。" };
  }
  if (typeof value.canvasTitle !== "string" || !value.canvasTitle.trim()) {
    return { ok: false, error: "画布标题无效，无法提交画布任务。" };
  }
  const trimmedTitle = value.canvasTitle.trim();
  if (trimmedTitle.length > MAX_CANVAS_TASK_TITLE) {
    return {
      ok: false,
      error: `画布标题超过 ${MAX_CANVAS_TASK_TITLE} 字符上限，无法提交画布任务。`,
    };
  }
  let canvasId: string | undefined;
  if (value.canvasId !== undefined) {
    if (typeof value.canvasId !== "string") {
      return { ok: false, error: "画布标识无效。" };
    }
    const trimmed = value.canvasId.trim();
    if (trimmed.length > MAX_CANVAS_TASK_CANVAS_ID) {
      return { ok: false, error: "画布标识过长，无法提交画布任务。" };
    }
    if (trimmed) canvasId = trimmed;
  }
  let hostId: string | undefined;
  if (value.hostId !== undefined) {
    if (typeof value.hostId !== "string") {
      return { ok: false, error: "主机标识无效。" };
    }
    const trimmed = value.hostId.trim();
    if (trimmed.length > MAX_CANVAS_TASK_ID) {
      return { ok: false, error: "主机标识过长。" };
    }
    if (trimmed) hostId = trimmed;
  }
  let projectId: string | undefined;
  if (value.projectId !== undefined) {
    if (typeof value.projectId !== "string") {
      return { ok: false, error: "项目标识无效。" };
    }
    const trimmed = value.projectId.trim();
    if (trimmed.length > MAX_CANVAS_TASK_ID) {
      return { ok: false, error: "项目标识过长。" };
    }
    if (trimmed) projectId = trimmed;
  }
  let sourcePath: string | undefined;
  if (value.sourcePath !== undefined) {
    if (typeof value.sourcePath !== "string") {
      return { ok: false, error: "目标文件路径无效。" };
    }
    const trimmed = value.sourcePath.trim();
    if (trimmed.length > MAX_CANVAS_TASK_PATH) {
      return {
        ok: false,
        error: `目标文件路径超过 ${MAX_CANVAS_TASK_PATH} 字符上限，无法提交画布任务。`,
      };
    }
    if (trimmed) sourcePath = trimmed;
  }
  let designDocPath: string | undefined;
  if (value.designDocPath !== undefined) {
    if (typeof value.designDocPath !== "string") {
      return { ok: false, error: "设计规范路径无效。" };
    }
    const trimmed = value.designDocPath.trim();
    if (trimmed.length > MAX_CANVAS_TASK_PATH) {
      return {
        ok: false,
        error: `设计规范路径超过 ${MAX_CANVAS_TASK_PATH} 字符上限，无法提交画布任务。`,
      };
    }
    if (trimmed) designDocPath = trimmed;
  }
  if (
    !Array.isArray(value.annotations) ||
    !Array.isArray(value.tokenOverrides)
  ) {
    return { ok: false, error: "画布标注或调参列表格式无效。" };
  }
  if (value.annotations.length > MAX_CANVAS_TASK_ANNOTATIONS) {
    return {
      ok: false,
      error: `单次最多提交 ${MAX_CANVAS_TASK_ANNOTATIONS} 条画布标注（当前 ${value.annotations.length} 条），请删减后再提交。`,
    };
  }
  if (value.tokenOverrides.length > MAX_CANVAS_TASK_TOKENS) {
    return {
      ok: false,
      error: `单次最多提交 ${MAX_CANVAS_TASK_TOKENS} 项 Token 调参（当前 ${value.tokenOverrides.length} 项），请精简后再提交。`,
    };
  }
  const annotations: CanvasSpatialAnnotation[] = [];
  for (let i = 0; i < value.annotations.length; i++) {
    const res = validateParsedAnnotation(value.annotations[i], i);
    if (!res.ok) return res;
    annotations.push(res.annotation);
  }
  const tokenOverrides: CanvasTokenOverride[] = [];
  for (let i = 0; i < value.tokenOverrides.length; i++) {
    const res = validateParsedToken(value.tokenOverrides[i], i);
    if (!res.ok) return res;
    tokenOverrides.push(res.token);
  }
  if (annotations.length === 0 && tokenOverrides.length === 0) {
    return { ok: false, error: "画布任务不包含标注或调参内容。" };
  }
  const task: CanvasTaskPayload = {
    ...(canvasId ? { canvasId } : {}),
    ...(hostId ? { hostId } : {}),
    ...(projectId !== undefined
      ? { projectId }
      : typeof value.projectId === "string"
        ? { projectId: "" }
        : {}),
    canvasTitle: trimmedTitle,
    ...(sourcePath ? { sourcePath } : {}),
    ...(designDocPath ? { designDocPath } : {}),
    annotations,
    tokenOverrides,
    ...(value.syncDesignDoc === true ? { syncDesignDoc: true } : {}),
  };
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
    return {
      ok: false,
      error: "画布标注任务总内容过长，请删减部分标注后再提交。",
    };
  }
  return { ok: true, task };
}

/** Validate a canvas task against shared field-length, capacity, and manifest size limits. */
export function canvasTaskError(task: CanvasTaskPayload): string | null {
  const result = validateCanvasTaskRecord(task);
  return result.ok ? null : result.error;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Strictly validate a parsed v1 canvas task payload against the exact same contract
 * enforced on send — never silently truncating comments, paths, or other fields.
 */
export function validateCanvasTaskPayload(
  value: unknown,
): CanvasTaskPayload | null {
  const result = validateCanvasTaskRecord(value);
  return result.ok ? result.task : null;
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
