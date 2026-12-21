import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ChevronRight } from "lucide-react";

export type InlineRefMenuItem =
  | { key: string; separator: true }
  | {
      key: string;
      label: string;
      icon?: ReactNode;
      title?: string;
      run: () => void;
    }
  | {
      key: string;
      label: string;
      icon?: ReactNode;
      title?: string;
      children: InlineRefMenuItem[];
    };

function isSubmenuItem(
  item: InlineRefMenuItem,
): item is Extract<InlineRefMenuItem, { children: InlineRefMenuItem[] }> {
  return "children" in item;
}

/**
 * Context menu for file and reference actions. Same interaction contract as
 * the shared link menu: viewport-clamped position, outside-pointer and Escape
 * close, full arrow/home/end navigation, plus optional floating submenus.
 */
export function InlineRefMenu({
  point,
  label,
  items,
  close,
}: {
  point: { x: number; y: number };
  label: string;
  items: InlineRefMenuItem[];
  close: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const submenu = useRef<HTMLDivElement>(null);
  const triggerRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focusSubmenuOnOpen = useRef(false);
  const [position, setPosition] = useState(point);
  const [openSubmenuKey, setOpenSubmenuKey] = useState<string | null>(null);
  const [submenuPosition, setSubmenuPosition] = useState<{
    x: number;
    y: number;
  } | null>(null);

  const activeSubmenu = openSubmenuKey
    ? (items.find(
        (
          item,
        ): item is Extract<
          InlineRefMenuItem,
          { children: InlineRefMenuItem[] }
        > => isSubmenuItem(item) && item.key === openSubmenuKey,
      ) ?? null)
    : null;

  const cancelCloseTimer = useCallback(() => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const scheduleCloseSubmenu = useCallback(() => {
    cancelCloseTimer();
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      setOpenSubmenuKey(null);
    }, 160);
  }, [cancelCloseTimer]);

  const openSubmenu = useCallback(
    (key: string, focusFirst: boolean) => {
      cancelCloseTimer();
      focusSubmenuOnOpen.current = focusFirst;
      if (openSubmenuKey === key && focusFirst) {
        submenu.current?.querySelector<HTMLButtonElement>("button")?.focus();
        focusSubmenuOnOpen.current = false;
        return;
      }
      setOpenSubmenuKey(key);
    },
    [cancelCloseTimer, openSubmenuKey],
  );

  useEffect(() => () => cancelCloseTimer(), [cancelCloseTimer]);

  useLayoutEffect(() => {
    const box = menu.current!.getBoundingClientRect();
    setPosition({
      x: Math.max(8, Math.min(point.x, window.innerWidth - box.width - 8)),
      y: Math.max(8, Math.min(point.y, window.innerHeight - box.height - 8)),
    });
    menu.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [point]);

  useLayoutEffect(() => {
    if (!activeSubmenu || !submenu.current || !menu.current) {
      setSubmenuPosition(null);
      return;
    }
    const trigger = triggerRefs.current.get(activeSubmenu.key);
    const menuBox = menu.current.getBoundingClientRect();
    const triggerBox = trigger?.getBoundingClientRect() ?? menuBox;
    const subBox = submenu.current.getBoundingClientRect();
    const rightX = menuBox.right - 2;
    const fitsRight = rightX + subBox.width + 8 <= window.innerWidth;
    const leftX = menuBox.left - subBox.width + 2;
    setSubmenuPosition({
      x: Math.max(
        8,
        Math.min(
          fitsRight ? rightX : leftX,
          window.innerWidth - subBox.width - 8,
        ),
      ),
      y: Math.max(
        8,
        Math.min(triggerBox.top - 4, window.innerHeight - subBox.height - 8),
      ),
    });
    if (focusSubmenuOnOpen.current) {
      focusSubmenuOnOpen.current = false;
      submenu.current.querySelector<HTMLButtonElement>("button")?.focus();
    }
  }, [activeSubmenu, position]);

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        !menu.current?.contains(target) &&
        !submenu.current?.contains(target)
      ) {
        close();
      }
    };
    const onScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (
        target &&
        (menu.current?.contains(target) || submenu.current?.contains(target))
      ) {
        return;
      }
      close();
    };
    const key = (event: KeyboardEvent) => {
      const activeEl = document.activeElement as HTMLElement | null;
      const inSubmenu = Boolean(
        activeEl && submenu.current?.contains(activeEl),
      );

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (inSubmenu && openSubmenuKey) {
          cancelCloseTimer();
          const trigger = triggerRefs.current.get(openSubmenuKey);
          setOpenSubmenuKey(null);
          trigger?.focus();
          return;
        }
        close();
      } else if (event.key === "Tab") {
        close();
      } else if (event.key === "ArrowLeft" && inSubmenu && openSubmenuKey) {
        event.preventDefault();
        cancelCloseTimer();
        const trigger = triggerRefs.current.get(openSubmenuKey);
        setOpenSubmenuKey(null);
        trigger?.focus();
      } else if (event.key === "ArrowRight" && !inSubmenu) {
        const subKey = activeEl?.dataset.submenuKey;
        if (subKey) {
          event.preventDefault();
          openSubmenu(subKey, true);
        }
      } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        const container = inSubmenu ? submenu.current : menu.current;
        if (!container) return;
        const buttons = [
          ...container.querySelectorAll<HTMLButtonElement>("button"),
        ];
        if (buttons.length === 0) return;
        const index = buttons.indexOf(activeEl as HTMLButtonElement);
        const next =
          buttons[
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? buttons.length - 1
                : (index +
                    (event.key === "ArrowDown" ? 1 : -1) +
                    buttons.length) %
                  buttons.length
          ];
        if (
          !inSubmenu &&
          openSubmenuKey &&
          next?.dataset.submenuKey !== openSubmenuKey
        ) {
          cancelCloseTimer();
          setOpenSubmenuKey(null);
        }
        next?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [cancelCloseTimer, close, openSubmenu, openSubmenuKey]);

  return createPortal(
    <>
      <div
        ref={menu}
        role="menu"
        aria-label={label}
        className="project-context-menu link-context-menu"
        style={{ left: position.x, top: position.y }}
      >
        {items.map((item) => {
          if ("separator" in item) {
            return <div key={item.key} role="separator" />;
          }
          if (isSubmenuItem(item)) {
            const expanded = activeSubmenu?.key === item.key;
            return (
              <button
                key={item.key}
                ref={(node) => {
                  if (node) triggerRefs.current.set(item.key, node);
                  else triggerRefs.current.delete(item.key);
                }}
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={expanded}
                data-submenu-key={item.key}
                title={item.title}
                onMouseEnter={() => openSubmenu(item.key, false)}
                onMouseLeave={scheduleCloseSubmenu}
                onClick={() => openSubmenu(item.key, true)}
              >
                {item.icon}
                <span className="context-menu-label">{item.label}</span>
                <ChevronRight
                  size={14}
                  className="context-submenu-chevron"
                  aria-hidden="true"
                />
              </button>
            );
          }
          return (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              title={item.title}
              onMouseEnter={() => {
                if (openSubmenuKey) {
                  cancelCloseTimer();
                  setOpenSubmenuKey(null);
                }
              }}
              onClick={() => {
                close();
                item.run();
              }}
            >
              {item.icon}
              <span className="context-menu-label">{item.label}</span>
            </button>
          );
        })}
      </div>
      {activeSubmenu && (
        <div
          ref={submenu}
          role="menu"
          aria-label={activeSubmenu.label}
          className="project-context-menu link-context-menu context-submenu"
          style={{
            left: submenuPosition?.x ?? position.x,
            top: submenuPosition?.y ?? position.y,
            visibility: submenuPosition ? "visible" : "hidden",
          }}
          onMouseEnter={cancelCloseTimer}
          onMouseLeave={scheduleCloseSubmenu}
        >
          {activeSubmenu.children.map((child) =>
            "separator" in child ? (
              <div key={child.key} role="separator" />
            ) : isSubmenuItem(child) ? null : (
              <button
                key={child.key}
                type="button"
                role="menuitem"
                title={child.title}
                onClick={() => {
                  close();
                  child.run();
                }}
              >
                {child.icon}
                <span className="context-menu-label">{child.label}</span>
              </button>
            ),
          )}
        </div>
      )}
    </>,
    document.body,
  );
}
