import { useState } from "react";
import { ArrowUpRight, Clock, Pause, Play } from "lucide-react";
import { Badge, Button, Card } from "./ui";
import type { Event, ScheduleActionKind, ScheduledTask } from "./protocol";
import { formatEpochLocal } from "./useSchedules";
import { scheduleStatusLabel } from "./scheduleFormHelpers";

export type ScheduleActionEvent = Extract<
  Event["event"],
  { kind: "schedule_action" }
>;

function actionVerb(action: ScheduleActionKind): string {
  switch (action) {
    case "created":
      return "已创建定时任务";
    case "updated":
      return "已更新定时任务";
    case "paused":
      return "已暂停定时任务";
    case "resumed":
      return "已恢复定时任务";
    case "deleted":
      return "已删除定时任务";
    case "triggered":
      return "已触发定时任务";
  }
}

export function ScheduleActionCard({
  event,
  liveTask,
  onInspect,
  onRunNow,
  onToggleEnabled,
}: {
  event: ScheduleActionEvent;
  liveTask?: ScheduledTask;
  onInspect?: (taskId: string) => void;
  onRunNow?: (taskId: string) => Promise<void>;
  onToggleEnabled?: (taskId: string, enabled: boolean) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const deleted = event.action === "deleted";
  const effectiveStatus = liveTask?.status ?? event.status;
  const effectiveSummary = liveTask?.schedule_summary ?? event.schedule_summary;
  const effectiveNext = liveTask?.next_run_at ?? event.next_run_at;
  const effectiveTz = liveTask?.timezone;

  return (
    <Card className="schedule-action-card" padded>
      <div className="schedule-action-card-head">
        <span className="schedule-action-card-title">
          <Clock size={14} />
          <strong>{actionVerb(event.action)}</strong>
          <span className="schedule-action-card-name">
            {liveTask?.name ?? event.task_name}
          </span>
        </span>
        {!deleted && (
          <Badge
            tone={
              effectiveStatus === "enabled"
                ? "brand"
                : effectiveStatus === "auto_paused"
                  ? "warning"
                  : "neutral"
            }
          >
            {scheduleStatusLabel(effectiveStatus)}
          </Badge>
        )}
      </div>

      <div className="schedule-action-card-meta">
        <span>{effectiveSummary}</span>
        {effectiveNext !== undefined && !deleted && (
          <>
            <span>·</span>
            <span>下次 {formatEpochLocal(effectiveNext, effectiveTz)}</span>
          </>
        )}
      </div>

      {!deleted && (onInspect || onRunNow || onToggleEnabled) && (
        <div className="schedule-action-card-actions">
          {onInspect && (
            <Button
              size="sm"
              variant="subtle"
              onClick={() => onInspect(event.task_id)}
            >
              查看详情 <ArrowUpRight size={13} />
            </Button>
          )}
          {onRunNow && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await onRunNow(event.task_id);
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Play size={13} /> 立即运行
            </Button>
          )}
          {onToggleEnabled && effectiveStatus !== "completed" && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await onToggleEnabled(
                    event.task_id,
                    effectiveStatus !== "enabled",
                  );
                } finally {
                  setBusy(false);
                }
              }}
            >
              {effectiveStatus === "enabled" ? (
                <>
                  <Pause size={13} /> 暂停
                </>
              ) : (
                <>
                  <Play size={13} /> 恢复
                </>
              )}
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}
