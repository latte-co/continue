import { useCallback, useState } from "react";
import { request } from "./api";
import { LIVE_POLL_MS, usePollingSnapshot } from "./usePollingSnapshot";
import type { Event, Subagent } from "./protocol";
const empty = { tasks: [] as Subagent[], truncated: false };

export interface SubagentsState {
  connectionVersion?: number;
  serverId?: string;
  tasks: Subagent[];
  loading: boolean;
  error: string;
  truncated: boolean;
  reload?: () => void;
}
export function useSubagents(
  hostId: string,
  sessionId: string | undefined,
  connected: boolean,
  events: Event[],
  connectionVersion = 0,
  visible = false,
  serverId?: string,
): SubagentsState {
  const [reloadVersion, setReloadVersion] = useState(0);
  const reload = () => setReloadVersion((value) => value + 1);
  const scope = JSON.stringify([hostId, sessionId]);
  const revision = events
    .filter((e) => e.session_id === sessionId && e.event.kind === "subagent")
    .at(-1)?.seq;
  const read = useCallback(async () => {
    const byId = new Map<string, Subagent>();
    let offset: number | undefined;
    let truncated = false;
    for (;;) {
      const response = await request(
        hostId,
        offset === undefined
          ? { method: "subagents", session_id: sessionId! }
          : { method: "subagents", session_id: sessionId!, offset },
      );
      if (response.kind !== "subagents")
        throw new Error("此 Server 不支持子智能体列表，请更新 Server");
      for (const item of response.tasks) {
        byId.set(item.id, item);
      }
      truncated = response.truncated;
      const nextOffset = response.next_offset;
      if (
        nextOffset === null ||
        nextOffset === undefined ||
        nextOffset <= (offset ?? 0) ||
        response.tasks.length === 0
      ) {
        break;
      }
      offset = nextOffset;
    }
    const isActive = (item: Subagent) =>
      item.status === "running" || item.status === "paused" ? 1 : 0;
    const tasks = [...byId.values()].sort(
      (a, b) => isActive(b) - isActive(a) || b.updated_at - a.updated_at,
    );
    return { tasks, truncated };
  }, [hostId, sessionId]);
  const snapshot = usePollingSnapshot(
    scope,
    !!sessionId && connected,
    read,
    empty,
    JSON.stringify([revision, reloadVersion]),
    visible ? LIVE_POLL_MS : 0,
    connectionVersion,
  );
  const state = {
    ...snapshot.data,
    loading: snapshot.loading,
    error: snapshot.error,
  };
  return {
    ...state,
    connectionVersion,
    serverId,
    reload,
    tasks:
      connected && snapshot.confirmed
        ? state.tasks
        : state.tasks.map((task) =>
            ["running", "paused"].includes(task.status)
              ? { ...task, status: "unknown" as const }
              : task,
          ),
  };
}
