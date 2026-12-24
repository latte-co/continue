import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { CanvasCamera } from "./designCanvasCamera";

const INITIAL_CAMERA: CanvasCamera = { x: 36, y: 36, scale: 1 };
const SETTLE_DELAY_MS = 120;

type CameraUpdate = (previous: CanvasCamera) => CanvasCamera;
type PanCleanup = (notify: boolean) => void;

/**
 * Keeps high-frequency camera manipulation outside React's render path.
 * The committed state is synced when a gesture settles so lower-frequency
 * consumers such as resize math still receive the final scale.
 */
export function useDesignCanvasCamera() {
  const viewportRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const readoutRef = useRef<HTMLSpanElement>(null);
  const cameraRef = useRef<CanvasCamera>(INITIAL_CAMERA);
  const frameRef = useRef<number | null>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const panStateRef = useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const panCleanupRef = useRef<PanCleanup | null>(null);
  const [camera, setCameraState] = useState(INITIAL_CAMERA);
  const [panning, setPanning] = useState(false);

  const paint = useCallback(() => {
    const current = cameraRef.current;
    if (stageRef.current) {
      stageRef.current.style.transform = `translate3d(${current.x}px, ${current.y}px, 0) scale(${current.scale})`;
    }
    if (viewportRef.current) {
      const offsetX = ((current.x % 20) + 20) % 20;
      const offsetY = ((current.y % 20) + 20) % 20;
      viewportRef.current.style.backgroundPosition = `${offsetX}px ${offsetY}px`;
    }
    if (readoutRef.current) {
      readoutRef.current.textContent = `${Math.round(current.scale * 100)}%`;
    }
  }, []);

  const cancelFrame = useCallback(() => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
  }, []);

  const cancelSettle = useCallback(() => {
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
  }, []);

  const flushPaint = useCallback(() => {
    cancelFrame();
    paint();
  }, [cancelFrame, paint]);

  const publish = useCallback(() => {
    settleTimerRef.current = null;
    setCameraState(cameraRef.current);
  }, []);

  const scheduleFrame = useCallback(() => {
    if (frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      paint();
    });
  }, [paint]);

  const updateCamera = useCallback(
    (update: CameraUpdate, settle = true) => {
      const previous = cameraRef.current;
      const next = update(previous);
      if (next === previous) return;
      cameraRef.current = next;
      scheduleFrame();
      if (!settle) return;
      cancelSettle();
      settleTimerRef.current = setTimeout(publish, SETTLE_DELAY_MS);
    },
    [cancelSettle, publish, scheduleFrame],
  );

  const setCamera = useCallback<Dispatch<SetStateAction<CanvasCamera>>>(
    (action) => {
      cancelSettle();
      cancelFrame();
      const next =
        typeof action === "function" ? action(cameraRef.current) : action;
      cameraRef.current = next;
      paint();
      setCameraState(next);
    },
    [cancelFrame, cancelSettle, paint],
  );

  const beginPan = useCallback(
    (event: {
      clientX: number;
      clientY: number;
      preventDefault: () => void;
    }) => {
      event.preventDefault();
      panCleanupRef.current?.(false);
      cancelSettle();
      panStateRef.current = {
        startX: event.clientX,
        startY: event.clientY,
        originX: cameraRef.current.x,
        originY: cameraRef.current.y,
      };
      setPanning(true);

      const onMove = (moveEvent: PointerEvent) => {
        const state = panStateRef.current;
        if (!state) return;
        updateCamera(
          (previous) => ({
            ...previous,
            x: state.originX + moveEvent.clientX - state.startX,
            y: state.originY + moveEvent.clientY - state.startY,
          }),
          false,
        );
      };
      const cleanup = (notify: boolean) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        window.removeEventListener("blur", finish);
        if (panCleanupRef.current === cleanup) panCleanupRef.current = null;
        panStateRef.current = null;
        flushPaint();
        if (notify) {
          setPanning(false);
          setCameraState(cameraRef.current);
        }
      };
      const finish = () => cleanup(true);

      panCleanupRef.current = cleanup;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      window.addEventListener("blur", finish);
    },
    [cancelSettle, flushPaint, updateCamera],
  );

  useLayoutEffect(() => {
    paint();
  });

  useEffect(
    () => () => {
      cancelFrame();
      cancelSettle();
      panCleanupRef.current?.(false);
    },
    [cancelFrame, cancelSettle],
  );

  return {
    camera,
    viewportRef,
    stageRef,
    readoutRef,
    panning,
    setCamera,
    updateCamera,
    beginPan,
  };
}
