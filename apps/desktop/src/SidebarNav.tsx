import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  MoreHorizontal,
  SlidersHorizontal,
} from "lucide-react";
import { IconButton, MenuRow, Popover } from "./ui";
import {
  moveNavigationEntry,
  NAVIGATION_IDS,
  readNavigation,
  writeNavigation,
  type NavigationId,
  type NavigationSection,
} from "./sidebarNavigation";
import { useSidebarNavDrag } from "./useSidebarNavDrag";

export type SidebarNavigationItem = {
  id: NavigationId;
  label: string;
  icon: React.ReactNode;
  active?: boolean;
  signal?: React.ReactNode;
  onOpen: () => void;
};

export const SIDEBAR_MORE_ID = "sidebar-more";

export function SidebarNavigation({
  items,
  visible = true,
}: {
  items: SidebarNavigationItem[];
  visible?: boolean;
}) {
  const [layout, setLayout] = useState(readNavigation);
  const [moreOpen, setMoreOpen] = useState(false);
  const [managing, setManaging] = useState(false);
  const [focusRequest, setFocusRequest] = useState<{
    id: NavigationId;
    managing: boolean;
  } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const moreRef = useRef<HTMLButtonElement>(null);
  const primaryRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const itemById = new Map(items.map((item) => [item.id, item]));
  const hiddenActive = layout.more.some(
    (id) => itemById.get(id)?.active === true,
  );

  function closeMore(restoreFocus = true) {
    setMoreOpen(false);
    setManaging(false);
    if (restoreFocus) moreRef.current?.focus();
  }

  function updateLayout(next: typeof layout, announcementText: string) {
    setLayout(next);
    writeNavigation(next);
    setAnnouncement(announcementText);
  }

  function move(
    source: NavigationId,
    section: NavigationSection,
    target?: NavigationId,
    after = false,
    focusManaging = false,
  ) {
    const item = itemById.get(source);
    if (!item) return;
    const next = moveNavigationEntry(layout, source, section, target, after);
    if (next === layout) return;
    updateLayout(
      next,
      `${item.label} 已移至${section === "more" ? "更多" : "主菜单"}`,
    );
    setFocusRequest({ id: source, managing: focusManaging });
  }

  const drag = useSidebarNavDrag({
    primaryRef,
    moreRef,
    morePanelId: panelId,
    onMove: (source, section, target, after) =>
      move(source, section, target, after),
    onRequestMore: () => {
      if (!moreOpen) {
        setManaging(false);
        setMoreOpen(true);
      }
    },
    onEscape: () => closeMore(),
  });

  useEffect(() => {
    if (visible) return;
    setMoreOpen(false);
    setManaging(false);
  }, [visible]);

  useEffect(() => {
    if (!focusRequest) return;
    const selector = focusRequest.managing
      ? `[data-manage-nav-id="${focusRequest.id}"]`
      : `#sidebar-${focusRequest.id}`;
    const target = document.querySelector<HTMLButtonElement>(selector);
    if (target) target.focus();
    else if (!moreOpen) moreRef.current?.focus();
    setFocusRequest(null);
  }, [focusRequest, moreOpen]);

  function keyboardReorder(
    event: KeyboardEvent<HTMLButtonElement>,
    id: NavigationId,
    section: NavigationSection,
  ) {
    if (
      !event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      !["ArrowUp", "ArrowDown"].includes(event.key)
    )
      return;
    event.preventDefault();
    const ids = layout[section];
    const index = ids.indexOf(id);
    const target = ids[index + (event.key === "ArrowDown" ? 1 : -1)];
    if (target) move(id, section, target, event.key === "ArrowDown", managing);
  }

  function renderPrimary(id: NavigationId) {
    const item = itemById.get(id);
    if (!item) return null;
    const isTarget =
      drag.dropTarget?.section === "primary" && drag.dropTarget.target === id;
    return (
      <div
        key={id}
        className="sidebar-nav-slot"
        data-nav-drop-row
        data-nav-id={id}
        data-drop-before={
          isTarget && drag.dropTarget?.after === false ? "true" : undefined
        }
        data-drop-after={
          isTarget && drag.dropTarget?.after ? "true" : undefined
        }
      >
        <button
          id={`sidebar-${id}`}
          data-nav-id={id}
          className={`new-task sidebar-${id}`}
          aria-current={item.active ? "page" : undefined}
          title={item.label}
          draggable={false}
          onPointerDown={(event) => drag.start(event, item)}
          onClick={(event) => {
            drag.guardClick(event);
            if (event.defaultPrevented) return;
            item.onOpen();
          }}
          onKeyDown={(event) => keyboardReorder(event, id, "primary")}
        >
          {item.icon}
          {item.label}
          {item.signal}
        </button>
      </div>
    );
  }

  function renderMoreItem(id: NavigationId) {
    const item = itemById.get(id);
    if (!item) return null;
    const isTarget =
      drag.dropTarget?.section === "more" && drag.dropTarget.target === id;
    return (
      <div
        key={id}
        className="sidebar-nav-more-slot"
        data-nav-drop-row
        data-nav-id={id}
        data-drop-before={
          isTarget && drag.dropTarget?.after === false ? "true" : undefined
        }
        data-drop-after={
          isTarget && drag.dropTarget?.after ? "true" : undefined
        }
      >
        <MenuRow
          id={`sidebar-${id}`}
          data-nav-id={id}
          role="menuitem"
          active={item.active}
          aria-current={item.active ? "page" : undefined}
          leading={item.icon}
          trailing={item.signal}
          onPointerDown={(event) => drag.start(event, item)}
          onClick={(event) => {
            drag.guardClick(event);
            if (event.defaultPrevented) return;
            closeMore();
            item.onOpen();
          }}
          onKeyDown={(event) => keyboardReorder(event, id, "more")}
        >
          {item.label}
        </MenuRow>
      </div>
    );
  }

  const dropOnMore =
    drag.dropTarget?.section === "more" && !drag.dropTarget.target;

  return (
    <>
      <div
        ref={primaryRef}
        className="sidebar-nav-primary"
        role="group"
        aria-label="主导航"
        data-drop-empty={
          drag.dropTarget?.section === "primary" &&
          !drag.dropTarget.target &&
          layout.primary.length === 0
            ? "true"
            : undefined
        }
      >
        {layout.primary.map(renderPrimary)}
      </div>
      <button
        ref={moreRef}
        id={SIDEBAR_MORE_ID}
        data-nav-id="more"
        aria-label="更多"
        className="new-task sidebar-more"
        aria-haspopup="menu"
        aria-expanded={moreOpen}
        aria-controls={moreOpen ? panelId : undefined}
        aria-current={hiddenActive ? "page" : undefined}
        onClick={() => {
          if (drag.preview) return;
          setManaging(false);
          setMoreOpen((open) => !open);
        }}
      >
        <MoreHorizontal size={16} />
        更多
        <span className="sidebar-schedules-trailing">
          {layout.more.length > 0 && (
            <span className="sidebar-schedules-count">
              {layout.more.length}
            </span>
          )}
        </span>
      </button>
      <Popover
        id={panelId}
        open={moreOpen}
        anchorRef={moreRef}
        align="start"
        minWidth={218}
        role="menu"
        label={managing ? "管理主导航" : "更多导航"}
        className="sidebar-more-popover"
        restoreFocusOnEscape={false}
        onClose={(restoreFocus) => closeMore(restoreFocus)}
      >
        {!managing && (
          <div
            className="sidebar-more-list"
            data-drop-empty={
              drag.dropTarget?.section === "more" && layout.more.length === 0
                ? "true"
                : undefined
            }
          >
            {layout.more.map(renderMoreItem)}
            {layout.more.length === 0 && (
              <p className="ui-menu-note">
                将主菜单项目拖到这里，或通过管理导航调整。
              </p>
            )}
          </div>
        )}
        {!managing && (
          <MenuRow
            role="menuitem"
            leading={<SlidersHorizontal size={15} />}
            onClick={() => {
              setManaging(true);
              setFocusRequest({ id: NAVIGATION_IDS[0], managing: true });
              setAnnouncement("正在管理主导航");
            }}
          >
            管理导航
          </MenuRow>
        )}
        {managing && (
          <div className="sidebar-nav-manager">
            <div className="ui-menu-title">管理主导航</div>
            {NAVIGATION_IDS.map((id) => {
              const item = itemById.get(id);
              if (!item) return null;
              const section = layout.primary.includes(id) ? "primary" : "more";
              const ids = layout[section];
              const index = ids.indexOf(id);
              return (
                <div className="sidebar-nav-manage-row" key={id}>
                  <button
                    type="button"
                    className="sidebar-nav-manage-move"
                    data-manage-nav-id={id}
                    aria-label={`将${item.label}移至${section === "primary" ? "更多" : "主菜单"}`}
                    onClick={() =>
                      move(
                        id,
                        section === "primary" ? "more" : "primary",
                        undefined,
                        false,
                        true,
                      )
                    }
                  >
                    {item.icon}
                    <span>{item.label}</span>
                  </button>
                  <IconButton
                    size="xs"
                    label={`上移${item.label}`}
                    disabled={index === 0}
                    onClick={() => {
                      const target = ids[index - 1];
                      if (target) move(id, section, target, false, true);
                    }}
                  >
                    <ArrowUp size={13} />
                  </IconButton>
                  <IconButton
                    size="xs"
                    label={`下移${item.label}`}
                    disabled={index === ids.length - 1}
                    onClick={() => {
                      const target = ids[index + 1];
                      if (target) move(id, section, target, true, true);
                    }}
                  >
                    <ArrowDown size={13} />
                  </IconButton>
                </div>
              );
            })}
            <MenuRow
              role="menuitem"
              leading={<Check size={15} />}
              onClick={() => closeMore()}
            >
              完成
            </MenuRow>
          </div>
        )}
      </Popover>
      <span className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </span>
      {drag.preview && (
        <div
          className="nav-drag-preview"
          style={{ left: drag.preview.x, top: drag.preview.y }}
          aria-hidden="true"
        >
          {itemById.get(drag.draggingId!)?.icon}
          {drag.preview.label}
        </div>
      )}
      {dropOnMore && <span className="visually-hidden">松开以移至更多</span>}
    </>
  );
}
