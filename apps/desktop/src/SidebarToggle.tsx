import { PanelLeft } from "lucide-react";
import { IconButton } from "./ui";

/** Shared sidebar expand/collapse trigger pinned beside macOS traffic lights in both states. */
export function SidebarToggle({
  open = false,
  toggle,
}: {
  open?: boolean;
  toggle: () => void;
}) {
  const label = open ? "收起侧栏" : "展开侧栏";
  return (
    <IconButton
      size="sm"
      className="panel-toggle"
      data-sidebar-toggle={open ? "" : undefined}
      data-sidebar-trigger={!open ? "" : undefined}
      title={label}
      label={label}
      aria-expanded={open}
      aria-controls="project-sidebar"
      onClick={() => {
        const hadFocus =
          document.activeElement instanceof HTMLElement &&
          (document.activeElement.hasAttribute("data-sidebar-toggle") ||
            document.activeElement.hasAttribute("data-sidebar-trigger"));
        toggle();
        if (hadFocus) {
          requestAnimationFrame(() => {
            document
              .querySelector<HTMLButtonElement>(
                open ? "[data-sidebar-trigger]" : "[data-sidebar-toggle]",
              )
              ?.focus();
          });
        }
      }}
    >
      <PanelLeft size={15.5} />
    </IconButton>
  );
}
