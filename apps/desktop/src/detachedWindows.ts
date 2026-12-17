import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";
import type { CanvasTaskPayload } from "./designSystemDoc";
import type { Draft } from "./drafts";
import type { Project, Session } from "./protocol";
import type { WorkspaceTab } from "./workspaceState";

export function hasTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window &&
    Boolean(
      (
        window as unknown as {
          __TAURI_INTERNALS__?: {
            invoke?: unknown;
            transformCallback?: unknown;
          };
        }
      ).__TAURI_INTERNALS__?.transformCallback,
    )
  );
}

export function subscribeTauriEvent<T>(
  event: string,
  handler: (payload: T) => void,
): () => void {
  if (!hasTauriRuntime()) return () => {};
  let disposed = false;
  let unlistenFn: (() => void) | null = null;
  void listen<T>(event, (ev) => {
    if (!disposed) handler(ev.payload);
  })
    .then((unlisten) => {
      if (disposed) unlisten();
      else unlistenFn = unlisten;
    })
    .catch(() => undefined);
  return () => {
    disposed = true;
    unlistenFn?.();
  };
}

export const DETACHED_WINDOWS_CHANGED_EVENT =
  "continue:detached-windows-changed";
export const DETACHED_TAB_UPDATED_EVENT = "continue:detached-tab-updated";
export const DETACHED_TAB_CLOSE_REQUESTED_EVENT =
  "continue:detached-tab-close-requested";
export const DOCK_TASK_EVENT = "continue:dock-task";
export const DOCK_TAB_EVENT = "continue:dock-tab";
export const PARENT_ACTION_EVENT = "continue:detached-parent-action";

const DETACHED_LABEL_PATTERN =
  /^detached-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isDetachedWindowLabel(
  value: string | null | undefined,
): value is string {
  return typeof value === "string" && DETACHED_LABEL_PATTERN.test(value);
}

export function readDetachedWindowLabelFromLocation(
  search: string = typeof window !== "undefined" ? window.location.search : "",
): string | null {
  try {
    const raw = new URLSearchParams(search).get("detached");
    return isDetachedWindowLabel(raw) ? raw : null;
  } catch {
    return null;
  }
}

export type DetachedKind = "task" | "tab";

export interface DetachedTaskInitPayload {
  kind: "task";
  hostId: string;
  hostName: string;
  projectId: string;
  project?: Project;
  sessionId: string;
  title: string;
  initialDraft?: Draft;
  sideDrafts?: Record<string, Draft>;
}

export interface DetachedTabInitPayload {
  kind: "tab";
  workspaceId: string;
  hostId: string;
  hostName: string;
  project?: Project;
  sessionId?: string;
  session?: Session;
  tabId: string;
  tabKind: WorkspaceTab["kind"];
  tabTitle: string;
  tab: WorkspaceTab;
  initialSideDraft?: Draft;
}

export type DetachedWindowPayload =
  DetachedTaskInitPayload | DetachedTabInitPayload;

export interface DetachedWindowSummary {
  label: string;
  kind: DetachedKind;
  hostId: string;
  projectId?: string | null;
  sessionId?: string | null;
  workspaceId?: string | null;
  tabId?: string | null;
  tabKind?: string | null;
  title: string;
}

export interface DetachedWindowBoundsHint {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface OpenDetachedWindowResult {
  label: string;
  reused: boolean;
  windows: DetachedWindowSummary[];
}

export type DockBackRequest =
  | {
      kind: "task";
      hostId: string;
      projectId: string;
      sessionId: string;
      draft?: Draft;
      sideDrafts?: Record<string, Draft>;
    }
  | {
      kind: "tab";
      workspaceId: string;
      hostId: string;
      projectId?: string;
      sessionId?: string;
      tab: WorkspaceTab;
      sideDraft?: Draft;
    };

export type DetachedParentActionKind =
  | { type: "quoteToMain"; quote: string }
  | { type: "stageCanvasTask"; task: string | CanvasTaskPayload }
  | { type: "openProjectFile"; path: string }
  | {
      type: "openWorkspaceResource";
      kind: "files" | "diff";
      path?: string;
      file?: string;
      markdownPreview?: boolean;
    }
  | { type: "openSubagents"; taskId?: string }
  | { type: "openDesignCanvas"; title: string; path: string }
  | {
      type: "openHtmlPreview";
      path: string;
      source: "project" | "local";
    };

export interface DetachedParentActionPayload {
  workspaceId: string;
  hostId: string;
  projectId?: string;
  sessionId?: string;
  action: DetachedParentActionKind;
  focusParent?: boolean;
}

let currentWindows: DetachedWindowSummary[] = [];
const storeListeners = new Set<() => void>();
const initPromiseByLabel = new Map<
  string,
  Promise<DetachedWindowPayload | null>
>();
let initialized = false;

function publishDetachedWindows(next: DetachedWindowSummary[]) {
  if (
    currentWindows.length === next.length &&
    currentWindows.every(
      (item, idx) =>
        item.label === next[idx].label &&
        item.kind === next[idx].kind &&
        item.hostId === next[idx].hostId &&
        item.sessionId === next[idx].sessionId &&
        item.workspaceId === next[idx].workspaceId &&
        item.tabId === next[idx].tabId &&
        item.title === next[idx].title,
    )
  ) {
    return;
  }
  currentWindows = next;
  storeListeners.forEach((listener) => listener());
}

function ensureDetachedWindowsSubscription() {
  if (initialized || !hasTauriRuntime()) return;
  initialized = true;
  subscribeTauriEvent<DetachedWindowSummary[]>(
    DETACHED_WINDOWS_CHANGED_EVENT,
    (payload) => {
      if (Array.isArray(payload)) {
        publishDetachedWindows(payload);
      }
    },
  );
  void invoke<DetachedWindowSummary[]>("list_detached_windows")
    .then((list) => {
      if (Array.isArray(list)) {
        publishDetachedWindows(list);
      }
    })
    .catch(() => undefined);
}

export function resetDetachedWindowsStoreForTests(
  initial: DetachedWindowSummary[] = [],
) {
  initialized = false;
  initPromiseByLabel.clear();
  currentWindows = initial;
  storeListeners.forEach((listener) => listener());
}

export function useDetachedWindows(): DetachedWindowSummary[] {
  return useSyncExternalStore(
    (listener) => {
      ensureDetachedWindowsSubscription();
      storeListeners.add(listener);
      return () => {
        storeListeners.delete(listener);
      };
    },
    () => currentWindows,
  );
}

export function findDetachedTaskWindow(
  windows: readonly DetachedWindowSummary[],
  hostId: string,
  sessionId: string | undefined,
): DetachedWindowSummary | undefined {
  if (!sessionId) return undefined;
  return windows.find(
    (item) =>
      item.kind === "task" &&
      item.hostId === hostId &&
      item.sessionId === sessionId,
  );
}

export function findDetachedTabWindow(
  windows: readonly DetachedWindowSummary[],
  workspaceId: string,
  tabId: string,
): DetachedWindowSummary | undefined {
  return windows.find(
    (item) =>
      item.kind === "tab" &&
      item.workspaceId === workspaceId &&
      item.tabId === tabId,
  );
}

export async function openDetachedWindow(
  payload: DetachedWindowPayload,
  bounds?: DetachedWindowBoundsHint,
): Promise<OpenDetachedWindowResult> {
  if (!hasTauriRuntime()) {
    throw new Error("独立窗口仅在桌面应用内可用");
  }
  const result = await invoke<OpenDetachedWindowResult>(
    "open_detached_window",
    {
      payload,
      ...(bounds ? { bounds } : {}),
    },
  );
  if (Array.isArray(result?.windows)) {
    publishDetachedWindows(result.windows);
  }
  return result;
}

export async function fetchDetachedWindowInit(
  label: string,
): Promise<DetachedWindowPayload | null> {
  if (!hasTauriRuntime()) return null;
  const cached = initPromiseByLabel.get(label);
  if (cached) return cached;
  const pending = invoke<DetachedWindowPayload | null>("detached_window_init", {
    label,
  }).catch((cause) => {
    initPromiseByLabel.delete(label);
    throw cause;
  });
  initPromiseByLabel.set(label, pending);
  return pending;
}

export async function focusDetachedWindow(label: string): Promise<boolean> {
  if (!hasTauriRuntime()) return false;
  return invoke<boolean>("focus_detached_window", { label });
}

export async function updateDetachedWindowMeta(options: {
  title?: string;
  tabId?: string;
  tab?: WorkspaceTab;
}): Promise<void> {
  if (!hasTauriRuntime()) return;
  await invoke("update_detached_window_meta", options);
}

export async function dockDetachedWindow(
  request: DockBackRequest,
): Promise<void> {
  if (!hasTauriRuntime()) return;
  await invoke("dock_detached_window", { request });
}

export async function dispatchDetachedParentAction(
  payload: DetachedParentActionPayload,
): Promise<void> {
  if (!hasTauriRuntime()) return;
  await invoke("dispatch_detached_parent_action", { payload });
}

export async function confirmDetachedWindowClose(): Promise<void> {
  if (!hasTauriRuntime()) return;
  await invoke("confirm_detached_window_close");
}
