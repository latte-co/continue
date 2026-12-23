// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDesignCanvasCamera } from "./useDesignCanvasCamera";

let frameId = 0;
let frames = new Map<number, FrameRequestCallback>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("PointerEvent", MouseEvent);
  frameId = 0;
  frames = new Map();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = ++frameId;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames.delete(id);
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function flushFrames() {
  const pending = [...frames.values()];
  frames.clear();
  for (const callback of pending) callback(0);
}

function mountCamera() {
  const viewport = document.createElement("div");
  const stage = document.createElement("div");
  const readout = document.createElement("span");
  const hook = renderHook(() => useDesignCanvasCamera());
  hook.result.current.viewportRef.current = viewport;
  hook.result.current.stageRef.current = stage;
  hook.result.current.readoutRef.current = readout;
  return { ...hook, viewport, stage, readout };
}

describe("useDesignCanvasCamera", () => {
  it("paints wheel updates in animation frames and commits state after they settle", () => {
    const { result, stage, readout } = mountCamera();

    act(() => {
      result.current.updateCamera((camera) => ({
        ...camera,
        x: 120,
        scale: 1.25,
      }));
    });
    expect(stage.style.transform).toBe("");
    expect(result.current.camera.x).toBe(36);

    act(flushFrames);
    expect(stage.style.transform).toContain("translate3d(120px, 36px, 0)");
    expect(stage.style.transform).toContain("scale(1.25)");
    expect(readout.textContent).toBe("125%");
    expect(result.current.camera.x).toBe(36);

    act(() => vi.advanceTimersByTime(119));
    expect(result.current.camera.x).toBe(36);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current.camera.x).toBe(120);
  });

  it("keeps pointer moves out of React state until the pan ends", () => {
    const { result, stage } = mountCamera();
    const preventDefault = vi.fn();

    act(() => {
      result.current.beginPan({
        clientX: 50,
        clientY: 60,
        preventDefault,
      });
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(result.current.panning).toBe(true);

    act(() => {
      window.dispatchEvent(
        new PointerEvent("pointermove", { clientX: 90, clientY: 100 }),
      );
      flushFrames();
    });
    expect(stage.style.transform).toContain("translate3d(76px, 76px, 0)");
    expect(result.current.camera.x).toBe(36);

    act(() => {
      window.dispatchEvent(new PointerEvent("pointerup"));
    });
    expect(result.current.panning).toBe(false);
    expect(result.current.camera.x).toBe(76);
    expect(result.current.camera.y).toBe(76);
  });
});
