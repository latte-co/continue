import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  FileCode2,
  FileText,
  PanelRightClose,
  Plus,
  Save,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import { message, request } from "./api";
import type { HostedProject } from "./projectCatalog";
import type {
  AssistantDetailPayload,
  ManagedTaskCursor,
  ManagedTaskFilter,
  ManagedTaskRecord,
} from "./protocol";
import {
  REMARK_GFM_PLUGIN,
  remarkCjkFriendlyAttention,
} from "./remarkCjkFriendly";
import { TaskChangesView } from "./TaskChangesView";
import {
  attributionStateLabel,
  managedTaskSignalKind,
  managedTaskStatusLabel,
} from "./useAssistants";
import {
  Badge,
  Button,
  Card,
  CardList,
  DiffStat,
  EmptyState,
  Field,
  IconButton,
  ItemRow,
  NoticeBanner,
  Segmented,
  Select,
  StatusSignal,
  Tabs,
  TextArea,
  TextInput,
} from "./ui";

export type AssistantWorkspaceTabId = "tasks" | "changes" | "memory";

export function AssistantWorkspace({
  hostId,
  assistantId: assistantIdProp,
  detail,
  projects,
  visible,
  activeTab,
  onTabChange,
  selectedTaskSessionId,
  onSelectTaskSessionId,
  onOpenWorkerSession,
  onClose,
}: {
  hostId: string;
  assistantId?: string | null;
  detail: AssistantDetailPayload | null;
  projects: HostedProject[];
  visible: boolean;
  activeTab: AssistantWorkspaceTabId;
  onTabChange: (next: AssistantWorkspaceTabId) => void;
  selectedTaskSessionId: string | null;
  onSelectTaskSessionId: (sessionId: string) => void;
  onOpenWorkerSession: (hostId: string, sessionId: string) => void;
  onClose: () => void;
}) {
  const [taskFilter, setTaskFilter] = useState<ManagedTaskFilter>("all");
  const [pagedTasks, setPagedTasks] = useState<ManagedTaskRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<ManagedTaskCursor | null>(null);
  const [tasksLoading, setTasksLoading] = useState(false);

  const [selectedMemoryPath, setSelectedMemoryPath] =
    useState("INSTRUCTIONS.md");
  const [memoryContent, setMemoryContent] = useState("");
  const [memorySha256, setMemorySha256] = useState<string | null>(null);
  const [memoryReadOnly, setMemoryReadOnly] = useState(false);
  const [memoryMode, setMemoryMode] = useState<"preview" | "edit">("preview");
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [memoryError, setMemoryError] = useState("");
  const [memoryNotice, setMemoryNotice] = useState("");
  const [creatingNote, setCreatingNote] = useState(false);
  const [newNoteName, setNewNoteName] = useState("");

  const assistantId = assistantIdProp ?? detail?.summary.id ?? null;
  const scopeKey = `${hostId}:${assistantId ?? ""}`;
  const tasksGenRef = useRef(0);
  const memoryGenRef = useRef(0);
  const prevScopeKeyRef = useRef(scopeKey);
  if (prevScopeKeyRef.current !== scopeKey) {
    prevScopeKeyRef.current = scopeKey;
    tasksGenRef.current += 1;
    memoryGenRef.current += 1;
  }

  useEffect(() => {
    return () => {
      tasksGenRef.current += 1;
      memoryGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    setPagedTasks([]);
    setNextCursor(null);
    setTasksLoading(false);
    setMemoryContent("");
    setMemorySha256(null);
    setMemoryReadOnly(false);
    setMemoryError("");
    setMemoryNotice("");
    setCreatingNote(false);
    setNewNoteName("");
  }, [scopeKey]);

  const loadTasksPage = useCallback(
    async (
      filter: ManagedTaskFilter,
      before: ManagedTaskCursor | null,
      reset: boolean,
    ) => {
      if (!assistantId) return;
      const gen = ++tasksGenRef.current;
      setTasksLoading(true);
      try {
        const resp = await request(hostId, {
          method: "list_assistant_tasks",
          assistant_id: assistantId,
          filter,
          limit: 30,
          ...(before ? { before } : {}),
        });
        if (gen !== tasksGenRef.current) return;
        if (resp.kind === "assistant_tasks") {
          setPagedTasks((prev) =>
            reset ? resp.tasks : [...prev, ...resp.tasks],
          );
          setNextCursor(resp.next ?? null);
        }
      } catch {
        /* Keep existing active_tasks projection if historical page load fails. */
      } finally {
        if (gen === tasksGenRef.current) {
          setTasksLoading(false);
        }
      }
    },
    [hostId, assistantId],
  );

  useEffect(() => {
    if (!visible || !assistantId) return;
    void loadTasksPage(taskFilter, null, true);
  }, [
    visible,
    assistantId,
    taskFilter,
    detail?.summary.running_task_count,
    detail?.summary.queued_task_count,
    loadTasksPage,
  ]);

  const allTasks = useMemo(() => {
    const map = new Map<string, ManagedTaskRecord>();
    if (taskFilter === "all" || taskFilter === "active") {
      for (const t of detail?.active_tasks ?? []) {
        map.set(t.session_id, t);
      }
    }
    for (const t of pagedTasks) {
      if (!map.has(t.session_id)) map.set(t.session_id, t);
    }
    return Array.from(map.values()).sort((a, b) => b.updated_at - a.updated_at);
  }, [detail?.active_tasks, pagedTasks, taskFilter]);

  const effectiveSelectedTask = useMemo(() => {
    if (selectedTaskSessionId) {
      const found = allTasks.find(
        (t) => t.session_id === selectedTaskSessionId,
      );
      if (found) return found;
    }
    return detail?.active_tasks[0] ?? allTasks[0] ?? null;
  }, [allTasks, detail?.active_tasks, selectedTaskSessionId]);

  const selectedTaskProject = useMemo(() => {
    if (!effectiveSelectedTask?.project_id) return null;
    return (
      projects.find(
        (p) => p.hostId === hostId && p.id === effectiveSelectedTask.project_id,
      ) ?? null
    );
  }, [projects, hostId, effectiveSelectedTask?.project_id]);

  const memoryPaths = useMemo(() => {
    const set = new Set<string>(["INSTRUCTIONS.md", "MEMORY.md"]);
    for (const f of detail?.memory_files ?? []) {
      set.add(f);
    }
    return Array.from(set);
  }, [detail?.memory_files]);

  const loadMemoryFile = useCallback(
    async (relPath: string) => {
      if (!assistantId) return;
      const gen = ++memoryGenRef.current;
      setMemoryBusy(true);
      setMemoryError("");
      setMemoryNotice("");
      try {
        const resp = await request(hostId, {
          method: "read_assistant_memory",
          assistant_id: assistantId,
          rel_path: relPath,
        });
        if (gen !== memoryGenRef.current) return;
        if (resp.kind === "assistant_memory_file") {
          setMemoryContent(resp.content);
          setMemorySha256(resp.sha256);
          setMemoryReadOnly(resp.read_only);
        }
      } catch (err) {
        if (gen === memoryGenRef.current) {
          setMemoryError(message(err));
        }
      } finally {
        if (gen === memoryGenRef.current) {
          setMemoryBusy(false);
        }
      }
    },
    [hostId, assistantId],
  );

  useEffect(() => {
    if (!visible || activeTab !== "memory" || !assistantId) return;
    void loadMemoryFile(selectedMemoryPath);
  }, [visible, activeTab, assistantId, selectedMemoryPath, loadMemoryFile]);

  const handleSaveMemory = async () => {
    if (!assistantId || memoryBusy) return;
    const gen = ++memoryGenRef.current;
    setMemoryBusy(true);
    setMemoryError("");
    setMemoryNotice("");
    try {
      const resp = await request(hostId, {
        method: "write_assistant_memory",
        assistant_id: assistantId,
        rel_path: selectedMemoryPath,
        content: memoryContent,
        ...(memorySha256 ? { expected_sha256: memorySha256 } : {}),
      });
      if (gen !== memoryGenRef.current) return;
      if (resp.kind === "assistant_memory_file") {
        setMemoryContent(resp.content);
        setMemorySha256(resp.sha256);
        setMemoryNotice("已保存并更新版本指纹。");
      }
    } catch (err) {
      if (gen === memoryGenRef.current) {
        setMemoryError(message(err));
      }
    } finally {
      if (gen === memoryGenRef.current) {
        setMemoryBusy(false);
      }
    }
  };

  if (!visible || !detail) return null;

  const projectNameById = new Map(
    projects.filter((p) => p.hostId === hostId).map((p) => [p.id, p.name]),
  );

  return (
    <aside
      id="assistant-workspace"
      className="assistant-workspace-pane"
      aria-label="助理工作区"
    >
      <div className="assistant-workspace-header">
        <Tabs
          label="助理工作区标签"
          value={activeTab}
          onChange={onTabChange}
          options={[
            {
              value: "tasks",
              label: "托管任务",
              count:
                detail.total_task_count > 0
                  ? detail.total_task_count
                  : undefined,
            },
            { value: "changes", label: "变更审查" },
            { value: "memory", label: "记忆与指令" },
          ]}
        />
        <IconButton
          size="sm"
          label="收起助理工作区"
          title="收起工作区"
          onClick={onClose}
        >
          <PanelRightClose size={15} />
        </IconButton>
      </div>

      <div className="assistant-workspace-body">
        {activeTab === "tasks" && (
          <>
            <Segmented
              label="托管任务状态筛选"
              size="sm"
              value={taskFilter}
              onChange={setTaskFilter}
              options={[
                { value: "all", label: "全部" },
                { value: "active", label: "进行中" },
                { value: "needs_attention", label: "需关注" },
                { value: "settled", label: "已结束" },
              ]}
            />
            {allTasks.length === 0 ? (
              <EmptyState
                title="暂无托管任务"
                description="向助理描述目标并批准计划后，派发的 Worker 会话将在此实时汇总。"
              />
            ) : (
              <CardList>
                {allTasks.map((task) => {
                  const projLabel =
                    task.project_name ||
                    (task.project_id
                      ? (projectNameById.get(task.project_id) ??
                        task.project_id)
                      : "通用工作区");
                  const attributionNote = attributionStateLabel(
                    task.attribution_state,
                  );
                  return (
                    <ItemRow
                      key={task.session_id}
                      icon={
                        <StatusSignal
                          status={managedTaskSignalKind(task.status)}
                          title={managedTaskStatusLabel(task.status)}
                        />
                      }
                      title={task.title}
                      badge={
                        task.stewardship_mode === "human_takeover" ? (
                          <Badge tone="warning">人工接管</Badge>
                        ) : undefined
                      }
                      subtitle={`${managedTaskStatusLabel(task.status)} · ${task.agent} · ${projLabel}${attributionNote ? ` · ${attributionNote}` : ""}`}
                      actions={
                        <>
                          {(task.added_lines !== undefined ||
                            task.removed_lines !== undefined) && (
                            <DiffStat
                              added={task.added_lines ?? 0}
                              removed={task.removed_lines ?? 0}
                            />
                          )}
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => {
                              onSelectTaskSessionId(task.session_id);
                              onTabChange("changes");
                            }}
                          >
                            变更
                          </Button>
                          <Button
                            size="xs"
                            variant="subtle"
                            trailing={<ArrowUpRight size={12} />}
                            onClick={() =>
                              onOpenWorkerSession(hostId, task.session_id)
                            }
                          >
                            会话
                          </Button>
                        </>
                      }
                    />
                  );
                })}
              </CardList>
            )}
            {nextCursor && (
              <Button
                size="sm"
                variant="ghost"
                busy={tasksLoading}
                onClick={() =>
                  void loadTasksPage(taskFilter, nextCursor, false)
                }
              >
                加载更多历史任务
              </Button>
            )}
          </>
        )}

        {activeTab === "changes" && (
          <>
            {allTasks.length === 0 ? (
              <EmptyState
                icon={<FileCode2 size={20} />}
                title="暂无可审查的任务变更"
                description="派发任务产生文件修改后，可在此按会话查看文件统计与差异。"
              />
            ) : (
              <>
                <Field label="选择托管任务">
                  <Select
                    label="选择托管任务"
                    size="sm"
                    value={effectiveSelectedTask?.session_id ?? ""}
                    options={allTasks.map((t) => ({
                      value: t.session_id,
                      label: `${t.title} (${managedTaskStatusLabel(t.status)})`,
                    }))}
                    onChange={onSelectTaskSessionId}
                  />
                </Field>

                {effectiveSelectedTask &&
                  attributionStateLabel(
                    effectiveSelectedTask.attribution_state,
                  ) && (
                    <NoticeBanner tone="warning">
                      <strong>变更归属提示：</strong>
                      {attributionStateLabel(
                        effectiveSelectedTask.attribution_state,
                      )}
                    </NoticeBanner>
                  )}

                {effectiveSelectedTask && selectedTaskProject ? (
                  <TaskChangesView
                    hostId={hostId}
                    project={selectedTaskProject}
                    sessionId={effectiveSelectedTask.session_id}
                    active={visible && activeTab === "changes"}
                  />
                ) : (
                  <EmptyState
                    title="通用工作区任务"
                    description="点击进入该任务会话可查看完整执行轨迹与产物。"
                    action={
                      effectiveSelectedTask ? (
                        <Button
                          size="xs"
                          variant="subtle"
                          onClick={() =>
                            onOpenWorkerSession(
                              hostId,
                              effectiveSelectedTask.session_id,
                            )
                          }
                        >
                          进入任务会话
                        </Button>
                      ) : undefined
                    }
                  />
                )}
              </>
            )}
          </>
        )}

        {activeTab === "memory" && (
          <>
            <div className="assistant-memory-toolbar">
              <Select
                label="选择记忆文档"
                size="sm"
                value={selectedMemoryPath}
                options={memoryPaths.map((p) => ({
                  value: p,
                  label:
                    p === "INSTRUCTIONS.md"
                      ? "INSTRUCTIONS.md（用户指令）"
                      : p === "MEMORY.md"
                        ? "MEMORY.md（长期记忆）"
                        : p,
                }))}
                onChange={(nextPath) => {
                  setCreatingNote(false);
                  setSelectedMemoryPath(nextPath);
                }}
              />
              <div className="assistant-plan-actions-right">
                <Segmented
                  label="记忆视图模式"
                  size="sm"
                  value={memoryMode}
                  onChange={setMemoryMode}
                  options={[
                    { value: "preview", label: "预览" },
                    { value: "edit", label: "编辑" },
                  ]}
                />
                <IconButton
                  size="sm"
                  label="新建笔记"
                  title="在 notes/ 下新建记忆文档"
                  onClick={() => setCreatingNote((v) => !v)}
                >
                  <Plus size={14} />
                </IconButton>
              </div>
            </div>

            {creatingNote && (
              <Card>
                <Field label="新建笔记文件名（自动保存在 notes/ 下）">
                  <div className="assistant-plan-actions">
                    <TextInput
                      size="sm"
                      placeholder="例如：release-checklist.md"
                      value={newNoteName}
                      onChange={(e) => setNewNoteName(e.target.value)}
                    />
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => {
                        const clean = newNoteName
                          .trim()
                          .replace(/^notes\//, "")
                          .replace(/[^a-zA-Z0-9._-]/g, "-");
                        if (!clean) return;
                        const rel = `notes/${clean.endsWith(".md") ? clean : `${clean}.md`}`;
                        setSelectedMemoryPath(rel);
                        setMemoryContent(`# ${clean.replace(/\.md$/, "")}\n\n`);
                        setMemorySha256(null);
                        setMemoryMode("edit");
                        setCreatingNote(false);
                        setNewNoteName("");
                      }}
                    >
                      打开编辑
                    </Button>
                  </div>
                </Field>
              </Card>
            )}

            {memoryReadOnly && (
              <Badge tone="brand">用户专属行为准则（助理大脑只读）</Badge>
            )}
            {memoryError && (
              <NoticeBanner tone="danger">{memoryError}</NoticeBanner>
            )}
            {memoryNotice && (
              <NoticeBanner tone="success">{memoryNotice}</NoticeBanner>
            )}

            {memoryMode === "edit" ? (
              <>
                <TextArea
                  aria-label="编辑记忆文档内容"
                  rows={16}
                  value={memoryContent}
                  disabled={memoryBusy}
                  onChange={(e) => setMemoryContent(e.target.value)}
                />
                <div className="assistant-plan-actions-right">
                  <Button
                    variant="primary"
                    size="sm"
                    busy={memoryBusy}
                    leading={<Save size={14} />}
                    onClick={() => void handleSaveMemory()}
                  >
                    保存文档
                  </Button>
                </div>
              </>
            ) : memoryContent.trim() ? (
              <Card>
                <div className="assistant-reply-block">
                  <ReactMarkdown
                    remarkPlugins={[
                      REMARK_GFM_PLUGIN,
                      remarkCjkFriendlyAttention,
                    ]}
                  >
                    {memoryContent}
                  </ReactMarkdown>
                </div>
              </Card>
            ) : (
              <EmptyState
                icon={<FileText size={20} />}
                title="文档内容为空"
                description="切换到「编辑」模式写入行为指令或项目长期约定。"
              />
            )}
          </>
        )}
      </div>
    </aside>
  );
}
