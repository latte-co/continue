import {
  BookOpen,
  MessageSquarePlus,
  MousePointerClick,
  Eye,
  Hand,
  RotateCcw,
  Send,
  SlidersHorizontal,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Button, IconButton, Segmented } from "./ui";

export type CanvasMode = "interact" | "annotate" | "pan";
export type CanvasDrawer = "annotations" | "tokens" | "designDoc";

interface DockHint {
  label: string;
  detail?: string;
  top: number;
  bottom: number;
  center: number;
}

interface HintPosition {
  left: number;
  top: number;
}

function DockTooltip({ hint }: { hint: DockHint }) {
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<HintPosition>({
    left: hint.center,
    top: hint.top,
  });

  useLayoutEffect(() => {
    const node = tooltipRef.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    const margin = 8;
    setPosition({
      left: Math.max(
        margin,
        Math.min(
          hint.center - rect.width / 2,
          window.innerWidth - rect.width - margin,
        ),
      ),
      top:
        hint.top - rect.height - 8 >= margin
          ? hint.top - rect.height - 6
          : hint.bottom + 6,
    });
  }, [hint]);

  return createPortal(
    <div
      ref={tooltipRef}
      className="design-dock-tooltip"
      style={{ left: position.left, top: position.top }}
      aria-hidden="true"
    >
      <span>{hint.label}</span>
      {hint.detail && (
        <span className="design-dock-tooltip-detail">{hint.detail}</span>
      )}
    </div>,
    document.body,
  );
}

export function DesignCanvasDock({
  mode,
  onModeChange,
  multiBoard,
  activeDrawer,
  onToggleDrawer,
  designDocPath,
  cameraScale,
  readoutRef,
  onZoomOut,
  onZoomIn,
  onFit,
  pendingTaskCount,
  canDispatch,
  onStageTask,
}: {
  mode: CanvasMode;
  onModeChange: (mode: CanvasMode) => void;
  multiBoard: boolean;
  activeDrawer: CanvasDrawer | "none";
  onToggleDrawer: (drawer: CanvasDrawer) => void;
  designDocPath?: string;
  cameraScale: number;
  readoutRef?: RefObject<HTMLSpanElement | null>;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onFit: () => void;
  pendingTaskCount: number;
  canDispatch: boolean;
  onStageTask: () => void;
}) {
  const dockRef = useRef<HTMLDivElement>(null);
  const designDocDescriptionId = useId();
  const zoomDescriptionId = useId();
  const [hint, setHint] = useState<DockHint | null>(null);

  function showHint(target: EventTarget | null) {
    if (!(target instanceof Element)) {
      setHint(null);
      return;
    }
    const button = target.closest("button");
    const dock = dockRef.current;
    if (!button || !dock?.contains(button) || button.disabled) {
      setHint(null);
      return;
    }
    const labelNode = button.matches("[data-dock-label]")
      ? button
      : button.querySelector("[data-dock-label]");
    const label = labelNode?.getAttribute("data-dock-label");
    if (!label) {
      setHint(null);
      return;
    }
    const rect = button.getBoundingClientRect();
    const detailNode = button.querySelector("[data-dock-detail]");
    setHint({
      label,
      detail:
        detailNode?.getAttribute("data-dock-detail") ||
        (button.getAttribute("data-dock-detail") ?? undefined),
      top: rect.top,
      bottom: rect.bottom,
      center: rect.left + rect.width / 2,
    });
  }

  function handlePointerOver(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType === "touch") return;
    showHint(event.target);
  }

  return (
    <div
      ref={dockRef}
      className="design-canvas-dock"
      role="toolbar"
      aria-label="设计画布工具栏"
      onPointerOver={handlePointerOver}
      onPointerOut={(event) => {
        if (dockRef.current?.contains(event.relatedTarget as Node | null)) {
          return;
        }
        setHint(null);
      }}
      onFocusCapture={(event) => showHint(event.target)}
      onBlurCapture={(event) => {
        if (!dockRef.current?.contains(event.relatedTarget as Node | null)) {
          setHint(null);
        }
      }}
      onScrollCapture={() => setHint(null)}
    >
      <div className="design-dock-pill">
        <Segmented<CanvasMode>
          label="画布操作模式"
          size="sm"
          value={mode}
          onChange={onModeChange}
          options={[
            {
              value: "interact",
              ariaLabel: "交互",
              label: (
                <span className="design-mode-item" data-dock-label="交互">
                  <Eye size={12.5} />
                  <span className="design-mode-label">交互</span>
                </span>
              ),
            },
            {
              value: "annotate",
              ariaLabel: "标注",
              label: (
                <span className="design-mode-item" data-dock-label="标注">
                  <MousePointerClick size={12.5} />
                  <span className="design-mode-label">标注</span>
                </span>
              ),
            },
            ...(multiBoard
              ? [
                  {
                    value: "pan" as const,
                    ariaLabel: "平移",
                    label: (
                      <span className="design-mode-item" data-dock-label="平移">
                        <Hand size={12.5} />
                        <span className="design-mode-label">平移</span>
                      </span>
                    ),
                  },
                ]
              : []),
          ]}
        />

        <span className="design-dock-sep" aria-hidden="true" />

        <IconButton
          size="xs"
          label="标注任务清单"
          title=""
          active={activeDrawer === "annotations"}
          data-dock-label="标注任务清单"
          onClick={() => onToggleDrawer("annotations")}
        >
          <MessageSquarePlus size={14} />
        </IconButton>

        <IconButton
          size="xs"
          label="Design Token 实时调参"
          title=""
          active={activeDrawer === "tokens"}
          data-dock-label="Design Token 实时调参"
          onClick={() => onToggleDrawer("tokens")}
        >
          <SlidersHorizontal size={14} />
        </IconButton>

        <button
          type="button"
          aria-label="DESIGN.md"
          aria-describedby={designDocPath ? designDocDescriptionId : undefined}
          className={`design-doc-chip${activeDrawer === "designDoc" ? " is-active" : ""}${designDocPath ? " is-linked" : ""}`}
          data-dock-label="DESIGN.md"
          data-dock-detail={designDocPath}
          onClick={() => onToggleDrawer("designDoc")}
        >
          <BookOpen size={12.5} />
          <span className="design-doc-label">DESIGN.md</span>
          {designDocPath && (
            <span id={designDocDescriptionId} className="visually-hidden">
              {`已关联项目规范 ${designDocPath}`}
            </span>
          )}
        </button>

        {multiBoard && (
          <>
            <span className="design-dock-sep" aria-hidden="true" />
            <IconButton
              size="xs"
              label="缩小画布"
              title=""
              data-dock-label="缩小画布"
              onClick={onZoomOut}
            >
              <ZoomOut size={13.5} />
            </IconButton>
            <button
              type="button"
              className="design-zoom-readout"
              aria-label="适应画布"
              aria-describedby={zoomDescriptionId}
              title=""
              data-dock-label="适应画布"
              onClick={onFit}
            >
              <span ref={readoutRef}>{Math.round(cameraScale * 100)}%</span>
              <span id={zoomDescriptionId} className="visually-hidden">
                {`当前缩放 ${Math.round(cameraScale * 100)}%`}
              </span>
            </button>
            <IconButton
              size="xs"
              label="放大画布"
              title=""
              data-dock-label="放大画布"
              onClick={onZoomIn}
            >
              <ZoomIn size={13.5} />
            </IconButton>
            <IconButton
              size="xs"
              label="重置视图"
              title=""
              data-dock-label="重置视图"
              onClick={onFit}
            >
              <RotateCcw size={13} />
            </IconButton>
          </>
        )}

        {pendingTaskCount > 0 && canDispatch && (
          <>
            <span className="design-dock-sep" aria-hidden="true" />
            <Button
              variant="primary"
              size="xs"
              leading={<Send size={12} />}
              onClick={onStageTask}
            >
              发送到对话 ({pendingTaskCount})
            </Button>
          </>
        )}
      </div>
      {hint && <DockTooltip hint={hint} />}
    </div>
  );
}
