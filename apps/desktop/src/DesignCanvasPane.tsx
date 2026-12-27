import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUp,
  BookOpen,
  FileCode2,
  LoaderCircle,
  RotateCw,
  Send,
  Trash2,
  X,
} from "lucide-react";
import { message, request } from "./api";
import { APPEARANCE_EVENT } from "./appearance";
import { CodeView } from "./CodeView";
import {
  DESIGN_CANVAS_MAX_SCALE,
  DESIGN_CANVAS_MIN_SCALE,
  wheelZoomFactor,
  zoomCanvasAt,
} from "./designCanvasCamera";
import { DesignCanvasDock, type CanvasMode } from "./DesignCanvasDock";
import {
  canvasTaskError,
  DESIGN_DOC_CANDIDATES,
  discoverProjectDesignDoc,
  MAX_CANVAS_TASK_ANNOTATIONS,
  MAX_CANVAS_TASK_COMMENT,
  type CanvasSpatialAnnotation,
  type CanvasTaskPayload,
  type CanvasTokenOverride,
  type DesignSystemDocSummary,
} from "./designSystemDoc";
import { loadSource } from "./sourceLoader";
import { useDesignCanvasCamera } from "./useDesignCanvasCamera";
import {
  buildSandboxedPrototypeDocument,
  CANVAS_CHANNEL,
  CANVAS_PROTOCOL_VERSION,
  classifyTokenValue,
  extractCssCustomProperties,
  extractHtmlTitle,
  formatDesignTitleFromPath,
  isDesignCanvasFile,
  MAX_CANVAS_MANIFEST_BYTES,
  MAX_FILE_PROTOTYPE_BYTES,
  mountSandboxDocument,
  normalizeHexColor,
  parseDesignCanvasManifest,
  parseManifestSrcTarget,
  parseSandboxMessage,
  readHostThemeSnapshot,
  resolveManifestRelativePath,
  splitHtmlArtboards,
  type ArtboardSpec,
  type HostOutboundPayload,
  type InspectedElementInfo,
} from "./prototypeSandbox";
import { createSandboxBlobUrl } from "./PrototypePreview";
import type { Event, Project } from "./protocol";
import { latestTurnChanges } from "./transcript";
import type { WorkspaceTab } from "./workspaceState";
import {
  Badge,
  Button,
  ColorField,
  EmptyState,
  IconButton,
  NoticeBanner,
  Slider,
  StateBlock,
  TextInput,
} from "./ui";

export type CanvasTab = Extract<WorkspaceTab, { kind: "canvas" }>;
export type { CanvasMode } from "./DesignCanvasDock";

interface ResolvedArtboard extends ArtboardSpec {
  resolvedHtml: string;
  resolvedPath?: string;
  resolvedSearch?: string;
  resolvedHash?: string;
  error?: string;
}

interface PendingAnnotationDraft {
  artboardId: string;
  artboardTitle: string;
  x: number;
  y: number;
  element: InspectedElementInfo | null;
}

const MIN_SCALE = DESIGN_CANVAS_MIN_SCALE;
const MAX_SCALE = DESIGN_CANVAS_MAX_SCALE;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parseLengthPx(value: string): { num: number; unit: string } | null {
  const m = value.trim().match(/^(-?\d+(?:\.\d+)?)(px|rem|em|%)$/);
  if (!m) return null;
  const num = Number(m[1]);
  return Number.isFinite(num) ? { num, unit: m[2] } : null;
}

function normalizeProjectPath(path: string): string {
  return path
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

/** Collect project-relative paths edited during latest TurnChanges, and report whether the summary page is incomplete. */
function collectTouchedPaths(events: readonly Event[] | undefined): {
  paths: Set<string>;
  incomplete: boolean;
} {
  const paths = new Set<string>();
  if (!events?.length) return { paths, incomplete: false };
  const latest = latestTurnChanges(events as Event[]);
  if (!latest) return { paths, incomplete: false };
  for (const entry of latest.summary.entries) {
    if (entry.path) paths.add(normalizeProjectPath(entry.path));
  }
  const incomplete =
    latest.summary.truncated ||
    latest.summary.next_offset != null ||
    (typeof latest.summary.total_files === "number" &&
      latest.summary.total_files > latest.summary.entries.length);
  return { paths, incomplete };
}

async function readBoundedProjectText(
  hostId: string,
  projectId: string,
  path: string,
  valid: () => boolean,
  maxBytes = MAX_FILE_PROTOTYPE_BYTES,
): Promise<{ text: string; truncated: boolean }> {
  // Prefer `read_file` for standard text files; fall back to bounded chunked
  // `preview_source` when a file exceeds read_file's 512 KiB text cap.
  const res = await request(hostId, {
    method: "read_file",
    project_id: projectId,
    path,
  });
  if (!valid()) return { text: "", truncated: false };
  if (res.kind !== "content") {
    throw new Error("无法读取设计文件，请检查主机 Server 版本");
  }
  const encoded = new TextEncoder().encode(res.text);
  if (encoded.byteLength > maxBytes) {
    return {
      text: new TextDecoder().decode(encoded.subarray(0, maxBytes)),
      truncated: true,
    };
  }
  if (!res.truncated || encoded.byteLength >= maxBytes) {
    return {
      text: res.text,
      truncated: Boolean(res.truncated),
    };
  }
  const source = await loadSource(
    hostId,
    projectId,
    undefined,
    path,
    valid,
    true,
    "preview_source",
    maxBytes,
  );
  if (source.bytes.byteLength > maxBytes) {
    return {
      text: new TextDecoder().decode(source.bytes.subarray(0, maxBytes)),
      truncated: true,
    };
  }
  return {
    text: new TextDecoder().decode(source.bytes),
    truncated: source.truncated || source.size > maxBytes,
  };
}

interface NumberedAnnotation {
  annotation: CanvasSpatialAnnotation;
  index: number;
}

interface FrameWheelInput {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  ctrlKey: boolean;
  metaKey: boolean;
  anchorX: number;
  anchorY: number;
}

function ArtboardFrame({
  board,
  mode,
  themeSnapshot,
  tokenOverrides,
  reloadSeq,
  annotations,
  hoverElement,
  cameraScale,
  onReady,
  onRuntimeError,
  onDecision,
  onHoverInspect,
  onPickAnnotation,
  onSelectAnnotation,
  onDragMove,
  onResizeWidth,
  onDraggingChange,
  onWheel,
  multiBoard,
}: {
  board: ResolvedArtboard;
  mode: CanvasMode;
  themeSnapshot: ReturnType<typeof readHostThemeSnapshot>;
  tokenOverrides: Record<string, string>;
  reloadSeq: number;
  annotations: readonly NumberedAnnotation[];
  hoverElement: InspectedElementInfo | null;
  cameraScale: number;
  onReady: (
    boardId: string,
    tokens: Record<string, string>,
    title?: string,
  ) => void;
  onRuntimeError: (boardId: string, msg: string) => void;
  onDecision: (text: string) => void;
  onHoverInspect: (
    boardId: string,
    element: InspectedElementInfo | null,
  ) => void;
  onPickAnnotation: (
    board: ResolvedArtboard,
    x: number,
    y: number,
    element: InspectedElementInfo | null,
  ) => void;
  onSelectAnnotation: (id: string) => void;
  onDragMove?: (boardId: string, dx: number, dy: number) => void;
  onResizeWidth?: (boardId: string, nextWidth: number) => void;
  onDraggingChange?: (dragging: boolean) => void;
  onWheel?: (input: FrameWheelInput, clientX: number, clientY: number) => void;
  multiBoard: boolean;
}) {
  const nonce = useRef(
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `board-${Math.random().toString(36).slice(2)}`,
  ).current;
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const shieldRef = useRef<HTMLDivElement>(null);
  const nextInspectReqId = useRef(1);
  const lastInspectAt = useRef(0);
  const pendingClick = useRef<{
    reqId: number;
    x: number;
    y: number;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const activeDragCleanup = useRef<(() => void) | null>(null);
  const lastDecisionRef = useRef<{ text: string; at: number } | null>(null);
  const hoverLatest = useRef<InspectedElementInfo | null>(null);
  hoverLatest.current = hoverElement;

  const clearPendingClick = useCallback(() => {
    if (pendingClick.current) {
      clearTimeout(pendingClick.current.timer);
      pendingClick.current = null;
    }
  }, []);

  useEffect(() => {
    if (mode !== "annotate") clearPendingClick();
  }, [mode, clearPendingClick]);

  useEffect(() => {
    return () => {
      clearPendingClick();
      activeDragCleanup.current?.();
      activeDragCleanup.current = null;
    };
  }, [clearPendingClick]);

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

  const wrappedDoc = useMemo(() => {
    if (!board.resolvedHtml) return "";
    return buildSandboxedPrototypeDocument({
      html: board.resolvedHtml,
      nonce,
      theme: themeSnapshot,
      mode: "workspace",
      tokenOverrides,
      forcedTheme:
        board.theme === "dark" || board.theme === "light"
          ? board.theme
          : undefined,
      forwardWheel: multiBoard,
      initialSearch: board.resolvedSearch,
      initialHash: board.resolvedHash,
    });
    // Live theme & token edits stream via postMessage without reloading the iframe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    board.resolvedHtml,
    board.resolvedSearch,
    board.resolvedHash,
    board.theme,
    multiBoard,
    nonce,
    reloadSeq,
  ]);

  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!wrappedDoc) {
      setFrameUrl(null);
      return;
    }
    const hasTauri =
      typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!hasTauri) {
      const baseBlobUrl = createSandboxBlobUrl(wrappedDoc);
      const url = baseBlobUrl
        ? `${baseBlobUrl}${board.resolvedHash ?? ""}`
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
      search: board.resolvedSearch,
      hash: board.resolvedHash,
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
  }, [wrappedDoc, board.resolvedSearch, board.resolvedHash]);

  useEffect(() => {
    postToIframe({
      type: "theme",
      theme:
        board.theme === "dark" || board.theme === "light"
          ? board.theme
          : themeSnapshot.theme,
      vars: themeSnapshot.vars,
    });
  }, [board.theme, themeSnapshot, postToIframe]);

  useEffect(() => {
    postToIframe({ type: "tokens", tokens: tokenOverrides });
  }, [tokenOverrides, postToIframe]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const msg = parseSandboxMessage(
        event,
        iframeRef.current?.contentWindow,
        nonce,
      );
      if (!msg) return;
      if (msg.type === "ready") {
        onReady(board.id, msg.tokens ?? {}, msg.title);
        if (Object.keys(tokenOverrides).length > 0) {
          postToIframe({ type: "tokens", tokens: tokenOverrides });
        }
      } else if (msg.type === "runtime-error") {
        onRuntimeError(board.id, msg.message);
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
        onDecision(msg.text);
      } else if (msg.type === "wheel") {
        const frameRect = iframeRef.current?.getBoundingClientRect();
        if (frameRect) {
          onWheel?.(
            msg,
            frameRect.left + msg.anchorX * frameRect.width,
            frameRect.top + msg.anchorY * frameRect.height,
          );
        }
      } else if (msg.type === "inspect-result") {
        onHoverInspect(board.id, msg.element);
        if (
          pendingClick.current &&
          pendingClick.current.reqId === msg.requestId
        ) {
          const click = pendingClick.current;
          clearPendingClick();
          onPickAnnotation(board, click.x, click.y, msg.element);
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [
    board,
    clearPendingClick,
    nonce,
    onDecision,
    onHoverInspect,
    onPickAnnotation,
    onReady,
    onRuntimeError,
    onWheel,
    postToIframe,
    tokenOverrides,
  ]);

  const startWindowDrag = (
    target: HTMLDivElement,
    pointerId: number,
    onMove: (e: PointerEvent) => void,
  ) => {
    activeDragCleanup.current?.();
    try {
      target.setPointerCapture?.(pointerId);
    } catch {
      // Synthetic pointer events in tests may not support capture.
    }
    onDraggingChange?.(true);
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      window.removeEventListener("blur", cleanup);
      try {
        if (target.hasPointerCapture?.(pointerId)) {
          target.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore if element already detached.
      }
      onDraggingChange?.(false);
      if (activeDragCleanup.current === cleanup) {
        activeDragCleanup.current = null;
      }
    };
    activeDragCleanup.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
    window.addEventListener("blur", cleanup);
  };

  // Dragging artboard header to reposition in multi-artboard infinite canvas.
  const handleHeaderPointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (!multiBoard || !onDragMove || event.button !== 0) return;
    event.stopPropagation();
    let prevX = event.clientX;
    let prevY = event.clientY;
    startWindowDrag(event.currentTarget, event.pointerId, (e) => {
      const dx = e.clientX - prevX;
      const dy = e.clientY - prevY;
      prevX = e.clientX;
      prevY = e.clientY;
      onDragMove(board.id, dx, dy);
    });
  };

  // Dragging right edge to test responsive breakpoints live (compensated by camera zoom).
  const handleResizePointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (!multiBoard || !onResizeWidth || event.button !== 0) return;
    event.stopPropagation();
    const startX = event.clientX;
    const startW = board.width;
    const scale = Math.max(MIN_SCALE, cameraScale || 1);
    startWindowDrag(event.currentTarget, event.pointerId, (e) => {
      onResizeWidth(
        board.id,
        clamp(Math.round(startW + (e.clientX - startX) / scale), 280, 1920),
      );
    });
  };

  const toLocalCoords = (event: React.MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const cssWidth = multiBoard ? board.width : rect.width || board.width;
    const cssHeight = multiBoard ? board.height : rect.height || board.height;
    const scaleX = rect.width > 0 ? cssWidth / rect.width : 1;
    const scaleY = rect.height > 0 ? cssHeight / rect.height : 1;
    return {
      x: Math.max(0, Math.round((event.clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.round((event.clientY - rect.top) * scaleY)),
    };
  };

  const handleShieldMove = (event: React.MouseEvent<HTMLDivElement>) => {
    if (mode !== "annotate") return;
    const now = Date.now();
    if (now - lastInspectAt.current < 45) return;
    lastInspectAt.current = now;
    const coords = toLocalCoords(event);
    const reqId = nextInspectReqId.current++;
    postToIframe({
      type: "inspect-at",
      requestId: reqId,
      x: coords.x,
      y: coords.y,
    });
  };

  const handleShieldClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (mode !== "annotate") return;
    event.stopPropagation();
    const coords = toLocalCoords(event);
    const reqId = nextInspectReqId.current++;
    clearPendingClick();
    // Fallback if iframe is still initializing or jsdom doesn't dispatch sandbox postMessage.
    const timer = setTimeout(() => {
      if (pendingClick.current && pendingClick.current.reqId === reqId) {
        const click = pendingClick.current;
        pendingClick.current = null;
        onPickAnnotation(board, click.x, click.y, hoverLatest.current);
      }
    }, 120);
    pendingClick.current = { reqId, x: coords.x, y: coords.y, timer };
    postToIframe({
      type: "inspect-at",
      requestId: reqId,
      x: coords.x,
      y: coords.y,
    });
  };

  const frameBody = board.error ? (
    <div className="design-artboard-error">
      <AlertTriangle size={18} />
      <span>{board.error}</span>
    </div>
  ) : (
    <div className="design-artboard-surface">
      {frameUrl !== null ? (
        <iframe
          ref={iframeRef}
          key={`${board.id}:${reloadSeq}:${board.resolvedSearch ?? ""}:${board.resolvedHash ?? ""}`}
          className="design-artboard-iframe"
          title={board.title}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          src={frameUrl || undefined}
          srcDoc={frameUrl ? undefined : wrappedDoc}
        />
      ) : (
        <div className="design-artboard-loading">
          <LoaderCircle size={15} className="spin" />
        </div>
      )}
      {mode !== "interact" && (
        <div
          ref={shieldRef}
          className={`design-artboard-shield design-artboard-shield--${mode}`}
          data-artboard-id={board.id}
          onMouseMove={handleShieldMove}
          onMouseLeave={() => onHoverInspect(board.id, null)}
          onClick={handleShieldClick}
        >
          {mode === "annotate" && hoverElement && (
            <div
              className="design-inspect-box"
              style={{
                left: `${hoverElement.rect.x}px`,
                top: `${hoverElement.rect.y}px`,
                width: `${Math.max(4, hoverElement.rect.width)}px`,
                height: `${Math.max(4, hoverElement.rect.height)}px`,
              }}
            >
              <span
                className={`design-inspect-tag${hoverElement.rect.y < 28 ? " is-below" : ""}`}
              >
                {hoverElement.selector} · {hoverElement.rect.width}×
                {hoverElement.rect.height}
              </span>
            </div>
          )}
        </div>
      )}
      {annotations.length > 0 && (
        <div className="design-pin-layer" aria-label="画板标注点">
          {annotations.map(({ annotation: ann, index: globalNum }) => (
            <button
              key={ann.id}
              type="button"
              className="design-pin-dot"
              style={{
                left: multiBoard
                  ? `${Math.max(12, Math.min(board.width - 12, ann.x))}px`
                  : `${Math.max(12, ann.x)}px`,
                top: multiBoard
                  ? `${Math.max(12, Math.min(board.height - 12, ann.y))}px`
                  : `${Math.max(12, ann.y)}px`,
              }}
              title={`${globalNum}. ${ann.comment}`}
              aria-label={`标注 #${globalNum}: ${ann.comment}`}
              onClick={(e) => {
                e.stopPropagation();
                onSelectAnnotation(ann.id);
              }}
            >
              {globalNum}
            </button>
          ))}
        </div>
      )}
    </div>
  );

  if (!multiBoard) {
    return (
      <div className="design-single-stage" data-artboard-id={board.id}>
        {frameBody}
      </div>
    );
  }

  return (
    <div
      className="design-artboard-card"
      data-artboard-id={board.id}
      style={{
        left: `${board.x}px`,
        top: `${board.y}px`,
        width: `${board.width}px`,
      }}
    >
      <div
        className="design-artboard-header"
        onPointerDown={handleHeaderPointerDown}
        title="拖拽移动画板"
      >
        <span className="design-artboard-title">{board.title}</span>
        <span className="design-artboard-dim">
          {board.width} × {board.height}
        </span>
      </div>
      <div
        className="design-artboard-viewport"
        style={{ height: `${board.height}px` }}
      >
        {frameBody}
      </div>
      <div
        className="design-artboard-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label={`调整 ${board.title} 宽度`}
        title="拖拽调整画板宽度以测试响应式断点"
        onPointerDown={handleResizePointerDown}
      />
    </div>
  );
}

/**
 * First-class Agentic Design Canvas pane (`WorkspaceTab` `kind: "canvas"`).
 *
 * - Single standalone `.html` files render zero-chrome full-bleed by default (matching Agy's
 *   clean right-hand prototype pane), while still supporting Annotate mode, Token Studio,
 *   `DESIGN.md` contract drawer, and source toggle.
 * - Multi-artboard `*.canvas.json` manifests (and HTML files with 2+ `data-artboard` sections)
 *   render on an infinite pan/zoom canvas with draggable & resizable artboards.
 * - Annotations & live token diffs dispatch structured engineering tasks back to the main
 *   conversation Composer (or direct send when requested), and `TurnChanges` auto-reloads
 *   modified files.
 */
export function DesignCanvasPane({
  hostId,
  project,
  tab,
  active,
  connected,
  events,
  lastTurnVersion,
  contextMismatch = false,
  onTitleResolved,
  onOpenFile,
  onDispatchTask,
  onDirectSendTask,
  viewMode,
  reloadTrigger,
}: {
  hostId: string;
  project?: Project;
  tab: CanvasTab;
  active: boolean;
  connected: boolean;
  events?: readonly Event[];
  lastTurnVersion?: string;
  contextMismatch?: boolean;
  onTitleResolved?: (title: string) => void;
  onOpenFile?: (path: string) => void;
  onDispatchTask?: (
    task: string | CanvasTaskPayload,
  ) => string | void | Promise<string | void>;
  onDirectSendTask?: (
    task: string | CanvasTaskPayload,
  ) => Promise<boolean> | void;
  viewMode: "canvas" | "source";
  reloadTrigger: number;
}) {
  const [loading, setLoading] = useState(tab.source.type === "file");
  const [loadError, setLoadError] = useState("");
  const [rawSource, setRawSource] = useState(
    tab.source.type === "inline" ? tab.source.code : "",
  );
  const [artboards, setArtboards] = useState<ResolvedArtboard[]>([]);
  const [manifestTokens, setManifestTokens] = useState<Record<string, string>>(
    {},
  );
  const [runtimeTokens, setRuntimeTokens] = useState<Record<string, string>>(
    {},
  );
  const [tokenOverrides, setTokenOverrides] = useState<Record<string, string>>(
    {},
  );
  const [runtimeErrors, setRuntimeErrors] = useState<Record<string, string>>(
    {},
  );
  const [designDoc, setDesignDoc] = useState<DesignSystemDocSummary | null>(
    null,
  );
  const [designDocPathHint, setDesignDocPathHint] = useState<
    string | undefined
  >(undefined);
  const [syncDesignDoc, setSyncDesignDoc] = useState(false);

  const [canvasMode, setCanvasMode] = useState<CanvasMode>("interact");
  const [activeDrawer, setActiveDrawer] = useState<
    "none" | "annotations" | "tokens" | "designDoc"
  >("none");
  const [annotations, setAnnotations] = useState<CanvasSpatialAnnotation[]>([]);
  const [pendingAnnotation, setPendingAnnotation] =
    useState<PendingAnnotationDraft | null>(null);
  const [pendingComment, setPendingComment] = useState("");
  const [hoverByBoard, setHoverByBoard] = useState<
    Record<string, InspectedElementInfo | null>
  >({});
  const [dispatchFeedback, setDispatchFeedback] = useState("");
  const [stagingTask, setStagingTask] = useState(false);
  const [sendingDirect, setSendingDirect] = useState(false);
  const [internalReload, setInternalReload] = useState(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [themeSnapshot, setThemeSnapshot] = useState(() =>
    readHostThemeSnapshot(),
  );
  useEffect(() => {
    const sync = () => setThemeSnapshot(readHostThemeSnapshot());
    window.addEventListener(APPEARANCE_EVENT, sync);
    return () => window.removeEventListener(APPEARANCE_EVENT, sync);
  }, []);

  // Infinite canvas camera (pan & zoom) for multi-artboard workspaces.
  const {
    camera,
    viewportRef,
    stageRef,
    readoutRef,
    panning,
    setCamera,
    updateCamera,
    beginPan,
  } = useDesignCanvasCamera();
  const [boardDragging, setBoardDragging] = useState(false);
  const [spacePanning, setSpacePanning] = useState(false);
  const [sourceTruncated, setSourceTruncated] = useState(false);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showFeedback = useCallback((msg: string, ms = 2600) => {
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
    }
    setDispatchFeedback(msg);
    feedbackTimerRef.current = setTimeout(() => {
      feedbackTimerRef.current = null;
      setDispatchFeedback("");
    }, ms);
  }, []);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) {
        clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  const trackedPathsRef = useRef<Set<string>>(new Set());
  const [submittedTokens, setSubmittedTokens] = useState<
    Record<string, string>
  >({});
  const submittedTokensRef = useRef<Record<string, string>>({});
  const updateSubmittedTokens = useCallback((next: Record<string, string>) => {
    submittedTokensRef.current = next;
    setSubmittedTokens(next);
  }, []);
  const prevTurnVersionRef = useRef<string | undefined>(lastTurnVersion);
  const prevReloadRef = useRef(0);
  const loadedScopeRef = useRef("");

  const effectiveReload = reloadTrigger + internalReload;

  // Reset per-tab annotations & draft overrides when the owning tab, host, or project changes.
  const tabScopeKey = `${tab.id}\0${hostId}\0${project?.id ?? ""}`;
  const prevTabScopeRef = useRef(tabScopeKey);
  useEffect(() => {
    if (prevTabScopeRef.current === tabScopeKey) return;
    prevTabScopeRef.current = tabScopeKey;
    setAnnotations([]);
    setPendingAnnotation(null);
    setPendingComment("");
    setTokenOverrides({});
    updateSubmittedTokens({});
    setRuntimeTokens({});
    setHoverByBoard({});
    setDesignDocPathHint(undefined);
    setSyncDesignDoc(false);
    setSourceTruncated(false);
    setCamera({ x: 36, y: 36, scale: 1 });
    loadedScopeRef.current = "";
  }, [tabScopeKey]);

  // Load inline or file-backed prototype / *.canvas.json manifest.
  const sourceKey =
    tab.source.type === "file"
      ? `file:${tab.source.path}`
      : `inline:${tab.source.format}:${tab.source.code.length}:${tab.source.code.slice(0, 64)}`;
  const desiredLoadScope = `${hostId}\0${project?.id ?? ""}\0${sourceKey}\0${effectiveReload}`;

  useEffect(() => {
    if (!active) {
      return;
    }
    if (loadedScopeRef.current === desiredLoadScope) {
      return;
    }
    const isReload = effectiveReload !== prevReloadRef.current;
    prevReloadRef.current = effectiveReload;
    let disposed = false;
    let finished = false;
    const valid = () => !disposed;

    async function load() {
      let skippedDisconnected = false;
      if (tab.source.type === "file" && (!project || !connected)) {
        const filePath = normalizeProjectPath(tab.source.path);
        trackedPathsRef.current = new Set([filePath]);
        setLoading(false);
        if (artboards.length === 0) {
          setLoadError("请先连接项目所在主机以加载设计画布。");
        }
        skippedDisconnected = true;
        return;
      }
      setLoadError("");
      setRuntimeErrors({});
      setRuntimeTokens({});
      setSourceTruncated(false);
      if (isReload) {
        // Prune only token overrides that were already submitted and unchanged; preserve uncommitted edits.
        const submitted = submittedTokensRef.current;
        if (Object.keys(submitted).length > 0) {
          updateSubmittedTokens({});
          setTokenOverrides((prev) => {
            let changed = false;
            const next: Record<string, string> = {};
            for (const [k, v] of Object.entries(prev)) {
              if (submitted[k] === v) {
                changed = true;
              } else {
                next[k] = v;
              }
            }
            return changed ? next : prev;
          });
        }
      }
      const nextTracked = new Set<string>();

      try {
        if (tab.source.type === "inline") {
          setLoading(false);
          const code = tab.source.code;
          setRawSource(code);
          if (tab.source.format === "canvas") {
            const parsed = parseDesignCanvasManifest(code, tab.title);
            if (parsed.error || !parsed.manifest) {
              setLoadError(parsed.error ?? "画布清单无效");
              setArtboards([]);
              return;
            }
            setDesignDocPathHint(parsed.manifest.designDoc);
            setManifestTokens(parsed.manifest.tokens);
            if (!tab.explicitTitle) {
              onTitleResolved?.(parsed.manifest.title);
            }
            const resolved: ResolvedArtboard[] = [];
            let anyTruncated = false;
            const fileCache = new Map<
              string,
              { text: string; truncated: boolean }
            >();
            const errorCache = new Map<string, string>();
            for (const board of parsed.manifest.artboards) {
              if (board.html) {
                resolved.push({ ...board, resolvedHtml: board.html });
              } else if (board.src && project && connected) {
                const parsedSrc = parseManifestSrcTarget(undefined, board.src);
                if (!parsedSrc) {
                  resolved.push({
                    ...board,
                    resolvedHtml: "",
                    error: `画板路径无效：${board.src}`,
                  });
                  continue;
                }
                const target = parsedSrc.path;
                nextTracked.add(normalizeProjectPath(target));
                const cachedFile = fileCache.get(target);
                const cachedError = errorCache.get(target);
                if (cachedFile) {
                  if (cachedFile.truncated) anyTruncated = true;
                  resolved.push({
                    ...board,
                    resolvedHtml: cachedFile.text,
                    resolvedPath: target,
                    resolvedSearch: parsedSrc.search,
                    resolvedHash: parsedSrc.hash,
                  });
                  continue;
                }
                if (cachedError !== undefined) {
                  resolved.push({
                    ...board,
                    resolvedHtml: "",
                    resolvedPath: target,
                    resolvedSearch: parsedSrc.search,
                    resolvedHash: parsedSrc.hash,
                    error: cachedError,
                  });
                  continue;
                }
                try {
                  const file = await readBoundedProjectText(
                    hostId,
                    project.id,
                    target,
                    valid,
                    MAX_FILE_PROTOTYPE_BYTES,
                  );
                  if (!valid()) return;
                  fileCache.set(target, file);
                  if (file.truncated) anyTruncated = true;
                  resolved.push({
                    ...board,
                    resolvedHtml: file.text,
                    resolvedPath: target,
                    resolvedSearch: parsedSrc.search,
                    resolvedHash: parsedSrc.hash,
                  });
                } catch (e) {
                  const errText = `无法加载 ${target}：${message(e)}`;
                  errorCache.set(target, errText);
                  resolved.push({
                    ...board,
                    resolvedHtml: "",
                    resolvedPath: target,
                    resolvedSearch: parsedSrc.search,
                    resolvedHash: parsedSrc.hash,
                    error: errText,
                  });
                }
              } else {
                resolved.push({
                  ...board,
                  resolvedHtml: "",
                  error: "画板缺少内容或未连接项目主机",
                });
              }
            }
            if (!valid()) return;
            setSourceTruncated(anyTruncated);
            trackedPathsRef.current = nextTracked;
            setArtboards(resolved);
            return;
          }

          // Inline HTML prototype (check for multi-artboard `data-artboard` markers).
          setDesignDocPathHint(undefined);
          const extractedTokens = extractCssCustomProperties(code);
          setManifestTokens(extractedTokens);
          const htmlTitle = extractHtmlTitle(code);
          if (!tab.explicitTitle && htmlTitle) {
            onTitleResolved?.(htmlTitle);
          }
          const split = splitHtmlArtboards(
            code,
            tab.explicitTitle ? tab.title : (htmlTitle ?? tab.title),
          );
          if (split) {
            setArtboards(
              split.map((b) => ({ ...b, resolvedHtml: b.html ?? "" })),
            );
          } else {
            setArtboards([
              {
                id: "main",
                title: tab.explicitTitle ? tab.title : (htmlTitle ?? tab.title),
                html: code,
                resolvedHtml: code,
                x: 0,
                y: 0,
                width: 720,
                height: 540,
              },
            ]);
          }
          trackedPathsRef.current = nextTracked;
          return;
        }

        // File-backed prototype or *.canvas.json
        const filePath = normalizeProjectPath(tab.source.path);
        nextTracked.add(filePath);
        // Track the target file before reading so first-time creation triggers hot-reload even if initial open fails.
        trackedPathsRef.current = nextTracked;
        if (!project || !connected) {
          setLoading(false);
          if (artboards.length === 0) {
            setLoadError("请先连接项目所在主机以加载设计画布。");
          }
          return;
        }
        // Keep previously rendered artboards stable if the host/project temporarily detached and re-matched
        // without an explicit reload, unless nothing has been loaded yet.
        setLoading(true);
        const isManifest = isDesignCanvasFile(filePath);
        const primary = await readBoundedProjectText(
          hostId,
          project.id,
          filePath,
          valid,
          isManifest ? MAX_CANVAS_MANIFEST_BYTES : MAX_FILE_PROTOTYPE_BYTES,
        );
        if (!valid()) return;
        let anyTruncated = primary.truncated;
        setRawSource(primary.text);

        if (isManifest) {
          if (primary.truncated) {
            setLoadError(
              `画布清单超过 ${Math.round(MAX_CANVAS_MANIFEST_BYTES / 1024)} KiB 上限`,
            );
            setArtboards([]);
            setLoading(false);
            return;
          }
          const parsed = parseDesignCanvasManifest(
            primary.text,
            formatDesignTitleFromPath(filePath),
          );
          if (parsed.error || !parsed.manifest) {
            setLoadError(parsed.error ?? "画布清单格式无效");
            setArtboards([]);
            setLoading(false);
            return;
          }
          setDesignDocPathHint(parsed.manifest.designDoc);
          setManifestTokens(parsed.manifest.tokens);
          onTitleResolved?.(parsed.manifest.title);
          const resolved: ResolvedArtboard[] = [];
          const fileCache = new Map<
            string,
            { text: string; truncated: boolean }
          >();
          const errorCache = new Map<string, string>();
          for (const board of parsed.manifest.artboards) {
            if (board.html) {
              resolved.push({ ...board, resolvedHtml: board.html });
              continue;
            }
            if (!board.src) {
              resolved.push({
                ...board,
                resolvedHtml: "",
                error: "画板未指定 src 或 html",
              });
              continue;
            }
            const parsedSrc = parseManifestSrcTarget(filePath, board.src);
            if (!parsedSrc) {
              resolved.push({
                ...board,
                resolvedHtml: "",
                error: `拒绝访问越界路径：${board.src}`,
              });
              continue;
            }
            const target = parsedSrc.path;
            nextTracked.add(normalizeProjectPath(target));
            const cachedFile = fileCache.get(target);
            const cachedError = errorCache.get(target);
            if (cachedFile) {
              if (cachedFile.truncated) anyTruncated = true;
              resolved.push({
                ...board,
                resolvedHtml: cachedFile.text,
                resolvedPath: target,
                resolvedSearch: parsedSrc.search,
                resolvedHash: parsedSrc.hash,
              });
              continue;
            }
            if (cachedError !== undefined) {
              resolved.push({
                ...board,
                resolvedHtml: "",
                resolvedPath: target,
                resolvedSearch: parsedSrc.search,
                resolvedHash: parsedSrc.hash,
                error: cachedError,
              });
              continue;
            }
            try {
              const boardFile = await readBoundedProjectText(
                hostId,
                project.id,
                target,
                valid,
                MAX_FILE_PROTOTYPE_BYTES,
              );
              if (!valid()) return;
              fileCache.set(target, boardFile);
              if (boardFile.truncated) anyTruncated = true;
              resolved.push({
                ...board,
                resolvedHtml: boardFile.text,
                resolvedPath: target,
                resolvedSearch: parsedSrc.search,
                resolvedHash: parsedSrc.hash,
              });
            } catch (err) {
              const errText = `读取 ${target} 失败：${message(err)}`;
              errorCache.set(target, errText);
              resolved.push({
                ...board,
                resolvedHtml: "",
                resolvedPath: target,
                resolvedSearch: parsedSrc.search,
                resolvedHash: parsedSrc.hash,
                error: errText,
              });
            }
          }
          if (!valid()) return;
          setSourceTruncated(anyTruncated);
          trackedPathsRef.current = nextTracked;
          setArtboards(resolved);
        } else {
          // Single HTML file (may still contain 2+ `data-artboard` markers).
          setDesignDocPathHint(undefined);
          const htmlTitle =
            extractHtmlTitle(primary.text) ??
            formatDesignTitleFromPath(filePath);
          onTitleResolved?.(htmlTitle);
          setManifestTokens(extractCssCustomProperties(primary.text));
          const split = splitHtmlArtboards(primary.text, htmlTitle);
          if (split) {
            setArtboards(
              split.map((b) => ({ ...b, resolvedHtml: b.html ?? "" })),
            );
          } else {
            setArtboards([
              {
                id: "main",
                title: htmlTitle,
                src: filePath,
                resolvedHtml: primary.text,
                x: 0,
                y: 0,
                width: 720,
                height: 540,
              },
            ]);
          }
          setSourceTruncated(anyTruncated);
          trackedPathsRef.current = nextTracked;
        }
      } catch (err) {
        if (!valid()) return;
        setLoadError(message(err));
        setArtboards([]);
      } finally {
        if (valid()) {
          finished = true;
          if (!skippedDisconnected) {
            loadedScopeRef.current = desiredLoadScope;
          }
          setLoading(false);
        }
      }
    }

    void load();
    return () => {
      disposed = true;
      if (!finished && loadedScopeRef.current === desiredLoadScope) {
        loadedScopeRef.current = "";
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, connected, desiredLoadScope]);

  // Discover project DESIGN.md automatically for contract awareness.
  const manifestPathForDoc =
    tab.source.type === "file" && isDesignCanvasFile(tab.source.path)
      ? normalizeProjectPath(tab.source.path)
      : undefined;
  useEffect(() => {
    if (!project || !connected) {
      setDesignDoc(null);
      return;
    }
    let disposed = false;
    void discoverProjectDesignDoc(
      hostId,
      project.id,
      designDocPathHint,
      () => !disposed,
      manifestPathForDoc,
    ).then((doc) => {
      if (!disposed) setDesignDoc(doc);
    });
    return () => {
      disposed = true;
    };
  }, [
    hostId,
    project?.id,
    connected,
    designDocPathHint,
    manifestPathForDoc,
    effectiveReload,
  ]);

  // Auto hot-reload whenever a completed Agent turn modifies any tracked file or DESIGN.md
  // (including first-time creation of a candidate DESIGN.md file or paginated/truncated summaries).
  useEffect(() => {
    if (
      contextMismatch ||
      !lastTurnVersion ||
      lastTurnVersion === prevTurnVersionRef.current
    ) {
      prevTurnVersionRef.current = lastTurnVersion;
      return;
    }
    prevTurnVersionRef.current = lastTurnVersion;
    const { paths: touched, incomplete } = collectTouchedPaths(events);
    if (touched.size === 0 && !incomplete) return;
    const candidateDocPaths = new Set<string>(
      DESIGN_DOC_CANDIDATES.map((p) => normalizeProjectPath(p)),
    );
    if (designDoc?.path) {
      candidateDocPaths.add(normalizeProjectPath(designDoc.path));
    }
    if (designDocPathHint) {
      const resolvedHint = resolveManifestRelativePath(
        manifestPathForDoc,
        designDocPathHint,
      );
      if (resolvedHint) {
        candidateDocPaths.add(normalizeProjectPath(resolvedHint));
      }
      candidateDocPaths.add(normalizeProjectPath(designDocPathHint));
    }
    const shouldReload =
      (incomplete &&
        (trackedPathsRef.current.size > 0 || tab.source.type === "file")) ||
      Array.from(trackedPathsRef.current).some((p) => touched.has(p)) ||
      Array.from(candidateDocPaths).some((p) => touched.has(p));
    if (shouldReload) {
      setInternalReload((n) => n + 1);
    }
  }, [
    contextMismatch,
    lastTurnVersion,
    events,
    designDoc?.path,
    designDocPathHint,
    manifestPathForDoc,
    tab.source.type,
  ]);

  const multiBoard = artboards.length > 1;

  const focusArtboard = useCallback(
    (boardId: string) => {
      const target = artboards.find((b) => b.id === boardId);
      if (!target) return false;
      const vw = viewportRef.current?.clientWidth || 720;
      const vh = viewportRef.current?.clientHeight || 560;
      const pad = 40;
      const scale = clamp(
        Math.min(
          (vw - pad * 2) / Math.max(120, target.width),
          (vh - pad * 2) / Math.max(120, target.height + 34),
        ),
        MIN_SCALE,
        1.05,
      );
      setCamera({
        scale,
        x: Math.round((vw - target.width * scale) / 2 - target.x * scale),
        y: Math.round(
          (vh - (target.height + 34) * scale) / 2 - target.y * scale,
        ),
      });
      return true;
    },
    [artboards],
  );

  const fitCanvas = useCallback(() => {
    if (!artboards.length) {
      setCamera({ x: 36, y: 36, scale: 1 });
      return;
    }
    const vw = viewportRef.current?.clientWidth || 720;
    const vh = viewportRef.current?.clientHeight || 560;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const b of artboards) {
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.width);
      maxY = Math.max(maxY, b.y + b.height + 34);
    }
    const spanW = Math.max(120, maxX - minX);
    const spanH = Math.max(120, maxY - minY);
    const pad = 40;
    const scale = clamp(
      Math.min((vw - pad * 2) / spanW, (vh - pad * 2) / spanH),
      MIN_SCALE,
      1.05,
    );
    setCamera({
      scale,
      x: Math.round((vw - spanW * scale) / 2 - minX * scale),
      y: Math.round((vh - spanH * scale) / 2 - minY * scale),
    });
  }, [artboards]);

  const artboardLayoutKey = useMemo(
    () => artboards.map((b) => b.id).join("\0"),
    [artboards],
  );
  useEffect(() => {
    if (!multiBoard) return;
    if (tab.focusArtboardId && focusArtboard(tab.focusArtboardId)) return;
    fitCanvas();
    // Auto-fit when artboard layout, tab scope, or requested focused artboard changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [multiBoard, artboardLayoutKey, tabScopeKey, tab.focusArtboardId]);

  // Manifest-declared tokens apply across all artboards on load, overlaid by live Token Studio edits.
  const isCanvasManifestSource =
    (tab.source.type === "file" && isDesignCanvasFile(tab.source.path)) ||
    (tab.source.type === "inline" && tab.source.format === "canvas");
  const effectiveIframeTokens = useMemo(
    () =>
      isCanvasManifestSource
        ? { ...manifestTokens, ...tokenOverrides }
        : tokenOverrides,
    [isCanvasManifestSource, manifestTokens, tokenOverrides],
  );

  // Merged editable tokens: manifest/HTML tokens + runtime discovered tokens + DESIGN.md tokens.
  const baseTokens = useMemo(() => {
    const merged: Record<string, string> = {};
    if (designDoc) {
      for (const [k, v] of Object.entries(designDoc.tokens)) {
        merged[k] = v;
      }
    }
    for (const [k, v] of Object.entries(manifestTokens)) {
      merged[k] = v;
    }
    for (const [k, v] of Object.entries(runtimeTokens)) {
      if (merged[k] === undefined) merged[k] = v;
    }
    return merged;
  }, [designDoc, manifestTokens, runtimeTokens]);

  const tokenDiffs = useMemo<CanvasTokenOverride[]>(() => {
    const diffs: CanvasTokenOverride[] = [];
    for (const [name, value] of Object.entries(tokenOverrides)) {
      const original = baseTokens[name] ?? "";
      if (value && value !== original && submittedTokens[name] !== value) {
        diffs.push({ name, original: original || "(未定义)", value });
      }
    }
    return diffs;
  }, [baseTokens, tokenOverrides, submittedTokens]);

  const handleBoardReady = useCallback(
    (_boardId: string, tokens: Record<string, string>, title?: string) => {
      if (Object.keys(tokens).length > 0) {
        setRuntimeTokens((prev) => ({ ...prev, ...tokens }));
      }
      if (
        !multiBoard &&
        title &&
        tab.source.type === "inline" &&
        !tab.explicitTitle
      ) {
        onTitleResolved?.(title);
      }
    },
    [multiBoard, onTitleResolved, tab.explicitTitle, tab.source.type],
  );

  const handleBoardError = useCallback((boardId: string, msg: string) => {
    setRuntimeErrors((prev) => ({ ...prev, [boardId]: msg }));
  }, []);

  const handleHoverInspect = useCallback(
    (boardId: string, element: InspectedElementInfo | null) => {
      setHoverByBoard((prev) => ({ ...prev, [boardId]: element }));
    },
    [],
  );

  const handlePickAnnotation = useCallback(
    (
      board: ResolvedArtboard,
      x: number,
      y: number,
      element: InspectedElementInfo | null,
    ) => {
      if (annotations.length >= MAX_CANVAS_TASK_ANNOTATIONS) {
        showFeedback(
          `单次最多添加 ${MAX_CANVAS_TASK_ANNOTATIONS} 条画布标注，请先发送或删减已有标注`,
          3200,
        );
        return;
      }
      setPendingAnnotation({
        artboardId: board.id,
        artboardTitle: board.title,
        x,
        y,
        element,
      });
      setPendingComment("");
    },
    [annotations.length, showFeedback],
  );

  const commitPendingAnnotation = () => {
    const trimmedComment = pendingComment.trim();
    if (!pendingAnnotation || !trimmedComment) return;
    if (trimmedComment.length > MAX_CANVAS_TASK_COMMENT) {
      showFeedback(
        `单条画布标注说明最多 ${MAX_CANVAS_TASK_COMMENT} 字符（当前 ${trimmedComment.length} 字符），请精简后再添加`,
        3600,
      );
      return;
    }
    if (annotations.length >= MAX_CANVAS_TASK_ANNOTATIONS) {
      showFeedback(
        `单次最多添加 ${MAX_CANVAS_TASK_ANNOTATIONS} 条画布标注，请先发送或删减已有标注`,
        3200,
      );
      return;
    }
    const entry: CanvasSpatialAnnotation = {
      id:
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `ann-${Date.now()}`,
      artboardId: pendingAnnotation.artboardId,
      artboardTitle: pendingAnnotation.artboardTitle,
      x: pendingAnnotation.x,
      y: pendingAnnotation.y,
      comment: trimmedComment,
      element: pendingAnnotation.element,
    };
    setAnnotations((prev) =>
      prev.length >= MAX_CANVAS_TASK_ANNOTATIONS ? prev : [...prev, entry],
    );
    setPendingAnnotation(null);
    setPendingComment("");
  };

  const buildTaskPayload = (): CanvasTaskPayload => ({
    canvasId:
      tab.source.type === "file" ? `file:${tab.source.path}` : `tab:${tab.id}`,
    hostId,
    projectId: project?.id ?? "",
    canvasTitle: tab.title,
    sourcePath: tab.source.type === "file" ? tab.source.path : undefined,
    designDocPath: designDoc?.path,
    annotations: annotations.map((entry) => ({ ...entry })),
    tokenOverrides: tokenDiffs.map((entry) => ({ ...entry })),
    syncDesignDoc,
  });

  const pendingTaskCount = annotations.length + tokenDiffs.length;

  const applyStageResult = (
    stageErr: string | void,
    stagedIds: Set<string>,
    stagedTokenBatch: Record<string, string>,
  ) => {
    if (typeof stageErr === "string" && stageErr) {
      showFeedback(stageErr, 3600);
      return;
    }
    // Clear handed-off annotations and mark staged token diffs as submitted so
    // the dock badge resets while keeping the live token preview until reload.
    if (stagedIds.size > 0) {
      setAnnotations((prev) => prev.filter((item) => !stagedIds.has(item.id)));
    }
    if (Object.keys(stagedTokenBatch).length > 0) {
      updateSubmittedTokens({
        ...submittedTokensRef.current,
        ...stagedTokenBatch,
      });
    }
    setActiveDrawer("none");
    showFeedback("已将画布标注任务添加到对话输入框", 2600);
  };

  const handleStageToConversation = () => {
    if (
      contextMismatch ||
      !onDispatchTask ||
      pendingTaskCount === 0 ||
      stagingTask
    ) {
      return;
    }
    const payload = buildTaskPayload();
    const validationErr = canvasTaskError(payload);
    if (validationErr) {
      showFeedback(validationErr, 3600);
      return;
    }
    // Snapshot submitted IDs and token diffs before invoking `onDispatchTask` so async
    // cross-window confirmation preserves any annotations or token edits added mid-flight.
    const stagedIds = new Set(payload.annotations.map((item) => item.id));
    const stagedTokenBatch: Record<string, string> = {};
    for (const diff of payload.tokenOverrides) {
      stagedTokenBatch[diff.name] = diff.value;
    }
    const scopeAtStart = tabScopeKey;
    try {
      const result = onDispatchTask(payload);
      if (
        result &&
        typeof (result as Promise<string | void>).then === "function"
      ) {
        setStagingTask(true);
        void (result as Promise<string | void>)
          .then((stageErr) => {
            if (
              !mountedRef.current ||
              prevTabScopeRef.current !== scopeAtStart
            ) {
              return;
            }
            applyStageResult(stageErr, stagedIds, stagedTokenBatch);
          })
          .catch((cause) => {
            if (
              !mountedRef.current ||
              prevTabScopeRef.current !== scopeAtStart
            ) {
              return;
            }
            showFeedback(
              cause instanceof Error ? cause.message : String(cause),
              3600,
            );
          })
          .finally(() => {
            if (mountedRef.current) setStagingTask(false);
          });
        return;
      }
      applyStageResult(result as string | void, stagedIds, stagedTokenBatch);
    } catch (cause) {
      showFeedback(
        cause instanceof Error ? cause.message : String(cause),
        3600,
      );
    }
  };

  const handleDirectSend = async () => {
    if (
      contextMismatch ||
      !onDirectSendTask ||
      pendingTaskCount === 0 ||
      sendingDirect
    ) {
      return;
    }
    const payload = buildTaskPayload();
    const validationErr = canvasTaskError(payload);
    if (validationErr) {
      showFeedback(validationErr, 3600);
      return;
    }
    // Snapshot submitted IDs and token diffs before awaiting so any annotations or token
    // edits made while send is in flight are preserved when the promise resolves.
    const submittedIds = new Set(annotations.map((item) => item.id));
    const submittedTokenBatch: Record<string, string> = {};
    for (const diff of tokenDiffs) {
      submittedTokenBatch[diff.name] = diff.value;
    }
    setSendingDirect(true);
    try {
      const ok = await onDirectSendTask(payload);
      if (ok !== false) {
        if (submittedIds.size > 0) {
          setAnnotations((prev) =>
            prev.filter((item) => !submittedIds.has(item.id)),
          );
        }
        if (Object.keys(submittedTokenBatch).length > 0) {
          updateSubmittedTokens({
            ...submittedTokensRef.current,
            ...submittedTokenBatch,
          });
        }
        setActiveDrawer("none");
        // Keep live `tokenOverrides` rendered until Agent edits trigger hot-reload so preview does not flash backward.
        showFeedback("已发送标注任务给 Agent，修改完成后将自动刷新画布", 3200);
      } else {
        showFeedback("当前对话暂不可直接发送，可点击「填入对话」暂存", 3200);
      }
    } finally {
      setSendingDirect(false);
    }
  };

  useEffect(() => {
    const releaseSpace = (event: KeyboardEvent) => {
      if (event.code === "Space") setSpacePanning(false);
    };
    const clearSpacePan = () => setSpacePanning(false);
    window.addEventListener("keyup", releaseSpace);
    window.addEventListener("blur", clearSpacePan);
    return () => {
      window.removeEventListener("keyup", releaseSpace);
      window.removeEventListener("blur", clearSpacePan);
    };
  }, []);

  useEffect(() => {
    if (!multiBoard || viewMode !== "canvas") setSpacePanning(false);
  }, [multiBoard, viewMode]);

  const handleViewportKeyDown = (
    event: React.KeyboardEvent<HTMLDivElement>,
  ) => {
    if (
      event.code !== "Space" ||
      event.target !== event.currentTarget ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      !multiBoard
    ) {
      return;
    }
    event.preventDefault();
    setSpacePanning(true);
  };

  const handleViewportPointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (
      event.target instanceof Element &&
      event.target.closest(
        ".design-canvas-dock, .design-canvas-drawer, .design-annotation-popover",
      )
    ) {
      return;
    }
    if (
      !multiBoard ||
      (canvasMode !== "pan" && !spacePanning && event.button !== 1)
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.focus({ preventScroll: true });
    beginPan(event);
  };

  const handleCameraWheel = useCallback(
    (
      input: Omit<FrameWheelInput, "anchorX" | "anchorY">,
      anchorX: number,
      anchorY: number,
      viewportHeight: number,
    ) => {
      if (
        (canvasMode === "pan" || input.deltaY === 0) &&
        !input.ctrlKey &&
        !input.metaKey
      ) {
        updateCamera((previous) => ({
          ...previous,
          x: previous.x - input.deltaX,
          y: previous.y - input.deltaY,
        }));
        return true;
      }
      if (input.deltaY === 0) return false;

      const factor = wheelZoomFactor(
        input.deltaY,
        input.deltaMode,
        viewportHeight,
      );
      updateCamera((previous) =>
        zoomCanvasAt(previous, factor, anchorX, anchorY),
      );
      return true;
    },
    [canvasMode, updateCamera],
  );

  const handleFrameWheel = useCallback(
    (input: FrameWheelInput, clientX: number, clientY: number) => {
      const viewport = viewportRef.current;
      if (!viewport) return;
      const rect = viewport.getBoundingClientRect();
      handleCameraWheel(
        input,
        rect.width > 0 ? clientX - rect.left : (viewport.clientWidth || 0) / 2,
        rect.height > 0 ? clientY - rect.top : (viewport.clientHeight || 0) / 2,
        viewport.clientHeight || rect.height,
      );
    },
    [handleCameraWheel],
  );

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!multiBoard || viewMode !== "canvas" || loading || !viewport) return;

    // A native non-passive listener prevents the page or WebView from consuming
    // the wheel gesture before the infinite canvas camera handles it.
    const handleWheel = (event: WheelEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest(
          ".design-canvas-dock, .design-canvas-drawer, .design-annotation-popover",
        )
      ) {
        return;
      }

      if (event.deltaY === 0 && event.deltaX === 0) return;
      const rect = viewport.getBoundingClientRect();
      const anchorX =
        rect.width > 0
          ? event.clientX - rect.left
          : (viewport.clientWidth || 0) / 2;
      const anchorY =
        rect.height > 0
          ? event.clientY - rect.top
          : (viewport.clientHeight || 0) / 2;
      const handled = handleCameraWheel(
        event,
        anchorX,
        anchorY,
        viewport.clientHeight || rect.height,
      );
      if (handled) event.preventDefault();
    };

    viewport.addEventListener("wheel", handleWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", handleWheel);
  }, [handleCameraWheel, loading, multiBoard, viewMode]);

  const handleBoardDragMove = useCallback(
    (boardId: string, dx: number, dy: number) => {
      setArtboards((prev) =>
        prev.map((board) =>
          board.id === boardId
            ? {
                ...board,
                x: Math.round(board.x + dx / camera.scale),
                y: Math.round(board.y + dy / camera.scale),
              }
            : board,
        ),
      );
    },
    [camera.scale],
  );

  const handleBoardResizeWidth = useCallback(
    (boardId: string, nextWidth: number) => {
      setArtboards((prev) =>
        prev.map((board) =>
          board.id === boardId ? { ...board, width: nextWidth } : board,
        ),
      );
    },
    [],
  );

  const numberedAnnotations = useMemo<NumberedAnnotation[]>(
    () =>
      annotations.map((annotation, idx) => ({
        annotation,
        index: idx + 1,
      })),
    [annotations],
  );

  const handleSandboxDecision = useCallback(
    (text: string) => {
      if (contextMismatch || !onDispatchTask) return;
      onDispatchTask(text);
    },
    [contextMismatch, onDispatchTask],
  );

  if (viewMode === "source") {
    return (
      <div className="design-canvas-source">
        <CodeView content={rawSource} wrap />
      </div>
    );
  }

  const runtimeErrorValues = Object.values(runtimeErrors).filter(Boolean);

  return (
    <div
      className={`design-canvas-pane${boardDragging || panning ? " is-dragging" : ""}${activeDrawer !== "none" ? " has-drawer" : ""}${pendingAnnotation ? " has-popover" : ""}`}
      data-mode={canvasMode}
      data-multi-board={multiBoard ? "true" : "false"}
    >
      {loading && artboards.length === 0 ? (
        <div className="design-canvas-center">
          <StateBlock kind="loading">
            <LoaderCircle size={15} className="spin" /> 正在加载设计画布…
          </StateBlock>
        </div>
      ) : loadError ? (
        <div className="design-canvas-center">
          <EmptyState
            icon={<FileCode2 size={22} />}
            title="无法加载设计画布"
            description={loadError}
            action={
              <Button
                variant="subtle"
                size="xs"
                leading={<RotateCw size={13} />}
                onClick={() => setInternalReload((n) => n + 1)}
              >
                重试
              </Button>
            }
          />
        </div>
      ) : (
        <div
          ref={viewportRef}
          className={`design-canvas-viewport${multiBoard ? " is-infinite" : " is-single"}${panning ? " is-panning" : ""}`}
          data-space-panning={spacePanning ? "true" : undefined}
          tabIndex={multiBoard ? 0 : undefined}
          role={multiBoard ? "group" : undefined}
          aria-label={multiBoard ? "设计画布，按住空格拖拽平移" : undefined}
          onKeyDown={handleViewportKeyDown}
          onPointerDownCapture={handleViewportPointerDown}
        >
          {multiBoard ? (
            <div ref={stageRef} className="design-canvas-stage">
              {artboards.map((board) => (
                <ArtboardFrame
                  key={board.id}
                  board={board}
                  mode={canvasMode}
                  themeSnapshot={themeSnapshot}
                  tokenOverrides={effectiveIframeTokens}
                  reloadSeq={effectiveReload}
                  annotations={numberedAnnotations.filter(
                    (item) => item.annotation.artboardId === board.id,
                  )}
                  hoverElement={hoverByBoard[board.id] ?? null}
                  cameraScale={camera.scale}
                  onReady={handleBoardReady}
                  onRuntimeError={handleBoardError}
                  onDecision={handleSandboxDecision}
                  onHoverInspect={handleHoverInspect}
                  onPickAnnotation={handlePickAnnotation}
                  onSelectAnnotation={() => setActiveDrawer("annotations")}
                  onDragMove={handleBoardDragMove}
                  onResizeWidth={handleBoardResizeWidth}
                  onDraggingChange={setBoardDragging}
                  onWheel={handleFrameWheel}
                  multiBoard
                />
              ))}
            </div>
          ) : (
            artboards[0] && (
              <ArtboardFrame
                board={artboards[0]}
                mode={canvasMode}
                themeSnapshot={themeSnapshot}
                tokenOverrides={effectiveIframeTokens}
                reloadSeq={effectiveReload}
                annotations={numberedAnnotations}
                hoverElement={hoverByBoard[artboards[0].id] ?? null}
                cameraScale={1}
                onReady={handleBoardReady}
                onRuntimeError={handleBoardError}
                onDecision={handleSandboxDecision}
                onHoverInspect={handleHoverInspect}
                onPickAnnotation={handlePickAnnotation}
                onSelectAnnotation={() => setActiveDrawer("annotations")}
                multiBoard={false}
              />
            )
          )}

          {/* Spatial annotation draft composer popover */}
          {pendingAnnotation && (
            <div
              className="design-annotation-popover"
              role="dialog"
              aria-label="添加画布标注任务"
            >
              <div className="design-annotation-popover-head">
                <div className="design-annotation-target">
                  <strong>{pendingAnnotation.artboardTitle}</strong>
                  <span>
                    {pendingAnnotation.element
                      ? `${pendingAnnotation.element.selector} · ${pendingAnnotation.element.rect.width}×${pendingAnnotation.element.rect.height}`
                      : `坐标 (${pendingAnnotation.x}, ${pendingAnnotation.y})`}
                  </span>
                </div>
                <IconButton
                  size="xs"
                  label="取消标注"
                  onClick={() => setPendingAnnotation(null)}
                >
                  <X size={13} />
                </IconButton>
              </div>
              {pendingAnnotation.element && (
                <div className="design-annotation-meta">
                  {[
                    pendingAnnotation.element.styles.fontSize,
                    pendingAnnotation.element.styles.fontWeight
                      ? `w${pendingAnnotation.element.styles.fontWeight}`
                      : "",
                    pendingAnnotation.element.styles.color,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              )}
              <textarea
                className="design-annotation-input"
                aria-label="设计修改任务描述"
                autoFocus
                rows={2}
                placeholder="输入修改任务（如：提亮次级字到 #C8C8CC、去掉 1px 边框）…"
                value={pendingComment}
                onChange={(e) => setPendingComment(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setPendingAnnotation(null);
                  } else if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    commitPendingAnnotation();
                  }
                }}
              />
              <div className="design-annotation-popover-foot">
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => setPendingAnnotation(null)}
                >
                  取消
                </Button>
                <Button
                  variant="primary"
                  size="xs"
                  disabled={!pendingComment.trim()}
                  leading={<ArrowUp size={12} />}
                  onClick={commitPendingAnnotation}
                >
                  添加标注
                </Button>
              </div>
            </div>
          )}

          {/* Side drawer for Annotations / Token Studio / DESIGN.md contract */}
          {activeDrawer !== "none" && (
            <aside
              className="design-canvas-drawer"
              aria-label={
                activeDrawer === "annotations"
                  ? "画布标注任务"
                  : activeDrawer === "tokens"
                    ? "Design Token 调参"
                    : "DESIGN.md 设计规范"
              }
            >
              <div className="design-drawer-head">
                <strong>
                  {activeDrawer === "annotations"
                    ? `标注任务 (${annotations.length}/${MAX_CANVAS_TASK_ANNOTATIONS})`
                    : activeDrawer === "tokens"
                      ? `Token 调参 (${Object.keys(baseTokens).length})`
                      : `DESIGN.md 规范`}
                </strong>
                <IconButton
                  size="xs"
                  label="关闭侧栏"
                  onClick={() => setActiveDrawer("none")}
                >
                  <X size={13.5} />
                </IconButton>
              </div>

              <div className="design-drawer-body">
                {activeDrawer === "annotations" && (
                  <>
                    {annotations.length === 0 ? (
                      <p className="design-drawer-empty">
                        切换到「标注」模式后，点击画布上任意元素即可添加修改任务并发送给
                        Agent。
                      </p>
                    ) : (
                      <ol className="design-annotation-list">
                        {annotations.map((ann, idx) => (
                          <li key={ann.id} className="design-annotation-item">
                            <div className="design-annotation-item-head">
                              <Badge tone="brand">#{idx + 1}</Badge>
                              <span className="design-annotation-item-board">
                                {ann.artboardTitle}
                              </span>
                              <IconButton
                                size="xs"
                                label={`删除标注 ${idx + 1}`}
                                onClick={() =>
                                  setAnnotations((prev) =>
                                    prev.filter((item) => item.id !== ann.id),
                                  )
                                }
                              >
                                <Trash2 size={12.5} />
                              </IconButton>
                            </div>
                            {ann.element?.selector && (
                              <code className="design-annotation-selector">
                                {ann.element.selector}
                              </code>
                            )}
                            <p className="design-annotation-comment">
                              {ann.comment}
                            </p>
                          </li>
                        ))}
                      </ol>
                    )}
                    {designDoc && (
                      <label className="design-sync-checkbox">
                        <input
                          type="checkbox"
                          checked={syncDesignDoc}
                          onChange={(e) => setSyncDesignDoc(e.target.checked)}
                        />
                        <span>同时要求 Agent 同步更新 {designDoc.path}</span>
                      </label>
                    )}
                  </>
                )}

                {activeDrawer === "tokens" && (
                  <>
                    {Object.keys(baseTokens).length === 0 ? (
                      <p className="design-drawer-empty">
                        当前原型未声明 CSS Custom Properties（如{" "}
                        <code>--color-canvas</code>）。让 Agent 使用 CSS
                        变量即可在此实时调色和调间距。
                      </p>
                    ) : (
                      <div className="design-token-list">
                        {Object.entries(baseTokens).map(([name, orig]) => {
                          const currentVal = tokenOverrides[name] ?? orig;
                          // Classify control widget from the stable base token value (`orig`) so typing
                          // partial hex strings never unmounts ColorField or shifts Slider bounds mid-drag.
                          const baseKind = classifyTokenValue(orig);
                          const origHex =
                            baseKind === "color"
                              ? normalizeHexColor(orig)
                              : null;
                          const currentHex = origHex
                            ? normalizeHexColor(currentVal)
                            : null;
                          const origLength =
                            baseKind === "length" ? parseLengthPx(orig) : null;
                          const currentLength =
                            origLength && origLength.unit === "px"
                              ? (parseLengthPx(currentVal) ?? origLength)
                              : null;
                          const sliderMin =
                            origLength && origLength.num < 0
                              ? Math.floor(origLength.num * 2)
                              : 0;
                          const sliderMax = origLength
                            ? Math.max(
                                48,
                                Math.ceil(Math.abs(origLength.num) * 2),
                              )
                            : 48;
                          const sliderStep =
                            origLength && !Number.isInteger(origLength.num)
                              ? 0.5
                              : 1;
                          return (
                            <div key={name} className="design-token-row">
                              <div className="design-token-row-head">
                                <code>{name}</code>
                                {tokenOverrides[name] !== undefined &&
                                  tokenOverrides[name] !== orig && (
                                    <button
                                      type="button"
                                      className="design-token-reset"
                                      onClick={() => {
                                        setTokenOverrides((prev) => {
                                          const next = { ...prev };
                                          delete next[name];
                                          return next;
                                        });
                                        if (
                                          submittedTokensRef.current[name] !==
                                          undefined
                                        ) {
                                          const nextSubmitted = {
                                            ...submittedTokensRef.current,
                                          };
                                          delete nextSubmitted[name];
                                          updateSubmittedTokens(nextSubmitted);
                                        }
                                      }}
                                    >
                                      重置
                                    </button>
                                  )}
                              </div>
                              {origHex ? (
                                <ColorField
                                  label={name}
                                  value={currentVal}
                                  swatchColor={currentHex ?? origHex}
                                  error={
                                    currentVal.trim() && !currentHex
                                      ? "请输入有效十六进制色值（如 #d97757）"
                                      : undefined
                                  }
                                  onChange={(val) =>
                                    setTokenOverrides((prev) => ({
                                      ...prev,
                                      [name]: val.slice(0, 64),
                                    }))
                                  }
                                />
                              ) : origLength &&
                                origLength.unit === "px" &&
                                currentLength ? (
                                <Slider
                                  label={name}
                                  min={sliderMin}
                                  max={sliderMax}
                                  step={sliderStep}
                                  value={clamp(
                                    currentLength.num,
                                    sliderMin,
                                    sliderMax,
                                  )}
                                  formatValue={(n) => `${n}px`}
                                  onChange={(n) =>
                                    setTokenOverrides((prev) => ({
                                      ...prev,
                                      [name]: `${n}px`,
                                    }))
                                  }
                                />
                              ) : (
                                <TextInput
                                  size="sm"
                                  aria-label={name}
                                  value={currentVal}
                                  onChange={(e) =>
                                    setTokenOverrides((prev) => ({
                                      ...prev,
                                      [name]: e.target.value.slice(0, 120),
                                    }))
                                  }
                                />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}

                {activeDrawer === "designDoc" && (
                  <>
                    {designDoc ? (
                      <div className="design-doc-summary">
                        <div className="design-doc-title-row">
                          <strong>{designDoc.title}</strong>
                          <Badge tone="neutral">{designDoc.path}</Badge>
                        </div>
                        {designDoc.rules.length > 0 && (
                          <div className="design-doc-section">
                            <h4>核心约束</h4>
                            <ul>
                              {designDoc.rules.map((rule, idx) => (
                                <li key={idx}>{rule}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {designDoc.headings.length > 0 && (
                          <div className="design-doc-section">
                            <h4>规范章节</h4>
                            <div className="design-doc-tags">
                              {designDoc.headings.map((h) => (
                                <Badge key={h} tone="neutral">
                                  {h}
                                </Badge>
                              ))}
                            </div>
                          </div>
                        )}
                        {onOpenFile && !contextMismatch && (
                          <Button
                            variant="subtle"
                            size="sm"
                            fullWidth
                            leading={<BookOpen size={13.5} />}
                            onClick={() => onOpenFile(designDoc.path)}
                          >
                            打开 {designDoc.path}
                          </Button>
                        )}
                      </div>
                    ) : (
                      <div className="design-doc-empty">
                        <p className="design-drawer-empty">
                          当前项目根目录未检测到 <code>DESIGN.md</code>。
                        </p>
                        {onDispatchTask && !contextMismatch && (
                          <Button
                            variant="subtle"
                            size="sm"
                            fullWidth
                            onClick={() =>
                              onDispatchTask(
                                "请结合当前项目与设计画布原型，在项目根目录起草一份 DESIGN.md 设计系统规范文档（包含核心色彩、圆角、字阶、组件边界与交互规范）。",
                              )
                            }
                          >
                            让 Agent 起草 DESIGN.md
                          </Button>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>

              {pendingTaskCount > 0 && !contextMismatch && (
                <div className="design-drawer-foot">
                  {onDispatchTask && (
                    <Button
                      variant="subtle"
                      size="sm"
                      fullWidth
                      busy={stagingTask}
                      onClick={handleStageToConversation}
                    >
                      填入对话 ({pendingTaskCount})
                    </Button>
                  )}
                  {onDirectSendTask && (
                    <Button
                      variant="primary"
                      size="sm"
                      fullWidth
                      busy={sendingDirect}
                      leading={<Send size={13} />}
                      onClick={() => void handleDirectSend()}
                    >
                      直接发送给 Agent
                    </Button>
                  )}
                </div>
              )}
              {pendingTaskCount > 0 && contextMismatch && (
                <div className="design-drawer-foot">
                  <p className="design-drawer-empty">
                    当前对话已切换至其他主机或项目，已禁用向当前对话发送此画布任务。
                  </p>
                </div>
              )}
            </aside>
          )}

          {/* Context mismatch / runtime / truncation warning banner */}
          {(contextMismatch ||
            runtimeErrorValues.length > 0 ||
            sourceTruncated) && (
            <div className="design-canvas-notice">
              <NoticeBanner tone="warning">
                {contextMismatch
                  ? "此画布属于其他主机或项目，已禁止向当前对话发送任务或打开文件。"
                  : runtimeErrorValues.length > 0
                    ? `原型脚本异常：${runtimeErrorValues[0]}`
                    : "设计文件超过 2 MiB 上限，已截断预览；建议拆分为多画板或精简资源。"}
              </NoticeBanner>
            </div>
          )}

          {dispatchFeedback && (
            <div className="design-canvas-toast" role="status">
              {dispatchFeedback}
            </div>
          )}

          {/* Bottom floating Agentic Design toolbar */}
          <DesignCanvasDock
            mode={canvasMode}
            onModeChange={(next) => {
              setCanvasMode(next);
              if (next !== "annotate") {
                setPendingAnnotation(null);
                setHoverByBoard({});
              }
            }}
            multiBoard={multiBoard}
            activeDrawer={activeDrawer}
            onToggleDrawer={(drawer) =>
              setActiveDrawer((current) =>
                current === drawer ? "none" : drawer,
              )
            }
            designDocPath={designDoc?.path}
            cameraScale={camera.scale}
            readoutRef={readoutRef}
            onZoomOut={() =>
              setCamera((current) => ({
                ...current,
                scale: clamp(
                  Number((current.scale / 1.2).toFixed(3)),
                  MIN_SCALE,
                  MAX_SCALE,
                ),
              }))
            }
            onZoomIn={() =>
              setCamera((current) => ({
                ...current,
                scale: clamp(
                  Number((current.scale * 1.2).toFixed(3)),
                  MIN_SCALE,
                  MAX_SCALE,
                ),
              }))
            }
            onFit={fitCanvas}
            pendingTaskCount={pendingTaskCount}
            canDispatch={Boolean(onDispatchTask) && !contextMismatch}
            onStageTask={handleStageToConversation}
          />
        </div>
      )}
    </div>
  );
}
