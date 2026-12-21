import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Bot,
  Minimize2,
  PanelRight,
  Pause,
  Play,
  RefreshCw,
  Send,
  Settings2,
  Square,
  Wrench,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import { message, providerRequest, request, type Host } from "./api";
import {
  AssistantEditorForm,
  assistantConfigToDraft,
  assistantSummaryToDraft,
  createDefaultAssistantDraft,
  draftToConfigInput,
  type AssistantDraftState,
} from "./AssistantSettings";
import type { AssistantWorkspaceTabId } from "./AssistantWorkspace";
import type { HostedProject } from "./projectCatalog";
import type {
  AgentInfo,
  AssistantDecisionItem,
  AssistantDetailPayload,
  AssistantEvent,
  ManagedTaskRecord,
  ProposedTaskItem,
  Provider,
} from "./protocol";
import {
  REMARK_GFM_PLUGIN,
  remarkCjkFriendlyAttention,
} from "./remarkCjkFriendly";
import {
  ASSISTANTS_UPDATED_EVENT,
  assistantStatusBadgeTone,
  assistantStatusLabel,
  attributionStateLabel,
  emitAssistantsUpdated,
  managedTaskSignalKind,
  managedTaskStatusLabel,
  type AssistantsState,
} from "./useAssistants";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  DiffStat,
  EmptyState,
  IconButton,
  NoticeBanner,
  PageContainer,
  StatusSignal,
  Topbar,
} from "./ui";

export type SelectedAssistantState =
  | { mode: "create"; hostId: string }
  | { mode: "view"; hostId: string; assistantId: string };

export function ManagedTaskCard({
  task,
  projectName,
  onOpenSession,
  onInspectChanges,
}: {
  task: ManagedTaskRecord;
  projectName: string;
  onOpenSession: () => void;
  onInspectChanges: () => void;
}) {
  const attributionWarning = attributionStateLabel(task.attribution_state);
  const hasDiffStats =
    task.added_lines !== undefined || task.removed_lines !== undefined;
  return (
    <Card className="assistant-task-card">
      <div className="assistant-task-card-top">
        <div className="assistant-task-card-title">
          <StatusSignal
            status={managedTaskSignalKind(task.status)}
            title={managedTaskStatusLabel(task.status)}
          />
          <span>{task.title}</span>
        </div>
        <div className="assistant-topbar-meta">
          {hasDiffStats && (
            <DiffStat
              added={task.added_lines ?? 0}
              removed={task.removed_lines ?? 0}
            />
          )}
          <Badge>{managedTaskStatusLabel(task.status)}</Badge>
        </div>
      </div>

      <div className="assistant-task-card-meta">
        <span>{task.agent}</span>
        <span>·</span>
        <span>{projectName}</span>
        {task.stewardship_mode === "human_takeover" && (
          <Badge tone="warning">已人工接管</Badge>
        )}
        {attributionWarning && (
          <Badge tone="warning">{attributionWarning}</Badge>
        )}
      </div>

      {task.last_verdict && (
        <div className="assistant-plan-item-prompt">{task.last_verdict}</div>
      )}

      <div className="assistant-task-card-actions">
        <Button size="xs" variant="ghost" onClick={onInspectChanges}>
          查看会话变更
        </Button>
        <Button
          size="xs"
          variant="subtle"
          trailing={<ArrowUpRight size={12} />}
          onClick={onOpenSession}
        >
          进入任务会话
        </Button>
      </div>
    </Card>
  );
}

function TaskPlanApprovalCard({
  decision,
  projects,
  hostId,
  busy,
  onApprove,
  onReject,
  onRefineInComposer,
}: {
  decision: Extract<AssistantDecisionItem, { kind: "task_plan" }>;
  projects: HostedProject[];
  hostId: string;
  busy: boolean;
  onApprove: (checkedItems: ProposedTaskItem[]) => void;
  onReject: () => void;
  onRefineInComposer: (draftText: string) => void;
}) {
  const { decision_id, title, items } = decision;
  const [selected, setSelected] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(items.map((item) => [item.item_id, true])),
  );

  useEffect(() => {
    setSelected(Object.fromEntries(items.map((item) => [item.item_id, true])));
  }, [decision_id, items.length]);

  const projectMap = new Map(
    projects.filter((p) => p.hostId === hostId).map((p) => [p.id, p.name]),
  );

  const approvedItems = items.filter((item) => Boolean(selected[item.item_id]));

  return (
    <Card className="assistant-plan-dock" aria-label="待确认任务计划">
      <div className="assistant-task-card-top">
        <div className="assistant-task-card-title">
          <StatusSignal status="waiting" title="待确认任务计划" />
          <span>{title}</span>
        </div>
        <Badge tone="warning">待确认计划</Badge>
      </div>

      <div className="assistant-plan-items">
        {items.map((item, idx) => {
          const projName =
            item.project_name ||
            (item.project_id
              ? (projectMap.get(item.project_id) ?? item.project_id)
              : "通用工作区");
          const depNote = item.depends_on_item_id
            ? `依赖 ${item.depends_on_item_id}`
            : null;
          return (
            <div key={item.item_id} className="assistant-plan-item">
              <Checkbox
                checked={Boolean(selected[item.item_id])}
                disabled={busy}
                label={
                  <span className="assistant-plan-item-body">
                    <span className="assistant-plan-item-title">
                      {`#${idx + 1} ${item.title}`}
                    </span>
                    <span className="assistant-plan-item-prompt">
                      {`${item.agent} · ${projName}${depNote ? ` · ${depNote}` : ""} — ${item.goal_prompt}`}
                    </span>
                  </span>
                }
                onChange={(checked) =>
                  setSelected((prev) => {
                    const next = { ...prev, [item.item_id]: checked };
                    if (checked) {
                      let curDep = item.depends_on_item_id;
                      const visited = new Set<string>([item.item_id]);
                      while (curDep && !visited.has(curDep)) {
                        visited.add(curDep);
                        next[curDep] = true;
                        curDep = items.find(
                          (candidate) => candidate.item_id === curDep,
                        )?.depends_on_item_id;
                      }
                    } else {
                      let changed = true;
                      while (changed) {
                        changed = false;
                        for (const candidate of items) {
                          if (
                            next[candidate.item_id] &&
                            candidate.depends_on_item_id &&
                            !next[candidate.depends_on_item_id]
                          ) {
                            next[candidate.item_id] = false;
                            changed = true;
                          }
                        }
                      }
                    }
                    return next;
                  })
                }
              />
            </div>
          );
        })}
      </div>

      <div className="assistant-plan-actions">
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => onRefineInComposer(`请调整当前计划「${title}」：\n- `)}
        >
          填入输入框微调
        </Button>
        <div className="assistant-plan-actions-right">
          <Button size="sm" variant="subtle" disabled={busy} onClick={onReject}>
            取消计划
          </Button>
          <Button
            size="sm"
            variant="primary"
            busy={busy}
            disabled={approvedItems.length === 0}
            onClick={() => onApprove(approvedItems)}
          >
            {`批准并派发 (${approvedItems.length})`}
          </Button>
        </div>
      </div>
    </Card>
  );
}

export function AssistantStage({
  selection,
  hosts,
  projects,
  hostAgents,
  isHostConnected,
  hostSupportsAssistants,
  assistants,
  sidebarControls,
  workspaceVisible,
  onToggleWorkspace,
  onInspectWorkspaceTab,
  onSelectAssistant,
  onCancelCreate,
  onOpenWorkerSession,
  onOpenProviderSettings,
  onDetailLoaded,
}: {
  selection: SelectedAssistantState;
  hosts: Host[];
  projects: HostedProject[];
  hostAgents: (hostId: string) => AgentInfo[];
  isHostConnected?: (hostId: string) => boolean;
  hostSupportsAssistants?: (hostId: string) => boolean;
  assistants: AssistantsState;
  sidebarControls?: ReactNode;
  workspaceVisible: boolean;
  onToggleWorkspace: () => void;
  onInspectWorkspaceTab: (
    tab: AssistantWorkspaceTabId,
    taskSessionId?: string,
  ) => void;
  onSelectAssistant: (hostId: string, assistantId: string) => void;
  onCancelCreate: () => void;
  onOpenWorkerSession: (hostId: string, sessionId: string) => void;
  onOpenProviderSettings: () => void;
  onDetailLoaded?: (
    hostId: string,
    assistantId: string,
    detail: AssistantDetailPayload | null,
  ) => void;
}) {
  const [providers, setProviders] = useState<Provider[]>([]);
  const [editingConfig, setEditingConfig] = useState(false);
  const [draft, setDraft] = useState<AssistantDraftState>(() =>
    createDefaultAssistantDraft(
      selection.hostId,
      [],
      hostAgents(selection.hostId),
      projects.filter((p) => p.hostId === selection.hostId),
    ),
  );
  const [formBusy, setFormBusy] = useState(false);
  const [detail, setDetail] = useState<AssistantDetailPayload | null>(null);
  const [events, setEvents] = useState<AssistantEvent[]>([]);
  const [hasEarlierEvents, setHasEarlierEvents] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [composerText, setComposerText] = useState("");
  const [actionBusy, setActionBusy] = useState(false);
  const [error, setError] = useState("");
  const afterSeqRef = useRef(0);
  const requestGenRef = useRef(0);
  const mountedRef = useRef(true);
  const timelineEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestGenRef.current += 1;
    };
  }, []);

  const selectionKey =
    selection.mode === "view"
      ? `view:${selection.hostId}:${selection.assistantId}`
      : `create:${selection.hostId}`;
  const prevSelectionKeyRef = useRef(selectionKey);
  if (prevSelectionKeyRef.current !== selectionKey) {
    prevSelectionKeyRef.current = selectionKey;
    requestGenRef.current += 1;
    afterSeqRef.current = 0;
  }

  useEffect(() => {
    const gen = requestGenRef.current;
    void providerRequest({ method: "providers" })
      .then((res) => {
        if (!mountedRef.current || gen !== requestGenRef.current) return;
        if (res.kind === "providers") {
          setProviders(res.providers);
          if (selection.mode === "create") {
            setDraft((prev) =>
              prev.providerId
                ? prev
                : createDefaultAssistantDraft(
                    prev.hostId,
                    res.providers,
                    hostAgents(prev.hostId),
                    projects.filter((p) => p.hostId === prev.hostId),
                  ),
            );
          }
        }
      })
      .catch(() => undefined);
  }, [selection.mode, selection.hostId]);

  useEffect(() => {
    setEditingConfig(false);
    setDetail(null);
    if (selection.mode === "view") {
      onDetailLoaded?.(selection.hostId, selection.assistantId, null);
    }
    setEvents([]);
    setHasEarlierEvents(false);
    setLoadingEarlier(false);
    setComposerText("");
    setActionBusy(false);
    setError("");
    if (selection.mode === "create") {
      setDraft(
        createDefaultAssistantDraft(
          selection.hostId,
          providers,
          hostAgents(selection.hostId),
          projects.filter((p) => p.hostId === selection.hostId),
        ),
      );
    }
  }, [selectionKey]);

  const loadSnapshot = useCallback(async () => {
    if (selection.mode !== "view") return;
    const { hostId, assistantId } = selection;
    if (!(isHostConnected?.(hostId) ?? true)) return;
    const gen = requestGenRef.current;
    try {
      const [detailResp, histResp] = await Promise.all([
        request(hostId, {
          method: "get_assistant",
          assistant_id: assistantId,
        }),
        request(hostId, {
          method: "assistant_history",
          assistant_id: assistantId,
          limit: 24,
        }),
      ]);
      if (!mountedRef.current || gen !== requestGenRef.current) return;
      if (
        detailResp.kind === "assistant_detail" &&
        detailResp.detail.summary.id === assistantId
      ) {
        setDetail(detailResp.detail);
        onDetailLoaded?.(hostId, assistantId, detailResp.detail);
        if (detailResp.detail.summary.unread) {
          void assistants
            .markUnread(hostId, assistantId, false)
            .catch(() => undefined);
        }
      }
      if (
        histResp.kind === "assistant_events" &&
        histResp.summary.id === assistantId
      ) {
        setEvents(histResp.events);
        setHasEarlierEvents(histResp.has_more);
        const maxSeq = histResp.events.reduce(
          (acc, ev) => Math.max(acc, ev.seq),
          0,
        );
        afterSeqRef.current = maxSeq;
      }
    } catch (err) {
      if (mountedRef.current && gen === requestGenRef.current) {
        setError(message(err));
      }
    }
  }, [selection, isHostConnected, assistants, onDetailLoaded]);

  const loadEarlierEvents = useCallback(async () => {
    if (
      selection.mode !== "view" ||
      loadingEarlier ||
      !hasEarlierEvents ||
      events.length === 0
    ) {
      return;
    }
    const { hostId, assistantId } = selection;
    const oldestSeq = events[0].seq;
    const gen = requestGenRef.current;
    setLoadingEarlier(true);
    try {
      const histResp = await request(hostId, {
        method: "assistant_history",
        assistant_id: assistantId,
        before_seq: oldestSeq,
        limit: 24,
      });
      if (!mountedRef.current || gen !== requestGenRef.current) return;
      if (
        histResp.kind === "assistant_events" &&
        histResp.summary.id === assistantId
      ) {
        setHasEarlierEvents(histResp.has_more);
        if (histResp.events.length > 0) {
          setEvents((prev) => {
            const seen = new Set(prev.map((e) => e.seq));
            const prepended = histResp.events.filter((e) => !seen.has(e.seq));
            return prepended.length > 0 ? [...prepended, ...prev] : prev;
          });
        }
      }
    } catch (err) {
      if (mountedRef.current && gen === requestGenRef.current) {
        setError(message(err));
      }
    } finally {
      if (mountedRef.current && gen === requestGenRef.current) {
        setLoadingEarlier(false);
      }
    }
  }, [selection, loadingEarlier, hasEarlierEvents, events]);

  useEffect(() => {
    if (selection.mode !== "view") return;
    let disposed = false;
    const loopGen = requestGenRef.current;
    const targetHostId = selection.hostId;
    const targetAssistantId = selection.assistantId;
    afterSeqRef.current = 0;

    const runLoop = async () => {
      await loadSnapshot();
      while (!disposed && loopGen === requestGenRef.current) {
        if (!(isHostConnected?.(targetHostId) ?? true)) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        try {
          const syncResp = await request(targetHostId, {
            method: "poll_assistant_sync",
            assistant_id: targetAssistantId,
            after_seq: afterSeqRef.current,
            wait_ms: 6000,
          });
          if (disposed || loopGen !== requestGenRef.current) break;
          if (
            syncResp.kind === "assistant_events" &&
            syncResp.summary.id === targetAssistantId
          ) {
            if (syncResp.events.length > 0) {
              setEvents((prev) => {
                const seen = new Set(prev.map((e) => e.seq));
                const appended = syncResp.events.filter(
                  (e) => !seen.has(e.seq),
                );
                return appended.length > 0 ? [...prev, ...appended] : prev;
              });
              for (const ev of syncResp.events) {
                if (ev.seq > afterSeqRef.current) afterSeqRef.current = ev.seq;
              }
              const freshDetail = await request(targetHostId, {
                method: "get_assistant",
                assistant_id: targetAssistantId,
              });
              if (
                !disposed &&
                mountedRef.current &&
                loopGen === requestGenRef.current &&
                freshDetail.kind === "assistant_detail" &&
                freshDetail.detail.summary.id === targetAssistantId
              ) {
                setDetail(freshDetail.detail);
                onDetailLoaded?.(
                  targetHostId,
                  targetAssistantId,
                  freshDetail.detail,
                );
                if (freshDetail.detail.summary.unread) {
                  void assistants
                    .markUnread(targetHostId, targetAssistantId, false)
                    .catch(() => undefined);
                }
              }
              emitAssistantsUpdated(targetHostId);
            } else {
              setDetail((prev) =>
                prev && prev.summary.id === targetAssistantId
                  ? {
                      ...prev,
                      summary: syncResp.summary,
                    }
                  : prev,
              );
            }
          }
        } catch {
          if (disposed || loopGen !== requestGenRef.current) break;
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
    };

    void runLoop();

    const onUpdated = (ev: Event) => {
      const targetHost = (ev as CustomEvent<{ hostId?: string }>).detail
        ?.hostId;
      if (!targetHost || targetHost === targetHostId) {
        void loadSnapshot();
      }
    };
    window.addEventListener(ASSISTANTS_UPDATED_EVENT, onUpdated);
    return () => {
      disposed = true;
      window.removeEventListener(ASSISTANTS_UPDATED_EVENT, onUpdated);
    };
  }, [selectionKey]);

  useEffect(() => {
    timelineEndRef.current?.scrollIntoView?.({ block: "end" });
  }, [events.length, detail?.pending_decisions.length]);

  const tasksBySessionId = useMemo(() => {
    const map = new Map<string, ManagedTaskRecord>();
    for (const t of detail?.active_tasks ?? []) {
      map.set(t.session_id, t);
    }
    return map;
  }, [detail?.active_tasks]);

  const projectMap = useMemo(
    () =>
      new Map(
        projects
          .filter((p) => p.hostId === selection.hostId)
          .map((p) => [p.id, p.name]),
      ),
    [projects, selection.hostId],
  );

  const handleSaveForm = async () => {
    if (formBusy) return;
    setError("");
    let input;
    try {
      input = draftToConfigInput(
        draft,
        providers,
        selection.mode === "create",
        selection.mode === "view" ? detail?.config : null,
      );
    } catch (err) {
      setError(message(err));
      return;
    }
    const gen = requestGenRef.current;
    setFormBusy(true);
    try {
      if (selection.mode === "create") {
        const created = await assistants.createAssistant(draft.hostId, input);
        if (!mountedRef.current || gen !== requestGenRef.current) return;
        onSelectAssistant(draft.hostId, created.summary.id);
      } else if (detail) {
        const targetHostId = selection.hostId;
        const targetAssistantId = detail.summary.id;
        const updated = await assistants.updateAssistant(
          targetHostId,
          targetAssistantId,
          input,
        );
        if (!mountedRef.current || gen !== requestGenRef.current) return;
        setDetail(updated);
        onDetailLoaded?.(targetHostId, targetAssistantId, updated);
        setEditingConfig(false);
      }
    } catch (err) {
      if (mountedRef.current && gen === requestGenRef.current) {
        setError(message(err));
      }
    } finally {
      if (mountedRef.current && gen === requestGenRef.current) {
        setFormBusy(false);
      }
    }
  };

  const handleSendMessage = async () => {
    if (selection.mode !== "view" || !composerText.trim() || actionBusy) return;
    const text = composerText.trim();
    const { hostId, assistantId } = selection;
    const gen = requestGenRef.current;
    setComposerText("");
    setError("");
    setActionBusy(true);
    try {
      await request(hostId, {
        method: "send_assistant_message",
        assistant_id: assistantId,
        request_id: globalThis.crypto.randomUUID(),
        text,
      });
      if (gen !== requestGenRef.current) return;
      await loadSnapshot();
      emitAssistantsUpdated(hostId);
    } catch (err) {
      if (gen === requestGenRef.current) {
        setComposerText(text);
        setError(message(err));
      }
    } finally {
      if (gen === requestGenRef.current) {
        setActionBusy(false);
      }
    }
  };

  const handlePlanDecision = async (
    decisionId: string,
    approved: boolean,
    checkedItems: ProposedTaskItem[],
  ) => {
    if (selection.mode !== "view" || actionBusy) return;
    const { hostId, assistantId } = selection;
    const gen = requestGenRef.current;
    setError("");
    setActionBusy(true);
    try {
      const approvedLaunches = approved
        ? checkedItems.map((item) => ({
            item_id: item.item_id,
            session_id: globalThis.crypto.randomUUID(),
          }))
        : [];
      const resp = await request(hostId, {
        method: "decide_assistant_plan",
        assistant_id: assistantId,
        decision_id: decisionId,
        approved,
        approved_launches: approvedLaunches,
      });
      if (!mountedRef.current || gen !== requestGenRef.current) return;
      if (
        resp.kind === "assistant_detail" &&
        resp.detail.summary.id === assistantId
      ) {
        setDetail(resp.detail);
        onDetailLoaded?.(hostId, assistantId, resp.detail);
      }
      await loadSnapshot();
      emitAssistantsUpdated(hostId);
    } catch (err) {
      if (mountedRef.current && gen === requestGenRef.current) {
        setError(message(err));
      }
    } finally {
      if (mountedRef.current && gen === requestGenRef.current) {
        setActionBusy(false);
      }
    }
  };

  if (selection.mode === "create" || editingConfig) {
    const isCreate = selection.mode === "create";
    return (
      <main id="assistant-stage" className="assistant-stage">
        <Topbar className="topbar">
          <div className="topbar-project">
            {sidebarControls}
            {!isCreate && (
              <Button
                size="xs"
                variant="ghost"
                leading={<ArrowLeft size={14} />}
                onClick={() => setEditingConfig(false)}
              >
                返回对话
              </Button>
            )}
            <div className="topbar-title">
              <Bot size={15.5} />
              <strong>
                {isCreate ? "新建助理" : `配置「${detail?.summary.name}」`}
              </strong>
            </div>
          </div>
          <div className="topbar-actions">
            <Button
              size="xs"
              variant="ghost"
              disabled={formBusy}
              onClick={() => {
                if (isCreate) onCancelCreate();
                else setEditingConfig(false);
              }}
            >
              取消
            </Button>
            <Button
              size="xs"
              variant="primary"
              busy={formBusy}
              onClick={() => void handleSaveForm()}
            >
              {isCreate ? "创建助理" : "保存配置"}
            </Button>
          </div>
        </Topbar>
        <div className="assistant-timeline">
          <PageContainer size="narrow">
            {error && <NoticeBanner tone="danger">{error}</NoticeBanner>}
            <AssistantEditorForm
              mode={isCreate ? "create" : "edit"}
              draft={draft}
              editingAssistant={!isCreate ? detail?.summary : undefined}
              onChange={setDraft}
              hosts={hosts}
              projects={projects}
              providers={providers}
              hostAgents={hostAgents}
              hostSupportsAssistants={hostSupportsAssistants}
              busy={formBusy}
              onOpenProviders={onOpenProviderSettings}
              onReauthorizeProject={
                !isCreate && detail
                  ? (projectId) => {
                      const gen = requestGenRef.current;
                      const targetHostId = selection.hostId;
                      const targetAssistantId = detail.summary.id;
                      void assistants
                        .reauthorizeProject(
                          targetHostId,
                          targetAssistantId,
                          projectId,
                        )
                        .then((updated) => {
                          if (
                            !mountedRef.current ||
                            gen !== requestGenRef.current
                          ) {
                            return;
                          }
                          setDetail(updated);
                          onDetailLoaded?.(
                            targetHostId,
                            targetAssistantId,
                            updated,
                          );
                        })
                        .catch((err) => {
                          if (
                            mountedRef.current &&
                            gen === requestGenRef.current
                          ) {
                            setError(message(err));
                          }
                        });
                    }
                  : undefined
              }
            />
          </PageContainer>
        </div>
      </main>
    );
  }

  const assistant = detail?.summary;
  const isPaused = assistant?.status === "paused";
  const hostName =
    selection.hostId === "local"
      ? "本机"
      : (hosts.find((h) => h.id === selection.hostId)?.name ??
        selection.hostId);
  const pendingPlans = (detail?.pending_decisions ?? []).filter(
    (d): d is Extract<AssistantDecisionItem, { kind: "task_plan" }> =>
      d.kind === "task_plan",
  );
  const dispatchedSessionIdsInStream = new Set<string>();
  for (const ev of events) {
    if (ev.event.kind === "managed_task_card") {
      dispatchedSessionIdsInStream.add(ev.event.task.session_id);
    }
  }
  const extraActiveTasks = (detail?.active_tasks ?? []).filter(
    (t) => !dispatchedSessionIdsInStream.has(t.session_id),
  );

  return (
    <main id="assistant-stage" className="assistant-stage">
      <Topbar className="topbar">
        <div className="topbar-project">
          {sidebarControls}
          <div className="topbar-title">
            <Bot size={15.5} />
            <strong>{assistant?.name ?? "助理"}</strong>
            <div className="assistant-topbar-meta">
              <Badge>{hostName}</Badge>
              {assistant && (
                <Badge tone={assistantStatusBadgeTone(assistant.status)}>
                  {assistantStatusLabel(assistant.status)}
                </Badge>
              )}
            </div>
          </div>
        </div>
        <div className="topbar-actions">
          {assistant && (
            <>
              <Button
                size="xs"
                variant="ghost"
                disabled={actionBusy || isPaused}
                leading={<RefreshCw size={13} />}
                title="立即触发一次助理进度巡检"
                onClick={() => {
                  void assistants
                    .wakeNow(selection.hostId, assistant.id)
                    .then(() => loadSnapshot())
                    .catch((err) => setError(message(err)));
                }}
              >
                巡检
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={actionBusy}
                leading={isPaused ? <Play size={13} /> : <Pause size={13} />}
                onClick={() => {
                  const gen = requestGenRef.current;
                  const targetHostId = selection.hostId;
                  const targetAssistantId = assistant.id;
                  void assistants
                    .setPaused(targetHostId, targetAssistantId, !isPaused)
                    .then((updated) => {
                      if (
                        !mountedRef.current ||
                        gen !== requestGenRef.current
                      ) {
                        return;
                      }
                      setDetail(updated);
                      onDetailLoaded?.(
                        targetHostId,
                        targetAssistantId,
                        updated,
                      );
                    })
                    .catch((err) => {
                      if (mountedRef.current && gen === requestGenRef.current) {
                        setError(message(err));
                      }
                    });
                }}
              >
                {isPaused ? "恢复" : "暂停"}
              </Button>
              <IconButton
                size="sm"
                label="压缩当前上下文分段"
                title="归档并压缩当前对话分段"
                disabled={actionBusy || assistant.status === "waking"}
                onClick={() => {
                  setActionBusy(true);
                  void request(selection.hostId, {
                    method: "compact_assistant_segment",
                    assistant_id: assistant.id,
                  })
                    .then(() => loadSnapshot())
                    .catch((err) => setError(message(err)))
                    .finally(() => setActionBusy(false));
                }}
              >
                <Minimize2 size={14.5} />
              </IconButton>
              <IconButton
                size="sm"
                label="助理配置"
                title="编辑助理模型与授权范围"
                onClick={() => {
                  setDraft(
                    detail
                      ? assistantConfigToDraft(selection.hostId, detail.config)
                      : assistantSummaryToDraft(selection.hostId, assistant),
                  );
                  setEditingConfig(true);
                }}
              >
                <Settings2 size={15} />
              </IconButton>
            </>
          )}
          {!workspaceVisible && (
            <>
              <span className="titlebar-divider" aria-hidden="true" />
              <IconButton
                size="sm"
                className="panel-toggle"
                label="展开助理工作区"
                title="展开助理工作区"
                onClick={onToggleWorkspace}
              >
                <PanelRight size={15.5} />
              </IconButton>
            </>
          )}
        </div>
      </Topbar>

      {(error ||
        assistant?.status === "awaiting_credentials" ||
        assistant?.status === "lease_error" ||
        (assistant?.invalidated_project_ids.length ?? 0) > 0) && (
        <div className="assistant-stage-banners">
          {error && <NoticeBanner tone="danger">{error}</NoticeBanner>}
          {assistant?.status === "awaiting_credentials" && (
            <NoticeBanner
              tone="warning"
              action={
                <Button
                  size="xs"
                  variant="subtle"
                  onClick={() => {
                    void assistants
                      .wakeNow(selection.hostId, assistant.id)
                      .then(() => loadSnapshot())
                      .catch((err) => setError(message(err)));
                  }}
                >
                  附带凭据继续运行
                </Button>
              }
            >
              <strong>等待桌面端提供模型凭据。</strong>{" "}
              远端助理在桌面断开期间暂停了唤醒，点击继续即可附带当前授权提供商快照恢复。
            </NoticeBanner>
          )}
          {assistant?.status === "lease_error" && (
            <NoticeBanner tone="danger">
              <strong>模型提供商认证异常：</strong>
              {assistant.pause_reason ?? "上游模型提供商拒绝了当前 API 凭据。"}
            </NoticeBanner>
          )}
          {(assistant?.invalidated_project_ids ?? []).map((pid) => {
            const pName = projectMap.get(pid) ?? pid;
            return (
              <NoticeBanner
                key={pid}
                tone="warning"
                action={
                  <Button
                    size="xs"
                    variant="subtle"
                    onClick={() => {
                      if (!assistant) return;
                      const gen = requestGenRef.current;
                      const targetHostId = selection.hostId;
                      const targetAssistantId = assistant.id;
                      void assistants
                        .reauthorizeProject(
                          targetHostId,
                          targetAssistantId,
                          pid,
                        )
                        .then((updated) => {
                          if (
                            !mountedRef.current ||
                            gen !== requestGenRef.current
                          ) {
                            return;
                          }
                          setDetail(updated);
                          onDetailLoaded?.(
                            targetHostId,
                            targetAssistantId,
                            updated,
                          );
                        })
                        .catch((err) => {
                          if (
                            mountedRef.current &&
                            gen === requestGenRef.current
                          ) {
                            setError(message(err));
                          }
                        });
                    }}
                  >
                    重新授权当前路径
                  </Button>
                }
              >
                <strong>{`项目「${pName}」目录已变更。`}</strong>{" "}
                项目绑定路径已更新，助理已自动冻结对该目录的检视与任务派发，请确认新路径后恢复。
              </NoticeBanner>
            );
          })}
        </div>
      )}

      <div className="assistant-timeline">
        <div className="assistant-timeline-inner">
          {hasEarlierEvents && (
            <div className="assistant-segment-divider">
              <Button
                size="xs"
                variant="subtle"
                busy={loadingEarlier}
                onClick={() => void loadEarlierEvents()}
              >
                加载更早记录
              </Button>
            </div>
          )}
          {events.length === 0 && extraActiveTasks.length === 0 ? (
            <EmptyState
              icon={<Bot size={24} />}
              title={`与「${assistant?.name ?? "助理"}」开始协作`}
              description="直接交代跨任务目标（例如：检查授权项目现状、拆解前后端修改计划、跟踪多个 Worker 会话并汇总变更）。"
            />
          ) : (
            events.map((ev) => {
              const e = ev.event;
              switch (e.kind) {
                case "user_message":
                  return (
                    <div key={ev.seq} className="assistant-user-turn">
                      <div className="assistant-user-bubble">{e.text}</div>
                    </div>
                  );
                case "assistant_text":
                  return (
                    <div key={ev.seq} className="assistant-reply-block">
                      <ReactMarkdown
                        remarkPlugins={[
                          REMARK_GFM_PLUGIN,
                          remarkCjkFriendlyAttention,
                        ]}
                      >
                        {e.text}
                      </ReactMarkdown>
                    </div>
                  );
                case "control_tool":
                  return (
                    <div key={ev.seq} className="assistant-tool-row">
                      <div className="assistant-tool-header">
                        <span className="assistant-tool-title">
                          <Wrench size={12} />
                          <span>{e.name}</span>
                        </span>
                        <Badge tone={e.is_error ? "danger" : "neutral"}>
                          {e.is_error ? "失败" : "完成"}
                        </Badge>
                      </div>
                      {e.summary && <div>{e.summary}</div>}
                    </div>
                  );
                case "managed_task_card": {
                  const liveTask =
                    tasksBySessionId.get(e.task.session_id) ?? e.task;
                  const projName =
                    liveTask.project_name ||
                    (liveTask.project_id
                      ? (projectMap.get(liveTask.project_id) ??
                        liveTask.project_id)
                      : "通用工作区");
                  return (
                    <ManagedTaskCard
                      key={ev.seq}
                      task={liveTask}
                      projectName={projName}
                      onOpenSession={() =>
                        onOpenWorkerSession(
                          selection.hostId,
                          liveTask.session_id,
                        )
                      }
                      onInspectChanges={() =>
                        onInspectWorkspaceTab("changes", liveTask.session_id)
                      }
                    />
                  );
                }
                case "segment_rotated":
                  return (
                    <div key={ev.seq} className="assistant-segment-divider">
                      <span>已归档并压缩上一段上下文</span>
                    </div>
                  );
                case "turn_state":
                  return e.failed && e.message ? (
                    <NoticeBanner key={ev.seq} tone="danger">
                      {e.message}
                    </NoticeBanner>
                  ) : null;
                case "silent_wake_entry":
                  return (
                    <div key={ev.seq} className="assistant-segment-divider">
                      <span>{e.digest.action_summary}</span>
                    </div>
                  );
                case "wake_started":
                case "decision_requested":
                case "decision_resolved":
                  return null;
              }
            })
          )}

          {extraActiveTasks.map((task) => {
            const projName =
              task.project_name ||
              (task.project_id
                ? (projectMap.get(task.project_id) ?? task.project_id)
                : "通用工作区");
            return (
              <ManagedTaskCard
                key={task.session_id}
                task={task}
                projectName={projName}
                onOpenSession={() =>
                  onOpenWorkerSession(selection.hostId, task.session_id)
                }
                onInspectChanges={() =>
                  onInspectWorkspaceTab("changes", task.session_id)
                }
              />
            );
          })}
          <div ref={timelineEndRef} />
        </div>
      </div>

      <div className="assistant-bottom-stack">
        {pendingPlans.map((decision) => (
          <TaskPlanApprovalCard
            key={decision.decision_id}
            decision={decision}
            projects={projects}
            hostId={selection.hostId}
            busy={actionBusy}
            onApprove={(checkedItems) =>
              void handlePlanDecision(decision.decision_id, true, checkedItems)
            }
            onReject={() =>
              void handlePlanDecision(decision.decision_id, false, [])
            }
            onRefineInComposer={(text) => setComposerText(text)}
          />
        ))}

        <div className="assistant-composer">
          <textarea
            aria-label="向助理发送指令"
            className="assistant-composer-textarea"
            placeholder="向助理交代目标、询问托管任务进展，或要求调整执行计划…"
            value={composerText}
            disabled={actionBusy}
            onChange={(e) => setComposerText(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault();
                void handleSendMessage();
              }
            }}
          />
          <div className="assistant-composer-footer">
            <span className="assistant-composer-hint">
              Enter 发送 · Shift + Enter 换行
            </span>
            {assistant?.status === "waking" ? (
              <Button
                size="sm"
                variant="danger"
                intent="danger"
                leading={<Square size={12.5} />}
                onClick={() => {
                  if (!assistant) return;
                  void request(selection.hostId, {
                    method: "cancel_assistant_turn",
                    assistant_id: assistant.id,
                  })
                    .then(() => loadSnapshot())
                    .catch((err) => setError(message(err)));
                }}
              >
                停止思考
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                busy={actionBusy}
                disabled={!composerText.trim()}
                leading={<Send size={13} />}
                onClick={() => void handleSendMessage()}
              >
                发送
              </Button>
            )}
          </div>
        </div>
      </div>
    </main>
  );
}
