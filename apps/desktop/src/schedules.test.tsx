// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCronFromRecurring,
  buildSpecFromForm,
  buildTaskInputFromForm,
  createInitialFormState,
  formStateFromTask,
  parseSimpleCron,
} from "./scheduleFormHelpers";
import {
  appCommandAction,
  extractScheduleCommandPrompt,
  unifiedComposerCommands,
} from "./composerActions";
import { transcript } from "./transcript";
import { pinnedSessions, recentSessions } from "./sessionNavigation";
import { ScheduleActionCard } from "./ScheduleActionCard";
import { TaskProjectPicker } from "./TaskProjectPicker";
import type { Event, ScheduledTask, Session } from "./protocol";

afterEach(() => cleanup());

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "s1",
    project_id: "p1",
    title: "Session 1",
    custom_title: false,
    title_requested: false,
    agent: "claude",
    native_id: null,
    model: null,
    effort: null,
    permission_mode: null,
    status: "completed",
    unread: false,
    pinned_at: null,
    archived: false,
    created_at: 1000,
    ...overrides,
  };
}

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "task-1",
    name: "每日巡检",
    prompt: "巡检最近 24 小时变更",
    spec: { kind: "cron", expression: "30 9 * * 1-5" },
    timezone: "Asia/Shanghai",
    schedule_summary: "每个工作日 09:30",
    agent: "claude",
    session_mode: "new_session",
    overlap_policy: "skip",
    misfire_policy: { kind: "skip" },
    timeout_secs: 1800,
    max_consecutive_failures: 5,
    notify_policy: "errors_and_waiting",
    status: "enabled",
    active_runs: 0,
    run_count: 2,
    consecutive_failures: 0,
    created_at: 1700000000,
    updated_at: 1700000000,
    ...overrides,
  };
}

describe("scheduleFormHelpers", () => {
  it("parses simple cron expressions back into visual recurring state and rejects complex ones", () => {
    expect(parseSimpleCron("0 9 * * *")).toEqual({
      freq: "daily",
      time: "09:00",
      weekdays: [1, 2, 3, 4, 5],
      monthDay: 1,
    });
    expect(parseSimpleCron("30 9 * * 1-5")).toEqual({
      freq: "weekly",
      time: "09:30",
      weekdays: [1, 2, 3, 4, 5],
      monthDay: 1,
    });
    expect(parseSimpleCron("15 20 15 * *")).toEqual({
      freq: "monthly",
      time: "20:15",
      weekdays: [1, 2, 3, 4, 5],
      monthDay: 15,
    });
    expect(parseSimpleCron("*/15 * * * *")).toBeNull();
  });

  it("builds specs and task input defaulting to no bound project", () => {
    const state = createInitialFormState({ prompt: "总结昨天进展" });
    expect(state.projectId).toBe("");
    expect(buildCronFromRecurring("weekly", "09:00", [1, 2, 3, 4, 5], 1)).toBe(
      "0 9 * * 1-5",
    );
    const input = buildTaskInputFromForm(state);
    expect(input.project_id).toBeUndefined();
    expect(input.spec).toEqual({ kind: "cron", expression: "0 9 * * 1-5" });

    state.mode = "interval";
    state.intervalValue = 2;
    state.intervalUnit = "hours";
    expect(buildSpecFromForm(state)).toEqual({
      kind: "interval",
      every_secs: 7200,
    });
  });

  it("round-trips a persisted ScheduledTask into visual form state", () => {
    const restored = formStateFromTask("local", makeTask());
    expect(restored.mode).toBe("recurring");
    expect(restored.recurringFreq).toBe("weekly");
    expect(restored.recurringTime).toBe("09:30");
    expect(restored.recurringWeekdays).toEqual([1, 2, 3, 4, 5]);
    expect(restored.projectId).toBe("");
  });
});

describe("composerActions /schedule support", () => {
  it("recognizes /schedule and /cron and strips prompt arguments", () => {
    expect(appCommandAction("/schedule 每天9点总结", [], false, true)).toBe(
      "schedule",
    );
    expect(appCommandAction("/cron", [], false, true)).toBe("schedule");
    expect(appCommandAction("/schedule", [], false, false)).toBeNull();
    expect(extractScheduleCommandPrompt("/schedule  每天9点总结  ")).toBe(
      "每天9点总结",
    );
    const cmds = unifiedComposerCommands([], true, false, true);
    expect(
      cmds.some((c) => c.name === "schedule" && c.ui_action === "schedule"),
    ).toBe(true);
  });
});

describe("transcript scheduled events", () => {
  it("pairs scheduled_trigger with user turn and preserves schedule_action cards", () => {
    const events: Event[] = [
      {
        session_id: "s1",
        seq: 1,
        at: 1000,
        event: {
          kind: "scheduled_trigger",
          request_id: "req-1",
          task_id: "task-1",
          task_name: "每日巡检",
          run_id: "run-1",
          trigger: "scheduled",
        },
      },
      {
        session_id: "s1",
        seq: 2,
        at: 1001,
        event: {
          kind: "user",
          request_id: "req-1",
          text: "开始巡检",
        },
      },
      {
        session_id: "s1",
        seq: 3,
        at: 1002,
        event: {
          kind: "schedule_action",
          action: "created",
          task_id: "task-2",
          task_name: "新任务",
          schedule_summary: "每 30 分钟",
          timezone: "Asia/Shanghai",
          session_mode: "new_session",
          status: "enabled",
        },
      },
    ];
    const items = transcript(events);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      type: "user",
      text: "开始巡检",
      scheduledTrigger: {
        task_id: "task-1",
        task_name: "每日巡检",
        trigger: "scheduled",
      },
    });
    expect(items[1]).toMatchObject({
      type: "event",
      value: { kind: "schedule_action", task_id: "task-2" },
    });
  });
});

describe("sessionNavigation managed workspaces", () => {
  it("keeps general and schedule workspace sessions in recent and pinned lists without user projects", () => {
    const general = makeSession({
      id: "gen-1",
      project_id: "ws-session:gen-1",
      workspace_kind: "general",
      title: "独立对话",
    });
    const pinnedGeneral = makeSession({
      id: "gen-2",
      project_id: "ws-session:gen-2",
      workspace_kind: "general",
      pinned_at: 2000,
      title: "置顶独立对话",
    });
    const rec = recentSessions(
      { local: [{ session: general, updated_at: 5000 }] },
      [],
      "local",
      [],
      [],
    );
    expect(rec.map((s) => s.id)).toEqual(["gen-1"]);

    const pins = pinnedSessions({ local: [pinnedGeneral] }, [], "local", []);
    expect(pins.map((s) => s.id)).toEqual(["gen-2"]);
  });
});

describe("ScheduleActionCard & TaskProjectPicker", () => {
  it("renders ScheduleActionCard and triggers quick actions", async () => {
    const onInspect = vi.fn();
    const onRunNow = vi.fn().mockResolvedValue(undefined);
    const onToggle = vi.fn().mockResolvedValue(undefined);
    render(
      <ScheduleActionCard
        event={{
          kind: "schedule_action",
          action: "created",
          task_id: "task-1",
          task_name: "每日巡检",
          schedule_summary: "每个工作日 09:30",
          timezone: "Asia/Shanghai",
          session_mode: "new_session",
          status: "enabled",
        }}
        liveTask={makeTask()}
        onInspect={onInspect}
        onRunNow={onRunNow}
        onToggleEnabled={onToggle}
      />,
    );
    expect(screen.getByText("已创建定时任务")).toBeTruthy();
    expect(screen.getByText("每日巡检")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /查看详情/ }));
    expect(onInspect).toHaveBeenCalledWith("task-1");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /立即运行/ }));
    });
    expect(onRunNow).toHaveBeenCalledWith("task-1");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /暂停/ }));
    });
    expect(onToggle).toHaveBeenCalledWith("task-1", false);
  });

  it("scopes TaskProjectPicker to active host and exposes project-less option", () => {
    const onSelect = vi.fn();
    const onClear = vi.fn();
    const onAdd = vi.fn();
    render(
      <TaskProjectPicker
        hostId="local"
        allowProjectless
        disabled={false}
        hosts={[
          { id: "local", name: "本机", ssh: null, server_path: null },
          { id: "ssh-1", name: "devbox", ssh: "devbox", server_path: null },
        ]}
        projects={[
          {
            id: "p1",
            hostId: "local",
            name: "continue",
            path: "/tmp/continue",
          },
          { id: "p2", hostId: "ssh-1", name: "remote-repo", path: "/srv/repo" },
        ]}
        onSelect={onSelect}
        onClearProject={onClear}
        onAddProject={onAdd}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "选择任务项目" }));
    expect(screen.getByText("continue")).toBeTruthy();
    expect(screen.queryByText("remote-repo")).toBeNull();
    fireEvent.click(screen.getByText("不在项目中工作"));
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});
