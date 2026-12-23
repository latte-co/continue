// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { Boxes, Clock, Layers } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarNavigation, type SidebarNavigationItem } from "./SidebarNav";
import { readNavigation, sidebarNavigationKey } from "./sidebarNavigation";

const onOpen = vi.fn();
const items: SidebarNavigationItem[] = [
  { id: "context", label: "上下文", icon: <Layers size={16} />, onOpen },
  { id: "skills", label: "技能", icon: <Boxes size={16} />, onOpen },
  {
    id: "schedules",
    label: "定时任务",
    icon: <Clock size={16} />,
    onOpen,
    signal: <span data-testid="schedule-signal">2</span>,
  },
];

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.stubGlobal("PointerEvent", MouseEvent);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function renderNavigation() {
  return render(<SidebarNavigation items={items} />);
}

function primary() {
  return screen.getByRole("group", { name: "主导航" });
}

function primaryLabels() {
  return within(primary())
    .getAllByRole("button")
    .map((button) => button.getAttribute("data-nav-id"));
}

function openManagement() {
  fireEvent.click(screen.getByRole("button", { name: "更多" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "管理导航" }));
  expect(screen.getByRole("button", { name: "将上下文移至更多" })).toBe(
    document.activeElement,
  );
}

describe("SidebarNavigation", () => {
  it("preserves default primary order and opens the same destinations", () => {
    renderNavigation();
    expect(primaryLabels()).toEqual(["context", "skills", "schedules"]);
    fireEvent.click(screen.getByRole("button", { name: "技能" }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "更多" })).toBeTruthy();
  });

  it("moves an entry into More and back with explicit management controls", () => {
    const view = renderNavigation();
    openManagement();
    const moveSkills = screen.getByRole("button", { name: "将技能移至更多" });
    fireEvent.click(moveSkills);
    expect(primaryLabels()).toEqual(["context", "schedules"]);
    expect(screen.getByRole("button", { name: "将技能移至主菜单" })).toBe(
      document.activeElement,
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "完成" }));
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    const menu = screen.getByRole("menu", { name: "更多导航" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "技能" }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();

    openManagement();
    fireEvent.click(screen.getByRole("button", { name: "将技能移至主菜单" }));
    expect(primaryLabels()).toEqual(["context", "schedules", "skills"]);
    view.unmount();
    renderNavigation();
    expect(readNavigation().more).not.toContain("skills");
  });

  it("persists the customized order and restores it after remount", () => {
    const view = renderNavigation();
    openManagement();
    fireEvent.click(screen.getByRole("button", { name: "将上下文移至更多" }));
    fireEvent.click(screen.getByRole("button", { name: "上移定时任务" }));
    expect(primaryLabels()).toEqual(["schedules", "skills"]);
    const saved = JSON.parse(localStorage.getItem(sidebarNavigationKey)!);
    expect(saved).toEqual({
      primary: ["schedules", "skills"],
      more: ["context"],
    });
    view.unmount();
    renderNavigation();
    expect(primaryLabels()).toEqual(["schedules", "skills"]);
    expect(screen.queryByRole("button", { name: "上下文" })).toBeNull();
  });

  it("retains active state and status signals for hidden entries and marks More current", () => {
    render(
      <SidebarNavigation
        items={items.map((item) =>
          item.id === "schedules" ? { ...item, active: true } : item,
        )}
      />,
    );
    expect(screen.getByRole("button", { name: /定时任务\s*2/ })).toBeTruthy();
    openManagement();
    fireEvent.click(screen.getByRole("button", { name: "将定时任务移至更多" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "完成" }));
    expect(
      screen.getByRole("button", { name: "更多" }).getAttribute("aria-current"),
    ).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    const schedules = screen.getByRole("menuitem", { name: /定时任务/ });
    expect(within(schedules).getByTestId("schedule-signal")).toBeTruthy();
    expect(schedules.getAttribute("aria-current")).toBe("page");
  });

  it("supports Option-arrow reordering without activating the page", () => {
    renderNavigation();
    const skills = screen.getByRole("button", { name: "技能" });
    skills.focus();
    fireEvent.keyDown(skills, { key: "ArrowUp", altKey: true });
    expect(primaryLabels()).toEqual(["skills", "context", "schedules"]);
    expect(document.activeElement).toBe(skills);
    expect(onOpen).not.toHaveBeenCalled();
  });
});

describe("pointer navigation dragging", () => {
  function mockRow(id: string, top: number) {
    const row = document.querySelector<HTMLElement>(
      `button[data-nav-id="${id}"]`,
    )!;
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 220,
      top,
      bottom: top + 34,
      width: 220,
      height: 34,
    } as DOMRect);
    vi.spyOn(row.parentElement!, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 220,
      top,
      bottom: top + 34,
      width: 220,
      height: 34,
    } as DOMRect);
    return row;
  }

  it("reorders primary rows by insertion and suppresses the drag click", () => {
    renderNavigation();
    const context = mockRow("context", 50);
    mockRow("skills", 84);
    mockRow("schedules", 118);
    fireEvent.pointerDown(context, {
      button: 0,
      pointerId: 1,
      clientX: 40,
      clientY: 60,
    });
    fireEvent.pointerMove(window, {
      buttons: 1,
      pointerId: 1,
      clientX: 40,
      clientY: 110,
    });
    expect(document.querySelector(".nav-drag-preview")?.textContent).toBe(
      "上下文",
    );
    fireEvent.pointerUp(window, {
      pointerId: 1,
      clientX: 40,
      clientY: 110,
    });
    fireEvent.click(context);
    expect(primaryLabels()).toEqual(["skills", "context", "schedules"]);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("drops a primary row on More and does not activate it", () => {
    renderNavigation();
    const context = mockRow("context", 50);
    const more = screen.getByRole("button", { name: "更多" });
    vi.spyOn(more, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 220,
      top: 186,
      bottom: 220,
      width: 220,
      height: 34,
    } as DOMRect);
    fireEvent.pointerDown(context, {
      button: 0,
      pointerId: 2,
      clientX: 40,
      clientY: 60,
    });
    fireEvent.pointerMove(window, {
      buttons: 1,
      pointerId: 2,
      clientX: 40,
      clientY: 200,
    });
    fireEvent.pointerUp(window, {
      pointerId: 2,
      clientX: 40,
      clientY: 200,
    });
    fireEvent.click(context);
    expect(primaryLabels()).toEqual(["skills", "schedules"]);
    expect(onOpen).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(more);
  });

  it("drags an entry from More back into the primary list", () => {
    localStorage.setItem(
      sidebarNavigationKey,
      JSON.stringify({ primary: ["context", "schedules"], more: ["skills"] }),
    );
    renderNavigation();
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    const skills = mockRow("skills", 260);
    mockRow("context", 50);
    mockRow("schedules", 84);
    fireEvent.pointerDown(skills, {
      button: 0,
      pointerId: 4,
      clientX: 40,
      clientY: 270,
    });
    fireEvent.pointerMove(window, {
      buttons: 1,
      pointerId: 4,
      clientX: 40,
      clientY: 95,
    });
    fireEvent.pointerUp(window, {
      pointerId: 4,
      clientX: 40,
      clientY: 95,
    });
    expect(primaryLabels()).toEqual(["context", "skills", "schedules"]);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("cancels with the first Escape when dragging from an open More Popover", () => {
    localStorage.setItem(
      sidebarNavigationKey,
      JSON.stringify({ primary: ["context", "schedules"], more: ["skills"] }),
    );
    renderNavigation();
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    const skills = mockRow("skills", 260);
    mockRow("context", 50);
    mockRow("schedules", 84);
    fireEvent.pointerDown(skills, {
      button: 0,
      pointerId: 5,
      clientX: 40,
      clientY: 270,
    });
    fireEvent.pointerMove(window, {
      buttons: 1,
      pointerId: 5,
      clientX: 40,
      clientY: 95,
    });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".nav-drag-preview")).toBeNull();
    fireEvent.pointerMove(window, {
      buttons: 1,
      pointerId: 5,
      clientX: 40,
      clientY: 110,
    });
    fireEvent.pointerUp(window, { pointerId: 5, clientX: 40, clientY: 110 });
    expect(primaryLabels()).toEqual(["context", "schedules"]);
    expect(readNavigation().more).toEqual(["skills"]);
    expect(document.querySelector(".nav-drag-preview")).toBeNull();
  });

  it("cancels on Escape without moving the entry", () => {
    renderNavigation();
    const context = mockRow("context", 50);
    fireEvent.pointerDown(context, {
      button: 0,
      pointerId: 3,
      clientX: 40,
      clientY: 60,
    });
    fireEvent.pointerMove(window, {
      buttons: 1,
      pointerId: 3,
      clientX: 40,
      clientY: 110,
    });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(primaryLabels()).toEqual(["context", "skills", "schedules"]);
    expect(document.querySelector(".nav-drag-preview")).toBeNull();
  });
});
