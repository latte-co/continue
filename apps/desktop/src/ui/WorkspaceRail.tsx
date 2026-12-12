import {
  useEffect,
  useLayoutEffect,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { isHiddenOrInert } from "../Modal";

export const WORKSPACE_SPLIT_MIN_WIDTH = 560;

function cx(...parts: Array<string | false | null | undefined>) {
  return parts.filter(Boolean).join(" ");
}

function measureContainerWidth(element: HTMLElement | null): number {
  if (!element) return 0;
  return (
    element.clientWidth || Math.round(element.getBoundingClientRect().width)
  );
}

/**
 * Tracks whether a workspace pane is wide (`>= 560px`, docked right rail) or
 * narrow (`< 560px`, slide-over drawer over scrim), keeping wide and narrow
 * open states independent and closing the narrow drawer on `Escape`.
 */
export function useWorkspaceRail(
  containerRef: RefObject<HTMLElement | null>,
  options?: {
    defaultWideOpen?: boolean;
    defaultNarrowOpen?: boolean;
    minSplitWidth?: number;
    watchKey?: unknown;
    active?: boolean;
  },
) {
  const defaultWideOpen = options?.defaultWideOpen ?? true;
  const defaultNarrowOpen = options?.defaultNarrowOpen ?? false;
  const minSplitWidth = options?.minSplitWidth ?? WORKSPACE_SPLIT_MIN_WIDTH;
  const watchKey = options?.watchKey;
  const active = options?.active ?? true;
  const [isNarrow, setIsNarrow] = useState(false);
  const [wideOpen, setWideOpen] = useState(defaultWideOpen);
  const [narrowOpen, setNarrowOpen] = useState(defaultNarrowOpen);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const initialWidth = measureContainerWidth(el);
    if (initialWidth > 0) {
      setIsNarrow(initialWidth < minSplitWidth);
    }
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entryWidth = entries[0]?.contentRect?.width;
      const width =
        entryWidth && entryWidth > 0
          ? Math.round(entryWidth)
          : measureContainerWidth(el);
      if (width > 0) {
        const nextNarrow = width < minSplitWidth;
        setIsNarrow((prev) => {
          if (prev !== nextNarrow && nextNarrow) {
            setNarrowOpen(defaultNarrowOpen);
          }
          return nextNarrow;
        });
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [containerRef, minSplitWidth, defaultNarrowOpen, watchKey]);

  const open = isNarrow ? narrowOpen : wideOpen;

  useEffect(() => {
    if (!isNarrow || !narrowOpen || !active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        event.defaultPrevented ||
        event.key !== "Escape"
      ) {
        return;
      }
      const el = containerRef.current;
      if (!el || !el.isConnected || isHiddenOrInert(el)) return;
      event.preventDefault();
      setNarrowOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isNarrow, narrowOpen, active, containerRef]);

  const setOpen = (next: boolean | ((prev: boolean) => boolean)) => {
    if (isNarrow) setNarrowOpen(next);
    else setWideOpen(next);
  };

  const toggle = () => setOpen((prev) => !prev);
  const closeNarrow = () => {
    if (isNarrow) setNarrowOpen(false);
  };

  return {
    isNarrow,
    open,
    setOpen,
    toggle,
    closeNarrow,
  };
}

/**
 * Shared right-hand auxiliary rail that docks at `236px` on wide panes
 * (`data-layout="wide"`) and slides over a scrim at `min(268px, 84%)` on
 * narrow panes (`data-layout="narrow"`).
 */
export function WorkspaceSideRail({
  as = "aside",
  id,
  label,
  title,
  open,
  narrow,
  onClose,
  unmountWhenClosed = false,
  scrimClassName,
  className,
  style,
  children,
}: {
  as?: "aside" | "nav";
  id?: string;
  label: string;
  title?: ReactNode;
  open: boolean;
  narrow: boolean;
  onClose: () => void;
  unmountWhenClosed?: boolean;
  scrimClassName?: string;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const Tag = as;
  const renderPanel = !unmountWhenClosed || open;
  return (
    <>
      {narrow && open && (
        <div
          className={cx(
            "ui-workspace-drawer-scrim workspace-drawer-scrim",
            scrimClassName,
          )}
          aria-hidden="true"
          onClick={onClose}
        />
      )}
      {renderPanel && (
        <Tag
          id={id}
          className={cx("ui-workspace-rail workspace-side-rail", className)}
          aria-label={label}
          hidden={!open}
          style={narrow ? undefined : style}
        >
          {title && (
            <div className="ui-workspace-rail-header workspace-side-rail-header">
              <span>{title}</span>
            </div>
          )}
          {children}
        </Tag>
      )}
    </>
  );
}

/** Centered empty or loading wrapper for workspace primary content areas. */
export function PaneEmpty({
  className,
  role,
  children,
}: {
  className?: string;
  role?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cx("ui-pane-empty workspace-pane-empty", className)}
      role={role}
    >
      {children}
    </div>
  );
}
