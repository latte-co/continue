import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { message, request, type Host } from "./api";
import type {
  SchedulePreview,
  ScheduleSpec,
  ScheduledRun,
  ScheduledTask,
  ScheduledTaskInput,
} from "./protocol";

export const SCHEDULES_UPDATED_EVENT = "continue:schedules-updated";

export interface HostedScheduledTask extends ScheduledTask {
  hostId: string;
  hostName: string;
}

export function emitSchedulesUpdated(hostId: string) {
  window.dispatchEvent(
    new CustomEvent(SCHEDULES_UPDATED_EVENT, { detail: { hostId } }),
  );
}

export function detectBrowserTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && tz.includes("/")) return tz;
  } catch {
    /* Fall back to UTC if browser Intl API is unavailable. */
  }
  return "UTC";
}

export function formatEpochLocal(
  epochSecs: number | undefined,
  timezone?: string,
): string {
  if (!epochSecs || !Number.isFinite(epochSecs)) return "—";
  try {
    const d = new Date(epochSecs * 1000);
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: timezone || undefined,
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(d);
  } catch {
    const d = new Date(epochSecs * 1000);
    return d.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }
}

export function formatRelativeScheduleTime(
  epochSecs: number | undefined,
): string {
  if (!epochSecs || !Number.isFinite(epochSecs)) return "—";
  const diffSec = Math.round(epochSecs - Date.now() / 1000);
  const abs = Math.abs(diffSec);
  if (abs < 60) return diffSec >= 0 ? "1 分钟内" : "刚刚";
  const mins = Math.round(abs / 60);
  if (mins < 60) return diffSec >= 0 ? `${mins} 分钟后` : `${mins} 分钟前`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return diffSec >= 0 ? `${hours} 小时后` : `${hours} 小时前`;
  const days = Math.round(hours / 24);
  if (days < 7) return diffSec >= 0 ? `${days} 天后` : `${days} 天前`;
  return formatEpochLocal(epochSecs);
}

export function formatDurationMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return "< 1s";
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem ? `${mins}m ${rem}s` : `${mins}m`;
}

export interface UseSchedulesOptions {
  hosts: Host[];
  isHostConnected?: (id: string) => boolean;
  hostSupportsSchedules?: (id: string) => boolean;
  hostConnectionVersions?: Record<string, number>;
  enabled?: boolean;
}

export function useSchedules({
  hosts,
  isHostConnected,
  hostSupportsSchedules,
  hostConnectionVersions,
  enabled = true,
}: UseSchedulesOptions) {
  const [tasksByHost, setTasksByHost] = useState<
    Record<string, ScheduledTask[]>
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
  const hostSupportsRef = useRef(hostSupportsSchedules);
  hostSupportsRef.current = hostSupportsSchedules;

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
      const resp = await request(hostId, {
        method: "list_scheduled_tasks",
        include_disabled: true,
        include_assistant_schedules: false,
      });
      if (reqGen.current.get(hostId) !== gen) return;
      if (resp.kind === "scheduled_tasks") {
        setTasksByHost((old) => ({ ...old, [hostId]: resp.tasks }));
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

  const connectedScheduleSignature = hosts
    .map((h) =>
      isHostConnected?.(h.id) && hostSupportsSchedules?.(h.id)
        ? `${h.id}:${hostConnectionVersions?.[h.id] ?? 0}`
        : "",
    )
    .filter(Boolean)
    .join("|");

  useEffect(() => {
    if (!enabled) return;
    void refreshAll();
  }, [enabled, connectedScheduleSignature, refreshAll]);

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
    window.addEventListener(SCHEDULES_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(SCHEDULES_UPDATED_EVENT, onUpdated);
  }, [enabled, refreshHost, refreshAll]);

  const allTasks = useMemo<HostedScheduledTask[]>(() => {
    const hostNames = new Map(hosts.map((h) => [h.id, h.name]));
    const rows: HostedScheduledTask[] = [];
    for (const host of hosts) {
      const list = tasksByHost[host.id] ?? [];
      for (const task of list) {
        rows.push({
          ...task,
          hostId: host.id,
          hostName:
            host.id === "local" ? "本机" : (hostNames.get(host.id) ?? host.id),
        });
      }
    }
    return rows;
  }, [hosts, tasksByHost]);

  const enabledCount = useMemo(
    () => allTasks.filter((t) => t.status === "enabled").length,
    [allTasks],
  );

  const runningCount = useMemo(
    () =>
      allTasks.filter(
        (t) => t.active_runs > 0 || t.last_run_status === "running",
      ).length,
    [allTasks],
  );

  const waitingCount = useMemo(
    () => allTasks.filter((t) => t.last_run_status === "waiting").length,
    [allTasks],
  );

  const attentionCount = useMemo(
    () =>
      allTasks.filter(
        (t) =>
          t.status === "auto_paused" ||
          t.last_run_status === "failed" ||
          t.last_run_status === "timed_out" ||
          t.last_run_status === "unknown",
      ).length,
    [allTasks],
  );

  const createTask = useCallback(
    async (
      targetHostId: string,
      input: ScheduledTaskInput,
    ): Promise<ScheduledTask> => {
      const resp = await request(targetHostId, {
        method: "create_scheduled_task",
        input,
      });
      if (resp.kind !== "scheduled_task") {
        throw new Error("创建定时任务响应异常");
      }
      emitSchedulesUpdated(targetHostId);
      return resp.task;
    },
    [],
  );

  const updateTask = useCallback(
    async (
      targetHostId: string,
      taskId: string,
      input: ScheduledTaskInput,
    ): Promise<ScheduledTask> => {
      const resp = await request(targetHostId, {
        method: "update_scheduled_task",
        task_id: taskId,
        input,
      });
      if (resp.kind !== "scheduled_task") {
        throw new Error("更新定时任务响应异常");
      }
      emitSchedulesUpdated(targetHostId);
      return resp.task;
    },
    [],
  );

  const setEnabled = useCallback(
    async (
      targetHostId: string,
      taskId: string,
      nextEnabled: boolean,
    ): Promise<ScheduledTask> => {
      const resp = await request(targetHostId, {
        method: "set_scheduled_task_enabled",
        task_id: taskId,
        enabled: nextEnabled,
      });
      if (resp.kind !== "scheduled_task") {
        throw new Error("切换定时任务状态失败");
      }
      emitSchedulesUpdated(targetHostId);
      return resp.task;
    },
    [],
  );

  const deleteTask = useCallback(
    async (targetHostId: string, taskId: string): Promise<void> => {
      const resp = await request(targetHostId, {
        method: "delete_scheduled_task",
        task_id: taskId,
      });
      if (resp.kind !== "scheduled_task" && resp.kind !== "ok") {
        throw new Error("删除定时任务失败");
      }
      emitSchedulesUpdated(targetHostId);
    },
    [],
  );

  const runNow = useCallback(
    async (targetHostId: string, taskId: string): Promise<ScheduledRun> => {
      const resp = await request(targetHostId, {
        method: "run_scheduled_task_now",
        task_id: taskId,
      });
      if (resp.kind !== "scheduled_run_started") {
        throw new Error("触发定时任务失败");
      }
      emitSchedulesUpdated(targetHostId);
      return resp.run;
    },
    [],
  );

  const getTaskDetail = useCallback(
    async (
      targetHostId: string,
      taskId: string,
      runsLimit = 50,
    ): Promise<{ task: ScheduledTask; runs: ScheduledRun[] }> => {
      const resp = await request(targetHostId, {
        method: "get_scheduled_task",
        task_id: taskId,
        runs_limit: runsLimit,
      });
      if (resp.kind !== "scheduled_task_detail") {
        throw new Error("读取定时任务详情失败");
      }
      return { task: resp.task, runs: resp.runs };
    },
    [],
  );

  const previewSchedule = useCallback(
    async (
      targetHostId: string,
      spec: ScheduleSpec,
      timezone: string,
      count = 3,
    ): Promise<SchedulePreview> => {
      const resp = await request(targetHostId, {
        method: "preview_schedule",
        spec,
        timezone,
        count,
      });
      if (resp.kind !== "schedule_preview") {
        throw new Error("预览触发时间失败");
      }
      return resp.preview;
    },
    [],
  );

  const anyLoading = Object.values(loadingByHost).some(Boolean);

  return {
    tasksByHost,
    allTasks,
    loadingByHost,
    errorsByHost,
    anyLoading,
    enabledCount,
    runningCount,
    waitingCount,
    attentionCount,
    refreshHost,
    refreshAll,
    createTask,
    updateTask,
    setEnabled,
    deleteTask,
    runNow,
    getTaskDetail,
    previewSchedule,
  };
}

export type SchedulesState = ReturnType<typeof useSchedules>;
