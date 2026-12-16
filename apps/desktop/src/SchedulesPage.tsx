import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  Clock,
  Copy,
  Folder,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import {
  Badge,
  Button,
  CardList,
  EmptyState,
  FilterBar,
  IconButton,
  ItemRow,
  MenuRow,
  MenuSeparator,
  NoticeBanner,
  PageContainer,
  Popover,
  SearchInput,
  Section,
  SectionHeader,
  Select,
  StatusSignal,
  Switch,
  Tabs,
  Topbar,
} from "./ui";
import type { Workbench } from "./useWorkbench";
import {
  formatRelativeScheduleTime,
  type HostedScheduledTask,
  type SchedulesState,
} from "./useSchedules";
import { ScheduleDetailView } from "./ScheduleDetailView";
import { ScheduleEditorForm } from "./ScheduleEditorForm";
import {
  createInitialFormState,
  formStateFromTask,
  runStatusLabel,
  scheduleStatusLabel,
  type ScheduleFormState,
} from "./scheduleFormHelpers";
import { agentDisplayName } from "./composerActions";
import { message } from "./api";
import type { ScheduledTask } from "./protocol";

type FilterTab = "all" | "enabled" | "paused" | "once" | "attention";

export interface SchedulePageNavigation {
  view: "list" | "detail" | "editor";
  hostId?: string;
  taskId?: string;
  initialState?: ScheduleFormState;
  editingTaskId?: string | null;
  focusScheduleTime?: boolean;
}

function ScheduleRowMenu({
  onEdit,
  onDuplicate,
  onDelete,
}: {
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  return (
    <div className="schedule-row-menu">
      <IconButton
        ref={anchorRef}
        label="更多操作"
        size="sm"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
      >
        <MoreHorizontal size={15} />
      </IconButton>
      <Popover
        open={open}
        label="定时任务操作"
        anchorRef={anchorRef}
        align="end"
        onClose={() => setOpen(false)}
      >
        <MenuRow
          leading={<Pencil size={14} />}
          onClick={() => {
            setOpen(false);
            onEdit();
          }}
        >
          编辑
        </MenuRow>
        <MenuRow
          leading={<Copy size={14} />}
          onClick={() => {
            setOpen(false);
            onDuplicate();
          }}
        >
          复制任务
        </MenuRow>
        <MenuSeparator />
        <MenuRow
          leading={<Trash2 size={14} />}
          danger
          onClick={() => {
            setOpen(false);
            onDelete();
          }}
        >
          删除
        </MenuRow>
      </Popover>
    </div>
  );
}

/** Main navigation page for Scheduled Tasks. Conversation and workspace stay mounted behind it. */
export function SchedulesPage({
  state,
  schedules,
  active,
  nav,
  onNavChange,
  onClose,
  onOpenSession,
  controls,
}: {
  state: Workbench;
  schedules: SchedulesState;
  active: boolean;
  nav: SchedulePageNavigation;
  onNavChange: (next: SchedulePageNavigation) => void;
  onClose: () => void;
  onOpenSession: (hostId: string, sessionId: string) => void;
  controls?: ReactNode;
}) {
  const back = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const [hostFilter, setHostFilter] = useState<string>("all");
  const [tab, setTab] = useState<FilterTab>("all");
  const [busyTaskKey, setBusyTaskKey] = useState<string | null>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [editorBusy, setEditorBusy] = useState(false);
  const [editorError, setEditorError] = useState("");

  useEffect(() => {
    if (active) {
      back.current?.focus();
      void schedules.refreshAll();
    }
  }, [active, schedules.refreshAll]);

  const filteredTasks = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return schedules.allTasks.filter((task) => {
      if (hostFilter !== "all" && task.hostId !== hostFilter) return false;
      if (tab === "enabled" && task.status !== "enabled") return false;
      if (
        tab === "paused" &&
        task.status !== "paused" &&
        task.status !== "auto_paused"
      )
        return false;
      if (tab === "once" && task.spec.kind !== "once") return false;
      if (
        tab === "attention" &&
        task.status !== "auto_paused" &&
        task.last_run_status !== "failed" &&
        task.last_run_status !== "timed_out" &&
        task.last_run_status !== "waiting" &&
        task.last_run_status !== "unknown"
      )
        return false;
      if (!term) return true;
      return `${task.name} ${task.prompt} ${task.schedule_summary} ${task.project_name ?? ""} ${task.hostName}`
        .toLocaleLowerCase()
        .includes(term);
    });
  }, [schedules.allTasks, hostFilter, tab, query]);

  const groupedByHost = useMemo(() => {
    const groups = new Map<
      string,
      { hostId: string; hostName: string; tasks: HostedScheduledTask[] }
    >();
    for (const task of filteredTasks) {
      let group = groups.get(task.hostId);
      if (!group) {
        group = {
          hostId: task.hostId,
          hostName: task.hostName,
          tasks: [],
        };
        groups.set(task.hostId, group);
      }
      group.tasks.push(task);
    }
    return [...groups.values()];
  }, [filteredTasks]);

  const hostFilterOptions = useMemo(
    () => [
      { value: "all", label: "全部主机" },
      ...state.hosts.map((h) => ({
        value: h.id,
        label: h.id === "local" ? "本机" : h.name,
      })),
    ],
    [state.hosts],
  );

  function openNewEditor() {
    setEditorError("");
    onNavChange({
      view: "editor",
      editingTaskId: null,
      initialState: createInitialFormState({
        hostId: state.hostId,
        agent: state.agent?.id || "claude",
      }),
    });
  }

  async function openEditEditor(
    targetHostId: string,
    task: ScheduledTask,
    options?: { focusTime?: boolean },
  ) {
    setEditorError("");
    let fullTask = task;
    if (task.prompt_truncated) {
      try {
        const detail = await schedules.getTaskDetail(targetHostId, task.id, 1);
        fullTask = detail.task;
      } catch (err) {
        setActionError(message(err));
        return;
      }
    }
    const nextState = formStateFromTask(targetHostId, fullTask);
    if (options?.focusTime) {
      nextState.enabled = true;
    }
    onNavChange({
      view: "editor",
      hostId: targetHostId,
      editingTaskId: fullTask.id,
      initialState: nextState,
      focusScheduleTime: options?.focusTime,
    });
  }

  async function openDuplicateEditor(
    targetHostId: string,
    task: ScheduledTask,
  ) {
    setEditorError("");
    let fullTask = task;
    if (task.prompt_truncated) {
      try {
        const detail = await schedules.getTaskDetail(targetHostId, task.id, 1);
        fullTask = detail.task;
      } catch (err) {
        setActionError(message(err));
        return;
      }
    }
    const copy = formStateFromTask(targetHostId, fullTask);
    copy.name = `${fullTask.name}（副本）`;
    copy.enabled = true;
    onNavChange({
      view: "editor",
      editingTaskId: null,
      initialState: copy,
    });
  }

  async function handleToggle(task: HostedScheduledTask, nextEnabled: boolean) {
    if (nextEnabled && task.status === "completed") {
      openEditEditor(task.hostId, task, { focusTime: true });
      return;
    }
    const key = `${task.hostId}:${task.id}`;
    setBusyTaskKey(key);
    setActionError("");
    try {
      await schedules.setEnabled(task.hostId, task.id, nextEnabled);
    } catch (err) {
      setActionError(message(err));
    } finally {
      setBusyTaskKey(null);
    }
  }

  async function handleRunNow(task: HostedScheduledTask) {
    const key = `${task.hostId}:${task.id}`;
    setBusyTaskKey(key);
    setActionError("");
    try {
      const run = await schedules.runNow(task.hostId, task.id);
      if (run.session_id) {
        onOpenSession(task.hostId, run.session_id);
      }
    } catch (err) {
      setActionError(message(err));
    } finally {
      setBusyTaskKey(null);
    }
  }

  async function handleDelete(task: HostedScheduledTask) {
    const key = `${task.hostId}:${task.id}`;
    setBusyTaskKey(key);
    setActionError("");
    try {
      await schedules.deleteTask(task.hostId, task.id);
      setConfirmDeleteKey(null);
    } catch (err) {
      setActionError(message(err));
    } finally {
      setBusyTaskKey(null);
    }
  }

  return (
    <main
      className="skills-page schedules-page"
      aria-label="定时任务"
      hidden={!active}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !editorBusy) {
          event.preventDefault();
          event.stopPropagation();
          if (nav.view !== "list") {
            onNavChange({ view: "list" });
          } else {
            onClose();
          }
        }
      }}
    >
      <Topbar
        className="topbar"
        leading={
          <div className="topbar-project">
            {controls}
            <IconButton
              ref={back}
              label={nav.view === "list" ? "返回对话" : "返回定时任务列表"}
              size="sm"
              disabled={editorBusy}
              onClick={() => {
                if (nav.view !== "list") onNavChange({ view: "list" });
                else onClose();
              }}
            >
              <ArrowLeft size={16} />
            </IconButton>
            <span>定时任务</span>
          </div>
        }
      />

      <div className="skills-page-body schedules-page-body">
        {nav.view === "detail" && nav.hostId && nav.taskId ? (
          <ScheduleDetailView
            hostId={nav.hostId}
            hostName={
              nav.hostId === "local"
                ? "本机"
                : (state.hosts.find((h) => h.id === nav.hostId)?.name ??
                  nav.hostId)
            }
            taskId={nav.taskId}
            schedules={schedules}
            onBack={() => onNavChange({ view: "list" })}
            onEdit={(task, opts) => openEditEditor(nav.hostId!, task, opts)}
            onDeleted={() => onNavChange({ view: "list" })}
            onOpenSession={onOpenSession}
          />
        ) : nav.view === "editor" && nav.initialState ? (
          <PageContainer className="schedule-editor-page">
            <div className="schedule-detail-breadcrumb">
              <Button
                variant="ghost"
                size="sm"
                disabled={editorBusy}
                onClick={() => onNavChange({ view: "list" })}
              >
                <ArrowLeft size={14} /> 定时任务
              </Button>
              <span className="schedule-breadcrumb-sep">/</span>
              <span className="schedule-breadcrumb-current">
                {nav.editingTaskId ? "编辑定时任务" : "新建定时任务"}
              </span>
            </div>
            <ScheduleEditorForm
              initialState={nav.initialState}
              editing={!!nav.editingTaskId}
              hosts={state.hosts}
              projects={state.projects}
              hostAgents={state.hostAgents}
              hostSupportsSchedules={state.hostSupportsSchedules}
              previewSchedule={schedules.previewSchedule}
              focusScheduleTime={nav.focusScheduleTime}
              busy={editorBusy}
              error={editorError}
              onCancel={() => onNavChange({ view: "list" })}
              onSubmit={async (targetHostId, input) => {
                setEditorBusy(true);
                setEditorError("");
                try {
                  const saved = nav.editingTaskId
                    ? await schedules.updateTask(
                        targetHostId,
                        nav.editingTaskId,
                        input,
                      )
                    : await schedules.createTask(targetHostId, input);
                  onNavChange({
                    view: "detail",
                    hostId: targetHostId,
                    taskId: saved.id,
                  });
                } catch (err) {
                  setEditorError(message(err));
                } finally {
                  setEditorBusy(false);
                }
              }}
            />
          </PageContainer>
        ) : (
          <PageContainer>
            <FilterBar>
              <SearchInput
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索定时任务名称或指令"
              />
              {state.hosts.length > 1 && (
                <Select
                  label="按主机筛选"
                  value={hostFilter}
                  onChange={setHostFilter}
                  options={hostFilterOptions}
                />
              )}
              <IconButton
                label="刷新定时任务"
                disabled={schedules.anyLoading}
                onClick={() => void schedules.refreshAll()}
              >
                <RefreshCw size={15} />
              </IconButton>
              <Button variant="primary" onClick={openNewEditor}>
                <Plus size={15} /> 新建定时任务
              </Button>
            </FilterBar>

            <Tabs
              label="任务状态筛选"
              value={tab}
              onChange={(v) => setTab(v as FilterTab)}
              options={[
                {
                  value: "all",
                  label: "全部",
                  count: schedules.allTasks.length,
                },
                {
                  value: "enabled",
                  label: "已启用",
                  count: schedules.enabledCount,
                },
                {
                  value: "paused",
                  label: "已暂停",
                  count: schedules.allTasks.filter(
                    (t) => t.status === "paused" || t.status === "auto_paused",
                  ).length,
                },
                {
                  value: "once",
                  label: "一次性",
                  count: schedules.allTasks.filter(
                    (t) => t.spec.kind === "once",
                  ).length,
                },
                {
                  value: "attention",
                  label: "异常",
                  count: schedules.attentionCount + schedules.waitingCount,
                },
              ]}
            />

            {actionError && (
              <NoticeBanner tone="danger">{actionError}</NoticeBanner>
            )}

            {groupedByHost.length === 0 ? (
              <EmptyState
                icon={<Clock size={24} />}
                title={
                  schedules.allTasks.length === 0
                    ? "还没有定时任务"
                    : "没有匹配的定时任务"
                }
                description={
                  schedules.allTasks.length === 0
                    ? "配置按间隔、每日/每周或一次性自动执行的任务；也可以在任意对话中输入 /schedule 或直接让 Agent 帮你创建。"
                    : "尝试调整搜索关键词或切换筛选标签。"
                }
                action={
                  schedules.allTasks.length === 0 ? (
                    <Button variant="primary" onClick={openNewEditor}>
                      <Plus size={15} /> 新建定时任务
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              groupedByHost.map((group) => (
                <Section key={group.hostId}>
                  <SectionHeader
                    title={group.hostName}
                    meta={`${group.tasks.length} 个任务`}
                  />
                  <CardList>
                    {group.tasks.map((task) => {
                      const key = `${task.hostId}:${task.id}`;
                      const busy = busyTaskKey === key;
                      const confirming = confirmDeleteKey === key;
                      const isRunning =
                        task.active_runs > 0 ||
                        task.last_run_status === "running";
                      const isWaiting = task.last_run_status === "waiting";
                      const isFailed =
                        task.status === "auto_paused" ||
                        task.last_run_status === "failed" ||
                        task.last_run_status === "timed_out";

                      return (
                        <ItemRow
                          key={key}
                          className="schedule-item-row"
                          onClick={() =>
                            onNavChange({
                              view: "detail",
                              hostId: task.hostId,
                              taskId: task.id,
                            })
                          }
                          icon={
                            isWaiting ? (
                              <StatusSignal status="waiting" />
                            ) : isRunning ? (
                              <StatusSignal status="running" />
                            ) : isFailed ? (
                              <StatusSignal status="failed" />
                            ) : (
                              <Clock size={16} />
                            )
                          }
                          title={
                            <span className="schedule-row-title">
                              <span>{task.name}</span>
                              {task.status !== "enabled" && (
                                <Badge
                                  tone={
                                    task.status === "auto_paused"
                                      ? "warning"
                                      : "neutral"
                                  }
                                >
                                  {scheduleStatusLabel(task.status)}
                                </Badge>
                              )}
                              {task.last_run_status && (
                                <Badge
                                  tone={
                                    task.last_run_status === "completed"
                                      ? "success"
                                      : task.last_run_status === "failed" ||
                                          task.last_run_status === "timed_out"
                                        ? "danger"
                                        : task.last_run_status === "waiting" ||
                                            task.last_run_status === "unknown"
                                          ? "warning"
                                          : "neutral"
                                  }
                                >
                                  {runStatusLabel(task.last_run_status)}
                                </Badge>
                              )}
                            </span>
                          }
                          subtitle={
                            <span className="schedule-row-meta">
                              <span>{task.schedule_summary}</span>
                              {task.project_name && (
                                <>
                                  <span>·</span>
                                  <span>
                                    <Folder size={12} /> {task.project_name}
                                  </span>
                                </>
                              )}
                              <span>·</span>
                              <span>{agentDisplayName(task.agent)}</span>
                              {task.next_run_at && (
                                <>
                                  <span>·</span>
                                  <span>
                                    下次{" "}
                                    {formatRelativeScheduleTime(
                                      task.next_run_at,
                                    )}
                                  </span>
                                </>
                              )}
                            </span>
                          }
                          actions={
                            <div
                              className="schedule-row-actions"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {confirming ? (
                                <div className="schedule-inline-confirm">
                                  <Button
                                    size="sm"
                                    variant="elevated"
                                    intent="danger"
                                    disabled={busy}
                                    onClick={() => void handleDelete(task)}
                                  >
                                    确认删除
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={busy}
                                    onClick={() => setConfirmDeleteKey(null)}
                                  >
                                    取消
                                  </Button>
                                </div>
                              ) : (
                                <>
                                  <IconButton
                                    label="立即运行"
                                    size="sm"
                                    disabled={busy}
                                    onClick={() => void handleRunNow(task)}
                                  >
                                    <Play size={14} />
                                  </IconButton>
                                  <Switch
                                    label={
                                      task.status === "enabled"
                                        ? `暂停 ${task.name}`
                                        : `启用 ${task.name}`
                                    }
                                    checked={task.status === "enabled"}
                                    disabled={busy}
                                    onChange={(checked) =>
                                      void handleToggle(task, checked)
                                    }
                                  />
                                  <ScheduleRowMenu
                                    onEdit={() =>
                                      openEditEditor(task.hostId, task)
                                    }
                                    onDuplicate={() =>
                                      openDuplicateEditor(task.hostId, task)
                                    }
                                    onDelete={() => setConfirmDeleteKey(key)}
                                  />
                                </>
                              )}
                            </div>
                          }
                        />
                      );
                    })}
                  </CardList>
                </Section>
              ))
            )}
          </PageContainer>
        )}
      </div>
    </main>
  );
}
