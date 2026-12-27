import { Clock, Folder, PanelRight, SquareArrowDownLeft } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LinkHandling } from "./LinkHandling";
import { ScheduleEditorDialog } from "./ScheduleEditorDialog";
import {
  createInitialFormState,
  type ScheduleFormState,
} from "./scheduleFormHelpers";
import { SessionMentionsProvider } from "./SessionMentions";
import { SessionMenuButton } from "./SessionMenuButton";
import {
  isManagedWorkspaceProjectId,
  isManagedWorkspaceSession,
  type HostedSession,
} from "./sessionNavigation";
import { SettingsPage } from "./SettingsPage";
import {
  adoptSideAdmission,
  clearSideAdmissionIfRequest,
  closeSideChat,
  exportSideAdmissionHandoff,
  isSideOperationInFlight,
  SideChat,
  sideDraftKey,
} from "./SideChat";
import { shouldTransferAdmission } from "./sendAdmission";
import { SideChatRecoveryDialog } from "./SideChatRecoveryDialog";
import { SshPasswordDialog } from "./SshPasswordDialog";
import { StatusCenter } from "./StatusCenter";
import { TaskInfo } from "./TaskInfo";
import { TaskOverview } from "./TaskOverview";
import { Workspace } from "./Workspace";
import { message, request } from "./api";
import { useAppLifecycle } from "./appLifecycle";
import { supportsSideChatAgent } from "./composerActions";
import { Conversation } from "./Conversation";
import {
  buildCanvasTaskMessage,
  canvasTaskError,
  canvasTaskMatchesScope,
  mergeCanvasTasks,
  type CanvasTaskPayload,
} from "./designSystemDoc";
import {
  DETACHED_HANDOFF_ACKED_EVENT,
  DOCK_TAB_EVENT,
  PARENT_ACTION_EVENT,
  ackDetachedParentAction,
  ackDetachedWindowInit,
  ackDockDetachedWindow,
  confirmDetachedWindowClose,
  dispatchDetachedParentAction,
  dockDetachedWindow,
  findDetachedTabWindow,
  openDetachedWindow,
  subscribeTauriEvent,
  updateDetachedWindowMeta,
  useDetachedWindows,
  type DetachedHandoffAckPayload,
  type DetachedParentActionPayload,
  type DetachedTaskInitPayload,
  type DetachedWindowBoundsHint,
  type DockEventEnvelope,
  type SideAdmissionTransfer,
} from "./detachedWindows";
import {
  DraftStore,
  isDraftNonEmpty,
  patchScopedCanvasTask,
  readScopedCanvasTask,
  type Draft,
} from "./drafts";
import { isMarkdownFile } from "./FileTextView";
import type { HtmlPreviewRequest } from "./messageActions";
import type { Effort } from "./protocol";
import { formatDesignTitleFromPath } from "./prototypeSandbox";
import { wakeSessionPoll } from "./sessionEquality";
import {
  HOST_SESSION_STATES_EVENT,
  type HostSessionStatesDetail,
} from "./sessionStateSync";
import { useStatusNotices, type StatusNotice } from "./statusNotices";
import { latestTurnChanges } from "./transcript";
import { Button, IconButton, SplitHandle, StageIsland, Topbar } from "./ui";
import { useSchedules } from "./useSchedules";
import { useSubagents } from "./useSubagents";
import { useWorkbench } from "./useWorkbench";
import {
  CONVERSATION_MIN_WIDTH,
  focusOpenDesignCanvasFile,
  openBrowser,
  openDesignCanvas,
  openHtmlPreview,
  openSideChatTab,
  openSubagent,
  openSubagents,
  openTaskInfo,
  openTurnChanges,
  openWorkspaceResource,
  readWorkspace,
  restoreDockedTab,
  sideChatId,
  updateWorkspace,
  type WorkspaceTab,
} from "./workspaceState";

export function DetachedTaskWindow({
  payload,
}: {
  payload: DetachedTaskInitPayload;
}) {
  useAppLifecycle();
  const workbench = useWorkbench({
    detachedTask: {
      hostId: payload.hostId,
      hostName: payload.hostName,
      host: payload.host,
      projectId: payload.projectId,
      sessionId: payload.sessionId,
      initialSession: payload.session,
    },
  });
  const detachedWindows = useDetachedWindows();
  const [mainComposerFocus, setMainComposerFocus] = useState(0);
  const [docking, setDocking] = useState(false);
  const dockingRef = useRef(false);
  const dockSurfaceRef = useRef<HTMLDivElement>(null);
  const [scheduleDialog, setScheduleDialog] = useState<{
    open: boolean;
    initialState: ScheduleFormState;
    editingTaskId?: string | null;
    focusScheduleTime?: boolean;
  } | null>(null);
  const schedules = useSchedules({
    hosts: workbench.hosts,
    isHostConnected: workbench.isHostConnected,
    hostSupportsSchedules: workbench.hostSupportsSchedules,
    hostConnectionVersions: workbench.hostConnectionVersions,
  });

  useEffect(() => {
    const onHostStates = (event: globalThis.Event) => {
      const detail = (event as CustomEvent<HostSessionStatesDetail>).detail;
      if (
        detail?.hostId === payload.hostId &&
        detail.frame.deleted_ids?.includes(payload.sessionId)
      ) {
        void confirmDetachedWindowClose();
      }
    };
    window.addEventListener(
      HOST_SESSION_STATES_EVENT,
      onHostStates as EventListener,
    );
    return () => {
      window.removeEventListener(
        HOST_SESSION_STATES_EVENT,
        onHostStates as EventListener,
      );
    };
  }, [payload.hostId, payload.sessionId]);

  const drafts = useRef(new DraftStore()).current;
  const adoptedRef = useRef(false);
  if (!adoptedRef.current) {
    adoptedRef.current = true;
    const mainKey = JSON.stringify([payload.hostId, payload.sessionId]);
    let adoptedMain: Draft | undefined;
    if (payload.initialDraft) {
      const res = drafts.receiveHandoff(mainKey, payload.initialDraft);
      adoptedMain = res.ok ? res.draft : drafts.get(mainKey);
    }
    if (payload.pendingSend) {
      workbench.adoptPendingSend(
        payload.hostId,
        payload.sessionId,
        payload.pendingSend,
        adoptedMain,
        () => {
          if (adoptedMain) drafts.clearAfterAdmission(mainKey, adoptedMain);
        },
      );
    }
    const sideKeys = new Set([
      ...Object.keys(payload.sideDrafts ?? {}),
      ...Object.keys(payload.sideAdmissions ?? {}),
    ]);
    for (const key of sideKeys) {
      const incoming = payload.sideDrafts?.[key];
      if (incoming) drafts.receiveHandoff(key, incoming);
      const sideAdm = payload.sideAdmissions?.[key];
      if (sideAdm) {
        adoptSideAdmission(drafts, key, drafts.get(key), sideAdm);
      }
    }
  }

  // Acknowledge transient draft adoption so the source window releases its copy only after mount.
  useEffect(() => {
    void ackDetachedWindowInit(payload.handoffId).catch(() => undefined);
  }, [payload.handoffId]);

  const pendingHandoffsRef = useRef(new Map<string, () => void>());
  const registerPendingHandoff = useCallback(
    (handoffId: string | null | undefined, onAck: () => void) => {
      if (!handoffId) return;
      const map = pendingHandoffsRef.current;
      if (map.size >= 64) {
        const oldest = map.keys().next().value;
        if (oldest) map.delete(oldest);
      }
      map.set(handoffId, onAck);
    },
    [],
  );

  const {
    hostId,
    connected,
    connecting,
    agent,
    events,
    error,
    setError,
    panel,
    setPanel,
    rightWidth,
    host,
    project: resolvedProject,
    workspaceProject: rawWorkspaceProject,
    session,
    send,
    resize,
    setRetry,
  } = workbench;
  const project =
    resolvedProject ??
    (payload.project && !isManagedWorkspaceProjectId(payload.project.id)
      ? { ...payload.project, hostId }
      : undefined);
  const workspaceProject =
    rawWorkspaceProject ??
    project ??
    (session && isManagedWorkspaceSession(session)
      ? {
          id: session.project_id,
          hostId,
          name:
            session.workspace_kind === "schedule"
              ? "定时任务工作区"
              : "临时工作区",
          path: session.workspace_path ?? "",
        }
      : payload.project
        ? { ...payload.project, hostId }
        : undefined);

  const displayTitle = session?.title ?? payload.title;
  useEffect(() => {
    if (!displayTitle.trim()) return;
    void updateDetachedWindowMeta({ title: displayTitle }).catch(
      () => undefined,
    );
  }, [displayTitle]);

  const routeOrOpenSingletonTab = useCallback(
    (
      kind: "files" | "diff" | "subagents" | "taskInfo",
      openLocal: () => void,
    ) => {
      openLocal();
      const detachedTab = findDetachedTabWindow(
        detachedWindows,
        workbench.workspaceId,
        kind,
      );
      if (!detachedTab) return;
      const updatedTab = readWorkspace(workbench.workspaceId).tabs.find(
        (t) => t.id === kind,
      );
      if (!updatedTab) return;
      updateWorkspace(workbench.workspaceId, (state) => ({
        tabs: state.tabs.filter((t) => t.id !== kind),
      }));
      void openDetachedWindow({
        kind: "tab",
        workspaceId: workbench.workspaceId,
        hostId: payload.hostId,
        hostName: host.name,
        host,
        tabHost: host,
        parentProjectId: project?.id ?? "",
        project: workspaceProject,
        sessionId: payload.sessionId,
        session,
        tabId: updatedTab.id,
        tabKind: updatedTab.kind,
        tabTitle: detachedTab.title,
        tab: updatedTab,
      }).catch((cause) => setError(message(cause)));
    },
    [
      detachedWindows,
      workbench.workspaceId,
      payload.hostId,
      payload.sessionId,
      host,
      project?.id,
      workspaceProject,
      session,
      setError,
    ],
  );

  const openProjectFile = useCallback(
    (path: string) =>
      routeOrOpenSingletonTab("files", () => {
        if (path.endsWith("/")) {
          openWorkspaceResource(workbench.workspaceId, "files", {
            path: path.replace(/\/+$/, ""),
            file: "",
          });
        } else {
          openWorkspaceResource(workbench.workspaceId, "files", {
            file: path,
            markdownPreview: isMarkdownFile(path),
          });
        }
      }),
    [routeOrOpenSingletonTab, workbench.workspaceId],
  );

  const openCanvasFile = useCallback(
    (path: string, focusArtboardId?: string) => {
      try {
        openDesignCanvas(workbench.workspaceId, {
          title: formatDesignTitleFromPath(path),
          focusArtboardId,
          source: { type: "file", path },
          hostId,
          hostName: host.name,
          project,
        });
      } catch (cause) {
        setError(message(cause));
      }
    },
    [workbench.workspaceId, hostId, host.name, project, setError],
  );

  const openInlineCanvas = useCallback(
    (canvasPayload: {
      kind: "html" | "canvas";
      title: string;
      explicitTitle?: boolean;
      code: string;
      focusArtboardId?: string;
    }) => {
      try {
        openDesignCanvas(workbench.workspaceId, {
          title: canvasPayload.title,
          explicitTitle: canvasPayload.explicitTitle,
          focusArtboardId: canvasPayload.focusArtboardId,
          source: {
            type: "inline",
            format: canvasPayload.kind,
            code: canvasPayload.code,
          },
          hostId,
          hostName: host.name,
          project,
        });
      } catch (cause) {
        setError(message(cause));
      }
    },
    [workbench.workspaceId, hostId, host.name, project, setError],
  );

  const openProjectHtmlPreview = useCallback(
    (target: HtmlPreviewRequest) => {
      try {
        if (
          !target.newTab &&
          target.source === "project" &&
          focusOpenDesignCanvasFile(workbench.workspaceId, {
            path: target.path,
            hostId,
            projectId: workspaceProject?.id,
          })
        ) {
          return;
        }
        openHtmlPreview(
          workbench.workspaceId,
          {
            path: target.path,
            source: target.source,
            hostId,
            hostName: host?.name,
            project: target.source === "project" ? workspaceProject : undefined,
          },
          target.newTab ?? true,
        );
      } catch (cause) {
        setError(message(cause));
      }
    },
    [workbench.workspaceId, hostId, host?.name, workspaceProject, setError],
  );

  const dialogOpen =
    !!workbench.passwordPrompt ||
    !!workbench.standaloneSideChat ||
    !!scheduleDialog?.open;
  const merged = panel && workbench.workspace.expanded;
  const conversationHidden = merged && !workbench.workspace.conversationActive;
  const conversationVisible =
    !conversationHidden && !workbench.modal && !dialogOpen;
  const subagentWorkspaceVisible =
    workbench.workspace.visible &&
    !(workbench.workspace.expanded && workbench.workspace.conversationActive) &&
    !workbench.modal &&
    !dialogOpen &&
    workbench.workspace.tabs.some(
      (tab) =>
        tab.id === workbench.workspace.current &&
        (tab.kind === "subagents" || tab.kind === "taskInfo"),
    );
  const sessionBusy =
    !!session &&
    (session.status === "running" ||
      session.status === "waiting" ||
      !!session.agent_session_busy);
  const subagents = useSubagents(
    hostId,
    payload.sessionId,
    connected,
    events,
    workbench.hostConnectionVersions?.[hostId] ?? 0,
    subagentWorkspaceVisible || (conversationVisible && sessionBusy),
    workbench.serverId,
    conversationVisible,
    session,
  );

  const lastTurn = latestTurnChanges(events);
  const lastTurnVersion = lastTurn
    ? JSON.stringify([
        lastTurn.request_id,
        lastTurn.undo,
        lastTurn.interrupted,
        lastTurn.background_pending,
        lastTurn.summary.entries.length,
        lastTurn.summary.added,
        lastTurn.summary.removed,
      ])
    : undefined;
  const showSubagents = useCallback(
    () =>
      routeOrOpenSingletonTab("subagents", () =>
        openSubagents(workbench.workspaceId),
      ),
    [routeOrOpenSingletonTab, workbench.workspaceId],
  );

  const statusNotices: StatusNotice[] = [];
  const hostDetail = workbench.hostErrors[hostId];
  if (hostDetail) {
    statusNotices.push({
      id: `connection:${hostId}`,
      level: "error",
      title: `${host.name} 暂时无法连接`,
      detail: hostDetail,
      action: {
        label: "重新连接",
        run: () => workbench.refreshHost(host),
      },
    });
  } else if (workbench.hostConnectionStatus(hostId) === "connecting") {
    statusNotices.push({
      id: `connection:${hostId}`,
      level: "info",
      title: `${host.name} 正在连接`,
      detail: "连接完成后会自动刷新对话与工作区。",
    });
  }
  if (error && connected && error !== hostDetail) {
    statusNotices.push({
      id: `operation:${hostId}`,
      level: "error",
      title: "操作未完成",
      detail: error,
      action: { label: "知道了", run: () => setError("") },
    });
  }
  if (connected && agent?.available === false) {
    statusNotices.push({
      id: `agent:${hostId}`,
      level: "warning",
      title: `${agent.name} 暂不可用`,
      detail: agent.detail,
      action: {
        label: "环境设置",
        run: () => {
          workbench.setSettingsTab("environments");
          workbench.setModal("settings");
        },
      },
    });
  }
  if (connected && subagents.error) {
    statusNotices.push({
      id: `subagents:${hostId}:${payload.sessionId}`,
      level: "warning",
      title: "子智能体记录暂不可用",
      detail: subagents.error,
      action: subagents.reload
        ? { label: "重试", run: subagents.reload }
        : undefined,
    });
  }
  if (workbench.admissionNotice) {
    statusNotices.push({
      id: `admission:${hostId}:${payload.sessionId}`,
      level: "info",
      title: "消息此前已接收",
      detail: workbench.admissionNotice,
      action: { label: "知道了", run: workbench.dismissAdmissionNotice },
    });
  }
  useStatusNotices(statusNotices);

  useEffect(() => {
    workbench.setPredictionVisible(
      !conversationHidden &&
        workbench.modal !== "settings" &&
        !workbench.standaloneSideChat,
    );
  }, [
    conversationHidden,
    workbench.modal,
    workbench.standaloneSideChat,
    workbench.setPredictionVisible,
  ]);

  const activeHostTasks = useMemo(
    () => schedules.tasksByHost[hostId] ?? [],
    [schedules.tasksByHost, hostId],
  );
  const scheduledTasksById = useMemo(
    () => new Map(activeHostTasks.map((t) => [t.id, t])),
    [activeHostTasks],
  );
  const linkedScheduleTask = useMemo(() => {
    if (!session) return undefined;
    if (session.scheduled_task_id) {
      return scheduledTasksById.get(session.scheduled_task_id);
    }
    return activeHostTasks.find(
      (t) => t.status === "enabled" && t.target_session_id === session.id,
    );
  }, [session, scheduledTasksById, activeHostTasks]);

  const openScheduleDetailInMain = useCallback(
    (targetHostId: string, taskId: string) => {
      void dispatchDetachedParentAction({
        workspaceId: workbench.workspaceId,
        hostId: payload.hostId,
        projectId: project?.id,
        sessionId: payload.sessionId,
        focusParent: true,
        action: {
          type: "openScheduleDetail",
          hostId: targetHostId,
          taskId,
        },
      }).catch((cause) => setError(message(cause)));
    },
    [
      payload.hostId,
      payload.sessionId,
      project?.id,
      setError,
      workbench.workspaceId,
    ],
  );

  const openQuickScheduleDialog = useCallback(
    (defaults?: {
      hostId?: string;
      projectId?: string;
      agent?: string;
      model?: string;
      effort?: Effort;
      permissionMode?: string;
      providerSelection?: import("./protocol").ProviderSelection | null;
      providerName?: string;
      prompt?: string;
      name?: string;
      targetSessionId?: string;
    }) => {
      const targetHostId = defaults?.hostId ?? hostId;
      const boundProjectId =
        defaults?.projectId !== undefined
          ? defaults.projectId
          : project && !isManagedWorkspaceProjectId(project.id)
            ? project.id
            : "";
      const inheritedProviderSelection =
        defaults?.providerSelection !== undefined
          ? defaults.providerSelection
          : (session?.provider_selection ?? null);
      const inheritedProviderName =
        defaults?.providerName !== undefined
          ? defaults.providerName
          : (session?.provider_name ?? "");
      setScheduleDialog({
        open: true,
        initialState: createInitialFormState({
          hostId: targetHostId,
          projectId: boundProjectId,
          agent: defaults?.agent ?? session?.agent ?? agent?.id ?? "claude",
          model: defaults?.model ?? session?.model ?? "",
          effort: defaults?.effort ?? session?.effort ?? "",
          permissionMode:
            defaults?.permissionMode ?? session?.permission_mode ?? "",
          providerSelection: inheritedProviderSelection,
          providerName: inheritedProviderName,
          prompt: defaults?.prompt ?? "",
          name: defaults?.name ?? "",
          sessionMode: defaults?.targetSessionId
            ? "target_session"
            : "new_session",
          targetSessionId: defaults?.targetSessionId ?? "",
        }),
      });
    },
    [hostId, project, session, agent],
  );

  const openScheduleForSession = useCallback(
    (targetSession: HostedSession) => {
      const lastUserPrompt = [...events]
        .reverse()
        .find((ev) => ev.event.kind === "user")?.event;
      openQuickScheduleDialog({
        hostId: targetSession.hostId,
        projectId: isManagedWorkspaceProjectId(targetSession.project_id)
          ? ""
          : targetSession.project_id,
        agent: targetSession.agent,
        model: targetSession.model ?? "",
        effort: targetSession.effort ?? undefined,
        permissionMode: targetSession.permission_mode ?? "",
        providerSelection: targetSession.provider_selection ?? null,
        providerName: targetSession.provider_name ?? "",
        name: targetSession.title,
        prompt:
          lastUserPrompt && lastUserPrompt.kind === "user"
            ? lastUserPrompt.text
            : "",
        targetSessionId: targetSession.id,
      });
    },
    [events, openQuickScheduleDialog],
  );

  const supportsSide =
    !!session &&
    workbench.supportsSideChat &&
    supportsSideChatAgent(session.agent) &&
    (session.agent !== "claude" || workbench.supportsClaudeSideChat);
  const canOpenSide =
    supportsSide && !!session.native_id && !session.archived && connected;

  const showSide = async (text?: string, quote = false) => {
    if (!canOpenSide || !session) return false;
    const owner = workbench.workspaceId;
    const tabs = workbench.workspace.tabs;
    const tab =
      tabs.find(
        (item) =>
          item.kind === "sideChat" && item.id === workbench.workspace.current,
      ) ?? tabs.filter((item) => item.kind === "sideChat").at(-1);
    const sideId = (tab && sideChatId(tab.id)) ?? crypto.randomUUID();
    if (text) {
      const key = sideDraftKey(hostId, session.id, sideId);
      const draft = drafts.get(key);
      drafts.update(
        key,
        quote
          ? { quotes: [...(draft.quotes ?? []), text] }
          : { text: [draft.text, text].filter(Boolean).join("\n\n") },
      );
    }
    openSideChatTab(owner, sideId, true);
    return true;
  };
  const showSideRef = useRef(showSide);
  showSideRef.current = showSide;
  const quoteInSide = useCallback((text: string) => {
    void showSideRef.current(text, true);
  }, []);

  const stageDesignTaskCb = useCallback(
    (task: string | CanvasTaskPayload): string | void => {
      const targetSid = payload.sessionId;
      const key = JSON.stringify([payload.hostId, targetSid]);
      const current = drafts.get(key);
      if (typeof task === "string") {
        const trimmed = task.trim();
        if (!trimmed) return;
        drafts.update(key, {
          text: [current.text.trim(), trimmed].filter(Boolean).join("\n\n"),
        });
      } else {
        const scopedTask: CanvasTaskPayload = {
          ...task,
          hostId: task.hostId ?? payload.hostId,
          projectId: task.projectId ?? project?.id ?? "",
        };
        if (!canvasTaskMatchesScope(scopedTask, payload.hostId, project?.id)) {
          return "当前画布属于其他主机或项目，无法添加到此对话。";
        }
        const taskErr = canvasTaskError(scopedTask);
        if (taskErr) return taskErr;
        const existingInScope = readScopedCanvasTask(
          current,
          payload.hostId,
          project?.id,
        );
        const mergedTask = mergeCanvasTasks(existingInScope, scopedTask);
        if (!mergedTask.ok) {
          return mergedTask.error;
        }
        drafts.update(
          key,
          patchScopedCanvasTask(
            current,
            payload.hostId,
            project?.id,
            mergedTask.task,
            false,
          ),
        );
      }
      if (
        workbench.workspace.expanded &&
        !workbench.workspace.conversationActive
      ) {
        updateWorkspace(workbench.workspaceId, {
          conversationActive: true,
        });
      }
      setMainComposerFocus((value) => value + 1);
    },
    [
      drafts,
      payload.hostId,
      payload.sessionId,
      project?.id,
      workbench.workspace.conversationActive,
      workbench.workspace.expanded,
      workbench.workspaceId,
    ],
  );
  const stageDesignTask = !session?.archived ? stageDesignTaskCb : undefined;
  const directSubmitRef = useRef<((text: string) => Promise<boolean>) | null>(
    null,
  );
  const registerDirectSubmit = useCallback(
    (fn: ((text: string) => Promise<boolean>) | null) => {
      directSubmitRef.current = fn;
    },
    [],
  );
  const canSendDesignTask =
    connected && (agent?.available ?? false) && (!session || !session.archived);
  const sendDesignTaskCb = useCallback(
    async (task: string | CanvasTaskPayload) => {
      let wireText = "";
      if (typeof task === "string") {
        wireText = task.trim();
      } else {
        const scopedTask: CanvasTaskPayload = {
          ...task,
          hostId: task.hostId ?? payload.hostId,
          projectId: task.projectId ?? project?.id ?? "",
        };
        if (!canvasTaskMatchesScope(scopedTask, payload.hostId, project?.id)) {
          return false;
        }
        if (canvasTaskError(scopedTask)) {
          return false;
        }
        wireText = buildCanvasTaskMessage("", scopedTask);
      }
      if (!wireText) return false;
      const submitFn = directSubmitRef.current;
      if (!submitFn) return false;
      return submitFn(wireText);
    },
    [payload.hostId, project?.id],
  );
  const sendDesignTask = canSendDesignTask ? sendDesignTaskCb : undefined;

  const addToMainChat = useCallback(
    (quote: string) => {
      if (session?.archived) return;
      const key = JSON.stringify([payload.hostId, payload.sessionId]);
      const current = drafts.get(key);
      drafts.update(key, {
        quotes: [...(current.quotes ?? []), quote],
      });
      if (
        workbench.workspace.expanded &&
        !workbench.workspace.conversationActive
      ) {
        updateWorkspace(workbench.workspaceId, {
          conversationActive: true,
        });
      }
      setMainComposerFocus((value) => value + 1);
    },
    [
      drafts,
      payload.hostId,
      payload.sessionId,
      session?.archived,
      workbench.workspace.conversationActive,
      workbench.workspace.expanded,
      workbench.workspaceId,
    ],
  );

  // Listen for handoff ACKs, tabs docking back into this detached Task Window, or parent actions.
  useEffect(() => {
    let disposed = false;
    const unlisteners = [
      subscribeTauriEvent<DetachedHandoffAckPayload>(
        DETACHED_HANDOFF_ACKED_EVENT,
        (ack) => {
          if (disposed || !ack?.handoffId) return;
          const finalize = pendingHandoffsRef.current.get(ack.handoffId);
          if (finalize) {
            pendingHandoffsRef.current.delete(ack.handoffId);
            finalize();
          }
        },
      ),
      subscribeTauriEvent<DockEventEnvelope>(DOCK_TAB_EVENT, (envelope) => {
        if (disposed || !envelope?.dockId) return;
        const dockReq = envelope.request;
        if (dockReq?.kind !== "tab") return;
        try {
          if (dockingRef.current) {
            throw new Error(
              "任务窗口正在移回主窗口，请稍后再将任务分支移回；当前窗口和草稿会保留",
            );
          }
          if (dockReq.tab.kind === "sideChat") {
            const sid = sideChatId(dockReq.tab.id);
            if (sid) {
              const sKey = sideDraftKey(payload.hostId, payload.sessionId, sid);
              if (dockReq.sideDraft) {
                const res = drafts.receiveHandoff(sKey, dockReq.sideDraft);
                if (!res.ok) throw new Error(res.reason);
              }
              if (dockReq.sideAdmission) {
                adoptSideAdmission(
                  drafts,
                  sKey,
                  drafts.get(sKey),
                  dockReq.sideAdmission,
                );
              }
            }
          }
          restoreDockedTab(workbench.workspaceId, dockReq.tab);
          void ackDockDetachedWindow(envelope.dockId).catch(() => undefined);
        } catch (cause) {
          const errMsg = message(cause);
          setError(errMsg);
          void ackDockDetachedWindow(envelope.dockId, errMsg).catch(
            () => undefined,
          );
        }
      }),
      subscribeTauriEvent<DetachedParentActionPayload>(
        PARENT_ACTION_EVENT,
        (actionReq) => {
          if (disposed) return;
          const act = actionReq.action;
          if (act.type === "openSideChat") {
            openSideChatTab(
              workbench.workspaceId,
              act.sideId,
              false,
              act.title,
              act.customTitle,
            );
            return;
          }
          if (act.type === "openBrowser") {
            openBrowser(workbench.workspaceId, act.url, true);
            return;
          }
          if (act.type === "quoteToMain") {
            addToMainChat(act.quote);
          } else if (act.type === "stageCanvasTask") {
            const ackParentAction = (err?: string | null) => {
              if (!actionReq.ackId) return;
              void ackDetachedParentAction(actionReq.ackId, err).catch(
                () => undefined,
              );
            };
            const sourceHostId = actionReq.tabHostId ?? actionReq.hostId;
            const sourceProjectId =
              actionReq.tabProjectId ?? actionReq.projectId ?? "";
            const ownerProjectId = project?.id ?? "";
            if (
              sourceHostId !== payload.hostId ||
              sourceProjectId !== ownerProjectId
            ) {
              const errMsg = "当前画布属于其他主机或项目，无法添加到此对话。";
              setError(errMsg);
              ackParentAction(errMsg);
              return;
            }
            const err = stageDesignTaskCb(act.task);
            if (typeof err === "string" && err) {
              setError(err);
              ackParentAction(err);
              return;
            }
            ackParentAction();
          } else if (act.type === "openProjectFile") {
            const sourceHostId = actionReq.tabHostId ?? actionReq.hostId;
            const sourceProjectId =
              actionReq.tabProjectId ?? actionReq.projectId ?? "";
            if (
              sourceHostId !== payload.hostId ||
              sourceProjectId !== (project?.id ?? "")
            ) {
              setError("该标签所属项目与当前任务不一致，无法在此对话中打开。");
              return;
            }
            openProjectFile(act.path);
          } else if (act.type === "openWorkspaceResource") {
            routeOrOpenSingletonTab(act.kind, () =>
              openWorkspaceResource(workbench.workspaceId, act.kind, {
                path: act.path,
                file: act.file,
                markdownPreview: act.markdownPreview,
              }),
            );
          } else if (act.type === "openSubagents") {
            if (act.taskId) {
              const found = subagents.tasks.find((t) => t.id === act.taskId);
              if (found) {
                routeOrOpenSingletonTab("subagents", () =>
                  openSubagent(workbench.workspaceId, found),
                );
                return;
              }
            }
            showSubagents();
          } else if (act.type === "openDesignCanvas") {
            openCanvasFile(act.path);
          } else if (act.type === "openHtmlPreview") {
            openProjectHtmlPreview({
              path: act.path,
              source: act.source,
              newTab: true,
            });
          }
        },
      ),
    ];
    return () => {
      disposed = true;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [
    addToMainChat,
    drafts,
    openCanvasFile,
    openProjectFile,
    openProjectHtmlPreview,
    payload.hostId,
    payload.sessionId,
    project?.id,
    routeOrOpenSingletonTab,
    setError,
    showSubagents,
    stageDesignTaskCb,
    subagents.tasks,
    workbench.workspaceId,
  ]);

  const handleDockTaskBack = useCallback(async () => {
    if (dockingRef.current) return;
    if (workbench.isSendInFlight(payload.hostId, payload.sessionId)) {
      setError("当前消息正在等待发送确认，请待发送结果返回后再移回主窗口");
      return;
    }
    const sideKeys: string[] = [];
    for (const tab of workbench.workspace.tabs) {
      if (tab.kind !== "sideChat") continue;
      const sid = sideChatId(tab.id);
      if (!sid) continue;
      const sKey = sideDraftKey(payload.hostId, payload.sessionId, sid);
      sideKeys.push(sKey);
      if (isSideOperationInFlight(drafts, sKey)) {
        setError(
          "当前任务分支消息正在等待发送确认，请待结果返回后再移回主窗口",
        );
        return;
      }
    }
    const mainKey = JSON.stringify([payload.hostId, payload.sessionId]);
    const frozenKeys = [mainKey, ...sideKeys];
    dockingRef.current = true;
    if (dockSurfaceRef.current) dockSurfaceRef.current.inert = true;
    for (const key of frozenKeys) drafts.freeze(key);
    setDocking(true);
    try {
      const mainDraft = drafts.get(mainKey);
      const hasMainDraft = isDraftNonEmpty(mainDraft);
      const pendingSend = workbench.exportPendingSend(
        payload.hostId,
        payload.sessionId,
        drafts,
        mainKey,
      );
      const sideDrafts: Record<string, Draft> = {};
      const sideAdmissions: Record<string, SideAdmissionTransfer> = {};
      for (const tab of workbench.workspace.tabs) {
        if (tab.kind !== "sideChat") continue;
        const sid = sideChatId(tab.id);
        if (!sid) continue;
        const key = sideDraftKey(payload.hostId, payload.sessionId, sid);
        const sideDraft = drafts.get(key);
        if (isDraftNonEmpty(sideDraft)) {
          sideDrafts[key] = sideDraft;
        }
        const sideAdm = exportSideAdmissionHandoff(drafts, key);
        if (shouldTransferAdmission(sideAdm)) {
          sideAdmissions[key] = sideAdm;
        }
      }
      await dockDetachedWindow({
        kind: "task",
        hostId: payload.hostId,
        projectId: session?.project_id ?? payload.projectId,
        sessionId: payload.sessionId,
        ...(hasMainDraft ? { draft: mainDraft } : {}),
        ...(Object.keys(sideDrafts).length > 0 ? { sideDrafts } : {}),
        ...(pendingSend ? { pendingSend } : {}),
        ...(Object.keys(sideAdmissions).length > 0 ? { sideAdmissions } : {}),
      });
    } catch (cause) {
      if (dockSurfaceRef.current) dockSurfaceRef.current.inert = false;
      for (const key of frozenKeys) drafts.unfreeze(key);
      dockingRef.current = false;
      setDocking(false);
      setError(message(cause));
    }
  }, [
    drafts,
    payload.hostId,
    payload.projectId,
    payload.sessionId,
    session?.project_id,
    setError,
    workbench,
  ]);

  const handleDetachTab = useCallback(
    async (
      tab: WorkspaceTab,
      tabTitle: string,
      bounds?: DetachedWindowBoundsHint,
    ) => {
      let capturedSideKey: string | undefined;
      let capturedSideDraft: Draft | undefined;
      let initialSideAdmission: SideAdmissionTransfer | undefined;
      if (tab.kind === "sideChat") {
        const sid = sideChatId(tab.id);
        if (sid) {
          const key = sideDraftKey(payload.hostId, payload.sessionId, sid);
          if (isSideOperationInFlight(drafts, key)) {
            throw new Error(
              "当前任务分支消息正在等待发送确认，请待结果返回后再拆分",
            );
          }
          const draft = drafts.get(key);
          capturedSideKey = key;
          capturedSideDraft = draft;
          const sideAdmission = exportSideAdmissionHandoff(drafts, key);
          if (shouldTransferAdmission(sideAdmission)) {
            initialSideAdmission = sideAdmission;
          }
        }
      }
      const tabHostId = tab.hostId ?? payload.hostId;
      const resolvedTabHost =
        workbench.hosts.find((h) => h.id === tabHostId) ??
        (tabHostId === hostId ? host : undefined);
      const tabProject = tab.project ?? workspaceProject;
      const stampedTab: WorkspaceTab = {
        ...tab,
        hostId: tabHostId,
        hostName: tab.hostName ?? resolvedTabHost?.name ?? host.name,
        ...(tabProject ? { project: tabProject } : {}),
      };

      const opened = await openDetachedWindow(
        {
          kind: "tab",
          workspaceId: workbench.workspaceId,
          hostId: payload.hostId,
          hostName: host.name,
          host,
          ...(resolvedTabHost ? { tabHost: resolvedTabHost } : {}),
          parentProjectId: project?.id ?? "",
          project: workspaceProject,
          sessionId: payload.sessionId,
          session,
          tabId: stampedTab.id,
          tabKind: stampedTab.kind,
          tabTitle,
          tab: stampedTab,
          ...(capturedSideDraft && isDraftNonEmpty(capturedSideDraft)
            ? { initialSideDraft: capturedSideDraft }
            : {}),
          ...(initialSideAdmission ? { initialSideAdmission } : {}),
        },
        bounds,
      );

      registerPendingHandoff(opened.handoffId, () => {
        if (capturedSideKey && capturedSideDraft) {
          if (initialSideAdmission) {
            clearSideAdmissionIfRequest(
              drafts,
              capturedSideKey,
              initialSideAdmission,
              () => drafts.clear(capturedSideKey, capturedSideDraft),
            );
          } else {
            drafts.clear(capturedSideKey, capturedSideDraft);
          }
        }
      });

      updateWorkspace(workbench.workspaceId, (state) => ({
        tabs: state.tabs.filter((item) => item.id !== tab.id),
      }));
    },
    [
      drafts,
      host,
      hostId,
      payload.hostId,
      payload.sessionId,
      project?.id,
      registerPendingHandoff,
      session,
      workbench.hosts,
      workbench.workspaceId,
      workspaceProject,
    ],
  );

  const statusCenter =
    !workbench.modal && !dialogOpen ? (
      <StatusCenter />
    ) : (
      <span className="titlebar-control-slot" aria-hidden="true" />
    );

  const conversationActions =
    !workbench.modal && !dialogOpen ? (
      <SessionMenuButton
        state={workbench}
        isDetachedTaskWindow
        onDockTaskBack={() => void handleDockTaskBack()}
        onCreateSchedule={openScheduleForSession}
      />
    ) : null;

  const overview = (
    <TaskOverview
      key={workbench.workspaceId}
      hostId={hostId}
      project={project}
      connected={connected}
      subagents={subagents}
      openChanges={() =>
        routeOrOpenSingletonTab("diff", () =>
          openWorkspaceResource(workbench.workspaceId, "diff"),
        )
      }
      openSubagents={showSubagents}
      openInfo={() =>
        routeOrOpenSingletonTab("taskInfo", () =>
          openTaskInfo(workbench.workspaceId),
        )
      }
      sideChatHistory={
        canOpenSide && session
          ? {
              hostId,
              parentId: session.id,
              currentId: sideChatId(workbench.workspace.current),
              onOpen: (id, tabTitle) =>
                openSideChatTab(workbench.workspaceId, id, false, tabTitle),
            }
          : undefined
      }
    />
  );

  const dockButton = (
    <Button
      variant="ghost"
      size="sm"
      className="detached-dock-btn"
      leading={<SquareArrowDownLeft size={14.5} />}
      disabled={docking}
      title="移回主窗口"
      onClick={() => void handleDockTaskBack()}
    >
      移回主窗口
    </Button>
  );

  return (
    <SessionMentionsProvider workbench={workbench}>
      <LinkHandling workspaceId={workbench.workspaceId}>
        <div
          ref={dockSurfaceRef}
          className={`app sidebar-collapsed detached-window detached-task-window${panel ? " workspace-visible" : ""}${merged ? " workspace-merged" : ""}`}
          style={
            {
              "--sidebar-width": "0px",
              "--conversation-min-width": `${CONVERSATION_MIN_WIDTH}px`,
              "--workspace-width": `${rightWidth}px`,
            } as React.CSSProperties
          }
        >
          <StageIsland>
            <main
              id="conversation-panel"
              className={`main${conversationHidden ? " conversation-hidden" : ""}`}
              role={merged ? "tabpanel" : undefined}
              aria-labelledby={
                merged ? "conversation-workspace-tab" : undefined
              }
              aria-hidden={conversationHidden || undefined}
              inert={conversationHidden}
            >
              <Topbar
                className="topbar"
                inert={merged}
                aria-hidden={merged || undefined}
              >
                <div className="topbar-project">
                  <div className="topbar-controls">
                    {!merged && statusCenter}
                  </div>
                  <span className="titlebar-divider" aria-hidden="true" />
                  <div className="topbar-title">
                    {project ? (
                      <>
                        <Folder size={15.5} />
                        <strong>{project.name}</strong>
                        <span className="topbar-slash">/</span>
                        <span>{displayTitle}</span>
                      </>
                    ) : (
                      <span>{displayTitle}</span>
                    )}
                  </div>
                </div>
                <div className="topbar-actions">
                  {linkedScheduleTask && (
                    <button
                      type="button"
                      className="topbar-schedule-pill"
                      title={`查看定时任务「${linkedScheduleTask.name}」`}
                      onClick={() =>
                        openScheduleDetailInMain(hostId, linkedScheduleTask.id)
                      }
                    >
                      <Clock size={12.5} />
                      <span>{linkedScheduleTask.schedule_summary}</span>
                    </button>
                  )}
                  {!merged && dockButton}
                  {!merged && conversationActions}
                  {overview}
                  {!panel && (
                    <>
                      <span className="titlebar-divider" aria-hidden="true" />
                      <IconButton
                        size="sm"
                        data-workspace-toggle
                        className="panel-toggle"
                        title="展开工作区"
                        label="展开工作区"
                        aria-expanded={false}
                        aria-controls="project-workspace"
                        onClick={() => setPanel(true)}
                      >
                        <PanelRight size={15.5} />
                      </IconButton>
                    </>
                  )}
                </div>
              </Topbar>
              <Conversation
                confirmQueuedSend={workbench.confirmQueuedSend}
                composerPrediction={workbench.composerPrediction}
                captureQueuedPredictionRetirement={
                  workbench.captureQueuedPredictionRetirement
                }
                subagents={subagents}
                openSubagent={(task) =>
                  routeOrOpenSingletonTab("subagents", () =>
                    openSubagent(workbench.workspaceId, task),
                  )
                }
                openSubagents={showSubagents}
                openSideChat={canOpenSide ? showSide : undefined}
                openBlockingSideChat={
                  workbench.openSideChatSession
                    ? (sideId) => workbench.openSideChatSession(hostId, sideId)
                    : undefined
                }
                quoteInSideChat={canOpenSide ? quoteInSide : undefined}
                focusRequest={
                  mainComposerFocus + (workbench.conversationFocusRequest ?? 0)
                }
                openTurnChanges={(changes, path) => {
                  routeOrOpenSingletonTab("diff", () =>
                    openTurnChanges(
                      workbench.workspaceId,
                      payload.sessionId,
                      changes.request_id,
                      changes.summary.baseline_at,
                      path,
                    ),
                  );
                }}
                openFile={openProjectFile}
                openHtmlPreview={openProjectHtmlPreview}
                openCanvasFile={openCanvasFile}
                openInlineCanvas={openInlineCanvas}
                stageDesignTask={stageDesignTask}
                registerDirectSubmit={registerDirectSubmit}
                openModelSettings={() => {
                  workbench.setSettingsReturnToProject(false);
                  workbench.setSettingsTab("providers");
                  workbench.setModal("settings");
                }}
                drafts={drafts}
                interactionLocked={docking}
                agent={agent}
                agents={workbench.agents}
                selectAgent={workbench.selectAgent}
                session={session}
                conversationKey={workbench.workspaceId}
                hostId={hostId}
                agentSessionState={
                  session
                    ? workbench.agentSessionState({ ...session, hostId })
                    : undefined
                }
                agentSessionError={
                  session
                    ? workbench.agentSessionTransitions[
                        JSON.stringify([hostId, session.id])
                      ]?.error
                    : undefined
                }
                onModelReady={() =>
                  setError((old) => (old.startsWith("模型不在当前") ? "" : old))
                }
                settingsOpen={
                  workbench.modal === "settings" || conversationHidden
                }
                events={events}
                historyLoading={workbench.historyLoading}
                hasEarlierHistory={workbench.hasEarlierHistory}
                earlierHistoryLoading={workbench.earlierHistoryLoading}
                loadEarlierHistory={workbench.loadEarlierHistory}
                autoFillTurnNavigator
                readingScope={workbench.readingScope}
                readingPositions={workbench.readingPositions}
                connected={connected}
                connecting={connecting}
                connectionError={error}
                connectionLost={workbench.connectionLost}
                reconnect={() => setRetry((v) => v + 1)}
                reopenAgentSession={() => workbench.reopenAgentSession()}
                available={agent?.available ?? false}
                projectName={project?.name}
                projectId={
                  project?.id ??
                  (session ? session.project_id : payload.projectId)
                }
                project={project}
                projects={workbench.projects}
                hosts={workbench.hosts}
                hostConnectionStatus={workbench.hostConnectionStatus}
                supportsManagedWorkspaces={workbench.supportsManagedWorkspaces}
                supportsScheduledTasks={workbench.supportsScheduledTasks}
                selectTaskProject={() => undefined}
                openProject={workbench.openProject}
                scheduledTasksById={scheduledTasksById}
                onOpenScheduleDialog={(defaults) =>
                  openQuickScheduleDialog(defaults)
                }
                onInspectSchedule={(taskId) =>
                  openScheduleDetailInMain(hostId, taskId)
                }
                onRunScheduleNow={async (taskId) => {
                  try {
                    const run = await schedules.runNow(hostId, taskId);
                    if (run.session_id) {
                      await workbench.openSessionById(hostId, run.session_id);
                    }
                  } catch (cause) {
                    setError(message(cause));
                  }
                }}
                onToggleScheduleEnabled={async (taskId, nextEnabled) => {
                  try {
                    await schedules.setEnabled(hostId, taskId, nextEnabled);
                  } catch (cause) {
                    setError(message(cause));
                  }
                }}
                send={send}
                cancel={async () => {
                  try {
                    await request(hostId, {
                      method: "cancel",
                      session_id: payload.sessionId,
                    });
                    wakeSessionPoll(hostId, payload.sessionId);
                    return true;
                  } catch (e) {
                    setError(message(e));
                    return false;
                  }
                }}
                answerQuestion={async (id, answers) => {
                  try {
                    await request(hostId, {
                      method: "answer_question",
                      session_id: payload.sessionId,
                      request_id: id,
                      answers,
                    });
                    wakeSessionPoll(hostId, payload.sessionId);
                  } catch (e) {
                    setError(message(e));
                  }
                }}
                approve={async (id, allow) => {
                  try {
                    await request(hostId, {
                      method: "approve",
                      session_id: payload.sessionId,
                      request_id: id,
                      allow,
                    });
                    wakeSessionPoll(hostId, payload.sessionId);
                  } catch (e) {
                    setError(message(e));
                  }
                }}
              />
            </main>
            <SplitHandle
              label="调整工作区宽度"
              className="resize-handle workspace-resize"
              hidden={!panel || merged}
              onPointerDown={(e) => resize(e, "right")}
            />
            <Workspace
              sessionId={payload.sessionId}
              parentEvents={events}
              openFile={openProjectFile}
              openHtmlPreview={openProjectHtmlPreview}
              stageDesignTask={stageDesignTask}
              sendDesignTask={sendDesignTask}
              canOpenSideChat={canOpenSide}
              onDetachTab={handleDetachTab}
              headerLeadingActions={merged ? dockButton : undefined}
              closeSideChat={
                session
                  ? (tabId) =>
                      closeSideChat(
                        drafts,
                        hostId,
                        session.id,
                        workbench.workspaceId,
                        tabId,
                      )
                  : undefined
              }
              renderSideChat={
                session
                  ? (tab, active) => (
                      <SideChat
                        key={JSON.stringify([hostId, session.id, tab.id])}
                        parent={session}
                        parentEvents={events}
                        sideId={sideChatId(tab.id)!}
                        workspaceId={workbench.workspaceId}
                        isDraft={tab.draft}
                        hostId={hostId}
                        serverId={workbench.serverId}
                        projectPath={workspaceProject?.path}
                        openFile={openProjectFile}
                        openHtmlPreview={openProjectHtmlPreview}
                        drafts={drafts}
                        interactionLocked={docking}
                        active={active && !workbench.modal && !dialogOpen}
                        connected={connected}
                        supported={supportsSide}
                        supportsInheritPermission={
                          workbench.supportsSideChatInheritPermission
                        }
                        onStatusChange={(sideStatus) =>
                          workbench.notifySideChatStatus(
                            hostId,
                            session.project_id,
                            session.id,
                            sideStatus,
                            sideChatId(tab.id),
                          )
                        }
                        addToMainChat={addToMainChat}
                      />
                    )
                  : undefined
              }
              lastTurnVersion={lastTurnVersion}
              overview={overview}
              taskInfo={
                <TaskInfo
                  key={workbench.workspaceId}
                  workspaceId={workbench.workspaceId}
                  active={
                    panel &&
                    workbench.workspace.current === "taskInfo" &&
                    !(
                      workbench.workspace.expanded &&
                      workbench.workspace.conversationActive
                    ) &&
                    workbench.modal !== "settings" &&
                    !dialogOpen
                  }
                  running={
                    session?.status === "running" ||
                    session?.status === "waiting"
                  }
                  hostId={hostId}
                  project={workspaceProject}
                  sessionId={payload.sessionId}
                  connected={connected}
                  events={events}
                  subagents={subagents}
                  historyLoading={workbench.historyLoading}
                  hasEarlierHistory={workbench.hasEarlierHistory}
                  earlierHistoryLoading={workbench.earlierHistoryLoading}
                  loadEarlierHistory={workbench.loadEarlierHistory}
                />
              }
              conversationActions={conversationActions}
              statusCenter={statusCenter}
              subagents={subagents}
              workspaceId={workbench.workspaceId}
              conversationTitle={displayTitle}
              sidebarOpen={false}
              hostId={hostId}
              hostName={host.name}
              project={workspaceProject}
              visible={panel && workbench.modal !== "settings"}
              connected={connected}
              close={() => {
                if (merged) {
                  workbench.restoreWorkspace();
                  return;
                }
                const restoreFocus = document
                  .getElementById("project-workspace")
                  ?.contains(document.activeElement);
                setPanel(false);
                if (restoreFocus) {
                  requestAnimationFrame(() => {
                    document
                      .querySelector<HTMLElement>("[data-workspace-toggle]")
                      ?.focus();
                  });
                }
              }}
            />
          </StageIsland>
          {scheduleDialog?.open && (
            <ScheduleEditorDialog
              open
              editingTaskId={scheduleDialog.editingTaskId}
              initialState={scheduleDialog.initialState}
              focusScheduleTime={scheduleDialog.focusScheduleTime}
              hosts={workbench.hosts}
              projects={workbench.projects}
              hostAgents={workbench.hostAgents}
              hostSupportsSchedules={workbench.hostSupportsSchedules}
              schedules={schedules}
              onClose={() => setScheduleDialog(null)}
              onSaved={(targetHostId, saved) => {
                openScheduleDetailInMain(targetHostId, saved.id);
              }}
            />
          )}
        </div>
        <SettingsPage
          state={workbench}
          active={workbench.modal === "settings"}
          onCreateSkill={() => undefined}
        />
        {workbench.standaloneSideChat && (
          <SideChatRecoveryDialog
            key={`${workbench.standaloneSideChat.hostId}:${workbench.standaloneSideChat.sideId}`}
            state={workbench}
            target={workbench.standaloneSideChat}
          />
        )}
        {workbench.passwordPrompt && (
          <SshPasswordDialog
            key={workbench.passwordPrompt.id}
            host={workbench.passwordPrompt}
            submit={workbench.submitPassword}
            cancel={workbench.cancelPasswordPrompt}
          />
        )}
      </LinkHandling>
    </SessionMentionsProvider>
  );
}
