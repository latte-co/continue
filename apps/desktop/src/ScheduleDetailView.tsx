import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Clock,
  Folder,
  Pencil,
  Play,
  RefreshCw,
  Trash2,
} from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardList,
  EmptyState,
  IconButton,
  ItemRow,
  NoticeBanner,
  PageContainer,
  Section,
  SectionHeader,
  StatusSignal,
  Switch,
} from "./ui";
import { message } from "./api";
import type { ScheduledRun, ScheduledTask } from "./protocol";
import {
  formatDurationMs,
  formatEpochLocal,
  formatRelativeScheduleTime,
  SCHEDULES_UPDATED_EVENT,
  type SchedulesState,
} from "./useSchedules";
import { runStatusLabel, scheduleStatusLabel } from "./scheduleFormHelpers";
import { agentDisplayName } from "./composerActions";

function runBadgeTone(
  status: ScheduledRun["status"],
): "neutral" | "brand" | "success" | "warning" | "danger" {
  switch (status) {
    case "completed":
      return "success";
    case "running":
      return "brand";
    case "waiting":
    case "skipped":
    case "unknown":
      return "warning";
    case "failed":
    case "timed_out":
      return "danger";
    default:
      return "neutral";
  }
}

export function ScheduleDetailView({
  hostId,
  hostName,
  taskId,
  schedules,
  onBack,
  onEdit,
  onDeleted,
  onOpenSession,
}: {
  hostId: string;
  hostName: string;
  taskId: string;
  schedules: SchedulesState;
  onBack: () => void;
  onEdit: (task: ScheduledTask, options?: { focusTime?: boolean }) => void;
  onDeleted: () => void;
  onOpenSession: (hostId: string, sessionId: string) => void;
}) {
  const [task, setTask] = useState<ScheduledTask | null>(null);
  const [runs, setRuns] = useState<ScheduledRun[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const detail = await schedules.getTaskDetail(hostId, taskId, 50);
      setTask(detail.task);
      setRuns(detail.runs);
    } catch (err) {
      setError(message(err));
    } finally {
      setLoading(false);
    }
  }, [hostId, taskId, schedules]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ hostId?: string }>).detail;
      if (!detail?.hostId || detail.hostId === hostId) {
        void load();
      }
    };
    window.addEventListener(SCHEDULES_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(SCHEDULES_UPDATED_EVENT, onUpdated);
  }, [hostId, load]);

  const filteredRuns = useMemo(
    () =>
      onlyErrors
        ? runs.filter(
            (r) =>
              r.status === "failed" ||
              r.status === "timed_out" ||
              r.status === "unknown" ||
              r.status === "skipped" ||
              r.status === "waiting",
          )
        : runs,
    [runs, onlyErrors],
  );

  async function handleToggle(nextEnabled: boolean) {
    if (!task) return;
    if (nextEnabled && task.status === "completed") {
      onEdit(task, { focusTime: true });
      return;
    }
    setBusy(true);
    setError("");
    try {
      const updated = await schedules.setEnabled(hostId, task.id, nextEnabled);
      setTask(updated);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleRunNow() {
    if (!task) return;
    setBusy(true);
    setError("");
    try {
      const run = await schedules.runNow(hostId, task.id);
      await load();
      if (run.session_id) {
        onOpenSession(hostId, run.session_id);
      }
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (!task) return;
    setBusy(true);
    setError("");
    try {
      await schedules.deleteTask(hostId, task.id);
      onDeleted();
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  }

  return (
    <PageContainer className="schedule-detail-page">
      <div className="schedule-detail-breadcrumb">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft size={14} /> 定时任务
        </Button>
        <span className="schedule-breadcrumb-sep">/</span>
        <span className="schedule-breadcrumb-current">
          {task?.name ?? (loading ? "加载中…" : taskId)}
        </span>
        <div className="schedule-detail-actions">
          <IconButton
            label="刷新详情"
            size="sm"
            disabled={loading}
            onClick={() => void load()}
          >
            <RefreshCw size={14} />
          </IconButton>
          {task && (
            <>
              <Button
                size="sm"
                variant="subtle"
                disabled={busy}
                onClick={() => void handleRunNow()}
              >
                <Play size={13} /> 立即运行
              </Button>
              <Button
                size="sm"
                variant="subtle"
                disabled={busy}
                onClick={() => onEdit(task)}
              >
                <Pencil size={13} /> 编辑
              </Button>
              <Switch
                label={
                  task.status === "enabled" ? "暂停定时任务" : "启用定时任务"
                }
                checked={task.status === "enabled"}
                disabled={busy}
                onChange={(checked) => void handleToggle(checked)}
              />
              {confirmDelete ? (
                <div className="schedule-inline-confirm">
                  <Button
                    size="sm"
                    variant="elevated"
                    intent="danger"
                    disabled={busy}
                    onClick={() => void handleDelete()}
                  >
                    确认删除
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setConfirmDelete(false)}
                  >
                    取消
                  </Button>
                </div>
              ) : (
                <IconButton
                  label="删除定时任务"
                  size="sm"
                  intent="danger"
                  disabled={busy}
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={14} />
                </IconButton>
              )}
            </>
          )}
        </div>
      </div>

      {error && <NoticeBanner tone="danger">{error}</NoticeBanner>}

      {task && (
        <>
          {task.status === "auto_paused" && (
            <NoticeBanner tone="warning">
              <strong>该定时任务已自动暂停：</strong>
              {task.pause_reason ||
                `已连续失败 ${task.consecutive_failures} 次，修复后可重新启用。`}
            </NoticeBanner>
          )}

          {task.last_run_status === "waiting" && (
            <NoticeBanner tone="warning">
              <strong>最近一次运行正在等待审批：</strong>
              请在下方运行历史中打开对应对话处理审批请求。
            </NoticeBanner>
          )}

          <Card className="schedule-overview-card" padded>
            <div className="schedule-overview-head">
              <div className="schedule-overview-title-row">
                <h2>{task.name}</h2>
                <Badge
                  tone={
                    task.status === "enabled"
                      ? "brand"
                      : task.status === "auto_paused"
                        ? "warning"
                        : "neutral"
                  }
                >
                  {scheduleStatusLabel(task.status)}
                </Badge>
              </div>
              <div className="schedule-meta-line">
                <span>
                  <Clock size={13} /> {task.schedule_summary}
                </span>
                <span>·</span>
                <span>{task.timezone}</span>
                <span>·</span>
                <span>{hostName}</span>
                {task.project_name && (
                  <>
                    <span>·</span>
                    <span>
                      <Folder size={13} /> {task.project_name}
                    </span>
                  </>
                )}
                <span>·</span>
                <span>{agentDisplayName(task.agent)}</span>
                {task.model && (
                  <>
                    <span>·</span>
                    <span>{task.model}</span>
                  </>
                )}
              </div>
            </div>

            <div className="schedule-prompt-box">{task.prompt}</div>

            <div className="schedule-stats-grid">
              <div>
                <small>下次执行</small>
                <strong>
                  {task.next_run_at
                    ? `${formatEpochLocal(task.next_run_at, task.timezone)}（${formatRelativeScheduleTime(task.next_run_at)}）`
                    : "—"}
                </strong>
              </div>
              <div>
                <small>累计运行</small>
                <strong>{task.run_count} 次</strong>
              </div>
              <div>
                <small>会话策略</small>
                <strong>
                  {task.session_mode === "new_session"
                    ? "每次新建对话"
                    : task.session_mode === "dedicated_session"
                      ? "固定专属对话"
                      : "指定对话"}
                </strong>
              </div>
              <div>
                <small>最近耗时</small>
                <strong>{formatDurationMs(task.last_run_duration_ms)}</strong>
              </div>
            </div>
          </Card>

          <Section>
            <SectionHeader
              title="运行历史"
              meta={`共 ${runs.length} 条记录`}
              actions={
                <Button
                  size="sm"
                  variant={onlyErrors ? "elevated" : "ghost"}
                  onClick={() => setOnlyErrors((v) => !v)}
                >
                  {onlyErrors ? "已筛选：仅看异常" : "仅看异常"}
                </Button>
              }
            />
            {filteredRuns.length === 0 ? (
              <EmptyState
                icon={<Clock size={22} />}
                title={onlyErrors ? "没有异常运行记录" : "尚无运行记录"}
                description={
                  onlyErrors
                    ? "该定时任务最近未出现失败、超时或跳过记录。"
                    : "可以点击上方「立即运行」验证任务效果，或等待下次计划时间触发。"
                }
              />
            ) : (
              <CardList>
                {filteredRuns.map((run) => {
                  const duration =
                    run.finished_at !== undefined
                      ? Math.max(0, (run.finished_at - run.started_at) * 1000)
                      : undefined;
                  return (
                    <ItemRow
                      key={run.id}
                      icon={
                        run.status === "running" ? (
                          <StatusSignal status="running" />
                        ) : run.status === "waiting" ? (
                          <StatusSignal status="waiting" />
                        ) : (
                          <Clock size={15} />
                        )
                      }
                      title={
                        <span className="schedule-run-title">
                          <span>
                            {formatEpochLocal(run.started_at, task.timezone)}
                          </span>
                          <Badge tone={runBadgeTone(run.status)}>
                            {runStatusLabel(run.status)}
                          </Badge>
                          <Badge tone="neutral">
                            {run.trigger === "manual"
                              ? "手动"
                              : run.trigger === "misfire_catchup"
                                ? "补跑"
                                : "计划"}
                          </Badge>
                        </span>
                      }
                      subtitle={
                        run.error_message ||
                        run.summary ||
                        (run.status === "running" ? "正在执行…" : "—")
                      }
                      badge={
                        duration !== undefined ? (
                          <Badge tone="neutral">
                            {formatDurationMs(duration)}
                          </Badge>
                        ) : undefined
                      }
                      actions={
                        run.session_id ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              onOpenSession(hostId, run.session_id!)
                            }
                          >
                            打开对话 <ArrowUpRight size={13} />
                          </Button>
                        ) : undefined
                      }
                    />
                  );
                })}
              </CardList>
            )}
          </Section>
        </>
      )}
    </PageContainer>
  );
}
