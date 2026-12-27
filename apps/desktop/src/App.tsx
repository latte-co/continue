import { LinkHandling } from "./LinkHandling";
import { SessionMentionsProvider } from "./SessionMentions";
import { TaskInfo } from "./TaskInfo";
import { TaskOverview } from "./TaskOverview";
import { useAppLifecycle } from "./appLifecycle";
import { StatusCenter } from "./StatusCenter";
import { useStatusNotices, type StatusNotice } from "./statusNotices";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DraftStore,
  isDraftNonEmpty,
  patchScopedCanvasTask,
  readScopedCanvasTask,
  type Draft,
} from "./drafts";
import {
  Bot,
  Clock,
  Folder,
  PanelRight,
  SquareArrowOutUpRight,
  SquarePen,
} from "lucide-react";
import { request, message, native } from "./api";
import {
  DETACHED_HANDOFF_ACKED_EVENT,
  DOCK_TAB_EVENT,
  DOCK_TASK_EVENT,
  PARENT_ACTION_EVENT,
  ackDetachedParentAction,
  ackDockDetachedWindow,
  findDetachedTabWindow,
  findDetachedTaskWindow,
  focusDetachedWindow,
  openDetachedWindow,
  subscribeTauriEvent,
  updateDetachedWorkspaceContext,
  useDetachedWindows,
  type DetachedHandoffAckPayload,
  type DetachedParentActionPayload,
  type DetachedWindowBoundsHint,
  type DockEventEnvelope,
  type SideAdmissionTransfer,
} from "./detachedWindows";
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
import { Conversation } from "./Conversation";
import { isMarkdownFile } from "./FileTextView";
import type { HtmlPreviewRequest } from "./messageActions";
import { supportsSideChatAgent } from "./composerActions";
import { Workspace } from "./Workspace";
import { Sidebar } from "./Sidebar";
import { findVisibleSidebarButton, SidebarToggle } from "./SidebarToggle";
import { SIDEBAR_MORE_ID } from "./SidebarNav";
import { SessionMenuButton } from "./SessionMenuButton";
import { SkillsPage } from "./SkillsPage";
import { contextItemToReferenceMeta } from "./referenceMessage";
import { ContextPage, type ContextFocusRequest } from "./ContextPage";
import { SchedulesPage, type SchedulePageNavigation } from "./SchedulesPage";
import { ScheduleEditorDialog } from "./ScheduleEditorDialog";
import {
  createInitialFormState,
  type ScheduleFormState,
} from "./scheduleFormHelpers";
import { AssistantStage, type SelectedAssistantState } from "./AssistantStage";
import {
  AssistantWorkspace,
  type AssistantWorkspaceTabId,
} from "./AssistantWorkspace";
import { useAssistants } from "./useAssistants";
import { useSchedules } from "./useSchedules";
import {
  isManagedWorkspaceProjectId,
  type HostedSession,
} from "./sessionNavigation";
import type { AssistantDetailPayload, Effort } from "./protocol";
import { SettingsPage } from "./SettingsPage";
import { HostDialogs } from "./HostDialogs";
import { SideChatRecoveryDialog } from "./SideChatRecoveryDialog";
import { SshPasswordDialog } from "./SshPasswordDialog";
import { useWorkbench } from "./useWorkbench";
import { wakeSessionPoll } from "./sessionEquality";
import { useSubagents } from "./useSubagents";
import { Button, IconButton, SplitHandle, StageIsland, Topbar } from "./ui";
import { latestTurnChanges } from "./transcript";
import {
  buildCanvasTaskMessage,
  canvasTaskError,
  canvasTaskMatchesScope,
  mergeCanvasTasks,
  type CanvasTaskPayload,
} from "./designSystemDoc";
import { formatDesignTitleFromPath } from "./prototypeSandbox";
import {
  focusOpenDesignCanvasFile,
  openBrowser,
  openDesignCanvas,
  openWorkspaceResource,
  openHtmlPreview,
  openTaskInfo,
  openSideChatTab,
  readWorkspace,
  restoreDockedTab,
  sideChatId,
  openTurnChanges,
  openSubagent,
  openSubagents,
  updateWorkspace,
  workspaceKey,
  CONVERSATION_MIN_WIDTH,
  type WorkspaceTab,
} from "./workspaceState";

export default function App() {
  useAppLifecycle();
  const workbench = useWorkbench();
  const detachedWindows = useDetachedWindows();
  const skillsOpen = workbench.modal === "skills";
  const schedulesOpen = workbench.modal === "schedules";
  const contextOpen = workbench.modal === "context";
  const stageOverlayOpen = skillsOpen || schedulesOpen || contextOpen;
  const [skillsBusy, setSkillsBusy] = useState(false);
  const [contextFocusReq, setContextFocusReq] =
    useState<ContextFocusRequest | null>(null);
  const [contextAlertCount, setContextAlertCount] = useState(0);
  const [scheduleNav, setScheduleNav] = useState<SchedulePageNavigation>({
    view: "list",
  });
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
  const assistants = useAssistants({
    hosts: workbench.hosts,
    isHostConnected: workbench.isHostConnected,
    hostSupportsAssistants: workbench.hostSupportsAssistants,
    hostConnectionVersions: workbench.hostConnectionVersions,
  });
  const [selectedAssistant, setSelectedAssistant] =
    useState<SelectedAssistantState | null>(null);
  const latestSelectedAssistantRef = useRef(selectedAssistant);
  latestSelectedAssistantRef.current = selectedAssistant;
  const [scopedAssistantDetail, setScopedAssistantDetail] = useState<{
    hostId: string;
    assistantId: string;
    detail: AssistantDetailPayload;
  } | null>(null);
  const [assistantWorkspaceVisible, setAssistantWorkspaceVisible] =
    useState(true);
  const [assistantWorkspaceTab, setAssistantWorkspaceTab] =
    useState<AssistantWorkspaceTabId>("tasks");
  const [scopedAssistantTaskSession, setScopedAssistantTaskSession] = useState<{
    hostId: string;
    assistantId: string;
    sessionId: string;
  } | null>(null);
  const assistantDetail =
    selectedAssistant?.mode === "view" &&
    scopedAssistantDetail?.hostId === selectedAssistant.hostId &&
    scopedAssistantDetail?.assistantId === selectedAssistant.assistantId
      ? scopedAssistantDetail.detail
      : null;
  const assistantTaskSessionId =
    selectedAssistant?.mode === "view" &&
    scopedAssistantTaskSession?.hostId === selectedAssistant.hostId &&
    scopedAssistantTaskSession?.assistantId === selectedAssistant.assistantId
      ? scopedAssistantTaskSession.sessionId
      : null;
  const prevViewRevisionRef = useRef(workbench.viewRevision);
  useEffect(() => {
    if (prevViewRevisionRef.current !== workbench.viewRevision) {
      prevViewRevisionRef.current = workbench.viewRevision;
      setSelectedAssistant(null);
    }
  }, [workbench.viewRevision]);
  const assistantStageActive = selectedAssistant !== null && !stageOverlayOpen;
  const [mainComposerFocus, setMainComposerFocus] = useState(0);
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
        hostId: workbench.hostId,
        hostName: workbench.host.name,
        host: workbench.host,
        tabHost: workbench.host,
        parentProjectId: workbench.project?.id ?? "",
        project: workbench.workspaceProject ?? workbench.project,
        sessionId: workbench.session?.id,
        session: workbench.session,
        tabId: updatedTab.id,
        tabKind: updatedTab.kind,
        tabTitle: detachedTab.title,
        tab: updatedTab,
      }).catch((cause) => workbench.setError(message(cause)));
    },
    [detachedWindows, workbench],
  );
  useEffect(() => {
    const onOpenUri = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          uri?: string;
          hostId?: string;
          projectId?: string;
        }>
      ).detail;
      if (!detail?.uri) return;
      setContextFocusReq({
        uri: detail.uri,
        hostId: detail.hostId,
        projectId: detail.projectId,
      });
      setSelectedAssistant(null);
      workbench.setSettingsReturnToProject(false);
      workbench.setModal("context");
    };
    const onOpenPage = () => {
      setSelectedAssistant(null);
      workbench.setSettingsReturnToProject(false);
      workbench.setModal("context");
    };
    window.addEventListener("continue:open-context-uri", onOpenUri);
    window.addEventListener("continue:open-context-page", onOpenPage);
    return () => {
      window.removeEventListener("continue:open-context-uri", onOpenUri);
      window.removeEventListener("continue:open-context-page", onOpenPage);
    };
  }, [workbench]);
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
          hostId: workbench.hostId,
          hostName: workbench.host.name,
          project: workbench.project,
        });
      } catch (cause) {
        workbench.setError(message(cause));
      }
    },
    [workbench],
  );
  const openInlineCanvas = useCallback(
    (payload: {
      kind: "html" | "canvas";
      title: string;
      explicitTitle?: boolean;
      code: string;
      focusArtboardId?: string;
    }) => {
      try {
        openDesignCanvas(workbench.workspaceId, {
          title: payload.title,
          explicitTitle: payload.explicitTitle,
          focusArtboardId: payload.focusArtboardId,
          source: {
            type: "inline",
            format: payload.kind,
            code: payload.code,
          },
          hostId: workbench.hostId,
          hostName: workbench.host.name,
          project: workbench.project,
        });
      } catch (cause) {
        workbench.setError(message(cause));
      }
    },
    [workbench],
  );
  const drafts = useRef(new DraftStore()).current;
  const historyScope = JSON.stringify([
    workbench.hostId,
    workbench.sessionId,
    workbench.viewRevision,
  ]);
  const [readyHistoryScope, setReadyHistoryScope] = useState<string | null>(
    null,
  );
  const historyReady = useCallback(
    () => setReadyHistoryScope(historyScope),
    [historyScope],
  );
  const historyPending =
    !!workbench.sessionId &&
    (workbench.connected || workbench.connecting) &&
    (workbench.historyLoading || readyHistoryScope !== historyScope);
  const {
    hostId,
    connected,
    connecting,
    agent,
    projectId,
    events,
    error,
    setError,
    panel,
    setPanel,
    sidebarOpen,
    toggleSidebar,
    leftWidth,
    rightWidth,
    host,
    project,
    workspaceProject: rawWorkspaceProject,
    session,
    send,
    resize,
    setRetry,
  } = workbench;
  const workspaceProject = rawWorkspaceProject ?? project;
  useEffect(() => {
    if (
      !connected ||
      hostId === "local" ||
      !workspaceProject ||
      isManagedWorkspaceProjectId(workspaceProject.id)
    ) {
      return;
    }
    let cancelled = false;
    void request(hostId, {
      method: "context_catalog",
      scope: "project",
      project_id: workspaceProject.id,
      limit: 0,
    })
      .then((res) => {
        if (
          cancelled ||
          res.kind !== "context_catalog" ||
          !res.project_config
        ) {
          return;
        }
        const cfg = res.project_config;
        return request("local", {
          method: "context_hub_sync_project_policy",
          host_id: hostId,
          project_id: cfg.project_id,
          path_fingerprint: cfg.path_changed_reauth_required
            ? `invalidated:reauth_required:${cfg.path_fingerprint}`
            : cfg.path_fingerprint,
          inherit_env_defaults: !cfg.path_changed_reauth_required,
          enabled_global_connectors: [],
          disabled_global_connectors: [],
          bootstrap_only: !cfg.path_changed_reauth_required,
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [connected, hostId, workspaceProject?.id, workspaceProject?.path]);
  const openProjectHtmlPreview = useCallback(
    (target: HtmlPreviewRequest) => {
      try {
        // When the same project HTML file is already open in Design Canvas,
        // plain left-click returns directly to that canvas tab instead of
        // spawning a duplicate preview tab. Cmd/Ctrl+click or "new tab"
        // always opens a built-in HTML preview tab explicitly.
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
  const merged = panel && workbench.workspace.expanded && !stageOverlayOpen;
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
    session?.id,
    connected,
    events,
    workbench.hostConnectionVersions?.[hostId] ?? 0,
    subagentWorkspaceVisible ||
      ((conversationVisible ||
        (sidebarOpen && !workbench.modal && !dialogOpen)) &&
        sessionBusy),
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
  const statusNotices = workbench.hosts.flatMap<StatusNotice>((target) => {
    const detail = workbench.hostErrors[target.id];
    if (detail)
      return [
        {
          id: `connection:${target.id}`,
          level: "error" as const,
          title: `${target.name} 暂时无法连接`,
          detail,
          action: {
            label: "重新连接",
            run: () => workbench.refreshHost(target),
          },
        },
      ];
    if (workbench.hostConnectionStatus(target.id) === "connecting")
      return [
        {
          id: `connection:${target.id}`,
          level: "info" as const,
          title: `${target.name} 正在连接`,
          detail: "连接完成后会自动刷新项目和历史。",
        },
      ];
    return [];
  });
  if (error && connected && error !== workbench.hostErrors[hostId])
    statusNotices.push({
      id: `operation:${hostId}`,
      level: "error",
      title: "操作未完成",
      detail: error,
      action: { label: "知道了", run: () => setError("") },
    });
  if (connected && agent?.available === false)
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
  if (connected && subagents.error)
    statusNotices.push({
      id: `subagents:${hostId}:${session?.id}`,
      level: "warning",
      title: "子智能体记录暂不可用",
      detail: subagents.error,
      action: subagents.reload
        ? { label: "重试", run: subagents.reload }
        : undefined,
    });
  if (workbench.admissionNotice)
    statusNotices.push({
      id: `admission:${hostId}:${session?.id}`,
      level: "info",
      title: "消息此前已接收",
      detail: workbench.admissionNotice,
      action: { label: "知道了", run: workbench.dismissAdmissionNotice },
    });
  useStatusNotices(statusNotices);
  const statusCenter =
    (!workbench.modal || stageOverlayOpen) && !dialogOpen ? (
      <StatusCenter />
    ) : (
      <span className="titlebar-control-slot" aria-hidden="true" />
    );
  useEffect(() => {
    workbench.setPredictionVisible(
      !conversationHidden &&
        !stageOverlayOpen &&
        workbench.modal !== "settings" &&
        !workbench.standaloneSideChat,
    );
  }, [
    conversationHidden,
    stageOverlayOpen,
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
  const openScheduleDetail = useCallback(
    (targetHostId: string, taskId: string) => {
      setScheduleNav({ view: "detail", hostId: targetHostId, taskId });
      workbench.setModal("schedules");
    },
    [workbench.setModal],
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
      const lastUserPrompt =
        targetSession.id === session?.id
          ? [...events].reverse().find((ev) => ev.event.kind === "user")?.event
          : undefined;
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
    [session?.id, events, openQuickScheduleDialog],
  );
  const supportsSide =
    !!session &&
    workbench.supportsSideChat &&
    supportsSideChatAgent(session.agent) &&
    (session.agent !== "claude" || workbench.supportsClaudeSideChat);
  const canOpenSide =
    supportsSide && !!session.native_id && !session.archived && connected;
  const showSide = async (text?: string, quote = false) => {
    if (!canOpenSide) return false;
    const owner = workbench.workspaceId;
    const tabs = workbench.workspace.tabs;
    const tab =
      tabs.find(
        (tab) =>
          tab.kind === "sideChat" && tab.id === workbench.workspace.current,
      ) ?? tabs.filter((tab) => tab.kind === "sideChat").at(-1);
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
  const canStageDesignTask = !session?.archived;
  const stageDesignTaskCb = useCallback(
    (task: string | CanvasTaskPayload): string | void => {
      const key = session ? JSON.stringify([hostId, session.id]) : "new-task";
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
          hostId: task.hostId ?? hostId,
          projectId: task.projectId ?? project?.id ?? "",
        };
        if (!canvasTaskMatchesScope(scopedTask, hostId, project?.id)) {
          return "当前画布属于其他主机或项目，无法添加到此对话。";
        }
        const taskErr = canvasTaskError(scopedTask);
        if (taskErr) return taskErr;
        const existingInScope = readScopedCanvasTask(
          current,
          hostId,
          project?.id,
        );
        const merged = mergeCanvasTasks(existingInScope, scopedTask);
        if (!merged.ok) {
          return merged.error;
        }
        drafts.update(
          key,
          patchScopedCanvasTask(
            current,
            hostId,
            project?.id,
            merged.task,
            !session,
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
      hostId,
      project?.id,
      session,
      workbench.workspace.conversationActive,
      workbench.workspace.expanded,
      workbench.workspaceId,
    ],
  );
  const stageDesignTask = canStageDesignTask ? stageDesignTaskCb : undefined;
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
          hostId: task.hostId ?? hostId,
          projectId: task.projectId ?? project?.id ?? "",
        };
        if (!canvasTaskMatchesScope(scopedTask, hostId, project?.id)) {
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
    [hostId, project?.id],
  );
  const sendDesignTask = canSendDesignTask ? sendDesignTaskCb : undefined;
  const addToMainChat =
    session && !session.archived
      ? (quote: string) => {
          const key = JSON.stringify([hostId, session.id]);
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
        }
      : undefined;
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

  // Keep detached draft-workspace tabs informed when the active New Task changes host or project.
  useEffect(() => {
    if (!workbench.workspaceId.startsWith("draft:")) return;
    if (
      !detachedWindows.some(
        (w) => w.kind === "tab" && w.workspaceId === workbench.workspaceId,
      )
    ) {
      return;
    }
    void updateDetachedWorkspaceContext({
      workspaceId: workbench.workspaceId,
      hostId,
      hostName: host.name,
      host,
      parentProjectId: project?.id ?? "",
      project: workspaceProject,
    }).catch(() => undefined);
  }, [
    detachedWindows,
    host,
    hostId,
    project?.id,
    workbench.workspaceId,
    workspaceProject,
  ]);

  const detachTaskSession = useCallback(
    async (targetSession: HostedSession) => {
      try {
        const existing = findDetachedTaskWindow(
          detachedWindows,
          targetSession.hostId,
          targetSession.id,
        );
        if (existing) {
          await focusDetachedWindow(existing.label);
          return;
        }
        if (workbench.isSendInFlight(targetSession.hostId, targetSession.id)) {
          throw new Error(
            "当前消息正在等待发送确认，请待发送结果返回后再拆分为独立窗口",
          );
        }
        const savedWs = readWorkspace(workspaceKey(targetSession.id));
        const capturedSideDrafts = new Map<string, Draft>();
        const sideDraftsPayload: Record<string, Draft> = {};
        const sideAdmissionsPayload: Record<string, SideAdmissionTransfer> = {};
        for (const tab of savedWs.tabs) {
          if (tab.kind !== "sideChat") continue;
          const sid = sideChatId(tab.id);
          if (!sid) continue;
          const sKey = sideDraftKey(
            targetSession.hostId,
            targetSession.id,
            sid,
          );
          if (isSideOperationInFlight(drafts, sKey)) {
            throw new Error(
              "当前任务分支消息正在等待发送确认，请待结果返回后再拆分为独立窗口",
            );
          }
          const sDraft = drafts.get(sKey);
          capturedSideDrafts.set(sKey, sDraft);
          if (isDraftNonEmpty(sDraft)) {
            sideDraftsPayload[sKey] = sDraft;
          }
          const sideAdm = exportSideAdmissionHandoff(drafts, sKey);
          if (shouldTransferAdmission(sideAdm)) {
            sideAdmissionsPayload[sKey] = sideAdm;
          }
        }
        const targetHost = workbench.hosts.find(
          (h) => h.id === targetSession.hostId,
        );
        const targetProject = workbench.projects.find(
          (p) =>
            p.hostId === targetSession.hostId &&
            p.id === targetSession.project_id,
        );
        const draftKey = JSON.stringify([
          targetSession.hostId,
          targetSession.id,
        ]);
        const capturedMainDraft = drafts.get(draftKey);
        const initialDraft = isDraftNonEmpty(capturedMainDraft)
          ? capturedMainDraft
          : undefined;
        const pendingSend = workbench.exportPendingSend(
          targetSession.hostId,
          targetSession.id,
          drafts,
          draftKey,
        );

        const opened = await openDetachedWindow({
          kind: "task",
          hostId: targetSession.hostId,
          hostName: targetHost?.name ?? targetSession.hostId,
          ...(targetHost ? { host: targetHost } : {}),
          projectId: targetSession.project_id,
          project: targetProject,
          sessionId: targetSession.id,
          session: targetSession,
          title: targetSession.title,
          ...(initialDraft ? { initialDraft } : {}),
          ...(Object.keys(sideDraftsPayload).length > 0
            ? { sideDrafts: sideDraftsPayload }
            : {}),
          ...(pendingSend ? { pendingSend } : {}),
          ...(Object.keys(sideAdmissionsPayload).length > 0
            ? { sideAdmissions: sideAdmissionsPayload }
            : {}),
        });

        registerPendingHandoff(opened.handoffId, () => {
          workbench.finalizePendingSendHandoff(
            targetSession.hostId,
            targetSession.id,
            pendingSend,
            () => drafts.clear(draftKey, capturedMainDraft),
          );
          for (const [sKey, sDraft] of capturedSideDrafts) {
            const sideAdm = sideAdmissionsPayload[sKey];
            if (sideAdm) {
              clearSideAdmissionIfRequest(drafts, sKey, sideAdm, () =>
                drafts.clear(sKey, sDraft),
              );
            } else {
              drafts.clear(sKey, sDraft);
            }
          }
        });

        if (
          targetSession.hostId === hostId &&
          targetSession.id === session?.id
        ) {
          const activeProj = workbench.projects.find(
            (p) => p.hostId === hostId && p.id === projectId,
          );
          await workbench.createSession(activeProj, hostId);
        }
      } catch (cause) {
        setError(message(cause));
      }
    },
    [
      detachedWindows,
      drafts,
      hostId,
      projectId,
      registerPendingHandoff,
      session?.id,
      setError,
      workbench,
    ],
  );

  const handleDetachTab = useCallback(
    async (
      tab: WorkspaceTab,
      tabTitle: string,
      bounds?: DetachedWindowBoundsHint,
    ) => {
      let capturedSideKey: string | undefined;
      let capturedSideDraft: Draft | undefined;
      let initialSideAdmission: SideAdmissionTransfer | undefined;
      if (tab.kind === "sideChat" && session) {
        const sid = sideChatId(tab.id);
        if (sid) {
          const key = sideDraftKey(hostId, session.id, sid);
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
      const tabHostId = tab.hostId ?? hostId;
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
          hostId,
          hostName: host.name,
          host,
          ...(resolvedTabHost ? { tabHost: resolvedTabHost } : {}),
          parentProjectId: project?.id ?? "",
          project: workspaceProject,
          sessionId: session?.id,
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
      project?.id,
      registerPendingHandoff,
      session,
      workbench.hosts,
      workbench.workspaceId,
      workspaceProject,
    ],
  );

  const resolveAndOpenSession = useCallback(
    async (
      targetHostId: string,
      targetSessionId: string,
      preserveWorkspaceFocus = false,
    ) => {
      const known =
        (targetHostId === workbench.hostId
          ? workbench.sessions.find((s) => s.id === targetSessionId)
          : undefined) ??
        workbench.pinned.find(
          (s) => s.hostId === targetHostId && s.id === targetSessionId,
        );
      if (known) {
        workbench.openSession(
          { ...known, hostId: targetHostId },
          { preserveWorkspaceFocus },
        );
        return;
      }
      try {
        const res = await request(targetHostId, {
          method: "session",
          session_id: targetSessionId,
        });
        if (res.kind === "session") {
          workbench.openSession(
            { ...res.session, hostId: targetHostId },
            { preserveWorkspaceFocus },
          );
        }
      } catch (cause) {
        setError(message(cause));
      }
    },
    [setError, workbench],
  );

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
      subscribeTauriEvent<DockEventEnvelope>(DOCK_TASK_EVENT, (envelope) => {
        if (disposed || !envelope?.dockId) return;
        const dockReq = envelope.request;
        if (dockReq?.kind !== "task") return;
        try {
          const mainKey = JSON.stringify([dockReq.hostId, dockReq.sessionId]);
          if (dockReq.draft) {
            const check = drafts.canReceiveHandoff(mainKey, dockReq.draft);
            if (!check.ok) {
              throw new Error(check.reason);
            }
          }
          if (dockReq.sideDrafts) {
            for (const [k, d] of Object.entries(dockReq.sideDrafts)) {
              if (!d) continue;
              const check = drafts.canReceiveHandoff(k, d);
              if (!check.ok) {
                throw new Error(check.reason);
              }
            }
          }
          let adopted: Draft | undefined;
          if (dockReq.draft) {
            const res = drafts.receiveHandoff(mainKey, dockReq.draft);
            if (!res.ok) throw new Error(res.reason);
            adopted = res.draft;
          }
          if (dockReq.pendingSend) {
            workbench.adoptPendingSend(
              dockReq.hostId,
              dockReq.sessionId,
              dockReq.pendingSend,
              adopted,
              () => {
                if (adopted) drafts.clearAfterAdmission(mainKey, adopted);
              },
            );
          }
          const sideKeys = new Set([
            ...Object.keys(dockReq.sideDrafts ?? {}),
            ...Object.keys(dockReq.sideAdmissions ?? {}),
          ]);
          for (const k of sideKeys) {
            const incoming = dockReq.sideDrafts?.[k];
            if (incoming) {
              const res = drafts.receiveHandoff(k, incoming);
              if (!res.ok) throw new Error(res.reason);
            }
            const sideAdm = dockReq.sideAdmissions?.[k];
            if (sideAdm) {
              adoptSideAdmission(drafts, k, drafts.get(k), sideAdm);
            }
          }
          void ackDockDetachedWindow(envelope.dockId).catch(() => undefined);
          void resolveAndOpenSession(dockReq.hostId, dockReq.sessionId, false);
        } catch (cause) {
          const errMsg = message(cause);
          setError(errMsg);
          void ackDockDetachedWindow(envelope.dockId, errMsg).catch(
            () => undefined,
          );
        }
      }),
      subscribeTauriEvent<DockEventEnvelope>(DOCK_TAB_EVENT, (envelope) => {
        if (disposed || !envelope?.dockId) return;
        const dockReq = envelope.request;
        if (dockReq?.kind !== "tab") return;
        try {
          const rebound = !dockReq.sessionId
            ? workbench.resolveReboundDraftWorkspace(dockReq.workspaceId)
            : undefined;
          const targetHostId = rebound?.hostId ?? dockReq.hostId;
          const targetSessionId = rebound?.sessionId ?? dockReq.sessionId;
          const targetWorkspaceId = rebound
            ? rebound.workspaceId
            : targetSessionId
              ? workspaceKey(targetSessionId)
              : dockReq.workspaceId;

          if (
            !targetSessionId &&
            targetWorkspaceId.startsWith("draft:") &&
            targetWorkspaceId !== workbench.workspaceId
          ) {
            throw new Error(
              "原新建任务草稿工作区已关闭，无法移回已废弃的工作区；请在独立窗口中继续使用或关闭该标签",
            );
          }

          if (dockReq.tab.kind === "sideChat" && targetSessionId) {
            const sid = sideChatId(dockReq.tab.id);
            if (sid) {
              const sKey = sideDraftKey(targetHostId, targetSessionId, sid);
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
          restoreDockedTab(targetWorkspaceId, dockReq.tab);
          void ackDockDetachedWindow(envelope.dockId).catch(() => undefined);
          if (
            targetSessionId &&
            (targetHostId !== workbench.hostId ||
              targetSessionId !== workbench.sessionId)
          ) {
            void resolveAndOpenSession(targetHostId, targetSessionId, true);
          }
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
          const reboundParent = !actionReq.sessionId
            ? workbench.resolveReboundDraftWorkspace(actionReq.workspaceId)
            : undefined;
          const effectiveHostId = reboundParent?.hostId ?? actionReq.hostId;
          const effectiveSessionId =
            reboundParent?.sessionId ?? actionReq.sessionId;
          const effectiveWorkspaceId = reboundParent
            ? reboundParent.workspaceId
            : effectiveSessionId
              ? workspaceKey(effectiveSessionId)
              : workbench.workspaceId;
          const ensureSessionOpen = async () => {
            if (
              effectiveSessionId &&
              (effectiveHostId !== workbench.hostId ||
                effectiveSessionId !== workbench.sessionId)
            ) {
              await resolveAndOpenSession(
                effectiveHostId,
                effectiveSessionId,
                false,
              );
            }
          };
          if (act.type === "openSession") {
            void resolveAndOpenSession(act.hostId, act.sessionId, false);
            return;
          }
          if (act.type === "openScheduleDetail") {
            openScheduleDetail(act.hostId, act.taskId);
            return;
          }
          if (act.type === "openSideChat") {
            openSideChatTab(
              effectiveWorkspaceId,
              act.sideId,
              false,
              act.title,
              act.customTitle,
            );
            if (effectiveSessionId) {
              void resolveAndOpenSession(
                effectiveHostId,
                effectiveSessionId,
                true,
              );
            }
            return;
          }
          if (act.type === "openBrowser") {
            openBrowser(effectiveWorkspaceId, act.url, true);
            if (effectiveSessionId) {
              void resolveAndOpenSession(
                effectiveHostId,
                effectiveSessionId,
                true,
              );
            }
            return;
          }
          if (act.type === "quoteToMain") {
            const targetSid = effectiveSessionId ?? workbench.sessionId;
            if (targetSid) {
              const key = JSON.stringify([effectiveHostId, targetSid]);
              const current = drafts.get(key);
              drafts.update(key, {
                quotes: [...(current.quotes ?? []), act.quote],
              });
              setMainComposerFocus((v) => v + 1);
            }
            void ensureSessionOpen();
          } else if (act.type === "stageCanvasTask") {
            const ackParentAction = (err?: string | null) => {
              if (!actionReq.ackId) return;
              void ackDetachedParentAction(actionReq.ackId, err).catch(
                () => undefined,
              );
            };
            const rejectStage = (errMsg: string) => {
              setError(errMsg);
              ackParentAction(errMsg);
            };
            const targetSid = effectiveSessionId;
            if (!targetSid && actionReq.workspaceId !== workbench.workspaceId) {
              rejectStage(
                "当前画布所属的新任务工作区已变更，无法添加到此对话。",
              );
              return;
            }
            const ownerHostId = targetSid ? effectiveHostId : workbench.hostId;
            const ownerProjectId = targetSid
              ? (actionReq.projectId ?? "")
              : (workbench.project?.id ?? "");
            const sourceTabHostId = actionReq.tabHostId ?? effectiveHostId;
            const sourceTabProjectId =
              actionReq.tabProjectId ?? actionReq.projectId ?? "";
            if (
              sourceTabHostId !== ownerHostId ||
              sourceTabProjectId !== ownerProjectId
            ) {
              rejectStage("当前画布属于其他主机或项目，无法添加到此对话。");
              return;
            }
            const key = targetSid
              ? JSON.stringify([ownerHostId, targetSid])
              : "new-task";
            const current = drafts.get(key);
            if (typeof act.task === "string") {
              const trimmed = act.task.trim();
              if (trimmed) {
                drafts.update(key, {
                  text: [current.text.trim(), trimmed]
                    .filter(Boolean)
                    .join("\n\n"),
                });
              }
            } else {
              const scoped: CanvasTaskPayload = {
                ...act.task,
                hostId: act.task.hostId ?? sourceTabHostId,
                projectId: act.task.projectId ?? sourceTabProjectId,
              };
              if (
                !canvasTaskMatchesScope(
                  scoped,
                  ownerHostId,
                  ownerProjectId || undefined,
                )
              ) {
                rejectStage("当前画布属于其他主机或项目，无法添加到此对话。");
                return;
              }
              const taskErr = canvasTaskError(scoped);
              if (taskErr) {
                rejectStage(taskErr);
                return;
              }
              const existing = readScopedCanvasTask(
                current,
                ownerHostId,
                ownerProjectId || undefined,
              );
              const mergedTask = mergeCanvasTasks(existing, scoped);
              if (!mergedTask.ok) {
                rejectStage(mergedTask.error);
                return;
              }
              drafts.update(
                key,
                patchScopedCanvasTask(
                  current,
                  ownerHostId,
                  ownerProjectId || undefined,
                  mergedTask.task,
                  !targetSid,
                ),
              );
            }
            ackParentAction();
            setMainComposerFocus((v) => v + 1);
            void ensureSessionOpen();
          } else if (act.type === "openProjectFile") {
            if (
              !effectiveSessionId &&
              (actionReq.workspaceId !== workbench.workspaceId ||
                (actionReq.tabHostId ?? effectiveHostId) !== workbench.hostId ||
                (actionReq.tabProjectId ?? actionReq.projectId ?? "") !==
                  (workbench.project?.id ?? ""))
            ) {
              setError(
                "该标签所属项目与当前新任务不一致，无法在此对话中打开。",
              );
              return;
            }
            if (act.path.endsWith("/")) {
              openWorkspaceResource(effectiveWorkspaceId, "files", {
                path: act.path.replace(/\/+$/, ""),
                file: "",
              });
            } else {
              openWorkspaceResource(effectiveWorkspaceId, "files", {
                file: act.path,
                markdownPreview: isMarkdownFile(act.path),
              });
            }
            if (effectiveSessionId) {
              void resolveAndOpenSession(
                effectiveHostId,
                effectiveSessionId,
                true,
              );
            }
          } else if (act.type === "openWorkspaceResource") {
            openWorkspaceResource(effectiveWorkspaceId, act.kind, {
              path: act.path,
              file: act.file,
              markdownPreview: act.markdownPreview,
            });
            if (effectiveSessionId) {
              void resolveAndOpenSession(
                effectiveHostId,
                effectiveSessionId,
                true,
              );
            }
          } else if (act.type === "openSubagents") {
            openSubagents(effectiveWorkspaceId);
            if (effectiveSessionId) {
              void resolveAndOpenSession(
                effectiveHostId,
                effectiveSessionId,
                true,
              );
            }
          } else if (act.type === "openDesignCanvas") {
            const canvasHostId = actionReq.tabHostId ?? effectiveHostId;
            const canvasProjectId =
              actionReq.tabProjectId ?? actionReq.projectId;
            const targetProj = workbench.projects.find(
              (p) => p.hostId === canvasHostId && p.id === canvasProjectId,
            );
            const targetHost = workbench.hosts.find(
              (h) => h.id === canvasHostId,
            );
            openDesignCanvas(effectiveWorkspaceId, {
              title: act.title || formatDesignTitleFromPath(act.path),
              source: { type: "file", path: act.path },
              hostId: canvasHostId,
              hostName: targetHost?.name,
              project: targetProj,
            });
            if (effectiveSessionId) {
              void resolveAndOpenSession(
                effectiveHostId,
                effectiveSessionId,
                true,
              );
            }
          } else if (act.type === "openHtmlPreview") {
            const previewHostId = actionReq.tabHostId ?? effectiveHostId;
            const previewProjectId =
              actionReq.tabProjectId ?? actionReq.projectId;
            const targetProj = workbench.projects.find(
              (p) => p.hostId === previewHostId && p.id === previewProjectId,
            );
            const targetHost = workbench.hosts.find(
              (h) => h.id === previewHostId,
            );
            openHtmlPreview(
              effectiveWorkspaceId,
              {
                path: act.path,
                source: act.source,
                hostId: previewHostId,
                hostName: targetHost?.name,
                project: act.source === "project" ? targetProj : undefined,
              },
              true,
            );
            if (effectiveSessionId) {
              void resolveAndOpenSession(
                effectiveHostId,
                effectiveSessionId,
                true,
              );
            }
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
  }, [drafts, openScheduleDetail, resolveAndOpenSession, setError, workbench]);

  const detachTaskButton =
    !workbench.modal && !dialogOpen ? (
      <IconButton
        size="sm"
        className="panel-toggle"
        label="拆分为独立窗口"
        title={
          session
            ? session.archived
              ? "已归档任务不可拆分为独立窗口"
              : "将当前任务拆分为独立窗口"
            : "发送消息后可拆分为独立窗口"
        }
        disabled={!session || session.archived || !native}
        onClick={() => {
          if (session) {
            void detachTaskSession({ ...session, hostId });
          }
        }}
      >
        <SquareArrowOutUpRight size={15} />
      </IconButton>
    ) : null;

  const conversationActions =
    !workbench.modal && !dialogOpen ? (
      <SessionMenuButton
        state={workbench}
        assistants={assistants}
        onCreateSchedule={openScheduleForSession}
        onOpenAssistant={(targetHostId, targetAssistantId) =>
          setSelectedAssistant({
            mode: "view",
            hostId: targetHostId,
            assistantId: targetAssistantId,
          })
        }
        onDetachTask={
          session && !session.archived
            ? () => void detachTaskSession({ ...session, hostId })
            : undefined
        }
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
        canOpenSide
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
  return (
    <SessionMentionsProvider workbench={workbench}>
      <LinkHandling workspaceId={workbench.workspaceId}>
        <div
          className={`app ${sidebarOpen ? "" : "sidebar-collapsed"}${panel && !stageOverlayOpen ? " workspace-visible" : ""}${merged ? " workspace-merged" : ""}`}
          style={
            {
              "--sidebar-width": `${leftWidth}px`,
              "--conversation-min-width": `${CONVERSATION_MIN_WIDTH}px`,
              "--workspace-width": `${rightWidth}px`,
            } as React.CSSProperties
          }
        >
          <Sidebar
            state={workbench}
            subagents={subagents}
            schedules={schedules}
            contextAlertCount={contextAlertCount}
            assistants={assistants}
            selectedAssistant={selectedAssistant}
            historyPending={historyPending}
            statusCenter={sidebarOpen ? statusCenter : null}
            onOpenSchedules={() => {
              setSelectedAssistant(null);
              setScheduleNav({ view: "list" });
              workbench.setModal("schedules");
            }}
            onCreateSchedule={openScheduleForSession}
            onSelectAssistant={(targetHostId, targetAssistantId) => {
              workbench.setModal(null);
              setSelectedAssistant({
                mode: "view",
                hostId: targetHostId,
                assistantId: targetAssistantId,
              });
            }}
            onStartCreateAssistant={(defaultHostId) => {
              workbench.setModal(null);
              setSelectedAssistant({
                mode: "create",
                hostId: defaultHostId,
              });
            }}
            onClearAssistantSelection={() => setSelectedAssistant(null)}
            onDetachSession={(target) => void detachTaskSession(target)}
          />
          <SplitHandle
            label="调整侧栏宽度"
            className="resize-handle sidebar-resize"
            hidden={!sidebarOpen}
            onPointerDown={(e) => resize(e, "left")}
          />
          <StageIsland>
            {assistantStageActive && selectedAssistant && (
              <>
                <AssistantStage
                  key={
                    selectedAssistant.mode === "view"
                      ? `view:${selectedAssistant.hostId}:${selectedAssistant.assistantId}`
                      : `create:${selectedAssistant.hostId}`
                  }
                  selection={selectedAssistant}
                  hosts={workbench.hosts}
                  projects={workbench.projects}
                  hostAgents={workbench.hostAgents}
                  isHostConnected={workbench.isHostConnected}
                  hostSupportsAssistants={workbench.hostSupportsAssistants}
                  assistants={assistants}
                  workspaceVisible={
                    assistantWorkspaceVisible &&
                    selectedAssistant.mode === "view"
                  }
                  onToggleWorkspace={() =>
                    setAssistantWorkspaceVisible((v) => !v)
                  }
                  onInspectWorkspaceTab={(tab, taskSessionId) => {
                    setAssistantWorkspaceTab(tab);
                    if (taskSessionId && selectedAssistant.mode === "view") {
                      setScopedAssistantTaskSession({
                        hostId: selectedAssistant.hostId,
                        assistantId: selectedAssistant.assistantId,
                        sessionId: taskSessionId,
                      });
                    }
                    setAssistantWorkspaceVisible(true);
                  }}
                  onSelectAssistant={(targetHostId, targetAssistantId) =>
                    setSelectedAssistant({
                      mode: "view",
                      hostId: targetHostId,
                      assistantId: targetAssistantId,
                    })
                  }
                  onCancelCreate={() => setSelectedAssistant(null)}
                  onOpenWorkerSession={(targetHostId, targetSessionId) => {
                    setSelectedAssistant(null);
                    void workbench
                      .openSessionById(targetHostId, targetSessionId)
                      .catch((cause) => setError(message(cause)));
                  }}
                  onOpenProviderSettings={() => {
                    workbench.setSettingsReturnToProject(false);
                    workbench.setSettingsTab("providers");
                    workbench.setModal("settings");
                  }}
                  onDetailLoaded={(targetHostId, targetAssistantId, loaded) => {
                    const live = latestSelectedAssistantRef.current;
                    if (
                      !live ||
                      live.mode !== "view" ||
                      live.hostId !== targetHostId ||
                      live.assistantId !== targetAssistantId
                    ) {
                      return;
                    }
                    if (!loaded) {
                      setScopedAssistantDetail((prev) =>
                        prev &&
                        prev.hostId === targetHostId &&
                        prev.assistantId === targetAssistantId
                          ? null
                          : prev,
                      );
                      return;
                    }
                    if (loaded.summary.id === targetAssistantId) {
                      setScopedAssistantDetail({
                        hostId: targetHostId,
                        assistantId: targetAssistantId,
                        detail: loaded,
                      });
                    }
                  }}
                  sidebarControls={
                    !sidebarOpen ? (
                      <>
                        <div className="topbar-controls">
                          {statusCenter}
                          <SidebarToggle toggle={toggleSidebar} />
                        </div>
                        <span className="titlebar-divider" aria-hidden="true" />
                      </>
                    ) : null
                  }
                />
                {selectedAssistant.mode === "view" && (
                  <>
                    <SplitHandle
                      label="调整助理工作区宽度"
                      className="resize-handle workspace-resize"
                      hidden={!assistantWorkspaceVisible}
                      onPointerDown={(e) => resize(e, "right")}
                    />
                    <AssistantWorkspace
                      key={`${selectedAssistant.hostId}:${selectedAssistant.assistantId}`}
                      hostId={selectedAssistant.hostId}
                      assistantId={selectedAssistant.assistantId}
                      detail={assistantDetail}
                      projects={workbench.projects}
                      visible={assistantWorkspaceVisible}
                      activeTab={assistantWorkspaceTab}
                      onTabChange={setAssistantWorkspaceTab}
                      selectedTaskSessionId={assistantTaskSessionId}
                      onSelectTaskSessionId={(sid) =>
                        setScopedAssistantTaskSession({
                          hostId: selectedAssistant.hostId,
                          assistantId: selectedAssistant.assistantId,
                          sessionId: sid,
                        })
                      }
                      onOpenWorkerSession={(targetHostId, targetSessionId) => {
                        setSelectedAssistant(null);
                        void workbench
                          .openSessionById(targetHostId, targetSessionId)
                          .catch((cause) => setError(message(cause)));
                      }}
                      onClose={() => setAssistantWorkspaceVisible(false)}
                    />
                  </>
                )}
              </>
            )}
            <main
              id="conversation-panel"
              hidden={stageOverlayOpen || assistantStageActive}
              className={`main${conversationHidden ? " conversation-hidden" : ""}`}
              role={merged ? "tabpanel" : undefined}
              aria-labelledby={
                merged ? "conversation-workspace-tab" : undefined
              }
              aria-hidden={
                conversationHidden ||
                stageOverlayOpen ||
                assistantStageActive ||
                undefined
              }
              inert={
                conversationHidden || stageOverlayOpen || assistantStageActive
              }
            >
              <Topbar
                className="topbar"
                inert={merged}
                aria-hidden={merged || undefined}
              >
                <div className="topbar-project">
                  {!sidebarOpen && (
                    <div className="topbar-controls">
                      {!merged && statusCenter}
                      <SidebarToggle toggle={toggleSidebar} />
                      <IconButton
                        size="sm"
                        className="panel-toggle"
                        title="新任务 (⌘ N)"
                        label="新任务"
                        onClick={() =>
                          void workbench
                            .createSession()
                            .catch((e) => setError(message(e)))
                        }
                      >
                        <SquarePen size={15.5} />
                      </IconButton>
                    </div>
                  )}
                  {!sidebarOpen && (
                    <span className="titlebar-divider" aria-hidden="true" />
                  )}
                  <div className="topbar-title">
                    {project ? (
                      <>
                        <Folder size={15.5} />
                        <strong>{project.name}</strong>
                        <span className="topbar-slash">/</span>
                        <span>{session?.title ?? "新任务"}</span>
                      </>
                    ) : (
                      <span>{session?.title ?? "新任务"}</span>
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
                        openScheduleDetail(hostId, linkedScheduleTask.id)
                      }
                    >
                      <Clock size={12.5} />
                      <span>{linkedScheduleTask.schedule_summary}</span>
                    </button>
                  )}
                  {!merged && detachTaskButton}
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
              {session?.assistant_id && (
                <div
                  className="stewardship-banner"
                  role="region"
                  aria-label="助理托管状态"
                >
                  <div className="stewardship-banner-info">
                    <Bot size={14} />
                    {session.stewardship_mode === "human_takeover" ? (
                      <span>
                        已人工接管（助理{" "}
                        <strong>
                          {assistants.assistantsByHost[hostId]?.find(
                            (a) => a.id === session.assistant_id,
                          )?.name ?? "助理"}
                        </strong>{" "}
                        暂停自动干预）
                      </span>
                    ) : (
                      <span>
                        由助理{" "}
                        <strong>
                          {assistants.assistantsByHost[hostId]?.find(
                            (a) => a.id === session.assistant_id,
                          )?.name ?? "助理"}
                        </strong>{" "}
                        托管中
                      </span>
                    )}
                  </div>
                  <div className="stewardship-banner-actions">
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        if (!session.assistant_id) return;
                        setSelectedAssistant({
                          mode: "view",
                          hostId,
                          assistantId: session.assistant_id,
                        });
                      }}
                    >
                      返回助理对话
                    </Button>
                    <Button
                      size="xs"
                      variant="subtle"
                      onClick={() => {
                        const nextMode =
                          session.stewardship_mode === "human_takeover"
                            ? "assistant_managed"
                            : "human_takeover";
                        void assistants
                          .setStewardship(hostId, session.id, nextMode)
                          .then(() => {
                            wakeSessionPoll(hostId, session.id);
                          })
                          .catch((cause) => setError(message(cause)));
                      }}
                    >
                      {session.stewardship_mode === "human_takeover"
                        ? "交回助理继续托管"
                        : "暂停托管并接管"}
                    </Button>
                  </div>
                </div>
              )}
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
                  if (session)
                    routeOrOpenSingletonTab("diff", () =>
                      openTurnChanges(
                        workbench.workspaceId,
                        session.id,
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
                  workbench.modal === "settings" ||
                  stageOverlayOpen ||
                  conversationHidden
                }
                events={events}
                historyLoading={workbench.historyLoading}
                hasEarlierHistory={workbench.hasEarlierHistory}
                earlierHistoryLoading={workbench.earlierHistoryLoading}
                loadEarlierHistory={workbench.loadEarlierHistory}
                autoFillTurnNavigator
                readingScope={workbench.readingScope}
                readingPositions={workbench.readingPositions}
                onHistoryReady={historyReady}
                connected={connected}
                connecting={connecting}
                connectionError={error}
                connectionLost={workbench.connectionLost}
                reconnect={() => setRetry((v) => v + 1)}
                reopenAgentSession={() => workbench.reopenAgentSession()}
                openEnvironmentSettings={() => {
                  workbench.setSettingsTab("environments");
                  workbench.setModal("settings");
                }}
                available={agent?.available ?? false}
                projectName={project?.name}
                projectId={
                  project?.id ?? (session ? session.project_id : undefined)
                }
                project={project}
                projects={workbench.projects}
                hosts={workbench.hosts}
                hostConnectionStatus={workbench.hostConnectionStatus}
                supportsManagedWorkspaces={workbench.supportsManagedWorkspaces}
                supportsScheduledTasks={workbench.supportsScheduledTasks}
                selectTaskProject={(target) => {
                  try {
                    workbench.selectTaskProject(target);
                  } catch (cause) {
                    setError(message(cause));
                  }
                }}
                selectTaskHost={(targetHostId) => {
                  try {
                    workbench.selectTaskHost(targetHostId);
                  } catch (cause) {
                    setError(message(cause));
                  }
                }}
                clearTaskProject={() => workbench.clearTaskProject()}
                openProject={workbench.openProject}
                scheduledTasksById={scheduledTasksById}
                onOpenScheduleDialog={(defaults) =>
                  openQuickScheduleDialog(defaults)
                }
                onInspectSchedule={(taskId) =>
                  openScheduleDetail(hostId, taskId)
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
                  if (!session) return false;
                  try {
                    await request(hostId, {
                      method: "cancel",
                      session_id: session.id,
                    });
                    wakeSessionPoll(hostId, session.id);
                    return true;
                  } catch (e) {
                    setError(message(e));
                    return false;
                  }
                }}
                answerQuestion={async (id, answers) => {
                  if (!session) return;
                  try {
                    await request(hostId, {
                      method: "answer_question",
                      session_id: session.id,
                      request_id: id,
                      answers,
                    });
                    wakeSessionPoll(hostId, session.id);
                  } catch (e) {
                    setError(message(e));
                  }
                }}
                approve={async (id, allow) => {
                  if (!session) return;
                  try {
                    await request(hostId, {
                      method: "approve",
                      session_id: session.id,
                      request_id: id,
                      allow,
                    });
                    wakeSessionPoll(hostId, session.id);
                  } catch (e) {
                    setError(message(e));
                  }
                }}
              />
            </main>
            <SplitHandle
              label="调整工作区宽度"
              className="resize-handle workspace-resize"
              hidden={
                !panel || merged || stageOverlayOpen || assistantStageActive
              }
              onPointerDown={(e) => resize(e, "right")}
            />
            <Workspace
              sessionId={session?.id}
              parentEvents={events}
              openFile={openProjectFile}
              openHtmlPreview={openProjectHtmlPreview}
              stageDesignTask={stageDesignTask}
              sendDesignTask={sendDesignTask}
              canOpenSideChat={canOpenSide}
              onDetachTab={handleDetachTab}
              headerLeadingActions={
                merged && workbench.workspace.conversationActive
                  ? detachTaskButton
                  : undefined
              }
              closeSideChat={
                session
                  ? (tab) =>
                      closeSideChat(
                        drafts,
                        hostId,
                        session.id,
                        workbench.workspaceId,
                        tab,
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
                    !stageOverlayOpen &&
                    !dialogOpen
                  }
                  running={
                    session?.status === "running" ||
                    session?.status === "waiting"
                  }
                  hostId={hostId}
                  project={workspaceProject}
                  sessionId={session?.id}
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
              statusCenter={!sidebarOpen ? statusCenter : null}
              subagents={subagents}
              workspaceId={workbench.workspaceId}
              conversationTitle={session?.title ?? "新任务"}
              sidebarOpen={sidebarOpen}
              toggleSidebar={toggleSidebar}
              hostId={hostId}
              hostName={host.name}
              project={workspaceProject}
              visible={
                panel &&
                workbench.modal !== "settings" &&
                !stageOverlayOpen &&
                !assistantStageActive
              }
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
            <SkillsPage
              state={workbench}
              active={skillsOpen}
              busy={skillsBusy}
              onBusy={setSkillsBusy}
              onCreate={(targetHostId) => {
                if (!workbench.hosts.some((host) => host.id === targetHostId)) {
                  setError("技能所在主机已移除");
                  return;
                }
                const target =
                  workbench.projects.find(
                    (p) =>
                      p.hostId === targetHostId && p.id === workbench.projectId,
                  ) ??
                  workbench.projects.find((p) => p.hostId === targetHostId);
                void workbench
                  .createSession(target, targetHostId)
                  .then(() => {
                    drafts.update("new-task", { skillCreator: true });
                  })
                  .catch((cause) => setError(message(cause)));
              }}
              onClose={() => {
                workbench.setModal(null);
                requestAnimationFrame(() => {
                  (sidebarOpen
                    ? (document.getElementById("sidebar-skills") ??
                      document.getElementById(SIDEBAR_MORE_ID))
                    : findVisibleSidebarButton("[data-sidebar-trigger]")
                  )?.focus();
                });
              }}
              controls={
                !sidebarOpen ? (
                  <>
                    <span className="topbar-controls">
                      {statusCenter}
                      <SidebarToggle toggle={toggleSidebar} />
                    </span>
                    <span className="titlebar-divider" aria-hidden="true" />
                  </>
                ) : null
              }
            />
            <SchedulesPage
              state={workbench}
              schedules={schedules}
              active={schedulesOpen}
              nav={scheduleNav}
              onNavChange={setScheduleNav}
              onOpenSession={(targetHostId, targetSessionId) => {
                void workbench
                  .openSessionById(targetHostId, targetSessionId)
                  .catch((cause) => setError(message(cause)));
              }}
              onClose={() => {
                workbench.setModal(null);
                requestAnimationFrame(() => {
                  (sidebarOpen
                    ? (document.getElementById("sidebar-schedules") ??
                      document.getElementById(SIDEBAR_MORE_ID))
                    : findVisibleSidebarButton("[data-sidebar-trigger]")
                  )?.focus();
                });
              }}
              controls={
                schedulesOpen && !sidebarOpen ? (
                  <>
                    <span className="topbar-controls">
                      {statusCenter}
                      <SidebarToggle toggle={toggleSidebar} />
                    </span>
                    <span className="titlebar-divider" aria-hidden="true" />
                  </>
                ) : null
              }
            />
            <ContextPage
              state={workbench}
              active={contextOpen}
              focusRequest={contextFocusReq}
              onClearFocusRequest={() => setContextFocusReq(null)}
              onSummaryCounts={({ pendingAuth, invalidPeers }) =>
                setContextAlertCount(pendingAuth + invalidPeers)
              }
              onReferenceToChat={
                !session?.archived
                  ? (item) => {
                      const key = session
                        ? JSON.stringify([hostId, session.id])
                        : "new-task";
                      const current = drafts.get(key);
                      if (
                        !current.references.entries.some(
                          (e) => e.path === item.uri,
                        )
                      ) {
                        const prefix =
                          current.text && !/\s$/.test(current.text) ? " " : "";
                        const nextText = `${current.text}${prefix}`;
                        drafts.update(key, {
                          text: `${nextText} `,
                          references: {
                            scope: current.references.scope,
                            entries: [
                              ...current.references.entries,
                              {
                                path: item.uri,
                                name: item.title || item.uri,
                                directory: false,
                                inlineOffset: nextText.length,
                                contextRef: contextItemToReferenceMeta(item),
                              },
                            ],
                          },
                        });
                      }
                      if (
                        workbench.workspace.expanded &&
                        !workbench.workspace.conversationActive
                      ) {
                        updateWorkspace(workbench.workspaceId, {
                          conversationActive: true,
                        });
                      }
                      setMainComposerFocus((v) => v + 1);
                    }
                  : undefined
              }
              onClose={() => {
                workbench.setModal(null);
                requestAnimationFrame(() => {
                  (sidebarOpen
                    ? (document.getElementById("sidebar-context") ??
                      document.getElementById(SIDEBAR_MORE_ID))
                    : findVisibleSidebarButton("[data-sidebar-trigger]")
                  )?.focus();
                });
              }}
              controls={
                contextOpen && !sidebarOpen ? (
                  <>
                    <span className="topbar-controls">
                      {statusCenter}
                      <SidebarToggle toggle={toggleSidebar} />
                    </span>
                    <span className="titlebar-divider" aria-hidden="true" />
                  </>
                ) : null
              }
            />
          </StageIsland>
          <HostDialogs state={workbench} />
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
                setScheduleNav({
                  view: "detail",
                  hostId: targetHostId,
                  taskId: saved.id,
                });
              }}
            />
          )}
        </div>
        <SettingsPage
          state={workbench}
          active={workbench.modal === "settings"}
          assistants={assistants}
          onSelectAssistant={(targetHostId, targetAssistantId) =>
            setSelectedAssistant({
              mode: "view",
              hostId: targetHostId,
              assistantId: targetAssistantId,
            })
          }
          onCreateSkill={(targetHostId) => {
            if (!workbench.hosts.some((target) => target.id === targetHostId)) {
              setError("技能所在主机已移除");
              return;
            }
            workbench.setModal(null);
            const target =
              workbench.projects.find(
                (p) =>
                  p.hostId === targetHostId && p.id === workbench.projectId,
              ) ?? workbench.projects.find((p) => p.hostId === targetHostId);
            void workbench
              .createSession(target, targetHostId)
              .then(() => {
                drafts.update("new-task", { skillCreator: true });
              })
              .catch((cause) => setError(message(cause)));
          }}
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
