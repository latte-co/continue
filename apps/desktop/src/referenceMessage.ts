import type {
  ComposerReference,
  ContextReferenceMeta,
  SessionReferenceMeta,
} from "./pasteAttachments";
import type { ContextItemSummary, Status } from "./protocol";
import {
  attachmentKind,
  quoteReferenceLabel,
  quoteReferencePath,
  sessionReferencePath,
} from "./attachmentKinds";

export const referenceMarker =
  "\n\n引用（相对项目；绝对路径在当前主机，按现有权限读取）：\n";
export const legacyReferenceMarker =
  "\n\n文件引用（相对路径基于当前项目根目录；绝对路径位于当前执行主机。仅引用路径，按当前权限读取）：\n";
export const inlineQuoteMarker = "\n\n<!-- continue-inline-quotes:v1 ";
const inlineQuoteSuffix = " -->";
export const MAX_INLINE_QUOTES = 20;
const MAX_INLINE_QUOTE_TEXT = 8000;
const MAX_INLINE_QUOTE_MANIFEST = 4096;
const INLINE_QUOTE_OPEN = "「";
const INLINE_QUOTE_CLOSE = "」";

export function trimPreservingInlineOffsets(
  text: string,
  references: ComposerReference[],
): { trimmed: string; adjustOffset: (rawOffset: number) => number } {
  const inlineRefs = references.filter(
    (entry) =>
      !entry.attachmentKind &&
      typeof entry.inlineOffset === "number" &&
      Number.isFinite(entry.inlineOffset),
  );

  if (inlineRefs.length === 0) {
    const leading = text.length - text.trimStart().length;
    const trimmed = text.trim();
    return {
      trimmed,
      adjustOffset: (rawOffset) =>
        Math.max(0, Math.min(trimmed.length, Math.trunc(rawOffset) - leading)),
    };
  }

  const inlineOffsets = inlineRefs.map((entry) =>
    Math.max(0, Math.min(text.length, Math.trunc(entry.inlineOffset!))),
  );
  const quoteOffsets = inlineRefs
    .filter((entry) => !!entry.quoteRef)
    .map((entry) =>
      Math.max(0, Math.min(text.length, Math.trunc(entry.inlineOffset!))),
    );
  const minChip = Math.min(...inlineOffsets);
  const maxChip = Math.max(...inlineOffsets);
  const hasQuotes = quoteOffsets.length > 0;
  const minQuote = hasQuotes ? Math.min(...quoteOffsets) : Infinity;
  const maxQuote = hasQuotes ? Math.max(...quoteOffsets) : -Infinity;

  let start = 0;
  while (start < text.length) {
    const ch = text[start];
    if (ch === " " || ch === "\t" || ch === "\r") {
      if (hasQuotes && start >= minQuote) break;
      start++;
      continue;
    }
    if (ch === "\n" && start < minChip) {
      start++;
      continue;
    }
    break;
  }
  let end = text.length;
  while (end > start) {
    const ch = text[end - 1];
    if (ch === " " || ch === "\t" || ch === "\r") {
      if (hasQuotes && end <= maxQuote) break;
      end--;
      continue;
    }
    if (ch === "\n" && end > maxChip) {
      end--;
      continue;
    }
    break;
  }
  const sliced = text.slice(start, end);
  if (!sliced.trim()) {
    if (hasQuotes) {
      const innerStart = Math.max(start, minQuote);
      const innerEnd = Math.min(end, maxQuote);
      if (innerStart < innerEnd) {
        const between = text.slice(innerStart, innerEnd);
        return {
          trimmed: between,
          adjustOffset: (rawOffset) =>
            Math.max(
              0,
              Math.min(between.length, Math.trunc(rawOffset) - innerStart),
            ),
        };
      }
    }
    return {
      trimmed: "",
      adjustOffset: () => 0,
    };
  }
  return {
    trimmed: sliced,
    adjustOffset: (rawOffset) =>
      Math.max(0, Math.min(sliced.length, Math.trunc(rawOffset) - start)),
  };
}

function encodeSessionReferenceUri(s: SessionReferenceMeta): string {
  const params = new URLSearchParams();
  if (s.hostName) params.set("h", s.hostName.slice(0, 128));
  if (s.projectId) params.set("p", s.projectId.slice(0, 128));
  if (s.projectName) params.set("pn", s.projectName.slice(0, 256));
  if (s.projectPath) params.set("pp", s.projectPath.slice(0, 1024));
  if (s.status) params.set("st", s.status);
  params.set("cli", `latte-continue show ${s.hostId}/${s.sessionId}`);
  const qs = params.toString();
  return `${sessionReferencePath(s.hostId, s.sessionId)}${qs ? `?${qs}` : ""}`;
}

export function contextItemToReferenceMeta(
  item: ContextItemSummary,
): ContextReferenceMeta {
  const isPeerSummary =
    item.kind === "peer_link" || item.uri.includes("/peer/");
  const uriOwnerHost = item.uri.startsWith("ctx://")
    ? item.uri.slice("ctx://".length).split("/")[0] || undefined
    : undefined;
  return {
    uri: item.uri,
    connectorId: item.connector_id,
    connectorName: item.connector_name,
    hostId: isPeerSummary ? uriOwnerHost : (item.origin_host_id ?? undefined),
    projectId:
      item.scope_kind === "project"
        ? item.scope_id ||
          (!isPeerSummary ? (item.origin_project_id ?? undefined) : undefined)
        : isPeerSummary
          ? undefined
          : (item.origin_project_id ?? undefined),
  };
}

function encodeContextReferenceUri(c: ContextReferenceMeta): string {
  const base = c.uri.split("?")[0];
  const params = new URLSearchParams();
  if (c.connectorId) params.set("c", c.connectorId.slice(0, 128));
  if (c.connectorName) params.set("cn", c.connectorName.slice(0, 128));
  if (c.hostId) params.set("h", c.hostId.slice(0, 128));
  if (c.projectId) params.set("p", c.projectId.slice(0, 128));
  params.set("cli", `latte-context read "${base}"`);
  const qs = params.toString();
  return `${base}${qs ? `?${qs}` : ""}`;
}

function nonEmptyStr(value: unknown, maxLen: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= maxLen
    ? value
    : undefined;
}

function decodePart(raw: string | undefined): string {
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export interface InlineQuoteSpan {
  s: number;
  e: number;
}

function validInlineQuoteSpan(
  value: unknown,
  maxLength: number,
  prevEnd: number,
  content: string,
): value is InlineQuoteSpan {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "s" && key !== "e")) {
    return false;
  }
  const s = record.s;
  const e = record.e;
  if (
    typeof s !== "number" ||
    typeof e !== "number" ||
    !Number.isSafeInteger(s) ||
    !Number.isSafeInteger(e) ||
    s < prevEnd ||
    s < 0 ||
    e > maxLength ||
    e - s < 3 ||
    e - s - 2 > MAX_INLINE_QUOTE_TEXT
  ) {
    return false;
  }
  if (
    content[s] !== INLINE_QUOTE_OPEN ||
    content[e - 1] !== INLINE_QUOTE_CLOSE
  ) {
    return false;
  }
  return content.slice(s + 1, e - 1).trim().length > 0;
}

function extractInlineQuotes(
  body: string,
  otherRefs: ComposerReference[],
): { text: string; references: ComposerReference[] } {
  const unchanged = { text: body, references: otherRefs };
  if (!body.endsWith(inlineQuoteSuffix)) return unchanged;
  const markerIndex = body.lastIndexOf(inlineQuoteMarker);
  if (markerIndex < 0) return unchanged;
  const rawJson = body.slice(
    markerIndex + inlineQuoteMarker.length,
    body.length - inlineQuoteSuffix.length,
  );
  if (rawJson.length > MAX_INLINE_QUOTE_MANIFEST) return unchanged;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return unchanged;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    parsed.length > MAX_INLINE_QUOTES
  ) {
    return unchanged;
  }
  const content = body.slice(0, markerIndex);
  const spans: InlineQuoteSpan[] = [];
  let prevEnd = 0;
  for (const item of parsed) {
    if (!validInlineQuoteSpan(item, content.length, prevEnd, content)) {
      return unchanged;
    }
    spans.push({ s: item.s, e: item.e });
    prevEnd = item.e;
  }
  if (
    otherRefs.some(
      (ref) =>
        ref.inlineOffset !== undefined &&
        spans.some(
          (span) => span.s < ref.inlineOffset! && ref.inlineOffset! < span.e,
        ),
    )
  ) {
    return unchanged;
  }

  let collapsed = "";
  let cursor = 0;
  let removed = 0;
  const inlineCombined: {
    sortKey: number;
    order: number;
    entry: ComposerReference;
  }[] = [];
  spans.forEach((span, index) => {
    collapsed += content.slice(cursor, span.s);
    const rawQuote = content.slice(span.s + 1, span.e - 1);
    inlineCombined.push({
      sortKey: span.s + 0.5,
      order: index,
      entry: {
        path: quoteReferencePath(`${index}:${span.s}`),
        name: quoteReferenceLabel(rawQuote),
        directory: false,
        inlineOffset: span.s - removed,
        quoteRef: { text: rawQuote },
      },
    });
    removed += span.e - span.s;
    cursor = span.e;
  });
  collapsed += content.slice(cursor);

  const blockRefs: ComposerReference[] = [];
  otherRefs.forEach((ref, index) => {
    if (ref.inlineOffset === undefined) {
      blockRefs.push(ref);
      return;
    }
    const orig = Math.min(ref.inlineOffset, content.length);
    let shift = 0;
    for (const span of spans) {
      if (span.e <= orig) shift += span.e - span.s;
      else break;
    }
    inlineCombined.push({
      sortKey: orig,
      order: spans.length + index,
      entry: {
        ...ref,
        inlineOffset: Math.max(0, Math.min(collapsed.length, orig - shift)),
      },
    });
  });
  inlineCombined.sort((a, b) => a.sortKey - b.sortKey || a.order - b.order);
  return {
    text: collapsed,
    references: [...inlineCombined.map((item) => item.entry), ...blockRefs],
  };
}

export function appendInlineQuoteManifest(
  text: string,
  spans: readonly InlineQuoteSpan[],
): string {
  if (!spans.length) return text;
  return `${text}${inlineQuoteMarker}${JSON.stringify(
    spans.map(({ s, e }) => ({ s, e })),
  )}${inlineQuoteSuffix}`;
}

export function expandInlineQuotesInText(
  text: string,
  references: ComposerReference[],
): {
  text: string;
  spans: InlineQuoteSpan[];
  references: ComposerReference[];
} {
  const { trimmed, adjustOffset } = trimPreservingInlineOffsets(
    text,
    references,
  );
  const quoteItems: {
    text: string;
    offset: number;
    originalIndex: number;
  }[] = [];
  const otherItems: {
    entry: ComposerReference;
    inlineOffset?: number;
    originalIndex: number;
  }[] = [];
  references.forEach((entry, originalIndex) => {
    if (entry.quoteRef) {
      const normalized = entry.quoteRef.text.replace(/\r\n?/g, "\n").trim();
      if (!normalized) return;
      const offset = adjustOffset(
        typeof entry.inlineOffset === "number" &&
          Number.isFinite(entry.inlineOffset)
          ? entry.inlineOffset
          : text.length,
      );
      quoteItems.push({
        text: normalized.slice(0, MAX_INLINE_QUOTE_TEXT),
        offset,
        originalIndex,
      });
      return;
    }
    const inlineOffset =
      !entry.attachmentKind &&
      typeof entry.inlineOffset === "number" &&
      Number.isFinite(entry.inlineOffset)
        ? adjustOffset(entry.inlineOffset)
        : undefined;
    otherItems.push({ entry, inlineOffset, originalIndex });
  });

  if (!quoteItems.length) {
    return {
      text: trimmed,
      spans: [],
      references: otherItems.map(({ entry, inlineOffset }) =>
        inlineOffset !== undefined ? { ...entry, inlineOffset } : entry,
      ),
    };
  }

  quoteItems.sort(
    (a, b) => a.offset - b.offset || a.originalIndex - b.originalIndex,
  );
  let expanded = "";
  let cursor = 0;
  const spans: {
    s: number;
    e: number;
    rawOffset: number;
    originalIndex: number;
  }[] = [];
  for (const item of quoteItems) {
    expanded += trimmed.slice(cursor, item.offset);
    const s = expanded.length;
    expanded += `${INLINE_QUOTE_OPEN}${item.text}${INLINE_QUOTE_CLOSE}`;
    const e = expanded.length;
    spans.push({
      s,
      e,
      rawOffset: item.offset,
      originalIndex: item.originalIndex,
    });
    cursor = item.offset;
  }
  expanded += trimmed.slice(cursor);

  const shiftedOther = otherItems.map(
    ({ entry, inlineOffset, originalIndex }) => {
      if (inlineOffset === undefined) return entry;
      let shift = 0;
      for (const span of spans) {
        if (
          span.rawOffset < inlineOffset ||
          (span.rawOffset === inlineOffset &&
            span.originalIndex < originalIndex)
        ) {
          shift += span.e - span.s;
        }
      }
      return { ...entry, inlineOffset: inlineOffset + shift };
    },
  );

  return {
    text: expanded,
    spans: spans.map(({ s, e }) => ({ s, e })),
    references: shiftedOther,
  };
}

/** The same bounded manifest is sent to the Agent and persisted with the request. */
export function referencePrompt(
  text: string,
  references: ComposerReference[],
  options?: { preserveBody?: boolean },
) {
  if (!references.length) return options?.preserveBody ? text : text.trim();
  let expandedBody: string;
  let remainingRefs: ComposerReference[];
  if (options?.preserveBody) {
    expandedBody = text;
    remainingRefs = references;
  } else {
    const expanded = expandInlineQuotesInText(text, references);
    expandedBody = appendInlineQuoteManifest(expanded.text, expanded.spans);
    remainingRefs = expanded.references;
  }

  if (!remainingRefs.length) return expandedBody;
  const hasFiles = remainingRefs.some(
    (entry) => !entry.sessionRef && !entry.contextRef,
  );
  const hasSession = remainingRefs.some((entry) => !!entry.sessionRef);
  const body =
    expandedBody ||
    (hasFiles
      ? "请查看所附文件。"
      : hasSession
        ? "请结合所引用的对话上下文处理。"
        : "请结合所引用的上下文处理。");
  return `${body}${referenceMarker}${JSON.stringify(
    remainingRefs.map((entry) => {
      const inlineOffset =
        !entry.attachmentKind &&
        typeof entry.inlineOffset === "number" &&
        Number.isFinite(entry.inlineOffset)
          ? Math.max(0, Math.min(body.length, Math.trunc(entry.inlineOffset)))
          : undefined;
      if (entry.sessionRef) {
        // Use the v1-compatible `type: "file"` + `session://` URI envelope so
        // even unupgraded Continue clients hide the manifest and render a chip.
        return {
          path: encodeSessionReferenceUri(entry.sessionRef),
          type: "file",
          name: entry.name || "任务引用",
          ...(inlineOffset !== undefined ? { offset: inlineOffset } : {}),
        };
      }
      if (entry.contextRef) {
        return {
          path: encodeContextReferenceUri(entry.contextRef),
          type: "file",
          name: entry.name || "上下文引用",
          ...(inlineOffset !== undefined ? { offset: inlineOffset } : {}),
        };
      }
      return {
        path: entry.path,
        type: entry.directory ? "directory" : "file",
        ...(entry.name !== entry.path.split("/").at(-1)
          ? { name: entry.name }
          : {}),
        ...(!entry.directory && referenceKind(entry) !== "file"
          ? { kind: referenceKind(entry) }
          : {}),
        ...(inlineOffset !== undefined ? { offset: inlineOffset } : {}),
      };
    }),
  )}`;
}

export function referenceKind(entry: ComposerReference) {
  if (entry.quoteRef || entry.sessionRef || entry.contextRef) return "file";
  return entry.attachmentKind ?? attachmentKind(entry.name, entry.mimeType);
}

/** Only hide a complete App manifest; malformed or arbitrary prose stays intact. */
export function referenceMessage(text: string): {
  text: string;
  references: ComposerReference[];
} {
  const marker = [referenceMarker, legacyReferenceMarker]
    .map((value) => ({ value, index: text.lastIndexOf(value) }))
    .sort((a, b) => b.index - a.index)[0];
  const fallback = extractInlineQuotes(text, []);
  if (marker.index < 0) return fallback;
  const raw = text.slice(marker.index + marker.value.length);
  if (raw.length > 128 * 1024) return fallback;
  try {
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries) || !entries.length || entries.length > 20)
      return fallback;
    const bodyText = text.slice(0, marker.index);
    const references: ComposerReference[] = [];
    const validStatuses = new Set<Status>([
      "ready",
      "running",
      "waiting",
      "completed",
      "failed",
      "stopped",
      "unknown",
    ]);
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return fallback;
      }
      const record = entry as Record<string, unknown>;
      const offsetOk =
        record.offset === undefined ||
        (typeof record.offset === "number" &&
          Number.isSafeInteger(record.offset) &&
          record.offset >= 0 &&
          record.offset <= 131072);
      if (!offsetOk) return fallback;

      const isContextEntry =
        typeof record.path === "string" &&
        record.path.startsWith("ctx://") &&
        (record.type === "file" || record.type === "context");

      if (isContextEntry) {
        const allowedKeys = new Set(["path", "type", "name", "cli", "offset"]);
        if (
          Object.keys(record).some((key) => !allowedKeys.has(key)) ||
          typeof record.path !== "string" ||
          record.path.length > 4096 ||
          record.path.includes("\0")
        ) {
          return fallback;
        }
        const qIndex = record.path.indexOf("?");
        const baseUri =
          qIndex >= 0 ? record.path.slice(0, qIndex) : record.path;
        const queryPart = qIndex >= 0 ? record.path.slice(qIndex + 1) : "";
        if (!baseUri.startsWith("ctx://") || baseUri.length < 8) {
          return fallback;
        }
        const params = new URLSearchParams(queryPart);
        const name =
          nonEmptyStr(record.name, 256) ?? baseUri.split("/").at(-1) ?? baseUri;
        const connectorId = nonEmptyStr(params.get("c"), 128);
        const connectorName = nonEmptyStr(params.get("cn"), 128);
        const hostId = nonEmptyStr(params.get("h"), 128);
        const projectId = nonEmptyStr(params.get("p"), 128);
        const contextRef: ContextReferenceMeta = {
          uri: baseUri,
          ...(connectorId ? { connectorId } : {}),
          ...(connectorName ? { connectorName } : {}),
          ...(hostId ? { hostId } : {}),
          ...(projectId ? { projectId } : {}),
        };
        references.push({
          path: baseUri,
          name,
          directory: false,
          contextRef,
          ...(typeof record.offset === "number"
            ? { inlineOffset: Math.min(record.offset, bodyText.length) }
            : {}),
        });
        continue;
      }

      const isSessionEntry =
        record.type === "session" ||
        (typeof record.path === "string" &&
          record.path.startsWith("session://") &&
          record.type === "file");

      if (isSessionEntry) {
        const allowedKeys = new Set([
          "path",
          "type",
          "name",
          "host_id",
          "host_name",
          "project_id",
          "project_name",
          "project_path",
          "session_id",
          "status",
          "cli",
          "offset",
        ]);
        if (
          Object.keys(record).some((key) => !allowedKeys.has(key)) ||
          typeof record.path !== "string" ||
          !record.path.startsWith("session://") ||
          record.path.length > 4096 ||
          record.path.includes("\0")
        ) {
          return fallback;
        }
        const withoutScheme = record.path.slice("session://".length);
        const qIndex = withoutScheme.indexOf("?");
        const pathPart =
          qIndex >= 0 ? withoutScheme.slice(0, qIndex) : withoutScheme;
        const queryPart = qIndex >= 0 ? withoutScheme.slice(qIndex + 1) : "";
        const slashIdx = pathPart.indexOf("/");
        const pathHost =
          slashIdx >= 0 ? decodePart(pathPart.slice(0, slashIdx)) : "";
        const pathSession =
          slashIdx >= 0 ? decodePart(pathPart.slice(slashIdx + 1)) : "";
        const params = new URLSearchParams(queryPart);

        const hostId =
          nonEmptyStr(record.host_id, 128) ?? nonEmptyStr(pathHost, 128);
        const sessionId =
          nonEmptyStr(record.session_id, 128) ?? nonEmptyStr(pathSession, 128);
        const name = nonEmptyStr(record.name, 256);
        const rawStatus =
          nonEmptyStr(record.status, 32) ?? nonEmptyStr(params.get("st"), 32);
        if (
          !hostId ||
          !sessionId ||
          !name ||
          (record.status !== undefined &&
            (typeof record.status !== "string" ||
              !validStatuses.has(record.status as Status)))
        ) {
          return fallback;
        }
        const hostName =
          nonEmptyStr(record.host_name, 128) ??
          nonEmptyStr(params.get("h"), 128) ??
          (hostId === "local" ? "本机" : hostId);
        const projectId =
          nonEmptyStr(record.project_id, 128) ??
          nonEmptyStr(params.get("p"), 128) ??
          "";
        const projectName =
          nonEmptyStr(record.project_name, 256) ??
          nonEmptyStr(params.get("pn"), 256);
        const projectPath =
          nonEmptyStr(record.project_path, 4096) ??
          nonEmptyStr(params.get("pp"), 4096);
        const status =
          rawStatus && validStatuses.has(rawStatus as Status)
            ? (rawStatus as Status)
            : undefined;

        const sessionRef: SessionReferenceMeta = {
          hostId,
          hostName,
          projectId,
          sessionId,
          ...(projectName ? { projectName } : {}),
          ...(projectPath ? { projectPath } : {}),
          ...(status ? { status } : {}),
        };
        references.push({
          path: sessionReferencePath(sessionRef.hostId, sessionRef.sessionId),
          name,
          directory: false,
          sessionRef,
          ...(typeof record.offset === "number"
            ? { inlineOffset: Math.min(record.offset, bodyText.length) }
            : {}),
        });
        continue;
      }

      if (
        Object.keys(record).some(
          (key) =>
            !["path", "type", "name", "kind", "mime_type", "offset"].includes(
              key,
            ),
        ) ||
        typeof record.path !== "string" ||
        !record.path ||
        record.path.length > 4096 ||
        record.path.includes("\0") ||
        !["file", "directory"].includes(String(record.type)) ||
        (record.kind !== undefined &&
          !["image", "video", "file", "text"].includes(String(record.kind))) ||
        (record.name !== undefined &&
          (typeof record.name !== "string" ||
            !record.name ||
            record.name.length > 256)) ||
        (record.mime_type !== undefined &&
          (typeof record.mime_type !== "string" ||
            record.mime_type.length > 128))
      )
        return fallback;
      references.push({
        path: record.path,
        name:
          (record.name as string | undefined) ??
          record.path.split("/").at(-1) ??
          record.path,
        directory: record.type === "directory",
        attachmentKind: record.kind as ComposerReference["attachmentKind"],
        mimeType: record.mime_type as string | undefined,
        ...(typeof record.offset === "number"
          ? { inlineOffset: Math.min(record.offset, bodyText.length) }
          : {}),
      });
    }
    return extractInlineQuotes(bodyText, references);
  } catch {
    return fallback;
  }
}
