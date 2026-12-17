import type { EventTarget } from "@tauri-apps/api/event";

export const DETACHED_WINDOW_LABEL_PATTERN =
  /^detached-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function currentWorkbenchWebviewLabel(): string {
  if (typeof window !== "undefined") {
    const metaLabel = (
      window as unknown as {
        __TAURI_INTERNALS__?: {
          metadata?: {
            currentWebview?: { label?: unknown };
          };
        };
      }
    ).__TAURI_INTERNALS__?.metadata?.currentWebview?.label;
    if (
      typeof metaLabel === "string" &&
      (metaLabel === "main" || DETACHED_WINDOW_LABEL_PATTERN.test(metaLabel))
    ) {
      return metaLabel;
    }
    try {
      const fromQuery = new URLSearchParams(window.location.search).get(
        "detached",
      );
      if (fromQuery && DETACHED_WINDOW_LABEL_PATTERN.test(fromQuery)) {
        return fromQuery;
      }
    } catch {
      /* Ignore malformed query strings. */
    }
  }
  return "main";
}

export function currentWebviewEventTarget(): EventTarget {
  return {
    kind: "Webview",
    label: currentWorkbenchWebviewLabel(),
  };
}
