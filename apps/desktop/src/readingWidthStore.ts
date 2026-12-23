import { useSyncExternalStore } from "react";
import {
  legacyStorageKey,
  readStorageItem,
  writeStorageItem,
} from "./storageMigration";

export type ReadingWidth = "default" | "wide" | "full";

export const READING_WIDTH_KEY = "continue.reading-width.v1";

export const READING_WIDTH_OPTIONS: ReadonlyArray<{
  value: ReadingWidth;
  label: string;
  widthPx: number;
  description: string;
}> = [
  { value: "default", label: "默认", widthPx: 760, description: "760px" },
  { value: "wide", label: "较宽", widthPx: 960, description: "960px" },
  { value: "full", label: "全宽", widthPx: 1200, description: "上限 1200px" },
];

const VALID_WIDTHS = new Set<string>(
  READING_WIDTH_OPTIONS.map((item) => item.value),
);

const DEFAULT_READING_WIDTH: ReadingWidth = "default";

const listeners = new Set<() => void>();
let fallbackWidth: ReadingWidth | null = null;

export function isReadingWidth(raw: unknown): raw is ReadingWidth {
  return typeof raw === "string" && VALID_WIDTHS.has(raw);
}

export function readingWidthLabel(value: ReadingWidth): string {
  return (
    READING_WIDTH_OPTIONS.find((item) => item.value === value)?.label ?? "默认"
  );
}

function notify() {
  listeners.forEach((listener) => listener());
}

export function readReadingWidth(): ReadingWidth {
  if (fallbackWidth !== null) {
    return fallbackWidth;
  }
  try {
    const raw = readStorageItem(READING_WIDTH_KEY);
    return isReadingWidth(raw) ? raw : DEFAULT_READING_WIDTH;
  } catch {
    return DEFAULT_READING_WIDTH;
  }
}

export function saveReadingWidth(next: ReadingWidth): string {
  const normalized: ReadingWidth = isReadingWidth(next)
    ? next
    : DEFAULT_READING_WIDTH;
  fallbackWidth = normalized;
  try {
    writeStorageItem(READING_WIDTH_KEY, normalized);
    fallbackWidth = null;
    notify();
    return "";
  } catch {
    notify();
    return "阅读宽度已应用，但无法保存到本机。重启后可能丢失。";
  }
}

export function resetReadingWidthFallback(): void {
  fallbackWidth = null;
}

export function useReadingWidth(): ReadingWidth {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    const onStorage = (event: StorageEvent) => {
      if (
        event.key === null ||
        event.key === READING_WIDTH_KEY ||
        event.key === legacyStorageKey(READING_WIDTH_KEY)
      ) {
        fallbackWidth = null;
        listener();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      listeners.delete(listener);
      window.removeEventListener("storage", onStorage);
    };
  }, readReadingWidth);
}
