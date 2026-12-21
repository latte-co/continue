// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InlineRefMenu, type InlineRefMenuItem } from "./InlineRefMenu";

afterEach(() => cleanup());

describe("InlineRefMenu submenu behavior", () => {
  it("opens submenu on hover or click, supports keyboard ArrowRight/ArrowLeft/Escape navigation, and executes leaf actions", () => {
    const openFile = vi.fn();
    const openDefault = vi.fn();
    const openCursor = vi.fn();
    const reveal = vi.fn();
    const close = vi.fn();

    const items: InlineRefMenuItem[] = [
      { key: "open", label: "打开文件", run: openFile },
      {
        key: "open-with",
        label: "打开方式",
        children: [
          { key: "default", label: "默认应用", run: openDefault },
          { key: "sep", separator: true },
          { key: "cursor", label: "Cursor", run: openCursor },
        ],
      },
      { key: "sep-root", separator: true },
      { key: "reveal", label: "在 Finder 中显示", run: reveal },
    ];

    render(
      <InlineRefMenu
        point={{ x: 100, y: 100 }}
        label="文件操作：demo.ts"
        items={items}
        close={close}
      />,
    );

    const openBtn = screen.getByRole("menuitem", { name: "打开文件" });
    const triggerBtn = screen.getByRole("menuitem", { name: "打开方式" });
    expect(document.activeElement).toBe(openBtn);
    expect(triggerBtn.getAttribute("aria-haspopup")).toBe("menu");
    expect(triggerBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menu", { name: "打开方式" })).toBeNull();

    // Navigate down to "打开方式" and open submenu via ArrowRight.
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(document.activeElement).toBe(triggerBtn);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(triggerBtn.getAttribute("aria-expanded")).toBe("true");

    const submenu = screen.getByRole("menu", { name: "打开方式" });
    const defaultItem = screen.getByRole("menuitem", { name: "默认应用" });
    const cursorItem = screen.getByRole("menuitem", { name: "Cursor" });
    expect(submenu.contains(defaultItem)).toBe(true);
    expect(document.activeElement).toBe(defaultItem);

    // ArrowDown moves within the submenu; ArrowLeft closes only the submenu and restores focus.
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(document.activeElement).toBe(cursorItem);
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.queryByRole("menu", { name: "打开方式" })).toBeNull();
    expect(document.activeElement).toBe(triggerBtn);
    expect(close).not.toHaveBeenCalled();

    // Re-open via ArrowRight, then Escape inside submenu closes only the submenu first.
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByRole("menu", { name: "打开方式" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "打开方式" })).toBeNull();
    expect(document.activeElement).toBe(triggerBtn);
    expect(close).not.toHaveBeenCalled();

    // Hovering opens the submenu and clicking a leaf action closes the menu and runs the callback.
    fireEvent.mouseEnter(triggerBtn);
    expect(screen.getByRole("menu", { name: "打开方式" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Cursor" }));
    expect(openCursor).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes an open submenu when hovering over another root menu item", () => {
    const close = vi.fn();
    const items: InlineRefMenuItem[] = [
      {
        key: "open-with",
        label: "打开方式",
        children: [{ key: "default", label: "默认应用", run: vi.fn() }],
      },
      { key: "reveal", label: "在 Finder 中显示", run: vi.fn() },
    ];

    render(
      <InlineRefMenu
        point={{ x: 80, y: 80 }}
        label="文件操作"
        items={items}
        close={close}
      />,
    );

    fireEvent.mouseEnter(screen.getByRole("menuitem", { name: "打开方式" }));
    expect(screen.getByRole("menu", { name: "打开方式" })).toBeTruthy();

    fireEvent.mouseEnter(
      screen.getByRole("menuitem", { name: "在 Finder 中显示" }),
    );
    expect(screen.queryByRole("menu", { name: "打开方式" })).toBeNull();
    expect(close).not.toHaveBeenCalled();
  });
});
