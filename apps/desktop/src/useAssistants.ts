import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { message, request, type Host } from "./api";
import type {
  AssistantConfigInput,
  AssistantDetailPayload,
  AssistantStatus,
  AssistantSummary,
  ChangeAttributionState,
  ManagedTaskRecord,
  Session,
  StewardshipMode,
} from "./protocol";
import type { SignalKind } from "./ui";

export const ASSISTANTS_UPDATED_EVENT = "continue:assistants-updated";

export interface HostedAssistantSummary extends AssistantSummary {
  hostId: string;
  hostName: string;
  hostIsRemote: boolean;
}

export function emitAssistantsUpdated(hostId?: string) {
  window.dispatchEvent(
    new CustomEvent(ASSISTANTS_UPDATED_EVENT, { detail: { hostId } }),
  );
}

export type AssistantSidebarSignal =
  | { kind: "signal"; status: SignalKind; label: string }
  | { kind: "unread"; label: string }
  | null;

/**
 * Resolve at most one trailing status signal for an Assistant sidebar row in strict
 * priority order: waiting > failed > unknown > running > background > unread > silence.
 */
export function resolveAssistantSignal(
  assistant: AssistantSummary,
  hostConnected: boolean,
): AssistantSidebarSignal {
  if (
    assistant.status === "waiting_decision" ||
    assistant.status === "awaiting_credentials" ||
    assistant.waiting_decision_count > 0
  ) {
    return {
      kind: "signal",
      status: "waiting",
      label:
        assistant.status === "awaiting_credentials"
          ? "等待桌面凭据连接"
          : "等待用户确认计划",
    };
  }
  if (
    assistant.status === "lease_error" ||
    assistant.lease_state === "auth_failed" ||
    assistant.invalidated_project_ids.length > 0
  ) {
    return {
      kind: "signal",
      status: "failed",
      label:
        assistant.invalidated_project_ids.length > 0
          ? "授权项目路径已变更，需重新确认"
          : (assistant.pause_reason ?? "模型凭据异常"),
    };
  }
  if (!hostConnected) {
    return {
      kind: "signal",
      status: "unknown",
      label: "主机连接已断开，远端状态待确认",
    };
  }
  if (assistant.status === "waking") {
    return {
      kind: "signal",
      status: "running",
      label: "助理正在思考与协调",
    };
  }
  if (
    assistant.status === "armed_idle" &&
    (assistant.running_task_count > 0 || assistant.queued_task_count > 0)
  ) {
    const activeTotal =
      assistant.running_task_count + assistant.queued_task_count;
    return {
      kind: "signal",
      status: "background",
      label: `${activeTotal} 个托管任务执行中`,
    };
  }
  if (assistant.unread) {
    return {
      kind: "unread",
      label: "有未读的助理进展",
    };
  }
  return null;
}

export function assistantStatusLabel(status: AssistantStatus): string {
  switch (status) {
    case "armed_idle":
      return "值守待命";
    case "waking":
      return "思考中";
    case "waiting_decision":
      return "待确认";
    case "awaiting_credentials":
      return "等待凭据";
    case "paused":
      return "已暂停";
    case "lease_error":
      return "凭据异常";
  }
}

export function assistantStatusBadgeTone(
  status: AssistantStatus,
): "neutral" | "brand" | "success" | "warning" | "danger" {
  switch (status) {
    case "waking":
      return "brand";
    case "waiting_decision":
    case "awaiting_credentials":
      return "warning";
    case "armed_idle":
      return "success";
    case "paused":
      return "neutral";
    case "lease_error":
      return "danger";
  }
}

export function attributionStateLabel(
  state: ChangeAttributionState,
): string | null {
  switch (state) {
    case "isolated_root":
    case "pending":
      return null;
    case "external_workdir":
      return "外部工作目录变更（快照未覆盖，需人工核验）";
    case "shared_or_incomplete":
      return "共享目录存在并发修改（需人工核验变更归属）";
  }
}

export function managedTaskStatusLabel(
  status: ManagedTaskRecord["status"],
): string {
  switch (status) {
    case "queued":
      return "排队等待项目锁";
    case "running":
      return "执行中";
    case "waiting_approval":
      return "等待工具审批";
    case "reviewing":
      return "待助理汇总";
    case "accepted":
      return "已完成";
    case "escalated":
      return "需人工介入";
    case "failed":
      return "执行失败";
    case "stopped":
      return "已停止";
  }
}

export function managedTaskSignalKind(
  status: ManagedTaskRecord["status"],
): SignalKind {
  switch (status) {
    case "running":
      return "running";
    case "queued":
    case "reviewing":
      return "background";
    case "waiting_approval":
    case "escalated":
      return "waiting";
    case "accepted":
      return "idle";
    case "failed":
      return "failed";
    case "stopped":
      return "idle";
  }
}

export interface UseAssistantsOptions {
  hosts: Host[];
  isHostConnected?: (id: string) => boolean;
  hostSupportsAssistants?: (id: string) => boolean;
  hostConnectionVersions?: Record<string, number>;
  enabled?: boolean;
}

export function useAssistants({
  hosts,
  isHostConnected,
  hostSupportsAssistants,
  hostConnectionVersions,
  enabled = true,
}: UseAssistantsOptions) {
  const [assistantsByHost, setAssistantsByHost] = useState<
    Record<string, AssistantSummary[]>
  >({});
  const [loadingByHost, setLoadingByHost] = useState<Record<string, boolean>>(
    {},
  );
  const [errorsByHost, setErrorsByHost] = useState<Record<string, string>>({});
  const reqGen = useRef<Map<string, number>>(new Map());

  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const isHostConnectedRef = useRef(isHostConnected);
  isHostConnectedRef.current = isHostConnected;
  const hostSupportsRef = useRef(hostSupportsAssistants);
  hostSupportsRef.current = hostSupportsAssistants;

  const refreshHost = useCallback(async (hostId: string) => {
    if (
      !isHostConnectedRef.current?.(hostId) ||
      !hostSupportsRef.current?.(hostId)
    ) {
      return;
    }
    const gen = (reqGen.current.get(hostId) ?? 0) + 1;
    reqGen.current.set(hostId, gen);
    setLoadingByHost((old) => ({ ...old, [hostId]: true }));
    try {
      const resp = await request(hostId, { method: "list_assistants" });
      if (reqGen.current.get(hostId) !== gen) return;
      if (resp.kind === "assistants") {
        setAssistantsByHost((old) => ({ ...old, [hostId]: resp.assistants }));
        setErrorsByHost((old) => ({ ...old, [hostId]: "" }));
      }
    } catch (err) {
      if (reqGen.current.get(hostId) !== gen) return;
      setErrorsByHost((old) => ({ ...old, [hostId]: message(err) }));
    } finally {
      if (reqGen.current.get(hostId) === gen) {
        setLoadingByHost((old) => ({ ...old, [hostId]: false }));
      }
    }
  }, []);

  const refreshAll = useCallback(async () => {
    const targets = hostsRef.current
      .filter(
        (h) =>
          isHostConnectedRef.current?.(h.id) && hostSupportsRef.current?.(h.id),
      )
      .map((h) => h.id);
    await Promise.all(targets.map((id) => refreshHost(id)));
  }, [refreshHost]);

  const connectedAssistantSignature = hosts
    .map((h) =>
      isHostConnected?.(h.id) && hostSupportsAssistants?.(h.id)
        ? `${h.id}:${hostConnectionVersions?.[h.id] ?? 0}`
        : "",
    )
    .filter(Boolean)
    .join("|");

  useEffect(() => {
    if (!enabled) return;
    void refreshAll();
  }, [enabled, connectedAssistantSignature, refreshAll]);

  useEffect(() => {
    if (!enabled) return;
    const onUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ hostId?: string }>).detail;
      if (detail?.hostId) {
        void refreshHost(detail.hostId);
      } else {
        void refreshAll();
      }
    };
    window.addEventListener(ASSISTANTS_UPDATED_EVENT, onUpdated);
    return () =>
      window.removeEventListener(ASSISTANTS_UPDATED_EVENT, onUpdated);
  }, [enabled, refreshHost, refreshAll]);

  const allAssistants = useMemo<HostedAssistantSummary[]>(() => {
    const rows: HostedAssistantSummary[] = [];
    for (const host of hosts) {
      const list = assistantsByHost[host.id] ?? [];
      for (const assistant of list) {
        rows.push({
          ...assistant,
          hostId: host.id,
          hostName: host.id === "local" ? "本机" : host.name,
          hostIsRemote: host.id !== "local" && Boolean(host.ssh),
        });
      }
    }
    return rows;
  }, [hosts, assistantsByHost]);

  const createAssistant = useCallback(
    async (
      targetHostId: string,
      input: AssistantConfigInput,
    ): Promise<AssistantDetailPayload> => {
      const resp = await request(targetHostId, {
        method: "create_assistant",
        input,
      });
      if (resp.kind !== "assistant_detail") {
        throw new Error("创建助理响应异常");
      }
      emitAssistantsUpdated(targetHostId);
      return resp.detail;
    },
    [],
  );

  const updateAssistant = useCallback(
    async (
      targetHostId: string,
      assistantId: string,
      input: AssistantConfigInput,
    ): Promise<AssistantDetailPayload> => {
      const resp = await request(targetHostId, {
        method: "update_assistant",
        assistant_id: assistantId,
        input,
      });
      if (resp.kind !== "assistant_detail") {
        throw new Error("更新助理响应异常");
      }
      emitAssistantsUpdated(targetHostId);
      return resp.detail;
    },
    [],
  );

  const deleteAssistant = useCallback(
    async (targetHostId: string, assistantId: string): Promise<void> => {
      await request(targetHostId, {
        method: "delete_assistant",
        assistant_id: assistantId,
      });
      emitAssistantsUpdated(targetHostId);
    },
    [],
  );

  const setPaused = useCallback(
    async (
      targetHostId: string,
      assistantId: string,
      paused: boolean,
    ): Promise<AssistantDetailPayload> => {
      const resp = await request(targetHostId, {
        method: "set_assistant_paused",
        assistant_id: assistantId,
        paused,
      });
      if (resp.kind !== "assistant_detail") {
        throw new Error("切换助理状态响应异常");
      }
      emitAssistantsUpdated(targetHostId);
      return resp.detail;
    },
    [],
  );

  const wakeNow = useCallback(
    async (
      targetHostId: string,
      assistantId: string,
      note?: string,
    ): Promise<void> => {
      await request(targetHostId, {
        method: "wake_assistant_now",
        assistant_id: assistantId,
        ...(note ? { note } : {}),
      });
      emitAssistantsUpdated(targetHostId);
    },
    [],
  );

  const markUnread = useCallback(
    async (
      targetHostId: string,
      assistantId: string,
      unread: boolean,
    ): Promise<void> => {
      await request(targetHostId, {
        method: "mark_assistant_unread",
        assistant_id: assistantId,
        unread,
      });
      emitAssistantsUpdated(targetHostId);
    },
    [],
  );

  const reauthorizeProject = useCallback(
    async (
      targetHostId: string,
      assistantId: string,
      projectId: string,
    ): Promise<AssistantDetailPayload> => {
      const resp = await request(targetHostId, {
        method: "reauthorize_assistant_project",
        assistant_id: assistantId,
        project_id: projectId,
      });
      if (resp.kind !== "assistant_detail") {
        throw new Error("重新授权项目路径响应异常");
      }
      emitAssistantsUpdated(targetHostId);
      return resp.detail;
    },
    [],
  );

  const adoptSession = useCallback(
    async (
      targetHostId: string,
      assistantId: string,
      sessionId: string,
      doneWhen?: string,
    ): Promise<Session> => {
      const resp = await request(targetHostId, {
        method: "adopt_managed_session",
        assistant_id: assistantId,
        session_id: sessionId,
        ...(doneWhen ? { done_when: doneWhen } : {}),
      });
      if (resp.kind !== "session") {
        throw new Error("交由助理托管响应异常");
      }
      emitAssistantsUpdated(targetHostId);
      return resp.session;
    },
    [],
  );

  const setStewardship = useCallback(
    async (
      targetHostId: string,
      sessionId: string,
      mode: StewardshipMode,
    ): Promise<Session> => {
      const resp = await request(targetHostId, {
        method: "set_session_stewardship",
        session_id: sessionId,
        mode,
      });
      if (resp.kind !== "session") {
        throw new Error("切换托管控制权响应异常");
      }
      emitAssistantsUpdated(targetHostId);
      return resp.session;
    },
    [],
  );

  return {
    allAssistants,
    assistantsByHost,
    loadingByHost,
    errorsByHost,
    refreshHost,
    refreshAll,
    createAssistant,
    updateAssistant,
    deleteAssistant,
    setPaused,
    wakeNow,
    markUnread,
    reauthorizeProject,
    adoptSession,
    setStewardship,
  };
}

export type AssistantsState = ReturnType<typeof useAssistants>;
