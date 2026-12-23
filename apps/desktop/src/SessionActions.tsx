import { copyText } from "./clipboard";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  Bot,
  Check,
  ArrowLeft,
  ChevronRight,
  Clock,
  Copy,
  Eye,
  Pencil,
  Pin,
  PinOff,
  RotateCw,
  Square,
  SquareArrowDownLeft,
  SquareArrowOutUpRight,
  Trash2,
  X,
} from "lucide-react";
import { message, native, request } from "./api";
import {
  confirmDetachedWindowClose,
  findDetachedTaskWindow,
  focusDetachedWindow,
  useDetachedWindows,
} from "./detachedWindows";
import type { AssistantsState } from "./useAssistants";
import type { Workbench } from "./useWorkbench";
import type { HostedSession } from "./sessionNavigation";
import {
  conversationMarkdown,
  hasActiveSideChat,
  isGeneralManagedWorkspaceSession,
  loadConversation,
} from "./sessionNavigation";
import {
  parseBlockingSideChatSessionId,
  requestSideWriteConfirmation,
} from "./sideWritePrompts";
import {
  agentSessionLabels,
  type AgentSessionState,
} from "./agentSessionState";
import { ReadingWidthPicker } from "./ReadingWidthPicker";
import {
  Button,
  Dialog,
  Field,
  MenuRow,
  MenuSeparator,
  NoticeBanner,
  Popover,
  TextArea,
  TextInput,
} from "./ui";

export function SessionActions({
  session,
  agentState,
  point,
  align = "start",
  trigger,
  showReadingWidth = false,
  isDetachedTaskWindow = false,
  onDetachTask,
  onDockTaskBack,
  close,
  state,
  assistants,
  onCreateSchedule,
  onOpenAssistant,
}: {
  session: HostedSession;
  agentState: AgentSessionState;
  point: { x: number; y: number };
  align?: "start" | "end";
  trigger?: HTMLElement | null;
  showReadingWidth?: boolean;
  isDetachedTaskWindow?: boolean;
  onDetachTask?: () => void;
  onDockTaskBack?: () => void;
  close: () => void;
  state: Workbench;
  assistants?: AssistantsState;
  onCreateSchedule?: (session: HostedSession) => void;
  onOpenAssistant?: (hostId: string, assistantId: string) => void;
}) {
  const detachedWindows = useDetachedWindows();
  const detachedTaskWin = findDetachedTaskWindow(
    detachedWindows,
    session.hostId,
    session.id,
  );
  const [view, setView] = useState<
    | "menu"
    | "rename"
    | "copy"
    | "adopt"
    | "transcript"
    | "confirm-close"
    | "confirm-delete"
  >("menu");
  const [title, setTitle] = useState(session.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [markdown, setMarkdown] = useState("");
  const [copied, setCopied] = useState(false);
  const [closeId, setCloseId] = useState<string>();
  const opener = useRef(document.activeElement as HTMLElement | null);
  const triggerRef = useRef<HTMLElement | null>(trigger ?? null);
  triggerRef.current = trigger ?? null;

  useEffect(
    () => () => {
      if (opener.current?.isConnected) opener.current.focus();
    },
    [],
  );

  const hostAssistants = assistants?.assistantsByHost[session.hostId] ?? [];
  const menuView = view === "menu" || view === "copy" || view === "adopt";
  const active = ["running", "waiting"].includes(session.status);
  const hostConnected =
    (session.hostId !== state.hostId || state.connected !== false) &&
    (!state.hostConnectionStatus ||
      state.hostConnectionStatus(session.hostId) === "connected");
  const sideActive = hasActiveSideChat(session, hostConnected);
  const canClose =
    agentState === "open" ||
    (hostConnected &&
      Boolean(session.agent_close_pending) &&
      session.agent_session_open === true);
  const previousView = useRef(view);

  useLayoutEffect(() => {
    if (view === "menu" && previousView.current === "copy") {
      document
        .querySelector<HTMLButtonElement>(".session-context-menu [data-copy]")
        ?.focus();
    } else if (view === "copy" && previousView.current === "menu") {
      document
        .querySelector<HTMLButtonElement>(
          ".session-context-menu button:not(:disabled)",
        )
        ?.focus();
    }
    previousView.current = view;
  }, [view]);

  async function perform(action: () => Promise<unknown>, dismiss = true) {
    setBusy(true);
    setError("");
    try {
      await action();
      if (dismiss) close();
    } catch (e) {
      const detail = message(e);
      const blockingSideId = parseBlockingSideChatSessionId(detail);
      if (blockingSideId) {
        requestSideWriteConfirmation(session.hostId, blockingSideId);
      }
      setError(detail);
    } finally {
      setBusy(false);
    }
  }

  async function inspectBlockingSideChat(sideId: string) {
    if (typeof state.openSideChatSession !== "function" || busy) return;
    setBusy(true);
    try {
      requestSideWriteConfirmation(session.hostId, sideId);
      await state.openSideChatSession(session.hostId, sideId);
      close();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  const run = (action: Parameters<Workbench["sessionAction"]>[1]) =>
    void perform(() => state.sessionAction(session.hostId, action));
  const id = session.id;

  async function copy(text: string) {
    await copyText(text);
    setCopied(true);
  }

  if (menuView) {
    return (
      <Popover
        open
        anchorPoint={point}
        anchorRef={triggerRef}
        align={align}
        minWidth={204}
        role="menu"
        label={`${session.title} 会话操作`}
        className="session-context-menu"
        restoreFocusOnEscape={false}
        onContextMenu={(e) => e.preventDefault()}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" && view === "copy") {
            e.preventDefault();
            e.stopPropagation();
            setView("menu");
          } else if (
            e.key === "ArrowRight" &&
            (document.activeElement as HTMLElement)?.dataset.copy === "true"
          ) {
            e.preventDefault();
            e.stopPropagation();
            setView("copy");
          }
        }}
        onClose={(fromEscape) => {
          if (busy) return;
          if (fromEscape && (view === "copy" || view === "adopt")) {
            setView("menu");
            return;
          }
          close();
        }}
      >
        {view === "adopt" ? (
          <>
            <MenuRow
              role="menuitem"
              disabled={busy}
              leading={<ArrowLeft size={15} />}
              onClick={() => setView("menu")}
            >
              返回
            </MenuRow>
            <MenuSeparator />
            {hostAssistants.map((asst) => (
              <MenuRow
                key={asst.id}
                role="menuitem"
                disabled={busy}
                leading={<Bot size={15} />}
                onClick={() =>
                  void perform(async () => {
                    if (!assistants) return;
                    await assistants.adoptSession(
                      session.hostId,
                      asst.id,
                      session.id,
                      session.title,
                    );
                    onOpenAssistant?.(session.hostId, asst.id);
                  })
                }
              >
                {asst.name}
              </MenuRow>
            ))}
          </>
        ) : view === "copy" ? (
          <>
            <MenuRow
              role="menuitem"
              disabled={busy}
              leading={<ArrowLeft size={15} />}
              onClick={() => setView("menu")}
            >
              返回
            </MenuRow>
            <MenuSeparator />
            <MenuRow
              role="menuitem"
              disabled={busy}
              leading={<Copy size={15} />}
              onClick={() => void perform(() => copy(session.title))}
            >
              复制标题
            </MenuRow>
            <MenuRow
              role="menuitem"
              disabled={busy}
              leading={<Copy size={15} />}
              onClick={() => void perform(() => copy(id))}
            >
              复制会话 ID
            </MenuRow>
            <MenuRow
              role="menuitem"
              disabled={busy}
              leading={<Copy size={15} />}
              onClick={() =>
                void perform(async () => {
                  const events = await loadConversation((after) =>
                    request(session.hostId, {
                      method: "poll",
                      session_id: id,
                      after,
                    }),
                  );
                  setMarkdown(conversationMarkdown(session.title, events));
                  setView("transcript");
                }, false)
              }
            >
              {busy ? "读取完整对话…" : "对话 Markdown…"}
            </MenuRow>
          </>
        ) : (
          <>
            {showReadingWidth && (
              <>
                <ReadingWidthPicker />
                <MenuSeparator />
              </>
            )}
            {isDetachedTaskWindow && onDockTaskBack ? (
              <>
                <MenuRow
                  role="menuitem"
                  disabled={busy}
                  leading={<SquareArrowDownLeft size={15} />}
                  onClick={() => {
                    close();
                    onDockTaskBack();
                  }}
                >
                  移回主窗口
                </MenuRow>
                <MenuSeparator />
              </>
            ) : detachedTaskWin ? (
              <>
                <MenuRow
                  role="menuitem"
                  disabled={busy || !native}
                  leading={<SquareArrowOutUpRight size={15} />}
                  onClick={() =>
                    void perform(() =>
                      focusDetachedWindow(detachedTaskWin.label),
                    )
                  }
                >
                  聚焦独立窗口
                </MenuRow>
                <MenuSeparator />
              </>
            ) : onDetachTask && !session.archived ? (
              <>
                <MenuRow
                  role="menuitem"
                  disabled={busy || !native}
                  leading={<SquareArrowOutUpRight size={15} />}
                  onClick={() => {
                    close();
                    onDetachTask();
                  }}
                >
                  拆分为独立窗口
                </MenuRow>
                <MenuSeparator />
              </>
            ) : null}
            <MenuRow
              role="menuitem"
              disabled={busy}
              leading={<Pencil size={15} />}
              onClick={() => setView("rename")}
            >
              重命名
            </MenuRow>
            <MenuRow
              role="menuitem"
              disabled={busy || session.archived}
              leading={
                session.pinned_at === null ? (
                  <Pin size={15} />
                ) : (
                  <PinOff size={15} />
                )
              }
              onClick={() =>
                run({
                  method: "pin_session",
                  session_id: id,
                  pinned: session.pinned_at === null,
                })
              }
            >
              {session.pinned_at === null ? "置顶" : "取消置顶"}
            </MenuRow>
            <MenuRow
              role="menuitem"
              disabled={busy}
              leading={<Eye size={15} />}
              onClick={() =>
                run({
                  method: "mark_session_unread",
                  session_id: id,
                  unread: !session.unread,
                })
              }
            >
              {session.unread ? "标记为已读" : "标记为未读"}
            </MenuRow>
            {onCreateSchedule &&
              !session.archived &&
              state.hostSupportsSchedules?.(session.hostId) && (
                <MenuRow
                  role="menuitem"
                  disabled={busy}
                  leading={<Clock size={15} />}
                  onClick={() => {
                    close();
                    onCreateSchedule(session);
                  }}
                >
                  设为定时任务…
                </MenuRow>
              )}
            {hostAssistants.length > 0 &&
              !session.archived &&
              !session.assistant_id &&
              session.workspace_kind !== "assistant" && (
                <MenuRow
                  role="menuitem"
                  disabled={busy}
                  leading={<Bot size={15} />}
                  trailing={<ChevronRight size={13.5} />}
                  onClick={() => setView("adopt")}
                >
                  交由助理托管…
                </MenuRow>
              )}
            <MenuSeparator />
            <MenuRow
              role="menuitem"
              disabled={busy}
              data-copy="true"
              leading={<Copy size={15} />}
              trailing={<ChevronRight size={13.5} />}
              onClick={() => setView("copy")}
            >
              复制…
            </MenuRow>
            <MenuSeparator />
            {session.agent_close_pending && (
              <MenuRow
                role="menuitem"
                disabled={busy || active || session.agent_session_open === true}
                title={
                  session.agent_session_open === true
                    ? "请先关闭当前对话，再核对历史关闭状态"
                    : undefined
                }
                leading={<Check size={15} />}
                onClick={() => {
                  setCloseId(session.agent_close_pending);
                  setView("confirm-close");
                }}
              >
                核对原生会话关闭
              </MenuRow>
            )}
            {active && (
              <MenuRow
                role="menuitem"
                disabled={busy}
                leading={<Square size={15} />}
                onClick={() => run({ method: "cancel", session_id: id })}
              >
                停止任务
              </MenuRow>
            )}
            {agentState === "error" &&
              !session.archived &&
              !session.agent_close_pending &&
              hostConnected && (
                <MenuRow
                  role="menuitem"
                  disabled={busy}
                  leading={<RotateCw size={15} />}
                  onClick={() => {
                    state.reopenAgentSession(session);
                    close();
                  }}
                >
                  重新打开
                </MenuRow>
              )}
            <MenuRow
              role="menuitem"
              disabled={busy || !canClose}
              leading={<X size={15} />}
              title={
                canClose
                  ? "关闭对话，保留历史"
                  : agentState === "closed"
                    ? "此对话尚未打开"
                    : agentSessionLabels[agentState]
              }
              onClick={() =>
                canClose &&
                run({ method: "close_agent_session", session_id: id })
              }
            >
              关闭
            </MenuRow>
            <MenuRow
              role="menuitem"
              disabled={busy || active || sideActive}
              leading={
                session.archived ? (
                  <ArchiveRestore size={15} />
                ) : (
                  <Archive size={15} />
                )
              }
              title={
                active
                  ? "请先停止任务，再归档"
                  : sideActive
                    ? "任务分支仍在执行，请等待完成或停止后再归档"
                    : undefined
              }
              onClick={() =>
                run({
                  method: "archive_session",
                  session_id: id,
                  archived: !session.archived,
                })
              }
            >
              {session.archived ? "取消归档" : "归档"}
            </MenuRow>
            <MenuRow
              role="menuitem"
              danger
              disabled={
                busy ||
                active ||
                sideActive ||
                Boolean(session.agent_close_pending)
              }
              leading={<Trash2 size={15} />}
              title={
                active
                  ? "请先停止任务，再删除"
                  : sideActive
                    ? "任务分支仍在执行，请等待完成或停止后再删除"
                    : session.agent_close_pending
                      ? "请先核对原生会话关闭状态，再删除"
                      : "永久删除该任务及全部对话记录，不可恢复"
              }
              onClick={() => {
                setError("");
                setView("confirm-delete");
              }}
            >
              删除…
            </MenuRow>
          </>
        )}
        {error && <NoticeBanner tone="danger">{error}</NoticeBanner>}
      </Popover>
    );
  }

  const dialogTitle =
    view === "rename"
      ? "重命名会话"
      : view === "confirm-close"
        ? "核对原生会话关闭"
        : view === "confirm-delete"
          ? "永久删除任务"
          : "复制对话";
  const isGeneralWorkspace = isGeneralManagedWorkspaceSession(session);
  const blockingSideId =
    view === "confirm-delete" ? parseBlockingSideChatSessionId(error) : null;

  return (
    <Dialog
      open
      size={view === "transcript" ? "lg" : "sm"}
      ariaLabel={dialogTitle}
      title={dialogTitle}
      busy={busy}
      onClose={close}
      footer={
        view === "rename" ? (
          <>
            <Button variant="subtle" size="md" disabled={busy} onClick={close}>
              取消
            </Button>
            <Button
              type="submit"
              form="rename-session-form"
              variant="primary"
              size="md"
              busy={busy}
              disabled={busy || !title.trim()}
            >
              {busy ? "保存中…" : "保存"}
            </Button>
          </>
        ) : view === "confirm-close" ? (
          <>
            <Button variant="subtle" size="md" disabled={busy} onClick={close}>
              取消
            </Button>
            <Button
              variant="primary"
              size="md"
              busy={busy}
              disabled={
                busy || !closeId || closeId !== session.agent_close_pending
              }
              onClick={() =>
                closeId &&
                run({
                  method: "confirm_agent_closed",
                  session_id: id,
                  close_id: closeId,
                })
              }
            >
              我已核对，确认关闭
            </Button>
          </>
        ) : view === "confirm-delete" ? (
          <>
            <Button variant="subtle" size="md" disabled={busy} onClick={close}>
              取消
            </Button>
            <Button
              variant="danger"
              size="md"
              busy={busy}
              disabled={
                busy ||
                active ||
                sideActive ||
                Boolean(session.agent_close_pending)
              }
              onClick={() =>
                void perform(async () => {
                  await state.sessionAction(session.hostId, {
                    method: "delete_session",
                    session_id: id,
                  });
                  if (isDetachedTaskWindow) {
                    void confirmDetachedWindowClose();
                  }
                })
              }
            >
              {busy ? "删除中…" : "永久删除"}
            </Button>
          </>
        ) : (
          <Button
            variant="primary"
            size="md"
            disabled={busy}
            leading={copied ? <Check size={15} /> : <Copy size={15} />}
            onClick={() => void perform(() => copy(markdown), false)}
          >
            {copied ? "已复制" : "复制"}
          </Button>
        )
      }
    >
      {view === "rename" ? (
        <form
          id="rename-session-form"
          onSubmit={(e) => {
            e.preventDefault();
            run({ method: "rename_session", session_id: id, title });
          }}
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "var(--space-3)",
          }}
        >
          <Field label="会话名称" htmlFor="rename-session-input">
            <TextInput
              id="rename-session-input"
              autoFocus
              required
              maxLength={100}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              disabled={busy}
            />
          </Field>
          {error && <NoticeBanner tone="danger">{error}</NoticeBanner>}
        </form>
      ) : view === "confirm-close" ? (
        <>
          <p className="ui-field-hint" style={{ margin: 0 }}>
            请先在执行主机上确认原生进程和后台任务已停止，再继续会话。
          </p>
          {error && <NoticeBanner tone="danger">{error}</NoticeBanner>}
        </>
      ) : view === "confirm-delete" ? (
        <>
          <p className="ui-field-hint" style={{ margin: 0 }}>
            将永久物理删除「{session.title}
            」及其全部对话历史、任务分支和变更快照
            {isGeneralWorkspace ? "，以及该通用对话的独立工作区目录" : ""}
            。此操作不可恢复；如需以后找回，请改用「归档」。
          </p>
          {error && (
            <NoticeBanner
              tone="danger"
              action={
                blockingSideId &&
                typeof state.openSideChatSession === "function" ? (
                  <Button
                    size="xs"
                    variant="subtle"
                    disabled={busy}
                    onClick={() => void inspectBlockingSideChat(blockingSideId)}
                  >
                    核对任务分支
                  </Button>
                ) : undefined
              }
            >
              {error}
            </NoticeBanner>
          )}
        </>
      ) : (
        <>
          <p className="ui-field-hint" style={{ margin: 0 }}>
            复制截至读取时的用户和助手消息，保留 Markdown
            格式，不包含工具原始输出。
          </p>
          <TextArea
            className="copy-transcript"
            aria-label="对话 Markdown"
            monospace
            rows={10}
            readOnly
            value={markdown}
          />
          {error && <NoticeBanner tone="danger">{error}</NoticeBanner>}
        </>
      )}
    </Dialog>
  );
}
