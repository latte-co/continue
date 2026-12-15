import { useState } from "react";
import { Dialog } from "./ui";
import { ScheduleEditorForm } from "./ScheduleEditorForm";
import type { Host } from "./api";
import type { HostedProject } from "./projectCatalog";
import type { AgentInfo, ScheduledTask, ScheduledTaskInput } from "./protocol";
import type { ScheduleFormState } from "./scheduleFormHelpers";
import type { SchedulesState } from "./useSchedules";
import { message } from "./api";

export function ScheduleEditorDialog({
  open,
  title,
  editingTaskId,
  initialState,
  hosts,
  projects,
  hostAgents,
  hostSupportsSchedules,
  schedules,
  focusScheduleTime = false,
  onClose,
  onSaved,
}: {
  open: boolean;
  title?: string;
  editingTaskId?: string | null;
  initialState: ScheduleFormState;
  hosts: Host[];
  projects: HostedProject[];
  hostAgents: (hostId: string) => AgentInfo[];
  hostSupportsSchedules: (hostId: string) => boolean;
  schedules: SchedulesState;
  focusScheduleTime?: boolean;
  onClose: () => void;
  onSaved?: (hostId: string, task: ScheduledTask) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  return (
    <Dialog
      open={open}
      size="lg"
      title={title ?? (editingTaskId ? "编辑定时任务" : "新建定时任务")}
      description="配置主机自动执行计划；默认不绑定项目，需要访问特定代码仓时再选择对应项目。"
      onClose={() => {
        if (!busy) {
          setError("");
          onClose();
        }
      }}
    >
      <ScheduleEditorForm
        initialState={initialState}
        editing={!!editingTaskId}
        hosts={hosts}
        projects={projects}
        hostAgents={hostAgents}
        hostSupportsSchedules={hostSupportsSchedules}
        previewSchedule={schedules.previewSchedule}
        focusScheduleTime={focusScheduleTime}
        busy={busy}
        error={error}
        onCancel={() => {
          setError("");
          onClose();
        }}
        onSubmit={async (targetHostId, input: ScheduledTaskInput) => {
          setBusy(true);
          setError("");
          try {
            const saved = editingTaskId
              ? await schedules.updateTask(targetHostId, editingTaskId, input)
              : await schedules.createTask(targetHostId, input);
            onSaved?.(targetHostId, saved);
            onClose();
          } catch (err) {
            setError(message(err));
          } finally {
            setBusy(false);
          }
        }}
      />
    </Dialog>
  );
}
