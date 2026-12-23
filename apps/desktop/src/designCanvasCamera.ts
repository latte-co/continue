export const DESIGN_CANVAS_MIN_SCALE = 0.25;
export const DESIGN_CANVAS_MAX_SCALE = 3;

export interface CanvasCamera {
  x: number;
  y: number;
  scale: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Convert DOM wheel units to the pixel deltas used by the zoom curve. */
export function wheelZoomFactor(
  deltaY: number,
  deltaMode: number,
  viewportHeight: number,
): number {
  if (!Number.isFinite(deltaY)) return 1;
  const lineHeight = 16;
  const pageHeight =
    Number.isFinite(viewportHeight) && viewportHeight > 0
      ? viewportHeight
      : 600;
  const pixelDelta =
    deltaMode === 1
      ? deltaY * lineHeight
      : deltaMode === 2
        ? deltaY * pageHeight
        : deltaY;
  const boundedDelta = clamp(pixelDelta, -160, 160);
  return Math.exp(-boundedDelta * 0.0022);
}

export function zoomCanvasAt(
  camera: CanvasCamera,
  factor: number,
  anchorX: number,
  anchorY: number,
): CanvasCamera {
  if (!Number.isFinite(factor) || factor <= 0) return camera;
  const nextScale = clamp(
    Number((camera.scale * factor).toFixed(3)),
    DESIGN_CANVAS_MIN_SCALE,
    DESIGN_CANVAS_MAX_SCALE,
  );
  if (nextScale === camera.scale) return camera;
  const ratio = nextScale / camera.scale;
  return {
    scale: nextScale,
    x: anchorX - (anchorX - camera.x) * ratio,
    y: anchorY - (anchorY - camera.y) * ratio,
  };
}
