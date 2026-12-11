import { useId, useRef, useState, type ReactNode } from "react";
import { History, MessageCircle, MoreHorizontal, Pencil } from "lucide-react";
import { SideChatHistory } from "./SideChatHistory";
import {
  Badge,
  IconButton,
  MenuRow,
  Popover,
  Subbar,
  useWorkspaceRail,
  WorkspaceSideRail,
} from "./ui";

export function SideChatPaneShell({
  hostId,
  parentId,
  currentId,
  title,
  draft,
  active = true,
  canManage,
  busy,
  connected,
  onRename,
  onOpenHistory,
  children,
}: {
  hostId: string;
  parentId?: string;
  currentId?: string;
  title: string;
  draft?: boolean;
  active?: boolean;
  canManage: boolean;
  busy: boolean;
  connected: boolean;
  onRename: () => void;
  onOpenHistory: (id: string, title?: string, customTitle?: boolean) => void;
  children?: ReactNode;
}) {
  const workspaceRef = useRef<HTMLDivElement>(null);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const railId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const rail = useWorkspaceRail(workspaceRef, {
    defaultWideOpen: false,
    active,
  });

  return (
    <div
      className="side-chat-workspace"
      ref={workspaceRef}
      data-layout={rail.isNarrow ? "narrow" : "wide"}
    >
      <Subbar className="side-chat-subbar">
        <div className="side-chat-subbar-current">
          <MessageCircle
            size={14}
            className="side-chat-subbar-icon"
            aria-hidden="true"
          />
          <span className="side-chat-subbar-title" title={title}>
            {title}
          </span>
          {draft && <Badge className="side-chat-subbar-badge">草稿</Badge>}
        </div>
        {canManage && parentId && (
          <div className="side-chat-subbar-actions">
            <IconButton
              ref={menuTrigger}
              size="sm"
              active={menuOpen}
              label="侧边聊天操作"
              title="侧边聊天操作"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              disabled={busy}
              onClick={() => setMenuOpen((value) => !value)}
            >
              <MoreHorizontal size={15.5} aria-hidden="true" />
            </IconButton>
            <IconButton
              size="sm"
              active={rail.open}
              label="历史"
              title={rail.open ? "收起历史记录" : "展开历史记录"}
              aria-pressed={rail.open}
              aria-expanded={rail.open}
              aria-controls={railId}
              onClick={rail.toggle}
            >
              <History size={15} aria-hidden="true" />
            </IconButton>
          </div>
        )}
      </Subbar>
      {menuOpen && (
        <Popover
          open
          anchorRef={menuTrigger}
          align="end"
          minWidth={184}
          role="menu"
          label="侧边聊天操作"
          className="session-context-menu"
          onContextMenu={(event) => event.preventDefault()}
          onClose={(restoreFocus = true) => {
            setMenuOpen(false);
            if (restoreFocus) menuTrigger.current?.focus();
          }}
        >
          <MenuRow
            role="menuitem"
            disabled={busy || (!draft && !connected)}
            leading={<Pencil size={15} />}
            onClick={() => {
              setMenuOpen(false);
              onRename();
            }}
          >
            重命名
          </MenuRow>
        </Popover>
      )}
      <div className="side-chat-body">
        <div className="side-chat-main">{children}</div>
        {canManage && parentId && (
          <WorkspaceSideRail
            id={railId}
            label="历史记录"
            title="历史记录"
            className="side-chat-history-rail"
            open={rail.open}
            narrow={rail.isNarrow}
            onClose={() => rail.setOpen(false)}
          >
            {rail.open && (
              <SideChatHistory
                key={JSON.stringify(["side-chat-history", hostId, parentId])}
                hostId={hostId}
                parentId={parentId}
                currentId={currentId}
                onOpen={(id, tabTitle, customTitle) => {
                  rail.setOpen(false);
                  onOpenHistory(id, tabTitle, customTitle);
                }}
              />
            )}
          </WorkspaceSideRail>
        )}
      </div>
    </div>
  );
}
