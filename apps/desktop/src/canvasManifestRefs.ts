import { classifyInlineCode, classifyLinkHref } from "./inlineReferences";
import { isDesignCanvasFile } from "./prototypeSandbox";
import type { PathReference } from "./sessionPathResolver";

const MAX_MANIFEST_CARDS_PER_MESSAGE = 4;
const MAX_STAGE_HEIGHT = 480;
const MIN_STAGE_HEIGHT = 180;
const DEFAULT_STAGE_WIDTH = 640;

function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const kept: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const match = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (!fenceChar) {
      if (match) {
        fenceChar = match[1][0];
        fenceLen = match[1].length;
        continue;
      }
      kept.push(line);
    } else if (
      match &&
      match[1][0] === fenceChar &&
      match[1].length >= fenceLen &&
      line.trim().slice(match[1].length).trim() === ""
    ) {
      fenceChar = "";
      fenceLen = 0;
    }
  }
  return kept.join("\n");
}

function normalizeAbsPosix(raw: string): string | null {
  if (!raw.startsWith("/")) return null;
  const out: string[] = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(part);
  }
  return `/${out.join("/")}`;
}

export function normalizeRelativeCanvasPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+/, "");
}

/** Convert any resolved `PathReference` to a project-relative file path, or `null` if outside the project. */
export function toProjectRelativeReferencePath(
  reference: PathReference,
  projectRoot?: string,
): string | null {
  if (reference.path.endsWith("/")) {
    return null;
  }
  if (reference.kind === "projectPath") {
    const normalized = normalizeRelativeCanvasPath(reference.path);
    return normalized || null;
  }
  if (!projectRoot) return null;
  const base = normalizeAbsPosix(projectRoot);
  const full = normalizeAbsPosix(reference.path);
  if (!base || !full) return null;
  if (base === "/") {
    return full.length > 1 ? full.slice(1) : null;
  }
  return full.startsWith(`${base}/`) ? full.slice(base.length + 1) : null;
}

/** Convert a resolved `PathReference` to a project-relative `*.canvas.json` path, or `null` if outside the project. */
export function toProjectRelativeCanvasPath(
  reference: PathReference,
  projectRoot?: string,
): string | null {
  if (!isDesignCanvasFile(reference.path)) {
    return null;
  }
  return toProjectRelativeReferencePath(reference, projectRoot);
}

/**
 * Extract unique `*.canvas.json` file references cited in assistant Markdown prose
 * (inline backtick code spans and non-image Markdown links), ignoring fenced code blocks.
 */
export function extractCanvasManifestReferences(
  markdown: string,
): PathReference[] {
  if (!markdown || !/\.canvas\.json/i.test(markdown)) return [];
  const prose = stripFencedCodeBlocks(markdown);
  const refs: PathReference[] = [];
  const seen = new Set<string>();

  const pushIfCanvas = (classified: ReturnType<typeof classifyInlineCode>) => {
    if (refs.length >= MAX_MANIFEST_CARDS_PER_MESSAGE) return;
    if (
      classified.kind !== "projectPath" &&
      classified.kind !== "externalPath"
    ) {
      return;
    }
    if (classified.path.endsWith("/") || !isDesignCanvasFile(classified.path)) {
      return;
    }
    const dedupeKey = `${classified.kind}:${normalizeRelativeCanvasPath(classified.path).toLowerCase()}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    refs.push(classified);
  };

  // Scan inline code spans and non-image Markdown links in document order.
  const tokenRe =
    /`([^`\n]+)`|(!?)\[[^\]\n]*\]\(([^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/g;
  let match: RegExpExecArray | null;
  while (
    refs.length < MAX_MANIFEST_CARDS_PER_MESSAGE &&
    (match = tokenRe.exec(prose)) !== null
  ) {
    if (match[1] !== undefined) {
      pushIfCanvas(classifyInlineCode(match[1]));
    } else if (match[2] !== "!" && match[3] !== undefined) {
      const target = match[3].replace(/^<|>$/g, "");
      pushIfCanvas(classifyLinkHref(target));
    }
  }

  return refs;
}

export interface ScaledStageMetrics {
  scale: number;
  scaledWidth: number;
  viewportHeight: number;
  iframeWidth: number;
  iframeHeight: number;
  centered: boolean;
}

/**
 * Compute proportional scaling metrics so desktop-width artboards (e.g. 1280×800) fit cleanly
 * inside the conversation column without crushing layout, while narrower mobile artboards stay
 * centered at 1:1 scale with bounded height.
 */
export function computeScaledStageMetrics(
  boardWidth: number,
  boardHeight: number,
  containerWidth: number,
): ScaledStageMetrics {
  const safeBoardW = Math.max(240, Math.round(boardWidth || 480));
  const safeBoardH = Math.max(160, Math.round(boardHeight || 420));
  const safeContainer =
    containerWidth > 0 ? Math.floor(containerWidth) : DEFAULT_STAGE_WIDTH;
  const scale = safeBoardW > safeContainer ? safeContainer / safeBoardW : 1;
  const scaledWidth = Math.max(1, Math.round(safeBoardW * scale));
  const naturalScaledHeight = Math.round(safeBoardH * scale);
  const viewportHeight = Math.min(
    MAX_STAGE_HEIGHT,
    Math.max(MIN_STAGE_HEIGHT, naturalScaledHeight),
  );
  const iframeHeight = Math.max(1, Math.round(viewportHeight / scale));
  return {
    scale,
    scaledWidth,
    viewportHeight,
    iframeWidth: safeBoardW,
    iframeHeight,
    centered: scaledWidth < safeContainer - 2,
  };
}
