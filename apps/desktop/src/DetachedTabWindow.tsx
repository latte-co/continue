import { invoke } from "@tauri-apps/api/core";
import {
  Bot,
  Code2,
  CornerDownRight,
  Eye,
  Files,
  FileText,
  GitCompareArrows,
  Globe2,
  Info,
  RotateCw,
  SquareArrowDownLeft,
  TerminalSquare,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BrowserPane } from "./BrowserPane";
import { ChangesView } from "./ChangesView";
import { DesignCanvasPane } from "./DesignCanvasPane";
import { isMarkdownFile } from "./FileTextView";
import { HtmlPreviewPane } from "./HtmlPreviewPane";
import { LinkHandling } from "./LinkHandling";
import { closeSideChat, SideChat, sideDraftKey } from "./SideChat";
import { SideChatPaneShell } from "./SideChatPaneShell";
import { SideChatRenameDialog } from "./SideChatRenameDialog";
import { SiteIcon } from "./SiteIcon";
import { SourcePreview } from "./SourcePreview";
import { SshPasswordDialog } from "./SshPasswordDialog";
import { StatusCenter } from "./StatusCenter";
import { SubagentsPanel } from "./SubagentsPanel";
import { TaskChangesView } from "./TaskChangesView";
import { TaskInfo } from "./TaskInfo";
import { TerminalPane } from "./TerminalPane";
import { terminalDirectoryBadge } from "./Workspace";
import { WorkspaceFiles } from "./WorkspaceFiles";
import {
  connect,
  loadHosts,
  localHost,
  message,
  native,
  request,
  subscribeHostEvents,
  type Host,
} from "./api";
import { useAppLifecycle } from "./appLifecycle";
import { supportsSideChatAgent } from "./composerActions";
import {
  HOST_DISCONNECTED_EVENT,
  HostConnectionError,
} from "./connectionErrors";
import type { CanvasTaskPayload } from "./designSystemDoc";
import {
  DETACHED_TAB_CLOSE_REQUESTED_EVENT,
  DETACHED_TAB_UPDATED_EVENT,
  confirmDetachedWindowClose,
  dispatchDetachedParentAction,
  dockDetachedWindow,
  subscribeTauriEvent,
  updateDetachedWindowMeta,
  type DetachedTabInitPayload,
} from "./detachedWindows";
import { DraftStore, type Draft } from "./drafts";
import type { HtmlPreviewRequest } from "./messageActions";
import type { Event, Response, Session, TerminalInfo } from "./protocol";
import {
  formatDesignTitleFromPath,
  isPrototypeHtmlFile,
} from "./prototypeSandbox";
import { publishSideChatSession } from "./sideChatSessionSync";
import { useStatusNotices, type StatusNotice } from "./statusNotices";
import {
  recordTerminalDirectory,
  normalizeTerminalPath,
} from "./terminalDirectoryHistory";
import { appendEvents, latestTurnChanges } from "./transcript";
import { Button, IconButton, StageIsland, Topbar } from "./ui";
import { LIVE_POLL_MS } from "./usePollingSnapshot";
import { useSubagents } from "./useSubagents";
import {
  detachedTabWorkspaceKey,
  openArtifact,
  openSideChatTab,
  readWorkspace,
  removeWorkspace,
  setDesignCanvasTitle,
  setSideChatTitle,
  sideChatId,
  updateWorkspace,
  useWorkspaceState,
  type WorkspaceTab,
} from "./workspaceState";

const TAB_LABELS: Record<WorkspaceTab["kind"], string> = {
  taskInfo: "任务摘要",
  sideChat: "任务分支",
  artifact: "文件产物",
  browser: "浏览器",
  htmlPreview: "HTML 预览",
  canvas: "设计画布",
  terminal: "终端",
  files: "文件",
  diff: "变更",
  turnChanges: "本轮变更",
  subagents: "子智能体",
};

const TAB_ICONS = {
  taskInfo: Info,
  sideChat: CornerDownRight,
  artifact: FileText,
  browser: Globe2,
  htmlPreview: Globe2,
  canvas: Code2,
  subagents: Bot,
  terminal: TerminalSquare,
  files: Files,
  diff: GitCompareArrows,
  turnChanges: GitCompareArrows,
};

function computeDetachedTabTitle(
  tab: WorkspaceTab,
  hostName: string,
  projectPath?: string,
): string {
  if (tab.kind === "sideChat") {
    const clean = tab.title?.trim();
    return clean && clean !== TAB_LABELS.sideChat ? clean : TAB_LABELS.sideChat;
  }
  if (tab.kind === "artifact") return tab.name;
  if (tab.kind === "terminal") {
    const badge = terminalDirectoryBadge(projectPath, tab.terminal.cwd);
    const ownerName = tab.hostName ?? hostName;
    return badge
      ? `${tab.terminal.title} (${badge}) · ${ownerName}`
      : `${tab.terminal.title} · ${ownerName}`;
  }
  if (
    tab.kind === "turnChanges" ||
    tab.kind === "browser" ||
    tab.kind === "htmlPreview" ||
    tab.kind === "canvas"
  ) {
    return tab.title || TAB_LABELS[tab.kind];
  }
  return TAB_LABELS[tab.kind];
}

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

export function DetachedTabWindow({
  windowLabel,
  payload,
}: {
  windowLabel: string;
  payload: DetachedTabInitPayload;
}) {
  useAppLifecycle();
  const localWorkspaceId = useMemo(
    () => detachedTabWorkspaceKey(windowLabel),
    [windowLabel],
  );
  const drafts = useRef(new DraftStore()).current;
  const seededRef = useRef(false);
  if (!seededRef.current) {
    seededRef.current = true;
    updateWorkspace(localWorkspaceId, {
      tabs: [payload.tab],
      current: payload.tab.id,
      visible: true,
      expanded: false,
      conversationActive: false,
    });
    if (
      payload.initialSideDraft &&
      payload.tab.kind === "sideChat" &&
      payload.sessionId
    ) {
      const sid = sideChatId(payload.tab.id);
      if (sid) {
        drafts.adopt(
          sideDraftKey(payload.hostId, payload.sessionId, sid),
          payload.initialSideDraft,
        );
      }
    }
  }
  useEffect(() => () => removeWorkspace(localWorkspaceId), [localWorkspaceId]);

  const [workspaceState, updateLocalWorkspace] =
    useWorkspaceState(localWorkspaceId);
  const activeTab =
    workspaceState.tabs.find((t) => t.id === workspaceState.current) ??
    workspaceState.tabs[0] ??
    payload.tab;

  const hostId = activeTab.hostId ?? payload.hostId;
  const [hosts, setHosts] = useState<Host[]>([localHost]);
  const host = useMemo(
    () =>
      hosts.find((item) => item.id === hostId) ?? {
        id: hostId,
        name: payload.hostName || "主机",
        ssh: hostId === "local" ? null : hostId,
        server_path: null,
      },
    [hosts, hostId, payload.hostName],
  );
  const hostName = activeTab.hostName ?? host.name ?? payload.hostName;
  const project = activeTab.project ?? payload.project;
  const sessionId = payload.sessionId;

  const [hello, setHello] = useState<Extract<
    Response,
    { kind: "hello" }
  > | null>(null);
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(true);
  const [hostError, setHostError] = useState("");
  const [opError, setOpError] = useState("");
  const [retrySeq, setRetrySeq] = useState(0);
  const [passwordHost, setPasswordHost] = useState<Host | null>(null);
  const passwordResolverRef = useRef<{
    resolve: (res: Response) => void;
    reject: (err: Error) => void;
  } | null>(null);

  const [parentSession, setParentSession] = useState<Session | undefined>(
    payload.session,
  );
  const [parentEvents, setParentEvents] = useState<Event[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [hasEarlierHistory, setHasEarlierHistory] = useState(false);
  const [earlierHistoryLoading, setEarlierHistoryLoading] = useState(false);
  const earlierCursorRef = useRef<number | null>(null);

  const [canvasViewMode, setCanvasViewMode] = useState<"canvas" | "source">(
    "canvas",
  );
  const [canvasReloadSeq, setCanvasReloadSeq] = useState(0);
  const [renamingSide, setRenamingSide] = useState(false);
  const [docking, setDocking] = useState(false);
  const closingRef = useRef(false);

  useEffect(() => {
    if (!native) return;
    void loadHosts()
      .then(setHosts)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    const onDisconnect = (ev: globalThis.Event) => {
      const failure = (ev as CustomEvent<HostConnectionError>).detail;
      if (failure?.hostId === hostId) {
        setConnected(false);
        setHostError(failure.message);
      }
    };
    window.addEventListener(
      HOST_DISCONNECTED_EVENT,
      onDisconnect as EventListener,
    );
    return () =>
      window.removeEventListener(
        HOST_DISCONNECTED_EVENT,
        onDisconnect as EventListener,
      );
  }, [hostId]);

  useEffect(() => {
    if (!native) {
      setConnecting(false);
      return;
    }
    let disposed = false;
    setConnecting(true);
    setHostError("");
    const force = retrySeq > 0;
    const runConnect = async () => {
      try {
        let res: Response;
        try {
          res = await connect(host, undefined, !force);
        } catch (cause) {
          const raw = cause instanceof Error ? cause.message : String(cause);
          if (host.auth === "password" && raw === "SSH_PASSWORD_REQUIRED") {
            res = await new Promise<Response>((resolve, reject) => {
              passwordResolverRef.current = { resolve, reject };
              setPasswordHost(host);
            });
          } else {
            throw cause;
          }
        }
        if (disposed) return;
        if (res.kind !== "hello") {
          throw new Error(res.kind === "error" ? res.message : "连接失败");
        }
        setHello(res);
        setConnected(true);
        setHostError("");
      } catch (cause) {
        if (!disposed) {
          setConnected(false);
          setHostError(message(cause));
        }
      } finally {
        if (!disposed) setConnecting(false);
      }
    };
    void runConnect();
    return () => {
      disposed = true;
    };
  }, [host, retrySeq]);

  const needsParentEvents =
    Boolean(sessionId) &&
    (activeTab.kind === "sideChat" ||
      activeTab.kind === "taskInfo" ||
      activeTab.kind === "subagents" ||
      activeTab.kind === "diff" ||
      activeTab.kind === "canvas");

  useEffect(() => {
    if (!connected || !sessionId || !needsParentEvents) return;
    let disposed = false;
    let cursor = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    const loadInitial = async () => {
      setHistoryLoading(true);
      try {
        if (hello?.history_window === true) {
          const res = await request(hostId, {
            method: "history",
            session_id: sessionId,
            before: null,
          });
          if (disposed) return;
          if (res.kind === "history") {
            setParentSession(res.session);
            setParentEvents(res.events);
            setHasEarlierHistory(res.has_more);
            earlierCursorRef.current = res.before;
            cursor = res.events.at(-1)?.seq ?? 0;
          }
        } else {
          const res = await request(hostId, {
            method: "poll",
            session_id: sessionId,
            after: 0,
          });
          if (disposed) return;
          if (res.kind === "events") {
            setParentSession(res.session);
            setParentEvents(res.events);
            setHasEarlierHistory(false);
            cursor = res.events.at(-1)?.seq ?? 0;
          }
        }
      } catch (cause) {
        if (!disposed && !(cause instanceof HostConnectionError)) {
          setOpError(message(cause));
        }
      } finally {
        if (!disposed) setHistoryLoading(false);
      }
    };
    const poll = async () => {
      if (disposed || inFlight) return;
      inFlight = true;
      try {
        const res = await request(hostId, {
          method: hello?.incremental_sync === true ? "poll_sync" : "poll",
          session_id: sessionId,
          after: cursor,
        });
        if (disposed) return;
        if (res.kind === "events") {
          setParentSession(res.session);
          if (res.events.length > 0) {
            cursor = Math.max(cursor, res.events.at(-1)?.seq ?? cursor);
            setParentEvents((prev) => appendEvents(prev, res.events));
          }
          const active =
            res.session.status === "running" ||
            res.session.status === "waiting" ||
            Boolean(res.session.agent_session_busy);
          timer = setTimeout(
            () => void poll(),
            res.has_more ? 0 : active ? LIVE_POLL_MS : 3500,
          );
        }
      } catch {
        if (!disposed) {
          timer = setTimeout(() => void poll(), 5000);
        }
      } finally {
        inFlight = false;
      }
    };
    const unsub = subscribeHostEvents((ev) => {
      if (disposed || ev.host_id !== hostId) return;
      if (ev.event.kind === "session_states") {
        const hit =
          ev.event.patches.some((p) => p.id === sessionId) ||
          ev.event.upserts.some((u) => u.session.id === sessionId);
        if (hit && !inFlight) {
          clearTimeout(timer);
          void poll();
        }
      }
    });
    void loadInitial().then(() => {
      if (!disposed) timer = setTimeout(() => void poll(), LIVE_POLL_MS);
    });
    return () => {
      disposed = true;
      unsub();
      clearTimeout(timer);
    };
  }, [
    connected,
    hello?.history_window,
    hello?.incremental_sync,
    hostId,
    needsParentEvents,
    sessionId,
  ]);

  const loadEarlierHistory = useCallback(async () => {
    if (
      !connected ||
      !sessionId ||
      !hasEarlierHistory ||
      earlierCursorRef.current === null ||
      earlierHistoryLoading
    ) {
      return;
    }
    setEarlierHistoryLoading(true);
    try {
      const res = await request(hostId, {
        method: "history",
        session_id: sessionId,
        before: earlierCursorRef.current,
      });
      if (res.kind === "history") {
        earlierCursorRef.current = res.before;
        setHasEarlierHistory(res.has_more);
        setParentEvents((prev) => appendEvents(res.events, prev));
      }
    } catch (cause) {
      setOpError(message(cause));
    } finally {
      setEarlierHistoryLoading(false);
    }
  }, [connected, earlierHistoryLoading, hasEarlierHistory, hostId, sessionId]);

  const needsSubagents =
    activeTab.kind === "subagents" || activeTab.kind === "taskInfo";
  const subagents = useSubagents(
    hostId,
    sessionId,
    connected,
    parentEvents,
    retrySeq,
    needsSubagents,
    hello?.server_id ?? "",
    needsSubagents,
    parentSession,
  );

  const lastTurn = latestTurnChanges(parentEvents);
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

  const tabTitle = computeDetachedTabTitle(activeTab, hostName, project?.path);

  useEffect(() => {
    void updateDetachedWindowMeta({
      title: tabTitle,
      tabId: activeTab.id,
      tab: activeTab,
    }).catch(() => undefined);
  }, [tabTitle, activeTab]);

  // Listen for singleton tab updates and red-X close requests from Rust.
  const closeDetachedTabAndWindow = useCallback(async () => {
    if (closingRef.current) return;
    closingRef.current = true;
    const latestTab = readWorkspace(localWorkspaceId).tabs[0] ?? activeTab;
    try {
      if (latestTab.kind === "terminal" && !latestTab.terminal.exited) {
        await request(latestTab.hostId ?? hostId, {
          method: "close_terminal",
          terminal_id: latestTab.id,
        }).catch(() => undefined);
      } else if (latestTab.kind === "sideChat" && sessionId) {
        await closeSideChat(
          drafts,
          hostId,
          sessionId,
          localWorkspaceId,
          latestTab.id,
        ).catch(() => undefined);
      }
    } finally {
      removeWorkspace(localWorkspaceId);
      await confirmDetachedWindowClose().catch(() => undefined);
    }
  }, [activeTab, drafts, hostId, localWorkspaceId, sessionId]);

  useEffect(() => {
    let disposed = false;
    const unlisteners = [
      subscribeTauriEvent<WorkspaceTab>(
        DETACHED_TAB_UPDATED_EVENT,
        (nextTab) => {
          if (disposed || !nextTab?.id) return;
          updateLocalWorkspace({
            tabs: [nextTab],
            current: nextTab.id,
            visible: true,
          });
        },
      ),
      subscribeTauriEvent(DETACHED_TAB_CLOSE_REQUESTED_EVENT, () => {
        if (!disposed) {
          void closeDetachedTabAndWindow();
        }
      }),
    ];
    return () => {
      disposed = true;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [closeDetachedTabAndWindow, updateLocalWorkspace]);

  const handleDockBack = useCallback(async () => {
    if (docking || closingRef.current) return;
    setDocking(true);
    closingRef.current = true;
    try {
      const latestTab = readWorkspace(localWorkspaceId).tabs[0] ?? activeTab;
      let sideDraft: Draft | undefined;
      if (latestTab.kind === "sideChat" && sessionId) {
        const sid = sideChatId(latestTab.id);
        if (sid) {
          const draft = drafts.get(sideDraftKey(hostId, sessionId, sid));
          if (isDraftNonEmpty(draft)) {
            sideDraft = draft;
          }
        }
      }
      await dockDetachedWindow({
        kind: "tab",
        workspaceId: payload.workspaceId,
        hostId,
        projectId: project?.id,
        sessionId,
        tab: latestTab,
        ...(sideDraft ? { sideDraft } : {}),
      });
    } catch (cause) {
      closingRef.current = false;
      setDocking(false);
      setOpError(message(cause));
    }
  }, [
    activeTab,
    docking,
    drafts,
    hostId,
    localWorkspaceId,
    payload.workspaceId,
    project?.id,
    sessionId,
  ]);

  const forwardOpenFile = useCallback(
    (path: string) => {
      if (activeTab.kind === "files") {
        updateLocalWorkspace((state) => ({
          tabs: state.tabs.map((t) =>
            t.kind === "files"
              ? path.endsWith("/")
                ? { ...t, path: path.replace(/\/+$/, ""), file: "" }
                : {
                    ...t,
                    file: path,
                    ...(isMarkdownFile(path)
                      ? { markdownPreviewRequest: Date.now() }
                      : {}),
                  }
              : t,
          ),
        }));
        return;
      }
      void dispatchDetachedParentAction({
        workspaceId: payload.workspaceId,
        hostId,
        projectId: project?.id,
        sessionId,
        focusParent: true,
        action: { type: "openProjectFile", path },
      }).catch((cause) => setOpError(message(cause)));
    },
    [
      activeTab.kind,
      hostId,
      payload.workspaceId,
      project?.id,
      sessionId,
      updateLocalWorkspace,
    ],
  );

  const forwardHtmlPreview = useCallback(
    (target: HtmlPreviewRequest) => {
      void dispatchDetachedParentAction({
        workspaceId: payload.workspaceId,
        hostId,
        projectId: project?.id,
        sessionId,
        focusParent: true,
        action: {
          type: "openHtmlPreview",
          path: target.path,
          source: target.source,
        },
      }).catch((cause) => setOpError(message(cause)));
    },
    [hostId, payload.workspaceId, project?.id, sessionId],
  );

  const statusNotices: StatusNotice[] = [];
  if (hostError) {
    statusNotices.push({
      id: `connection:${hostId}`,
      level: "error",
      title: `${hostName} 暂时无法连接`,
      detail: hostError,
      action: {
        label: "重新连接",
        run: () => setRetrySeq((v) => v + 1),
      },
    });
  } else if (connecting) {
    statusNotices.push({
      id: `connection:${hostId}`,
      level: "info",
      title: `${hostName} 正在连接`,
      detail: "连接完成后会自动加载此标签内容。",
    });
  }
  if (opError) {
    statusNotices.push({
      id: `detached-tab:${windowLabel}`,
      level: "error",
      title: "操作未完成",
      detail: opError,
      action: { label: "知道了", run: () => setOpError("") },
    });
  }
  useStatusNotices(statusNotices);

  const supportsSide =
    !!parentSession &&
    hello?.side_chat_controls === true &&
    supportsSideChatAgent(parentSession.agent) &&
    (parentSession.agent !== "claude" || hello?.claude_side_chat === true);
  const canOpenSide =
    supportsSide &&
    !!parentSession?.native_id &&
    !parentSession.archived &&
    connected;

  const activeCanvasBrowserPath = (() => {
    if (activeTab.kind !== "canvas" || activeTab.source.type !== "file")
      return null;
    if (!isPrototypeHtmlFile(activeTab.source.path)) return null;
    if (hostId !== "local" || !project?.path) return null;
    return `${project.path.replace(/\/$/, "")}/${activeTab.source.path.replace(/^\.\//, "").replace(/^\//, "")}`;
  })();

  const Icon = TAB_ICONS[activeTab.kind];
  const contextSubtitle = [project?.name, parentSession?.title]
    .filter(Boolean)
    .join(" / ");

  return (
    <LinkHandling workspaceId={localWorkspaceId}>
      <div className="app sidebar-collapsed detached-window detached-tab-window">
        <StageIsland>
          <div className="detached-tab-stage">
            <Topbar className="topbar detached-tab-topbar">
              <div className="topbar-project">
                <div className="topbar-controls">
                  <StatusCenter />
                </div>
                <span className="titlebar-divider" aria-hidden="true" />
                <div className="topbar-title detached-tab-heading">
                  {activeTab.kind === "browser" ? (
                    <SiteIcon url={activeTab.url} />
                  ) : (
                    <Icon size={15.5} />
                  )}
                  <strong>{tabTitle}</strong>
                  {contextSubtitle && (
                    <>
                      <span className="topbar-slash">·</span>
                      <span className="detached-tab-context">
                        {contextSubtitle}
                      </span>
                    </>
                  )}
                </div>
              </div>
              <div className="topbar-actions">
                {activeTab.kind === "canvas" && (
                  <>
                    {activeCanvasBrowserPath && (
                      <IconButton
                        size="sm"
                        label="在浏览器中打开"
                        title="在系统默认浏览器中打开此 HTML 文件"
                        onClick={() => {
                          void invoke("open_path", {
                            path: activeCanvasBrowserPath,
                          }).catch((cause) => setOpError(message(cause)));
                        }}
                      >
                        <Globe2 size={15} />
                      </IconButton>
                    )}
                    <IconButton
                      size="sm"
                      active={canvasViewMode === "source"}
                      label={
                        canvasViewMode === "source"
                          ? "返回画布预览"
                          : "查看源码"
                      }
                      title={
                        canvasViewMode === "source"
                          ? "返回画布预览"
                          : "查看源码"
                      }
                      onClick={() =>
                        setCanvasViewMode((prev) =>
                          prev === "source" ? "canvas" : "source",
                        )
                      }
                    >
                      {canvasViewMode === "source" ? (
                        <Eye size={15} />
                      ) : (
                        <Code2 size={15} />
                      )}
                    </IconButton>
                    <IconButton
                      size="sm"
                      label="刷新画布"
                      title="刷新画布"
                      onClick={() => setCanvasReloadSeq((v) => v + 1)}
                    >
                      <RotateCw size={14.5} />
                    </IconButton>
                    <span className="titlebar-divider" aria-hidden="true" />
                  </>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  className="detached-dock-btn"
                  leading={<SquareArrowDownLeft size={14.5} />}
                  disabled={docking}
                  title="移回主窗口右侧工作区"
                  onClick={() => void handleDockBack()}
                >
                  移回主窗口
                </Button>
              </div>
            </Topbar>

            {renamingSide && activeTab.kind === "sideChat" && (
              <SideChatRenameDialog
                open
                initialTitle={activeTab.title?.trim() ?? ""}
                onClose={() => setRenamingSide(false)}
                onSave={async (nextTitle) => {
                  const targetSideId = sideChatId(activeTab.id);
                  if (!targetSideId) throw new Error("任务分支 ID 无效");
                  if (activeTab.draft) {
                    setSideChatTitle(
                      localWorkspaceId,
                      targetSideId,
                      nextTitle,
                      true,
                    );
                    return;
                  }
                  const response = await request(hostId, {
                    method: "rename_session",
                    session_id: targetSideId,
                    title: nextTitle,
                  });
                  if (
                    response.kind !== "session" ||
                    response.session.id !== targetSideId
                  ) {
                    throw new Error("无法修改任务分支标题");
                  }
                  setSideChatTitle(
                    localWorkspaceId,
                    targetSideId,
                    response.session.title,
                    true,
                  );
                  if (sessionId) {
                    publishSideChatSession(hostId, sessionId, response.session);
                  }
                }}
              />
            )}

            <section className="workspace-pane detached-tab-pane">
              {["files", "diff", "turnChanges"].includes(activeTab.kind) &&
              !project ? (
                <div className="workspace-empty">
                  未关联项目，无法显示此标签。
                </div>
              ) : activeTab.kind === "sideChat" ? (
                <SideChatPaneShell
                  hostId={hostId}
                  parentId={sessionId}
                  currentId={sideChatId(activeTab.id)}
                  title={tabTitle}
                  draft={activeTab.draft}
                  active={!passwordHost}
                  canManage={Boolean(canOpenSide && sessionId)}
                  busy={docking}
                  connected={connected}
                  onRename={() => setRenamingSide(true)}
                  onOpenHistory={(id, nextTitle, customTitle) => {
                    updateLocalWorkspace({
                      tabs: [
                        {
                          id: `sideChat:${id}`,
                          kind: "sideChat",
                          draft: false,
                          ...(nextTitle ? { title: nextTitle } : {}),
                          ...(customTitle ? { customTitle: true } : {}),
                        },
                      ],
                      current: `sideChat:${id}`,
                    });
                    openSideChatTab(
                      localWorkspaceId,
                      id,
                      false,
                      nextTitle,
                      customTitle,
                    );
                  }}
                >
                  {parentSession && sideChatId(activeTab.id) ? (
                    <SideChat
                      key={JSON.stringify([
                        hostId,
                        parentSession.id,
                        activeTab.id,
                      ])}
                      parent={parentSession}
                      parentEvents={parentEvents}
                      sideId={sideChatId(activeTab.id)!}
                      workspaceId={localWorkspaceId}
                      isDraft={activeTab.draft}
                      hostId={hostId}
                      serverId={hello?.server_id}
                      projectPath={project?.path}
                      openFile={forwardOpenFile}
                      openHtmlPreview={forwardHtmlPreview}
                      drafts={drafts}
                      active={!passwordHost && !docking}
                      connected={connected}
                      supported={supportsSide}
                      supportsInheritPermission={
                        hello?.side_chat_inherit_permission === true
                      }
                      addToMainChat={
                        !parentSession.archived
                          ? (quote) => {
                              void dispatchDetachedParentAction({
                                workspaceId: payload.workspaceId,
                                hostId,
                                projectId: project?.id,
                                sessionId: parentSession.id,
                                focusParent: true,
                                action: { type: "quoteToMain", quote },
                              }).catch((cause) => setOpError(message(cause)));
                            }
                          : undefined
                      }
                    />
                  ) : (
                    <div className="workspace-empty">正在加载主任务上下文…</div>
                  )}
                </SideChatPaneShell>
              ) : activeTab.kind === "taskInfo" ? (
                <TaskInfo
                  workspaceId={payload.workspaceId}
                  active={!passwordHost}
                  running={
                    parentSession?.status === "running" ||
                    parentSession?.status === "waiting"
                  }
                  hostId={hostId}
                  project={project}
                  sessionId={sessionId}
                  connected={connected}
                  events={parentEvents}
                  subagents={subagents}
                  historyLoading={historyLoading}
                  hasEarlierHistory={hasEarlierHistory}
                  earlierHistoryLoading={earlierHistoryLoading}
                  loadEarlierHistory={loadEarlierHistory}
                />
              ) : activeTab.kind === "browser" ? (
                <BrowserPane
                  workspaceId={localWorkspaceId}
                  tab={activeTab}
                  active={!passwordHost}
                />
              ) : activeTab.kind === "htmlPreview" ? (
                <HtmlPreviewPane
                  hostId={hostId}
                  project={project}
                  tab={activeTab}
                  active={
                    !passwordHost && (activeTab.source === "local" || connected)
                  }
                  onOpenInCanvas={
                    activeTab.source === "project" && project
                      ? () => {
                          void dispatchDetachedParentAction({
                            workspaceId: payload.workspaceId,
                            hostId,
                            projectId: project.id,
                            sessionId,
                            focusParent: true,
                            action: {
                              type: "openDesignCanvas",
                              title: formatDesignTitleFromPath(activeTab.path),
                              path: activeTab.path,
                            },
                          }).catch((cause) => setOpError(message(cause)));
                        }
                      : undefined
                  }
                />
              ) : activeTab.kind === "canvas" ? (
                <DesignCanvasPane
                  hostId={hostId}
                  project={project}
                  tab={activeTab}
                  active={!passwordHost}
                  connected={connected}
                  events={parentEvents}
                  lastTurnVersion={lastTurnVersion}
                  contextMismatch={false}
                  viewMode={canvasViewMode}
                  reloadTrigger={canvasReloadSeq}
                  onTitleResolved={(resolved) =>
                    setDesignCanvasTitle(
                      localWorkspaceId,
                      activeTab.id,
                      resolved,
                    )
                  }
                  onOpenFile={forwardOpenFile}
                  onDispatchTask={
                    !parentSession?.archived
                      ? (task: string | CanvasTaskPayload) => {
                          void dispatchDetachedParentAction({
                            workspaceId: payload.workspaceId,
                            hostId,
                            projectId: project?.id,
                            sessionId,
                            focusParent: true,
                            action: { type: "stageCanvasTask", task },
                          }).catch((cause) => setOpError(message(cause)));
                        }
                      : undefined
                  }
                />
              ) : activeTab.kind === "terminal" ? (
                <TerminalPane
                  hostId={hostId}
                  terminal={activeTab.terminal}
                  active={!passwordHost && !docking}
                  connected={connected}
                  onExited={() => void closeDetachedTabAndWindow()}
                  onTerminalChange={(nextTerminal: TerminalInfo) => {
                    const cleanNext = normalizeTerminalPath(nextTerminal.cwd);
                    if (cleanNext) {
                      recordTerminalDirectory(
                        hostId,
                        nextTerminal.project_id,
                        cleanNext,
                      );
                    }
                    updateLocalWorkspace((state) => ({
                      tabs: state.tabs.map((item) =>
                        item.kind === "terminal" && item.id === activeTab.id
                          ? { ...item, terminal: nextTerminal }
                          : item,
                      ),
                    }));
                  }}
                />
              ) : activeTab.kind === "artifact" ? (
                project ? (
                  <SourcePreview
                    hostId={hostId}
                    projectId={project.id}
                    projectPath={project.path}
                    sessionId={activeTab.sessionId ?? sessionId}
                    source={{
                      path: activeTab.path,
                      name: activeTab.name,
                      directory: activeTab.directory,
                    }}
                    active={!passwordHost && connected}
                    open={(file) =>
                      openArtifact(localWorkspaceId, file, {
                        hostId,
                        project,
                        sessionId: activeTab.sessionId ?? sessionId,
                      })
                    }
                  />
                ) : (
                  <div className="workspace-empty">
                    未关联项目，无法查看文件产物。
                  </div>
                )
              ) : activeTab.kind === "turnChanges" ? (
                <TaskChangesView
                  hostId={hostId}
                  project={project!}
                  sessionId={activeTab.sessionId}
                  requestId={activeTab.requestId}
                  initialPath={activeTab.file}
                  active={!passwordHost && connected}
                />
              ) : activeTab.kind === "diff" ? (
                <ChangesView
                  key={activeTab.requestId ?? "git"}
                  requestId={activeTab.requestId}
                  snapshotAt={activeTab.snapshotAt}
                  initialPath={activeTab.file}
                  sessionId={activeTab.snapshotSessionId ?? sessionId}
                  lastTurnVersion={lastTurnVersion}
                  hostId={hostId}
                  project={project!}
                  active={!passwordHost && connected}
                />
              ) : activeTab.kind === "subagents" ? (
                <SubagentsPanel
                  taskId={activeTab.taskId}
                  hostId={hostId}
                  sessionId={sessionId}
                  projectId={project?.id}
                  projectPath={project?.path}
                  parentEvents={parentEvents}
                  openFile={forwardOpenFile}
                  openHtmlPreview={forwardHtmlPreview}
                  connected={connected}
                  active={!passwordHost && connected}
                  onOpen={(task) =>
                    updateLocalWorkspace((state) => ({
                      tabs: state.tabs.map((item) =>
                        item.kind === "subagents"
                          ? { ...item, taskId: task.id }
                          : item,
                      ),
                    }))
                  }
                  state={subagents}
                />
              ) : (
                <WorkspaceFiles
                  hostId={hostId}
                  project={project!}
                  tab={activeTab.kind}
                  reference={activeTab.reference}
                  sessionId={activeTab.sessionId ?? sessionId}
                  path={activeTab.path ?? ""}
                  file={activeTab.file ?? ""}
                  openInDesignCanvas={(filePath) => {
                    void dispatchDetachedParentAction({
                      workspaceId: payload.workspaceId,
                      hostId,
                      projectId: project?.id,
                      sessionId,
                      focusParent: true,
                      action: {
                        type: "openDesignCanvas",
                        title: formatDesignTitleFromPath(filePath),
                        path: filePath,
                      },
                    }).catch((cause) => setOpError(message(cause)));
                  }}
                  markdownPreviewRequest={activeTab.markdownPreviewRequest}
                  clearMarkdownPreviewRequest={() =>
                    updateLocalWorkspace((state) => ({
                      tabs: state.tabs.map((t) => {
                        if (
                          t.id !== activeTab.id ||
                          t.kind !== "files" ||
                          t.markdownPreviewRequest === undefined
                        ) {
                          return t;
                        }
                        const { markdownPreviewRequest: _, ...clean } = t;
                        return clean;
                      }),
                    }))
                  }
                  navigate={(value) =>
                    updateLocalWorkspace((state) => ({
                      tabs: state.tabs.map((t) => {
                        if (t.id !== activeTab.id) return t;
                        if (t.kind !== "files") return { ...t, ...value };
                        const { markdownPreviewRequest: _, ...clean } = t;
                        return { ...clean, ...value };
                      }),
                    }))
                  }
                  openHtmlPreview={forwardHtmlPreview}
                  active={!passwordHost && connected}
                />
              )}
            </section>
          </div>
        </StageIsland>
      </div>
      {passwordHost && (
        <SshPasswordDialog
          key={passwordHost.id}
          host={passwordHost}
          submit={async (password) => {
            const res = await connect(passwordHost, password, false);
            if (res.kind !== "hello") {
              throw new Error(res.kind === "error" ? res.message : "连接失败");
            }
            const resolver = passwordResolverRef.current;
            passwordResolverRef.current = null;
            setPasswordHost(null);
            resolver?.resolve(res);
          }}
          cancel={() => {
            const resolver = passwordResolverRef.current;
            passwordResolverRef.current = null;
            setPasswordHost(null);
            resolver?.reject(new Error("已取消 SSH 密码输入"));
          }}
        />
      )}
    </LinkHandling>
  );
}
