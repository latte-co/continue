import { useEffect, useMemo, useRef, useState } from "react";
import { Clock, Sparkles } from "lucide-react";
import {
  Badge,
  Button,
  ChoiceGroup,
  Disclosure,
  Field,
  NoticeBanner,
  Segmented,
  Select,
  TextArea,
  TextInput,
  Well,
} from "./ui";
import type { Host } from "./api";
import type { HostedProject } from "./projectCatalog";
import type {
  AgentInfo,
  Effort,
  SchedulePreview,
  ScheduledTaskInput,
} from "./protocol";
import {
  SCHEDULE_TEMPLATES,
  buildSpecFromForm,
  buildTaskInputFromForm,
  formatDateTimeLocalInput,
  timezoneOptions,
  type IntervalUnit,
  type RecurringFrequency,
  type ScheduleBuilderMode,
  type ScheduleFormState,
} from "./scheduleFormHelpers";
import { formatEpochLocal } from "./useSchedules";
import { agentDisplayName } from "./composerActions";

const WEEKDAY_BUTTONS: { day: number; label: string }[] = [
  { day: 1, label: "一" },
  { day: 2, label: "二" },
  { day: 3, label: "三" },
  { day: 4, label: "四" },
  { day: 5, label: "五" },
  { day: 6, label: "六" },
  { day: 0, label: "日" },
];

const INTERVAL_PRESETS: { label: string; value: number; unit: IntervalUnit }[] =
  [
    { label: "5 分钟", value: 5, unit: "minutes" },
    { label: "15 分钟", value: 15, unit: "minutes" },
    { label: "30 分钟", value: 30, unit: "minutes" },
    { label: "1 小时", value: 1, unit: "hours" },
    { label: "6 小时", value: 6, unit: "hours" },
  ];

const ELEVATED_PERMISSION_MODES = new Set([
  "bypassPermissions",
  "danger-full-access",
  "full-access",
  "dontAsk",
  "yolo",
]);

export function ScheduleEditorForm({
  initialState,
  editing,
  hosts,
  projects,
  hostAgents,
  hostSupportsSchedules,
  previewSchedule,
  focusScheduleTime = false,
  submitLabel,
  busy = false,
  error = "",
  onCancel,
  onSubmit,
}: {
  initialState: ScheduleFormState;
  editing: boolean;
  hosts: Host[];
  projects: HostedProject[];
  hostAgents: (hostId: string) => AgentInfo[];
  hostSupportsSchedules: (hostId: string) => boolean;
  previewSchedule: (
    hostId: string,
    spec: NonNullable<ReturnType<typeof buildSpecFromForm>>,
    timezone: string,
    count?: number,
  ) => Promise<SchedulePreview>;
  focusScheduleTime?: boolean;
  submitLabel?: string;
  busy?: boolean;
  error?: string;
  onCancel: () => void;
  onSubmit: (hostId: string, input: ScheduledTaskInput) => Promise<void>;
}) {
  const [form, setForm] = useState<ScheduleFormState>(initialState);
  const [preview, setPreview] = useState<SchedulePreview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [localError, setLocalError] = useState("");
  const timeInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setForm(initialState);
    setLocalError("");
  }, [initialState]);

  useEffect(() => {
    if (focusScheduleTime) {
      timeInputRef.current?.focus();
    }
  }, [focusScheduleTime]);

  const scopedProjects = useMemo(
    () => projects.filter((p) => p.hostId === form.hostId),
    [projects, form.hostId],
  );

  const agents = useMemo(() => {
    const list = hostAgents(form.hostId);
    if (list.length > 0) return list;
    return [
      {
        id: "claude",
        name: "Claude Code",
        available: true,
        detail: "",
        provider_protocols: [],
      } satisfies AgentInfo,
    ];
  }, [hostAgents, form.hostId]);

  const activeAgent = agents.find((a) => a.id === form.agent) ?? agents[0];
  const spec = useMemo(() => buildSpecFromForm(form), [form]);
  const specKey = useMemo(
    () => JSON.stringify([form.hostId, spec, form.timezone]),
    [form.hostId, spec, form.timezone],
  );

  useEffect(() => {
    if (!spec || !hostSupportsSchedules(form.hostId)) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setPreviewBusy(true);
      void previewSchedule(form.hostId, spec, form.timezone, 3)
        .then((res) => {
          if (!cancelled) setPreview(res);
        })
        .catch(() => {
          if (!cancelled) setPreview(null);
        })
        .finally(() => {
          if (!cancelled) setPreviewBusy(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    specKey,
    form.hostId,
    form.timezone,
    spec,
    hostSupportsSchedules,
    previewSchedule,
  ]);

  const tzOpts = useMemo(() => timezoneOptions(form.timezone), [form.timezone]);

  const hostOpts = useMemo(
    () =>
      hosts.map((h) => ({
        value: h.id,
        label: h.id === "local" ? "本机" : `SSH · ${h.name}`,
      })),
    [hosts],
  );

  const projectOpts = useMemo(
    () => [
      { value: "", label: "不绑定项目" },
      ...scopedProjects.map((p) => ({ value: p.id, label: p.name })),
    ],
    [scopedProjects],
  );

  const agentOpts = useMemo(
    () =>
      agents
        .filter((a) => a.available || a.id === form.agent)
        .map((a) => ({
          value: a.id,
          label: a.name || agentDisplayName(a.id),
          description: a.available ? undefined : "暂不可用",
        })),
    [agents, form.agent],
  );

  const permissionOpts = useMemo(() => {
    const base = [
      { value: "", label: "跟随默认权限" },
      { value: "default", label: "默认询问" },
      { value: "acceptEdits", label: "自动接受编辑" },
      { value: "plan", label: "只读规划（plan）" },
      { value: "bypassPermissions", label: "自动放行全部权限" },
    ];
    if (
      form.permissionMode &&
      !base.some((m) => m.value === form.permissionMode)
    ) {
      base.push({ value: form.permissionMode, label: form.permissionMode });
    }
    return base;
  }, [form.permissionMode]);

  const effortOpts: { value: Effort | ""; label: string }[] = [
    { value: "", label: "默认" },
    { value: "low", label: "低" },
    { value: "medium", label: "中" },
    { value: "high", label: "高" },
    { value: "xhigh", label: "极高" },
  ];

  const isElevatedPermission = ELEVATED_PERMISSION_MODES.has(
    form.permissionMode,
  );
  const isRemoteAppProvider =
    form.hostId !== "local" && form.providerSelection?.mode === "provider";

  function applyTemplate(tpl: (typeof SCHEDULE_TEMPLATES)[number]) {
    setForm((old) => ({
      ...old,
      name: tpl.name,
      prompt: tpl.prompt,
      mode: tpl.mode,
      recurringFreq: tpl.recurringFreq ?? old.recurringFreq,
      recurringTime: tpl.recurringTime ?? old.recurringTime,
      recurringWeekdays: tpl.recurringWeekdays ?? old.recurringWeekdays,
      intervalValue: tpl.intervalValue ?? old.intervalValue,
      intervalUnit: tpl.intervalUnit ?? old.intervalUnit,
      sessionMode: tpl.sessionMode ?? old.sessionMode,
    }));
  }

  function applyOnceQuick(offsetMins: number | "tonight" | "tomorrow_morning") {
    const d = new Date();
    if (typeof offsetMins === "number") {
      d.setTime(d.getTime() + offsetMins * 60_000);
    } else if (offsetMins === "tonight") {
      d.setHours(20, 0, 0, 0);
      if (d.getTime() <= Date.now() + 60_000) d.setDate(d.getDate() + 1);
    } else {
      d.setDate(d.getDate() + 1);
      d.setHours(9, 0, 0, 0);
    }
    d.setSeconds(0, 0);
    setForm((old) => ({ ...old, onceDateTime: formatDateTimeLocalInput(d) }));
  }

  function toggleWeekday(day: number) {
    setForm((old) => {
      const exists = old.recurringWeekdays.includes(day);
      const next = exists
        ? old.recurringWeekdays.filter((d) => d !== day)
        : [...old.recurringWeekdays, day].sort((a, b) => a - b);
      return {
        ...old,
        recurringWeekdays: next.length > 0 ? next : [day],
      };
    });
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setLocalError("");
    if (!form.prompt.trim()) {
      setLocalError("请填写要自动执行的任务指令");
      return;
    }
    if (preview && !preview.valid) {
      setLocalError(preview.error || "触发规则无效，请检查后再保存");
      return;
    }
    try {
      const input = buildTaskInputFromForm(form);
      await onSubmit(form.hostId, input);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  }

  const advancedSummary = [
    form.overlapPolicy === "skip"
      ? "重叠跳过"
      : form.overlapPolicy === "queue"
        ? "重叠排队"
        : "允许并发",
    form.misfireKind === "skip"
      ? "错过跳过"
      : `错过补跑 (${form.misfireGraceMins}m)`,
    `超时 ${form.timeoutMins}m`,
    `连续失败 ${form.maxConsecutiveFailures} 次暂停`,
  ].join(" · ");

  return (
    <form className="schedule-editor-form" onSubmit={handleSubmit}>
      {!editing && (
        <div className="schedule-template-bar" aria-label="快捷模板">
          <span className="schedule-template-label">
            <Sparkles size={13} />
            快速模板
          </span>
          <div className="schedule-template-chips">
            {SCHEDULE_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                className="schedule-chip"
                onClick={() => applyTemplate(tpl)}
              >
                {tpl.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {(error || localError) && (
        <NoticeBanner tone="danger">{error || localError}</NoticeBanner>
      )}

      <div className="schedule-form-section">
        <Field label="任务名称（选填）" hint="留空时将自动从指令首行提炼名称">
          <TextInput
            value={form.name}
            placeholder="例如：每日 PR 风险巡检"
            maxLength={100}
            onChange={(e) =>
              setForm((old) => ({ ...old, name: e.target.value }))
            }
          />
        </Field>

        <Field label="执行指令 *">
          <TextArea
            rows={4}
            value={form.prompt}
            placeholder="描述每次触发时希望 Agent 自动完成的工作，例如：总结过去 24 小时的代码提交和待处理 PR…"
            onChange={(e) =>
              setForm((old) => ({ ...old, prompt: e.target.value }))
            }
          />
        </Field>
      </div>

      <div className="schedule-form-section">
        <div className="schedule-section-head">
          <span className="schedule-section-title">触发计划</span>
          <Segmented
            label="调度模式"
            size="sm"
            value={form.mode}
            onChange={(mode) =>
              setForm((old) => ({
                ...old,
                mode: mode as ScheduleBuilderMode,
              }))
            }
            options={[
              { value: "interval", label: "间隔" },
              { value: "recurring", label: "定期" },
              { value: "once", label: "一次性" },
              { value: "cron", label: "Cron" },
            ]}
          />
        </div>

        {form.mode === "interval" && (
          <div className="schedule-builder-pane">
            <div className="schedule-inline-row">
              <span className="schedule-inline-label">每隔</span>
              <TextInput
                type="number"
                min={1}
                max={366}
                className="schedule-num-input"
                value={String(form.intervalValue)}
                onChange={(e) =>
                  setForm((old) => ({
                    ...old,
                    intervalValue: Math.max(1, Number(e.target.value) || 1),
                  }))
                }
              />
              <Select
                label="间隔单位"
                value={form.intervalUnit}
                onChange={(unit) =>
                  setForm((old) => ({
                    ...old,
                    intervalUnit: unit as IntervalUnit,
                  }))
                }
                options={[
                  { value: "minutes", label: "分钟" },
                  { value: "hours", label: "小时" },
                  { value: "days", label: "天" },
                ]}
              />
            </div>
            <div className="schedule-chip-row">
              {INTERVAL_PRESETS.map((preset) => {
                const active =
                  form.intervalValue === preset.value &&
                  form.intervalUnit === preset.unit;
                return (
                  <button
                    key={preset.label}
                    type="button"
                    className={`schedule-chip${active ? " active" : ""}`}
                    onClick={() =>
                      setForm((old) => ({
                        ...old,
                        intervalValue: preset.value,
                        intervalUnit: preset.unit,
                      }))
                    }
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {form.mode === "recurring" && (
          <div className="schedule-builder-pane">
            <div className="schedule-inline-row">
              <Segmented
                label="重复频率"
                size="sm"
                value={form.recurringFreq}
                onChange={(freq) =>
                  setForm((old) => ({
                    ...old,
                    recurringFreq: freq as RecurringFrequency,
                  }))
                }
                options={[
                  { value: "daily", label: "每天" },
                  { value: "weekly", label: "每周" },
                  { value: "monthly", label: "每月" },
                ]}
              />
              <input
                ref={timeInputRef}
                type="time"
                aria-label="触发时间"
                className="schedule-native-input"
                value={form.recurringTime}
                onChange={(e) =>
                  setForm((old) => ({
                    ...old,
                    recurringTime: e.target.value || "09:00",
                  }))
                }
              />
            </div>

            {form.recurringFreq === "weekly" && (
              <div className="schedule-weekday-row">
                <div
                  className="schedule-weekday-keys"
                  role="group"
                  aria-label="选择星期"
                >
                  {WEEKDAY_BUTTONS.map(({ day, label }) => {
                    const active = form.recurringWeekdays.includes(day);
                    return (
                      <button
                        key={day}
                        type="button"
                        aria-pressed={active}
                        className={`schedule-keycap${active ? " active" : ""}`}
                        onClick={() => toggleWeekday(day)}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
                <div className="schedule-chip-row">
                  <button
                    type="button"
                    className="schedule-chip"
                    onClick={() =>
                      setForm((old) => ({
                        ...old,
                        recurringWeekdays: [1, 2, 3, 4, 5],
                      }))
                    }
                  >
                    工作日
                  </button>
                  <button
                    type="button"
                    className="schedule-chip"
                    onClick={() =>
                      setForm((old) => ({
                        ...old,
                        recurringWeekdays: [0, 1, 2, 3, 4, 5, 6],
                      }))
                    }
                  >
                    每天
                  </button>
                </div>
              </div>
            )}

            {form.recurringFreq === "monthly" && (
              <div
                className="schedule-month-grid"
                role="group"
                aria-label="每月日期"
              >
                {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => {
                  const active = form.recurringMonthDay === day;
                  return (
                    <button
                      key={day}
                      type="button"
                      aria-pressed={active}
                      className={`schedule-day-cell${active ? " active" : ""}`}
                      onClick={() =>
                        setForm((old) => ({ ...old, recurringMonthDay: day }))
                      }
                    >
                      {day}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {form.mode === "once" && (
          <div className="schedule-builder-pane">
            <div className="schedule-chip-row">
              <button
                type="button"
                className="schedule-chip"
                onClick={() => applyOnceQuick(10)}
              >
                10 分钟后
              </button>
              <button
                type="button"
                className="schedule-chip"
                onClick={() => applyOnceQuick(60)}
              >
                1 小时后
              </button>
              <button
                type="button"
                className="schedule-chip"
                onClick={() => applyOnceQuick("tonight")}
              >
                今晚 20:00
              </button>
              <button
                type="button"
                className="schedule-chip"
                onClick={() => applyOnceQuick("tomorrow_morning")}
              >
                明早 09:00
              </button>
            </div>
            <input
              ref={timeInputRef}
              type="datetime-local"
              aria-label="一次性触发日期时间"
              className="schedule-native-input schedule-datetime-input"
              value={form.onceDateTime}
              onChange={(e) =>
                setForm((old) => ({ ...old, onceDateTime: e.target.value }))
              }
            />
          </div>
        )}

        {form.mode === "cron" && (
          <div className="schedule-builder-pane">
            <Field
              label="5 位 Cron 表达式"
              hint="格式：分 时 日 月 周（例如 0 9 * * 1-5 表示每个工作日 09:00）"
            >
              <TextInput
                className="schedule-mono"
                value={form.cronExpression}
                placeholder="0 9 * * 1-5"
                onChange={(e) =>
                  setForm((old) => ({
                    ...old,
                    cronExpression: e.target.value,
                  }))
                }
              />
            </Field>
          </div>
        )}

        <Field label="时区">
          <Select
            label="时区"
            value={form.timezone}
            onChange={(timezone) => setForm((old) => ({ ...old, timezone }))}
            options={tzOpts}
          />
        </Field>

        <Well className="schedule-preview-well">
          <div className="schedule-preview-header">
            <span className="schedule-preview-summary">
              <Clock size={14} />
              {previewBusy
                ? "正在计算未来触发时间…"
                : preview
                  ? preview.valid
                    ? preview.summary
                    : preview.error || "触发规则无效"
                  : "配置触发规则后预览未来执行时间"}
            </span>
            {preview?.normalized_expr && (
              <Badge tone="neutral">{preview.normalized_expr}</Badge>
            )}
          </div>
          {preview?.valid && preview.next_runs.length > 0 && (
            <div className="schedule-preview-runs">
              <span className="schedule-preview-label">未来触发：</span>
              {preview.next_runs.map((ts, idx) => (
                <span key={`${ts}-${idx}`} className="schedule-preview-time">
                  {formatEpochLocal(ts, preview.timezone)}
                </span>
              ))}
            </div>
          )}
        </Well>
      </div>

      <div className="schedule-form-section">
        <span className="schedule-section-title">执行环境</span>
        <div className="schedule-grid-2">
          <Field label="执行主机">
            <Select
              label="执行主机"
              value={form.hostId}
              disabled={editing}
              onChange={(hostId) =>
                setForm((old) => ({
                  ...old,
                  hostId,
                  projectId: "",
                  targetSessionId: "",
                }))
              }
              options={hostOpts}
            />
          </Field>

          <Field label="项目（选填）" hint="默认不绑定项目，在独立托管目录执行">
            <Select
              label="项目（选填）"
              value={form.projectId}
              onChange={(projectId) =>
                setForm((old) => ({ ...old, projectId }))
              }
              options={projectOpts}
            />
          </Field>

          <Field label="Agent">
            <Select
              label="Agent"
              value={form.agent}
              onChange={(agent) =>
                setForm((old) => ({
                  ...old,
                  agent,
                  model: "",
                  permissionMode: "",
                }))
              }
              options={agentOpts}
            />
          </Field>

          <Field label="模型（选填）" hint="留空则跟随当前主机默认模型">
            <TextInput
              value={form.model}
              placeholder="跟随默认模型"
              onChange={(e) =>
                setForm((old) => ({ ...old, model: e.target.value }))
              }
            />
          </Field>

          <Field label="思考强度">
            <Select
              label="思考强度"
              value={form.effort}
              onChange={(effort) =>
                setForm((old) => ({ ...old, effort: effort as Effort | "" }))
              }
              options={effortOpts}
            />
          </Field>

          <Field label="权限模式">
            <Select
              label="权限模式"
              value={form.permissionMode}
              onChange={(permissionMode) =>
                setForm((old) => ({ ...old, permissionMode }))
              }
              options={permissionOpts}
            />
          </Field>
        </div>

        {isElevatedPermission && (
          <NoticeBanner tone="warning">
            <strong>已选择自动放行/高权限模式：</strong>
            定时任务将在无人值守时按此权限执行工具调用，请确保指令范围安全可控。
          </NoticeBanner>
        )}

        {isRemoteAppProvider && (
          <NoticeBanner tone="info">
            <strong>远程主机使用 App 托管 Provider：</strong>
            触发时将向当前桌面端按需获取凭证；若桌面端离线将自动跳过，绝不回退远程
            CLI 默认配置。
          </NoticeBanner>
        )}
      </div>

      <div className="schedule-form-section">
        <span className="schedule-section-title">会话上下文</span>
        <ChoiceGroup
          label="会话上下文"
          layout="stack"
          value={form.sessionMode}
          onChange={(sessionMode) =>
            setForm((old) => ({
              ...old,
              sessionMode: sessionMode as ScheduleFormState["sessionMode"],
            }))
          }
          options={[
            {
              value: "new_session",
              label: "每次新建独立对话",
              description: "每次触发独立运行，不相互污染上下文（推荐）",
            },
            {
              value: "dedicated_session",
              label: "复用固定专属对话",
              description: "由本定时任务维护一个长期对话，自动承接上次历史",
            },
            ...(form.targetSessionId
              ? [
                  {
                    value: "target_session",
                    label: "发送到当前绑定的对话",
                    description: `每次触发追加到指定对话（${form.targetSessionId.slice(0, 8)}）`,
                  },
                ]
              : []),
          ]}
        />
      </div>

      <Disclosure
        title="高级策略"
        meta={advancedSummary}
        className="schedule-advanced-disclosure"
      >
        <div className="schedule-grid-2">
          <Field label="重叠触发策略">
            <Select
              label="重叠触发策略"
              value={form.overlapPolicy}
              onChange={(overlapPolicy) =>
                setForm((old) => ({
                  ...old,
                  overlapPolicy:
                    overlapPolicy as ScheduleFormState["overlapPolicy"],
                }))
              }
              options={[
                { value: "skip", label: "跳过本次（推荐）" },
                { value: "queue", label: "排队等待上次完成" },
                { value: "allow", label: "允许并发（最多 2 个）" },
              ]}
            />
          </Field>

          <Field label="主机离线/休眠错过处理">
            <Select
              label="错过处理"
              value={form.misfireKind}
              onChange={(misfireKind) =>
                setForm((old) => ({
                  ...old,
                  misfireKind: misfireKind as "skip" | "run_once",
                }))
              }
              options={[
                { value: "skip", label: "跳过错过，等待下次" },
                { value: "run_once", label: "恢复后合并补跑 1 次" },
              ]}
            />
          </Field>

          <Field label="单次运行超时（分钟）">
            <TextInput
              type="number"
              min={1}
              max={240}
              value={String(form.timeoutMins)}
              onChange={(e) =>
                setForm((old) => ({
                  ...old,
                  timeoutMins: Math.max(1, Number(e.target.value) || 30),
                }))
              }
            />
          </Field>

          <Field label="连续失败自动暂停阈值">
            <TextInput
              type="number"
              min={1}
              max={50}
              value={String(form.maxConsecutiveFailures)}
              onChange={(e) =>
                setForm((old) => ({
                  ...old,
                  maxConsecutiveFailures: Math.max(
                    1,
                    Number(e.target.value) || 5,
                  ),
                }))
              }
            />
          </Field>
        </div>
      </Disclosure>

      <div className="schedule-form-actions">
        <Button
          type="button"
          variant="ghost"
          disabled={busy}
          onClick={onCancel}
        >
          取消
        </Button>
        <Button
          type="submit"
          variant="primary"
          disabled={busy || (preview !== null && !preview.valid)}
        >
          {busy
            ? "保存中…"
            : (submitLabel ?? (editing ? "保存修改" : "创建定时任务"))}
        </Button>
      </div>
    </form>
  );
}
