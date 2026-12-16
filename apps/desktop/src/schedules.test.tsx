// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "./api";
import { useSchedules } from "./useSchedules";
import {
  buildCronFromRecurring,
  buildSpecFromForm,
  buildTaskInputFromForm,
  computeOnceQuickDateTime,
  createInitialFormState,
  formatEpochInTimeZoneForInput,
  formStateFromTask,
  parseDateTimeInputInTimeZone,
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

describe("Schedule form review regressions (fidelity, IANA timezone, provider, delete)", () => {
  it("preserves max_runs, expires_at, sub-minute every_secs, timeout_secs, and grace_secs when renaming", () => {
    const task = makeTask({
      name: "Original Name",
      spec: { kind: "interval", every_secs: 90 },
      timeout_secs: 90,
      max_runs: 3,
      expires_at: 2_000_000_000,
      misfire_policy: { kind: "run_once", grace_secs: 90 },
      provider_selection: { mode: "provider", provider_id: "prov-1" },
      provider_name: "My App Provider",
    });
    const loaded = formStateFromTask("local", task);
    const renamed = { ...loaded, name: "Renamed Only" };
    const input = buildTaskInputFromForm(renamed);

    expect(input.name).toBe("Renamed Only");
    expect(input.max_runs).toBe(3);
    expect(input.expires_at).toBe(2_000_000_000);
    expect(input.spec).toEqual({ kind: "interval", every_secs: 90 });
    expect(input.timeout_secs).toBe(90);
    expect(input.misfire_policy).toEqual({ kind: "run_once", grace_secs: 90 });
    expect(input.provider_selection).toEqual({
      mode: "provider",
      provider_id: "prov-1",
    });
    expect(input.provider_name).toBe("My App Provider");
  });

  it("preserves sub-minute seconds on one-shot tasks when only renaming", () => {
    // 2027-01-10 09:00:45 America/New_York (EST, UTC-5) == 2027-01-10T14:00:45Z
    const exactRunAt = Date.UTC(2027, 0, 10, 14, 0, 45) / 1000;
    const task = makeTask({
      name: "One-Shot With Seconds",
      timezone: "America/New_York",
      spec: { kind: "once", run_at: exactRunAt },
    });
    const loaded = formStateFromTask("local", task);
    expect(loaded.onceDateTime).toBe("2027-01-10T09:00");
    const renamed = { ...loaded, name: "Renamed One-Shot" };
    const input = buildTaskInputFromForm(renamed);
    expect(input.spec).toEqual({ kind: "once", run_at: exactRunAt });
  });

  it("rejects non-existent DST spring-forward times and chooses earliest occurrence on fall-back overlap", () => {
    // America/New_York 2027-03-14 02:00 -> 03:00 spring forward: 02:30 does not exist!
    expect(
      parseDateTimeInputInTimeZone("2027-03-14T02:30", "America/New_York"),
    ).toBeNull();
    const gapForm = createInitialFormState({
      timezone: "America/New_York",
      prompt: "Run at invalid gap time",
    });
    gapForm.mode = "once";
    gapForm.onceDateTime = "2027-03-14T02:30";
    expect(buildSpecFromForm(gapForm)).toBeNull();
    expect(() => buildTaskInputFromForm(gapForm)).toThrow(/夏令时/);

    // Europe/Berlin 2027-10-31 03:00 -> 02:00 fall back: 02:30 occurs twice (00:30Z CEST, 01:30Z CET).
    // Must match server chrono_tz `LocalResult::Ambiguous(earliest, _)` -> 00:30Z.
    expect(
      parseDateTimeInputInTimeZone("2027-10-31T02:30", "Europe/Berlin"),
    ).toBe(Date.UTC(2027, 9, 31, 0, 30, 0) / 1000);
  });

  it("interprets and formats one-shot datetimes strictly in the selected IANA timezone (winter & DST)", () => {
    // 2027-01-10 09:00 America/New_York (EST, UTC-5) == 2027-01-10T14:00:00Z
    const winterEpoch = parseDateTimeInputInTimeZone(
      "2027-01-10T09:00",
      "America/New_York",
    );
    expect(winterEpoch).toBe(Date.UTC(2027, 0, 10, 14, 0, 0) / 1000);
    expect(
      formatEpochInTimeZoneForInput(winterEpoch!, "America/New_York"),
    ).toBe("2027-01-10T09:00");

    // 2027-07-10 09:00 America/New_York (EDT, UTC-4) == 2027-07-10T13:00:00Z
    const summerEpoch = parseDateTimeInputInTimeZone(
      "2027-07-10T09:00",
      "America/New_York",
    );
    expect(summerEpoch).toBe(Date.UTC(2027, 6, 10, 13, 0, 0) / 1000);
    expect(
      formatEpochInTimeZoneForInput(summerEpoch!, "America/New_York"),
    ).toBe("2027-07-10T09:00");

    // Form round-trip in America/New_York regardless of local browser timezone
    const form = createInitialFormState({ timezone: "America/New_York" });
    form.mode = "once";
    form.onceDateTime = "2027-01-10T09:00";
    expect(buildSpecFromForm(form)).toEqual({
      kind: "once",
      run_at: Date.UTC(2027, 0, 10, 14, 0, 0) / 1000,
    });

    // Quick-pick "tonight" at 2027-01-10T15:00Z (10:00 AM New York) -> 2027-01-10T20:00 NY
    expect(
      computeOnceQuickDateTime(
        "tonight",
        "America/New_York",
        Date.UTC(2027, 0, 10, 15, 0, 0),
      ),
    ).toBe("2027-01-10T20:00");
    // Quick-pick "tomorrow_morning" at 2027-01-10T15:00Z -> 2027-01-11T09:00 NY
    expect(
      computeOnceQuickDateTime(
        "tomorrow_morning",
        "America/New_York",
        Date.UTC(2027, 0, 10, 15, 0, 0),
      ),
    ).toBe("2027-01-11T09:00");
  });

  it("preserves providerSelection from session defaults and forbids new_session + queue", () => {
    const form = createInitialFormState({
      agent: "claude",
      providerSelection: { mode: "provider", provider_id: "locked-prov" },
      providerName: "Locked Provider",
      sessionMode: "new_session",
      prompt: "Check build",
    });
    form.overlapPolicy = "queue";
    const input = buildTaskInputFromForm(form);
    expect(input.provider_selection).toEqual({
      mode: "provider",
      provider_id: "locked-prov",
    });
    expect(input.provider_name).toBe("Locked Provider");
    expect(input.overlap_policy).toBe("skip");
  });

  it("useSchedules.deleteTask accepts real server scheduled_task response without throwing", async () => {
    const deletedTask = makeTask({ id: "task-del-1" });
    const reqSpy = vi
      .spyOn(api, "request")
      .mockImplementation(async (_h, req) => {
        if (req.method === "list_scheduled_tasks") {
          return { kind: "scheduled_tasks", tasks: [deletedTask] };
        }
        if (req.method === "delete_scheduled_task") {
          return { kind: "scheduled_task", task: deletedTask };
        }
        return { kind: "ok" };
      });
    try {
      const { result } = renderHook(() =>
        useSchedules({
          hosts: [{ id: "local", name: "本机", ssh: null, server_path: null }],
          isHostConnected: () => true,
          hostSupportsSchedules: () => true,
          hostConnectionVersions: { local: 1 },
        }),
      );
      await act(async () => {
        await expect(
          result.current.deleteTask("local", "task-del-1"),
        ).resolves.toBeUndefined();
      });
    } finally {
      reqSpy.mockRestore();
    }
  });
});
