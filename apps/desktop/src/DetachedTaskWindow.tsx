import { Folder, PanelRight, SquareArrowDownLeft } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { LinkHandling } from "./LinkHandling";
import { SessionMentionsProvider } from "./SessionMentions";
import { SessionMenuButton } from "./SessionMenuButton";
import { SettingsPage } from "./SettingsPage";
import { closeSideChat, SideChat, sideDraftKey } from "./SideChat";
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
  DOCK_TAB_EVENT,
  PARENT_ACTION_EVENT,
  dockDetachedWindow,
  findDetachedTabWindow,
  openDetachedWindow,
  subscribeTauriEvent,
  updateDetachedWindowMeta,
  useDetachedWindows,
  type DetachedParentActionPayload,
  type DetachedTaskInitPayload,
  type DetachedWindowBoundsHint,
  type DockBackRequest,
} from "./detachedWindows";
import {
  DraftStore,
  patchScopedCanvasTask,
  readScopedCanvasTask,
  type Draft,
} from "./drafts";
import { isMarkdownFile } from "./FileTextView";
import type { HtmlPreviewRequest } from "./messageActions";
import { formatDesignTitleFromPath } from "./prototypeSandbox";
import { wakeSessionPoll } from "./sessionEquality";
import { useStatusNotices, type StatusNotice } from "./statusNotices";
import { latestTurnChanges } from "./transcript";
import { Button, IconButton, SplitHandle, StageIsland, Topbar } from "./ui";
import { useSubagents } from "./useSubagents";
import { useWorkbench } from "./useWorkbench";
import {
  CONVERSATION_MIN_WIDTH,
  focusOpenDesignCanvasFile,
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

export function DetachedTaskWindow({
  payload,
}: {
  payload: DetachedTaskInitPayload;
}) {
  useAppLifecycle();
  const workbench = useWorkbench({
    detachedTask: {
      hostId: payload.hostId,
      projectId: payload.projectId,
      sessionId: payload.sessionId,
    },
  });
  const detachedWindows = useDetachedWindows();
  const [mainComposerFocus, setMainComposerFocus] = useState(0);
  const [docking, setDocking] = useState(false);
  const drafts = useRef(new DraftStore()).current;
  const adoptedRef = useRef(false);
  if (!adoptedRef.current) {
    adoptedRef.current = true;
    if (payload.initialDraft) {
      drafts.adopt(
        JSON.stringify([payload.hostId, payload.sessionId]),
        payload.initialDraft,
      );
    }
    if (payload.sideDrafts) {
      for (const [key, draft] of Object.entries(payload.sideDrafts)) {
        if (draft) drafts.adopt(key, draft);
      }
    }
  }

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
    session,
    send,
    resize,
    setRetry,
  } = workbench;
  const project =
    resolvedProject ??
    (payload.project ? { ...payload.project, hostId } : undefined);

  // Keep OS window title synchronized when the task title settles or is renamed.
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
        hostId,
        hostName: host.name,
        project,
        sessionId: session?.id ?? payload.sessionId,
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
      hostId,
      host.name,
      project,
      session,
      payload.sessionId,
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
    (path: string) => {
      try {
        openDesignCanvas(workbench.workspaceId, {
          title: formatDesignTitleFromPath(path),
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
            projectId: project?.id,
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
            project: target.source === "project" ? project : undefined,
          },
          target.newTab ?? true,
        );
      } catch (cause) {
        setError(message(cause));
      }
    },
    [workbench.workspaceId, hostId, host?.name, project, setError],
  );

  const dialogOpen =
    !!workbench.passwordPrompt || !!workbench.standaloneSideChat;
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
    session?.id ?? payload.sessionId,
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
      id: `subagents:${hostId}:${session?.id}`,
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
      id: `admission:${hostId}:${session?.id}`,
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
      const targetSid = session?.id ?? payload.sessionId;
      const key = JSON.stringify([hostId, targetSid]);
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
        const mergedTask = mergeCanvasTasks(existingInScope, scopedTask);
        if (!mergedTask.ok) {
          return mergedTask.error;
        }
        drafts.update(
          key,
          patchScopedCanvasTask(
            current,
            hostId,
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
      hostId,
      payload.sessionId,
      project?.id,
      session?.id,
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

  const addToMainChat = useCallback(
    (quote: string) => {
      const targetSid = session?.id ?? payload.sessionId;
      if (session?.archived) return;
      const key = JSON.stringify([hostId, targetSid]);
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
      hostId,
      payload.sessionId,
      session?.archived,
      session?.id,
      workbench.workspace.conversationActive,
      workbench.workspace.expanded,
      workbench.workspaceId,
    ],
  );

  // Listen for tabs docking back into this detached Task Window or parent actions from detached tabs.
  useEffect(() => {
    let disposed = false;
    const unlisteners = [
      subscribeTauriEvent<DockBackRequest>(DOCK_TAB_EVENT, (dockReq) => {
        if (disposed || dockReq.kind !== "tab") return;
        const targetSid = session?.id ?? payload.sessionId;
        if (dockReq.sideDraft && dockReq.tab.kind === "sideChat" && targetSid) {
          const sid = sideChatId(dockReq.tab.id);
          if (sid) {
            drafts.update(
              sideDraftKey(dockReq.hostId, targetSid, sid),
              dockReq.sideDraft,
            );
          }
        }
        restoreDockedTab(dockReq.workspaceId, dockReq.tab);
      }),
      subscribeTauriEvent<DetachedParentActionPayload>(
        PARENT_ACTION_EVENT,
        (actionReq) => {
          if (disposed) return;
          const act = actionReq.action;
          if (act.type === "quoteToMain") {
            addToMainChat(act.quote);
          } else if (act.type === "stageCanvasTask") {
            const err = stageDesignTaskCb(act.task);
            if (typeof err === "string" && err) setError(err);
          } else if (act.type === "openProjectFile") {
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
    payload.sessionId,
    routeOrOpenSingletonTab,
    session?.id,
    setError,
    showSubagents,
    stageDesignTaskCb,
    subagents.tasks,
    workbench.workspaceId,
  ]);

  const handleDockTaskBack = useCallback(async () => {
    if (docking) return;
    setDocking(true);
    try {
      const targetSid = session?.id ?? payload.sessionId;
      const mainDraft = drafts.get(JSON.stringify([hostId, targetSid]));
      const sideDrafts: Record<string, Draft> = {};
      for (const tab of workbench.workspace.tabs) {
        if (tab.kind !== "sideChat") continue;
        const sid = sideChatId(tab.id);
        if (!sid) continue;
        const key = sideDraftKey(hostId, targetSid, sid);
        const sideDraft = drafts.get(key);
        if (isDraftNonEmpty(sideDraft)) {
          sideDrafts[key] = sideDraft;
        }
      }
      await dockDetachedWindow({
        kind: "task",
        hostId,
        projectId: project?.id ?? payload.projectId,
        sessionId: targetSid,
        ...(isDraftNonEmpty(mainDraft) ? { draft: mainDraft } : {}),
        ...(Object.keys(sideDrafts).length > 0 ? { sideDrafts } : {}),
      });
    } catch (cause) {
      setDocking(false);
      setError(message(cause));
    }
  }, [
    docking,
    drafts,
    hostId,
    payload.projectId,
    payload.sessionId,
    project?.id,
    session?.id,
    setError,
    workbench.workspace.tabs,
  ]);

  const handleDetachTab = useCallback(
    async (
      tab: WorkspaceTab,
      tabTitle: string,
      bounds?: DetachedWindowBoundsHint,
    ) => {
      const targetSid = session?.id ?? payload.sessionId;
      let initialSideDraft: Draft | undefined;
      if (tab.kind === "sideChat" && targetSid) {
        const sid = sideChatId(tab.id);
        if (sid) {
          const key = sideDraftKey(hostId, targetSid, sid);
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
          sessionId: targetSid,
          session,
          tabId: tab.id,
          tabKind: tab.kind,
          tabTitle,
          tab,
          ...(initialSideDraft ? { initialSideDraft } : {}),
        },
        bounds,
      );
      if (tab.kind === "sideChat" && targetSid) {
        const sid = sideChatId(tab.id);
        if (sid) {
          const key = sideDraftKey(hostId, targetSid, sid);
          drafts.clear(key, drafts.get(key));
        }
      }
      updateWorkspace(workbench.workspaceId, (state) => ({
        tabs: state.tabs.filter((item) => item.id !== tab.id),
      }));
    },
    [
      drafts,
      host.name,
      hostId,
      payload.sessionId,
      project,
      session,
      workbench.workspaceId,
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
                    <Folder size={15.5} />
                    <strong>{project?.name ?? "工作台"}</strong>
                    <span className="topbar-slash">/</span>
                    <span>{displayTitle}</span>
                  </div>
                </div>
                <div className="topbar-actions">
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
                  const targetSid = session?.id ?? payload.sessionId;
                  routeOrOpenSingletonTab("diff", () =>
                    openTurnChanges(
                      workbench.workspaceId,
                      targetSid,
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
                available={agent?.available ?? false}
                projectName={project?.name}
                projectId={project?.id}
                project={project}
                projects={workbench.projects}
                hosts={workbench.hosts}
                selectTaskProject={() => undefined}
                openProject={workbench.openProject}
                send={send}
                cancel={async () => {
                  const targetSid = session?.id ?? payload.sessionId;
                  try {
                    await request(hostId, {
                      method: "cancel",
                      session_id: targetSid,
                    });
                    wakeSessionPoll(hostId, targetSid);
                    return true;
                  } catch (e) {
                    setError(message(e));
                    return false;
                  }
                }}
                answerQuestion={async (id, answers) => {
                  const targetSid = session?.id ?? payload.sessionId;
                  try {
                    await request(hostId, {
                      method: "answer_question",
                      session_id: targetSid,
                      request_id: id,
                      answers,
                    });
                    wakeSessionPoll(hostId, targetSid);
                  } catch (e) {
                    setError(message(e));
                  }
                }}
                approve={async (id, allow) => {
                  const targetSid = session?.id ?? payload.sessionId;
                  try {
                    await request(hostId, {
                      method: "approve",
                      session_id: targetSid,
                      request_id: id,
                      allow,
                    });
                    wakeSessionPoll(hostId, targetSid);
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
              sessionId={session?.id ?? payload.sessionId}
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
                        projectPath={project?.path}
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
                    !dialogOpen
                  }
                  running={
                    session?.status === "running" ||
                    session?.status === "waiting"
                  }
                  hostId={hostId}
                  project={project}
                  sessionId={session?.id ?? payload.sessionId}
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
              project={project}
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
