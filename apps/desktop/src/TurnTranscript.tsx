import { Fragment, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, CircleStop } from "lucide-react";
import { ImageGalleryItem } from "./ImageGallery";
import { MessageTurnContext } from "./messageActions";
import { ReplyActions } from "./ReplyActions";
import type { BackgroundTask, Event, Subagent, TurnUsage } from "./protocol";
import {
  activityTranscript,
  activitySegments,
  isProcessActivity,
  finalReplyItems,
  toolInputDiffStat,
  type ActivityItem,
  type ToolActivity,
} from "./activity";
import { queuedInputReceipts } from "./transcript";
import { DiffStat, TerminalPromptIcon } from "./ui";

export interface LiveTurnTasks {
  tasks?: readonly Subagent[];
  backgroundTasks?: readonly BackgroundTask[];
}

function stableSyntheticToolKey(id: string, used: Set<number>): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  let candidate = -1 - ((hash >>> 0) % 1_000_000_000);
  while (used.has(candidate)) candidate -= 1;
  used.add(candidate);
  return candidate;
}

function collectTurnTools(items: readonly ActivityItem[]): ToolActivity[] {
  const result: ToolActivity[] = [];
  for (const item of items) {
    if (item.type === "tool") result.push(item);
    else if (item.type === "tools") result.push(...item.tools);
    else if (item.type === "event" && item.approvalTool)
      result.push(item.approvalTool);
  }
  return result;
}

/** Fold confirmed outcomes only; stopped turns retain their prose and approvals. */
export function turnTranscript(events: Event[], liveTasks?: LiveTurnTasks) {
  const receipts = queuedInputReceipts(events);
  const groups: Event[][] = [];
  for (const event of events) {
    if (event.event.kind === "user" || !groups.length) groups.push([]);
    groups.at(-1)!.push(event);
  }
  const bgByToolId = new Map<string, BackgroundTask>();
  for (const bg of liveTasks?.backgroundTasks ?? []) {
    if (bg.tool_use_id) bgByToolId.set(bg.tool_use_id, bg);
  }
  const subagentByToolId = new Map<string, Subagent>();
  for (const sub of liveTasks?.tasks ?? []) {
    if (sub.tool_use_id) subagentByToolId.set(sub.tool_use_id, sub);
  }
  const activeBackgroundTasks = (liveTasks?.backgroundTasks ?? []).filter(
    (bg) => bg.status === "running" || bg.status === "paused",
  );
  const matchedToolIdsAcrossTurns = new Set<string>();
  const usedSyntheticKeys = new Set<number>();

  return groups.map((events, groupIndex) => {
    const isLatestGroup = groupIndex === groups.length - 1;
    let items = activityTranscript(events, receipts).filter(
      (item) =>
        !(
          item.type === "event" &&
          item.value.kind === "notice" &&
          (/^模型：/.test(item.value.text) ||
            /^Provider：.* · 模型：/.test(item.value.text))
        ),
    );
    const first = items[0];
    const user = first?.type === "user" && !first.handoff ? first : undefined;
    if (user) items.shift();

    const turnTools = collectTurnTools(items);
    const latestTurnToolIds = new Set<string>();
    for (const tool of turnTools) {
      if (!tool.id) continue;
      latestTurnToolIds.add(tool.id);
      matchedToolIdsAcrossTurns.add(tool.id);
      const bg = bgByToolId.get(tool.id);
      if (bg) {
        tool.background = true;
        if (bg.status === "running" || bg.status === "paused") {
          tool.status = "pending";
        } else if (bg.status === "failed") {
          tool.status = "failed";
        } else if (bg.status === "unknown") {
          tool.status = "unconfirmed";
        }
        if (bg.summary?.trim() && tool.output === undefined) {
          tool.output = bg.summary;
        }
        continue;
      }
      const sub = subagentByToolId.get(tool.id);
      if (sub) {
        if (sub.status === "running" || sub.status === "paused") {
          tool.status = "pending";
        } else if (sub.status === "failed") {
          tool.status = "failed";
        } else if (sub.status === "unknown") {
          tool.status = "unconfirmed";
        }
      }
    }

    let end: Event | undefined;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].event.kind === "state") {
        end = events[i];
        break;
      }
    }
    const completed =
      end?.event.kind === "state" && end.event.status === "completed";
    const stopped =
      end?.event.kind === "state" && end.event.status === "stopped";
    if (stopped)
      items = items.filter(
        (item) =>
          !(
            item.type === "event" &&
            item.value.kind === "state" &&
            item.value.status === "stopped"
          ),
      );
    const isTool = (item: ActivityItem) =>
      item.type === "tool" ||
      item.type === "tools" ||
      item.type === "tool_images";
    const duration = end && user ? end.at - events[0].at : null;
    const durationCompact =
      duration != null ? formatCompactDuration(duration) : "";
    const elapsed = stopped
      ? `已停止${durationCompact && duration! >= 1000 ? ` · ${durationCompact}` : ""}`
      : duration != null
        ? formatElapsed(duration)
        : "执行过程";
    let turnUsage: TurnUsage | null = null;
    for (const ev of events) {
      if (ev.event.kind === "usage" && ev.event.totals) {
        turnUsage = ev.event.totals;
      }
    }
    const reply = finalReplyItems(items);
    const lastAssistant = reply.at(-1);
    const finalIndex = reply.length ? items.indexOf(reply[0]) : -1;
    // Plain text has no semantic phase. Keep the whole terminal reply, and
    // retain earlier prose in the explicitly labelled, expandable process.
    const hasFinal =
      !!user &&
      completed &&
      finalIndex >= 0 &&
      !items.some(
        (item) =>
          item.type === "event" &&
          (item.value.kind === "approval" || item.value.kind === "question") &&
          !item.resolved,
      );

    if (isLatestGroup && !stopped && activeBackgroundTasks.length > 0) {
      const unmatched = activeBackgroundTasks.filter((bg) =>
        hasFinal
          ? !bg.tool_use_id || !matchedToolIdsAcrossTurns.has(bg.tool_use_id)
          : !bg.tool_use_id || !latestTurnToolIds.has(bg.tool_use_id),
      );
      if (unmatched.length > 0) {
        const searchLimit = hasFinal ? finalIndex : items.length;
        let targetIdx = -1;
        for (let i = searchLimit - 1; i >= 0; i--) {
          const entry = items[i];
          if (
            entry.type === "tools" ||
            (entry.type === "tool" &&
              ["pending", "completed", "failed", "unconfirmed"].includes(
                entry.status,
              ))
          ) {
            targetIdx = i;
            break;
          }
        }
        if (targetIdx >= 0) {
          const syntheticTools: ToolActivity[] = unmatched.map((bg) => ({
            key: stableSyntheticToolKey(bg.id, usedSyntheticKeys),
            id: bg.tool_use_id ?? `bg:${bg.id}`,
            type: "tool",
            name: "Bash",
            background: true,
            input: {
              ...(bg.command ? { command: bg.command } : {}),
              ...(bg.title ? { description: bg.title } : {}),
              run_in_background: true,
            },
            ...(bg.summary?.trim() ? { output: bg.summary } : {}),
            status: "pending",
          }));
          const existing = items[targetIdx];
          if (existing.type === "tools") {
            existing.tools.push(...syntheticTools);
          } else if (existing.type === "tool") {
            items.splice(targetIdx, 1, {
              key: existing.key,
              type: "tools",
              tools: [existing, ...syntheticTools],
            });
          }
        }
      }
    }

    const segments = activitySegments(items, (item, index) =>
      stopped
        ? isTool(item)
        : hasFinal && index < finalIndex && isProcessActivity(item),
    );
    const turnStats = summarizeProcessItems(items, stopped);
    return {
      key: `${events[0].session_id}:${events[0].seq}`,
      user,
      status: end?.event.kind === "state" ? end.event.status : undefined,
      finalKey: hasFinal ? lastAssistant?.key : undefined,
      finalText: hasFinal
        ? reply.map((item) => item.text).join("\n\n")
        : undefined,
      finalAt: hasFinal ? end?.at : undefined,
      stopped,
      elapsed,
      durationCompact,
      usage: turnUsage,
      stepCount: turnStats.stepCount,
      confirmedDiff: turnStats.diff,
      segments,
      processCount: segments.filter((part) => part.process).length,
      process: segments
        .filter((part) => part.process)
        .flatMap((part) => part.items),
      visible: segments
        .filter((part) => !part.process)
        .flatMap((part) => part.items),
    };
  });
}

export type TranscriptTurn = ReturnType<typeof turnTranscript>[number];

export interface TurnRenderContext {
  turn: TranscriptTurn;
  isLatestTurn: boolean;
}

export function TurnTranscript({
  events,
  turns: suppliedTurns,
  askInSideChat,
  children,
}: {
  events: Event[];
  turns?: TranscriptTurn[];
  askInSideChat?: (quote: string) => void;
  children: (item: ActivityItem, context: TurnRenderContext) => ReactNode;
}) {
  const processMemory = useRef(new Map<string, boolean>());
  const turns = useMemo(
    () => suppliedTurns ?? turnTranscript(events),
    [events, suppliedTurns],
  );
  return turns.map((turn, turnIndex) => {
    const context: TurnRenderContext = {
      turn,
      isLatestTurn: turnIndex === turns.length - 1,
    };
    return (
      <MessageTurnContext.Provider key={turn.key} value={turn.key}>
        <div
          className="conversation-turn"
          data-turn-key={turn.user ? turn.key : undefined}
        >
          {turn.user && !turn.user.hidden && (
            <ImageGalleryItem id={turn.user.key}>
              {children(turn.user, context)}
            </ImageGalleryItem>
          )}
          {turn.stopped &&
            turn.processCount !== 1 &&
            (turn.processCount > 1 ||
            (turn.durationCompact && turn.durationCompact !== "0s") ? (
              <div
                className="turn-stop-summary"
                title="已执行的文件改动不会撤销。"
              >
                <CircleStop
                  size={14}
                  className="turn-process-icon turn-process-icon--warning"
                  aria-hidden="true"
                />
                <span className="turn-process-narrative">
                  {turn.stepCount > 0 ? `共 ${turn.stepCount} 步` : "思考推理"}
                </span>
                {turn.confirmedDiff && (
                  <>
                    <span className="turn-process-sep" aria-hidden="true">
                      ·
                    </span>
                    <DiffStat
                      added={turn.confirmedDiff.added}
                      removed={turn.confirmedDiff.removed}
                    />
                  </>
                )}
                {turn.durationCompact && turn.durationCompact !== "0s" && (
                  <>
                    <span className="turn-process-sep" aria-hidden="true">
                      ·
                    </span>
                    <span className="turn-process-duration">
                      {turn.durationCompact}
                    </span>
                  </>
                )}
                <span className="activity-status warning">已停止</span>
              </div>
            ) : (
              <div
                className="turn-stop-summary"
                title="已执行的文件改动不会撤销。"
              >
                已停止
              </div>
            ))}
          {turn.segments.map((segment) =>
            segment.process ? (
              <ProcessDisclosure
                key={`process:${segment.items[0].key}`}
                identity={`${turn.key}:${segment.items[0].key}`}
                memory={processMemory.current}
              >
                <ProcessSummary
                  items={segment.items}
                  duration={
                    turn.processCount === 1
                      ? turn.stopped
                        ? turn.durationCompact && turn.durationCompact !== "0s"
                          ? turn.durationCompact
                          : undefined
                        : turn.durationCompact || undefined
                      : undefined
                  }
                  stopped={turn.stopped && turn.processCount === 1}
                  usage={turn.processCount === 1 ? turn.usage : null}
                  title={
                    turn.stopped ? "已执行的文件改动不会撤销。" : undefined
                  }
                />
                {() => (
                  <div className="turn-process-content">
                    {segment.items.map((item) => (
                      <ImageGalleryItem key={item.key} id={item.key}>
                        {children(item, context)}
                      </ImageGalleryItem>
                    ))}
                  </div>
                )}
              </ProcessDisclosure>
            ) : (
              <Fragment key={segment.items[0].key}>
                {segment.items.map((item) => (
                  <ImageGalleryItem key={item.key} id={item.key}>
                    {children(item, context)}
                    {item.key === turn.finalKey &&
                      item.type === "assistant" && (
                        <ReplyActions
                          text={turn.finalText!}
                          at={turn.finalAt}
                          askInSideChat={askInSideChat}
                        />
                      )}
                  </ImageGalleryItem>
                ))}
              </Fragment>
            ),
          )}
        </div>
      </MessageTurnContext.Provider>
    );
  });
}

export interface ProcessSummaryStats {
  narrative: string;
  diff?: { added: number; removed: number };
  pending: boolean;
  stepCount: number;
}

function fieldStr(input: unknown, key: string): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "";
  const val = (input as Record<string, unknown>)[key];
  return typeof val === "string" ? val : "";
}

export function summarizeProcessItems(
  items: readonly ActivityItem[],
  stopped = false,
): ProcessSummaryStats {
  const tools = collectTurnTools(items);
  let exploreCount = 0;
  let editCount = 0;
  let bashCount = 0;
  let bgBashCount = 0;
  let agentCount = 0;
  let otherCount = 0;
  let pendingCount = 0;
  let failedCount = 0;
  let unconfirmedCount = 0;
  let diffAdded = 0;
  let diffRemoved = 0;
  const editedPaths = new Set<string>();

  for (const tool of tools) {
    const kind = tool.name.toLowerCase();
    if (tool.status === "pending") {
      pendingCount++;
      if (kind === "monitor" || (kind === "bash" && tool.background))
        bgBashCount++;
      else if (kind === "bash") bashCount++;
      else if (kind === "task" || kind === "agent" || kind === "subagent")
        agentCount++;
      else otherCount++;
      continue;
    }
    if (tool.status === "failed") {
      failedCount++;
      continue;
    }
    if (tool.status !== "completed") {
      unconfirmedCount++;
      continue;
    }
    if (kind === "read" || kind === "glob" || kind === "grep") {
      exploreCount++;
    } else if (kind === "edit" || kind === "multiedit" || kind === "write") {
      editCount++;
      const p =
        fieldStr(tool.input, "file_path") || fieldStr(tool.input, "path");
      if (p) editedPaths.add(p);
      const stat = toolInputDiffStat(tool);
      if (stat && !stat.approximate) {
        diffAdded += stat.added;
        diffRemoved += stat.removed;
      }
    } else if (kind === "monitor" || (kind === "bash" && tool.background)) {
      bgBashCount++;
    } else if (kind === "bash") {
      bashCount++;
    } else if (kind === "task" || kind === "agent" || kind === "subagent") {
      agentCount++;
    } else {
      otherCount++;
    }
  }

  const clauses: string[] = [];
  if (exploreCount > 0) clauses.push(`探索 ${exploreCount} 处`);
  if (editCount > 0) {
    const fileCount = editedPaths.size || editCount;
    clauses.push(`编辑 ${fileCount} 个文件`);
  }
  if (bashCount > 0) clauses.push(`运行 ${bashCount} 条命令`);
  if (bgBashCount > 0) clauses.push(`后台运行 ${bgBashCount} 条命令`);
  if (agentCount > 0) clauses.push(`协同 ${agentCount} 个子智能体`);
  if (otherCount > 0 && clauses.length === 0) {
    clauses.push(`执行 ${otherCount} 项操作`);
  }
  if (failedCount > 0 && clauses.length > 0) {
    clauses.push(`${failedCount} 项失败`);
  }
  if (clauses.length === 0) {
    if (tools.length === 0) {
      clauses.push(stopped ? "执行已中断" : "思考推理");
    } else if (unconfirmedCount > 0) {
      clauses.push(`发起 ${unconfirmedCount} 项操作`);
    } else if (failedCount > 0) {
      clauses.push(`尝试 ${failedCount} 项操作未通过`);
    } else {
      clauses.push("执行过程");
    }
  }

  return {
    narrative: clauses.join(" · "),
    diff:
      diffAdded > 0 || diffRemoved > 0
        ? { added: diffAdded, removed: diffRemoved }
        : undefined,
    pending: pendingCount > 0,
    stepCount: tools.length,
  };
}

export function ProcessSummary({
  label,
  items,
  duration,
  stopped = false,
  usage,
  title,
}: {
  label?: string;
  items?: readonly ActivityItem[];
  duration?: string;
  stopped?: boolean;
  usage?: TurnUsage | null;
  title?: string;
}) {
  const stats = items ? summarizeProcessItems(items, stopped) : null;
  const narrative = stats ? stats.narrative : (label ?? "执行过程");
  const tooltipParts = [title ?? "展开查看完整过程"];
  if (stats && stats.stepCount > 0)
    tooltipParts.push(`共 ${stats.stepCount} 步`);
  if (usage?.output_tokens != null && usage.output_tokens > 0) {
    tooltipParts.push(
      `输出 ${usage.output_tokens.toLocaleString("zh-CN")} tokens`,
    );
  }
  return (
    <summary title={tooltipParts.join(" · ")}>
      {stopped ? (
        <CircleStop
          size={14}
          className="turn-process-icon turn-process-icon--warning"
          aria-hidden="true"
        />
      ) : (
        <TerminalPromptIcon
          size={14}
          animated={stats?.pending ?? false}
          className="turn-process-icon"
        />
      )}
      <span className="turn-process-narrative">{narrative}</span>
      {stats?.diff && (
        <>
          <span className="turn-process-sep" aria-hidden="true">
            ·
          </span>
          <DiffStat added={stats.diff.added} removed={stats.diff.removed} />
        </>
      )}
      {duration && (
        <>
          <span className="turn-process-sep" aria-hidden="true">
            ·
          </span>
          <span className="turn-process-duration">{duration}</span>
        </>
      )}
      {stopped && <span className="activity-status warning">已停止</span>}
      <ChevronRight
        size={13.5}
        className="turn-process-chevron"
        aria-hidden="true"
      />
    </summary>
  );
}

export function ProcessDisclosure({
  children,
  identity,
  memory,
}: {
  children: [ReactNode, () => ReactNode];
  identity: string;
  memory: Map<string, boolean>;
}) {
  const [open, setOpen] = useState(() => memory.get(identity) ?? false);
  return (
    <details
      className="turn-process"
      open={open}
      onToggle={(e) => {
        const next = e.currentTarget.open;
        setOpen(next);
        // The owner survives live/complete transitions; its host/session key
        // isolates this bounded, in-memory history from other conversations.
        memory.delete(identity);
        memory.set(identity, next);
        if (memory.size > 256) memory.delete(memory.keys().next().value!);
      }}
    >
      {children[0]}
      {open && children[1]()}
    </details>
  );
}

export function formatCompactDuration(milliseconds: number): string {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return "";
  const totalSeconds = Math.floor(milliseconds / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  }
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

export function formatElapsed(milliseconds: number) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return "执行过程";
  const seconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `用时 ${hours ? `${hours}小时 ` : ""}${minutes ? `${minutes}分 ` : ""}${seconds % 60}秒`;
}
