import { describe, expect, it } from "vitest";
import {
  wheelZoomFactor,
  zoomCanvasAt,
  type CanvasCamera,
} from "./designCanvasCamera";

const initialCamera: CanvasCamera = { x: 80, y: 40, scale: 1 };

describe("zoomCanvasAt", () => {
  it("keeps the canvas point under the pointer stationary", () => {
    const worldX = (300 - initialCamera.x) / initialCamera.scale;
    const worldY = (200 - initialCamera.y) / initialCamera.scale;
    const next = zoomCanvasAt(initialCamera, 1.25, 300, 200);

    expect(next.scale).toBeCloseTo(1.25);
    expect(worldX).toBeCloseTo((300 - next.x) / next.scale);
    expect(worldY).toBeCloseTo((200 - next.y) / next.scale);
  });

  it("zooms out around the same anchor", () => {
    const worldX = (120 - initialCamera.x) / initialCamera.scale;
    const worldY = (160 - initialCamera.y) / initialCamera.scale;
    const next = zoomCanvasAt(initialCamera, 0.8, 120, 160);

    expect(next.scale).toBeCloseTo(0.8);
    expect(worldX).toBeCloseTo((120 - next.x) / next.scale);
    expect(worldY).toBeCloseTo((160 - next.y) / next.scale);
  });

  it("clamps scale and keeps the camera stable at either boundary", () => {
    const atMaximum = { ...initialCamera, scale: 3 };
    expect(zoomCanvasAt(atMaximum, 2, 200, 100)).toBe(atMaximum);

    const atMinimum = { ...initialCamera, scale: 0.25 };
    expect(zoomCanvasAt(atMinimum, 0.5, 200, 100)).toBe(atMinimum);
  });
});

describe("wheelZoomFactor", () => {
  it("uses a smooth exponential factor for pixel wheel and trackpad input", () => {
    expect(wheelZoomFactor(-100, 0, 600)).toBeGreaterThan(1);
    expect(wheelZoomFactor(100, 0, 600)).toBeLessThan(1);
    expect(wheelZoomFactor(0, 0, 600)).toBe(1);
  });

  it("normalizes line and page scrolling to pixel-like deltas", () => {
    expect(wheelZoomFactor(-3, 1, 600)).toBe(wheelZoomFactor(-48, 0, 600));
    expect(wheelZoomFactor(-1, 2, 600)).toBe(wheelZoomFactor(-600, 0, 600));
  });

  it("ignores invalid deltas", () => {
    expect(wheelZoomFactor(Number.NaN, 0, 600)).toBe(1);
    expect(wheelZoomFactor(Number.POSITIVE_INFINITY, 0, 600)).toBe(1);
  });
});
