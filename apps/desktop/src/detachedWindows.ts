import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";
import type { Host } from "./api";
import type { CanvasTaskPayload } from "./designSystemDoc";
import type { Draft } from "./drafts";
import type { Effort, Project, Request, Session } from "./protocol";
import {
  DETACHED_WINDOW_LABEL_PATTERN,
  currentWebviewEventTarget,
} from "./tauriEventTarget";
import type { WorkspaceTab } from "./workspaceState";
import type { AdmissionTransfer, SendAdmissionState } from "./sendAdmission";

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
  void listen<T>(
    event,
    (ev) => {
      if (!disposed) handler(ev.payload);
    },
    { target: currentWebviewEventTarget() },
  )
    .then((unlisten) => {
      if (disposed) void Promise.resolve(unlisten()).catch(() => undefined);
      else unlistenFn = unlisten;
    })
    .catch(() => undefined);
  return () => {
    disposed = true;
    if (unlistenFn) {
      void Promise.resolve(unlistenFn()).catch(() => undefined);
    }
  };
}

export const DETACHED_WINDOWS_CHANGED_EVENT =
  "continue:detached-windows-changed";
export const DETACHED_HANDOFF_ACKED_EVENT = "continue:detached-handoff-acked";
export const DETACHED_WORKSPACE_REBOUND_EVENT =
  "continue:detached-workspace-rebound";
export const DETACHED_WORKSPACE_CONTEXT_UPDATED_EVENT =
  "continue:detached-workspace-context-updated";
export const DETACHED_TAB_UPDATED_EVENT = "continue:detached-tab-updated";
export const DETACHED_TAB_CLOSE_REQUESTED_EVENT =
  "continue:detached-tab-close-requested";
export const DOCK_TASK_EVENT = "continue:dock-task";
export const DOCK_TAB_EVENT = "continue:dock-tab";
export const PARENT_ACTION_EVENT = "continue:detached-parent-action";

export function isDetachedWindowLabel(
  value: string | null | undefined,
): value is string {
  return typeof value === "string" && DETACHED_WINDOW_LABEL_PATTERN.test(value);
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

interface PendingSendEvidence {
  id: string;
  generation?: number;
  admission?: SendAdmissionState;
  /** False for direct/preserved-draft sends, whose acceptance must not clear the editor. */
  clearDraftOnAdmission?: boolean;
  /** False when the submitted draft had already been edited before handoff. */
  retryable?: boolean;
}

export interface PendingSendSnapshot extends PendingSendEvidence {
  text?: string;
  text_ref?: number;
  model: string | null;
  effort: Effort | null;
  permission_mode: string | null;
}

export interface PendingSendEvidenceSnapshot extends PendingSendEvidence {
  text?: never;
  text_ref?: never;
  model?: never;
  effort?: never;
  permission_mode?: never;
  retryable: false;
}

export type PendingSendTransfer = AdmissionTransfer<
  PendingSendSnapshot | PendingSendEvidenceSnapshot
>;

export type SideAdmissionSnapshot = Extract<Request, { method: "send" }>;
export interface SideAdmissionHandoffEntry {
  id?: string;
  generation?: number;
  request?: SideAdmissionSnapshot;
  admission?: SendAdmissionState;
  clearDraftOnAdmission: boolean;
  retryable: boolean;
}
export type SideAdmissionTransfer = AdmissionTransfer<
  SideAdmissionSnapshot | SideAdmissionHandoffEntry
>;

export interface DetachedTaskInitPayload {
  kind: "task";
  handoffId?: string | null;
  hostId: string;
  hostName: string;
  host?: Host;
  projectId: string;
  project?: Project;
  sessionId: string;
  session?: Session;
  title: string;
  initialDraft?: Draft;
  sideDrafts?: Record<string, Draft>;
  pendingSend?: PendingSendTransfer;
  sideAdmissions?: Record<string, SideAdmissionTransfer>;
}

export interface DetachedTabInitPayload {
  kind: "tab";
  handoffId?: string | null;
  workspaceId: string;
  hostId: string;
  hostName: string;
  host?: Host;
  tabHost?: Host;
  parentProjectId?: string;
  project?: Project;
  sessionId?: string;
  session?: Session;
  tabId: string;
  tabKind: WorkspaceTab["kind"];
  tabTitle: string;
  tab: WorkspaceTab;
  initialSideDraft?: Draft;
  initialSideAdmission?: SideAdmissionTransfer;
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
  handoffId?: string | null;
  windows: DetachedWindowSummary[];
}

export interface DetachedHandoffAckPayload {
  handoffId: string;
  label: string;
}

export interface DetachedWorkspaceReboundPayload {
  oldWorkspaceId: string;
  workspaceId: string;
  hostId: string;
  parentProjectId?: string;
  project?: Project;
  sessionId: string;
  session: Session;
}

export interface DetachedWorkspaceContextPayload {
  workspaceId: string;
  hostId: string;
  hostName: string;
  host?: Host;
  parentProjectId?: string;
  project?: Project;
}

export interface DetachedCloseRequestPayload {
  seq: number;
}

export type DockBackRequest =
  | {
      kind: "task";
      hostId: string;
      projectId: string;
      sessionId: string;
      draft?: Draft;
      sideDrafts?: Record<string, Draft>;
      pendingSend?: PendingSendTransfer;
      sideAdmissions?: Record<string, SideAdmissionTransfer>;
    }
  | {
      kind: "tab";
      workspaceId: string;
      hostId: string;
      projectId?: string;
      sessionId?: string;
      tab: WorkspaceTab;
      sideDraft?: Draft;
      sideAdmission?: SideAdmissionTransfer;
    };

export interface DockEventEnvelope {
  dockId: string;
  request: DockBackRequest;
}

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
    }
  | { type: "openBrowser"; url: string }
  | {
      type: "openSession";
      hostId: string;
      projectId?: string;
      sessionId: string;
    }
  | {
      type: "openSideChat";
      sideId: string;
      title?: string;
      customTitle?: boolean;
    }
  | {
      type: "openScheduleDetail";
      hostId: string;
      taskId: string;
    };

export interface DetachedParentActionPayload {
  workspaceId: string;
  hostId: string;
  projectId?: string;
  sessionId?: string;
  tabHostId?: string;
  tabProjectId?: string;
  action: DetachedParentActionKind;
  focusParent?: boolean;
  awaitAck?: boolean;
  ackId?: string;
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
        item.projectId === next[idx].projectId &&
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

export async function ackDetachedWindowInit(
  handoffId?: string | null,
): Promise<void> {
  if (!hasTauriRuntime()) return;
  await invoke("ack_detached_window_init", {
    handoffId: handoffId ?? null,
  });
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

export async function rebindDetachedWorkspace(
  payload: DetachedWorkspaceReboundPayload,
): Promise<void> {
  if (!hasTauriRuntime()) return;
  await invoke("rebind_detached_workspace", { payload });
}

export async function updateDetachedWorkspaceContext(
  payload: DetachedWorkspaceContextPayload,
): Promise<void> {
  if (!hasTauriRuntime()) return;
  await invoke("update_detached_workspace_context", { payload });
}

export async function dockDetachedWindow(
  request: DockBackRequest,
): Promise<void> {
  if (!hasTauriRuntime()) return;
  await invoke("dock_detached_window", { request });
}

export async function ackDockDetachedWindow(
  dockId: string,
  error?: string | null,
): Promise<void> {
  if (!hasTauriRuntime()) return;
  await invoke("ack_dock_detached_window", {
    dockId,
    error: error ?? null,
  });
}

export async function dispatchDetachedParentAction(
  payload: DetachedParentActionPayload,
): Promise<void> {
  if (!hasTauriRuntime()) {
    if (payload.awaitAck) {
      throw new Error("当前运行环境不支持跨窗口确认，请稍后重试");
    }
    return;
  }
  await invoke("dispatch_detached_parent_action", { payload });
}

export async function ackDetachedParentAction(
  ackId: string,
  error?: string | null,
): Promise<void> {
  if (!hasTauriRuntime()) return;
  await invoke("ack_detached_parent_action", {
    ackId,
    error: error ?? null,
  });
}

export async function ackDetachedCloseHandling(seq: number): Promise<void> {
  if (!hasTauriRuntime()) return;
  await invoke("ack_detached_close_handling", { seq });
}

export async function cancelDetachedWindowClose(): Promise<void> {
  if (!hasTauriRuntime()) return;
  await invoke("cancel_detached_window_close");
}

export async function confirmDetachedWindowClose(): Promise<void> {
  if (!hasTauriRuntime()) return;
  await invoke("confirm_detached_window_close");
}
