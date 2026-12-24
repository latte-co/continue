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

export function isDraftNonEmpty(draft: Draft): boolean {
  return Boolean(
    draft.text.trim() ||
    draft.skillCreator ||
    (draft.quotes && draft.quotes.length > 0) ||
    (draft.annotations && draft.annotations.length > 0) ||
    draft.canvasTask ||
    (draft.canvasTasksByScope &&
      Object.keys(draft.canvasTasksByScope).length > 0) ||
    draft.references.entries.length > 0,
  );
}

/** App-lifetime memory only. Never write prompts, attachment paths or secrets to storage. */
export class DraftStore {
  private drafts = new Map<string, Draft>();
  private versions = new WeakMap<Draft, object>();
  private listeners = new Set<() => void>();
  private frozenKeys = new Set<string>();
  private deferredClears = new Map<string, Set<Draft>>();
  get = (key: string): Draft => this.drafts.get(key) ?? empty;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  freeze(key: string) {
    this.frozenKeys.add(key);
  }
  isFrozen(key: string) {
    return this.frozenKeys.has(key);
  }
  unfreeze(key: string) {
    if (!this.frozenKeys.delete(key)) return;
    const pending = this.deferredClears.get(key);
    this.deferredClears.delete(key);
    for (const submitted of pending ?? []) this.clear(key, submitted);
  }
  clearAfterAdmission(key: string, submitted: Draft): boolean {
    if (!this.isCurrent(key, submitted)) return false;
    if (!this.frozenKeys.has(key)) return this.clear(key, submitted);
    const pending = this.deferredClears.get(key) ?? new Set<Draft>();
    pending.add(submitted);
    this.deferredClears.set(key, pending);
    return true;
  }
  update(key: string, patch: Partial<Draft>) {
    if (this.frozenKeys.has(key)) return;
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
    if (this.frozenKeys.has(key) || this.drafts.has(key)) return;
    this.drafts.set(key, draft);
    this.listeners.forEach((listener) => listener());
  }
  canReceiveHandoff(
    key: string,
    incoming: Draft,
  ): { ok: true } | { ok: false; reason: string } {
    const existing = this.drafts.get(key);
    if (!existing || !isDraftNonEmpty(existing)) {
      return { ok: true };
    }
    if (
      existing === incoming ||
      JSON.stringify(existing) === JSON.stringify(incoming)
    ) {
      return { ok: true };
    }
    return {
      ok: false,
      reason:
        "目标窗口中该对话已存在另一份未发送草稿，为避免覆盖已取消归位；请先处理目标窗口草稿后再试",
    };
  }
  receiveHandoff(
    key: string,
    incoming: Draft,
  ): { ok: true; draft: Draft } | { ok: false; reason: string } {
    const check = this.canReceiveHandoff(key, incoming);
    if (!check.ok) return check;
    const adopted: Draft = {
      ...incoming,
      references: incoming.references ?? { scope: "", entries: [] },
    };
    this.versions.set(adopted, adopted);
    this.drafts.set(key, adopted);
    this.listeners.forEach((listener) => listener());
    if (this.drafts.get(key) !== adopted) {
      return { ok: false, reason: "目标窗口保存草稿失败，请稍后重试" };
    }
    return { ok: true, draft: adopted };
  }
  isCurrent(key: string, submitted: Draft) {
    const current = this.get(key);
    return (
      (this.versions.get(current) ?? current) ===
      (this.versions.get(submitted) ?? submitted)
    );
  }
  clear(key: string, submitted: Draft): boolean {
    if (this.frozenKeys.has(key) || !this.isCurrent(key, submitted))
      return false;
    this.drafts.delete(key);
    this.listeners.forEach((listener) => listener());
    return true;
  }
}
export function useDraft(store: DraftStore, key: string) {
  return useSyncExternalStore(store.subscribe, () => store.get(key));
}
