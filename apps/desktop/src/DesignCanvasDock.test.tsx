// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesignCanvasDock } from "./DesignCanvasDock";

afterEach(cleanup);

function renderDock() {
  const onModeChange = vi.fn();
  const onToggleDrawer = vi.fn();
  const onZoomOut = vi.fn();
  const onZoomIn = vi.fn();
  const onFit = vi.fn();
  const onStageTask = vi.fn();
  const view = render(
    <DesignCanvasDock
      mode="interact"
      onModeChange={onModeChange}
      multiBoard
      activeDrawer="none"
      onToggleDrawer={onToggleDrawer}
      designDocPath="DESIGN.md"
      cameraScale={0.86}
      onZoomOut={onZoomOut}
      onZoomIn={onZoomIn}
      onFit={onFit}
      pendingTaskCount={0}
      canDispatch
      onStageTask={onStageTask}
    />,
  );
  return {
    ...view,
    callbacks: {
      onModeChange,
      onToggleDrawer,
      onZoomOut,
      onZoomIn,
      onFit,
      onStageTask,
    },
  };
}

describe("DesignCanvasDock", () => {
  it("keeps accessible names and reveals operation hints on hover and keyboard focus", async () => {
    renderDock();
    const interact = screen.getByRole("radio", { name: "交互" });
    const annotate = screen.getByRole("radio", { name: "标注" });
    expect(screen.getByRole("radio", { name: "平移" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "DESIGN.md" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "缩小画布" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "放大画布" })).toBeTruthy();
    expect(screen.getByText("86%")).toBeTruthy();

    fireEvent.pointerOver(interact, { pointerType: "mouse" });
    expect(
      await screen.findByText("交互", {
        selector: ".design-dock-tooltip > span",
      }),
    ).toBeTruthy();
    expect(document.querySelector(".design-dock-tooltip")).not.toBeNull();

    fireEvent.pointerOut(interact, { relatedTarget: document.body });
    expect(document.querySelector(".design-dock-tooltip")).toBeNull();

    fireEvent.focus(annotate);
    expect(
      await screen.findByText("标注", {
        selector: ".design-dock-tooltip > span",
      }),
    ).toBeTruthy();
    fireEvent.blur(annotate, { relatedTarget: document.body });
    expect(document.querySelector(".design-dock-tooltip")).toBeNull();
  });

  it("shows the linked DESIGN.md path and wires mode, drawer, and zoom actions", () => {
    const { callbacks } = renderDock();

    const docButton = screen.getByRole("button", { name: "DESIGN.md" });
    const descriptionId = docButton.getAttribute("aria-describedby");
    expect(descriptionId).toBeTruthy();
    expect(document.getElementById(descriptionId!)?.textContent).toContain(
      "DESIGN.md",
    );

    fireEvent.pointerOver(docButton, {
      pointerType: "mouse",
    });
    expect(
      document.querySelector(".design-dock-tooltip-detail")?.textContent,
    ).toBe("DESIGN.md");

    fireEvent.click(screen.getByRole("radio", { name: "标注" }));
    expect(callbacks.onModeChange).toHaveBeenCalledWith("annotate");
    fireEvent.click(screen.getByRole("button", { name: "标注任务清单" }));
    expect(callbacks.onToggleDrawer).toHaveBeenCalledWith("annotations");
    fireEvent.click(screen.getByRole("button", { name: "缩小画布" }));
    expect(callbacks.onZoomOut).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "放大画布" }));
    expect(callbacks.onZoomIn).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("86%"));
    expect(callbacks.onFit).toHaveBeenCalledTimes(1);
  });

  it("does not show a hover hint for touch input or the pending-send action", () => {
    render(
      <DesignCanvasDock
        mode="interact"
        onModeChange={vi.fn()}
        multiBoard={false}
        activeDrawer="none"
        onToggleDrawer={vi.fn()}
        cameraScale={1}
        onZoomOut={vi.fn()}
        onZoomIn={vi.fn()}
        onFit={vi.fn()}
        pendingTaskCount={2}
        canDispatch
        onStageTask={vi.fn()}
      />,
    );

    fireEvent.pointerOver(screen.getByRole("radio", { name: "交互" }), {
      pointerType: "touch",
    });
    expect(document.querySelector(".design-dock-tooltip")).toBeNull();
    expect(
      screen
        .getByRole("button", { name: "DESIGN.md" })
        .hasAttribute("aria-describedby"),
    ).toBe(false);
    expect(screen.getByRole("button", { name: "发送到对话 (2)" })).toBeTruthy();
  });
});
