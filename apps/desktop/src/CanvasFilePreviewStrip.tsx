import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Code2, Globe, PanelRightOpen } from "lucide-react";
import { message } from "./api";
import { APPEARANCE_EVENT } from "./appearance";
import { classifyInlineCode, classifyLinkHref } from "./inlineReferences";
import { MessageActionsContext, MessageTurnContext } from "./messageActions";
import {
  buildSandboxedPrototypeDocument,
  extractHtmlTitle,
  formatDesignTitleFromPath,
  isCanvasOpenableFile,
  isDesignCanvasFile,
  isPrototypeHtmlFile,
  MAX_CANVAS_MANIFEST_BYTES,
  MAX_INLINE_PROTOTYPE_BYTES,
  mountSandboxDocument,
  parseDesignCanvasManifest,
  readHostThemeSnapshot,
  resolveManifestRelativePath,
  splitHtmlArtboards,
} from "./prototypeSandbox";
import {
  createSandboxBlobUrl,
  registerInlineSandbox,
  unregisterInlineSandbox,
} from "./PrototypePreview";

const MAX_FILE_PREVIEWS_PER_MESSAGE = 4;

interface ReferencedDesignFile {
  projectPath: string;
  kind: "html" | "canvas";
}

function normalizePosixAbsolute(raw: string): string | null {
  if (!raw.startsWith("/")) return null;
  const parts: string[] = [];
  for (const segment of raw.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return `/${parts.join("/")}`;
}

function toProjectRelativePath(
  root: string | undefined,
  external: string,
): string | null {
  if (!root) return null;
  const base = normalizePosixAbsolute(root);
  const full = normalizePosixAbsolute(external);
  if (!base || !full) return null;
  if (base === "/") return full.length > 1 ? full.slice(1) : null;
  return full.startsWith(`${base}/`) ? full.slice(base.length + 1) : null;
}

function toAbsoluteProjectPath(
  root: string | undefined,
  relative: string,
): string | null {
  if (!root) return null;
  return `${root.replace(/\/$/, "")}/${relative.replace(/^\.\//, "").replace(/^\//, "")}`;
}

/**
 * Strip fenced code blocks so paths quoted inside multi-line code samples do not
 * spuriously trigger inline canvas thumbnail cards.
 */
function stripFencedCodeBlocks(markdown: string): string {
  return markdown.replace(
    /(^|\n)[ \t]*(?:```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*(?:```|~~~)[ \t]*(?=\n|$)|$)/g,
    "$1",
  );
}

/**
 * Extract up to 4 unique `.html` / `*.canvas.json` project-relative file references
 * mentioned via inline code spans or Markdown links in an assistant reply.
 */
export function extractReferencedDesignFiles(
  markdown: string,
  options: {
    projectRoot?: string;
    resolveSync?: (
      ref: { kind: "projectPath"; path: string },
      turnKey?: string,
    ) => { kind: "projectPath" | "externalPath"; path: string };
    turnKey?: string;
  } = {},
): ReferencedDesignFile[] {
  if (
    !markdown ||
    (!markdown.includes(".html") &&
      !markdown.includes(".htm") &&
      !markdown.includes(".xhtml") &&
      !markdown.includes(".canvas.json"))
  ) {
    return [];
  }
  const prose = stripFencedCodeBlocks(markdown);
  const seen = new Set<string>();
  const results: ReferencedDesignFile[] = [];

  const considerRef = (ref: ReturnType<typeof classifyInlineCode>) => {
    if (results.length >= MAX_FILE_PREVIEWS_PER_MESSAGE) return;
    if (ref.kind !== "projectPath" && ref.kind !== "externalPath") return;
    if (ref.path.endsWith("/")) return;
    const resolved =
      ref.kind === "projectPath" && options.resolveSync
        ? options.resolveSync(ref, options.turnKey)
        : ref;
    const rel =
      resolved.kind === "projectPath"
        ? resolved.path.replace(/^\.\//, "")
        : toProjectRelativePath(options.projectRoot, resolved.path);
    if (!rel || rel.endsWith("/") || !isCanvasOpenableFile(rel)) return;
    if (seen.has(rel)) return;
    seen.add(rel);
    results.push({
      projectPath: rel,
      kind: isDesignCanvasFile(rel) ? "canvas" : "html",
    });
  };

  // Match inline backtick code spans (single-backtick spans without newlines).
  const inlineCodeRe = /`([^`\n]{1,512})`/g;
  for (let m = inlineCodeRe.exec(prose); m; m = inlineCodeRe.exec(prose)) {
    considerRef(classifyInlineCode(m[1]));
    if (results.length >= MAX_FILE_PREVIEWS_PER_MESSAGE) return results;
  }

  // Match Markdown links `[label](href)` (excluding images `![alt](href)`).
  const linkRe = /(?<!!)\[[^\]]*\]\(([^)\s]+)\)/g;
  for (let m = linkRe.exec(prose); m; m = linkRe.exec(prose)) {
    considerRef(classifyLinkHref(m[1]));
    if (results.length >= MAX_FILE_PREVIEWS_PER_MESSAGE) return results;
  }

  return results;
}

interface LoadedThumbnail {
  title: string;
  html: string;
  boardCount: number;
  tokens?: Record<string, string>;
  forcedTheme?: "dark" | "light";
}

function CanvasFilePreviewCard({
  file,
  onFail,
}: {
  file: ReferencedDesignFile;
  onFail: (path: string) => void;
}) {
  const actions = useContext(MessageActionsContext);
  const onFailRef = useRef(onFail);
  onFailRef.current = onFail;
  const instanceId = useId();
  const nonce = useRef(
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `thumb-${Math.random().toString(36).slice(2)}`,
  ).current;
  const cardRef = useRef<HTMLDivElement>(null);

  const [inView, setInView] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  const [evicted, setEvicted] = useState(false);
  const [loaded, setLoaded] = useState<LoadedThumbnail | null>(null);
  const [failed, setFailed] = useState(false);
  const [themeSnapshot, setThemeSnapshot] = useState(() =>
    readHostThemeSnapshot(),
  );

  // Lazy visibility tracking via IntersectionObserver.
  useEffect(() => {
    const el = cardRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const sync = () => setThemeSnapshot(readHostThemeSnapshot());
    window.addEventListener(APPEARANCE_EVENT, sync);
    return () => window.removeEventListener(APPEARANCE_EVENT, sync);
  }, []);

  // Load bounded file content when visible. Silently hide if missing/binary/too large.
  useEffect(() => {
    if (!inView || !actions.readProjectFile) return;
    let cancelled = false;
    const isValid = () => !cancelled;
    const markFailed = () => {
      setFailed(true);
      onFailRef.current(file.projectPath);
    };
    setLoaded(null);
    setFailed(false);

    const run = async () => {
      try {
        const readLimit =
          file.kind === "canvas"
            ? MAX_CANVAS_MANIFEST_BYTES
            : MAX_INLINE_PROTOTYPE_BYTES;
        const data = await actions.readProjectFile!(
          file.projectPath,
          isValid,
          readLimit,
        );
        if (cancelled) return;
        if (data.directory || data.truncated || data.bytes.length === 0) {
          markFailed();
          return;
        }
        const sniff = data.bytes.subarray(0, Math.min(data.bytes.length, 4096));
        if (sniff.includes(0)) {
          markFailed();
          return;
        }
        const raw = new TextDecoder().decode(data.bytes);

        if (file.kind === "canvas") {
          const parsed = parseDesignCanvasManifest(
            raw,
            formatDesignTitleFromPath(file.projectPath),
          );
          if (!parsed.manifest || parsed.manifest.artboards.length === 0) {
            markFailed();
            return;
          }
          const manifest = parsed.manifest;
          const firstBoard =
            manifest.artboards.find((b) => Boolean(b.html)) ??
            manifest.artboards[0];
          let boardHtml = firstBoard.html ?? "";
          if (!boardHtml && firstBoard.src) {
            const resolvedSrc = resolveManifestRelativePath(
              file.projectPath,
              firstBoard.src,
            );
            if (!resolvedSrc) {
              markFailed();
              return;
            }
            const srcData = await actions.readProjectFile!(
              resolvedSrc,
              isValid,
              MAX_INLINE_PROTOTYPE_BYTES,
            );
            if (cancelled) return;
            if (
              srcData.directory ||
              srcData.truncated ||
              srcData.bytes.length === 0
            ) {
              markFailed();
              return;
            }
            const srcSniff = srcData.bytes.subarray(
              0,
              Math.min(srcData.bytes.length, 4096),
            );
            if (srcSniff.includes(0)) {
              markFailed();
              return;
            }
            boardHtml = new TextDecoder().decode(srcData.bytes);
          }
          if (!boardHtml.trim()) {
            markFailed();
            return;
          }
          setLoaded({
            title:
              manifest.title || formatDesignTitleFromPath(file.projectPath),
            html: boardHtml,
            boardCount: manifest.artboards.length,
            tokens: manifest.tokens,
            forcedTheme:
              firstBoard.theme === "dark" || firstBoard.theme === "light"
                ? firstBoard.theme
                : undefined,
          });
          return;
        }

        const boards = splitHtmlArtboards(
          raw,
          formatDesignTitleFromPath(file.projectPath),
        );
        const firstHtml = boards?.[0]?.html ?? raw;
        const resolvedTitle =
          extractHtmlTitle(raw) || formatDesignTitleFromPath(file.projectPath);
        setLoaded({
          title: resolvedTitle,
          html: firstHtml,
          boardCount: Math.max(1, boards?.length ?? 1),
        });
      } catch {
        if (!cancelled) markFailed();
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [inView, file.kind, file.projectPath, actions.readProjectFile]);

  const canRenderIframe = Boolean(loaded?.html) && inView && !evicted;

  useEffect(() => {
    if (!canRenderIframe) {
      unregisterInlineSandbox(instanceId);
      return;
    }
    registerInlineSandbox(instanceId, () => setEvicted(true));
    return () => unregisterInlineSandbox(instanceId);
  }, [canRenderIframe, instanceId]);

  const wrappedDoc = useMemo(() => {
    if (!canRenderIframe || !loaded?.html) return "";
    return buildSandboxedPrototypeDocument({
      html: loaded.html,
      nonce,
      theme: themeSnapshot,
      mode: "inline",
      tokenOverrides: loaded.tokens,
      forcedTheme: loaded.forcedTheme,
    });
  }, [canRenderIframe, loaded, nonce, themeSnapshot]);

  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!wrappedDoc) {
      setFrameUrl(null);
      return;
    }
    const hasTauri =
      typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!hasTauri) {
      const url = createSandboxBlobUrl(wrappedDoc);
      setFrameUrl(url);
      return () => {
        if (url && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(url);
        }
      };
    }
    setFrameUrl(null);
    let disposed = false;
    let releaseHandle: (() => void) | null = null;
    void mountSandboxDocument(wrappedDoc).then((handle) => {
      if (disposed) {
        handle.release();
        return;
      }
      releaseHandle = handle.release;
      setFrameUrl(handle.url);
    });
    return () => {
      disposed = true;
      releaseHandle?.();
      releaseHandle = null;
    };
  }, [wrappedDoc]);

  if (failed) return null;

  const isHtml = isPrototypeHtmlFile(file.projectPath);
  const localBrowserPath =
    isHtml && actions.localHost
      ? toAbsoluteProjectPath(actions.projectRoot, file.projectPath)
      : null;
  const displayTitle =
    loaded?.title ?? formatDesignTitleFromPath(file.projectPath);
  const badgeLabel =
    loaded && loaded.boardCount > 1
      ? `${loaded.boardCount} 画板`
      : file.kind === "canvas"
        ? "画布"
        : "HTML";

  const openInCanvas = () => {
    actions.openCanvasFile?.(file.projectPath);
  };
  const openInBrowser = () => {
    if (!localBrowserPath) return;
    void invoke("open_path", { path: localBrowserPath }).catch((e) =>
      actions.reportError?.(message(e)),
    );
  };
  const openSource = () => {
    actions.openFile?.(file.projectPath);
  };

  // Keep the hidden probe container mounted while fetching so IntersectionObserver
  // works, and only paint the full preview card once the file exists and parses cleanly.
  if (!loaded) {
    return (
      <div
        ref={cardRef}
        className="canvas-file-card-probe"
        data-path={file.projectPath}
        aria-hidden="true"
      />
    );
  }

  // All visible labels use CSS `attr(data-label)` so zero light-DOM text nodes are
  // added under `MessageContent` (preserving `AnnotationUI` text offsets).
  return (
    <div
      ref={cardRef}
      className="canvas-file-card"
      data-kind={file.kind}
      data-path={file.projectPath}
    >
      <div className="canvas-file-card-stage">
        {evicted ? (
          <button
            type="button"
            className="canvas-file-card-placeholder canvas-file-card-reactivate"
            data-label="点击恢复缩略预览"
            aria-label="点击恢复缩略预览"
            onClick={() => setEvicted(false)}
          />
        ) : frameUrl !== null ? (
          <>
            <iframe
              className="canvas-file-card-iframe"
              title={`${displayTitle} 缩略预览`}
              sandbox="allow-scripts"
              src={frameUrl || undefined}
              srcDoc={frameUrl ? undefined : wrappedDoc}
              tabIndex={-1}
              aria-hidden="true"
              referrerPolicy="no-referrer"
            />
            <button
              type="button"
              className="canvas-file-card-stage-hit"
              aria-label={`在设计画布中打开 ${displayTitle}`}
              title={`点击在设计画布中打开 ${file.projectPath}`}
              onClick={openInCanvas}
            />
          </>
        ) : (
          <button
            type="button"
            className="canvas-file-card-placeholder"
            data-label="正在生成画板缩略图…"
            aria-label={`在设计画布中打开 ${displayTitle}`}
            onClick={openInCanvas}
          />
        )}
        <span
          className="canvas-file-card-badge"
          data-label={badgeLabel}
          aria-hidden="true"
        />
      </div>
      <div className="canvas-file-card-footer">
        <div className="canvas-file-card-info" title={file.projectPath}>
          <span
            className="canvas-file-card-title"
            data-label={displayTitle}
            aria-label={displayTitle}
          />
          <span
            className="canvas-file-card-path"
            data-label={file.projectPath}
            aria-hidden="true"
          />
        </div>
        <div className="canvas-file-card-actions">
          {actions.openCanvasFile && (
            <button
              type="button"
              className="canvas-file-card-btn is-primary"
              aria-label={`使用画布打开 ${file.projectPath}`}
              title="使用设计画布打开"
              onClick={openInCanvas}
            >
              <PanelRightOpen size={12} aria-hidden="true" />
              <span className="canvas-file-btn-label" data-label="画布" />
            </button>
          )}
          {localBrowserPath && (
            <button
              type="button"
              className="canvas-file-card-btn"
              aria-label={`在浏览器中打开 ${file.projectPath}`}
              title="在系统默认浏览器中打开"
              onClick={openInBrowser}
            >
              <Globe size={12} aria-hidden="true" />
              <span className="canvas-file-btn-label" data-label="浏览器" />
            </button>
          )}
          {actions.openFile && (
            <button
              type="button"
              className="canvas-file-card-btn"
              aria-label={`打开源码 ${file.projectPath}`}
              title="在工作区文件树中查看源码"
              onClick={openSource}
            >
              <Code2 size={12} aria-hidden="true" />
              <span className="canvas-file-btn-label" data-label="源码" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Renders compact scaled-down sandbox thumbnail cards beneath an assistant reply
 * when the reply references local `.html` or `*.canvas.json` project files.
 *
 * Invariant: adds zero text nodes to the light DOM so `AnnotationUI` text offsets
 * on the preceding Markdown stay completely unchanged.
 */
export function CanvasFilePreviewStrip({ text }: { text: string }) {
  const actions = useContext(MessageActionsContext);
  const turnKey = useContext(MessageTurnContext);
  const [failedPaths, setFailedPaths] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const files = useMemo(() => {
    if (!actions.readProjectFile || !actions.openCanvasFile) return [];
    return extractReferencedDesignFiles(text, {
      projectRoot: actions.projectRoot,
      resolveSync: actions.resolveReferenceSync,
      turnKey,
    });
  }, [
    text,
    actions.readProjectFile,
    actions.openCanvasFile,
    actions.projectRoot,
    actions.resolveReferenceSync,
    turnKey,
  ]);

  useEffect(() => {
    setFailedPaths(new Set());
  }, [text, actions.projectRoot, actions.readProjectFile]);

  const visibleFiles = files.filter(
    (file) => !failedPaths.has(file.projectPath),
  );

  if (visibleFiles.length === 0) return null;

  return (
    <div
      className="canvas-file-previews"
      role="region"
      aria-label="画板缩略预览"
    >
      {visibleFiles.map((file) => (
        <CanvasFilePreviewCard
          key={file.projectPath}
          file={file}
          onFail={(path) =>
            setFailedPaths((prev) => {
              if (prev.has(path)) return prev;
              const next = new Set(prev);
              next.add(path);
              return next;
            })
          }
        />
      ))}
    </div>
  );
}
