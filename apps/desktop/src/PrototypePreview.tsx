import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Code2,
  Eye,
  LayoutGrid,
  LoaderCircle,
  PanelRightOpen,
  RotateCw,
  AlertTriangle,
} from "lucide-react";
import { APPEARANCE_EVENT } from "./appearance";
import { toProjectRelativeReferencePath } from "./canvasManifestRefs";
import { MessageActionsContext, MessageTurnContext } from "./messageActions";
import {
  buildSandboxedPrototypeDocument,
  CANVAS_CHANNEL,
  CANVAS_PROTOCOL_VERSION,
  extractHtmlTitle,
  isPrototypeSourceLikelyComplete,
  MAX_CANVAS_ARTBOARDS,
  MAX_FILE_PROTOTYPE_BYTES,
  MAX_INLINE_PROTOTYPE_BYTES,
  mountSandboxDocument,
  OVERSIZED_BOARD_HTML_ERROR,
  parseDesignCanvasManifest,
  parseManifestSrcTarget,
  parseSandboxMessage,
  readHostThemeSnapshot,
  type HostOutboundPayload,
  type PrototypeFenceKind,
} from "./prototypeSandbox";

const MAX_ACTIVE_INLINE_SANDBOXES = 6;
const MIN_INLINE_HEIGHT = 64;
const MAX_INLINE_HEIGHT = 1000;
const DEFAULT_INLINE_HEIGHT = 200;

// Bounded LRU registry of mounted inline preview instances so long transcripts
// never keep dozens of live iframes alive simultaneously.
const activeInlineSandboxes = new Map<string, () => void>();

export function registerInlineSandbox(id: string, evict: () => void) {
  activeInlineSandboxes.delete(id);
  activeInlineSandboxes.set(id, evict);
  while (activeInlineSandboxes.size > MAX_ACTIVE_INLINE_SANDBOXES) {
    const oldest = activeInlineSandboxes.keys().next().value as
      string | undefined;
    if (!oldest || oldest === id) break;
    const callback = activeInlineSandboxes.get(oldest);
    activeInlineSandboxes.delete(oldest);
    callback?.();
  }
}

export function unregisterInlineSandbox(id: string) {
  activeInlineSandboxes.delete(id);
}

export function resetInlineSandboxRegistryForTests() {
  activeInlineSandboxes.clear();
}

function clampHeight(height: number): number {
  return Math.round(
    Math.min(MAX_INLINE_HEIGHT, Math.max(MIN_INLINE_HEIGHT, height)),
  );
}

export function createSandboxBlobUrl(documentHtml: string): string {
  if (
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof Blob !== "undefined"
  ) {
    return URL.createObjectURL(
      new Blob([documentHtml], { type: "text/html;charset=utf-8" }),
    );
  }
  return "";
}

export const INLINE_VIEWPORT_MARGIN = 240;

export function isElementNearViewport(
  el: HTMLElement,
  scrollRoot: HTMLElement | null,
  margin = INLINE_VIEWPORT_MARGIN,
): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  if (scrollRoot) {
    const rootRect = scrollRoot.getBoundingClientRect();
    if (rootRect.width > 0 || rootRect.height > 0) {
      return (
        rect.bottom >= rootRect.top - margin &&
        rect.top <= rootRect.bottom + margin
      );
    }
  }
  const viewportHeight =
    typeof window !== "undefined" ? window.innerHeight || 0 : 0;
  if (viewportHeight <= 0) return true;
  return rect.bottom >= -margin && rect.top <= viewportHeight + margin;
}

/**
 * Sandboxed inline prototype / design-canvas preview rendered inside assistant messages.
 *
 * Invariant: keeps the raw fenced source inside `<pre hidden>` in the light DOM and uses
 * CSS `attr(...)` labels on dynamic UI status pills so `messageRoot.textContent` stays
 * invariant across preview/source toggles and resize updates (`annotations.ts`).
 */
export function PrototypePreview({
  kind,
  raw,
  autoPreview,
  fenceClosed,
  title: explicitTitle,
  codeClassName,
  copyAction,
  onOpenInCanvas,
  onStageDecision,
}: {
  kind: PrototypeFenceKind;
  raw: string;
  autoPreview: boolean;
  fenceClosed?: boolean;
  title?: string;
  codeClassName?: string;
  copyAction: ReactNode;
  onOpenInCanvas?: (payload: {
    kind: "html" | "canvas";
    title: string;
    explicitTitle?: boolean;
    code: string;
    focusArtboardId?: string;
  }) => void;
  onStageDecision?: (text: string) => void;
}) {
  const actions = useContext(MessageActionsContext);
  const turnKey = useContext(MessageTurnContext);
  const instanceId = useId();
  const nonce = useRef(
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `proto-${Math.random().toString(36).slice(2)}`,
  ).current;

  const containerRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const srcCacheRef = useRef<Map<string, string>>(new Map());
  const resolvedPathCacheRef = useRef<Map<string, string>>(new Map());

  const [mode, setMode] = useState<"preview" | "code">(
    autoPreview ? "preview" : "code",
  );
  const [inView, setInView] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  const [evicted, setEvicted] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [frameHeight, setFrameHeight] = useState(DEFAULT_INLINE_HEIGHT);
  const [runtimeError, setRuntimeError] = useState("");
  const [docTitle, setDocTitle] = useState<string | undefined>(undefined);
  const [selectedCanvasBoardId, setSelectedCanvasBoardId] = useState<
    string | undefined
  >(undefined);
  const [loadedSrcState, setLoadedSrcState] = useState<{
    key: string;
    html: string;
    loading: boolean;
    error?: string;
  } | null>(null);

  // For `canvas` blocks, parse the JSON manifest; if invalid, fall back to source cleanly.
  const canvasParsed = useMemo(
    () =>
      kind === "canvas"
        ? parseDesignCanvasManifest(raw, explicitTitle ?? "设计画布")
        : null,
    [kind, raw, explicitTitle],
  );

  const activeCanvasBoard = useMemo(() => {
    if (!canvasParsed?.manifest) return undefined;
    const boards = canvasParsed.manifest.artboards;
    return (
      boards.find((b) => b.id === selectedCanvasBoardId) ??
      boards.find((b) => Boolean(b.html)) ??
      boards[0]
    );
  }, [canvasParsed, selectedCanvasBoardId]);

  const parsedActiveBoardSrc = useMemo(
    () =>
      kind === "canvas" &&
      activeCanvasBoard &&
      !activeCanvasBoard.html &&
      activeCanvasBoard.src
        ? parseManifestSrcTarget(undefined, activeCanvasBoard.src)
        : null,
    [kind, activeCanvasBoard],
  );

  const activeSrcLoadKey = parsedActiveBoardSrc
    ? `${parsedActiveBoardSrc.path}\0${reloadSeq}`
    : "";

  // Clear cached file contents and resolved paths when the user refreshes or resolution scope changes.
  useEffect(() => {
    srcCacheRef.current.clear();
    resolvedPathCacheRef.current.clear();
  }, [reloadSeq, turnKey, actions.resolveReference, actions.projectRoot]);

  const resolveProjectSrcPath = useCallback(
    async (projectPath: string): Promise<string> => {
      const cached = resolvedPathCacheRef.current.get(projectPath);
      if (cached !== undefined) return cached;
      if (!actions.resolveReference) return projectPath;
      try {
        const resolved = await actions.resolveReference(
          { kind: "projectPath", path: projectPath },
          turnKey,
        );
        const rel = toProjectRelativeReferencePath(
          resolved,
          actions.projectRoot,
        );
        if (rel) {
          const validated = parseManifestSrcTarget(undefined, rel);
          if (validated) {
            resolvedPathCacheRef.current.set(projectPath, validated.path);
            return validated.path;
          }
        }
      } catch {
        // Fall back to the original project-relative path.
      }
      return projectPath;
    },
    [actions.resolveReference, actions.projectRoot, turnKey],
  );

  // Lazily load file-backed artboard `src` for inline ```canvas fences when project reads are available.
  useEffect(() => {
    if (
      !parsedActiveBoardSrc ||
      !actions.readProjectFile ||
      mode !== "preview" ||
      !inView ||
      evicted
    ) {
      return;
    }
    const loadKey = `${parsedActiveBoardSrc.path}\0${reloadSeq}`;
    const cached = srcCacheRef.current.get(parsedActiveBoardSrc.path);
    if (cached !== undefined) {
      setLoadedSrcState({ key: loadKey, html: cached, loading: false });
      return;
    }
    let disposed = false;
    const valid = () => !disposed;
    setLoadedSrcState({ key: loadKey, html: "", loading: true });
    void (async () => {
      try {
        const targetPath = await resolveProjectSrcPath(
          parsedActiveBoardSrc.path,
        );
        if (!valid()) return;
        const data = await actions.readProjectFile!(
          targetPath,
          valid,
          MAX_FILE_PROTOTYPE_BYTES,
        );
        if (!valid()) return;
        if (data.truncated) {
          setLoadedSrcState({
            key: loadKey,
            html: "",
            loading: false,
            error: OVERSIZED_BOARD_HTML_ERROR,
          });
          return;
        }
        const sniff = data.bytes.subarray(0, Math.min(data.bytes.length, 8192));
        if (sniff.includes(0)) {
          setLoadedSrcState({
            key: loadKey,
            html: "",
            loading: false,
            error: "画板文件为二进制内容，无法预览",
          });
          return;
        }
        const decoded = new TextDecoder().decode(data.bytes);
        srcCacheRef.current.set(parsedActiveBoardSrc.path, decoded);
        setLoadedSrcState({ key: loadKey, html: decoded, loading: false });
      } catch {
        if (!valid()) return;
        setLoadedSrcState({
          key: loadKey,
          html: "",
          loading: false,
          error: "读取画板文件失败",
        });
      }
    })();
    return () => {
      disposed = true;
    };
  }, [
    parsedActiveBoardSrc,
    actions.readProjectFile,
    resolveProjectSrcPath,
    mode,
    inView,
    evicted,
    reloadSeq,
  ]);

  const activeLoadedSrc =
    loadedSrcState && loadedSrcState.key === activeSrcLoadKey
      ? loadedSrcState
      : null;

  const effectiveHtml =
    kind === "canvas"
      ? (activeCanvasBoard?.html ?? activeLoadedSrc?.html ?? "")
      : raw;

  const byteSize = useMemo(() => new TextEncoder().encode(raw).length, [raw]);
  const oversized = byteSize > MAX_INLINE_PROTOTYPE_BYTES;

  // Streaming guard: keep waiting while script/style/document tags remain unclosed so
  // partial streaming chunks never mount broken iframes or reload repeatedly.
  const likelyComplete = useMemo(
    () =>
      kind === "canvas"
        ? Boolean(canvasParsed?.manifest)
        : isPrototypeSourceLikelyComplete(effectiveHtml, { fenceClosed }),
    [kind, canvasParsed, effectiveHtml, fenceClosed],
  );
  const settledHtml = likelyComplete ? effectiveHtml : "";

  // Lazy visibility tracking: check immediate viewport geometry + IntersectionObserver
  // anchored to `.conversation-scroll` + passive scroll fallback so WKWebView never stalls
  // an already-visible prototype in the loading state.
  useEffect(() => {
    if (inView) return;
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const scrollRoot = el.closest<HTMLElement>(".conversation-scroll");
    const markVisible = () => {
      if (isElementNearViewport(el, scrollRoot)) {
        setInView(true);
        return true;
      }
      return false;
    };
    if (markVisible()) return;
    let rafId = 0;
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        markVisible();
      });
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      {
        root: scrollRoot ?? null,
        rootMargin: `${INLINE_VIEWPORT_MARGIN}px 0px`,
      },
    );
    observer.observe(el);
    const scrollTarget: HTMLElement | Window = scrollRoot ?? window;
    const onScroll = () => {
      if (markVisible()) {
        observer.disconnect();
        scrollTarget.removeEventListener("scroll", onScroll);
      }
    };
    scrollTarget.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (rafId && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      observer.disconnect();
      scrollTarget.removeEventListener("scroll", onScroll);
    };
  }, [inView, mode]);

  const canRenderIframe =
    mode === "preview" &&
    !oversized &&
    Boolean(settledHtml) &&
    inView &&
    !evicted &&
    (kind !== "canvas" ||
      Boolean(activeCanvasBoard?.html) ||
      Boolean(activeLoadedSrc?.html));

  // Enforce bounded LRU count of active inline iframes.
  useEffect(() => {
    if (!canRenderIframe) {
      unregisterInlineSandbox(instanceId);
      return;
    }
    registerInlineSandbox(instanceId, () => setEvicted(true));
    return () => unregisterInlineSandbox(instanceId);
  }, [canRenderIframe, instanceId]);

  const [themeSnapshot, setThemeSnapshot] = useState(() =>
    readHostThemeSnapshot(),
  );

  const postToIframe = useCallback(
    (payload: HostOutboundPayload) => {
      const target = iframeRef.current?.contentWindow;
      if (!target) return;
      target.postMessage(
        {
          ...payload,
          channel: CANVAS_CHANNEL,
          version: CANVAS_PROTOCOL_VERSION,
          nonce,
        },
        "*",
      );
    },
    [nonce],
  );

  // Sync Continue's dark/light appearance changes live into the mounted iframe.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const sync = () => {
      const next = readHostThemeSnapshot();
      setThemeSnapshot(next);
      postToIframe({ type: "theme", theme: next.theme, vars: next.vars });
    };
    window.addEventListener(APPEARANCE_EVENT, sync);
    return () => window.removeEventListener(APPEARANCE_EVENT, sync);
  }, [postToIframe]);

  // Build sandboxed Blob URL document when settled HTML or reload sequence changes.
  const wrappedDoc = useMemo(() => {
    if (!canRenderIframe || !settledHtml) return "";
    return buildSandboxedPrototypeDocument({
      html: settledHtml,
      nonce,
      theme: themeSnapshot,
      mode: "inline",
      tokenOverrides: canvasParsed?.manifest?.tokens,
      forcedTheme:
        activeCanvasBoard?.theme === "dark" ||
        activeCanvasBoard?.theme === "light"
          ? activeCanvasBoard.theme
          : undefined,
      initialSearch: parsedActiveBoardSrc?.search,
      initialHash: parsedActiveBoardSrc?.hash,
    });
    // `themeSnapshot` is pushed incrementally via postMessage to avoid reloading state on theme toggle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    canRenderIframe,
    settledHtml,
    nonce,
    reloadSeq,
    canvasParsed?.manifest?.tokens,
    activeCanvasBoard?.theme,
    parsedActiveBoardSrc?.search,
    parsedActiveBoardSrc?.hash,
  ]);

  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!wrappedDoc) {
      setFrameUrl(null);
      return;
    }
    setRuntimeError("");
    const hasTauri =
      typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!hasTauri) {
      const baseBlobUrl = createSandboxBlobUrl(wrappedDoc);
      const url = baseBlobUrl
        ? `${baseBlobUrl}${parsedActiveBoardSrc?.hash ?? ""}`
        : "";
      setFrameUrl(url);
      return () => {
        if (baseBlobUrl && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(baseBlobUrl);
        }
      };
    }
    setFrameUrl(null);
    let disposed = false;
    let releaseHandle: (() => void) | null = null;
    void mountSandboxDocument(wrappedDoc, {
      search: parsedActiveBoardSrc?.search,
      hash: parsedActiveBoardSrc?.hash,
    })
      .then((handle) => {
        if (disposed) {
          handle.release();
          return;
        }
        releaseHandle = handle.release;
        setFrameUrl(handle.url);
      })
      .catch(() => {
        if (!disposed) setFrameUrl("");
      });
    return () => {
      disposed = true;
      releaseHandle?.();
      releaseHandle = null;
    };
  }, [wrappedDoc, parsedActiveBoardSrc?.search, parsedActiveBoardSrc?.hash]);

  const lastDecisionRef = useRef<{ text: string; at: number } | null>(null);

  // Listen for authenticated postMessage events from this sandbox instance.
  useEffect(() => {
    if (!canRenderIframe || typeof window === "undefined") return;
    const onMessage = (event: MessageEvent) => {
      const msg = parseSandboxMessage(
        event,
        iframeRef.current?.contentWindow,
        nonce,
      );
      if (!msg) return;
      if (msg.type === "ready") {
        if (msg.title) setDocTitle(msg.title);
        if (typeof msg.height === "number" && msg.height > 0) {
          setFrameHeight(clampHeight(msg.height));
        }
      } else if (msg.type === "resize") {
        setFrameHeight(clampHeight(msg.height));
      } else if (msg.type === "runtime-error") {
        setRuntimeError(msg.message);
      } else if (msg.type === "decision") {
        // Rate-limit & deduplicate sandbox decision drafts so a looping script cannot flood the composer.
        const now = Date.now();
        const prev = lastDecisionRef.current;
        if (
          prev &&
          (now - prev.at < 400 ||
            (prev.text === msg.text && now - prev.at < 2000))
        ) {
          return;
        }
        lastDecisionRef.current = { text: msg.text, at: now };
        onStageDecision?.(msg.text);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [canRenderIframe, nonce, onStageDecision]);

  const resolvedTitle =
    explicitTitle ||
    (kind === "canvas" ? canvasParsed?.manifest?.title : undefined) ||
    docTitle ||
    extractHtmlTitle(effectiveHtml) ||
    (kind === "canvas" ? "设计画布" : "交互原型");

  const fallbackToCode =
    oversized || (kind === "canvas" && Boolean(canvasParsed?.error));
  const effectiveMode = fallbackToCode ? "code" : mode;

  const openCanvas = (focusArtboardId?: string) => {
    if (!onOpenInCanvas) return;
    const basePayload = {
      kind: (kind === "canvas" ? "canvas" : "html") as "canvas" | "html",
      title: resolvedTitle,
      explicitTitle: Boolean(explicitTitle),
      focusArtboardId,
    };
    if (
      kind !== "canvas" ||
      !actions.resolveReference ||
      !canvasParsed?.manifest
    ) {
      onOpenInCanvas({ ...basePayload, code: raw });
      return;
    }
    const manifest = canvasParsed.manifest;
    const hasResolvablePaths =
      Boolean(manifest.designDoc) ||
      manifest.artboards.some((b) => Boolean(!b.html && b.src));
    if (!hasResolvablePaths) {
      onOpenInCanvas({ ...basePayload, code: raw });
      return;
    }
    void (async () => {
      let nextCode = raw;
      try {
        const parsedJson = JSON.parse(raw.trim()) as Record<string, unknown>;
        if (
          parsedJson &&
          typeof parsedJson === "object" &&
          Array.isArray(parsedJson.artboards)
        ) {
          let changed = false;
          const inFlightByPath = new Map<string, Promise<string>>();
          const resolveOnce = (projectPath: string) => {
            let pending = inFlightByPath.get(projectPath);
            if (!pending) {
              pending = resolveProjectSrcPath(projectPath);
              inFlightByPath.set(projectPath, pending);
            }
            return pending;
          };
          const boundedCount = Math.min(
            parsedJson.artboards.length,
            MAX_CANVAS_ARTBOARDS,
          );
          const resolvedHead = await Promise.all(
            parsedJson.artboards.slice(0, boundedCount).map(async (item) => {
              if (
                !item ||
                typeof item !== "object" ||
                typeof (item as { src?: unknown }).src !== "string" ||
                (typeof (item as { html?: unknown }).html === "string" &&
                  (item as { html: string }).html.trim().length > 0)
              ) {
                return item;
              }
              const rawSrc = (item as { src: string }).src;
              const parsedSrc = parseManifestSrcTarget(undefined, rawSrc);
              if (!parsedSrc) return item;
              const resolvedPath = await resolveOnce(parsedSrc.path);
              const rewrittenSrc = `${resolvedPath}${parsedSrc.search}${parsedSrc.hash}`;
              if (rewrittenSrc === rawSrc) return item;
              changed = true;
              return {
                ...(item as Record<string, unknown>),
                src: rewrittenSrc,
              };
            }),
          );
          const nextArtboards =
            boundedCount < parsedJson.artboards.length
              ? [...resolvedHead, ...parsedJson.artboards.slice(boundedCount)]
              : resolvedHead;
          let nextDesignDoc = parsedJson.designDoc;
          if (
            typeof parsedJson.designDoc === "string" &&
            parsedJson.designDoc.trim()
          ) {
            const parsedDoc = parseManifestSrcTarget(
              undefined,
              parsedJson.designDoc,
            );
            if (parsedDoc) {
              const resolvedDoc = await resolveOnce(parsedDoc.path);
              if (resolvedDoc !== parsedJson.designDoc) {
                nextDesignDoc = resolvedDoc;
                changed = true;
              }
            }
          }
          if (changed) {
            nextCode = JSON.stringify(
              {
                ...parsedJson,
                ...(nextDesignDoc !== undefined
                  ? { designDoc: nextDesignDoc }
                  : {}),
                artboards: nextArtboards,
              },
              null,
              2,
            );
          }
        }
      } catch {
        nextCode = raw;
      }
      onOpenInCanvas({ ...basePayload, code: nextCode });
    })();
  };

  const isPreview = effectiveMode === "preview";

  return (
    <div
      className={
        isPreview
          ? "prototype-block is-seamless"
          : "code-block prototype-block is-source"
      }
      ref={containerRef}
    >
      {isPreview ? (
        <div
          className="prototype-floating-actions"
          role="toolbar"
          aria-label="交互原型操作"
        >
          <button
            type="button"
            className="prototype-float-btn"
            aria-label="源码"
            title="查看源码"
            onClick={() => setMode("code")}
          >
            <Code2 size={13} aria-hidden="true" />
          </button>
          {!evicted && (
            <button
              type="button"
              className="prototype-float-btn"
              aria-label="刷新原型"
              title="刷新原型"
              onClick={() => setReloadSeq((n) => n + 1)}
            >
              <RotateCw size={13} aria-hidden="true" />
            </button>
          )}
          {onOpenInCanvas && !oversized && (
            <button
              type="button"
              className="prototype-float-btn prototype-float-open-canvas"
              aria-label="在右侧画布中打开"
              title="在右侧画布中打开（支持多画板对比、元素标注与 Token 调参）"
              onClick={() => openCanvas(activeCanvasBoard?.id)}
            >
              <PanelRightOpen size={13} aria-hidden="true" />
              <span className="prototype-btn-label" data-label="画布" />
            </button>
          )}
          {copyAction}
        </div>
      ) : (
        <div className="code-block-heading prototype-block-heading">
          <span className="prototype-heading-title">
            {kind === "canvas" ? (
              <LayoutGrid size={13.5} aria-hidden="true" />
            ) : (
              <Code2 size={13.5} aria-hidden="true" />
            )}
            <span
              className="prototype-heading-label"
              data-label={resolvedTitle}
              aria-label={resolvedTitle}
            />
          </span>
          <div className="prototype-heading-actions">
            <div
              className="diagram-mode-switch"
              role="group"
              aria-label="展示模式"
            >
              <button
                type="button"
                className="diagram-mode-btn"
                aria-pressed={false}
                aria-label="预览"
                disabled={fallbackToCode}
                onClick={() => {
                  setEvicted(false);
                  setMode("preview");
                }}
              >
                <Eye size={12} aria-hidden="true" />
                <span className="prototype-btn-label" data-label="预览" />
              </button>
              <button
                type="button"
                className="diagram-mode-btn is-active"
                aria-pressed={true}
                aria-label="源码"
                onClick={() => setMode("code")}
              >
                <Code2 size={12} aria-hidden="true" />
                <span className="prototype-btn-label" data-label="源码" />
              </button>
            </div>
            {onOpenInCanvas && !oversized && (
              <button
                type="button"
                className="prototype-action-btn prototype-open-canvas-btn"
                aria-label="在右侧画布中打开"
                title="在右侧画布中打开（支持多画板对比、元素标注与 Token 调参）"
                onClick={() => openCanvas(activeCanvasBoard?.id)}
              >
                <PanelRightOpen size={12.5} aria-hidden="true" />
                <span
                  className="prototype-btn-label"
                  data-label="在画布中打开"
                />
              </button>
            )}
            {copyAction}
          </div>
        </div>
      )}

      {kind === "canvas" &&
        isPreview &&
        canvasParsed?.manifest &&
        canvasParsed.manifest.artboards.length > 1 && (
          <div
            className="prototype-canvas-strip"
            role="tablist"
            aria-label="画布画板列表"
          >
            {canvasParsed.manifest.artboards.map((board) => {
              const selected = board.id === activeCanvasBoard?.id;
              return (
                <button
                  key={board.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`prototype-canvas-chip${selected ? " is-active" : ""}`}
                  data-label={board.title}
                  aria-label={board.title}
                  onClick={() => {
                    setEvicted(false);
                    setSelectedCanvasBoardId(board.id);
                    if (
                      !board.html &&
                      !actions.readProjectFile &&
                      onOpenInCanvas
                    ) {
                      openCanvas(board.id);
                    }
                  }}
                />
              );
            })}
          </div>
        )}

      {isPreview && (
        <div
          className="prototype-stage"
          style={
            canRenderIframe
              ? { height: `${frameHeight}px` }
              : { minHeight: "120px" }
          }
        >
          {evicted ? (
            <div className="prototype-placeholder">
              <button
                type="button"
                className="prototype-reactivate-btn"
                aria-label="点击重新激活交互原型"
                data-label="原型已休眠以节省内存 · 点击重新激活"
                onClick={() => setEvicted(false)}
              />
            </div>
          ) : kind === "canvas" &&
            activeCanvasBoard &&
            !activeCanvasBoard.html &&
            !activeLoadedSrc?.html ? (
            activeLoadedSrc?.loading ? (
              <div className="diagram-board-loading" role="status">
                <LoaderCircle size={15} className="spin" aria-hidden="true" />
                <span data-loading-label="正在加载画板…" />
              </div>
            ) : activeLoadedSrc?.error ? (
              <div className="prototype-placeholder">
                <button
                  type="button"
                  className="prototype-reactivate-btn"
                  aria-label={activeLoadedSrc.error}
                  data-label={activeLoadedSrc.error}
                  onClick={() => openCanvas(activeCanvasBoard.id)}
                />
              </div>
            ) : (
              <div className="prototype-placeholder">
                <button
                  type="button"
                  className="prototype-reactivate-btn"
                  aria-label="在右侧画布加载文件画板"
                  data-label={`画板引用文件 ${activeCanvasBoard.src ?? ""} · 点击在右侧画布打开`}
                  onClick={() => openCanvas(activeCanvasBoard.id)}
                />
              </div>
            )
          ) : !settledHtml || frameUrl === null ? (
            <div className="diagram-board-loading" role="status">
              <LoaderCircle size={15} className="spin" aria-hidden="true" />
              <span data-loading-label="正在生成交互原型…" />
            </div>
          ) : (
            <iframe
              ref={iframeRef}
              key={`${instanceId}:${reloadSeq}:${activeCanvasBoard?.id ?? "single"}`}
              className="prototype-iframe"
              title={resolvedTitle}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              src={frameUrl || undefined}
              srcDoc={frameUrl ? undefined : wrappedDoc}
            />
          )}
        </div>
      )}

      {runtimeError && effectiveMode === "preview" && (
        <div
          className="prototype-runtime-banner"
          role="status"
          aria-label={`原型运行提示：${runtimeError}`}
        >
          <AlertTriangle size={12.5} aria-hidden="true" />
          <span
            className="prototype-runtime-text"
            data-label={`原型脚本异常：${runtimeError}`}
          />
        </div>
      )}

      {fallbackToCode && (
        <div
          className="diagram-fallback-banner"
          data-fallback-label={
            oversized
              ? "原型源码超过 512 KiB 内联上限，已展示源码"
              : (canvasParsed?.error ?? "画布格式无效，已展示源码")
          }
        />
      )}

      <pre className="prototype-source-pre" hidden={effectiveMode !== "code"}>
        <code className={codeClassName}>{raw}</code>
      </pre>
    </div>
  );
}
