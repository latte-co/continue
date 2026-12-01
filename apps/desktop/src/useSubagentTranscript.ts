import { useCallback, useEffect, useRef, useState } from "react";
import { message, request } from "./api";
import {
  subagentTranscriptCache,
  type SubagentTranscriptSnapshot,
} from "./subagentTranscriptCache";
import { LIVE_POLL_MS, usePollingSnapshot } from "./usePollingSnapshot";

const empty: SubagentTranscriptSnapshot = {
  events: [],
  prompt: null,
  incomplete: false,
  readingMore: false,
  page: 0,
};

const activeReaderTokens = new Map<string, number>();
let nextReaderToken = 0;

export function useSubagentTranscript(
  hostId: string,
  sessionId: string | undefined,
  taskId: string | undefined,
  active: boolean,
  running: boolean,
  revision?: number,
  connectionVersion = 0,
  serverId?: string,
) {
  const scope = JSON.stringify([hostId, sessionId, taskId]);
  const [reloadVersion, setReloadVersion] = useState(0);
  const latest = useRef({ running, revision, serverId, connectionVersion });
  latest.current = { running, revision, serverId, connectionVersion };

  const cached =
    sessionId && taskId
      ? subagentTranscriptCache.get(hostId, sessionId, taskId, serverId)
      : undefined;
  const enabled = active && !!sessionId && !!taskId;
  const alreadySettled =
    !running &&
    !!cached?.settledCompleted &&
    cached.settledRevision === revision &&
    cached.connectionVersion === connectionVersion &&
    reloadVersion === 0;
  const shouldFetch = enabled && !alreadySettled;

  // Fence stale in-flight reads across scope, visibility, and connection changes.
  const readerState = useRef({
    scope,
    connectionVersion,
    token: 0,
    alive: false,
  });

  useEffect(() => {
    if (!shouldFetch) {
      readerState.current.alive = false;
      return;
    }
    const token = ++nextReaderToken;
    const current = {
      scope,
      connectionVersion,
      token,
      alive: true,
    };
    readerState.current = current;
    activeReaderTokens.set(scope, token);
    return () => {
      current.alive = false;
      if (activeReaderTokens.get(scope) === token) {
        activeReaderTokens.delete(scope);
      }
    };
  }, [scope, connectionVersion, shouldFetch]);

  const read = useCallback(async () => {
    const token = readerState.current.token;
    const startedWhileStopped = !latest.current.running;
    const startedRevision = latest.current.revision;
    const startedServerId = latest.current.serverId;
    const startedConnectionVersion = latest.current.connectionVersion;
    try {
      const existing = subagentTranscriptCache.get(
        hostId,
        sessionId!,
        taskId!,
        startedServerId,
      );
      const after = existing?.after ?? null;
      const source = existing?.source ?? null;
      const response = await request(hostId, {
        method: "subagent_history",
        session_id: sessionId!,
        task_id: taskId!,
        after,
        source,
      });
      if (response.kind !== "subagent_history")
        throw new Error("此 Server 不支持完整子智能体记录，请更新 Server");
      if (
        !readerState.current.alive ||
        readerState.current.token !== token ||
        activeReaderTokens.get(scope) !== token
      ) {
        return (
          subagentTranscriptCache.get(
            hostId,
            sessionId!,
            taskId!,
            latest.current.serverId,
          )?.snapshot ?? empty
        );
      }
      if (
        response.has_more &&
        (response.after === null ||
          (response.after === after && response.source === source))
      )
        throw new Error("子智能体记录分页未前进，请重试");
      const readingMore = response.has_more || response.source_has_more;
      const settledCompleted =
        startedWhileStopped &&
        !latest.current.running &&
        !readingMore &&
        !response.incomplete;
      return subagentTranscriptCache.applyPage({
        hostId,
        sessionId: sessionId!,
        taskId: taskId!,
        serverId: startedServerId,
        connectionVersion: startedConnectionVersion,
        response,
        settledCompleted,
        settledRevision: startedRevision,
      });
    } catch (cause) {
      if (message(cause).includes("unknown variant `subagent_history`"))
        throw new Error("此 Server 不支持完整子智能体记录，请更新 Server");
      throw cause;
    }
  }, [hostId, sessionId, taskId, scope]);

  const initial = cached?.snapshot ?? empty;
  const state = usePollingSnapshot(
    scope,
    shouldFetch,
    read,
    initial,
    JSON.stringify([revision, running, reloadVersion]),
    running ? LIVE_POLL_MS : 0,
    connectionVersion,
  );
  const data =
    cached && cached.snapshot.page >= state.data.page
      ? cached.snapshot
      : state.data;

  // Continue bounded pages while visible, including after task completion.
  // The snapshot hook serializes refreshes and fences unmounted/old connections.
  useEffect(() => {
    if (enabled && data.readingMore && !state.error)
      setReloadVersion((v) => v + 1);
  }, [enabled, data.page, data.readingMore, state.error]);

  return {
    ...data,
    loading: state.loading,
    error: state.error,
    reload: () => setReloadVersion((v) => v + 1),
  };
}
