import { useEffect, useLayoutEffect, useState, type RefObject } from "react";

export const WORKSPACE_SPLIT_MIN_WIDTH = 560;

function measureContainerWidth(element: HTMLElement | null): number {
  if (!element) return 0;
  return (
    element.clientWidth || Math.round(element.getBoundingClientRect().width)
  );
}

export function useWorkspaceRail(
  containerRef: RefObject<HTMLElement | null>,
  options?: {
    defaultWideOpen?: boolean;
    defaultNarrowOpen?: boolean;
    minSplitWidth?: number;
    watchKey?: unknown;
  },
) {
  const defaultWideOpen = options?.defaultWideOpen ?? true;
  const defaultNarrowOpen = options?.defaultNarrowOpen ?? false;
  const minSplitWidth = options?.minSplitWidth ?? WORKSPACE_SPLIT_MIN_WIDTH;
  const watchKey = options?.watchKey;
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
    if (!isNarrow || !narrowOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setNarrowOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isNarrow, narrowOpen]);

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
