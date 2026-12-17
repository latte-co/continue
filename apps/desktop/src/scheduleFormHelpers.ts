import type {
  Effort,
  ProviderSelection,
  ScheduleMisfirePolicy,
  ScheduleNotifyPolicy,
  ScheduleOverlapPolicy,
  ScheduleSessionMode,
  ScheduleSpec,
  ScheduledTask,
  ScheduledTaskInput,
} from "./protocol";
import { detectBrowserTimezone } from "./useSchedules";

export type ScheduleBuilderMode = "interval" | "recurring" | "once" | "cron";
export type RecurringFrequency = "daily" | "weekly" | "monthly";
export type IntervalUnit = "seconds" | "minutes" | "hours" | "days";
export type DurationUnit = "seconds" | "minutes";

export interface ScheduleFormState {
  hostId: string;
  name: string;
  prompt: string;
  mode: ScheduleBuilderMode;
  intervalValue: number;
  intervalUnit: IntervalUnit;
  recurringFreq: RecurringFrequency;
  recurringTime: string; // "HH:MM"
  recurringWeekdays: number[]; // 0=Sun .. 6=Sat
  recurringMonthDay: number; // 1..31
  onceDateTime: string; // "YYYY-MM-DDTHH:MM" interpreted in `timezone`
  /** Exact original one-shot timestamp preserved across non-time edits (e.g. sub-minute seconds). */
  preservedOnce: { dateTime: string; timezone: string; runAt: number } | null;
  cronExpression: string;
  timezone: string;
  projectId: string; // "" = unbound (no project)
  agent: string;
  model: string;
  effort: Effort | "";
  permissionMode: string;
  providerSelection: ProviderSelection | null;
  providerName: string;
  sessionMode: ScheduleSessionMode;
  targetSessionId: string;
  overlapPolicy: ScheduleOverlapPolicy;
  misfireKind: "skip" | "run_once";
  misfireGraceValue: number;
  misfireGraceUnit: DurationUnit;
  timeoutValue: number;
  timeoutUnit: DurationUnit;
  maxRuns: string; // "" = unlimited
  expiresAt: number | null; // Unix epoch seconds, null = no expiry
  maxConsecutiveFailures: number;
  notifyPolicy: ScheduleNotifyPolicy;
  enabled: boolean;
}

export interface ScheduleTemplate {
  id: string;
  label: string;
  name: string;
  prompt: string;
  mode: ScheduleBuilderMode;
  recurringFreq?: RecurringFrequency;
  recurringTime?: string;
  recurringWeekdays?: number[];
  intervalValue?: number;
  intervalUnit?: IntervalUnit;
  sessionMode?: ScheduleSessionMode;
}

export const SCHEDULE_TEMPLATES: ScheduleTemplate[] = [
  {
    id: "daily-digest",
    label: "每日信息摘要",
    name: "每日要点整理",
    prompt: "整理今天值得关注的关键进展与待办事项，用简洁条目输出。",
    mode: "recurring",
    recurringFreq: "daily",
    recurringTime: "09:00",
    sessionMode: "new_session",
  },
  {
    id: "weekday-review",
    label: "工作日代码巡检",
    name: "工作日 PR 风险巡检",
    prompt:
      "检查最近 24 小时的代码变更和未合并 PR，汇总潜在风险、回归点与建议动作。",
    mode: "recurring",
    recurringFreq: "weekly",
    recurringTime: "09:30",
    recurringWeekdays: [1, 2, 3, 4, 5],
    sessionMode: "dedicated_session",
  },
  {
    id: "interval-check",
    label: "定时状态巡检",
    name: "定时状态巡检",
    prompt: "检查当前任务/服务运行状态，如有异常给出定位线索与恢复建议。",
    mode: "interval",
    intervalValue: 30,
    intervalUnit: "minutes",
    sessionMode: "dedicated_session",
  },
  {
    id: "once-followup",
    label: "一次性提醒",
    name: "一次性跟进任务",
    prompt: "跟进并汇总此前约定的事项进展，给出下一步建议。",
    mode: "once",
    sessionMode: "new_session",
  },
];

export const COMMON_TIMEZONES: { value: string; label: string }[] = [
  { value: "Asia/Shanghai", label: "Asia/Shanghai (UTC+8)" },
  { value: "Asia/Tokyo", label: "Asia/Tokyo (UTC+9)" },
  { value: "Asia/Singapore", label: "Asia/Singapore (UTC+8)" },
  { value: "America/Los_Angeles", label: "America/Los_Angeles (PT)" },
  { value: "America/New_York", label: "America/New_York (ET)" },
  { value: "Europe/London", label: "Europe/London (UK)" },
  { value: "Europe/Berlin", label: "Europe/Berlin (CET)" },
  { value: "UTC", label: "UTC" },
];

export function timezoneOptions(currentTz?: string) {
  const browserTz = detectBrowserTimezone();
  const seen = new Set<string>();
  const result: { value: string; label: string }[] = [];
  const push = (value: string, label?: string) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    result.push({ value, label: label ?? value });
  };
  if (currentTz) {
    const match = COMMON_TIMEZONES.find((t) => t.value === currentTz);
    push(currentTz, match?.label ?? currentTz);
  }
  const browserMatch = COMMON_TIMEZONES.find((t) => t.value === browserTz);
  push(browserTz, browserMatch?.label ?? `${browserTz} (本机)`);
  for (const tz of COMMON_TIMEZONES) push(tz.value, tz.label);
  return result;
}

export function pad2(n: number): string {
  return String(Math.floor(Math.max(0, n))).padStart(2, "0");
}

function getTimeZoneDateParts(
  utcMs: number,
  timeZone: string,
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} | null {
  try {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    const parts = formatter.formatToParts(new Date(utcMs));
    const lookup = (type: Intl.DateTimeFormatPartTypes) =>
      Number(parts.find((p) => p.type === type)?.value ?? NaN);
    const year = lookup("year");
    const month = lookup("month");
    const day = lookup("day");
    const rawHour = lookup("hour");
    const hour = rawHour === 24 ? 0 : rawHour;
    const minute = lookup("minute");
    const second = lookup("second");
    if (
      !Number.isFinite(year) ||
      !Number.isFinite(month) ||
      !Number.isFinite(day) ||
      !Number.isFinite(hour) ||
      !Number.isFinite(minute) ||
      !Number.isFinite(second)
    ) {
      return null;
    }
    return { year, month, day, hour, minute, second };
  } catch {
    return null;
  }
}

function timeZoneOffsetMs(utcMs: number, timeZone: string): number | null {
  const parts = getTimeZoneDateParts(utcMs, timeZone);
  if (!parts) return null;
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  // Truncate sub-second ms on utcMs so offset is an exact integer number of seconds.
  const truncatedUtcMs = Math.floor(utcMs / 1000) * 1000;
  return asUtc - truncatedUtcMs;
}

export function formatDateTimeLocalInput(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/**
 * Format a Unix epoch timestamp (seconds) into a `YYYY-MM-DDTHH:MM` wall-clock string
 * in the selected IANA timezone (independent of the browser's local timezone).
 */
export function formatEpochInTimeZoneForInput(
  epochSecs: number,
  timeZone: string,
): string {
  const tz = timeZone.trim() || detectBrowserTimezone();
  const parts = getTimeZoneDateParts(epochSecs * 1000, tz);
  if (!parts) {
    return formatDateTimeLocalInput(new Date(epochSecs * 1000));
  }
  return `${String(parts.year).padStart(4, "0")}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

/**
 * Parse a `YYYY-MM-DDTHH:MM` (or `YYYY-MM-DDTHH:MM:SS`) wall-clock string strictly
 * in the selected IANA timezone and return Unix epoch seconds (UTC).
 *
 * Matches server `chrono_tz` (`cron::parse_once_timestamp`) semantics:
 * - Non-existent DST spring-forward gap times return `null` (rejected).
 * - Ambiguous DST fall-back overlap times resolve to the earliest occurrence.
 */
export function parseDateTimeInputInTimeZone(
  dateTimeLocal: string,
  timeZone: string,
): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    dateTimeLocal.trim(),
  );
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  const tz = timeZone.trim() || detectBrowserTimezone();
  const wallAsUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  // Verify calendar date didn't overflow (e.g. Feb 30).
  const checkDate = new Date(wallAsUtcMs);
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() + 1 !== month ||
    checkDate.getUTCDate() !== day
  ) {
    return null;
  }
  // Probe offsets across ±24h so every possible offset around a DST transition is tested.
  const offsets = new Set<number>();
  for (const probeMs of [
    wallAsUtcMs - 86_400_000,
    wallAsUtcMs,
    wallAsUtcMs + 86_400_000,
  ]) {
    const off = timeZoneOffsetMs(probeMs, tz);
    if (off !== null) offsets.add(off);
  }
  if (offsets.size === 0) return null;

  const validInstants: number[] = [];
  for (const offset of offsets) {
    const candidateMs = wallAsUtcMs - offset;
    const parts = getTimeZoneDateParts(candidateMs, tz);
    if (
      parts &&
      parts.year === year &&
      parts.month === month &&
      parts.day === day &&
      parts.hour === hour &&
      parts.minute === minute &&
      parts.second === second
    ) {
      validInstants.push(candidateMs);
    }
  }
  if (validInstants.length === 0) {
    // Non-existent local time inside a DST spring-forward gap: reject.
    return null;
  }
  validInstants.sort((a, b) => a - b);
  return Math.floor(validInstants[0] / 1000);
}

function addCalendarDay(
  year: number,
  month: number,
  day: number,
): {
  year: number;
  month: number;
  day: number;
} {
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return {
    year: next.getUTCFullYear(),
    month: next.getUTCMonth() + 1,
    day: next.getUTCDate(),
  };
}

export function computeOnceQuickDateTime(
  preset: number | "tonight" | "tomorrow_morning",
  timeZone: string,
  nowMs = Date.now(),
): string {
  const tz = timeZone.trim() || detectBrowserTimezone();
  if (typeof preset === "number") {
    const targetSecs = Math.floor((nowMs + preset * 60_000) / 1000);
    return formatEpochInTimeZoneForInput(targetSecs - (targetSecs % 60), tz);
  }
  const nowParts = getTimeZoneDateParts(nowMs, tz);
  if (!nowParts) {
    const fallback = new Date(nowMs + 3600_000);
    fallback.setSeconds(0, 0);
    return formatDateTimeLocalInput(fallback);
  }
  if (preset === "tonight") {
    const tonightStr = `${String(nowParts.year).padStart(4, "0")}-${pad2(nowParts.month)}-${pad2(nowParts.day)}T20:00`;
    const tonightSecs = parseDateTimeInputInTimeZone(tonightStr, tz);
    if (tonightSecs !== null && tonightSecs * 1000 > nowMs + 60_000) {
      return tonightStr;
    }
    const next = addCalendarDay(nowParts.year, nowParts.month, nowParts.day);
    return `${String(next.year).padStart(4, "0")}-${pad2(next.month)}-${pad2(next.day)}T20:00`;
  }
  const next = addCalendarDay(nowParts.year, nowParts.month, nowParts.day);
  return `${String(next.year).padStart(4, "0")}-${pad2(next.month)}-${pad2(next.day)}T09:00`;
}

export function defaultOnceDateTime(
  offsetMins = 60,
  timeZone = detectBrowserTimezone(),
): string {
  return computeOnceQuickDateTime(offsetMins, timeZone);
}

/**
 * Attempt to parse a simple 5-field Cron expression back into visual `recurring` fields.
 * Returns null for complex expressions (lists of hours, steps, ranges across months, etc.).
 */
export function parseSimpleCron(expr: string): {
  freq: RecurringFrequency;
  time: string;
  weekdays: number[];
  monthDay: number;
} | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minStr, hourStr, domStr, monStr, dowStr] = parts;
  if (!/^\d+$/.test(minStr) || !/^\d+$/.test(hourStr) || monStr !== "*") {
    return null;
  }
  const min = Number(minStr);
  const hour = Number(hourStr);
  if (min < 0 || min > 59 || hour < 0 || hour > 23) return null;
  const time = `${pad2(hour)}:${pad2(min)}`;

  if (domStr === "*" && dowStr === "*") {
    return { freq: "daily", time, weekdays: [1, 2, 3, 4, 5], monthDay: 1 };
  }
  if (domStr === "*" && dowStr !== "*") {
    const days = new Set<number>();
    for (const seg of dowStr.split(",")) {
      const range = /^(\d)-(\d)$/.exec(seg);
      if (range) {
        const a = Number(range[1]);
        const b = Number(range[2]);
        if (a > b || a < 0 || b > 7) return null;
        for (let d = a; d <= b; d++) days.add(d === 7 ? 0 : d);
      } else if (/^\d$/.test(seg)) {
        const d = Number(seg);
        if (d < 0 || d > 7) return null;
        days.add(d === 7 ? 0 : d);
      } else {
        return null;
      }
    }
    if (days.size === 0) return null;
    return {
      freq: "weekly",
      time,
      weekdays: [...days].sort((a, b) => a - b),
      monthDay: 1,
    };
  }
  if (/^\d+$/.test(domStr) && dowStr === "*") {
    const dom = Number(domStr);
    if (dom < 1 || dom > 31) return null;
    return {
      freq: "monthly",
      time,
      weekdays: [1, 2, 3, 4, 5],
      monthDay: dom,
    };
  }
  return null;
}

export function buildCronFromRecurring(
  freq: RecurringFrequency,
  time: string,
  weekdays: number[],
  monthDay: number,
): string {
  const [hRaw, mRaw] = time.split(":");
  const h = Math.min(23, Math.max(0, Number(hRaw) || 0));
  const m = Math.min(59, Math.max(0, Number(mRaw) || 0));
  if (freq === "daily") {
    return `${m} ${h} * * *`;
  }
  if (freq === "monthly") {
    const dom = Math.min(31, Math.max(1, Math.round(monthDay) || 1));
    return `${m} ${h} ${dom} * *`;
  }
  const unique = [...new Set(weekdays)]
    .filter((d) => d >= 0 && d <= 6)
    .sort((a, b) => a - b);
  if (unique.length === 0 || unique.length === 7) {
    return `${m} ${h} * * *`;
  }
  if (unique.join(",") === "1,2,3,4,5") {
    return `${m} ${h} * * 1-5`;
  }
  return `${m} ${h} * * ${unique.join(",")}`;
}

export function buildSpecFromForm(
  state: ScheduleFormState,
): ScheduleSpec | null {
  if (state.mode === "interval") {
    const mult =
      state.intervalUnit === "days"
        ? 86400
        : state.intervalUnit === "hours"
          ? 3600
          : state.intervalUnit === "minutes"
            ? 60
            : 1;
    const secs = Math.round((Number(state.intervalValue) || 0) * mult);
    if (secs < 60) return null;
    return { kind: "interval", every_secs: secs };
  }
  if (state.mode === "recurring") {
    return {
      kind: "cron",
      expression: buildCronFromRecurring(
        state.recurringFreq,
        state.recurringTime,
        state.recurringWeekdays,
        state.recurringMonthDay,
      ),
    };
  }
  if (state.mode === "once") {
    if (!state.onceDateTime) return null;
    if (
      state.preservedOnce &&
      state.preservedOnce.dateTime === state.onceDateTime &&
      state.preservedOnce.timezone === state.timezone
    ) {
      return { kind: "once", run_at: state.preservedOnce.runAt };
    }
    const runAt = parseDateTimeInputInTimeZone(
      state.onceDateTime,
      state.timezone,
    );
    if (runAt === null || !Number.isFinite(runAt)) return null;
    return { kind: "once", run_at: runAt };
  }
  const expr = state.cronExpression.trim();
  if (!expr) return null;
  return { kind: "cron", expression: expr };
}

export function buildTaskInputFromForm(
  state: ScheduleFormState,
): ScheduledTaskInput {
  const spec = buildSpecFromForm(state);
  if (!spec) {
    if (state.mode === "once" && state.onceDateTime.trim()) {
      throw new Error(
        "该时间落入夏令时跳变缺失区间或格式无效，请调整时间后再保存",
      );
    }
    throw new Error("请填写有效的触发时间或周期");
  }
  const graceMult = state.misfireGraceUnit === "minutes" ? 60 : 1;
  const misfire: ScheduleMisfirePolicy =
    state.misfireKind === "run_once"
      ? {
          kind: "run_once",
          grace_secs: Math.max(
            60,
            Math.round(state.misfireGraceValue * graceMult),
          ),
        }
      : { kind: "skip" };
  const timeoutMult = state.timeoutUnit === "minutes" ? 60 : 1;
  const timeoutSecs = Math.max(
    60,
    Math.min(14400, Math.round(state.timeoutValue * timeoutMult)),
  );
  const parsedMaxRuns = state.maxRuns.trim()
    ? Math.floor(Number(state.maxRuns.trim()))
    : null;
  const validMaxRuns =
    parsedMaxRuns !== null &&
    Number.isFinite(parsedMaxRuns) &&
    parsedMaxRuns > 0
      ? parsedMaxRuns
      : undefined;
  const overlapPolicy =
    state.sessionMode === "new_session" && state.overlapPolicy === "queue"
      ? "skip"
      : state.overlapPolicy;
  return {
    name: state.name.trim(),
    prompt: state.prompt.trim(),
    spec,
    timezone: state.timezone.trim() || detectBrowserTimezone(),
    ...(state.projectId ? { project_id: state.projectId } : {}),
    agent: state.agent || "claude",
    ...(state.model.trim() ? { model: state.model.trim() } : {}),
    ...(state.effort ? { effort: state.effort } : {}),
    ...(state.permissionMode ? { permission_mode: state.permissionMode } : {}),
    ...(state.providerSelection
      ? { provider_selection: state.providerSelection }
      : {}),
    ...(state.providerName ? { provider_name: state.providerName } : {}),
    session_mode: state.sessionMode,
    ...(state.sessionMode === "target_session" && state.targetSessionId
      ? { target_session_id: state.targetSessionId }
      : {}),
    overlap_policy: overlapPolicy,
    misfire_policy: misfire,
    timeout_secs: timeoutSecs,
    ...(validMaxRuns !== undefined ? { max_runs: validMaxRuns } : {}),
    ...(state.expiresAt !== null && Number.isFinite(state.expiresAt)
      ? { expires_at: state.expiresAt }
      : {}),
    max_consecutive_failures: Math.max(
      1,
      Math.min(50, Math.round(state.maxConsecutiveFailures)),
    ),
    notify_policy: state.notifyPolicy,
    enabled: state.enabled,
  };
}

export function createInitialFormState(defaults?: {
  hostId?: string;
  projectId?: string;
  agent?: string;
  model?: string;
  effort?: Effort | "";
  permissionMode?: string;
  providerSelection?: ProviderSelection | null;
  providerName?: string;
  prompt?: string;
  name?: string;
  sessionMode?: ScheduleSessionMode;
  targetSessionId?: string;
  timezone?: string;
}): ScheduleFormState {
  const tz = defaults?.timezone?.trim() || detectBrowserTimezone();
  return {
    hostId: defaults?.hostId || "local",
    name: defaults?.name ?? "",
    prompt: defaults?.prompt ?? "",
    mode: "recurring",
    intervalValue: 30,
    intervalUnit: "minutes",
    recurringFreq: "weekly",
    recurringTime: "09:00",
    recurringWeekdays: [1, 2, 3, 4, 5],
    recurringMonthDay: 1,
    onceDateTime: defaultOnceDateTime(60, tz),
    preservedOnce: null,
    cronExpression: "0 9 * * 1-5",
    timezone: tz,
    projectId: defaults?.projectId ?? "",
    agent: defaults?.agent || "claude",
    model: defaults?.model ?? "",
    effort: defaults?.effort ?? "",
    permissionMode: defaults?.permissionMode ?? "",
    providerSelection: defaults?.providerSelection ?? null,
    providerName: defaults?.providerName ?? "",
    sessionMode: defaults?.sessionMode ?? "new_session",
    targetSessionId: defaults?.targetSessionId ?? "",
    overlapPolicy: "skip",
    misfireKind: "skip",
    misfireGraceValue: 60,
    misfireGraceUnit: "minutes",
    timeoutValue: 30,
    timeoutUnit: "minutes",
    maxRuns: "",
    expiresAt: null,
    maxConsecutiveFailures: 5,
    notifyPolicy: "errors_and_waiting",
    enabled: true,
  };
}

export function formStateFromTask(
  hostId: string,
  task: ScheduledTask,
): ScheduleFormState {
  const tz = task.timezone || detectBrowserTimezone();
  const base = createInitialFormState({
    hostId,
    projectId: task.project_id ?? "",
    agent: task.agent,
    model: task.model ?? "",
    effort: task.effort ?? "",
    permissionMode: task.permission_mode ?? "",
    providerSelection: task.provider_selection ?? null,
    providerName: task.provider_name ?? "",
    prompt: task.prompt,
    name: task.name,
    sessionMode: task.session_mode,
    targetSessionId: task.target_session_id ?? "",
    timezone: tz,
  });
  base.overlapPolicy = task.overlap_policy;
  if (task.misfire_policy.kind === "run_once") {
    base.misfireKind = "run_once";
    const graceSecs = task.misfire_policy.grace_secs ?? 3600;
    if (graceSecs % 60 === 0) {
      base.misfireGraceUnit = "minutes";
      base.misfireGraceValue = Math.max(1, graceSecs / 60);
    } else {
      base.misfireGraceUnit = "seconds";
      base.misfireGraceValue = Math.max(60, graceSecs);
    }
  } else {
    base.misfireKind = "skip";
  }
  const rawTimeout = task.timeout_secs || 1800;
  if (rawTimeout % 60 === 0) {
    base.timeoutUnit = "minutes";
    base.timeoutValue = Math.max(1, rawTimeout / 60);
  } else {
    base.timeoutUnit = "seconds";
    base.timeoutValue = Math.max(60, rawTimeout);
  }
  base.maxRuns = task.max_runs != null ? String(task.max_runs) : "";
  base.expiresAt = task.expires_at ?? null;
  base.maxConsecutiveFailures = task.max_consecutive_failures || 5;
  base.notifyPolicy = task.notify_policy;
  base.enabled = task.status === "enabled";

  if (task.spec.kind === "interval") {
    base.mode = "interval";
    const s = task.spec.every_secs;
    if (s % 86400 === 0) {
      base.intervalUnit = "days";
      base.intervalValue = s / 86400;
    } else if (s % 3600 === 0) {
      base.intervalUnit = "hours";
      base.intervalValue = s / 3600;
    } else if (s % 60 === 0) {
      base.intervalUnit = "minutes";
      base.intervalValue = Math.max(1, s / 60);
    } else {
      base.intervalUnit = "seconds";
      base.intervalValue = Math.max(60, s);
    }
  } else if (task.spec.kind === "once") {
    base.mode = "once";
    const formatted = formatEpochInTimeZoneForInput(task.spec.run_at, tz);
    base.onceDateTime = formatted;
    base.preservedOnce = {
      dateTime: formatted,
      timezone: tz,
      runAt: task.spec.run_at,
    };
  } else {
    const simple = parseSimpleCron(task.spec.expression);
    if (simple) {
      base.mode = "recurring";
      base.recurringFreq = simple.freq;
      base.recurringTime = simple.time;
      base.recurringWeekdays = simple.weekdays;
      base.recurringMonthDay = simple.monthDay;
      base.cronExpression = task.spec.expression;
    } else {
      base.mode = "cron";
      base.cronExpression = task.spec.expression;
    }
  }
  return base;
}

export function scheduleStatusLabel(status: ScheduledTask["status"]): string {
  switch (status) {
    case "enabled":
      return "已启用";
    case "paused":
      return "已暂停";
    case "auto_paused":
      return "异常自动暂停";
    case "completed":
      return "已完成";
  }
}

export function runStatusLabel(
  status: ScheduledTask["last_run_status"],
): string {
  switch (status) {
    case "running":
      return "执行中";
    case "waiting":
      return "等待审批";
    case "completed":
      return "成功";
    case "failed":
      return "失败";
    case "stopped":
      return "已停止";
    case "timed_out":
      return "超时";
    case "skipped":
      return "已跳过";
    case "unknown":
      return "结果待确认";
    default:
      return "未运行";
  }
}
