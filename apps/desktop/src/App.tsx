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
  patchScopedCanvasTask,
  readScopedCanvasTask,
  type Draft,
} from "./drafts";
import {
  Clock,
  Folder,
  PanelRight,
  SquareArrowOutUpRight,
  SquarePen,
} from "lucide-react";
import { request, message, native } from "./api";
import {
  DOCK_TAB_EVENT,
  DOCK_TASK_EVENT,
  PARENT_ACTION_EVENT,
  findDetachedTabWindow,
  findDetachedTaskWindow,
  focusDetachedWindow,
  openDetachedWindow,
  subscribeTauriEvent,
  useDetachedWindows,
  type DetachedParentActionPayload,
  type DetachedWindowBoundsHint,
  type DockBackRequest,
} from "./detachedWindows";
import { closeSideChat, SideChat, sideDraftKey } from "./SideChat";
import { Conversation } from "./Conversation";
import { isMarkdownFile } from "./FileTextView";
import type { HtmlPreviewRequest } from "./messageActions";
import { supportsSideChatAgent } from "./composerActions";
import { Workspace } from "./Workspace";
import { Sidebar } from "./Sidebar";
import { findVisibleSidebarButton, SidebarToggle } from "./SidebarToggle";
import { SessionMenuButton } from "./SessionMenuButton";
import { SkillsPage } from "./SkillsPage";
import { SchedulesPage, type SchedulePageNavigation } from "./SchedulesPage";
import { ScheduleEditorDialog } from "./ScheduleEditorDialog";
import {
  createInitialFormState,
  type ScheduleFormState,
} from "./scheduleFormHelpers";
import { useSchedules } from "./useSchedules";
import {
  isManagedWorkspaceProjectId,
  type HostedSession,
} from "./sessionNavigation";
import type { Effort } from "./protocol";
import { SettingsPage } from "./SettingsPage";
import { HostDialogs } from "./HostDialogs";
import { SideChatRecoveryDialog } from "./SideChatRecoveryDialog";
import { SshPasswordDialog } from "./SshPasswordDialog";
import { useWorkbench } from "./useWorkbench";
import { wakeSessionPoll } from "./sessionEquality";
import { useSubagents } from "./useSubagents";
import { IconButton, SplitHandle, StageIsland, Topbar } from "./ui";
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

function isDraftNonEmpty(draft: Draft): boolean {
  return Boolean(
    draft.text.trim() ||
    draft.skillCreator ||
    (draft.quotes && draft.quotes.length > 0) ||
    (draft.annotations && draft.annotations.length > 0) ||
    draft.canvasTask ||
    draft.canvasTasksByScope ||
    draft.references.entries.length > 0,
  );
}

export default function App() {
  useAppLifecycle();
  const workbench = useWorkbench();
  const detachedWindows = useDetachedWindows();
  const skillsOpen = workbench.modal === "skills";
  const schedulesOpen = workbench.modal === "schedules";
  const stageOverlayOpen = skillsOpen || schedulesOpen;
  const [skillsBusy, setSkillsBusy] = useState(false);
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
        project: workbench.project,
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
    (path: string) => {
      try {
        openDesignCanvas(workbench.workspaceId, {
          title: formatDesignTitleFromPath(path),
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
        const currentDraft = drafts.get(draftKey);
        const initialDraft = isDraftNonEmpty(currentDraft)
          ? currentDraft
          : undefined;
        const sideDrafts: Record<string, Draft> = {};
        const savedWs = readWorkspace(workspaceKey(targetSession.id));
        for (const tab of savedWs.tabs) {
          if (tab.kind !== "sideChat") continue;
          const sid = sideChatId(tab.id);
          if (!sid) continue;
          const sKey = sideDraftKey(
            targetSession.hostId,
            targetSession.id,
            sid,
          );
          const sDraft = drafts.get(sKey);
          if (isDraftNonEmpty(sDraft)) {
            sideDrafts[sKey] = sDraft;
          }
        }
        await openDetachedWindow({
          kind: "task",
          hostId: targetSession.hostId,
          hostName: targetHost?.name ?? targetSession.hostId,
          projectId: targetSession.project_id,
          project: targetProject,
          sessionId: targetSession.id,
          title: targetSession.title,
          ...(initialDraft ? { initialDraft } : {}),
          ...(Object.keys(sideDrafts).length > 0 ? { sideDrafts } : {}),
        });
        if (initialDraft) {
          drafts.clear(draftKey, currentDraft);
        }
        for (const sKey of Object.keys(sideDrafts)) {
          drafts.clear(sKey, drafts.get(sKey));
        }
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
      let initialSideDraft: Draft | undefined;
      if (tab.kind === "sideChat" && session) {
        const sid = sideChatId(tab.id);
        if (sid) {
          const key = sideDraftKey(hostId, session.id, sid);
          const draft = drafts.get(key);
          if (isDraftNonEmpty(draft)) {
            initialSideDraft = draft;
          }
        }
      }
      await openDetachedWindow(
        {
          kind: "tab",
          workspaceId: workbench.workspaceId,
          hostId: tab.hostId ?? hostId,
          hostName: tab.hostName ?? host.name,
          project: tab.project ?? project,
          sessionId: session?.id,
          session,
          tabId: tab.id,
          tabKind: tab.kind,
          tabTitle,
          tab,
          ...(initialSideDraft ? { initialSideDraft } : {}),
        },
        bounds,
      );
      if (tab.kind === "sideChat" && session) {
        const sid = sideChatId(tab.id);
        if (sid) {
          const key = sideDraftKey(hostId, session.id, sid);
          drafts.clear(key, drafts.get(key));
        }
      }
      updateWorkspace(workbench.workspaceId, (state) => ({
        tabs: state.tabs.filter((item) => item.id !== tab.id),
      }));
    },
    [drafts, host.name, hostId, project, session, workbench.workspaceId],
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
      subscribeTauriEvent<DockBackRequest>(DOCK_TASK_EVENT, (dockReq) => {
        if (disposed || dockReq.kind !== "task") return;
        if (dockReq.draft) {
          drafts.update(
            JSON.stringify([dockReq.hostId, dockReq.sessionId]),
            dockReq.draft,
          );
        }
        if (dockReq.sideDrafts) {
          for (const [k, d] of Object.entries(dockReq.sideDrafts)) {
            if (d) drafts.update(k, d);
          }
        }
        void resolveAndOpenSession(dockReq.hostId, dockReq.sessionId, false);
      }),
      subscribeTauriEvent<DockBackRequest>(DOCK_TAB_EVENT, (dockReq) => {
        if (disposed || dockReq.kind !== "tab") return;
        if (
          dockReq.sideDraft &&
          dockReq.tab.kind === "sideChat" &&
          dockReq.sessionId
        ) {
          const sid = sideChatId(dockReq.tab.id);
          if (sid) {
            drafts.update(
              sideDraftKey(dockReq.hostId, dockReq.sessionId, sid),
              dockReq.sideDraft,
            );
          }
        }
        restoreDockedTab(dockReq.workspaceId, dockReq.tab);
        if (
          dockReq.sessionId &&
          (dockReq.hostId !== workbench.hostId ||
            dockReq.sessionId !== workbench.sessionId)
        ) {
          void resolveAndOpenSession(dockReq.hostId, dockReq.sessionId, true);
        }
      }),
      subscribeTauriEvent<DetachedParentActionPayload>(
        PARENT_ACTION_EVENT,
        (actionReq) => {
          if (disposed) return;
          const act = actionReq.action;
          const ensureSessionOpen = async () => {
            if (
              actionReq.sessionId &&
              (actionReq.hostId !== workbench.hostId ||
                actionReq.sessionId !== workbench.sessionId)
            ) {
              await resolveAndOpenSession(
                actionReq.hostId,
                actionReq.sessionId,
                false,
              );
            }
          };
          if (act.type === "quoteToMain") {
            const targetSid = actionReq.sessionId ?? workbench.sessionId;
            if (targetSid) {
              const key = JSON.stringify([actionReq.hostId, targetSid]);
              const current = drafts.get(key);
              drafts.update(key, {
                quotes: [...(current.quotes ?? []), act.quote],
              });
              setMainComposerFocus((v) => v + 1);
            }
            void ensureSessionOpen();
          } else if (act.type === "stageCanvasTask") {
            const targetSid = actionReq.sessionId;
            const key = targetSid
              ? JSON.stringify([actionReq.hostId, targetSid])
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
                hostId: act.task.hostId ?? actionReq.hostId,
                projectId: act.task.projectId ?? actionReq.projectId ?? "",
              };
              const existing = readScopedCanvasTask(
                current,
                actionReq.hostId,
                actionReq.projectId,
              );
              const mergedTask = mergeCanvasTasks(existing, scoped);
              if (mergedTask.ok) {
                drafts.update(
                  key,
                  patchScopedCanvasTask(
                    current,
                    actionReq.hostId,
                    actionReq.projectId,
                    mergedTask.task,
                    !targetSid,
                  ),
                );
              }
            }
            setMainComposerFocus((v) => v + 1);
            void ensureSessionOpen();
          } else if (act.type === "openProjectFile") {
            if (act.path.endsWith("/")) {
              openWorkspaceResource(actionReq.workspaceId, "files", {
                path: act.path.replace(/\/+$/, ""),
                file: "",
              });
            } else {
              openWorkspaceResource(actionReq.workspaceId, "files", {
                file: act.path,
                markdownPreview: isMarkdownFile(act.path),
              });
            }
            if (actionReq.sessionId) {
              void resolveAndOpenSession(
                actionReq.hostId,
                actionReq.sessionId,
                true,
              );
            }
          } else if (act.type === "openWorkspaceResource") {
            openWorkspaceResource(actionReq.workspaceId, act.kind, {
              path: act.path,
              file: act.file,
              markdownPreview: act.markdownPreview,
            });
            if (actionReq.sessionId) {
              void resolveAndOpenSession(
                actionReq.hostId,
                actionReq.sessionId,
                true,
              );
            }
          } else if (act.type === "openSubagents") {
            openSubagents(actionReq.workspaceId);
            if (actionReq.sessionId) {
              void resolveAndOpenSession(
                actionReq.hostId,
                actionReq.sessionId,
                true,
              );
            }
          } else if (act.type === "openDesignCanvas") {
            const targetProj = workbench.projects.find(
              (p) =>
                p.hostId === actionReq.hostId && p.id === actionReq.projectId,
            );
            const targetHost = workbench.hosts.find(
              (h) => h.id === actionReq.hostId,
            );
            openDesignCanvas(actionReq.workspaceId, {
              title: act.title || formatDesignTitleFromPath(act.path),
              source: { type: "file", path: act.path },
              hostId: actionReq.hostId,
              hostName: targetHost?.name,
              project: targetProj,
            });
            if (actionReq.sessionId) {
              void resolveAndOpenSession(
                actionReq.hostId,
                actionReq.sessionId,
                true,
              );
            }
          } else if (act.type === "openHtmlPreview") {
            const targetProj = workbench.projects.find(
              (p) =>
                p.hostId === actionReq.hostId && p.id === actionReq.projectId,
            );
            const targetHost = workbench.hosts.find(
              (h) => h.id === actionReq.hostId,
            );
            openHtmlPreview(
              actionReq.workspaceId,
              {
                path: act.path,
                source: act.source,
                hostId: actionReq.hostId,
                hostName: targetHost?.name,
                project: act.source === "project" ? targetProj : undefined,
              },
              true,
            );
            if (actionReq.sessionId) {
              void resolveAndOpenSession(
                actionReq.hostId,
                actionReq.sessionId,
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
  }, [drafts, resolveAndOpenSession, workbench]);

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
        onCreateSchedule={openScheduleForSession}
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
            historyPending={historyPending}
            statusCenter={sidebarOpen ? statusCenter : null}
            onOpenSchedules={() => {
              setScheduleNav({ view: "list" });
              workbench.setModal("schedules");
            }}
            onCreateSchedule={openScheduleForSession}
            onDetachSession={(target) => void detachTaskSession(target)}
          />
          <SplitHandle
            label="调整侧栏宽度"
            className="resize-handle sidebar-resize"
            hidden={!sidebarOpen}
            onPointerDown={(e) => resize(e, "left")}
          />
          <StageIsland>
            <main
              id="conversation-panel"
              hidden={stageOverlayOpen}
              className={`main${conversationHidden ? " conversation-hidden" : ""}`}
              role={merged ? "tabpanel" : undefined}
              aria-labelledby={
                merged ? "conversation-workspace-tab" : undefined
              }
              aria-hidden={conversationHidden || stageOverlayOpen || undefined}
              inert={conversationHidden || stageOverlayOpen}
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
              hidden={!panel || merged || stageOverlayOpen}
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
                panel && workbench.modal !== "settings" && !stageOverlayOpen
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
                    ? document.getElementById("sidebar-skills")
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
                    ? document.getElementById("sidebar-schedules")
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
