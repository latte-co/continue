import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  LayoutGrid,
  LoaderCircle,
  PanelRightOpen,
  RotateCw,
} from "lucide-react";
import { APPEARANCE_EVENT } from "./appearance";
import {
  computeScaledStageMetrics,
  extractCanvasManifestReferences,
  toProjectRelativeCanvasPath,
} from "./canvasManifestRefs";
import { MessageActionsContext, MessageTurnContext } from "./messageActions";
import {
  createSandboxBlobUrl,
  INLINE_VIEWPORT_MARGIN,
  isElementNearViewport,
  registerInlineSandbox,
  unregisterInlineSandbox,
} from "./PrototypePreview";
import {
  buildSandboxedPrototypeDocument,
  CANVAS_CHANNEL,
  CANVAS_PROTOCOL_VERSION,
  formatDesignTitleFromPath,
  MAX_CANVAS_MANIFEST_BYTES,
  MAX_FILE_PROTOTYPE_BYTES,
  mountSandboxDocument,
  OVERSIZED_BOARD_HTML_ERROR,
  parseDesignCanvasManifest,
  parseManifestSrcTarget,
  parseSandboxMessage,
  readHostThemeSnapshot,
  type DesignCanvasManifest,
  type HostOutboundPayload,
} from "./prototypeSandbox";
import type { PathReference } from "./sessionPathResolver";
import { Badge, Button, IconButton } from "./ui";

interface LoadedManifestState {
  path: string;
  manifest: DesignCanvasManifest;
}

interface LoadedBoardHtmlState {
  key: string;
  html: string;
  loading: boolean;
  error?: string;
}

function decodeTextSource(bytes: Uint8Array): string | null {
  const sniff = bytes.subarray(0, Math.min(bytes.length, 8192));
  if (sniff.includes(0)) return null;
  return new TextDecoder().decode(bytes);
}

function CanvasManifestCard({
  reference,
  isLatest,
  reloadVersion,
  streaming,
}: {
  reference: PathReference;
  isLatest: boolean;
  reloadVersion: number;
  streaming: boolean;
}) {
  const actions = useContext(MessageActionsContext);
  const turnKey = useContext(MessageTurnContext);
  const instanceId = useId();
  const nonce = useRef(
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `canvas-card-${Math.random().toString(36).slice(2)}`,
  ).current;

  const cardRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const boardFileCacheRef = useRef<Map<string, string>>(new Map());
  const lastDecisionRef = useRef<{ text: string; at: number } | null>(null);

  const [loaded, setLoaded] = useState<LoadedManifestState | null>(null);
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const [selectedBoardId, setSelectedBoardId] = useState<string | undefined>(
    undefined,
  );
  const [inView, setInView] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  const [evicted, setEvicted] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [stageWidth, setStageWidth] = useState(640);
  const [boardHtmlState, setBoardHtmlState] =
    useState<LoadedBoardHtmlState | null>(null);
  const [runtimeError, setRuntimeError] = useState("");
  const [themeSnapshot, setThemeSnapshot] = useState(() =>
    readHostThemeSnapshot(),
  );

  const expanded = userExpanded ?? isLatest;
  const effectiveReload = reloadSeq + reloadVersion;

  // Clear cached board HTML whenever the user refreshes or a turn writes files.
  useEffect(() => {
    boardFileCacheRef.current.clear();
  }, [effectiveReload]);

  // Load and strictly validate the referenced `*.canvas.json` manifest.
  // Any missing, non-Continue, binary, or invalid manifest stays silent (`null`) so
  // unrelated files never pollute the conversation with error cards.
  const refKind = reference.kind;
  const refPath = reference.path;
  useEffect(() => {
    if (streaming || !actions.readProjectFile) return;
    let disposed = false;
    const valid = () => !disposed;
    const stableRef: PathReference = { kind: refKind, path: refPath };

    void (async () => {
      try {
        let resolvedRef = stableRef;
        if (actions.resolveReference) {
          resolvedRef = await actions.resolveReference(stableRef, turnKey);
          if (!valid()) return;
        }
        const projectPath = toProjectRelativeCanvasPath(
          resolvedRef,
          actions.projectRoot,
        );
        if (!projectPath) {
          setLoaded(null);
          return;
        }
        const data = await actions.readProjectFile!(
          projectPath,
          valid,
          MAX_CANVAS_MANIFEST_BYTES,
        );
        if (!valid()) return;
        if (data.truncated) {
          setLoaded(null);
          return;
        }
        const rawText = decodeTextSource(data.bytes);
        if (!rawText) {
          setLoaded(null);
          return;
        }
        const parsed = parseDesignCanvasManifest(
          rawText,
          formatDesignTitleFromPath(projectPath),
          { requireExplicitVersion: true },
        );
        if (parsed.error || !parsed.manifest) {
          setLoaded(null);
          return;
        }
        setLoaded({ path: projectPath, manifest: parsed.manifest });
      } catch {
        if (!valid()) return;
        setLoaded(null);
      }
    })();

    return () => {
      disposed = true;
    };
  }, [
    refKind,
    refPath,
    turnKey,
    streaming,
    effectiveReload,
    actions.readProjectFile,
    actions.resolveReference,
    actions.projectRoot,
  ]);

  const activeBoard = useMemo(() => {
    if (!loaded) return undefined;
    const boards = loaded.manifest.artboards;
    return boards.find((b) => b.id === selectedBoardId) ?? boards[0];
  }, [loaded, selectedBoardId]);

  const parsedBoardSrc = useMemo(() => {
    if (!loaded || !activeBoard || activeBoard.html || !activeBoard.src) {
      return null;
    }
    return parseManifestSrcTarget(loaded.path, activeBoard.src);
  }, [loaded, activeBoard]);

  // Lazy viewport visibility tracking so off-screen cards do not fetch HTML or mount iframes.
  useEffect(() => {
    if (inView || !loaded || !expanded) return;
    const el = cardRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const scrollRoot = el.closest<HTMLElement>(".conversation-scroll");
    const markVisible = () => {
      if (isElementNearViewport(el, scrollRoot, INLINE_VIEWPORT_MARGIN)) {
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
  }, [inView, loaded, expanded]);

  // Measure available stage width to proportionally scale desktop-width artboards.
  useEffect(() => {
    if (!loaded || !expanded) return;
    const el = stageRef.current;
    if (!el) return;
    const updateWidth = () => {
      const w = el.clientWidth;
      if (w > 0) setStageWidth(w);
    };
    updateWidth();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, [loaded, expanded]);

  const activeBoardLoadKey = parsedBoardSrc
    ? `${parsedBoardSrc.path}\0${effectiveReload}`
    : "";

  // Read only the currently selected artboard's HTML file (cached across query/hash variants).
  useEffect(() => {
    if (
      !loaded ||
      !expanded ||
      !inView ||
      evicted ||
      !parsedBoardSrc ||
      !actions.readProjectFile
    ) {
      return;
    }
    const loadKey = `${parsedBoardSrc.path}\0${effectiveReload}`;
    const cached = boardFileCacheRef.current.get(parsedBoardSrc.path);
    if (cached !== undefined) {
      setBoardHtmlState({ key: loadKey, html: cached, loading: false });
      return;
    }
    let disposed = false;
    const valid = () => !disposed;
    setBoardHtmlState({ key: loadKey, html: "", loading: true });

    void (async () => {
      try {
        const data = await actions.readProjectFile!(
          parsedBoardSrc.path,
          valid,
          MAX_FILE_PROTOTYPE_BYTES,
        );
        if (!valid()) return;
        if (data.truncated) {
          setBoardHtmlState({
            key: loadKey,
            html: "",
            loading: false,
            error: OVERSIZED_BOARD_HTML_ERROR,
          });
          return;
        }
        const text = decodeTextSource(data.bytes);
        if (text === null) {
          setBoardHtmlState({
            key: loadKey,
            html: "",
            loading: false,
            error: "画板内容为二进制文件，无法预览",
          });
          return;
        }
        boardFileCacheRef.current.set(parsedBoardSrc.path, text);
        setBoardHtmlState({ key: loadKey, html: text, loading: false });
      } catch {
        if (!valid()) return;
        setBoardHtmlState({
          key: loadKey,
          html: "",
          loading: false,
          error: `无法加载画板文件 ${parsedBoardSrc.path}`,
        });
      }
    })();

    return () => {
      disposed = true;
    };
  }, [
    loaded,
    expanded,
    inView,
    evicted,
    parsedBoardSrc,
    effectiveReload,
    actions.readProjectFile,
  ]);

  const activeBoardLoaded =
    boardHtmlState && boardHtmlState.key === activeBoardLoadKey
      ? boardHtmlState
      : null;

  const activeHtml = activeBoard?.html ?? activeBoardLoaded?.html ?? "";
  const activeBoardInvalidSrc = Boolean(
    activeBoard && !activeBoard.html && activeBoard.src && !parsedBoardSrc,
  );

  const canRenderIframe =
    Boolean(loaded) &&
    expanded &&
    inView &&
    !evicted &&
    Boolean(activeBoard) &&
    Boolean(activeHtml);

  // Share the global inline sandbox LRU budget with PrototypePreview.
  useEffect(() => {
    if (!canRenderIframe) {
      unregisterInlineSandbox(instanceId);
      return;
    }
    registerInlineSandbox(instanceId, () => setEvicted(true));
    return () => unregisterInlineSandbox(instanceId);
  }, [canRenderIframe, instanceId]);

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

  // Sync dark/light appearance live into the mounted preview iframe.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const sync = () => {
      const next = readHostThemeSnapshot();
      setThemeSnapshot(next);
      postToIframe({
        type: "theme",
        theme:
          activeBoard?.theme === "dark" || activeBoard?.theme === "light"
            ? activeBoard.theme
            : next.theme,
        vars: next.vars,
      });
    };
    window.addEventListener(APPEARANCE_EVENT, sync);
    return () => window.removeEventListener(APPEARANCE_EVENT, sync);
  }, [activeBoard?.theme, postToIframe]);

  const wrappedDoc = useMemo(() => {
    if (!canRenderIframe || !activeHtml || !loaded || !activeBoard) return "";
    return buildSandboxedPrototypeDocument({
      html: activeHtml,
      nonce,
      theme: themeSnapshot,
      mode: "workspace",
      tokenOverrides: loaded.manifest.tokens,
      forcedTheme:
        activeBoard.theme === "dark" || activeBoard.theme === "light"
          ? activeBoard.theme
          : undefined,
      initialSearch: parsedBoardSrc?.search,
      initialHash: parsedBoardSrc?.hash,
    });
    // `themeSnapshot` streams via postMessage without reloading the iframe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    canRenderIframe,
    activeHtml,
    nonce,
    effectiveReload,
    loaded?.manifest.tokens,
    activeBoard?.theme,
    parsedBoardSrc?.search,
    parsedBoardSrc?.hash,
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
        ? `${baseBlobUrl}${parsedBoardSrc?.hash ?? ""}`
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
      search: parsedBoardSrc?.search,
      hash: parsedBoardSrc?.hash,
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
  }, [wrappedDoc, parsedBoardSrc?.search, parsedBoardSrc?.hash]);

  useEffect(() => {
    if (!canRenderIframe || typeof window === "undefined") return;
    const onMessage = (event: MessageEvent) => {
      const msg = parseSandboxMessage(
        event,
        iframeRef.current?.contentWindow,
        nonce,
      );
      if (!msg) return;
      if (msg.type === "runtime-error") {
        setRuntimeError(msg.message);
      } else if (msg.type === "decision") {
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
        actions.stageDesignTask?.(msg.text);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [canRenderIframe, nonce, actions.stageDesignTask]);

  if (!loaded || !activeBoard) return null;

  const { manifest, path: manifestPath } = loaded;
  const metrics = computeScaledStageMetrics(
    activeBoard.width,
    activeBoard.height,
    stageWidth,
  );
  const openInRightCanvas = () => {
    actions.openCanvasFile?.(manifestPath, activeBoard.id);
  };

  return (
    <section
      ref={cardRef}
      className={`canvas-deliverable-card${expanded ? " is-expanded" : " is-collapsed"}`}
      aria-label={`设计画布预览：${manifest.title}`}
      data-canvas-path={manifestPath}
    >
      <div className="canvas-deliverable-header">
        <div className="canvas-deliverable-meta" title={manifestPath}>
          <LayoutGrid
            size={14}
            className="canvas-deliverable-icon"
            aria-hidden="true"
          />
          <span className="canvas-deliverable-title">{manifest.title}</span>
          <Badge>{manifest.artboards.length} 个画板</Badge>
        </div>
        <div className="canvas-deliverable-actions">
          {expanded && !evicted && (
            <IconButton
              size="xs"
              variant="ghost"
              label="刷新画布预览"
              title="刷新画布预览"
              onClick={() => setReloadSeq((n) => n + 1)}
            >
              <RotateCw size={12.5} aria-hidden="true" />
            </IconButton>
          )}
          <Button
            size="xs"
            variant="ghost"
            leading={
              expanded ? (
                <ChevronUp size={13} aria-hidden="true" />
              ) : (
                <ChevronDown size={13} aria-hidden="true" />
              )
            }
            aria-expanded={expanded}
            onClick={() => {
              setEvicted(false);
              setUserExpanded(!expanded);
            }}
          >
            {expanded ? "收起" : "展开预览"}
          </Button>
          {actions.openCanvasFile && (
            <Button
              size="xs"
              variant="subtle"
              leading={<PanelRightOpen size={12.5} aria-hidden="true" />}
              title="在右侧设计画布中打开并定位到当前画板"
              onClick={openInRightCanvas}
            >
              在画布中打开
            </Button>
          )}
        </div>
      </div>

      {expanded && manifest.artboards.length > 1 && (
        <div
          className="canvas-deliverable-strip"
          role="tablist"
          aria-label="画板切换"
        >
          {manifest.artboards.map((board) => {
            const selected = board.id === activeBoard.id;
            return (
              <button
                key={board.id}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`canvas-deliverable-chip${selected ? " is-active" : ""}`}
                onClick={() => {
                  setEvicted(false);
                  setSelectedBoardId(board.id);
                }}
              >
                {board.title}
              </button>
            );
          })}
        </div>
      )}

      {expanded && (
        <div className="canvas-deliverable-stage" ref={stageRef}>
          {evicted ? (
            <div className="canvas-deliverable-placeholder">
              <Button
                size="sm"
                variant="subtle"
                onClick={() => setEvicted(false)}
              >
                预览已休眠以节省内存 · 点击重新激活
              </Button>
            </div>
          ) : activeBoardInvalidSrc || activeBoardLoaded?.error ? (
            <div className="canvas-deliverable-placeholder">
              <span className="canvas-deliverable-error-text">
                {activeBoardInvalidSrc
                  ? `画板路径无效：${activeBoard.src ?? ""}`
                  : activeBoardLoaded?.error}
              </span>
              {actions.openCanvasFile && (
                <Button size="xs" variant="subtle" onClick={openInRightCanvas}>
                  在右侧画布查看
                </Button>
              )}
            </div>
          ) : !canRenderIframe || frameUrl === null ? (
            <div className="canvas-deliverable-loading" role="status">
              <LoaderCircle size={15} className="spin" aria-hidden="true" />
              <span>正在加载画板预览…</span>
            </div>
          ) : (
            <div
              className={`canvas-deliverable-frame${metrics.centered ? " is-centered" : ""}`}
              style={{
                width: `${metrics.scaledWidth}px`,
                height: `${metrics.viewportHeight}px`,
              }}
            >
              <iframe
                ref={iframeRef}
                key={`${instanceId}:${effectiveReload}:${activeBoard.id}:${parsedBoardSrc?.search ?? ""}:${parsedBoardSrc?.hash ?? ""}`}
                className="canvas-deliverable-iframe"
                title={`${manifest.title} · ${activeBoard.title}`}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                src={frameUrl || undefined}
                srcDoc={frameUrl ? undefined : wrappedDoc}
                style={{
                  width: `${metrics.iframeWidth}px`,
                  height: `${metrics.iframeHeight}px`,
                  transform:
                    metrics.scale < 1 ? `scale(${metrics.scale})` : undefined,
                }}
              />
            </div>
          )}
        </div>
      )}

      {expanded && runtimeError && (
        <div className="canvas-deliverable-runtime" role="status">
          <AlertTriangle size={12.5} aria-hidden="true" />
          <span>原型脚本异常：{runtimeError}</span>
        </div>
      )}
    </section>
  );
}

export function CanvasManifestPreviews({
  text,
  messageKey,
  latestCanvasMessageByPath,
  reloadVersion = 0,
  streaming = false,
}: {
  text: string;
  messageKey: string | number;
  latestCanvasMessageByPath: ReadonlyMap<string, string | number>;
  reloadVersion?: number;
  streaming?: boolean;
}) {
  const actions = useContext(MessageActionsContext);
  const turnKey = useContext(MessageTurnContext);

  const references = useMemo(
    () => extractCanvasManifestReferences(text),
    [text],
  );

  if (references.length === 0 || !actions.readProjectFile) {
    return null;
  }

  return (
    <div className="canvas-deliverable-list">
      {references.map((ref) => {
        const syncResolved = actions.resolveReferenceSync
          ? actions.resolveReferenceSync(ref, turnKey)
          : ref;
        const canonicalPath = toProjectRelativeCanvasPath(
          syncResolved,
          actions.projectRoot,
        );
        const latestOwner = canonicalPath
          ? latestCanvasMessageByPath.get(canonicalPath.toLowerCase())
          : undefined;
        const isLatest =
          latestOwner === undefined || latestOwner === messageKey;
        return (
          <CanvasManifestCard
            key={`${ref.kind}:${ref.path}`}
            reference={ref}
            isLatest={isLatest}
            reloadVersion={reloadVersion}
            streaming={streaming}
          />
        );
      })}
    </div>
  );
}
