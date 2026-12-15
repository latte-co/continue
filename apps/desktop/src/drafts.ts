import { useSyncExternalStore } from "react";
import type { ComposerReference } from "./pasteAttachments";
import type { Annotation } from "./annotations";
import {
  canvasTaskMatchesScope,
  type CanvasTaskPayload,
} from "./designSystemDoc";

export interface Draft {
  text: string;
  skillCreator?: boolean;
  quotes?: string[];
  annotations?: Annotation[];
  canvasTask?: CanvasTaskPayload;
  /** Per-`(hostId, projectId)` scoped canvas tasks for shared `"new-task"` drafts. */
  canvasTasksByScope?: Readonly<Record<string, CanvasTaskPayload>>;
  references: { scope: string; entries: ComposerReference[] };
}

export function canvasDraftScopeKey(
  hostId: string,
  projectId?: string,
): string {
  return JSON.stringify([hostId, projectId ?? ""]);
}

export function readScopedCanvasTask(
  draft: Draft,
  hostId: string,
  projectId?: string,
): CanvasTaskPayload | undefined {
  const scopeKey = canvasDraftScopeKey(hostId, projectId);
  const fromMap = draft.canvasTasksByScope?.[scopeKey];
  if (fromMap && canvasTaskMatchesScope(fromMap, hostId, projectId)) {
    return fromMap;
  }
  if (
    draft.canvasTask &&
    canvasTaskMatchesScope(draft.canvasTask, hostId, projectId)
  ) {
    return draft.canvasTask;
  }
  return undefined;
}

export function patchScopedCanvasTask(
  draft: Draft,
  hostId: string,
  projectId: string | undefined,
  nextTask: CanvasTaskPayload | undefined,
  scopedByProject: boolean,
): Partial<Draft> {
  if (!scopedByProject) {
    return { canvasTask: nextTask };
  }
  const scopeKey = canvasDraftScopeKey(hostId, projectId);
  const nextMap: Record<string, CanvasTaskPayload> = {
    ...(draft.canvasTasksByScope ?? {}),
  };
  // Migrate any legacy unmapped `draft.canvasTask` into its own owning scope bucket
  // so switching projects never loses project A's staged task when project B writes.
  if (draft.canvasTask) {
    const legacyKey = canvasDraftScopeKey(
      draft.canvasTask.hostId ?? hostId,
      draft.canvasTask.projectId ?? projectId,
    );
    if (!nextMap[legacyKey]) {
      nextMap[legacyKey] = draft.canvasTask;
    }
  }
  if (nextTask) {
    nextMap[scopeKey] = nextTask;
  } else {
    delete nextMap[scopeKey];
  }
  return {
    canvasTask: undefined,
    canvasTasksByScope: Object.keys(nextMap).length > 0 ? nextMap : undefined,
  };
}
const empty: Draft = { text: "", references: { scope: "", entries: [] } };
/** App-lifetime memory only. Never write prompts, attachment paths or secrets to storage. */
export class DraftStore {
  private drafts = new Map<string, Draft>();
  private versions = new WeakMap<Draft, object>();
  private listeners = new Set<() => void>();
  get = (key: string): Draft => this.drafts.get(key) ?? empty;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  update(key: string, patch: Partial<Draft>) {
    const previous = this.get(key);
    const next = { ...previous, ...patch };
    const sameReferences =
      previous.references.entries.length === next.references.entries.length &&
      next.references.entries.every(
        (entry, index) => entry === previous.references.entries[index],
      ) &&
      (next.references.scope === previous.references.scope ||
        (!next.references.entries.length &&
          (!previous.references.scope || !next.references.scope)));
    // Empty-reference scope alignment and duplicate input events do not edit the
    // submitted content. Real edits get a new version, including delete/retype.
    const sameContent =
      previous.text === next.text &&
      previous.skillCreator === next.skillCreator &&
      previous.quotes === next.quotes &&
      previous.annotations === next.annotations &&
      previous.canvasTask === next.canvasTask &&
      previous.canvasTasksByScope === next.canvasTasksByScope &&
      sameReferences;
    this.versions.set(
      next,
      sameContent ? (this.versions.get(previous) ?? previous) : next,
    );
    this.drafts.set(key, next);
    this.listeners.forEach((listener) => listener());
  }
  adopt(key: string, draft: Draft) {
    if (this.drafts.has(key)) return;
    this.drafts.set(key, draft);
    this.listeners.forEach((listener) => listener());
  }
  isCurrent(key: string, submitted: Draft) {
    const current = this.get(key);
    return (
      (this.versions.get(current) ?? current) ===
      (this.versions.get(submitted) ?? submitted)
    );
  }
  clear(key: string, submitted: Draft) {
    if (!this.isCurrent(key, submitted)) return;
    this.drafts.delete(key);
    this.listeners.forEach((listener) => listener());
  }
}
export function useDraft(store: DraftStore, key: string) {
  return useSyncExternalStore(store.subscribe, () => store.get(key));
}
