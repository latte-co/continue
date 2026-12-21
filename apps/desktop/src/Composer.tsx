import { ImageGallery } from "./ImageGallery";
import {
  Fragment,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useId,
  useRef,
  useState,
  type ForwardedRef,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  Box,
  ChevronRight,
  Clock,
  CornerDownRight,
  Cpu,
  FileText,
  FileVideo,
  Folder,
  GitFork,
  Layers,
  Plus,
  Search,
  SlidersHorizontal,
  Terminal,
  X,
} from "lucide-react";
import { chooseReferencePath, message, request } from "./api";
import type { Draft } from "./drafts";
import { useModelConfigVersion } from "./modelConfigVersion";
import type {
  AgentSlashCommand,
  FileEntry,
  ProviderSelection,
  SessionSummaryItem,
  SkillInfo,
} from "./protocol";
import type { ModelPickerHandle } from "./ModelPicker";
import {
  commandTitle,
  composerTrigger,
  appCommandAction,
  extractScheduleCommandPrompt,
  type AppCommandAction,
  hasCommandArguments,
  isAlwaysNativeCommand,
  isNativeSubagentCommand,
  leadingSlashCommand,
  recognizedComposerCommands,
  supportsSideChatAgent,
  subagentPanelAliases,
  subagentPanelArgumentNotice,
  unifiedComposerCommands,
  type ComposerTrigger,
} from "./composerActions";

import {
  MAX_PASTE_FILE,
  clipboardFilePaths,
  importClipboardFile,
  isLongPaste,
  quoteReferenceLabel,
  quoteReferencePath,
  sessionReferencePath,
  storePastedFile,
  type ComposerReference,
} from "./pasteAttachments";
import {
  SessionChipTooltip,
  sessionHostBadgeLabel,
  useSessionMentions,
} from "./SessionMentions";
import { QuoteChipTooltip, QuoteDetailPopover } from "./QuoteChipTooltip";
import { skillCreatorPrompt } from "./skillCreator";
import { dragHasFiles } from "./fileDrag";
import { AttachmentImage } from "./AttachmentImage";
import {
  contextItemToReferenceMeta,
  MAX_INLINE_QUOTES,
  referenceKind,
} from "./referenceMessage";
import { MAX_QUOTE, composeUserPrompt, type Annotation } from "./annotations";
import {
  canvasTaskMatchesScope,
  type CanvasTaskPayload,
} from "./designSystemDoc";
import {
  InlineReferenceInput,
  type InlineReferenceInputHandle,
  type InlineSelection,
} from "./InlineReferenceInput";
import { ComposerRichInput } from "./ComposerRichInput";
import { Badge } from "./ui";
import { ComposerWinterDecor } from "./WelcomeSnow";
import type { WelcomeEffect } from "./welcomeSnowStore";
import {
  hasRichComposerMarkdown,
  isRangeInCodeBlock,
  smartPasteTransform,
} from "./composerMarkdown";

function nonQuoteReferenceCount(entries: readonly ComposerReference[]): number {
  return entries.filter((entry) => !entry.quoteRef).length;
}

function inlineQuoteCount(entries: readonly ComposerReference[]): number {
  return entries.filter((entry) => !!entry.quoteRef).length;
}

export function composerReferenceScope(
  hostId: string,
  projectId: string | undefined,
  agent: string,
  projectPath?: string,
): string {
  return projectPath === undefined
    ? `${hostId}:${projectId}:${agent}`
    : `${hostId}:${projectId}:${agent}:${projectPath}`;
}

export function resolveComposerReferences(
  references: { scope: string; entries: ComposerReference[] },
  hostId: string,
  projectId: string | undefined,
  agent: string,
  projectPath?: string,
): ComposerReference[] {
  const scope = composerReferenceScope(hostId, projectId, agent, projectPath);
  if (references.scope === scope) return references.entries;
  const projectScopePrefix = `${hostId}:${projectId}:${agent}:`;
  if (
    projectPath !== undefined &&
    references.scope.startsWith(projectScopePrefix)
  ) {
    return references.entries.filter(
      (entry) =>
        entry.path.startsWith("/") ||
        !!entry.sessionRef ||
        !!entry.contextRef ||
        !!entry.quoteRef,
    );
  }
  return references.entries.filter(
    (entry) => !!entry.sessionRef || !!entry.contextRef || !!entry.quoteRef,
  );
}

const EXPANDED_TOOLBAR_CONTROL =
  '.composer-toolbar [aria-haspopup][aria-expanded="true"], .composer-toolbar [role="combobox"][aria-expanded="true"]';

export interface ComposerPrediction {
  /** Stable source identity, independent of the draft and suggestion text. */
  id: string;
  text: string;
}
interface Props {
  prediction?: ComposerPrediction | null;
  predictionBlocked?: boolean;
  onDismissPrediction?: (id: string) => void;
  welcomeEffect?: WelcomeEffect;
  winterDecor?: boolean;
  runningStream?: boolean;
  winterInstantExit?: boolean;
  skillCreator?: boolean;
  onRemoveSkillCreator?: () => void;
  enableContextMentions?: boolean;
  focusRequest?: number;
  inputLabel?: string;
  sideChat?: boolean;
  context?: ReactNode;
  hasContext?: boolean;
  quotes?: string[];
  annotations?: Annotation[];
  canvasTask?: CanvasTaskPayload;
  referenceState?: { scope: string; entries: ComposerReference[] };
  readDraft?: () => Draft;
  onReferencesChange?: (value: {
    scope: string;
    entries: ComposerReference[];
  }) => void;
  agent: string;
  hostId: string;
  projectId?: string;
  projectPath?: string;
  sessionId?: string;
  providerSelection?: ProviderSelection | null;
  connected: boolean;
  disabled: boolean;
  sending: boolean;
  /** Presentation only: keep the submitted content until acknowledgement. */
  concealSubmitted?: boolean;
  hidden: boolean;
  value: string;
  onChange: (text: string) => void;
  placeholder: string;
  onSubmit: (
    prompt: string,
    options?: { beforeSend?: (sessionId: string) => Promise<void> },
  ) => Promise<boolean>;
  onOpenSideChat?: (draft?: string) => boolean | Promise<boolean>;
  onOpenScheduleDialog?: (draft?: string) => void;
  onOpenSubagents?: () => void;
  onOpenModelSettings?: ModelPickerHandle["openMenu"];
  toolbar: (
    submit: () => void,
    hasContent: boolean,
    localNavigation: AppCommandAction | null,
  ) => ReactNode;
}
type Option = {
  id: string;
  label: string;
  detail: string;
  badge?: string;
  section?: string;
  icon: "file" | "folder" | "back" | "command" | "session" | "context";
  uiAction?: AppCommandAction;
  choose: () => void;
};
export interface ComposerHandle {
  insertInlineQuote: (quote: string) => void;
  insertContextItem?: (item: import("./protocol").ContextItemSummary) => void;
}
function ComposerInner(props: Props, handle: ForwardedRef<ComposerHandle>) {
  const {
    agent,
    hostId,
    projectId,
    projectPath,
    sessionId,
    connected,
    disabled,
    sending,
    sideChat = false,
    concealSubmitted = false,
    hidden,
    value,
    onChange,
    onSubmit,
    placeholder,
    toolbar,
  } = props;
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const inlineInput = useRef<InlineReferenceInputHandle>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const pickerContext = useRef<string | null>(null);
  const [addMenu, setAddMenu] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const [retryFiles, setRetryFiles] = useState<File[]>([]);
  const handledFocusRequest = useRef(0);
  useEffect(() => {
    if (
      props.focusRequest &&
      props.focusRequest !== handledFocusRequest.current &&
      !props.hidden
    ) {
      handledFocusRequest.current = props.focusRequest;
      if (inlineInput.current) inlineInput.current.focus();
      else input.current?.focus({ preventScroll: true });
    }
  }, [props.focusRequest, props.hidden]);
  // The conceal remount drops focus; restore it on the next animation frame
  // when the submission resolves unless focus has already moved elsewhere.
  // Deferring avoids catching a trailing macOS WKWebView IME flush in the
  // same turn as a fast local send confirmation.
  const concealedBefore = useRef(concealSubmitted);
  useEffect(() => {
    const wasConcealed = concealedBefore.current;
    concealedBefore.current = concealSubmitted;
    if (
      wasConcealed &&
      !concealSubmitted &&
      !hidden &&
      document.activeElement === document.body
    ) {
      const frame = requestAnimationFrame(() => {
        if (document.activeElement !== document.body) return;
        if (inlineInput.current) inlineInput.current.focus();
        else input.current?.focus({ preventScroll: true });
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [concealSubmitted, hidden]);
  const composing = useRef(false);
  const [imeActive, setImeActive] = useState(false);
  const ghost = useRef<HTMLDivElement>(null);
  const [dismissedPrediction, setDismissedPrediction] = useState<string | null>(
    null,
  );
  const [pickingFiles, setPickingFiles] = useState(false);
  const [toolbarMenuOpen, setToolbarMenuOpen] = useState(false);
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const update = () =>
      setToolbarMenuOpen(!!element.querySelector(EXPANDED_TOOLBAR_CONTROL));
    const observer = new MutationObserver(update);
    observer.observe(element, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["aria-expanded"],
    });
    update();
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const element = fileInput.current;
    const cancel = () => {
      pickerContext.current = null;
      setPickingFiles(false);
    };
    element?.addEventListener("cancel", cancel);
    return () => element?.removeEventListener("cancel", cancel);
  }, []);
  const submitting = useRef(false);
  const scope = composerReferenceScope(hostId, projectId, agent, projectPath);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const [localReferences, setLocalReferences] = useState<{
    scope: string;
    entries: ComposerReference[];
  }>({ scope, entries: [] });
  const references = props.referenceState ?? localReferences;
  const setReferences = props.onReferencesChange ?? setLocalReferences;
  const attached = resolveComposerReferences(
    references,
    hostId,
    projectId,
    agent,
    projectPath,
  );
  const inlineAttached = attached.filter((entry) => !entry.attachmentKind);
  const separateAttached = attached.filter((entry) => !!entry.attachmentKind);
  const [trigger, setTrigger] = useState<ComposerTrigger | null>(null);
  const sessionMentions = useSessionMentions();
  const [sessionCandidates, setSessionCandidates] = useState<
    SessionSummaryItem[]
  >([]);
  const [contextCandidates, setContextCandidates] = useState<
    import("./protocol").ContextItemSummary[]
  >([]);
  const [hoveredChip, setHoveredChip] = useState<{
    anchor: HTMLElement;
    entry: ComposerReference;
  } | null>(null);
  const [openQuoteChip, setOpenQuoteChip] = useState<{
    anchor: HTMLElement;
    entry: ComposerReference;
  } | null>(null);
  const chipHoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (chipHoverTimer.current !== null) clearTimeout(chipHoverTimer.current);
    },
    [],
  );
  useEffect(() => {
    if (
      hoveredChip &&
      (!hoveredChip.anchor.isConnected ||
        !inlineAttached.some((item) => item.path === hoveredChip.entry.path))
    ) {
      setHoveredChip(null);
    }
    if (
      openQuoteChip &&
      (!openQuoteChip.anchor.isConnected ||
        !inlineAttached.some((item) => item.path === openQuoteChip.entry.path))
    ) {
      setOpenQuoteChip(null);
    }
  }, [hoveredChip, openQuoteChip, inlineAttached]);
  const [commands, setCommands] = useState<AgentSlashCommand[]>([]);
  const [commandsLoadedScope, setCommandsLoadedScope] = useState("");
  const sideAgent = !sideChat && supportsSideChatAgent(agent);
  const recognizedCommands = recognizedComposerCommands(
    commands,
    agent,
    sideChat,
    sideAgent,
  );
  const activeCommandTriggerStart =
    trigger?.kind === "commands" ? trigger.start : null;
  const richSyntax = hasRichComposerMarkdown(
    value,
    recognizedCommands,
    activeCommandTriggerStart,
  );
  const latchedRich = useRef(richSyntax);
  if (!imeActive) latchedRich.current = richSyntax;
  const richMode = !concealSubmitted && latchedRich.current;
  const inlineMode = !concealSubmitted && (richMode || !!inlineAttached.length);
  // The native editor may be replaced after the last reference is removed.
  // Restore the caret only after React has mounted the destination editor.
  const editorContext = JSON.stringify([scope, sessionId]);
  // Remember inline references seen in this editor context so rich-editor undo
  // (Cmd+Z) restores deleted quote, file, or session chips back into DraftStore.
  const knownInlineReferences = useRef<Map<string, ComposerReference>>(
    new Map(),
  );
  const knownInlineContext = useRef(editorContext);
  if (knownInlineContext.current !== editorContext) {
    knownInlineContext.current = editorContext;
    knownInlineReferences.current = new Map();
  }
  for (const entry of inlineAttached) {
    knownInlineReferences.current.set(entry.path, entry);
  }
  function mergeEditedInlineReferences(
    entries: ComposerReference[],
  ): ComposerReference[] {
    const currentByPath = new Map(
      inlineAttached.map((entry) => [entry.path, entry]),
    );
    const seen = new Set<string>();
    const nextInline: ComposerReference[] = [];
    let nonQuoteCount = nonQuoteReferenceCount(separateAttached);
    let quoteCount = 0;
    for (const edited of entries) {
      if (seen.has(edited.path)) continue;
      const existing =
        currentByPath.get(edited.path) ??
        knownInlineReferences.current.get(edited.path);
      let resolved: ComposerReference | null = null;
      if (existing && !existing.attachmentKind) {
        resolved = { ...existing, inlineOffset: edited.inlineOffset };
      } else if (
        edited.quoteRef &&
        edited.path.startsWith("quote://") &&
        typeof edited.quoteRef.text === "string"
      ) {
        const normalized = edited.quoteRef.text.replace(/\r\n?/g, "\n").trim();
        if (normalized && normalized.length <= MAX_QUOTE) {
          resolved = {
            path: edited.path,
            name: quoteReferenceLabel(normalized),
            directory: false,
            inlineOffset: edited.inlineOffset,
            quoteRef: { text: normalized },
          };
        }
      }
      if (!resolved) continue;
      if (resolved.quoteRef) {
        if (quoteCount >= MAX_INLINE_QUOTES) continue;
        quoteCount++;
      } else {
        if (nonQuoteCount >= 20) continue;
        nonQuoteCount++;
      }
      seen.add(resolved.path);
      knownInlineReferences.current.set(resolved.path, resolved);
      nextInline.push(resolved);
    }
    return [...separateAttached, ...nextInline];
  }
  function referencesChanged(
    prev: readonly ComposerReference[],
    next: readonly ComposerReference[],
  ): boolean {
    if (prev.length !== next.length) return true;
    return next.some((entry, index) => {
      const old = prev[index];
      return (
        !old ||
        entry.path !== old.path ||
        entry.inlineOffset !== old.inlineOffset ||
        entry.quoteRef?.text !== old.quoteRef?.text
      );
    });
  }
  const textareaSelection = useRef<{
    context: string;
    start: number;
    end: number;
    touched: boolean;
  }>({ context: editorContext, start: 0, end: 0, touched: false });
  useEffect(() => {
    textareaSelection.current = {
      context: editorContext,
      start: 0,
      end: 0,
      touched: false,
    };
  }, [editorContext]);
  function recordTextareaSelection(el: HTMLTextAreaElement) {
    textareaSelection.current = {
      context: editorContext,
      start: el.selectionStart,
      end: el.selectionEnd,
      touched: true,
    };
  }
  const pendingCaret = useRef<{
    context: string;
    offset: number;
    afterPath?: string;
  } | null>(null);
  function restoreCaret(offset: number, afterPath?: string) {
    pendingCaret.current = { context: editorContext, offset, afterPath };
  }
  useLayoutEffect(() => {
    composing.current = false;
    setImeActive(false);
  }, [editorContext, inlineMode, richMode, concealSubmitted]);
  function inputSelection(): InlineSelection | null {
    if (inlineMode && inlineInput.current)
      return inlineInput.current.selection();
    const element = input.current;
    return element
      ? {
          start: element.selectionStart,
          end: element.selectionEnd,
          afterPath: undefined,
          selectedPaths: [],
        }
      : {
          start: value.length,
          end: value.length,
          afterPath: undefined,
          selectedPaths: [],
        };
  }
  function focusInput(offset?: number, afterPath?: string) {
    if (inlineInput.current) {
      if (offset === undefined) inlineInput.current.focus();
      else inlineInput.current.setCaret(offset, afterPath);
    } else {
      input.current?.focus();
      if (offset !== undefined)
        input.current?.setSelectionRange(offset, offset);
    }
  }
  const [pasting, setPasting] = useState(false);
  useLayoutEffect(() => {
    const caret = pendingCaret.current;
    if (!caret) return;
    if (
      caret.context !== editorContext ||
      hidden ||
      disabled ||
      sending ||
      concealSubmitted
    ) {
      pendingCaret.current = null;
      return;
    }
    if (pasting) return;
    pendingCaret.current = null;
    focusInput(caret.offset, caret.afterPath);
  });
  const [pasteProgress, setPasteProgress] = useState("");
  const pasteOperation = useRef(0);
  const pasteBusy = useRef(false);
  const latestDraft = useRef({ text: value, references });
  latestDraft.current = { text: value, references };
  function readDraft() {
    return props.readDraft?.() ?? latestDraft.current;
  }
  function draftChanged() {
    const current = readDraft();
    return current.text !== value || current.references !== references;
  }
  useEffect(() => {
    pasteOperation.current++;
    pasteBusy.current = false;
    setPasting(false);
    setPasteProgress("");
    setRetryFiles([]);
    pickerContext.current = null;
    setPickingFiles(false);
    setDragging(false);
    dragDepth.current = 0;
    return () => {
      pasteOperation.current++;
    };
  }, [scope, sessionId, hidden, disabled, sending, connected]);
  const [browse, setBrowse] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState(0);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [external, setExternal] = useState(false);
  const [externalPath, setExternalPath] = useState("");
  const [externalError, setExternalError] = useState("");
  const [externalBusy, setExternalBusy] = useState(false);
  const referenceOperation = useRef(0);
  const configVersion = useModelConfigVersion(hostId, agent);
  const activeProviderSelection = props.providerSelection ?? null;
  const catalogScope = activeProviderSelection
    ? `${scope}:${configVersion}:${JSON.stringify(activeProviderSelection)}`
    : `${scope}:${configVersion}`;
  const skillInfoCache = useRef(new Map<string, Promise<SkillInfo | null>>());
  const loadSkillInfo = useCallback(
    async (name: string): Promise<SkillInfo | null> => {
      if (!connected || !sessionId || hidden) return null;
      const cacheKey = `${catalogScope}:${sessionId}:${name}`;
      const existing = skillInfoCache.current.get(cacheKey);
      if (existing) return existing;
      const work = request(hostId, {
        method: "skill_info",
        session_id: sessionId,
        name,
      })
        .then((response) =>
          response.kind === "skill_info" ? response.skill : null,
        )
        .catch(() => {
          skillInfoCache.current.delete(cacheKey);
          return null;
        });
      skillInfoCache.current.set(cacheKey, work);
      if (skillInfoCache.current.size > 64) {
        const oldest = skillInfoCache.current.keys().next().value;
        if (oldest !== undefined) skillInfoCache.current.delete(oldest);
      }
      return work;
    },
    [catalogScope, connected, hidden, hostId, sessionId],
  );
  const currentContext = useRef("");
  const commandContext = `${catalogScope}:${sessionId}:${disabled}:${sending}:${hidden}:${connected}`;
  currentContext.current = commandContext;
  const modelCommandGeneration = useRef(0);
  useLayoutEffect(
    () => () => {
      modelCommandGeneration.current++;
    },
    [commandContext, value],
  );
  useEffect(
    () => () => {
      referenceOperation.current++;
    },
    [],
  );
  const [revision, retry] = useState(0);
  const listId = useId();
  const menu =
    !disabled &&
    !sending &&
    !hidden &&
    (addMenu || browse !== null || trigger !== null);
  const predictionKey = props.prediction
    ? JSON.stringify([editorContext, props.prediction.id])
    : null;
  const visiblePrediction =
    props.prediction?.text &&
    value === "" &&
    connected &&
    !disabled &&
    !sending &&
    !hidden &&
    !concealSubmitted &&
    !props.predictionBlocked &&
    !props.skillCreator &&
    !(props.hasContext ?? !!props.context) &&
    !props.quotes?.length &&
    !props.annotations?.length &&
    !attached.length &&
    !menu &&
    !toolbarMenuOpen &&
    !pasting &&
    !retryFiles.length &&
    !externalBusy &&
    !pickingFiles &&
    !dragging &&
    !imeActive &&
    dismissedPrediction !== predictionKey
      ? props.prediction
      : null;
  function dismissPrediction() {
    if (!visiblePrediction) return;
    setDismissedPrediction(predictionKey);
    props.onDismissPrediction?.(visiblePrediction.id);
  }
  useLayoutEffect(() => {
    const element = input.current;
    if (!element || hidden) return;
    function fit() {
      if (!element) return;
      element.style.height = "auto";
      element.style.height = `${Math.min(Math.max(element.scrollHeight, ghost.current?.scrollHeight ?? 0), 200)}px`;
    }
    fit();
    if (typeof ResizeObserver === "undefined") return;
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      fit();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [value, hidden, concealSubmitted, inlineMode, visiblePrediction?.text]);
  const mode = addMenu ? "add" : browse !== null ? "files" : trigger?.kind;
  const query = browse !== null ? search : (trigger?.query ?? "");
  const slash = query.lastIndexOf("/");
  const path =
    mode === "files"
      ? (browse ?? (slash < 0 ? "" : query.slice(0, slash)))
      : "";
  const filter = (
    browse !== null ? search : slash < 0 ? query : query.slice(slash + 1)
  ).toLowerCase();
  function close() {
    if (
      !inlineMode &&
      input.current &&
      trigger?.kind === "commands" &&
      hasRichComposerMarkdown(value, recognizedCommands, null)
    ) {
      restoreCaret(input.current.selectionStart);
    }
    setAddMenu(false);
    referenceOperation.current++;
    setExternal(false);
    setExternalPath("");
    setExternalError("");
    setExternalBusy(false);
    setTrigger(null);
    setBrowse(null);
    setSearch("");
  }
  useEffect(() => {
    close();
    setCommands([]);
    setCommandsLoadedScope("");
    setNotice("");
  }, [catalogScope]);
  useEffect(() => {
    // A different project never inherits references; moving a project directory
    // drops stale project-relative references while keeping absolute attachments.
    // Skip concealed submissions so a newly created session never overwrites an
    // adopted draft with a pre-adoption empty reference list.
    if (!concealSubmitted && references.scope !== scope) {
      setReferences({
        scope,
        entries: resolveComposerReferences(
          references,
          hostId,
          projectId,
          agent,
          projectPath,
        ),
      });
    }
  }, [scope]);
  useEffect(() => {
    if (!sending && !props.referenceState) {
      setReferences({ scope, entries: [] });
      close();
    }
  }, [sessionId]);
  useEffect(() => {
    if (hidden || disabled || sending) close();
  }, [hidden, disabled, sending]);
  useEffect(() => {
    if (!menu) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [menu]);
  useEffect(() => {
    if (!menu || mode === "add") return;
    let disposed = false;
    if (mode === "files") {
      setEntries([]);
    }
    setError("");
    setLoading(true);
    if (!connected || (mode === "files" && !projectId)) {
      if (mode === "commands") {
        setCommands([]);
        setCommandsLoadedScope("");
      }
      setError(
        !connected ? "请先连接当前主机" : "当前未绑定项目，暂无法浏览项目文件",
      );
      setLoading(false);
      return;
    }
    // Debounce typed paths; the server enforces canonical project containment.
    const timer = window.setTimeout(() => {
      void request(
        hostId,
        mode === "commands"
          ? {
              method: "agent_commands",
              ...(projectId ? { project_id: projectId } : {}),
              agent,
              ...(activeProviderSelection
                ? { provider_selection: activeProviderSelection }
                : {}),
            }
          : { method: "files", project_id: projectId!, path },
      )
        .then((response) => {
          if (disposed) return;
          if (mode === "commands" && response.kind === "agent_commands") {
            setCommands(response.commands);
            setCommandsLoadedScope(catalogScope);
          } else if (mode === "files" && response.kind === "files")
            setEntries(response.entries);
          else throw new Error("响应格式不匹配，请更新项目所在主机的 Server");
        })
        .catch((cause) => {
          if (!disposed) {
            if (mode === "commands") {
              setCommands([]);
              setCommandsLoadedScope("");
            }
            setError(message(cause));
          }
        })
        .finally(() => {
          if (!disposed) setLoading(false);
        });
    }, 120);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [
    menu,
    mode,
    hostId,
    projectId,
    projectPath,
    agent,
    connected,
    path,
    revision,
    sideChat,
    catalogScope,
  ]);
  useEffect(() => {
    const canSearchSessions =
      menu &&
      !addMenu &&
      mode === "files" &&
      browse === null &&
      slash < 0 &&
      !!sessionMentions;
    if (!canSearchSessions || !sessionMentions) {
      setSessionCandidates([]);
      return;
    }
    let disposed = false;
    const exclude = { hostId, sessionId };
    const limit = query.trim() ? 6 : 5;
    setSessionCandidates(
      sessionMentions.instantSessions(query, exclude, limit),
    );
    const timer = window.setTimeout(() => {
      void sessionMentions
        .searchSessions(query, exclude, limit)
        .then((items) => {
          if (!disposed) setSessionCandidates(items);
        })
        .catch(() => undefined);
    }, 80);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [
    menu,
    addMenu,
    mode,
    browse,
    slash,
    query,
    hostId,
    sessionId,
    sessionMentions,
  ]);
  useEffect(() => {
    const canSearchContext =
      menu &&
      !addMenu &&
      mode === "files" &&
      browse === null &&
      slash < 0 &&
      connected &&
      Boolean(projectId) &&
      (props.enableContextMentions ?? !!sessionMentions);
    if (!canSearchContext || !projectId) {
      setContextCandidates([]);
      return;
    }
    let disposed = false;
    const timer = window.setTimeout(() => {
      const q = query.trim();
      const hostReq = q
        ? request(hostId, {
            method: "context_search",
            query: q,
            project_id: projectId,
            session_id: sessionId || undefined,
            limit: 6,
          })
        : request(hostId, {
            method: "context_catalog",
            scope: "project",
            project_id: projectId,
            limit: 4,
          });
      const isRemoteProject = hostId !== "local";
      const sshCfgReq =
        isRemoteProject && q
          ? request(hostId, {
              method: "context_catalog",
              scope: "project",
              project_id: projectId,
              limit: 0,
            }).catch(() => null)
          : Promise.resolve(null);
      void Promise.all([hostReq, sshCfgReq])
        .then(async ([res, sshCfgRes]) => {
          if (disposed) return;
          const merged: import("./protocol").ContextItemSummary[] = [];
          const pushUnique = (
            list: import("./protocol").ContextItemSummary[],
          ) => {
            for (const item of list) {
              if (!merged.some((x) => x.uri === item.uri)) {
                merged.push(item);
              }
            }
          };
          const remoteProjCfg =
            res.kind === "context_catalog" && res.project_config
              ? res.project_config
              : sshCfgRes?.kind === "context_catalog"
                ? sshCfgRes.project_config
                : undefined;
          let allowedRemoteGlobal: Set<string> | null = null;
          let globalSearchRes: import("./protocol").Response | null = null;
          let globalCatRes: import("./protocol").Response | null = null;

          if (isRemoteProject) {
            if (remoteProjCfg && remoteProjCfg.path_changed_reauth_required) {
              await request("local", {
                method: "context_hub_sync_project_policy",
                host_id: hostId,
                project_id: remoteProjCfg.project_id,
                path_fingerprint: `invalidated:reauth_required:${remoteProjCfg.path_fingerprint}`,
                inherit_env_defaults: false,
                enabled_global_connectors: [],
                disabled_global_connectors: [],
                bootstrap_only: false,
              }).catch(() => {});
            } else if (
              remoteProjCfg &&
              !remoteProjCfg.path_changed_reauth_required
            ) {
              await request("local", {
                method: "context_hub_sync_project_policy",
                host_id: hostId,
                project_id: remoteProjCfg.project_id,
                path_fingerprint: remoteProjCfg.path_fingerprint,
                inherit_env_defaults: remoteProjCfg.inherit_env_defaults,
                enabled_global_connectors:
                  remoteProjCfg.enabled_global_connectors,
                disabled_global_connectors:
                  remoteProjCfg.disabled_global_connectors,
                bootstrap_only: true,
              }).catch(() => {});
              const hubAccess = await request("local", {
                method: "context_hub_verify_access",
                origin_host_id: hostId,
                origin_project_id: remoteProjCfg.project_id,
                origin_path_fingerprint: remoteProjCfg.path_fingerprint,
              }).catch(() => null);
              if (disposed) return;
              allowedRemoteGlobal =
                hubAccess && hubAccess.kind === "context_hub_access"
                  ? new Set<string>(hubAccess.allowed_global_connectors)
                  : new Set<string>();
              if (allowedRemoteGlobal.size > 0) {
                if (q) {
                  globalSearchRes = await request("local", {
                    method: "context_search",
                    query: q,
                    scope: "global",
                    limit: 4,
                    peer_caller: {
                      origin_host_id: hostId,
                      origin_host_name: hostId,
                      origin_project_id: remoteProjCfg.project_id,
                      origin_project_name: remoteProjCfg.project_name,
                      origin_project_path: remoteProjCfg.project_path,
                      origin_path_fingerprint: remoteProjCfg.path_fingerprint,
                      allowed_global_connectors:
                        Array.from(allowedRemoteGlobal),
                    },
                  }).catch(() => null);
                } else {
                  globalCatRes = await request("local", {
                    method: "context_catalog",
                    scope: "global",
                    limit: 4,
                  }).catch(() => null);
                }
                if (disposed) return;
              }
            } else {
              allowedRemoteGlobal = new Set<string>();
            }
          }
          const filterItem = (
            item: import("./protocol").ContextItemSummary,
          ): boolean => {
            if (
              allowedRemoteGlobal &&
              (item.scope_kind === "global" ||
                item.uri.startsWith("ctx://global/"))
            ) {
              return allowedRemoteGlobal.has(item.connector_id);
            }
            return true;
          };
          if (res.kind === "context_search_results") {
            pushUnique(res.items.filter(filterItem));
          } else if (res.kind === "context_catalog") {
            pushUnique(res.items.filter(filterItem));
          }
          if (globalSearchRes?.kind === "context_search_results") {
            pushUnique(globalSearchRes.items.filter(filterItem));
          } else if (!q && globalCatRes?.kind === "context_catalog") {
            pushUnique(globalCatRes.items.filter(filterItem));
          }
          setContextCandidates(merged.slice(0, q ? 6 : 4));
        })
        .catch(() => {
          if (!disposed) setContextCandidates([]);
        });
    }, 90);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [
    menu,
    addMenu,
    mode,
    browse,
    slash,
    query,
    hostId,
    projectId,
    sessionId,
    connected,
    props.enableContextMentions,
    sessionMentions,
  ]);
  useEffect(() => {
    setSelected(0);
  }, [
    query,
    path,
    mode,
    entries,
    commands,
    sessionCandidates.length,
    contextCandidates.length,
  ]);
  useEffect(() => {
    root.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  function replaceTrigger(
    replacement: string,
    entry?: ComposerReference,
    range?: InlineSelection,
  ) {
    const selection = range ?? inputSelection();
    if (!selection) return false;
    const completing = range ? null : trigger;
    const start = completing?.start ?? selection.start;
    const end = completing?.end ?? selection.end;
    const afterIndex = attached.findIndex(
      (item) => item.path === selection.afterPath,
    );
    const selectedPaths = new Set(selection.selectedPaths);
    const next = value.slice(0, start) + replacement + value.slice(end);
    const caret = start + replacement.length;
    const delta = replacement.length - (end - start);
    let afterPath: string | undefined;
    if (entry || inlineAttached.length) {
      const shifted: ComposerReference[] = [];
      let insertAt = 0;
      attached.forEach((item, index) => {
        if (selectedPaths.has(item.path)) return;
        if (item.attachmentKind) {
          shifted.push(item);
          insertAt = shifted.length;
          return;
        }
        const offset = Math.max(
          0,
          Math.min(value.length, item.inlineOffset ?? value.length),
        );
        const staysBefore =
          offset < start ||
          (offset === start && (completing !== null || index <= afterIndex));
        if (staysBefore && offset === caret) afterPath = item.path;
        shifted.push({
          ...item,
          inlineOffset: staysBefore
            ? offset
            : offset >= end
              ? offset + delta
              : caret,
        });
        if (staysBefore) insertAt = shifted.length;
      });
      if (entry && !shifted.some((item) => item.path === entry.path)) {
        shifted.splice(insertAt, 0, { ...entry, inlineOffset: caret });
        afterPath = entry.path;
      }
      setReferences({ scope, entries: shifted });
    }
    restoreCaret(caret, afterPath);
    onChange(next);
    return true;
  }
  function attach(entry: ComposerReference) {
    if (nonQuoteReferenceCount(attached) >= 20) {
      setNotice("最多添加 20 个文件、目录或任务引用");
      return;
    }
    replaceTrigger("", entry);
    close();
    setNotice("");
  }
  function insertInlineQuote(rawQuote: string) {
    if (disabled || sending || hidden || concealSubmitted) return;
    const normalized = rawQuote.replace(/\r\n?/g, "\n").trim();
    if (!normalized) return;
    if (normalized.length > MAX_QUOTE) {
      setNotice(`每条引用最多 ${MAX_QUOTE} 字，请缩小选区。`);
      return;
    }
    if (inlineQuoteCount(attached) >= MAX_INLINE_QUOTES) {
      setNotice(`最多添加 ${MAX_INLINE_QUOTES} 条内联引用`);
      return;
    }
    const range: InlineSelection =
      inlineMode && inlineInput.current
        ? (inlineInput.current.selection() ?? {
            start: value.length,
            end: value.length,
            afterPath: undefined,
            selectedPaths: [],
          })
        : textareaSelection.current.touched &&
            textareaSelection.current.context === editorContext
          ? {
              start: Math.max(
                0,
                Math.min(value.length, textareaSelection.current.start),
              ),
              end: Math.max(
                Math.max(
                  0,
                  Math.min(value.length, textareaSelection.current.start),
                ),
                Math.min(value.length, textareaSelection.current.end),
              ),
              afterPath: undefined,
              selectedPaths: [],
            }
          : {
              start: value.length,
              end: value.length,
              afterPath: undefined,
              selectedPaths: [],
            };
    if (
      (inlineMode && inlineInput.current?.isInCodeBlock?.()) ||
      isRangeInCodeBlock(value, range.start, range.end)
    ) {
      setNotice("代码块内暂不支持插入内联引用，请先将光标移出代码块。");
      return;
    }
    const entry: ComposerReference = {
      path: quoteReferencePath(crypto.randomUUID()),
      name: quoteReferenceLabel(normalized),
      directory: false,
      quoteRef: { text: normalized },
    };
    close();
    setNotice("");
    replaceTrigger("", entry, range);
  }
  function attachContextItem(item: import("./protocol").ContextItemSummary) {
    attach({
      path: item.uri,
      name: item.title || item.uri,
      directory: false,
      contextRef: contextItemToReferenceMeta(item),
    });
  }
  const attachContextItemRef = useRef(attachContextItem);
  attachContextItemRef.current = attachContextItem;
  const insertInlineQuoteRef = useRef(insertInlineQuote);
  insertInlineQuoteRef.current = insertInlineQuote;
  useImperativeHandle(
    handle,
    () => ({
      insertInlineQuote: (quote: string) => insertInlineQuoteRef.current(quote),
      insertContextItem: (item: import("./protocol").ContextItemSummary) =>
        attachContextItemRef.current(item),
    }),
    [],
  );
  function attachSessionItem(item: SessionSummaryItem) {
    attach({
      path: sessionReferencePath(item.host_id, item.session_id),
      name: item.title || "未命名任务",
      directory: false,
      sessionRef: {
        hostId: item.host_id,
        hostName: item.host_name,
        projectId: item.project_id,
        projectName: item.project_name || undefined,
        projectPath: item.project_path || undefined,
        sessionId: item.session_id,
        status: item.status,
      },
    });
  }
  async function addExternal(directory?: boolean) {
    if (externalBusy || !connected || !projectId) return;
    const context = currentContext.current;
    const operation = ++referenceOperation.current;
    const valid = () =>
      context === currentContext.current &&
      operation === referenceOperation.current;
    setExternalBusy(true);
    setExternalError("");
    try {
      const chosen =
        directory === undefined
          ? externalPath.trim()
          : await chooseReferencePath(directory);
      if (!valid() || !chosen) return;
      if (!chosen.startsWith("/"))
        throw new Error("请输入文件或目录的绝对路径，例如 /home/user/docs");
      const response = await request(hostId, {
        method: "resolve_reference",
        project_id: projectId,
        path: chosen,
      });
      if (!valid()) return;
      if (response.kind !== "file_reference")
        throw new Error("无法解析引用，请更新项目所在主机的 Server");
      if (draftChanged()) {
        // The old trigger and selection no longer belong to this draft.
        appendReferences([response.entry]);
        close();
        setNotice("");
      } else {
        attach(response.entry);
      }
    } catch (cause) {
      if (valid()) setExternalError(message(cause));
    } finally {
      if (valid()) setExternalBusy(false);
    }
  }
  function navigate(next: string) {
    setBrowse(next);
    setSearch("");
  }
  function completeDirectory(entry: FileEntry) {
    if (browse !== null) {
      navigate(entry.path);
      return;
    }
    const selection = inputSelection();
    if (!selection) return;
    const start = trigger?.start ?? selection.start;
    const end = trigger?.end ?? selection.end;
    const replacement = `@${entry.path}/`;
    const next = value.slice(0, start) + replacement + value.slice(end);
    const caret = start + replacement.length;
    if (replaceTrigger(replacement)) {
      setTrigger(composerTrigger(next, caret));
    }
  }
  function command(name: string) {
    replaceTrigger(`/${name} `);
    close();
  }
  const panelAliases = [
    ...subagentPanelAliases,
    ...commands.filter(isNativeSubagentCommand).map((command) => command.name),
  ];
  const nativeCommands = sideChat
    ? commands.filter((command) => command.kind === "skill")
    : commands;
  const action = appCommandAction(
    value,
    nativeCommands,
    sideAgent,
    !!props.onOpenScheduleDialog,
  );
  const localNavigation =
    sideChat && action !== "model" && action !== "effort" ? null : action;
  const groupedReferenceMenu =
    mode === "files" &&
    browse === null &&
    slash < 0 &&
    (!!sessionMentions || contextCandidates.length > 0);
  const contextOptions: Option[] =
    mode === "files" && browse === null && slash < 0
      ? contextCandidates.map((item) => ({
          id: `ctx:${item.uri}`,
          label: item.title,
          detail: item.connector_name,
          section: groupedReferenceMenu ? "上下文" : undefined,
          icon: "context" as const,
          choose: () => attachContextItem(item),
        }))
      : [];
  const sessionOptions: Option[] =
    mode === "files" && browse === null && slash < 0
      ? sessionCandidates.map((item) => {
          const hostLabel = sessionHostBadgeLabel(
            item.host_id,
            item.host_name,
            hostId,
          );
          return {
            id: `session:${item.host_id}:${item.session_id}`,
            label: item.title || "未命名任务",
            detail: hostLabel ?? "",
            section: groupedReferenceMenu ? "任务" : undefined,
            icon: "session" as const,
            choose: () => attachSessionItem(item),
          };
        })
      : [];
  const fileOptions: Option[] =
    !loading && !error
      ? entries
          .filter((item) => item.name.toLowerCase().includes(filter))
          .map((item) => ({
            id: `entry:${item.path}`,
            label: item.name,
            detail: path || "",
            section: groupedReferenceMenu ? "文件" : undefined,
            icon: item.directory ? ("folder" as const) : ("file" as const),
            choose: () =>
              item.directory && browse !== null
                ? navigate(item.path)
                : attach(item),
          }))
      : [];
  const options: Option[] =
    mode === "commands"
      ? unifiedComposerCommands(
          nativeCommands,
          sideAgent,
          !!props.onOpenSideChat,
          !!props.onOpenScheduleDialog && !sideChat,
        )
          .filter(
            (item) =>
              !sideChat ||
              item.ui_action === "model" ||
              item.ui_action === "effort" ||
              item.kind === "skill",
          )
          .filter((item) =>
            `${item.name} ${commandTitle(item, agent)} ${item.description} ${item.ui_action === "subagents" ? panelAliases.join(" ") : ""}`
              .toLowerCase()
              .includes(query.toLowerCase()),
          )
          .sort(
            (a, b) =>
              Number(b.name.toLowerCase() === query.toLowerCase()) -
                Number(a.name.toLowerCase() === query.toLowerCase()) ||
              Number(!!b.ui_action) - Number(!!a.ui_action),
          )
          .map((item) => {
            const title = commandTitle(item, agent);
            const rawDetail =
              `${item.argument_hint} ${item.description}`.trim();
            return {
              id: item.name,
              label: title,
              detail:
                title !== item.name
                  ? [title, rawDetail].filter(Boolean).join(" · ")
                  : rawDetail,
              badge: item.kind === "skill" ? "技能" : undefined,
              icon: "command" as const,
              uiAction: item.ui_action,
              choose: () => command(item.name),
            };
          })
      : [
          ...(browse !== null && path
            ? [
                {
                  id: "parent",
                  label: "上一级",
                  detail: path,
                  icon: "back" as const,
                  choose: () =>
                    navigate(path.split("/").slice(0, -1).join("/")),
                },
              ]
            : []),
          ...(browse !== null && !loading && !error && path
            ? [
                {
                  id: "attach-folder",
                  label: "引用此文件夹",
                  detail: path,
                  icon: "folder" as const,
                  choose: () =>
                    attach({
                      name: path.split("/").at(-1)!,
                      path,
                      directory: true,
                    }),
                },
              ]
            : []),
          ...contextOptions,
          ...sessionOptions,
          ...fileOptions,
        ];
  const index = Math.min(selected, Math.max(0, options.length - 1));
  const autocomplete = {
    "aria-autocomplete": "list" as const,
    "aria-controls": menu && !addMenu ? listId : undefined,
    "aria-expanded": menu && !addMenu,
    "aria-activedescendant":
      menu && !addMenu && options.length ? `${listId}-${index}` : undefined,
  };
  useEffect(() => {
    if (addMenu)
      root.current
        ?.querySelector<HTMLButtonElement>(".composer-add-menu button")
        ?.focus();
  }, [addMenu]);
  async function storeAttachments(
    files: File[],
    paths: string[],
    valid: () => boolean,
    longText = false,
    insertionOffset = value.length,
  ) {
    if (!connected || !projectId)
      throw new Error("请先连接项目所在主机，再添加附件");
    const count = paths.length || files.length;
    if (nonQuoteReferenceCount(attached) + count > 20)
      throw new Error("最多添加 20 个附件或引用");
    if (files.some((file) => file.size > MAX_PASTE_FILE))
      throw new Error("单个附件不能超过 64 MiB");
    const added: ComposerReference[] = [];
    for (let i = 0; i < count; i++) {
      if (!valid()) return;
      const label = `正在保存附件 ${i + 1}/${count}`;
      setPasteProgress(`${label}…`);
      const entry = paths.length
        ? await importClipboardFile(hostId, projectId, paths[i])
        : await storePastedFile(
            files[i],
            hostId,
            valid,
            (percent) => {
              if (valid())
                setPasteProgress(
                  percent === 100 && hostId !== "local"
                    ? `正在上传到远程主机 ${i + 1}/${count}…`
                    : `${label} · ${percent}%`,
                );
            },
            longText ? "text" : undefined,
          );
      if (!valid()) return;
      added.push(entry);
    }
    return appendReferences(added, insertionOffset);
  }
  function appendReferences(added: ComposerReference[], offset?: number) {
    const current = readDraft();
    const entries = resolveComposerReferences(
      current.references,
      hostId,
      projectId,
      agent,
      projectPath,
    );
    const insertionOffset =
      current.text === value && offset !== undefined
        ? offset
        : current.text.length;
    const pathsSeen = new Set(entries.map((entry) => entry.path));
    const unique = added
      .filter((entry) => {
        if (pathsSeen.has(entry.path)) return false;
        pathsSeen.add(entry.path);
        return true;
      })
      .map((entry) =>
        entry.attachmentKind
          ? entry
          : { ...entry, inlineOffset: insertionOffset },
      );
    if (nonQuoteReferenceCount(entries) + nonQuoteReferenceCount(unique) > 20)
      throw new Error("最多添加 20 个附件或引用");
    if (
      inlineQuoteCount(entries) + inlineQuoteCount(unique) >
      MAX_INLINE_QUOTES
    )
      throw new Error(`最多添加 ${MAX_INLINE_QUOTES} 条内联引用`);
    const lastInline = unique.filter((entry) => !entry.attachmentKind).at(-1);
    if (lastInline) restoreCaret(insertionOffset, lastInline.path);
    setReferences({ scope, entries: [...entries, ...unique] });
    return !!lastInline;
  }
  async function addFiles(files: File[], retrying = false) {
    if (
      !files.length ||
      disabled ||
      sending ||
      hidden ||
      pasteBusy.current ||
      externalBusy
    )
      return;
    if (retryFiles.length && !retrying) {
      setNotice("请先重试或移除未添加附件");
      return;
    }
    const context = currentContext.current;
    const operation = ++pasteOperation.current;
    const valid = () =>
      context === currentContext.current &&
      operation === pasteOperation.current;
    pasteBusy.current = true;
    setPasting(true);
    setNotice("");
    setRetryFiles([]);
    close();
    try {
      await storeAttachments(files, [], valid);
    } catch (cause) {
      if (valid()) {
        setNotice(`${message(cause)}（未添加本次附件，草稿已保留）`);
        setRetryFiles(files);
      }
    } finally {
      if (valid()) {
        pasteBusy.current = false;
        setPasting(false);
        setPasteProgress("");
        focusInput();
      }
    }
  }
  function dropFiles(event: React.DragEvent<HTMLDivElement>) {
    if (!dragHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepth.current = 0;
    setDragging(false);
    if (disabled || sending || hidden || pasteBusy.current || externalBusy)
      return;
    const directories = Array.from(event.dataTransfer.items ?? []).some(
      (item) => item.webkitGetAsEntry?.()?.isDirectory,
    );
    if (directories) {
      setNotice(
        "暂不支持上传文件夹，请选择其中的文件；工作区目录可通过引用添加",
      );
      return;
    }
    void addFiles(Array.from(event.dataTransfer.files));
  }
  async function paste(event: React.ClipboardEvent<HTMLElement>) {
    event.preventDefault();
    if (
      disabled ||
      sending ||
      pasteBusy.current ||
      externalBusy ||
      composing.current
    )
      return;
    const files = Array.from(event.clipboardData.files);
    const text = event.clipboardData.getData("text/plain");
    const hasHtmlType = Array.from(event.clipboardData.types ?? []).includes(
      "text/html",
    );
    const html = hasHtmlType ? event.clipboardData.getData("text/html") : "";
    const selection = inputSelection();
    if (!selection) return;
    let restoresCaret = false;
    const context = currentContext.current;
    const operation = ++pasteOperation.current;
    const valid = () =>
      context === currentContext.current &&
      operation === pasteOperation.current;
    pasteBusy.current = true;
    setPasting(true);
    setNotice("");
    setPasteProgress("正在读取剪贴板…");
    close();
    try {
      const nativePaths = await clipboardFilePaths();
      // A clipboard manager may replace the pasteboard after the paste event.
      // Keep the event's text snapshot authoritative unless it describes files.
      const textLines = text.trim().split(/\r?\n/);
      const paths =
        !text.trim() ||
        (textLines.length === nativePaths.length &&
          nativePaths.every((path, index) => {
            const line = textLines[index];
            return (
              line === path ||
              line === path.split("/").at(-1) ||
              line === `file://${path}` ||
              line === `file://${encodeURI(path)}`
            );
          }))
          ? nativePaths
          : [];
      if (!valid()) return;
      const transformed =
        !paths.length && !files.length
          ? smartPasteTransform({
              clipboardText: text,
              clipboardHtml: html,
              hasHtmlType,
              currentValue: value,
              selectionStart: selection.start,
              selectionEnd: selection.end,
            })
          : null;
      const effectiveText = transformed ?? text;
      const longText =
        !paths.length && !files.length && isLongPaste(effectiveText);
      if (!paths.length && !files.length && !longText) {
        if (!effectiveText) throw new Error("剪贴板中没有可粘贴的文本或文件");
        if (draftChanged()) throw new Error("输入内容已变化，请重新粘贴");
        restoresCaret = replaceTrigger(
          effectiveText.replace(/\r\n?/g, "\n"),
          undefined,
          selection,
        );
        return;
      }
      const items = longText
        ? [
            new File([effectiveText], `粘贴文本-${Date.now()}.txt`, {
              type: "text/plain",
            }),
          ]
        : files;
      restoresCaret = !!(await storeAttachments(
        items,
        paths,
        valid,
        longText,
        selection.start,
      ));
    } catch (cause) {
      if (valid())
        setNotice(`${message(cause)}（未添加本次附件，剪贴板内容未改变）`);
    } finally {
      if (valid()) {
        pasteBusy.current = false;
        setPasting(false);
        setPasteProgress("");
        if (!restoresCaret)
          requestAnimationFrame(() => {
            if (valid()) focusInput();
          });
      }
    }
  }
  async function submit() {
    if (
      disabled ||
      sending ||
      submitting.current ||
      pasteBusy.current ||
      retryFiles.length
    )
      return;
    if (localNavigation) {
      await openAppCommand(localNavigation);
      return;
    }
    const nativeCommand = leadingSlashCommand(value);
    const knownEntry = nativeCommand
      ? commands.find((command) => command.name === nativeCommand)
      : undefined;
    if (sideChat && action) {
      setNotice("任务分支不支持 Agent 原生命令，可调用技能或输入普通消息。");
      return;
    }
    if (
      sideChat &&
      nativeCommand &&
      (knownEntry !== undefined
        ? knownEntry.kind !== "skill"
        : commandsLoadedScope === catalogScope ||
          nativeCommand === "review" ||
          (isAlwaysNativeCommand(nativeCommand) &&
            (agent === "claude" || nativeCommand !== "init")))
    ) {
      setNotice("任务分支不支持 Agent 原生命令，可调用技能或输入普通消息。");
      return;
    }
    if (
      sideChat &&
      nativeCommand &&
      !knownEntry &&
      (!connected || !projectId)
    ) {
      setNotice("请先连接项目所在主机");
      return;
    }
    const knownNonSkill =
      !!nativeCommand &&
      (knownEntry !== undefined
        ? knownEntry.kind !== "skill"
        : commandsLoadedScope === catalogScope &&
          isAlwaysNativeCommand(nativeCommand));
    if (knownNonSkill && props.quotes?.length) {
      setNotice("请先移除引用的文本片段，再使用 Agent 原生命令。");
      return;
    }
    if (knownNonSkill && props.annotations?.length) {
      setNotice("请先移除注释，再使用 Agent 原生命令。");
      return;
    }
    if (knownNonSkill && props.canvasTask) {
      setNotice("请先移除画布标注，再使用 Agent 原生命令。");
      return;
    }
    if (knownNonSkill && attached.length) {
      const hasQuoteOnly = attached.every((entry) => !!entry.quoteRef);
      setNotice(
        hasQuoteOnly
          ? "Agent 命令使用原生参数，请先移除内联引用，避免改变命令含义。"
          : "Agent 命令使用原生参数，请先移除项目引用，避免改变命令含义。",
      );
      return;
    }
    if (
      !value.trim() &&
      !attached.length &&
      !props.hasContext &&
      !props.quotes?.length &&
      !props.canvasTask
    )
      return;
    const owner = scope;
    const commandContext = currentContext.current;
    submitting.current = true;
    close();
    try {
      let catalog = commands;
      if (
        nativeCommand &&
        !knownEntry &&
        commandsLoadedScope !== catalogScope &&
        (sideChat ||
          agent !== "opencode" ||
          props.quotes?.length ||
          props.annotations?.length ||
          props.canvasTask ||
          attached.length)
      ) {
        try {
          const response = await request(hostId, {
            method: "agent_commands",
            agent,
            ...(projectId ? { project_id: projectId } : {}),
            ...(activeProviderSelection
              ? { provider_selection: activeProviderSelection }
              : {}),
          });
          if (response.kind !== "agent_commands")
            throw new Error("无法读取原生命令列表");
          catalog = response.commands;
          if (
            currentScope.current === owner &&
            currentContext.current === commandContext
          ) {
            setCommands(response.commands);
            setCommandsLoadedScope(catalogScope);
          }
        } catch (cause) {
          if (
            currentScope.current !== owner ||
            currentContext.current !== commandContext
          )
            return;
          if (sideChat) throw cause;
          if (props.quotes?.length) {
            setNotice("请先移除引用的文本片段，再使用 Agent 原生命令。");
            return;
          }
          if (props.annotations?.length) {
            setNotice("请先移除注释，再使用 Agent 原生命令。");
            return;
          }
          if (props.canvasTask) {
            setNotice("请先移除画布标注任务，再使用 Agent 原生命令。");
            return;
          }
          if (agent !== "opencode") {
            if (attached.length) {
              setNotice(
                "Agent 命令使用原生参数，请先移除项目引用，避免改变命令含义。",
              );
              return;
            }
            throw cause;
          }
        }
        if (
          currentScope.current !== owner ||
          currentContext.current !== commandContext
        )
          return;
      }
      const uiAction = appCommandAction(
        value,
        catalog,
        sideAgent,
        !!props.onOpenScheduleDialog,
      );
      if (
        uiAction &&
        (!sideChat || uiAction === "model" || uiAction === "effort")
      ) {
        await openAppCommand(uiAction);
        return;
      }
      const matched = nativeCommand
        ? catalog.find((command) => command.name === nativeCommand)
        : undefined;
      const isSkill = matched?.kind === "skill";
      if (sideChat && nativeCommand && !isSkill) {
        setNotice("任务分支不支持 Agent 原生命令，可调用技能或输入普通消息。");
        return;
      }
      if (nativeCommand && !isSkill && (agent !== "opencode" || matched)) {
        if (props.quotes?.length) {
          setNotice("请先移除引用的文本片段，再使用 Agent 原生命令。");
          return;
        }
        if (props.annotations?.length) {
          setNotice("请先移除注释，再使用 Agent 原生命令。");
          return;
        }
        if (props.canvasTask) {
          setNotice("请先移除画布标注任务，再使用 Agent 原生命令。");
          return;
        }
        if (attached.length) {
          const hasQuoteOnly = attached.every((entry) => !!entry.quoteRef);
          setNotice(
            hasQuoteOnly
              ? "Agent 命令使用原生参数，请先移除内联引用，避免改变命令含义。"
              : "Agent 命令使用原生参数，请先移除项目引用，避免改变命令含义。",
          );
          return;
        }
      }
      const baseText = props.skillCreator ? skillCreatorPrompt(value) : value;
      const skillPrefixLen = baseText.length - value.length;
      const hasInlineQuotes = attached.some((entry) => !!entry.quoteRef);
      const positionedReferences = attached.map((entry) =>
        entry.attachmentKind
          ? entry
          : {
              ...entry,
              inlineOffset:
                (entry.inlineOffset ?? value.length) + skillPrefixLen,
            },
      );
      if (
        props.canvasTask &&
        !canvasTaskMatchesScope(props.canvasTask, hostId, projectId)
      ) {
        throw new Error(
          "待发送的画布标注任务属于其他主机或项目，请先移除后再发送。",
        );
      }
      const prompt = composeUserPrompt({
        text: baseText,
        references: positionedReferences,
        annotations: props.annotations ?? [],
        forwardedQuotes: !sideChat ? (props.quotes ?? []) : [],
        canvasTask: props.canvasTask,
        isSkill,
      });
      if (
        (props.annotations?.length ||
          hasInlineQuotes ||
          props.canvasTask ||
          (!sideChat && props.quotes?.length)) &&
        new TextEncoder().encode(prompt).length > 128 * 1024
      )
        throw new Error(
          props.quotes?.length || hasInlineQuotes
            ? "消息、引用文本与注释总内容过长，请缩短后再发送。"
            : props.canvasTask
              ? "消息与画布标注总内容过长，请缩短后再发送。"
              : "消息与注释总内容过长，请缩短后再发送。",
        );
      if (sessionMentions && attached.some((entry) => !!entry.sessionRef)) {
        await sessionMentions.stageSessionSnapshots(hostId, attached);
      }
      let pendingSnapshotStaging:
        ((targetSessionId: string) => Promise<void>) | undefined;
      if (
        (props.enableContextMentions ?? !!sessionMentions) &&
        attached.some((entry) => !!entry.contextRef)
      ) {
        const allCtxRefs = attached
          .map((e) =>
            e.contextRef
              ? { label: e.name || e.contextRef.uri, ref: e.contextRef }
              : null,
          )
          .filter((x): x is NonNullable<typeof x> => x !== null);
        if (allCtxRefs.length > 0) {
          if (!projectId) {
            throw new Error(
              "当前会话未绑定项目，无法发送上下文引用；请先选择目标项目或移除引用。",
            );
          }
          const projCatRes = await request(hostId, {
            method: "context_catalog",
            scope: "project",
            project_id: projectId,
            limit: 0,
          });
          const projCfg =
            projCatRes.kind === "context_catalog"
              ? projCatRes.project_config
              : undefined;
          if (!projCfg) {
            throw new Error("无法校验当前项目的上下文授权状态，请稍后重试。");
          }

          const slugifySeg = async (raw: string): Promise<string> => {
            let out = "";
            let prevDash = false;
            for (const ch of raw) {
              if (/^[a-zA-Z0-9]$/.test(ch)) {
                out += ch.toLowerCase();
                prevDash = false;
              } else if (
                (ch === "_" || ch === "-" || ch === "." || /\s/.test(ch)) &&
                out.length > 0 &&
                !prevDash
              ) {
                out += "-";
                prevDash = true;
              }
            }
            const trimmed = out.replace(/^-+|-+$/g, "");
            if (!trimmed) {
              const digest = new Uint8Array(
                await globalThis.crypto.subtle.digest(
                  "SHA-256",
                  new TextEncoder().encode(raw),
                ),
              );
              const hex8 = Array.from(digest.slice(0, 4), (b) =>
                b.toString(16).padStart(2, "0"),
              ).join("");
              return `p-${hex8}`;
            }
            return Array.from(trimmed).slice(0, 48).join("");
          };
          const matchesProjectSelector = async (
            id: string,
            name: string,
            selector: string,
          ): Promise<boolean> => {
            if (id === selector) return true;
            const id8 = id.slice(0, 8).toLowerCase();
            const slug = await slugifySeg(name);
            const selLower = selector.toLowerCase();
            return selLower === slug || selLower === `${slug}-${id8}`;
          };
          const inferGlobalCid = (uri: string): string => {
            const cid = uri.slice("ctx://global/".length).split("/")[0] || "";
            return cid === "note" || cid === "builtin:notes"
              ? "builtin:notes"
              : cid;
          };

          if (hostId !== "local") {
            await request("local", {
              method: "context_hub_sync_project_policy",
              host_id: hostId,
              project_id: projCfg.project_id,
              path_fingerprint: projCfg.path_changed_reauth_required
                ? `invalidated:reauth_required:${projCfg.path_fingerprint}`
                : projCfg.path_fingerprint,
              inherit_env_defaults: projCfg.path_changed_reauth_required
                ? false
                : projCfg.inherit_env_defaults,
              enabled_global_connectors: projCfg.path_changed_reauth_required
                ? []
                : projCfg.enabled_global_connectors,
              disabled_global_connectors: projCfg.disabled_global_connectors,
              bootstrap_only: !projCfg.path_changed_reauth_required,
            }).catch(() => undefined);
          }

          const validDetails: import("./protocol").ContextItemDetail[] = [];
          for (const { label, ref } of allCtxRefs) {
            if (ref.uri.startsWith("ctx://global/")) {
              if (projCfg.path_changed_reauth_required) {
                throw new Error(
                  `当前项目目录已变更，原有全局连接器授权已失效；请重新确认授权或移除引用「${label}」后再发送。`,
                );
              }
              const cid = inferGlobalCid(ref.uri);
              if (
                projCfg.disabled_global_connectors.includes(cid) ||
                (!projCfg.inherit_env_defaults &&
                  !projCfg.enabled_global_connectors.includes(cid))
              ) {
                throw new Error(
                  `当前项目未启用全局连接器「${cid}」，无法发送引用「${label}」。`,
                );
              }
              const hubAccess = await request("local", {
                method: "context_hub_verify_access",
                origin_host_id: hostId,
                origin_project_id: projCfg.project_id,
                origin_path_fingerprint: projCfg.path_fingerprint,
              });
              if (
                hubAccess.kind !== "context_hub_access" ||
                !hubAccess.allowed_global_connectors.includes(cid)
              ) {
                throw new Error(
                  `当前项目未授权访问全局连接器「${cid}」，已阻止发送引用「${label}」。`,
                );
              }
              if (hostId !== "local") {
                const res = await request("local", {
                  method: "context_read",
                  uri: ref.uri,
                  full_body: true,
                  peer_caller: {
                    origin_host_id: hostId,
                    origin_host_name: hostId,
                    origin_project_id: projCfg.project_id,
                    origin_project_name: projCfg.project_name,
                    origin_project_path: projCfg.project_path,
                    origin_path_fingerprint: projCfg.path_fingerprint,
                    allowed_global_connectors:
                      hubAccess.allowed_global_connectors,
                  },
                });
                if (res.kind === "context_item") {
                  validDetails.push(res.detail);
                }
              }
              continue;
            }

            const withoutScheme = ref.uri.startsWith("ctx://")
              ? ref.uri.slice("ctx://".length)
              : "";
            const uriSegs = withoutScheme.split("/");
            const rawUriHost = uriSegs[0] ?? "";
            const projSel = uriSegs[1] ?? "";
            const kindSeg = uriSegs[2] ?? "";
            const effectiveSrcHost =
              !rawUriHost || rawUriHost === "self" ? hostId : rawUriHost;
            const isNonDocProjectItem =
              ref.uri.includes("/note/") || ref.uri.includes("/session/");
            const refProjectId = ref.projectId?.trim() || undefined;

            if (kindSeg === "peer") {
              const peerTargetHost = uriSegs[3] ?? "";
              const peerTargetProjId = (uriSegs[4] ?? "").split("#")[0] ?? "";
              const hasAuthoritativeOwnerId =
                Boolean(refProjectId) && refProjectId !== peerTargetProjId;
              const projId8 = projCfg.project_id.slice(0, 8).toLowerCase();
              const belongsToCurrentProject =
                effectiveSrcHost === hostId &&
                (hasAuthoritativeOwnerId
                  ? refProjectId === projCfg.project_id
                  : (await matchesProjectSelector(
                      projCfg.project_id,
                      projCfg.project_name,
                      projSel,
                    )) ||
                    (Boolean(projId8) &&
                      projSel.toLowerCase().endsWith(`-${projId8}`)));
              if (!belongsToCurrentProject) {
                throw new Error(
                  `关联项目引用「${label}」不属于当前项目，已阻止发送。`,
                );
              }
              const activePeerLink = projCfg.peers.find(
                (link) =>
                  link.peer_host_id === peerTargetHost &&
                  link.peer_project_id === peerTargetProjId,
              );
              if (!activePeerLink) {
                throw new Error(
                  `当前项目未关联目标项目（${peerTargetHost}/${peerTargetProjId}），无法发送引用「${label}」。`,
                );
              }
              if (!activePeerLink.valid) {
                throw new Error(
                  activePeerLink.invalidation_reason ||
                    `关联项目「${activePeerLink.peer_project_name}」目录指纹已变更，请重新授权后再发送。`,
                );
              }
              continue;
            }

            if (
              effectiveSrcHost === hostId &&
              isNonDocProjectItem &&
              !refProjectId
            ) {
              // Resolve authoritative persisted ownership on the execution host (immune to project
              // renames AND rejecting same-host name collisions against unlinked projects).
              await request(hostId, {
                method: "context_read",
                uri: ref.uri,
                project_id: projCfg.project_id,
                offset: 0,
                full_body: false,
              });
              continue;
            }

            const isSameProject =
              effectiveSrcHost === hostId &&
              (refProjectId
                ? refProjectId === projCfg.project_id
                : await matchesProjectSelector(
                    projCfg.project_id,
                    projCfg.project_name,
                    projSel,
                  ));
            if (isSameProject) {
              continue;
            }

            let matchedLink: import("./protocol").ContextPeerLink | undefined;
            if (refProjectId) {
              matchedLink = projCfg.peers.find(
                (link) =>
                  link.peer_host_id === effectiveSrcHost &&
                  link.peer_project_id === refProjectId,
              );
            } else {
              if (isNonDocProjectItem) {
                const selLower = projSel.toLowerCase();
                const id8Matches = projCfg.peers.filter((link) => {
                  if (link.peer_host_id !== effectiveSrcHost) return false;
                  const id8 = link.peer_project_id.slice(0, 8).toLowerCase();
                  return Boolean(id8) && selLower.endsWith(`-${id8}`);
                });
                if (id8Matches.length === 1) {
                  matchedLink = id8Matches[0];
                }
              }
              if (!matchedLink) {
                for (const link of projCfg.peers) {
                  if (
                    link.peer_host_id === effectiveSrcHost &&
                    (await matchesProjectSelector(
                      link.peer_project_id,
                      link.peer_project_name,
                      projSel,
                    ))
                  ) {
                    matchedLink = link;
                    break;
                  }
                }
              }
            }
            if (!matchedLink) {
              // Same-host sibling worktree session turns share `repo_key` without a peer link;
              // let the host server validate same-host turn URIs directly without cross-host staging.
              if (
                effectiveSrcHost === hostId &&
                ref.uri.includes("/session/")
              ) {
                continue;
              }
              throw new Error(
                `当前项目未关联来源项目（${effectiveSrcHost}/${projSel}），已阻止向目标主机传输引用「${label}」。`,
              );
            }
            if (!matchedLink.valid) {
              throw new Error(
                matchedLink.invalidation_reason ||
                  `关联项目「${matchedLink.peer_project_name}」目录指纹已变更，请重新授权后再发送。`,
              );
            }

            if (effectiveSrcHost === hostId) {
              continue;
            }

            // Cross-host reference: re-authorize exact `(origin, target_host, target_project_id)` on Desktop Hub BEFORE reading plaintext!
            const hubAccess = await request("local", {
              method: "context_hub_verify_access",
              origin_host_id: hostId,
              origin_project_id: projCfg.project_id,
              origin_path_fingerprint: projCfg.path_fingerprint,
              target_host_id: effectiveSrcHost,
              target_project_id: matchedLink.peer_project_id,
            });
            if (
              hubAccess.kind !== "context_hub_access" ||
              !hubAccess.authorized_target_project_ids.includes(
                matchedLink.peer_project_id,
              )
            ) {
              throw new Error(
                `桌面端未授权当前项目跨主机读取「${label}」，已阻止传输正文。`,
              );
            }

            const peerCaller: import("./protocol").ContextPeerGrantCaller = {
              origin_host_id: hostId,
              origin_host_name: hostId,
              origin_project_id: projCfg.project_id,
              origin_project_name: projCfg.project_name,
              origin_project_path: projCfg.project_path,
              origin_path_fingerprint: projCfg.path_fingerprint,
              expected_target_path_fingerprint:
                hubAccess.expected_target_path_fingerprint ??
                matchedLink.peer_path_fingerprint,
              authorized_target_project_id: matchedLink.peer_project_id,
              allowed_global_connectors: hubAccess.allowed_global_connectors,
            };

            try {
              const readRes = await request(effectiveSrcHost, {
                method: "context_read",
                uri: ref.uri,
                project_id: matchedLink.peer_project_id,
                full_body: true,
                peer_caller: peerCaller,
              });
              if (readRes.kind === "context_item") {
                validDetails.push(readRes.detail);
              }
            } catch (readErr) {
              const msg = message(readErr);
              if (
                msg.includes("authorization_denied") ||
                msg.includes("authorization_invalidated_path_changed")
              ) {
                throw readErr;
              }
              // Source host temporarily offline: no plaintext read or transmitted;
              // existing sessions may still read any previously staged authorized snapshot.
            }
          }

          if (validDetails.length > 0) {
            const utf8Encoder = new TextEncoder();
            const MAX_SNAPSHOT_BODY_BYTES = 256 * 1024;
            const MAX_STAGE_SNAPSHOT_RPC_BYTES = 1024 * 1024; // 1 MiB target batch (< 2 MiB MAX_FRAME)
            const HARD_SINGLE_SNAPSHOT_RPC_BYTES = 1800 * 1024;
            const MAX_STAGE_BATCH_ITEMS = 32;

            const batches: import("./protocol").ContextItemDetail[][] = [];
            let currentBatch: import("./protocol").ContextItemDetail[] = [];
            let currentBatchBytes = 2; // "[]"

            for (const detail of validDetails) {
              const bodyBytes = utf8Encoder.encode(detail.body).length;
              if (bodyBytes > MAX_SNAPSHOT_BODY_BYTES) {
                throw new Error(
                  `引用「${detail.item.title || detail.item.uri}」正文（${bodyBytes} B）超过离线快照 256 KiB 上限，请按章节引用或精简后再发送。`,
                );
              }
              // Strip duplicate `envelope` before transport & SQLite staging; the execution host
              // reconstructs `<continue-context>` envelopes dynamically on read.
              const compact: import("./protocol").ContextItemDetail = {
                ...detail,
                envelope: "",
              };
              const itemJsonBytes = utf8Encoder.encode(
                JSON.stringify(compact),
              ).length;
              if (itemJsonBytes > HARD_SINGLE_SNAPSHOT_RPC_BYTES) {
                throw new Error(
                  `引用「${detail.item.title || detail.item.uri}」序列化快照（${itemJsonBytes} B）超过单帧传输上限，无法暂存。`,
                );
              }
              const addedBytes =
                (currentBatch.length > 0 ? 1 : 0) + itemJsonBytes;
              if (
                currentBatch.length > 0 &&
                (currentBatchBytes + addedBytes >
                  MAX_STAGE_SNAPSHOT_RPC_BYTES ||
                  currentBatch.length >= MAX_STAGE_BATCH_ITEMS)
              ) {
                batches.push(currentBatch);
                currentBatch = [compact];
                currentBatchBytes = 2 + itemJsonBytes;
              } else {
                currentBatch.push(compact);
                currentBatchBytes += addedBytes;
              }
            }
            if (currentBatch.length > 0) {
              batches.push(currentBatch);
            }

            pendingSnapshotStaging = async (targetSessionId: string) => {
              for (const batch of batches) {
                await request(hostId, {
                  method: "stage_context_snapshots",
                  session_id: targetSessionId,
                  items: batch,
                });
              }
            };
          }
        }
      }
      if (!root.current || currentContext.current !== commandContext) return;
      if (sessionId && pendingSnapshotStaging) {
        await pendingSnapshotStaging(sessionId);
      }
      const submitOptions =
        !sessionId && pendingSnapshotStaging
          ? { beforeSend: pendingSnapshotStaging }
          : undefined;
      const accepted = submitOptions
        ? await onSubmit(prompt, submitOptions)
        : await onSubmit(prompt);
      if (accepted) {
        if (!props.referenceState && currentScope.current === owner)
          setReferences({ scope: owner, entries: [] });
        setNotice("");
      }
    } catch (cause) {
      if (currentScope.current === owner) setNotice(message(cause));
    } finally {
      submitting.current = false;
    }
  }
  async function openAppCommand(action: AppCommandAction) {
    close();
    if (action === "schedule") {
      if (!props.onOpenScheduleDialog) {
        setNotice("当前主机的 Server 暂不支持定时任务。");
        return;
      }
      const prompt = extractScheduleCommandPrompt(value);
      props.onOpenScheduleDialog(prompt);
      onChange("");
      setNotice("");
      return;
    }
    if (action === "side") {
      if (!props.onOpenSideChat) {
        setNotice(
          "任务分支需要已开始的 Claude Code、Codex 或 Traex 主任务，且执行主机的 Server 须支持此功能。",
        );
        return;
      }
      const owner = currentContext.current;
      submitting.current = true;
      try {
        if (
          (await props.onOpenSideChat(value.trim().replace(/^\/\S+\s*/, ""))) &&
          currentContext.current === owner &&
          readDraft().text === value
        ) {
          onChange("");
          setNotice("");
        }
      } finally {
        submitting.current = false;
      }
      return;
    }
    if (action === "subagents") {
      if (!props.onOpenSubagents) {
        setNotice("无法打开子智能体面板");
        return;
      }
      props.onOpenSubagents();
    } else {
      const generation = modelCommandGeneration.current;
      const isCurrent = () => modelCommandGeneration.current === generation;
      const result = props.onOpenModelSettings
        ? props.onOpenModelSettings(action, isCurrent)
        : "无法打开模型设置";
      const error = result instanceof Promise ? await result : result;
      if (!isCurrent()) return;
      if (error) {
        setNotice(error);
        return;
      }
    }
    if (hasCommandArguments(value))
      setNotice(
        action === "subagents"
          ? subagentPanelArgumentNotice
          : `已打开${action === "model" ? "模型" : "思考强度"}菜单；请在菜单中选择，输入内容已保留。`,
      );
    else {
      onChange("");
      setNotice("");
    }
  }
  function keys(event: React.KeyboardEvent) {
    if (
      event.nativeEvent.isComposing ||
      composing.current ||
      event.keyCode === 229
    )
      return;
    if (menu) {
      if (addMenu && event.key !== "Escape") return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
        focusInput();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setSelected(
          (index + (event.key === "ArrowDown" ? 1 : -1) + options.length) %
            Math.max(1, options.length),
        );
        return;
      }
      if (
        (event.key === "Enter" && !event.shiftKey) ||
        (event.key === "Tab" &&
          !event.shiftKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey)
      ) {
        event.preventDefault();
        const option = options[index];
        const entry = entries.find(
          (item) => `entry:${item.path}` === option?.id,
        );
        if (event.key === "Tab") {
          if (entry?.directory) completeDirectory(entry);
          else if (entry) attach(entry);
          else option?.choose();
        } else if (entry) {
          attach(entry);
        } else {
          option?.choose();
        }
        return;
      }
    }
    if (
      !menu &&
      visiblePrediction &&
      !submitting.current &&
      !pasteBusy.current &&
      !root.current?.querySelector(EXPANDED_TOOLBAR_CONTROL)
    ) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismissPrediction();
        return;
      }
      if (
        event.key === "Tab" &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        readDraft().text === "" &&
        input.current?.value === ""
      ) {
        event.preventDefault();
        dismissPrediction();
        replaceTrigger(visiblePrediction.text, undefined, {
          start: 0,
          end: 0,
          selectedPaths: [],
        });
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submit();
    }
  }
  return (
    <div
      className={`composer ${!connected ? "disabled" : ""}${dragging ? " composer-dragging" : ""}`}
      ref={root}
      onDragEnter={(event) => {
        if (!dragHasFiles(event.dataTransfer)) return;
        event.preventDefault();
        if (
          !disabled &&
          !sending &&
          !hidden &&
          !pasteBusy.current &&
          !externalBusy
        ) {
          dragDepth.current++;
          setDragging(true);
        }
      }}
      onDragOver={(event) => {
        if (!dragHasFiles(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect =
          disabled || sending || hidden || pasting || externalBusy
            ? "none"
            : "copy";
      }}
      onDragLeave={(event) => {
        event.preventDefault();
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (!dragDepth.current) setDragging(false);
      }}
      onDrop={dropFiles}
      onMouseOver={(event) => {
        const target = event.target as Element | null;
        const chip = target?.closest<HTMLElement>(
          "[data-session-reference-path], [data-quote-reference-path]",
        );
        if (!chip) return;
        const sessionPath = chip.dataset.sessionReferencePath;
        const quotePath = chip.dataset.quoteReferencePath;
        const entry = sessionPath
          ? inlineAttached.find(
              (item) => item.path === sessionPath && !!item.sessionRef,
            )
          : quotePath
            ? inlineAttached.find(
                (item) => item.path === quotePath && !!item.quoteRef,
              )
            : undefined;
        if (!entry) return;
        if (hoveredChip?.anchor === chip) return;
        if (chipHoverTimer.current !== null)
          clearTimeout(chipHoverTimer.current);
        chipHoverTimer.current = setTimeout(
          () => {
            chipHoverTimer.current = null;
            if (chip.isConnected) {
              setHoveredChip({ anchor: chip, entry });
            }
          },
          entry.quoteRef ? 250 : 350,
        );
      }}
      onMouseOut={(event) => {
        const target = event.target as Element | null;
        const chip = target?.closest<HTMLElement>(
          "[data-session-reference-path], [data-quote-reference-path]",
        );
        if (!chip) return;
        const related = event.relatedTarget as Node | null;
        if (related && chip.contains(related)) return;
        if (chipHoverTimer.current !== null) {
          clearTimeout(chipHoverTimer.current);
          chipHoverTimer.current = null;
        }
        setHoveredChip((prev) => (prev?.anchor === chip ? null : prev));
      }}
      onClickCapture={(event) => {
        const target = event.target as Element | null;
        const sessionChip = target?.closest<HTMLElement>(
          "[data-session-reference-path]",
        );
        if (sessionChip && sessionMentions) {
          const refPath = sessionChip.dataset.sessionReferencePath;
          const entry = inlineAttached.find(
            (item) => item.path === refPath && !!item.sessionRef,
          );
          if (entry?.sessionRef) {
            event.preventDefault();
            event.stopPropagation();
            setHoveredChip(null);
            void sessionMentions.openSessionReference(entry.sessionRef);
            return;
          }
        }
        const quoteChip = target?.closest<HTMLElement>(
          "[data-quote-reference-path]",
        );
        if (quoteChip) {
          const refPath = quoteChip.dataset.quoteReferencePath;
          const entry = inlineAttached.find(
            (item) => item.path === refPath && !!item.quoteRef,
          );
          if (entry?.quoteRef) {
            event.preventDefault();
            event.stopPropagation();
            if (chipHoverTimer.current !== null) {
              clearTimeout(chipHoverTimer.current);
              chipHoverTimer.current = null;
            }
            setHoveredChip(null);
            setOpenQuoteChip({ anchor: quoteChip, entry });
          }
        }
      }}
    >
      {(props.winterDecor !== undefined ||
        props.runningStream !== undefined) && (
        <ComposerWinterDecor
          effect={props.welcomeEffect}
          active={!!props.winterDecor && !menu && !dragging}
          runningStream={!!props.runningStream && !menu && !dragging}
          instantExit={props.winterInstantExit}
        />
      )}
      <input
        type="file"
        multiple
        hidden
        ref={fileInput}
        aria-label="选择本机附件"
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (pickerContext.current === currentContext.current)
            void addFiles(files);
          pickerContext.current = null;
          setPickingFiles(false);
        }}
      />
      {dragging && (
        <div className="composer-drop-hint" role="status">
          松开以添加附件
        </div>
      )}
      {menu && addMenu && (
        <div
          className="composer-menu composer-add-menu"
          role="menu"
          aria-label="添加文件"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              keys(event);
              return;
            }
            if (event.key === "Tab") {
              close();
              return;
            }
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const buttons = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>(
                  "button:not(:disabled)",
                ),
              );
              const index = buttons.indexOf(
                document.activeElement as HTMLButtonElement,
              );
              buttons[
                (index +
                  (event.key === "ArrowDown" ? 1 : -1) +
                  buttons.length) %
                  buttons.length
              ]?.focus();
            }
          }}
        >
          <button
            role="menuitem"
            disabled={
              !connected || !projectId || pasting || !!retryFiles.length
            }
            onClick={() => {
              pickerContext.current = currentContext.current;
              setPickingFiles(true);
              close();
              fileInput.current?.click();
            }}
          >
            <FileText size={16} />
            <span>
              添加本机文件…<small>从这台电脑选择文件，可多选</small>
            </span>
          </button>
          <button
            role="menuitem"
            disabled={!connected || !projectId || pasting}
            onClick={() => {
              close();
              setBrowse("");
              focusInput();
            }}
          >
            <Folder size={16} />
            <span>
              引用工作区文件…
              <small>
                {hostId === "local"
                  ? "浏览本机工作区，仅引用路径"
                  : "浏览远程工作区，仅引用路径"}
              </small>
            </span>
          </button>
        </div>
      )}
      {menu && !addMenu && (
        <div
          className={`composer-menu${mode === "commands" ? " composer-command-menu" : ""}`}
          onKeyDown={keys}
        >
          {external && mode === "files" ? (
            <div
              className="composer-external-path"
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === "Escape") {
                  close();
                  focusInput();
                }
                if (
                  event.key === "Enter" &&
                  !event.nativeEvent.isComposing &&
                  event.keyCode !== 229
                ) {
                  event.preventDefault();
                  void addExternal();
                }
              }}
            >
              <label className="composer-menu-search">
                <Folder size={14} aria-hidden="true" />
                <input
                  autoFocus
                  aria-label="引用绝对路径"
                  placeholder={
                    hostId === "local"
                      ? "/Users/你/文件或目录"
                      : "/home/user/文件或目录（远程主机）"
                  }
                  value={externalPath}
                  onChange={(event) => setExternalPath(event.target.value)}
                  disabled={externalBusy}
                />
              </label>
              <button
                disabled={externalBusy || !externalPath.trim() || !connected}
                onClick={() => void addExternal()}
              >
                {externalBusy ? "正在检查…" : "添加引用"}
              </button>
            </div>
          ) : (
            browse !== null && (
              <label className="composer-menu-search">
                <Search size={14} aria-hidden="true" />
                <input
                  autoFocus
                  aria-label="搜索当前目录"
                  placeholder={path ? `筛选 ${path}…` : "搜索当前目录…"}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  aria-controls={listId}
                  aria-activedescendant={
                    options.length ? `${listId}-${index}` : undefined
                  }
                />
              </label>
            )
          )}
          <div
            hidden={external && mode === "files"}
            role="listbox"
            id={listId}
            aria-label={mode === "commands" ? "斜杠命令" : "项目引用"}
            className="composer-menu-list"
          >
            {options.map((option, i) => {
              const Icon =
                option.icon === "session"
                  ? null
                  : option.icon === "context"
                    ? Layers
                    : option.icon === "folder"
                      ? Folder
                      : option.icon === "file"
                        ? FileText
                        : option.icon === "back"
                          ? ArrowLeft
                          : option.badge
                            ? Box
                            : option.uiAction === "model"
                              ? Cpu
                              : option.uiAction === "effort"
                                ? SlidersHorizontal
                                : option.uiAction === "subagents"
                                  ? GitFork
                                  : option.uiAction === "side"
                                    ? CornerDownRight
                                    : option.uiAction === "schedule"
                                      ? Clock
                                      : Terminal;
              const folderEntry =
                option.icon === "folder" && option.id.startsWith("entry:")
                  ? entries.find((item) => `entry:${item.path}` === option.id)
                  : undefined;
              const showSection =
                option.section && option.section !== options[i - 1]?.section;
              return (
                <Fragment key={option.id}>
                  {showSection && (
                    <div
                      className="composer-menu-section-label"
                      role="presentation"
                    >
                      {option.section}
                    </div>
                  )}
                  <div
                    id={`${listId}-${i}`}
                    title={
                      option.id.startsWith("entry:")
                        ? option.id.slice(6)
                        : option.icon === "command"
                          ? [option.id, option.detail]
                              .filter(Boolean)
                              .join(" · ")
                          : `${option.label} ${option.detail}`.trim()
                    }
                    role="option"
                    aria-selected={i === index}
                    onMouseEnter={() => setSelected(i)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={option.choose}
                    className={`composer-menu-option${option.icon === "session" ? " composer-menu-option--session" : ""}`}
                  >
                    {Icon && (
                      <Icon size={14.5} strokeWidth={1.75} aria-hidden="true" />
                    )}
                    <span className="composer-menu-option-primary">
                      {option.icon === "command" ? option.id : option.label}
                    </span>
                    {option.badge && (
                      <Badge className="composer-command-badge">
                        {option.badge}
                      </Badge>
                    )}
                    {option.detail && <small>{option.detail}</small>}
                    {folderEntry && (
                      <span
                        className="composer-menu-folder-drill"
                        aria-hidden="true"
                        onClick={(event) => {
                          event.stopPropagation();
                          completeDirectory(folderEntry);
                        }}
                      >
                        {i === index && (
                          <span className="composer-menu-hint">Tab</span>
                        )}
                        <ChevronRight size={13.5} />
                      </span>
                    )}
                  </div>
                </Fragment>
              );
            })}
            {loading && (
              <>
                {groupedReferenceMenu && sessionOptions.length > 0 && (
                  <div
                    className="composer-menu-section-label"
                    role="presentation"
                  >
                    文件
                  </div>
                )}
                <p role="status">
                  {mode === "commands"
                    ? "正在读取命令与技能…"
                    : "正在读取项目目录…"}
                </p>
              </>
            )}
            {error && !sessionOptions.length && (
              <div className="composer-menu-error" role="alert">
                {error}
                <button onClick={() => retry((n) => n + 1)}>重试</button>
              </div>
            )}
            {!loading && !error && !options.length && (
              <p>
                没有匹配项
                {mode === "files" && "，可输入目录路径继续查找"}
                {mode === "commands" &&
                  !sideChat &&
                  "，以当前 Agent 返回的命令与技能为准"}
              </p>
            )}
          </div>
          {mode === "files" && (
            <div
              className="composer-reference-actions"
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === "Escape") {
                  close();
                  focusInput();
                }
              }}
            >
              {externalError && <p role="alert">{externalError}</p>}
              {hostId === "local" && external && (
                <>
                  <button
                    disabled={externalBusy || !connected}
                    onClick={() => void addExternal(false)}
                  >
                    <FileText size={14.5} />
                    选择文件并引用…
                  </button>
                  <button
                    disabled={externalBusy || !connected}
                    onClick={() => void addExternal(true)}
                  >
                    <Folder size={14.5} />
                    选择文件夹并引用…
                  </button>
                </>
              )}
              <button
                disabled={externalBusy}
                onClick={() => {
                  setExternal((current) => !current);
                  setExternalError("");
                }}
              >
                <Folder size={14.5} aria-hidden="true" />
                {external
                  ? "返回项目目录"
                  : hostId === "local"
                    ? "引用本机路径…"
                    : "引用远程路径…"}
              </button>
            </div>
          )}
        </div>
      )}
      {props.skillCreator && !concealSubmitted && (
        <div
          className="composer-skill-preset"
          role="group"
          aria-label="已选择技能"
        >
          <span title="Continue 内置的技能创建指引；发送需求后创建全局技能">
            <Box size={16} />
            Skill Creator
            <button
              disabled={sending || pasting}
              aria-label="移除 Skill Creator"
              onClick={() => {
                props.onRemoveSkillCreator?.();
                focusInput();
              }}
            >
              <X size={13} />
            </button>
          </span>
        </div>
      )}
      <ImageGallery scope={scope} active={!hidden}>
        {!!separateAttached.length && !concealSubmitted && (
          <div className="composer-references" aria-label="已添加附件和引用">
            {separateAttached.map((entry) => (
              <span key={entry.path} title={entry.path}>
                <small className="composer-reference-kind">
                  {entry.attachmentKind ? "附件" : "引用"}
                </small>
                {!entry.directory && referenceKind(entry) === "image" ? (
                  <AttachmentImage
                    reference={entry}
                    variant="chip"
                    hostId={hostId}
                    projectId={projectId}
                    projectPath={projectPath}
                    sessionId={sessionId}
                    connected={connected}
                    active={!hidden}
                    onOpen={close}
                  />
                ) : (
                  <>
                    {entry.directory ? (
                      <Folder size={14} />
                    ) : entry.attachmentKind === "video" ? (
                      <FileVideo size={14} />
                    ) : (
                      <FileText size={14} />
                    )}
                    <span>
                      {entry.attachmentKind && !entry.directory
                        ? entry.name
                        : entry.path}
                    </span>
                  </>
                )}
                <button
                  disabled={sending || pasting}
                  aria-label={`${entry.attachmentKind ? "移除附件" : "移除引用"} ${entry.path}`}
                  onClick={() =>
                    setReferences({
                      scope,
                      entries: attached.filter(
                        (item) => item.path !== entry.path,
                      ),
                    })
                  }
                >
                  <X size={13} />
                </button>
              </span>
            ))}
          </div>
        )}
        {!concealSubmitted && props.context}
        {inlineMode ? (
          richMode ? (
            <ComposerRichInput
              key={`${editorContext}:rich`}
              ref={inlineInput}
              value={value}
              references={inlineAttached}
              currentHostId={hostId}
              recognizedCommands={recognizedCommands}
              activeCommandTriggerStart={activeCommandTriggerStart}
              label={props.inputLabel ?? "任务输入"}
              placeholder={placeholder}
              disabled={disabled || sending || pasting}
              autocomplete={autocomplete}
              onEdit={(text, entries, caret) => {
                if (
                  disabled ||
                  sending ||
                  submitting.current ||
                  concealSubmitted
                )
                  return;
                if (
                  caret &&
                  !hasRichComposerMarkdown(text, recognizedCommands, null)
                )
                  restoreCaret(caret.start, caret.afterPath);
                if (text !== value) onChange(text);
                const next = mergeEditedInlineReferences(entries);
                if (referencesChanged(attached, next))
                  setReferences({ scope, entries: next });
                setNotice("");
              }}
              onPaste={(event) => void paste(event)}
              onKeyDown={keys}
              onInputState={(text, offset) => {
                setBrowse(null);
                setAddMenu(false);
                setTrigger(
                  composing.current ? null : composerTrigger(text, offset),
                );
              }}
              onCompositionStart={() => {
                composing.current = true;
                setImeActive(true);
                close();
              }}
              onCompositionEnd={(text, offset) => {
                composing.current = false;
                setImeActive(false);
                const nextTrigger = composerTrigger(text, offset);
                const nextCmdStart =
                  nextTrigger?.kind === "commands" ? nextTrigger.start : null;
                if (
                  !hasRichComposerMarkdown(
                    text,
                    recognizedCommands,
                    nextCmdStart,
                  )
                )
                  restoreCaret(Math.max(0, offset));
                setTrigger(nextTrigger);
              }}
              renderImage={(entry) => (
                <AttachmentImage
                  reference={entry}
                  variant="chip"
                  hostId={hostId}
                  projectId={projectId}
                  projectPath={projectPath}
                  sessionId={sessionId}
                  connected={connected}
                  active={!hidden}
                  onOpen={close}
                />
              )}
              loadSkillInfo={loadSkillInfo}
            />
          ) : (
            <InlineReferenceInput
              key={editorContext}
              ref={inlineInput}
              value={value}
              references={inlineAttached}
              currentHostId={hostId}
              label={props.inputLabel ?? "任务输入"}
              disabled={disabled || sending || pasting}
              autocomplete={autocomplete}
              onEdit={(text, entries, caret) => {
                if (
                  disabled ||
                  sending ||
                  submitting.current ||
                  concealSubmitted
                )
                  return;
                const nextTrigger =
                  caret && !composing.current
                    ? composerTrigger(text, caret.start)
                    : null;
                const nextCmdStart =
                  nextTrigger?.kind === "commands" ? nextTrigger.start : null;
                if (
                  caret &&
                  (!entries.length ||
                    hasRichComposerMarkdown(
                      text,
                      recognizedCommands,
                      nextCmdStart,
                    ))
                )
                  restoreCaret(caret.start, caret.afterPath);
                if (text !== value) onChange(text);
                const next = mergeEditedInlineReferences(entries);
                if (referencesChanged(attached, next))
                  setReferences({ scope, entries: next });
                setNotice("");
              }}
              onPaste={(event) => void paste(event)}
              onKeyDown={keys}
              onInputState={(text, offset) => {
                setBrowse(null);
                setAddMenu(false);
                setTrigger(
                  composing.current ? null : composerTrigger(text, offset),
                );
              }}
              onCompositionStart={() => {
                composing.current = true;
                setImeActive(true);
                close();
              }}
              onCompositionEnd={(text, offset) => {
                composing.current = false;
                setImeActive(false);
                const nextTrigger = composerTrigger(text, offset);
                const nextCmdStart =
                  nextTrigger?.kind === "commands" ? nextTrigger.start : null;
                if (
                  hasRichComposerMarkdown(
                    text,
                    recognizedCommands,
                    nextCmdStart,
                  )
                )
                  restoreCaret(offset);
                setTrigger(nextTrigger);
              }}
              renderImage={(entry) => (
                <AttachmentImage
                  reference={entry}
                  variant="chip"
                  hostId={hostId}
                  projectId={projectId}
                  projectPath={projectPath}
                  sessionId={sessionId}
                  connected={connected}
                  active={!hidden}
                  onOpen={close}
                />
              )}
            />
          )
        ) : (
          <div className="composer-editor">
            {visiblePrediction && (
              <div
                className="composer-prediction"
                id={`${listId}-prediction-body`}
                ref={ghost}
                /* Explicitly described by the editor, not a separate browse stop. */
                aria-hidden="true"
              >
                {visiblePrediction.text}
              </div>
            )}
            <textarea
              ref={input}
              /* Remount across conceal transitions: a fresh node carries no IME
           composition state, so an engine cannot replay the submitted text
           into the cleared field after re-enabling it. */
              key={concealSubmitted ? "concealed" : "editing"}
              rows={1}
              aria-label={props.inputLabel ?? "任务输入"}
              {...autocomplete}
              placeholder={visiblePrediction ? "" : placeholder}
              aria-describedby={
                visiblePrediction
                  ? `${listId}-prediction-body ${listId}-prediction-hint`
                  : undefined
              }
              value={concealSubmitted ? "" : value}
              disabled={disabled || sending || pasting}
              onPaste={(event) => void paste(event)}
              onChange={(event) => {
                if (
                  disabled ||
                  sending ||
                  submitting.current ||
                  concealSubmitted
                )
                  return;
                recordTextareaSelection(event.target);
                const nextValue = event.target.value;
                const caretOffset = event.target.selectionStart;
                const nextTrigger = composing.current
                  ? null
                  : composerTrigger(nextValue, caretOffset);
                const nextCmdStart =
                  nextTrigger?.kind === "commands" ? nextTrigger.start : null;
                if (
                  !composing.current &&
                  hasRichComposerMarkdown(
                    nextValue,
                    recognizedCommands,
                    nextCmdStart,
                  )
                ) {
                  restoreCaret(caretOffset);
                }
                onChange(nextValue);
                setNotice("");
                setBrowse(null);
                setAddMenu(false);
                setTrigger(nextTrigger);
              }}
              onFocus={(event) => {
                recordTextareaSelection(event.currentTarget);
              }}
              onSelect={(event) => {
                recordTextareaSelection(event.currentTarget);
              }}
              onClick={(event) => {
                const el = event.currentTarget;
                recordTextareaSelection(el);
                setTrigger(composerTrigger(el.value, el.selectionStart));
                setBrowse(null);
              }}
              onKeyUp={(event) => {
                recordTextareaSelection(event.currentTarget);
                if (
                  ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
                )
                  setTrigger(
                    composerTrigger(
                      event.currentTarget.value,
                      event.currentTarget.selectionStart,
                    ),
                  );
              }}
              onCompositionStart={() => {
                composing.current = true;
                setImeActive(true);
                close();
              }}
              onCompositionEnd={(event) => {
                composing.current = false;
                setImeActive(false);
                setTrigger(
                  composerTrigger(
                    event.currentTarget.value,
                    event.currentTarget.selectionStart,
                  ),
                );
              }}
              onKeyDown={keys}
            />
          </div>
        )}
      </ImageGallery>
      {pasting && (
        <div className="composer-notice" role="status">
          {pasteProgress}
        </div>
      )}
      {notice && (
        <div className="composer-notice" role="status">
          {notice}
        </div>
      )}
      {!!retryFiles.length && !pasting && (
        <div className="composer-attachment-retry">
          <button
            disabled={disabled || sending || !connected}
            onClick={() => void addFiles(retryFiles, true)}
          >
            重试添加附件
          </button>
          <button
            disabled={disabled || sending}
            onClick={() => {
              setRetryFiles([]);
              setNotice("");
            }}
          >
            移除未添加附件
          </button>
        </div>
      )}
      <div className="composer-toolbar">
        {visiblePrediction && (
          <span
            className="composer-prediction-hint"
            id={`${listId}-prediction-hint`}
          >
            Tab 插入
          </span>
        )}
        <button
          className="icon-button composer-add"
          title="添加附件或引用工作区文件"
          aria-label="添加文件"
          aria-haspopup="menu"
          aria-expanded={menu && addMenu}
          disabled={disabled || sending || pasting}
          onClick={() => {
            const open = !menu;
            close();
            setAddMenu(open);
          }}
        >
          <Plus size={16} />
        </button>
        {toolbar(
          () => void submit(),
          !pasting &&
            !retryFiles.length &&
            (!!value.trim() ||
              !!attached.length ||
              !!props.hasContext ||
              !!props.quotes?.length ||
              !!props.canvasTask),
          localNavigation,
        )}
      </div>
      {hoveredChip && hoveredChip.entry.sessionRef && !menu && (
        <SessionChipTooltip
          anchor={hoveredChip.anchor}
          title={hoveredChip.entry.name}
          sessionRef={
            sessionMentions
              ? sessionMentions.resolveSessionMeta(hoveredChip.entry.sessionRef)
              : hoveredChip.entry.sessionRef
          }
          canOpen={!!sessionMentions}
        />
      )}
      {hoveredChip &&
        hoveredChip.entry.quoteRef &&
        !menu &&
        openQuoteChip?.entry.path !== hoveredChip.entry.path && (
          <QuoteChipTooltip
            anchor={hoveredChip.anchor}
            text={hoveredChip.entry.quoteRef.text}
          />
        )}
      {openQuoteChip && openQuoteChip.entry.quoteRef && (
        <QuoteDetailPopover
          anchor={openQuoteChip.anchor}
          text={openQuoteChip.entry.quoteRef.text}
          onRemove={
            disabled || sending
              ? undefined
              : () => {
                  const removedOffset =
                    openQuoteChip.entry.inlineOffset ?? value.length;
                  const next = attached.filter(
                    (item) => item.path !== openQuoteChip.entry.path,
                  );
                  restoreCaret(Math.min(value.length, removedOffset));
                  setReferences({ scope, entries: next });
                }
          }
          close={() => setOpenQuoteChip(null)}
        />
      )}
    </div>
  );
}

export const Composer = forwardRef<ComposerHandle, Props>(ComposerInner);
