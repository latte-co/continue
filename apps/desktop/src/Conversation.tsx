import { ImageGallery } from "./ImageGallery";
import { Select } from "./Select";
import {
  annotationError,
  extractForwardedQuotes,
  userMessageContent,
  type Annotation,
} from "./annotations";
import {
  AnnotatedMessage,
  AnnotationSummary,
  CanvasTaskSummary,
} from "./AnnotationUI";
import {
  canvasTaskMatchesScope,
  formatCanvasTaskPrompt,
  mergeCanvasTasks,
  stripCanvasTaskTrailer,
  type CanvasTaskPayload,
} from "./designSystemDoc";
import { MessageQueue } from "./MessageQueue";
import { TurnChangesCard } from "./TurnChangesCard";
import { UserMessage } from "./UserMessage";
import { WorkingStatus } from "./WorkingStatus";
import {
  agentSessionLabels,
  type AgentSessionState,
} from "./agentSessionState";
import { modelSelectionScope } from "./modelSelectionScope";
import { executionStatus } from "./executionStatus";
import { hasRepeatedOutput } from "./repeatedOutput";
import { QuestionCard } from "./QuestionCard";
import { ApprovalCard } from "./ApprovalCard";
import { useIndependentSendConfirmation } from "./SendRecovery";
import { activityTranscript } from "./activity";
import { ComposerAction } from "./ComposerAction";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CanvasManifestPreviews } from "./CanvasManifestPreview";
import {
  extractCanvasManifestReferences,
  toProjectRelativeCanvasPath,
} from "./canvasManifestRefs";
import { MessageActionsProvider } from "./MessageContent";
import type { HtmlPreviewRequest } from "./messageActions";
import { useSessionMessageActions } from "./useSessionMessageActions";
import {
  canvasDraftScopeKey,
  DraftStore,
  patchScopedCanvasTask,
  readScopedCanvasTask,
  useDraft,
  type Draft,
} from "./drafts";
import { useStatusIssues } from "./statusNotices";
import { useReadingWidth } from "./readingWidthStore";
import { ArrowUp, ArrowDown, Bot, Quote, X } from "lucide-react";
import type {
  AgentInfo,
  Effort,
  Event,
  ScheduledTask,
  Session,
  Subagent,
  TurnChanges,
} from "./protocol";
import type { Host } from "./api";
import type { SendCallbacks } from "./useWorkbench";
import type { HostedProject } from "./projectCatalog";
import type { SubagentsState } from "./useSubagents";
import {
  ComposerTaskDrawer,
  ComposerTaskTriggers,
  useComposerTaskDock,
} from "./ComposerTaskDock";
import {
  Composer,
  composerReferenceScope,
  resolveComposerReferences,
  type ComposerHandle,
} from "./Composer";
import { quoteReferencePath } from "./pasteAttachments";
import { MAX_INLINE_QUOTES } from "./referenceMessage";
import { WelcomeSnowStage } from "./WelcomeSnow";
import {
  setAmbientMotionEnabled,
  useResolvedAmbientMotion,
} from "./welcomeSnowStore";
import {
  useComposerPrediction,
  type ComposerPredictionResponse,
} from "./useComposerPrediction";
import { useAgentPreferences } from "./useAgentPreferences";
import { PermissionPicker } from "./PermissionPicker";
import { UsageIndicator } from "./UsageIndicator";
import { ModelPicker, type ModelPickerHandle } from "./ModelPicker";
import { TaskHostPicker } from "./TaskHostPicker";
import { TaskProjectPicker } from "./TaskProjectPicker";
import { ScheduleActionCard } from "./ScheduleActionCard";
import { TurnTranscript, turnTranscript } from "./TurnTranscript";
import {
  TURN_PAGE_SIZE,
  TurnNavigator,
  turnNavigationEntries,
} from "./TurnNavigator";
import { ToolGroup, ToolRow } from "./ToolActivity";
import { ToolImages } from "./ToolImages";
import { TurnErrorRow, type TurnErrorRecoveryAction } from "./TurnErrorRow";
import { parseTurnError } from "./turnError";
import { Button, FloatingPill, NoticeBanner } from "./ui";
export const statusNames = {
  ready: "就绪",
  running: "执行中",
  waiting: "等待你的回应",
  completed: "已完成",
  failed: "执行失败",
  stopped: "已停止",
  unknown: "状态待确认",
};
interface Props {
  confirmQueuedSend?: (requestId: string) => void;
  composerPrediction?: ComposerPredictionResponse | null;
  captureQueuedPredictionRetirement?: (requestId: string) => () => void;
  openSideChat?: (draft?: string) => boolean | Promise<boolean>;
  openBlockingSideChat?: (sideId: string) => void | Promise<void>;
  quoteInSideChat?: (text: string) => void;
  focusRequest?: number;
  subagents?: SubagentsState;
  openSubagent?: (task: Subagent) => void;
  openSubagents?: () => void;
  openTurnChanges?: (changes: TurnChanges, path?: string) => void;
  openFile?: (path: string) => void;
  openHtmlPreview?: (target: HtmlPreviewRequest) => void;
  openCanvasFile?: (path: string, focusArtboardId?: string) => void;
  openInlineCanvas?: (payload: {
    kind: "html" | "canvas";
    title: string;
    explicitTitle?: boolean;
    code: string;
    focusArtboardId?: string;
  }) => void;
  stageDesignTask?: (task: string | CanvasTaskPayload) => string | void;
  registerDirectSubmit?: (
    fn: ((text: string) => Promise<boolean>) | null,
  ) => void;
  openModelSettings?: () => void;
  drafts: DraftStore;
  interactionLocked?: boolean;
  agent?: AgentInfo;
  agents?: AgentInfo[];
  selectAgent?: (id: string) => void;
  session?: Session;
  conversationKey?: string;
  hostId: string;
  settingsOpen: boolean;
  events: Event[];
  historyLoading?: boolean;
  hasEarlierHistory?: boolean;
  earlierHistoryLoading?: boolean;
  loadEarlierHistory?: (minTurns?: number) => Promise<void>;
  autoFillTurnNavigator?: boolean;
  readingScope?: string;
  readingPositions?: Map<string, { top: number; follow: boolean }>;
  onHistoryReady?: () => void;
  connected: boolean;
  connecting?: boolean;
  connectionError?: string;
  connectionLost?: boolean;
  reconnect?: () => void;
  reopenAgentSession?: () => void;
  openEnvironmentSettings?: () => void;
  agentSessionState?: AgentSessionState;
  agentSessionError?: string;
  onModelReady?: () => void;
  available: boolean;
  projectName?: string;
  projectId?: string;
  project?: HostedProject;
  projects: HostedProject[];
  hosts: Host[];
  hostConnectionStatus?: (id: string) => "connected" | "failed" | "connecting";
  supportsManagedWorkspaces?: boolean;
  supportsScheduledTasks?: boolean;
  selectTaskProject: (project: HostedProject) => void;
  selectTaskHost?: (hostId: string) => void;
  clearTaskProject?: () => void;
  openProject: () => void;
  scheduledTasksById?: ReadonlyMap<string, ScheduledTask>;
  onOpenScheduleDialog?: (defaults?: {
    prompt?: string;
    model?: string;
    effort?: Effort;
    permissionMode?: string;
    providerSelection?: import("./protocol").ProviderSelection | null;
    providerName?: string;
  }) => void;
  onInspectSchedule?: (taskId: string) => void;
  onRunScheduleNow?: (taskId: string) => Promise<void>;
  onToggleScheduleEnabled?: (taskId: string, enabled: boolean) => Promise<void>;
  send: (
    text: string,
    model: string | null,
    effort: Effort | null,
    permissionMode: string | null,
    providerSelection?: import("./protocol").ProviderSelection | null,
    providerName?: string | null,
    callbacks?: SendCallbacks,
  ) => Promise<boolean>;
  cancel: () => void | Promise<boolean>;
  approve: (id: string, allow: boolean) => Promise<void>;
  answerQuestion?: (
    id: string,
    answers: import("./protocol").QuestionAnswer[] | null,
  ) => Promise<void>;
}
const FOLLOW_THRESHOLD = 90;

type Submission = {
  key: string;
  scope: string;
  draft: Draft;
  hostId: string;
  projectId?: string;
  projectPath?: string;
  agentId: string;
  preserveDraft?: boolean;
};

function buildSubmissionScope(
  hostId: string,
  projectId: string | undefined,
  projectPath: string | undefined,
  agentId: string,
) {
  return JSON.stringify(
    projectPath === undefined
      ? [hostId, projectId, agentId]
      : [hostId, projectId, projectPath, agentId],
  );
}

function clearSubmittedDraft(
  drafts: DraftStore,
  submittedKey: string,
  submittedDraft: Draft,
  ownerHostId: string,
  ownerProjectId?: string,
) {
  if (submittedKey !== "new-task") {
    drafts.clear(submittedKey, submittedDraft);
    return;
  }
  const retainedOtherScopes = Object.fromEntries(
    Object.entries(submittedDraft.canvasTasksByScope ?? {}).filter(
      ([scopeKey]) =>
        scopeKey !== canvasDraftScopeKey(ownerHostId, ownerProjectId),
    ),
  );
  if (
    Object.keys(retainedOtherScopes).length > 0 &&
    drafts.isCurrent(submittedKey, submittedDraft)
  ) {
    drafts.clear(submittedKey, submittedDraft);
    drafts.update(submittedKey, {
      canvasTasksByScope: retainedOtherScopes,
    });
  } else {
    drafts.clear(submittedKey, submittedDraft);
  }
}

// A pending receipt can outlive this render and the selected conversation.
// Retain only the submitted version, never the transcript or the active editor.
function submissionCallbacks(
  drafts: DraftStore,
  hostId: string,
  submitted: Submission,
  beforeSend?: (sessionId: string) => Promise<void>,
  confirmIndependentSend?: () => Promise<boolean>,
): SendCallbacks | undefined {
  if (submitted.preserveDraft) {
    return { beforeSend, confirmIndependentSend };
  }
  return {
    beforeSend,
    confirmIndependentSend,
    onSessionCreated(sessionId, created) {
      if (submitted.key !== "new-task") return;
      const scopedSubmittedCanvas = readScopedCanvasTask(
        submitted.draft,
        submitted.hostId,
        submitted.projectId,
      );
      const nextProjectId = created?.projectId ?? submitted.projectId;
      const nextProjectPath = created?.projectPath ?? submitted.projectPath;
      const nextAgentId = created?.agent ?? submitted.agentId;
      const nextReferenceScope = composerReferenceScope(
        hostId,
        nextProjectId,
        nextAgentId,
        nextProjectPath,
      );
      const nextReferences =
        submitted.draft.references.scope === nextReferenceScope
          ? submitted.draft.references
          : {
              scope: nextReferenceScope,
              entries: resolveComposerReferences(
                submitted.draft.references,
                hostId,
                nextProjectId,
                nextAgentId,
                nextProjectPath,
              ),
            };
      const adoptedDraft: Draft = {
        ...submitted.draft,
        references: nextReferences,
        canvasTask: scopedSubmittedCanvas,
        canvasTasksByScope: undefined,
      };
      const nextKey = JSON.stringify([hostId, sessionId]);
      drafts.adopt(nextKey, adoptedDraft);
      clearSubmittedDraft(
        drafts,
        "new-task",
        submitted.draft,
        submitted.hostId,
        submitted.projectId,
      );
      submitted.key = nextKey;
      submitted.projectId = nextProjectId;
      submitted.projectPath = nextProjectPath;
      submitted.agentId = nextAgentId;
      submitted.scope = buildSubmissionScope(
        hostId,
        nextProjectId,
        nextProjectPath,
        nextAgentId,
      );
      submitted.draft = adoptedDraft;
    },
    onLateAdmission() {
      if (submitted.key === "new-task") {
        clearSubmittedDraft(
          drafts,
          submitted.key,
          submitted.draft,
          submitted.hostId,
          submitted.projectId,
        );
      } else {
        drafts.clearAfterAdmission(submitted.key, submitted.draft);
      }
    },
    readSubmittedDraft() {
      return submitted.draft;
    },
    isDraftCurrent(candidate) {
      return drafts.isCurrent(submitted.key, candidate);
    },
  };
}

function measureWorkingDotsVisible(
  scrollerEl: HTMLElement | null,
  statusEl: HTMLElement | null,
): boolean {
  if (!statusEl) return false;
  if (!scrollerEl) return true;
  const scrollerRect = scrollerEl.getBoundingClientRect();
  const dotsEl =
    statusEl.querySelector<HTMLElement>(".working-dots") ?? statusEl;
  const targetRect = dotsEl.getBoundingClientRect();
  if (scrollerRect.height > 0 && targetRect.height > 0) {
    return (
      targetRect.bottom > scrollerRect.top + 1 &&
      targetRect.top < scrollerRect.bottom - 1
    );
  }
  const maxScroll = Math.max(
    0,
    scrollerEl.scrollHeight - scrollerEl.clientHeight,
  );
  if (maxScroll <= 2) return true;
  return maxScroll - scrollerEl.scrollTop <= 24;
}

export function Conversation({
  confirmQueuedSend,
  composerPrediction,
  captureQueuedPredictionRetirement,
  subagents,
  openSubagent,
  openSubagents,
  openSideChat,
  openBlockingSideChat,
  quoteInSideChat,
  focusRequest,
  openTurnChanges,
  openFile,
  openHtmlPreview,
  openCanvasFile,
  openInlineCanvas,
  stageDesignTask,
  registerDirectSubmit,
  openModelSettings,
  drafts,
  interactionLocked = false,
  agent,
  agents = [],
  selectAgent,
  session,
  conversationKey,
  hostId,
  settingsOpen,
  events,
  historyLoading = false,
  hasEarlierHistory = false,
  earlierHistoryLoading = false,
  loadEarlierHistory,
  autoFillTurnNavigator = false,
  readingScope,
  readingPositions,
  onHistoryReady,
  connected,
  connecting = false,
  connectionError,
  connectionLost = false,
  reconnect,
  reopenAgentSession,
  openEnvironmentSettings,
  agentSessionState: liveSessionState,
  agentSessionError,
  onModelReady,
  available,
  projectName,
  projectId,
  project,
  projects,
  hosts,
  hostConnectionStatus,
  supportsManagedWorkspaces = false,
  supportsScheduledTasks = false,
  selectTaskProject,
  selectTaskHost,
  clearTaskProject,
  openProject,
  scheduledTasksById,
  onOpenScheduleDialog,
  onInspectSchedule,
  onRunScheduleNow,
  onToggleScheduleEnabled,
  send,
  cancel,
  approve,
  answerQuestion,
}: Props) {
  const projectPath = project?.path;
  const draftKey = session ? JSON.stringify([hostId, session.id]) : "new-task";
  const agentId = session?.agent ?? agent?.id ?? "claude";
  const submissionScope = buildSubmissionScope(
    hostId,
    projectId,
    projectPath,
    agentId,
  );
  const draft = useDraft(drafts, draftKey);
  const editingScope = useRef(draftKey);
  editingScope.current = draftKey;
  const text = draft.text;
  const quotes = draft.quotes ?? [];
  const canvasTask = readScopedCanvasTask(draft, hostId, projectId);
  const annotations = useMemo(
    () => draft.annotations ?? [],
    [draft.annotations],
  );
  const removeCanvasTaskAnnotation = useCallback(
    (id: string) => {
      const currentDraft = drafts.get(draftKey);
      const currentTask = readScopedCanvasTask(currentDraft, hostId, projectId);
      if (!currentTask) return;
      const nextAnnotations = currentTask.annotations.filter(
        (entry) => entry.id !== id,
      );
      const nextTask =
        nextAnnotations.length === 0 && currentTask.tokenOverrides.length === 0
          ? undefined
          : { ...currentTask, annotations: nextAnnotations };
      drafts.update(
        draftKey,
        patchScopedCanvasTask(
          currentDraft,
          hostId,
          projectId,
          nextTask,
          !session,
        ),
      );
    },
    [draftKey, drafts, hostId, projectId, session],
  );
  const removeCanvasTaskToken = useCallback(
    (name: string) => {
      const currentDraft = drafts.get(draftKey);
      const currentTask = readScopedCanvasTask(currentDraft, hostId, projectId);
      if (!currentTask) return;
      const nextTokens = currentTask.tokenOverrides.filter(
        (entry) => entry.name !== name,
      );
      const nextTask =
        currentTask.annotations.length === 0 && nextTokens.length === 0
          ? undefined
          : { ...currentTask, tokenOverrides: nextTokens };
      drafts.update(
        draftKey,
        patchScopedCanvasTask(
          currentDraft,
          hostId,
          projectId,
          nextTask,
          !session,
        ),
      );
    },
    [draftKey, drafts, hostId, projectId, session],
  );
  const saveAnnotation = useCallback(
    (entry: Annotation) => {
      const existing = drafts.get(draftKey).annotations ?? [];
      const next = existing.some((item) => item.id === entry.id)
        ? existing.map((item) => (item.id === entry.id ? entry : item))
        : [...existing, entry];
      const error = annotationError(next);
      if (error) return error;
      drafts.update(draftKey, { annotations: next });
      return null;
    },
    [draftKey, drafts],
  );
  const removeAnnotation = useCallback(
    (id: string) => {
      drafts.update(draftKey, {
        annotations: (drafts.get(draftKey).annotations ?? []).filter(
          (entry) => entry.id !== id,
        ),
      });
    },
    [draftKey, drafts],
  );
  const setText = (text: string) => drafts.update(draftKey, { text });
  const root = useRef<HTMLElement>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const modelPicker = useRef<ModelPickerHandle>(null);
  const quoteInComposer = useCallback((quote: string) => {
    composerRef.current?.insertInlineQuote(quote);
  }, []);
  const [sending, setSending] = useState(false);
  const { confirmIndependentSend, independentSendDialog } =
    useIndependentSendConfirmation();
  const [queueEdits, setQueueEdits] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const queueEditing = (queueEdits.get(draftKey) ?? 0) > 0;
  const [composerFocus, setComposerFocus] = useState(0);
  useEffect(() => {
    if (draft.skillCreator && projectName && !settingsOpen)
      setComposerFocus((value) => value + 1);
  }, [draft.skillCreator, projectName, settingsOpen]);
  const submission = useRef<Submission | null>(null);
  const currentSubmission = submission.current;
  const sendingInCurrentScope =
    sending &&
    !!currentSubmission &&
    currentSubmission.key === draftKey &&
    (currentSubmission.key !== "new-task" ||
      currentSubmission.scope === submissionScope);
  const concealSubmitted =
    sendingInCurrentScope &&
    connected &&
    !currentSubmission.preserveDraft &&
    drafts.isCurrent(draftKey, currentSubmission.draft);
  const agentName =
    agent?.id === agentId
      ? agent.name
      : agentId === "claude"
        ? "Claude Code"
        : agentId;
  const effectiveConversationKey = conversationKey ?? session?.id ?? draftKey;
  const preferences = useAgentPreferences(
    hostId,
    agentId,
    projectId,
    session,
    sending,
    effectiveConversationKey,
  );
  const { model, effort, permissionMode } = preferences;
  const activeProviderSelection = session
    ? (session.provider_selection ?? null)
    : (preferences.providerSelection ?? null);
  const [resolvedProvider, setResolvedProvider] = useState<{
    selection: import("./protocol").ProviderSelection | null;
    name: string | null;
  }>({
    selection: activeProviderSelection,
    name: session?.provider_name ?? null,
  });
  const [modelReadiness, setModelReadiness] = useState<{
    scope: string;
    ready: boolean;
  }>();
  const resolvedProviderSelection =
    activeProviderSelection ?? resolvedProvider.selection ?? null;
  const resolvedProviderName =
    session?.provider_name ?? resolvedProvider.name ?? undefined;
  const scheduleUserMessage = useMemo(
    () =>
      supportsScheduledTasks && onOpenScheduleDialog
        ? (promptText: string) =>
            onOpenScheduleDialog({
              prompt: promptText,
              model: model || undefined,
              effort: effort || undefined,
              permissionMode: permissionMode || undefined,
              providerSelection: resolvedProviderSelection,
              providerName: resolvedProviderName,
            })
        : undefined,
    [
      supportsScheduledTasks,
      onOpenScheduleDialog,
      model,
      effort,
      permissionMode,
      resolvedProviderSelection,
      resolvedProviderName,
    ],
  );
  const modelScope = modelSelectionScope(
    hostId,
    projectId,
    agentId,
    model,
    effort,
    projectPath,
    activeProviderSelection,
  );
  const providerSelectionReady =
    Boolean(session) ||
    !agent?.provider_protocols?.length ||
    Boolean(activeProviderSelection ?? resolvedProvider.selection);
  const modelReady =
    providerSelectionReady &&
    modelReadiness?.scope === modelScope &&
    modelReadiness.ready;
  useEffect(() => {
    if (modelReady) onModelReady?.();
  }, [modelReady, onModelReady]);
  const [approving, setApproving] = useState<{
    scope: string;
    id: string;
  } | null>(null);
  const approvalSubmissions = useRef(new Set<string>());
  const submittingApproval =
    approving?.scope === draftKey ? approving.id : null;
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const historyScope = JSON.stringify([hostId, session?.id ?? null]);
  const localPositions = useRef(
    new Map<string, { top: number; follow: boolean }>(),
  );
  const positions = readingPositions ?? localPositions.current;
  const positionScope = readingScope ?? historyScope;
  const [visibleHistoryScope, setVisibleHistoryScope] = useState<string | null>(
    null,
  );
  const preparingHistory =
    historyLoading ||
    (events.length > 0 && visibleHistoryScope !== positionScope);
  const openingSession =
    session &&
    connected &&
    (liveSessionState === "opening" || liveSessionState === "restoring");
  const [away, setAway] = useState(false);
  const workingStatusRef = useRef<HTMLDivElement>(null);
  const [workingDotsVisible, setWorkingDotsVisible] = useState(true);
  const liveTurnTasks = useMemo(
    () =>
      session
        ? {
            tasks: subagents?.tasks,
            backgroundTasks: subagents?.backgroundTasks,
            settledBackgroundTasks: subagents?.settledBackgroundTasks,
            confirmed:
              connected &&
              !subagents?.loading &&
              !subagents?.error &&
              session.status !== "unknown",
            sessionStatus: session.status,
          }
        : undefined,
    [
      connected,
      session,
      subagents?.loading,
      subagents?.error,
      subagents?.tasks,
      subagents?.backgroundTasks,
      subagents?.settledBackgroundTasks,
    ],
  );
  const turns = useMemo(
    () => turnTranscript(events, liveTurnTasks),
    [events, liveTurnTasks],
  );
  const latestTurnRequestId = useMemo(() => latestRequestId(events), [events]);
  const { dispatchedReceipts, latestEventSeq } = useMemo(() => {
    const receipts = new Map<
      string,
      { userSeq?: number; forwardedSeq?: number }
    >();
    let latestSeq = -Infinity;
    for (const item of events) {
      if (session && item.session_id !== session.id) continue;
      if (item.seq > latestSeq) latestSeq = item.seq;
      if (item.event.kind === "user") {
        const previous = receipts.get(item.event.request_id);
        receipts.set(item.event.request_id, {
          ...previous,
          userSeq: Math.max(previous?.userSeq ?? -Infinity, item.seq),
        });
      } else if (item.event.kind === "queued_message_sent") {
        const previous = receipts.get(item.event.request_id);
        receipts.set(item.event.request_id, {
          ...previous,
          forwardedSeq: Math.max(previous?.forwardedSeq ?? -Infinity, item.seq),
        });
      }
    }
    return { dispatchedReceipts: receipts, latestEventSeq: latestSeq };
  }, [events, session]);
  const turnEntries = useMemo(() => turnNavigationEntries(turns), [turns]);
  const showTurnNavigation = !preparingHistory && turnEntries.length > 0;
  const [stopping, setStopping] = useState(false);
  const [inlineRefError, setInlineRefError] = useState("");
  const messageActions = useSessionMessageActions({
    hostId,
    projectId,
    projectRoot: project?.path,
    events,
    openFile,
    openHtmlPreview,
    openCanvasFile,
    openInlineCanvas,
    stageDesignTask,
    reportError: setInlineRefError,
  });
  const latestCanvasMessageByPath = useMemo(() => {
    const map = new Map<string, number>();
    for (const turn of turns) {
      for (const segment of turn.segments) {
        for (const item of segment.items) {
          if (item.type !== "assistant") continue;
          const refs = extractCanvasManifestReferences(item.text);
          if (refs.length === 0) continue;
          for (const ref of refs) {
            const syncResolved = messageActions.resolveReferenceSync
              ? messageActions.resolveReferenceSync(ref, turn.key)
              : ref;
            const canonical = toProjectRelativeCanvasPath(
              syncResolved,
              project?.path,
            );
            if (canonical) {
              map.set(canonical.toLowerCase(), item.key);
            }
          }
        }
      }
    }
    return map;
  }, [turns, messageActions.resolveReferenceSync, project?.path]);
  const canvasReloadVersion = useMemo(() => {
    if (!session) return 0;
    let count = 0;
    for (const ev of events) {
      if (ev.session_id === session.id && ev.event.kind === "turn_changes") {
        count += 1;
      }
    }
    return count;
  }, [events, session]);
  const stopGeneration = useRef(0);
  const active = session && ["running", "waiting"].includes(session.status);
  const pendingQuestions = useMemo(
    () =>
      session && active && !session.archived && !preparingHistory
        ? activityTranscript(
            events.filter((event) => event.session_id === session.id),
          ).flatMap((item) =>
            item.type === "event" &&
            item.value.kind === "question" &&
            !item.resolved
              ? [item.value]
              : [],
          )
        : [],
    [events, session, active, preparingHistory],
  );
  const pendingApprovals = useMemo(
    () =>
      session && active && !session.archived && !preparingHistory
        ? activityTranscript(
            events.filter((e) => e.session_id === session.id),
          ).flatMap((item) =>
            item.type === "event" &&
            item.value.kind === "approval" &&
            !item.resolved
              ? [{ request: item.value, tool: item.approvalTool }]
              : [],
          )
        : [],
    [events, session, active, preparingHistory],
  );
  const prediction = useComposerPrediction(
    JSON.stringify([hostId, projectId, session?.id, agentId]),
    session?.id,
    agentId,
    composerPrediction,
  );
  const predictionBlocked =
    session?.status !== "completed" ||
    !modelReady ||
    !available ||
    preparingHistory ||
    !!openingSession ||
    stopping ||
    queueEditing ||
    !!pendingQuestions.length ||
    !!pendingApprovals.length ||
    !!submittingApproval ||
    ["opening", "restoring", "error", "unknown"].includes(
      liveSessionState ?? "",
    );
  useEffect(() => {
    stopGeneration.current++;
    setStopping(false);
  }, [draftKey, active]);
  const workingStatus = useMemo(
    () =>
      executionStatus(
        session,
        events,
        connected,
        stopping,
        sendingInCurrentScope,
      ),
    [session, events, connected, stopping, sendingInCurrentScope],
  );
  const repeatedOutput = useMemo(
    () =>
      !!session &&
      session.status === "running" &&
      !session.archived &&
      connected &&
      !preparingHistory &&
      !stopping &&
      hasRepeatedOutput(events, session.id),
    [events, session, connected, preparingHistory, stopping],
  );
  async function stop() {
    if (stopping) return;
    const generation = ++stopGeneration.current;
    setStopping(true);
    try {
      if ((await cancel()) === false && stopGeneration.current === generation)
        setStopping(false);
    } catch {
      if (stopGeneration.current === generation) setStopping(false);
    }
  }
  useLayoutEffect(() => {
    const saved = positions.get(positionScope);
    setVisibleHistoryScope(null);
    follow.current = saved?.follow ?? true;
    setAway(!follow.current);
  }, [positionScope, positions]);
  const previousHistoryLayout = useRef<
    | {
        scope: string;
        first?: number;
        height: number;
      }
    | undefined
  >(undefined);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const previous = previousHistoryLayout.current;
    if (
      previous?.scope === positionScope &&
      previous.first !== undefined &&
      events[0]?.seq < previous.first &&
      !follow.current
    ) {
      el.scrollTop += el.scrollHeight - previous.height;
      positions.set(positionScope, { top: el.scrollTop, follow: false });
    }
    previousHistoryLayout.current = {
      scope: positionScope,
      first: events[0]?.seq,
      height: el.scrollHeight,
    };
  }, [events, positionScope, positions]);
  const liveTurnRef = useRef(Boolean(active || sendingInCurrentScope));
  liveTurnRef.current = Boolean(active || sendingInCurrentScope);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const scrollToLatest = () => {
      if (follow.current) el.scrollTo({ top: el.scrollHeight });
    };
    scrollToLatest();
    if (typeof ResizeObserver === "undefined") return;
    let prevScrollHeight = el.scrollHeight;
    let prevClientHeight = el.clientHeight;
    const observer = new ResizeObserver(() => {
      const nextScrollHeight = el.scrollHeight;
      const nextClientHeight = el.clientHeight;
      const contentChanged = nextScrollHeight !== prevScrollHeight;
      const viewportChanged = nextClientHeight !== prevClientHeight;
      prevScrollHeight = nextScrollHeight;
      prevClientHeight = nextClientHeight;
      if (!follow.current) return;
      // When only the scroll viewport resized while idle (e.g. Composer grew/shrank
      // from adding or removing an annotation/quote chip), keep scrollTop anchored
      // so the message being read or annotated does not jump.
      if (
        !contentChanged &&
        viewportChanged &&
        prevClientHeight > 0 &&
        !liveTurnRef.current
      ) {
        return;
      }
      el.scrollTo({ top: nextScrollHeight });
    });
    observer.observe(el);
    const content = el.querySelector(".messages, .welcome");
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, [hostId, session?.id, events]);
  useLayoutEffect(() => {
    if (historyLoading) {
      setVisibleHistoryScope(null);
      return;
    }
    if (visibleHistoryScope === positionScope) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const el = scroller.current;
        if (el) {
          const saved = positions.get(positionScope);
          el.scrollTop = follow.current ? el.scrollHeight : (saved?.top ?? 0);
        }
        setVisibleHistoryScope(positionScope);
        setAway(!follow.current);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [
    historyLoading,
    historyScope,
    visibleHistoryScope,
    events,
    positionScope,
    positions,
  ]);
  useEffect(() => {
    if (!preparingHistory) onHistoryReady?.();
  }, [preparingHistory, historyScope, onHistoryReady]);
  const lastViewportFill = useRef<string | null>(null);
  const inFlightAutoCursor = useRef<string | null>(null);
  const wasEarlierLoading = useRef(earlierHistoryLoading);
  const [stalledCursor, setStalledCursor] = useState<string | null>(null);
  const currentHistoryCursor = JSON.stringify([positionScope, events[0]?.seq]);

  function triggerAutoLoadEarlier(cursor: string) {
    if (
      !loadEarlierHistory ||
      !hasEarlierHistory ||
      earlierHistoryLoading ||
      lastViewportFill.current === cursor
    )
      return;
    lastViewportFill.current = cursor;
    inFlightAutoCursor.current = cursor;
    setStalledCursor(null);
    void loadEarlierHistory();
  }

  useEffect(() => {
    if (wasEarlierLoading.current && !earlierHistoryLoading) {
      if (inFlightAutoCursor.current === currentHistoryCursor) {
        setStalledCursor(currentHistoryCursor);
      }
      inFlightAutoCursor.current = null;
    }
    wasEarlierLoading.current = earlierHistoryLoading;
  }, [earlierHistoryLoading, currentHistoryCursor]);

  useEffect(() => {
    setStalledCursor((prev) =>
      prev && prev !== currentHistoryCursor ? null : prev,
    );
  }, [currentHistoryCursor]);

  const lastTurnNavFill = useRef<string | null>(null);
  useEffect(() => {
    if (
      !autoFillTurnNavigator ||
      preparingHistory ||
      settingsOpen ||
      !connected ||
      !hasEarlierHistory ||
      earlierHistoryLoading ||
      !loadEarlierHistory ||
      events.length === 0 ||
      turnEntries.length >= TURN_PAGE_SIZE ||
      lastTurnNavFill.current === positionScope
    )
      return;
    lastTurnNavFill.current = positionScope;
    void loadEarlierHistory(TURN_PAGE_SIZE - turnEntries.length);
  }, [
    autoFillTurnNavigator,
    preparingHistory,
    settingsOpen,
    connected,
    hasEarlierHistory,
    earlierHistoryLoading,
    loadEarlierHistory,
    events.length,
    turnEntries.length,
    positionScope,
  ]);
  useEffect(() => {
    const el = scroller.current;
    if (
      !el ||
      preparingHistory ||
      settingsOpen ||
      !connected ||
      !hasEarlierHistory ||
      earlierHistoryLoading ||
      !loadEarlierHistory
    )
      return;
    // Event pages can collapse to just a few visible lines. A short transcript
    // cannot scroll out of the follow threshold to request a page. Fill enough
    // space for an upward scroll to enter history-reading mode.
    // Keep a failed/non-advancing cursor attempted until an explicit retry moves
    // it forward; resize notifications must not cause an automatic retry loop.
    const cursor = currentHistoryCursor;
    let active = true;
    const fillViewport = () => {
      if (
        !active ||
        document.visibilityState === "hidden" ||
        el.clientHeight <= 0
      )
        return;
      const needsViewportFill =
        el.scrollHeight - el.clientHeight < FOLLOW_THRESHOLD;
      const needsTopPrefetch =
        !follow.current && el.scrollTop < Math.max(320, el.clientHeight * 0.65);
      if (!needsViewportFill && !needsTopPrefetch) return;
      triggerAutoLoadEarlier(cursor);
    };
    fillViewport();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(fillViewport);
    observer?.observe(el);
    const content = el.querySelector(".messages");
    if (content) observer?.observe(content);
    document.addEventListener("visibilitychange", fillViewport);
    return () => {
      active = false;
      observer?.disconnect();
      document.removeEventListener("visibilitychange", fillViewport);
    };
  }, [
    preparingHistory,
    settingsOpen,
    connected,
    hasEarlierHistory,
    earlierHistoryLoading,
    loadEarlierHistory,
    positionScope,
    events,
  ]);
  async function submit(
    prompt: string,
    options?: {
      preserveDraft?: boolean;
      beforeSend?: (sessionId: string) => Promise<void>;
    },
  ): Promise<boolean> {
    if (
      !prompt.trim() ||
      interactionLocked ||
      drafts.isFrozen(draftKey) ||
      editingScope.current !== draftKey ||
      (!options?.preserveDraft && !drafts.isCurrent(draftKey, draft)) ||
      sending ||
      queueEditing ||
      !connected ||
      !available ||
      !modelReady ||
      liveSessionState === "opening" ||
      liveSessionState === "restoring" ||
      session?.archived
    )
      return false;
    const submitted: Submission = {
      key: draftKey,
      scope: submissionScope,
      draft,
      hostId,
      projectId,
      projectPath,
      agentId,
      preserveDraft: options?.preserveDraft,
    };
    submission.current = submitted;
    setSending(true);
    try {
      const effectiveSelection =
        activeProviderSelection ?? resolvedProvider.selection;
      const effectiveName =
        session?.provider_name ?? resolvedProvider.name ?? null;
      const accepted = await send(
        prompt,
        model,
        effort,
        permissionMode,
        effectiveSelection ?? undefined,
        effectiveSelection ? effectiveName : undefined,
        submissionCallbacks(
          drafts,
          hostId,
          submitted,
          options?.beforeSend,
          confirmIndependentSend,
        ),
      );
      if (accepted) {
        if (!submitted.preserveDraft) {
          clearSubmittedDraft(
            drafts,
            submitted.key,
            submitted.draft,
            submitted.hostId,
            submitted.projectId,
          );
        }
        follow.current = true;
        setAway(false);
        positions.delete(positionScope);
        return true;
      }
      return false;
    } finally {
      setSending(false);
    }
  }
  const submitDirectRef = useRef((prompt: string) =>
    submit(prompt, { preserveDraft: true }),
  );
  submitDirectRef.current = (prompt: string) =>
    submit(prompt, { preserveDraft: true });
  useEffect(() => {
    if (!registerDirectSubmit) return;
    registerDirectSubmit((prompt: string) => submitDirectRef.current(prompt));
    return () => registerDirectSubmit(null);
  }, [registerDirectSubmit]);
  async function decide(id: string, allow: boolean) {
    const key = JSON.stringify([draftKey, id]);
    if (
      !connected ||
      stopping ||
      submittingApproval ||
      approvalSubmissions.current.has(key) ||
      !pendingApprovals.some(({ request }) => request.request_id === id)
    )
      return;
    const submission = { scope: draftKey, id };
    approvalSubmissions.current.add(key);
    setApproving(submission);
    try {
      await approve(id, allow);
    } finally {
      approvalSubmissions.current.delete(key);
      setApproving((current) => (current === submission ? null : current));
    }
  }
  async function answer(
    id: string,
    answers: import("./protocol").QuestionAnswer[] | null,
  ) {
    const key = JSON.stringify([draftKey, id]);
    if (
      !answerQuestion ||
      !connected ||
      stopping ||
      submittingApproval ||
      approvalSubmissions.current.has(key) ||
      !pendingQuestions.some((question) => question.request_id === id)
    )
      return;
    const submission = { scope: draftKey, id };
    approvalSubmissions.current.add(key);
    setApproving(submission);
    try {
      await answerQuestion(id, answers);
    } finally {
      approvalSubmissions.current.delete(key);
      setApproving((current) => (current === submission ? null : current));
    }
  }
  const hostName = hosts.find((host) => host.id === hostId)?.name ?? "主机";
  const taskDock = useComposerTaskDock(
    draftKey,
    session ? subagents : undefined,
    settingsOpen,
  );
  useStatusIssues([
    {
      id: `connection:${hostId}`,
      title: `${hostName} ${connectionLost ? "连接已断开" : "暂时无法连接"}`,
      error: !connected && !connecting ? (connectionError ?? "") : "",
      action: reconnect ? { label: "重新连接", run: reconnect } : undefined,
    },
    {
      id: `agent-session:${draftKey}`,
      title: "对话状态待确认",
      error:
        session &&
        connected &&
        !session.agent_close_pending &&
        liveSessionState &&
        ["error", "unknown"].includes(liveSessionState)
          ? agentSessionError || agentSessionLabels[liveSessionState]
          : "",
      action:
        liveSessionState === "unknown"
          ? reconnect
            ? { label: "重新连接", run: reconnect }
            : undefined
          : (reopenAgentSession ?? reconnect)
            ? {
                label: !available ? "重新检测并打开" : "重新打开",
                run: (reopenAgentSession ?? reconnect)!,
              }
            : undefined,
    },
    {
      id: `preferences:${hostId}:${agentId}:${projectId}`,
      title: "模型参数未能保存",
      error: preferences.error,
    },
    {
      id: `repeated-output:${draftKey}`,
      title: "检测到重复输出",
      level: "warning",
      error: repeatedOutput ? "回复内容似乎在重复，可停止任务后重试。" : "",
      pending: stopping,
      action: { label: "停止当前任务", run: stop },
    },
    {
      id: `inline-refs:${hostId}`,
      title: "文件操作未完成",
      error: inlineRefError,
      action: { label: "知道了", run: () => setInlineRefError("") },
    },
  ]);
  const ambientMotion = useResolvedAmbientMotion();
  const isBlankNewTask =
    !session &&
    events.length === 0 &&
    !preparingHistory &&
    !sending &&
    !concealSubmitted;
  const runStartedAtMap = useRef<Map<string, number>>(new Map());
  const prevSessionStatus = useRef<{ key: string; status: string } | null>(
    null,
  );
  const [completionGlint, setCompletionGlint] = useState(0);
  useEffect(() => {
    const sid = session?.id;
    const status = session?.status;
    if (!sid || !status || historyLoading) {
      return;
    }
    const runKey = `${hostId}:${sid}`;
    const prev = prevSessionStatus.current;
    prevSessionStatus.current = { key: runKey, status };

    if (status === "running") {
      if (!runStartedAtMap.current.has(runKey)) {
        if (runStartedAtMap.current.size >= 64) {
          const oldest = runStartedAtMap.current.keys().next().value;
          if (oldest !== undefined) runStartedAtMap.current.delete(oldest);
        }
        runStartedAtMap.current.set(runKey, Date.now());
      }
      return;
    }
    if (status === "completed") {
      const startedAt = runStartedAtMap.current.get(runKey);
      runStartedAtMap.current.delete(runKey);
      const transitionedLive =
        prev?.key === runKey &&
        (prev.status === "running" || prev.status === "waiting");
      if (
        transitionedLive &&
        startedAt !== undefined &&
        ambientMotion.enabled &&
        !settingsOpen &&
        Date.now() - startedAt >= 15_000
      ) {
        setCompletionGlint((count) => count + 1);
      }
      return;
    }
    if (status !== "waiting") {
      runStartedAtMap.current.delete(runKey);
    }
  }, [
    hostId,
    session?.id,
    session?.status,
    historyLoading,
    ambientMotion.enabled,
    settingsOpen,
  ]);
  useEffect(() => {
    setCompletionGlint(0);
  }, [session?.id]);
  useEffect(() => {
    if (completionGlint === 0) return;
    const timer = window.setTimeout(() => setCompletionGlint(0), 950);
    return () => window.clearTimeout(timer);
  }, [completionGlint]);
  const wasBlankNewTask = useRef(false);
  const exitingFromSend = useRef(false);
  const sendTargetDraftKey = useRef<string | null>(null);
  if (isBlankNewTask) {
    wasBlankNewTask.current = true;
    exitingFromSend.current = false;
    sendTargetDraftKey.current = null;
  } else if (wasBlankNewTask.current) {
    wasBlankNewTask.current = false;
    exitingFromSend.current = sending || concealSubmitted;
    sendTargetDraftKey.current =
      exitingFromSend.current && draftKey !== "new-task" ? draftKey : null;
  } else if (exitingFromSend.current && draftKey !== "new-task") {
    if (
      sendTargetDraftKey.current === null &&
      (sending || concealSubmitted || submission.current?.key === draftKey)
    ) {
      sendTargetDraftKey.current = draftKey;
    } else if (draftKey !== sendTargetDraftKey.current) {
      exitingFromSend.current = false;
    }
  }
  const instantWelcomeExit = !isBlankNewTask && !exitingFromSend.current;
  const showWelcomeEffect = ambientMotion.enabled && isBlankNewTask;
  const workingStatusAnimated =
    Boolean(workingStatus) &&
    connected &&
    (session?.status !== "waiting" || stopping);
  const syncWorkingDotsVisible = useCallback(() => {
    if (!workingStatusAnimated) {
      setWorkingDotsVisible(false);
      return;
    }
    setWorkingDotsVisible(
      measureWorkingDotsVisible(scroller.current, workingStatusRef.current),
    );
  }, [workingStatusAnimated]);
  useLayoutEffect(() => {
    syncWorkingDotsVisible();
    const scrollerEl = scroller.current;
    const statusEl = workingStatusRef.current;
    if (!scrollerEl || !statusEl || !workingStatusAnimated) return;
    const intersection =
      typeof IntersectionObserver === "undefined"
        ? undefined
        : new IntersectionObserver(() => syncWorkingDotsVisible(), {
            root: scrollerEl,
            threshold: [0, 0.1, 0.5, 1],
          });
    intersection?.observe(statusEl);
    const resize =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(() => syncWorkingDotsVisible());
    resize?.observe(scrollerEl);
    const messagesEl = scrollerEl.querySelector(".messages");
    if (messagesEl) resize?.observe(messagesEl);
    return () => {
      intersection?.disconnect();
      resize?.disconnect();
    };
  }, [
    syncWorkingDotsVisible,
    workingStatusAnimated,
    workingStatus,
    events,
    preparingHistory,
    pendingApprovals.length,
    pendingQuestions.length,
    positionScope,
  ]);
  const readingWidth = useReadingWidth();
  const showRunningStream =
    ambientMotion.enabled &&
    Boolean(active) &&
    connected &&
    (session?.status !== "waiting" || stopping) &&
    !workingDotsVisible &&
    !isBlankNewTask &&
    !preparingHistory &&
    !historyLoading &&
    !settingsOpen &&
    pendingApprovals.length === 0 &&
    pendingQuestions.length === 0;
  return (
    <section
      className="conversation"
      ref={root}
      data-preparing={!connected && (connecting || !connectionError)}
      data-ambient-motion={ambientMotion.enabled ? "on" : "off"}
      data-ambient-effect={ambientMotion.resolved}
      data-reading-width={readingWidth}
    >
      <div
        className="conversation-focus-ambient"
        data-welcome={isBlankNewTask}
        aria-hidden="true"
      />
      {completionGlint > 0 && ambientMotion.enabled && (
        <div
          key={completionGlint}
          className="conversation-completion-glint"
          aria-hidden="true"
        />
      )}
      <WelcomeSnowStage
        spotlightActive={isBlankNewTask}
        effect={ambientMotion.activeEffect}
        effectActive={showWelcomeEffect}
        instantExit={instantWelcomeExit}
        paused={settingsOpen}
        stageRef={root}
        onHide={() => {
          setAmbientMotionEnabled(false);
        }}
      />
      <div
        className="conversation-history"
        data-turn-navigation={showTurnNavigation}
      >
        <div
          className={`conversation-scroll${events.length === 0 ? " empty" : ""}`}
          ref={scroller}
          aria-busy={preparingHistory}
          data-history-loading={preparingHistory}
          onWheel={(event) => {
            if (
              preparingHistory ||
              event.deltaY >= 0 ||
              !hasEarlierHistory ||
              earlierHistoryLoading ||
              !connected ||
              settingsOpen
            )
              return;
            const el = scroller.current;
            if (el && el.scrollTop <= Math.max(320, el.clientHeight * 0.65)) {
              triggerAutoLoadEarlier(currentHistoryCursor);
            }
          }}
          onScroll={() => {
            if (preparingHistory) return;
            const el = scroller.current!;
            follow.current =
              el.scrollHeight - el.scrollTop - el.clientHeight <
              FOLLOW_THRESHOLD;
            positions.set(positionScope, {
              top: el.scrollTop,
              follow: follow.current,
            });
            setAway(!follow.current);
            syncWorkingDotsVisible();
            if (
              !follow.current &&
              hasEarlierHistory &&
              !earlierHistoryLoading &&
              connected &&
              !settingsOpen &&
              el.scrollTop < Math.max(320, el.clientHeight * 0.65)
            ) {
              triggerAutoLoadEarlier(currentHistoryCursor);
            }
          }}
        >
          {events.length === 0 ? (
            <div className="welcome" aria-hidden={preparingHistory}>
              <h1>{projectName ? "从一个想法开始" : "开始一项新任务"}</h1>
              <p>
                {projectName
                  ? `在 ${projectName} 中与 ${agentName} 一起工作。`
                  : supportsManagedWorkspaces
                    ? `直接输入即可与 ${agentName} 一起工作，或按需选择项目。`
                    : `选择本地或远程项目，与 ${agentName} 一起工作。`}
              </p>
              {!text.trim() && (
                <div className="suggestions">
                  {(projectName
                    ? ["梳理项目结构", "帮我实现一个功能", "检查最近的改动"]
                    : [
                        "帮我调研一个技术问题",
                        "写一段自动化脚本",
                        "整理今天的待办计划",
                      ]
                  ).map((s) => (
                    <button
                      key={s}
                      disabled={
                        (!projectName && !supportsManagedWorkspaces) ||
                        !!session?.archived
                      }
                      onClick={() => {
                        setText(s);
                        root.current
                          ?.querySelector<HTMLElement>(
                            '[aria-label="任务输入"]',
                          )
                          ?.focus();
                      }}
                    >
                      {s}
                      <ArrowUp size={14} />
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="messages" aria-hidden={preparingHistory}>
              {hasEarlierHistory &&
                (earlierHistoryLoading ||
                  stalledCursor === currentHistoryCursor) && (
                  <div className="earlier-history">
                    {earlierHistoryLoading ? (
                      <WorkingStatus label="正在加载更早内容…" animated />
                    ) : (
                      <button
                        type="button"
                        className="ui-btn ui-btn--subtle ui-btn--sm"
                        onClick={() => {
                          setStalledCursor(null);
                          void loadEarlierHistory?.();
                        }}
                      >
                        加载之前的记录
                      </button>
                    )}
                  </div>
                )}
              <ImageGallery
                scope={historyScope}
                active={!settingsOpen && !preparingHistory}
              >
                <MessageActionsProvider value={messageActions}>
                  <TurnTranscript
                    key={JSON.stringify([hostId, session?.id])}
                    events={events}
                    turns={turns}
                    askInSideChat={quoteInSideChat}
                  >
                    {(item, { turn, isLatestTurn }) =>
                      item.type === "user" ? (
                        <UserMessage
                          key={item.key}
                          text={item.text}
                          at={item.at}
                          hostId={hostId}
                          projectId={projectId}
                          projectPath={project?.path}
                          sessionId={session?.id}
                          connected={connected}
                          active={!settingsOpen && !preparingHistory}
                          quoteSource="side"
                          scheduledTrigger={item.scheduledTrigger}
                          onInspectSchedule={onInspectSchedule}
                          onScheduleMessage={scheduleUserMessage}
                        />
                      ) : item.type === "assistant" ? (
                        <Fragment key={`${historyScope}:${item.key}`}>
                          <AnnotatedMessage
                            message={item.key}
                            text={item.text}
                            entries={annotations}
                            enabled={
                              !settingsOpen &&
                              !preparingHistory &&
                              !sendingInCurrentScope &&
                              !queueEditing &&
                              !session?.archived
                            }
                            onSave={saveAnnotation}
                            onRemove={removeAnnotation}
                            quoteInComposer={quoteInComposer}
                            askInSideChat={quoteInSideChat}
                          />
                          <CanvasManifestPreviews
                            text={item.text}
                            messageKey={item.key}
                            latestCanvasMessageByPath={
                              latestCanvasMessageByPath
                            }
                            reloadVersion={canvasReloadVersion}
                            streaming={Boolean(
                              isLatestTurn &&
                              active &&
                              turn.visible.at(-1)?.key === item.key,
                            )}
                          />
                        </Fragment>
                      ) : item.type === "tool_images" ? (
                        <ToolImages
                          key={item.key}
                          images={item.images}
                          active={!settingsOpen && !preparingHistory}
                        />
                      ) : item.type === "tool" ? (
                        <ToolRow
                          key={item.key}
                          tool={item}
                          projectPath={project?.path}
                          onOpenSubagents={openSubagents}
                          loadContext={
                            session
                              ? { hostId, sessionId: session.id }
                              : undefined
                          }
                        />
                      ) : item.type === "tools" ? (
                        <ToolGroup
                          key={item.key}
                          tools={item.tools}
                          unrecovered={item.unrecovered}
                          projectPath={project?.path}
                          onOpenSubagents={openSubagents}
                          loadContext={
                            session
                              ? { hostId, sessionId: session.id }
                              : undefined
                          }
                        />
                      ) : (
                        (() => {
                          const v = item.value;
                          if (v.kind === "schedule_action")
                            return (
                              <ScheduleActionCard
                                key={item.key}
                                event={v}
                                liveTask={scheduledTasksById?.get(v.task_id)}
                                onInspect={onInspectSchedule}
                                onRunNow={onRunScheduleNow}
                                onToggleEnabled={onToggleScheduleEnabled}
                              />
                            );
                          if (v.kind === "turn_changes" && openTurnChanges)
                            return (
                              <TurnChangesCard
                                key={`${hostId}:${session?.id}:${item.key}`}
                                hostId={hostId}
                                sessionId={session?.id ?? ""}
                                workspaceId={conversationKey}
                                openBlockingSideChat={openBlockingSideChat}
                                canUndo={
                                  connected &&
                                  !!session &&
                                  !["running", "waiting"].includes(
                                    session.status,
                                  ) &&
                                  latestTurnRequestId === v.changes.request_id
                                }
                                changes={v.changes}
                                open={(path) =>
                                  openTurnChanges(v.changes, path)
                                }
                              />
                            );
                          if (v.kind === "question")
                            return (
                              <QuestionCard
                                key={item.key}
                                request={v}
                                resolved={item.resolved}
                                answers={
                                  item.type === "event"
                                    ? item.answers
                                    : undefined
                                }
                                cancelled={
                                  item.type === "event"
                                    ? item.cancelled
                                    : undefined
                                }
                                record
                                onAnswer={() => {}}
                              />
                            );
                          if (v.kind === "approval")
                            return (
                              <ApprovalCard
                                key={item.key}
                                request={v}
                                resolved={item.resolved}
                                decision={item.decision}
                                tool={item.approvalTool}
                                presentation="record"
                                projectPath={project?.path}
                                loadContext={
                                  session
                                    ? { hostId, sessionId: session.id }
                                    : undefined
                                }
                                onDecision={(allow) =>
                                  void decide(v.request_id, allow)
                                }
                              />
                            );
                          if (v.kind === "state" && v.message) {
                            if (v.status === "failed") {
                              const turnItems = turn.segments.flatMap(
                                (segment) => segment.items,
                              );
                              const lastFailed = [...turnItems]
                                .reverse()
                                .find(
                                  (entry) =>
                                    entry.type === "event" &&
                                    entry.value.kind === "state" &&
                                    entry.value.status === "failed" &&
                                    !!entry.value.message,
                                );
                              const canAct =
                                isLatestTurn &&
                                lastFailed?.key === item.key &&
                                !active &&
                                !sendingInCurrentScope &&
                                !stopping &&
                                !queueEditing &&
                                !preparingHistory &&
                                !session?.archived &&
                                !["opening", "restoring"].includes(
                                  liveSessionState ?? "",
                                );
                              let recoveryAction:
                                TurnErrorRecoveryAction | undefined;
                              if (canAct) {
                                const parsed = parseTurnError(v.message);
                                if (
                                  parsed.category === "auth" &&
                                  openModelSettings
                                ) {
                                  recoveryAction = {
                                    label: "模型设置",
                                    onClick: openModelSettings,
                                  };
                                } else if (
                                  parsed.category !== "context" &&
                                  connected &&
                                  available &&
                                  modelReady
                                ) {
                                  const itemIdx = turnItems.indexOf(item);
                                  const priorItems =
                                    itemIdx >= 0
                                      ? turnItems.slice(0, itemIdx)
                                      : turnItems;
                                  const hasPriorProgress = priorItems.some(
                                    (prior) =>
                                      prior.type === "tool" ||
                                      prior.type === "tools" ||
                                      prior.type === "tool_images" ||
                                      prior.type === "assistant" ||
                                      (prior.type === "event" &&
                                        (prior.value.kind === "turn_changes" ||
                                          ((prior.value.kind === "approval" ||
                                            prior.value.kind === "question") &&
                                            !!prior.resolved))),
                                  );
                                  if (hasPriorProgress) {
                                    recoveryAction = {
                                      label: "继续",
                                      onClick: () =>
                                        void submit("继续", {
                                          preserveDraft: true,
                                        }),
                                    };
                                  } else if (turn.user?.text) {
                                    const retryPrompt = turn.user.text;
                                    recoveryAction = {
                                      label: "重试",
                                      onClick: () =>
                                        void submit(retryPrompt, {
                                          preserveDraft: true,
                                        }),
                                    };
                                  }
                                }
                              }
                              return (
                                <TurnErrorRow
                                  key={item.key}
                                  message={v.message}
                                  action={recoveryAction}
                                  duration={
                                    turn.durationCompact &&
                                    turn.durationCompact !== "0s"
                                      ? turn.durationCompact
                                      : undefined
                                  }
                                  stepCount={turn.stepCount}
                                  usage={turn.usage}
                                />
                              );
                            }
                            return (
                              <div className="notice" key={item.key}>
                                {v.message}
                              </div>
                            );
                          }
                          if (v.kind === "notice")
                            return (
                              <div className="notice" key={item.key}>
                                {v.text}
                              </div>
                            );
                          return null;
                        })()
                      )
                    }
                  </TurnTranscript>
                </MessageActionsProvider>
              </ImageGallery>
              {workingStatus && (
                <WorkingStatus
                  ref={workingStatusRef}
                  label={workingStatus}
                  animated={workingStatusAnimated}
                />
              )}
            </div>
          )}
        </div>
        {showTurnNavigation && (
          <TurnNavigator
            key={positionScope}
            entries={turnEntries}
            scroller={scroller}
            onNavigate={(top) => {
              const el = scroller.current;
              const maxScroll = el
                ? Math.max(0, el.scrollHeight - el.clientHeight)
                : 0;
              const targetTop = Math.min(Math.max(0, top), maxScroll);
              const nearTail = maxScroll - targetTop < FOLLOW_THRESHOLD;
              follow.current = nearTail;
              setAway(!nearTail);
              positions.set(positionScope, {
                top: targetTop,
                follow: nearTail,
              });
              el?.scrollTo({ top: targetTop });
              syncWorkingDotsVisible();
              requestAnimationFrame(syncWorkingDotsVisible);
            }}
            hasEarlierHistory={hasEarlierHistory}
            earlierHistoryLoading={earlierHistoryLoading}
            onLoadEarlier={
              loadEarlierHistory
                ? (minTurns) => {
                    if (!follow.current) {
                      positions.set(positionScope, {
                        top: scroller.current?.scrollTop ?? 0,
                        follow: false,
                      });
                    }
                    void loadEarlierHistory(minTurns);
                  }
                : undefined
            }
          />
        )}
      </div>
      <div className="composer-wrap">
        {pendingQuestions.length > 0 && (
          <section
            className="approval-dock question-dock"
            data-multi={pendingQuestions.length > 1 ? "true" : undefined}
            aria-label="待回答问题"
          >
            {pendingQuestions.map((question) => (
              <QuestionCard
                key={JSON.stringify([draftKey, question.request_id])}
                request={question}
                disabled={
                  !connected ||
                  stopping ||
                  !!submittingApproval ||
                  !answerQuestion
                }
                busy={submittingApproval === question.request_id}
                onAnswer={(answers) =>
                  void answer(question.request_id, answers)
                }
              />
            ))}
          </section>
        )}
        {pendingApprovals.length > 0 && (
          <section
            className="approval-dock"
            data-multi={pendingApprovals.length > 1 ? "true" : undefined}
            aria-label="待审批操作"
          >
            {pendingApprovals.length > 1 && (
              <p className="approval-dock-count">
                {pendingApprovals.length} 项操作等待确认
              </p>
            )}
            {pendingApprovals.map(({ request, tool }) => (
              <ApprovalCard
                key={JSON.stringify([draftKey, request.request_id])}
                request={request}
                tool={tool}
                projectPath={project?.path}
                disabled={!connected || stopping || !!submittingApproval}
                busy={submittingApproval === request.request_id}
                loadContext={
                  session ? { hostId, sessionId: session.id } : undefined
                }
                onDecision={(allow) => void decide(request.request_id, allow)}
              />
            ))}
          </section>
        )}
        <div className="composer-context">
          {session && (
            <>
              <ComposerTaskTriggers
                dock={taskDock}
                mainRunning={
                  Boolean(workingStatus) &&
                  connected &&
                  (session.status !== "waiting" || stopping)
                }
              />
              <ComposerTaskDrawer
                dock={taskDock}
                onOpenSubagents={openSubagents}
                onOpenSubagent={openSubagent}
              />
            </>
          )}
          {!connected && (connecting || !connectionError) && text.trim() && (
            <WorkingStatus label="正在准备…" animated />
          )}
          {openingSession && (
            <div className="agent-session-opening">
              <WorkingStatus
                label={agentSessionLabels[liveSessionState!]}
                animated
              />
            </div>
          )}
          {away && !openingSession && (
            <FloatingPill
              className="return-latest"
              aria-label="回到最新"
              title="回到最新"
              onClick={() => {
                follow.current = true;
                setAway(false);
                positions.delete(positionScope);
                scroller.current?.scrollTo({
                  top: scroller.current.scrollHeight,
                });
                setWorkingDotsVisible(true);
                requestAnimationFrame(syncWorkingDotsVisible);
              }}
            >
              <ArrowDown size={14} />
              <span>回到最新</span>
            </FloatingPill>
          )}

          {!session && (
            <div className="task-context-pickers">
              {selectTaskHost && (
                <TaskHostPicker
                  hostId={hostId}
                  hosts={hosts}
                  disabled={sending}
                  hostConnectionStatus={hostConnectionStatus}
                  onSelect={selectTaskHost}
                />
              )}
              <TaskProjectPicker
                project={project}
                projects={projects}
                hosts={hosts}
                hostId={selectTaskHost ? hostId : undefined}
                allowProjectless={supportsManagedWorkspaces}
                disabled={sending}
                onSelect={selectTaskProject}
                onClearProject={clearTaskProject}
                onAddProject={openProject}
              />
            </div>
          )}
          {!session && draft.skillCreator && !projectName && (
            <div className="skill-creator-context">
              <span>先选择工作目录，再描述要创建的技能。</span>
              <Button
                variant="subtle"
                size="xs"
                disabled={sending}
                onClick={openProject}
              >
                选择工作目录
              </Button>
            </div>
          )}
          {!session && selectAgent && agents.length > 1 ? (
            <div className="agent-picker">
              <Select
                label="Code Agent"
                value={agentId}
                options={agents
                  .filter((a) => a.available || a.id === agentId)
                  .map((a) => ({
                    value: a.id,
                    label: a.name,
                    description: a.available ? undefined : "暂不可用",
                  }))}
                onChange={selectAgent}
                disabled={
                  sending || !connected || !agents.some((a) => a.available)
                }
                compact
                minMenuWidth={180}
              />
            </div>
          ) : (
            <span className="agent-badge" title={agentName}>
              {agentId === "claude" ? (
                <span className="claude-mark" aria-hidden="true">
                  ✳
                </span>
              ) : (
                <Bot size={15} aria-hidden="true" />
              )}
              <span>{agentName}</span>
            </span>
          )}
        </div>
        {session &&
          connected &&
          !session.archived &&
          !session.agent_close_pending &&
          ((liveSessionState &&
            ["error", "unknown"].includes(liveSessionState)) ||
            !available) && (
            <NoticeBanner
              className="agent-session-recovery-banner"
              tone={liveSessionState === "error" ? "danger" : "warning"}
              action={
                <div className="agent-session-recovery-actions">
                  {(liveSessionState === "unknown"
                    ? reconnect
                    : (reopenAgentSession ?? reconnect)) && (
                    <Button
                      variant="subtle"
                      size="xs"
                      onClick={() =>
                        (liveSessionState === "unknown"
                          ? reconnect
                          : (reopenAgentSession ?? reconnect))?.()
                      }
                    >
                      {liveSessionState === "unknown"
                        ? "重新连接"
                        : !available
                          ? "重新检测并打开"
                          : "重新打开"}
                    </Button>
                  )}
                  {!available && openEnvironmentSettings && (
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={openEnvironmentSettings}
                    >
                      环境设置
                    </Button>
                  )}
                </div>
              }
            >
              {liveSessionState &&
              ["error", "unknown"].includes(liveSessionState)
                ? agentSessionError || agentSessionLabels[liveSessionState]
                : `${agentName} 暂不可用${agent?.detail ? `：${agent.detail}` : ""}`}
            </NoticeBanner>
          )}
        <MessageQueue
          confirmQueuedSend={confirmQueuedSend}
          key={`${hostId}:${session?.id}`}
          hostId={hostId}
          sessionId={session?.id}
          connected={connected}
          active={!settingsOpen}
          revision={String(sending)}
          running={!!active}
          editingBlocked={sending}
          dispatchedReceipts={dispatchedReceipts}
          latestEventSeq={latestEventSeq}
          captureQueuedPredictionRetirement={captureQueuedPredictionRetirement}
          onEditPending={(pending) =>
            setQueueEdits((previous) => {
              const next = new Map(previous);
              const count = (next.get(draftKey) ?? 0) + (pending ? 1 : -1);
              if (count > 0) next.set(draftKey, count);
              else next.delete(draftKey);
              return next;
            })
          }
          onEdit={(entry) => {
            const current = drafts.get(draftKey);
            const restored = userMessageContent(entry.text);
            const extracted = extractForwardedQuotes(
              restored.text,
              restored.references,
              restored.forwardedQuoteManifest,
            );
            const restoredText =
              extracted.quotes.length > 0 &&
              !restored.annotations.length &&
              !extracted.references.length &&
              (extracted.text === "请结合以上任务分支内容继续。" ||
                extracted.text === "请结合以上侧边聊天内容继续。")
                ? ""
                : extracted.text;
            const scope = composerReferenceScope(
              hostId,
              projectId,
              agentId,
              projectPath,
            );
            const existing = resolveComposerReferences(
              current.references,
              hostId,
              projectId,
              agentId,
              projectPath,
            );
            const restoredOffsetDelta = current.text
              ? restoredText
                ? current.text.length + 2
                : current.text.length
              : 0;
            const combined = [
              ...existing,
              ...extracted.references
                .filter(
                  (item) =>
                    !!item.quoteRef ||
                    !existing.some((old) => old.path === item.path),
                )
                .map((item) => ({
                  ...item,
                  ...(item.quoteRef
                    ? { path: quoteReferencePath(crypto.randomUUID()) }
                    : {}),
                  ...(item.inlineOffset !== undefined
                    ? { inlineOffset: item.inlineOffset + restoredOffsetDelta }
                    : {}),
                })),
            ];
            const combinedAnnotations = [
              ...(current.annotations ?? []),
              ...restored.annotations.map((item) => ({
                ...item,
                id: crypto.randomUUID(),
              })),
            ];
            const combinedQuotes = [
              ...(current.quotes ?? []),
              ...extracted.quotes,
            ];
            const scopedCurrentCanvasTask = readScopedCanvasTask(
              current,
              hostId,
              projectId,
            );
            const scopedRestoredCanvasTask = restored.canvasTask
              ? {
                  ...restored.canvasTask,
                  hostId: restored.canvasTask.hostId ?? hostId,
                  projectId: restored.canvasTask.projectId ?? projectId ?? "",
                }
              : undefined;
            const restoredCanvasMatchesScope =
              !scopedRestoredCanvasTask ||
              canvasTaskMatchesScope(
                scopedRestoredCanvasTask,
                hostId,
                projectId,
              );
            const canvasMerge =
              scopedRestoredCanvasTask && restoredCanvasMatchesScope
                ? mergeCanvasTasks(
                    scopedCurrentCanvasTask,
                    scopedRestoredCanvasTask,
                  )
                : scopedRestoredCanvasTask
                  ? ({
                      ok: false,
                      reason: "different_scope",
                      error:
                        "该画布标注任务属于其他主机或项目，已按原文恢复到输入框。",
                    } as const)
                  : ({ ok: true, task: scopedCurrentCanvasTask } as const);
            const canRestoreBase =
              combined.filter((item) => !item.quoteRef).length <= 20 &&
              combined.filter((item) => !!item.quoteRef).length <=
                MAX_INLINE_QUOTES &&
              combinedQuotes.length <= 20 &&
              !annotationError(combinedAnnotations);
            const canRestoreCanvas = canRestoreBase && canvasMerge.ok;
            // When the structured canvas merge cannot proceed (different canvas,
            // over-limit merge, or unverified scope such as a re-registered SSH
            // hostId), keep the existing draft's canvas chip intact and restore
            // the queued canvas task's full readable markdown into `draft.text`
            // without any v1 trailer so nothing disappears into an invisible draft.
            const restoredTextWithCanvasFallback =
              canRestoreBase && !canvasMerge.ok && restored.canvasTask
                ? [
                    restoredText,
                    restored.rawCanvasTaskPrompt ??
                      formatCanvasTaskPrompt(restored.canvasTask),
                  ]
                    .filter(Boolean)
                    .join("\n\n")
                : restoredText;
            const fallbackEntryText =
              restored.canvasTask &&
              !restored.annotations.length &&
              !extracted.references.length &&
              !extracted.quotes.length
                ? [
                    restoredText,
                    restored.rawCanvasTaskPrompt ??
                      formatCanvasTaskPrompt(restored.canvasTask),
                  ]
                    .filter(Boolean)
                    .join("\n\n")
                : stripCanvasTaskTrailer(entry.text);
            const nextCanvasTaskPatch = patchScopedCanvasTask(
              current,
              hostId,
              projectId,
              canRestoreCanvas ? canvasMerge.task : scopedCurrentCanvasTask,
              !session,
            );
            drafts.update(draftKey, {
              text: [
                current.text,
                canRestoreBase
                  ? restoredTextWithCanvasFallback
                  : fallbackEntryText,
              ]
                .filter(Boolean)
                .join("\n\n"),
              references: {
                scope,
                entries: canRestoreBase ? combined : existing,
              },
              annotations: canRestoreBase
                ? combinedAnnotations
                : current.annotations,
              ...nextCanvasTaskPatch,
              quotes: canRestoreBase
                ? combinedQuotes.length > 0
                  ? combinedQuotes
                  : undefined
                : current.quotes,
            });
            if (editingScope.current === draftKey)
              setComposerFocus((v) => v + 1);
          }}
        />
        <Composer
          ref={composerRef}
          welcomeEffect={ambientMotion.activeEffect}
          winterDecor={
            showWelcomeEffect &&
            pendingApprovals.length === 0 &&
            pendingQuestions.length === 0
          }
          runningStream={showRunningStream}
          winterInstantExit={instantWelcomeExit}
          prediction={prediction.prediction}
          onDismissPrediction={prediction.dismiss}
          predictionBlocked={predictionBlocked}
          quotes={quotes}
          annotations={annotations}
          canvasTask={canvasTask}
          hasContext={
            annotations.length > 0 || quotes.length > 0 || Boolean(canvasTask)
          }
          context={
            annotations.length > 0 || quotes.length > 0 || canvasTask ? (
              <>
                {canvasTask && (
                  <CanvasTaskSummary
                    key={`${draftKey}:canvas`}
                    task={canvasTask}
                    onRemoveAnnotation={removeCanvasTaskAnnotation}
                    onRemoveToken={removeCanvasTaskToken}
                    onClear={() =>
                      drafts.update(
                        draftKey,
                        patchScopedCanvasTask(
                          drafts.get(draftKey),
                          hostId,
                          projectId,
                          undefined,
                          !session,
                        ),
                      )
                    }
                    onFocusComposer={() =>
                      setComposerFocus((value) => value + 1)
                    }
                    disabled={sending || queueEditing || !!session?.archived}
                    active={!settingsOpen}
                  />
                )}
                {annotations.length > 0 && (
                  <AnnotationSummary
                    key={draftKey}
                    entries={annotations}
                    onSave={saveAnnotation}
                    onRemove={removeAnnotation}
                    onClear={() => drafts.update(draftKey, { annotations: [] })}
                    onFocusComposer={() =>
                      setComposerFocus((value) => value + 1)
                    }
                    disabled={sending || queueEditing || !!session?.archived}
                    active={!settingsOpen}
                  />
                )}
                {quotes.length > 0 && (
                  <div
                    className="composer-references side-chat-quotes"
                    aria-label="引用的文本片段"
                  >
                    {quotes.map((quote, index) => (
                      <span key={index}>
                        <details>
                          <summary>
                            <Quote size={14} /> 文本片段
                            {quotes.length > 1 ? ` ${index + 1}` : ""}
                          </summary>
                          <p>{quote}</p>
                        </details>
                        <button
                          type="button"
                          aria-label={`移除文本片段 ${index + 1}`}
                          disabled={
                            sending || queueEditing || !!session?.archived
                          }
                          onClick={() => {
                            const next = quotes.filter((_, i) => i !== index);
                            drafts.update(draftKey, {
                              quotes: next.length ? next : undefined,
                            });
                            setComposerFocus((value) => value + 1);
                          }}
                        >
                          <X size={13} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </>
            ) : null
          }
          focusRequest={composerFocus + (focusRequest ?? 0)}
          skillCreator={draft.skillCreator}
          onRemoveSkillCreator={() =>
            drafts.update(draftKey, { skillCreator: undefined })
          }
          readDraft={() => drafts.get(draftKey)}
          referenceState={draft.references}
          onReferencesChange={(references) =>
            drafts.update(draftKey, { references })
          }
          agent={agentId}
          hostId={hostId}
          projectId={projectId}
          projectPath={projectPath}
          sessionId={session?.id}
          providerSelection={activeProviderSelection}
          connected={connected}
          hidden={settingsOpen}
          disabled={
            (!projectName && !session && !supportsManagedWorkspaces) ||
            !!session?.archived ||
            queueEditing ||
            interactionLocked
          }
          sending={sending}
          concealSubmitted={concealSubmitted}
          value={text}
          onChange={setText}
          onSubmit={submit}
          onOpenSubagents={openSubagents}
          onOpenSideChat={openSideChat}
          onOpenScheduleDialog={
            supportsScheduledTasks && onOpenScheduleDialog
              ? (promptDraft) =>
                  onOpenScheduleDialog({
                    prompt: promptDraft,
                    model: model || undefined,
                    effort: effort || undefined,
                    permissionMode: permissionMode || undefined,
                    providerSelection:
                      activeProviderSelection ??
                      resolvedProvider.selection ??
                      null,
                    providerName:
                      session?.provider_name ??
                      resolvedProvider.name ??
                      undefined,
                  })
              : undefined
          }
          onOpenModelSettings={(target, isCurrent) =>
            modelPicker.current?.openMenu(target, isCurrent) ??
            (modelPicker.current ? null : "无法打开模型设置。")
          }
          placeholder={
            concealSubmitted
              ? "正在发送任务…"
              : !connected
                ? connecting || !connectionError
                  ? "正在准备…"
                  : "暂时无法连接"
                : session?.archived
                  ? "会话已归档，请通过右键菜单取消归档后继续"
                  : projectName || session || supportsManagedWorkspaces
                    ? draft.skillCreator
                      ? "描述你想创建的技能…"
                      : "描述任务，@ 添加引用，/ 调用命令和技能…"
                    : draft.skillCreator
                      ? "先选择工作目录以创建技能"
                      : "先添加或选择一个项目"
          }
          toolbar={(submit, hasContent, localNavigation) => (
            <>
              <PermissionPicker
                key={JSON.stringify([hostId, agentId])}
                hostId={hostId}
                agent={agentId}
                connected={connected}
                hidden={settingsOpen}
                value={permissionMode}
                onChange={preferences.choosePermissionMode}
                disabled={
                  !!active ||
                  sending ||
                  (!projectName && !session && !supportsManagedWorkspaces) ||
                  !!session?.archived
                }
              />
              <UsageIndicator
                key={draftKey}
                events={events}
                sessionId={session?.id}
                hidden={settingsOpen}
              />
              <ModelPicker
                ref={modelPicker}
                onReadyChange={setModelReadiness}
                hostId={hostId}
                projectId={projectId}
                projectPath={projectPath}
                agent={agentId}
                conversationKey={effectiveConversationKey}
                connected={connected}
                settingsOpen={settingsOpen}
                isNewTask={!session}
                preserveUnavailableModel={!!session}
                providerProtocols={agent?.provider_protocols}
                providerLocked={!!session}
                providerSelection={activeProviderSelection}
                lockedProviderName={session?.provider_name ?? null}
                onProviderSelectionChange={preferences.chooseProviderSelection}
                onProviderSelectionFallback={
                  preferences.replaceUnsupportedProviderSelection
                }
                onResolvedProviderChange={setResolvedProvider}
                value={model}
                onChange={preferences.chooseModel}
                onProviderFallback={preferences.replaceUnsupportedModel}
                effort={effort}
                onEffortChange={preferences.chooseEffort}
                onEffortInvalid={preferences.clearUnsupportedEffort}
                disabled={
                  !!active ||
                  sending ||
                  (!projectName && !session && !supportsManagedWorkspaces) ||
                  !!session?.archived
                }
              />
              <ComposerAction
                active={!!active && !hasContent && !localNavigation}
                label={
                  localNavigation === "schedule"
                    ? "创建定时任务"
                    : localNavigation === "side"
                      ? "打开任务分支"
                      : localNavigation === "subagents"
                        ? "打开子智能体"
                        : localNavigation === "model"
                          ? "选择模型"
                          : localNavigation === "effort"
                            ? "思考强度"
                            : active && hasContent
                              ? "加入队列"
                              : undefined
                }
                sending={sending}
                disabled={
                  (queueEditing &&
                    (!active || hasContent || !!localNavigation)) ||
                  (localNavigation
                    ? !!session?.archived ||
                      (!projectName &&
                        !session &&
                        !supportsManagedWorkspaces) ||
                      sending
                    : active
                      ? !connected ||
                        sending ||
                        (hasContent && (!modelReady || !available))
                      : !!session?.archived ||
                        !modelReady ||
                        liveSessionState === "opening" ||
                        liveSessionState === "restoring" ||
                        !hasContent ||
                        (!projectName &&
                          !session &&
                          !supportsManagedWorkspaces) ||
                        !connected ||
                        !available ||
                        sending)
                }
                onClick={
                  active && !hasContent && !localNavigation ? stop : submit
                }
              />
            </>
          )}
        />
      </div>
      {independentSendDialog}
    </section>
  );
}

function latestRequestId(events: readonly Event[]) {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i].event;
    if (ev.kind === "user") return ev.request_id;
  }
  return undefined;
}
