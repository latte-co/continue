import { useEffect, useState } from "react";
import { Archive, Folder, Trash2 } from "lucide-react";
import { message, request } from "./api";
import { isGeneralManagedWorkspaceSession } from "./sessionNavigation";
import {
  SideChatRecoveryDialog,
  type StandaloneSideChatTarget,
} from "./SideChatRecoveryDialog";
import {
  parseBlockingSideChatSessionId,
  requestSideWriteConfirmation,
} from "./sideWritePrompts";
import { SettingsPane } from "./SettingsPane";
import type { Session } from "./protocol";
import type { Workbench } from "./useWorkbench";
import {
  Button,
  CardList,
  Dialog,
  EmptyState,
  FilterBar,
  ItemRow,
  NoticeBanner,
  SearchInput,
  Section,
  SectionHeader,
  Select,
} from "./ui";

export function ArchivedChats({
  state,
  active,
  onBusy,
  onClose,
  closeDisabled = false,
}: {
  state: Workbench;
  active: boolean;
  onBusy: (busy: boolean) => void;
  onClose?: () => void;
  closeDisabled?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("");
  const [records, setRecords] = useState<Record<string, Session[]>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [pendingDelete, setPendingDelete] = useState<{
    hostId: string;
    session: Session;
  } | null>(null);
  const [reviewingSideChat, setReviewingSideChat] =
    useState<StandaloneSideChatTarget | null>(null);
  const targets = JSON.stringify(
    state.projects.map((p) => ({ hostId: p.hostId, id: p.id })),
  );
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    setLoading(true);
    setRecords({});
    setErrors({});
    void (async () => {
      for (const p of JSON.parse(targets) as { hostId: string; id: string }[]) {
        if (disposed) return;
        const key = `${p.hostId}:${p.id}`;
        try {
          const result = await request(p.hostId, {
            method: "sessions",
            project_id: p.id,
          });
          if (result.kind !== "sessions") throw new Error("无法加载聊天");
          if (!disposed)
            setRecords((old) => ({
              ...old,
              [key]: result.sessions.filter((s) => s.archived),
            }));
        } catch (e) {
          if (!disposed) setErrors((old) => ({ ...old, [key]: message(e) }));
        }
      }
      if (!disposed) setLoading(false);
    })();
    return () => {
      disposed = true;
    };
  }, [active, targets, revision]);

  async function restore(hostId: string, session: Session) {
    setBusy(true);
    onBusy(true);
    setError("");
    try {
      await state.sessionAction(hostId, {
        method: "archive_session",
        session_id: session.id,
        archived: false,
      });
      const key = `${hostId}:${session.project_id}`;
      setRecords((old) => ({
        ...old,
        [key]: (old[key] ?? []).filter((s) => s.id !== session.id),
      }));
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
      onBusy(false);
    }
  }

  async function confirmDelete() {
    if (!pendingDelete) return;
    const { hostId, session } = pendingDelete;
    setBusy(true);
    onBusy(true);
    setError("");
    try {
      await state.sessionAction(hostId, {
        method: "delete_session",
        session_id: session.id,
      });
      const key = `${hostId}:${session.project_id}`;
      setRecords((old) => ({
        ...old,
        [key]: (old[key] ?? []).filter((s) => s.id !== session.id),
      }));
      setPendingDelete(null);
    } catch (e) {
      const detail = message(e);
      const blockingSideId = parseBlockingSideChatSessionId(detail);
      if (blockingSideId) {
        requestSideWriteConfirmation(hostId, blockingSideId);
      }
      setError(detail);
    } finally {
      setBusy(false);
      onBusy(false);
    }
  }

  async function inspectBlockingSideChat(hostId: string, sideId: string) {
    if (busy) return;
    setBusy(true);
    onBusy(true);
    try {
      requestSideWriteConfirmation(hostId, sideId);
      const response = await request(hostId, {
        method: "session",
        session_id: sideId,
      });
      if (response.kind !== "session" || response.session.id !== sideId) {
        throw new Error("无法读取任务分支记录");
      }
      setReviewingSideChat({
        hostId,
        sideId,
        initialSession: response.session,
      });
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
      onBusy(false);
    }
  }

  const blockingSideId = pendingDelete
    ? parseBlockingSideChatSessionId(error)
    : null;

  const groups = state.projects
    .filter((p) => !filter || `${p.hostId}:${p.id}` === filter)
    .map((p) => ({
      ...p,
      key: `${p.hostId}:${p.id}`,
      chats: (records[`${p.hostId}:${p.id}`] ?? []).filter((s) =>
        s.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
      ),
    }));

  return (
    <SettingsPane
      title="已归档的聊天"
      description="按项目检索并恢复已归档的历史对话记录。"
      className="archived-chats"
      onClose={onClose}
      closeDisabled={closeDisabled || busy || Boolean(reviewingSideChat)}
    >
      <FilterBar className="archive-filters">
        <SearchInput
          aria-label="搜索已归档的聊天"
          placeholder="搜索已归档的聊天"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onClear={() => setQuery("")}
        />
        <Select
          label="筛选项目"
          leading={<Folder size={14.5} />}
          size="md"
          minMenuWidth={220}
          align="end"
          value={filter}
          onChange={setFilter}
          options={[
            { value: "", label: "所有项目" },
            ...state.projects.map((p) => ({
              value: `${p.hostId}:${p.id}`,
              label: `${p.name} · ${state.hosts.find((h) => h.id === p.hostId)?.name ?? p.hostId}`,
            })),
          ]}
        />
      </FilterBar>
      {error && <NoticeBanner tone="danger">{error}</NoticeBanner>}
      {loading && <NoticeBanner tone="neutral">正在加载…</NoticeBanner>}
      {groups.map((p) =>
        p.chats.length > 0 || errors[p.key] ? (
          <Section key={p.key} className="archive-group">
            <SectionHeader
              icon={<Folder size={15} />}
              title={p.name}
              meta={state.hosts.find((h) => h.id === p.hostId)?.name}
              count={errors[p.key] ? undefined : `${p.chats.length} 个聊天`}
            />
            {errors[p.key] && (
              <NoticeBanner
                tone="danger"
                action={
                  <Button
                    size="xs"
                    variant="subtle"
                    disabled={busy || loading}
                    onClick={() => setRevision((v) => v + 1)}
                  >
                    重试
                  </Button>
                }
              >
                {errors[p.key]}
              </NoticeBanner>
            )}
            {p.chats.length > 0 && (
              <CardList>
                {p.chats.map((s) => (
                  <ItemRow
                    key={s.id}
                    title={s.title}
                    actions={
                      <>
                        <Button
                          size="sm"
                          variant="subtle"
                          disabled={busy || loading}
                          aria-label={`取消归档 ${s.title}`}
                          onClick={() => void restore(p.hostId, s)}
                        >
                          取消归档
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy || loading}
                          leading={<Trash2 size={13.5} />}
                          aria-label={`永久删除 ${s.title}`}
                          onClick={() => {
                            setError("");
                            setPendingDelete({ hostId: p.hostId, session: s });
                          }}
                        >
                          删除
                        </Button>
                      </>
                    }
                  />
                ))}
              </CardList>
            )}
          </Section>
        ) : null,
      )}
      {!loading && !groups.some((p) => p.chats.length || errors[p.key]) && (
        <EmptyState
          icon={<Archive size={22} />}
          title={
            query || filter ? "没有匹配的已归档聊天" : "还没有已归档的聊天"
          }
          description={
            query || filter
              ? "尝试更换搜索关键词或切换到所有项目。"
              : "在左侧边栏对会话执行归档后，可随时在此找回并恢复。"
          }
        />
      )}
      {pendingDelete && !reviewingSideChat && (
        <Dialog
          open
          size="sm"
          ariaLabel="永久删除已归档任务"
          title="永久删除任务"
          busy={busy}
          onClose={() => !busy && setPendingDelete(null)}
          footer={
            <>
              <Button
                variant="subtle"
                size="md"
                disabled={busy}
                onClick={() => setPendingDelete(null)}
              >
                取消
              </Button>
              <Button
                variant="danger"
                size="md"
                busy={busy}
                disabled={busy}
                onClick={() => void confirmDelete()}
              >
                {busy ? "删除中…" : "永久删除"}
              </Button>
            </>
          }
        >
          <p className="ui-field-hint" style={{ margin: 0 }}>
            将永久物理删除「{pendingDelete.session.title}
            」及其全部对话历史、任务分支和变更快照
            {isGeneralManagedWorkspaceSession(pendingDelete.session)
              ? "，以及该通用对话的独立工作区目录"
              : ""}
            。此操作不可恢复。
          </p>
          {error && (
            <NoticeBanner
              tone="danger"
              action={
                blockingSideId ? (
                  <Button
                    size="xs"
                    variant="subtle"
                    disabled={busy}
                    onClick={() =>
                      void inspectBlockingSideChat(
                        pendingDelete.hostId,
                        blockingSideId,
                      )
                    }
                  >
                    核对任务分支
                  </Button>
                ) : undefined
              }
            >
              {error}
            </NoticeBanner>
          )}
        </Dialog>
      )}
      {reviewingSideChat && (
        <SideChatRecoveryDialog
          key={`${reviewingSideChat.hostId}:${reviewingSideChat.sideId}`}
          state={state}
          target={reviewingSideChat}
          hint="该已归档任务包含待确认写入的任务分支。你可直接在此核对任务分支记录并确认写入结束，完成后即可返回继续删除。"
          onClose={() => {
            setReviewingSideChat(null);
            setError("");
          }}
        />
      )}
    </SettingsPane>
  );
}
