import { useEffect, useRef, useState, type PointerEvent } from "react";
import type { RefObject } from "react";
import type { NavigationId, NavigationSection } from "./sidebarNavigation";

export type NavigationDropTarget = {
  section: NavigationSection;
  target?: NavigationId;
  after: boolean;
};

type DragPreview = {
  label: string;
  x: number;
  y: number;
};

type NavItemLike = { id: NavigationId; label: string };

function insideRect(x: number, y: number, rect: DOMRect, verticalPadding = 0) {
  return (
    x >= rect.left - 8 &&
    x <= rect.right + 8 &&
    y >= rect.top - verticalPadding &&
    y <= rect.bottom + verticalPadding
  );
}

/** Pointer-capture drag for the short primary/More navigation lists. */
export function useSidebarNavDrag({
  primaryRef,
  moreRef,
  morePanelId,
  onMove,
  onRequestMore,
  onEscape,
}: {
  primaryRef: RefObject<HTMLDivElement | null>;
  moreRef: RefObject<HTMLButtonElement | null>;
  morePanelId: string;
  onMove: (
    source: NavigationId,
    section: NavigationSection,
    target?: NavigationId,
    after?: boolean,
  ) => void;
  onRequestMore: () => void;
  onEscape: () => void;
}) {
  const [preview, setPreview] = useState<DragPreview | null>(null);
  const [dropTarget, setDropTarget] = useState<NavigationDropTarget | null>(
    null,
  );
  const [draggingId, setDraggingId] = useState<NavigationId | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const suppressClick = useRef(false);
  const clickTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  useEffect(() => {
    // Register before Popover's capture listener so its stopImmediatePropagation
    // cannot strand a drag whose source row is about to unmount.
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !cancelRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      onEscapeRef.current();
      cancelRef.current();
    };
    window.addEventListener("keydown", cancelOnEscape, true);
    return () => {
      window.removeEventListener("keydown", cancelOnEscape, true);
      cancelRef.current?.();
      clearTimeout(clickTimer.current);
    };
  }, []);

  function start(
    event: PointerEvent<HTMLButtonElement>,
    item: NavItemLike,
  ): void {
    if (
      event.button !== 0 ||
      event.isPrimary === false ||
      (event.pointerType && event.pointerType !== "mouse")
    )
      return;
    cancelRef.current?.();
    clearTimeout(clickTimer.current);
    suppressClick.current = false;

    const button = event.currentTarget;
    const origin = { x: event.clientX, y: event.clientY };
    const pointerId = event.pointerId;
    let point = origin;
    let active = false;
    let finished = false;
    let target: NavigationDropTarget | null = null;
    let moreTimer: ReturnType<typeof setTimeout> | undefined;
    let moreTimerPending = false;

    function paint() {
      target = null;
      const primary = primaryRef.current;
      const more = moreRef.current;
      const panel =
        document
          .getElementById(morePanelId)
          ?.querySelector<HTMLElement>(".sidebar-more-list") ?? null;
      const moreRect = more?.getBoundingClientRect();
      if (moreRect && insideRect(point.x, point.y, moreRect, 4)) {
        target = { section: "more", after: true };
      } else {
        const containers: Array<{
          section: NavigationSection;
          element: HTMLElement | null;
        }> = [
          { section: "primary", element: primary },
          { section: "more", element: panel },
        ];
        for (const container of containers) {
          const element = container.element;
          if (!element) continue;
          const rows = Array.from(
            element.querySelectorAll<HTMLElement>("[data-nav-drop-row]"),
          ).filter((row) => row.dataset.navId !== item.id);
          if (rows.length) {
            const first = rows[0].getBoundingClientRect();
            const last = rows.at(-1)!.getBoundingClientRect();
            if (
              point.x < first.left - 12 ||
              point.x > first.right + 12 ||
              point.y < first.top - 28 ||
              point.y > last.bottom + 28
            )
              continue;
          } else {
            const area = element.getBoundingClientRect();
            if (!insideRect(point.x, point.y, area, 28)) continue;
          }
          const row = rows.find((candidate) => {
            const rect = candidate.getBoundingClientRect();
            return point.y < rect.top + rect.height / 2;
          });
          if (row?.dataset.navId) {
            target = {
              section: container.section,
              target: row.dataset.navId as NavigationId,
              after: false,
            };
          } else if (rows.length) {
            const last = rows.at(-1)?.dataset.navId as NavigationId | undefined;
            target = {
              section: container.section,
              target: last,
              after: true,
            };
          } else {
            target = { section: container.section, after: true };
          }
          break;
        }
      }

      setDropTarget(target);
      setPreview({
        label: item.label,
        x: Math.min(window.innerWidth - 160, point.x + 14),
        y: Math.min(window.innerHeight - 40, point.y + 14),
      });
      const canOpenMore =
        target?.section === "more" &&
        more &&
        more.getAttribute("aria-expanded") !== "true";
      if (canOpenMore && !moreTimerPending) {
        moreTimerPending = true;
        moreTimer = setTimeout(() => {
          moreTimerPending = false;
          onRequestMore();
        }, 300);
      } else if (!canOpenMore && moreTimerPending) {
        clearTimeout(moreTimer);
        moreTimerPending = false;
      }
    }

    function finish(commit: boolean) {
      if (finished) return;
      finished = true;
      clearTimeout(moreTimer);
      window.removeEventListener("pointermove", pointerMove);
      window.removeEventListener("pointerup", pointerUp);
      window.removeEventListener("pointercancel", pointerCancel);
      window.removeEventListener("blur", pointerCancel);
      button.removeEventListener("lostpointercapture", pointerCancel);
      cancelRef.current = null;
      if (active) {
        suppressClick.current = true;
        clickTimer.current = setTimeout(() => {
          suppressClick.current = false;
        }, 0);
        if (commit && target) {
          onMove(item.id, target.section, target.target, target.after);
        }
      }
      setPreview(null);
      setDropTarget(null);
      setDraggingId(null);
      if (button.hasPointerCapture?.(pointerId)) {
        button.releasePointerCapture(pointerId);
      }
    }

    function pointerMove(event: globalThis.PointerEvent) {
      if (event.pointerId !== pointerId || finished) return;
      if ((event.buttons & 1) === 0) {
        finish(false);
        return;
      }
      point = { x: event.clientX, y: event.clientY };
      if (!active && Math.hypot(point.x - origin.x, point.y - origin.y) < 5) {
        return;
      }
      if (!active) {
        active = true;
        setDraggingId(item.id);
        button.setPointerCapture?.(pointerId);
      }
      event.preventDefault();
      paint();
    }

    function pointerUp(event: globalThis.PointerEvent) {
      if (event.pointerId !== pointerId) return;
      point = { x: event.clientX, y: event.clientY };
      if (active) paint();
      finish(true);
    }

    function pointerCancel() {
      finish(false);
    }

    cancelRef.current = pointerCancel;
    window.addEventListener("pointermove", pointerMove, { passive: false });
    window.addEventListener("pointerup", pointerUp);
    window.addEventListener("pointercancel", pointerCancel);
    window.addEventListener("blur", pointerCancel);
    button.addEventListener("lostpointercapture", pointerCancel);
  }

  function guardClick(event: {
    preventDefault: () => void;
    stopPropagation: () => void;
  }) {
    if (!suppressClick.current) return;
    event.preventDefault();
    event.stopPropagation();
    suppressClick.current = false;
  }

  return { start, guardClick, preview, dropTarget, draggingId };
}
