import { ImageGalleryBoundary } from "./ImageGallery";
import { WebLink } from "./LinkHandling";
import { copyText } from "./clipboard";
import {
  Children,
  createContext,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import ReactMarkdown, {
  defaultUrlTransform,
  type ExtraProps,
} from "react-markdown";
import {
  REMARK_GFM_PLUGIN,
  remarkCjkFriendlyAttention,
} from "./remarkCjkFriendly";
import {
  AppWindow,
  Check,
  Copy,
  ExternalLink,
  FileText,
  Folder,
  FolderOpen,
  Globe,
  Globe2,
  LayoutGrid,
  Save,
  WrapText,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { message } from "./api";
import { hasRichComposerMarkdown } from "./composerMarkdown";
import type { ComposerReference } from "./pasteAttachments";
import { SessionChipTooltip, useSessionMentions } from "./SessionMentions";
import { QuoteChipTooltip, QuoteDetailPopover } from "./QuoteChipTooltip";
import {
  classifyInlineCode,
  classifyLinkHref,
  codeText,
  type InlineReference,
} from "./inlineReferences";
import { InlineRefMenu, type InlineRefMenuItem } from "./InlineRefMenu";
import { InlineRefTooltip } from "./InlineRefTooltip";
import {
  buildOpenWithSubmenuItems,
  DEFAULT_OPEN_WITH_APPS,
  openPathWithApp,
  revealLocalPath,
  supportsRevealInFinder,
  useOpenWithApps,
  type OpenWithApp,
} from "./openWith";
import { DiagramWhiteboard, detectDiagramKind } from "./DiagramWhiteboard";
import { PrototypePreview } from "./PrototypePreview";
import {
  detectPrototypeFence,
  isCanvasOpenableFile,
  isDesignCanvasFile,
} from "./prototypeSandbox";
import { MarkdownImage, markdownImageTarget } from "./MessageImage";
import {
  MessageActionsContext,
  MessageTurnContext,
  type MessageActions,
} from "./messageActions";
import type { PathReference } from "./sessionPathResolver";
import type { SourceData } from "./sourceLoader";
import { webLink } from "./browserLinks";
import { isHtmlFile } from "./fileTypes";

export function CopyButton({
  text,
  label,
  iconOnly = false,
}: {
  text: string;
  label: string;
  iconOnly?: boolean;
}) {
  const [state, setState] = useState("");
  useEffect(() => setState(""), [text]);
  return (
    <span className="copy-action">
      <button
        type="button"
        aria-label={state === "已复制" ? state : label}
        title={state || label}
        onClick={() => {
          void copyText(text).then(
            () => setState("已复制"),
            (e) => setState(`复制失败：${message(e)}`),
          );
        }}
      >
        {state === "已复制" ? <Check size={14} /> : <Copy size={14} />}
        {!iconOnly && (state === "已复制" ? state : label)}
      </button>
      {state.startsWith("复制失败") && <span role="alert">{state}</span>}
    </span>
  );
}
function CodeBlock({ children }: { children?: ReactNode }) {
  const [wrap, setWrap] = useState(false);
  const actions = useContext(MessageActionsContext);
  const code = Children.toArray(children).find(isValidElement);
  const props = code?.props as
    | {
        className?: string;
        children?: ReactNode;
        "data-fence-meta"?: string;
        "data-fence-closed"?: string;
        node?: {
          data?: { meta?: string };
          properties?: {
            dataFenceMeta?: string;
            "data-fence-meta"?: string;
            dataFenceClosed?: string;
            "data-fence-closed"?: string;
          };
        };
      }
    | undefined;
  const raw = codeText(props?.children).replace(/\n$/, "");
  const language = props?.className?.replace("language-", "");
  const meta =
    props?.["data-fence-meta"] ??
    props?.node?.data?.meta ??
    props?.node?.properties?.dataFenceMeta ??
    props?.node?.properties?.["data-fence-meta"];
  const fenceClosedAttr =
    props?.["data-fence-closed"] ??
    props?.node?.properties?.dataFenceClosed ??
    props?.node?.properties?.["data-fence-closed"];
  const fenceClosed =
    fenceClosedAttr === "true"
      ? true
      : fenceClosedAttr === "false"
        ? false
        : undefined;
  const prototypeMatch = detectPrototypeFence(raw, language, meta);
  if (prototypeMatch) {
    return (
      <PrototypePreview
        kind={prototypeMatch.kind}
        raw={raw}
        autoPreview={prototypeMatch.autoPreview}
        fenceClosed={fenceClosed}
        title={prototypeMatch.title}
        codeClassName={props?.className}
        copyAction={<CopyButton label="复制代码" text={raw} />}
        onOpenInCanvas={actions.openInlineCanvas}
        onStageDecision={actions.stageDesignTask}
      />
    );
  }
  const diagramKind = detectDiagramKind(raw, language);
  if (diagramKind) {
    return (
      <DiagramWhiteboard
        kind={diagramKind}
        raw={raw}
        codeClassName={props?.className}
        copyAction={<CopyButton label="复制代码" text={raw} iconOnly />}
      />
    );
  }
  return (
    <div className={`code-block${wrap ? " code-block--wrap" : ""}`}>
      <div className="code-block-heading">
        <span>{language || "代码"}</span>
        <div className="code-block-actions">
          <button
            type="button"
            className="code-block-action"
            aria-label="代码自动换行"
            title={wrap ? "关闭自动换行" : "自动换行"}
            aria-pressed={wrap}
            data-active={wrap ? "true" : undefined}
            onClick={() => setWrap((current) => !current)}
          >
            <WrapText size={14} aria-hidden="true" />
          </button>
          <CopyButton label="复制代码" text={raw} iconOnly />
        </div>
      </div>
      <pre>
        <code className={props?.className}>{raw}</code>
      </pre>
    </div>
  );
}
const absolutePath = (root: string | undefined, relative: string) => {
  if (!root) return relative;
  return `${root.replace(/\/$/, "")}/${relative.replace(/^\.\//, "").replace(/^\//, "")}`;
};
const baseName = (path: string) =>
  path.split("/").filter(Boolean).at(-1) ?? path.replace(/\/$/, "");
function textual(data: SourceData) {
  const sniff = data.bytes.subarray(0, Math.min(data.bytes.length, 8192));
  if (sniff.includes(0)) throw new Error("二进制文件不支持复制内容");
  return new TextDecoder().decode(data.bytes);
}
async function copyProjectContent(
  actions: MessageActions,
  path: string,
  report: (text: string) => void,
) {
  if (!actions.readProjectFile) {
    report("当前视图不支持读取文件内容");
    return;
  }
  try {
    const data = await actions.readProjectFile(path);
    await copyText(textual(data));
  } catch (e) {
    report(message(e));
  }
}
async function saveAs(
  actions: MessageActions,
  kind: "projectPath" | "externalPath",
  path: string,
  name: string,
  report: (text: string) => void,
) {
  if (path.endsWith("/")) return;
  try {
    if (kind === "projectPath") {
      if (!actions.readProjectFile) return;
      const data = await actions.readProjectFile(path);
      await invoke("save_file_as", { name, data: Array.from(data.bytes) });
      return;
    }
    const relative = projectRelative(actions.projectRoot, path);
    if (relative && actions.readProjectFile) {
      const data = await actions.readProjectFile(relative);
      await invoke("save_file_as", { name, data: Array.from(data.bytes) });
      return;
    }
    if (!actions.localHost) {
      report("远程主机项目外部文件仅支持复制路径");
      return;
    }
    await invoke("save_local_file_as", { path, name });
  } catch (e) {
    report(message(e));
  }
}
function normalizeAbsPosix(raw: string): string | null {
  if (!raw.startsWith("/")) return null;
  const out: string[] = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(part);
  }
  return `/${out.join("/")}`;
}

/** An absolute path inside the current project, as the file tab's relative form. */
function projectRelative(
  root: string | undefined,
  external: string,
): string | null {
  if (!root) return null;
  const base = normalizeAbsPosix(root);
  const full = normalizeAbsPosix(external);
  if (!base || !full) return null;
  const trailingSlash = external.endsWith("/") && full !== "/" ? "/" : "";
  if (base === "/") {
    return full.length > 1 ? `${full.slice(1)}${trailingSlash}` : null;
  }
  return full.startsWith(`${base}/`)
    ? `${full.slice(base.length + 1)}${trailingSlash}`
    : null;
}
function resolveHtmlPreviewTarget(
  reference: PathReference,
  actions: MessageActions,
): { path: string; source: "project" | "local" } | null {
  if (reference.path.endsWith("/") || !isHtmlFile(reference.path)) return null;
  if (reference.kind === "projectPath") {
    return { path: reference.path, source: "project" };
  }
  const relative = projectRelative(actions.projectRoot, reference.path);
  if (relative) {
    return { path: relative, source: "project" };
  }
  return actions.localHost ? { path: reference.path, source: "local" } : null;
}

function openHtmlInSystemBrowser(
  reference: PathReference,
  actions: MessageActions,
  report: (text: string) => void,
) {
  if (!actions.localHost) return;
  if (reference.kind === "projectPath" && actions.projectRoot === undefined) {
    return;
  }
  const target =
    reference.kind === "projectPath"
      ? absolutePath(actions.projectRoot, reference.path)
      : reference.path;
  void invoke("open_path", { path: target }).catch((e) => report(message(e)));
}

function openInlineReference(
  reference: PathReference,
  actions: MessageActions,
  report: (text: string) => void,
  options?: { forceNewTab?: boolean },
) {
  if (
    !reference.path.endsWith("/") &&
    isHtmlFile(reference.path) &&
    actions.openHtmlPreview
  ) {
    const htmlTarget = resolveHtmlPreviewTarget(reference, actions);
    if (htmlTarget) {
      actions.openHtmlPreview({
        ...htmlTarget,
        newTab: Boolean(options?.forceNewTab),
      });
      return;
    }
  }
  if (reference.kind === "projectPath") {
    if (isDesignCanvasFile(reference.path) && actions.openCanvasFile) {
      actions.openCanvasFile(reference.path);
      return;
    }
    actions.openFile?.(reference.path);
    return;
  }
  // Absolute paths inside the current project open in the workspace canvas/file tab;
  // only paths outside any project fall back to the guarded system opener.
  const relative = projectRelative(actions.projectRoot, reference.path);
  if (relative) {
    if (isDesignCanvasFile(relative) && actions.openCanvasFile) {
      actions.openCanvasFile(relative);
      return;
    }
    if (actions.openFile) {
      actions.openFile(relative);
      return;
    }
  }
  if (!actions.localHost) {
    // Remote absolutes are copy-only; left click runs the only available
    // action instead of dead-ending.
    void copyText(reference.path).catch((e) => report(message(e)));
    return;
  }
  void invoke("open_path", { path: reference.path }).catch((e) =>
    report(message(e)),
  );
}

type RunWithResolved = (fn: (resolved: PathReference) => void) => void;

function useResolvedInlineReference(
  rawReference: InlineReference,
  actions: MessageActions,
): {
  resolvedReference: InlineReference;
  triggerResolve: () => void;
  runWithResolved: RunWithResolved;
} {
  const turnKey = useContext(MessageTurnContext);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isPath =
    rawReference.kind === "projectPath" || rawReference.kind === "externalPath";
  const scopeKey = isPath
    ? `${actions.projectRoot ?? ""}\0${turnKey ?? ""}\0${rawReference.kind}\0${rawReference.path}\0${rawReference.line ?? ""}`
    : "";

  const [asyncResolved, setAsyncResolved] = useState<{
    scopeKey: string;
    ref: PathReference;
  } | null>(null);

  const syncPathRef: PathReference | null = isPath
    ? rawReference.kind === "projectPath" && actions.resolveReferenceSync
      ? actions.resolveReferenceSync(rawReference, turnKey)
      : rawReference
    : null;

  const effectivePathRef: PathReference | null = isPath
    ? asyncResolved && asyncResolved.scopeKey === scopeKey
      ? asyncResolved.ref
      : syncPathRef
    : null;

  const triggerResolve = useCallback(() => {
    if (rawReference.kind !== "projectPath" || !actions.resolveReference) {
      return;
    }
    const result = actions.resolveReference(rawReference, turnKey);
    if (result instanceof Promise) {
      void result.then((resolved) => {
        if (!mountedRef.current) return;
        setAsyncResolved((prev) =>
          prev?.scopeKey === scopeKey &&
          prev.ref.kind === resolved.kind &&
          prev.ref.path === resolved.path &&
          prev.ref.line === resolved.line
            ? prev
            : { scopeKey, ref: resolved },
        );
      });
    } else {
      setAsyncResolved((prev) =>
        prev?.scopeKey === scopeKey &&
        prev.ref.kind === result.kind &&
        prev.ref.path === result.path &&
        prev.ref.line === result.line
          ? prev
          : { scopeKey, ref: result },
      );
    }
  }, [actions, rawReference, scopeKey, turnKey]);

  const runWithResolved: RunWithResolved = useCallback(
    (fn) => {
      if (rawReference.kind !== "projectPath") {
        if (rawReference.kind === "externalPath") fn(rawReference);
        return;
      }
      if (!actions.resolveReference) {
        fn(effectivePathRef ?? rawReference);
        return;
      }
      const result = actions.resolveReference(rawReference, turnKey);
      if (result instanceof Promise) {
        void result.then((resolved) => {
          if (mountedRef.current) {
            setAsyncResolved({ scopeKey, ref: resolved });
          }
          fn(resolved);
        });
      } else {
        fn(result);
      }
    },
    [actions, effectivePathRef, rawReference, scopeKey, turnKey],
  );

  return {
    resolvedReference: effectivePathRef ?? rawReference,
    triggerResolve,
    runWithResolved,
  };
}

/** Context-menu actions shared by reference chips and markdown file links. */
function inlineRefMenuItems(
  reference: PathReference,
  actions: MessageActions,
  report: (text: string) => void,
  runWithResolved?: RunWithResolved,
  openWithApps: readonly OpenWithApp[] = DEFAULT_OPEN_WITH_APPS,
): InlineRefMenuItem[] {
  const runAction: RunWithResolved = runWithResolved ?? ((fn) => fn(reference));
  const directory = reference.path.endsWith("/");
  const file = !directory;
  const isHtml = file && isHtmlFile(reference.path);
  const items: InlineRefMenuItem[] = [];
  // Without a project root a relative projectPath cannot be resolved to a
  // local filesystem path, so local-only external actions stay hidden.
  const localResolvable =
    Boolean(actions.localHost) &&
    (reference.kind === "externalPath" || actions.projectRoot !== undefined);
  const resolveLocalTarget = (resolved: PathReference) =>
    resolved.kind === "projectPath"
      ? absolutePath(actions.projectRoot, resolved.path)
      : resolved.path;
  const canvasProjectPath =
    file && actions.openCanvasFile !== undefined
      ? reference.kind === "projectPath"
        ? isCanvasOpenableFile(reference.path)
          ? reference.path
          : null
        : (() => {
            const rel = projectRelative(actions.projectRoot, reference.path);
            return rel && isCanvasOpenableFile(rel) ? rel : null;
          })()
      : null;
  if (isHtml) {
    const canOpenInternal =
      actions.openHtmlPreview !== undefined &&
      resolveHtmlPreviewTarget(reference, actions) !== null;
    const canOpenSystem = localResolvable;
    const canOpenSourceFile =
      actions.openFile !== undefined &&
      (reference.kind === "projectPath" ||
        projectRelative(actions.projectRoot, reference.path) !== null);
    if (canOpenInternal) {
      items.push({
        key: "open-html-internal",
        icon: <Globe2 size={16} />,
        label: "在内置新标签页中打开",
        run: () =>
          runAction((resolved) => {
            const target = resolveHtmlPreviewTarget(resolved, actions);
            if (target) {
              actions.openHtmlPreview?.({ ...target, newTab: true });
            }
          }),
      });
    }
    if (canvasProjectPath) {
      items.push({
        key: "open-canvas",
        icon: <LayoutGrid size={16} />,
        label: "在设计画布中打开",
        run: () =>
          runAction((resolved) => {
            const target =
              resolved.kind === "projectPath"
                ? resolved.path
                : projectRelative(actions.projectRoot, resolved.path);
            if (target) actions.openCanvasFile?.(target);
          }),
      });
    }
    if (canOpenSystem) {
      items.push({
        key: "open-html-system",
        icon: <ExternalLink size={16} />,
        label: "在系统浏览器中打开",
        run: () =>
          runAction((resolved) =>
            openHtmlInSystemBrowser(resolved, actions, report),
          ),
      });
    }
    if (canvasProjectPath || canOpenInternal || canOpenSystem) {
      items.push({ key: "sep-html", separator: true });
    }
    if (canOpenSourceFile) {
      items.push({
        key: "open",
        icon: <FileText size={16} />,
        label: "查看源码",
        run: () =>
          runAction((resolved) => {
            const target =
              resolved.kind === "projectPath"
                ? resolved.path
                : projectRelative(actions.projectRoot, resolved.path);
            if (target) actions.openFile?.(target);
          }),
      });
    }
  } else {
    if (canvasProjectPath) {
      items.push({
        key: "open-canvas",
        icon: <LayoutGrid size={16} />,
        label: "在设计画布中打开",
        run: () =>
          runAction((resolved) => {
            const target =
              resolved.kind === "projectPath"
                ? resolved.path
                : projectRelative(actions.projectRoot, resolved.path);
            if (target) actions.openCanvasFile?.(target);
          }),
      });
    }
    const openable =
      (reference.kind === "projectPath" && actions.openFile !== undefined) ||
      (reference.kind === "externalPath" &&
        (actions.localHost ||
          (actions.openFile !== undefined &&
            projectRelative(actions.projectRoot, reference.path) !== null)));
    if (openable)
      items.push({
        key: "open",
        icon: directory ? <FolderOpen size={16} /> : <FileText size={16} />,
        label: canvasProjectPath
          ? "查看源码"
          : directory
            ? "打开文件夹"
            : "打开文件",
        run: () =>
          runAction((resolved) => {
            if (canvasProjectPath) {
              const target =
                resolved.kind === "projectPath"
                  ? resolved.path
                  : projectRelative(actions.projectRoot, resolved.path);
              if (target) {
                actions.openFile?.(target);
                return;
              }
            }
            openInlineReference(resolved, actions, report);
          }),
      });
  }
  if (localResolvable) {
    items.push({
      key: "open-with",
      icon: <AppWindow size={16} />,
      label: "打开方式",
      children: buildOpenWithSubmenuItems(openWithApps, directory, (appId) =>
        runAction((resolved) => {
          if (!actions.localHost) return;
          openPathWithApp(resolveLocalTarget(resolved), appId, report);
        }),
      ),
    });
  }
  const canSaveAs =
    file &&
    (reference.kind === "projectPath"
      ? actions.readProjectFile !== undefined
      : actions.localHost);
  if (items.length > 0 && !("separator" in items[items.length - 1])) {
    items.push({ key: "sep-1", separator: true });
  }
  if (canSaveAs) {
    items.push({
      key: "save-as",
      icon: <Save size={16} />,
      label: "另存为...",
      run: () =>
        runAction((resolved) => {
          void saveAs(
            actions,
            resolved.kind,
            resolved.path,
            baseName(resolved.path),
            report,
          );
        }),
    });
  }
  items.push({
    key: "copy-path",
    icon: <Copy size={16} />,
    label: "复制路径",
    run: () =>
      runAction((resolved) => {
        void copyText(resolved.path).catch((e) => report(message(e)));
      }),
  });
  if (
    file &&
    (reference.kind === "projectPath"
      ? actions.readProjectFile !== undefined
      : actions.localHost)
  ) {
    items.push({
      key: "copy-content",
      icon: <FileText size={16} />,
      label: "复制文件内容",
      run: () =>
        runAction((resolved) => {
          if (resolved.path.endsWith("/")) return;
          if (resolved.kind === "projectPath") {
            void copyProjectContent(actions, resolved.path, report);
            return;
          }
          const relative = projectRelative(actions.projectRoot, resolved.path);
          if (relative && actions.readProjectFile) {
            void copyProjectContent(actions, relative, report);
            return;
          }
          if (!actions.localHost) {
            report("远程主机项目外部文件仅支持复制路径");
            return;
          }
          void invoke<string>("read_local_text", { path: resolved.path })
            .then((text) => copyText(text))
            .catch((e) => report(message(e)));
        }),
    });
  }
  if (localResolvable && supportsRevealInFinder()) {
    items.push(
      { key: "sep-2", separator: true },
      {
        key: "reveal",
        icon: <Folder size={16} />,
        label: "在 Finder 中显示",
        run: () =>
          runAction((resolved) => {
            if (!actions.localHost) return;
            revealLocalPath(resolveLocalTarget(resolved), report);
          }),
      },
    );
  }
  return items;
}
function clearContextMenuSelection(target: HTMLElement) {
  const sel = window.getSelection();
  if (
    sel &&
    !sel.isCollapsed &&
    sel.anchorNode &&
    sel.focusNode &&
    target.contains(sel.anchorNode) &&
    target.contains(sel.focusNode)
  ) {
    sel.removeAllRanges();
  }
}

function InlineCodeRef({ children }: { children?: ReactNode }) {
  const actions = useContext(MessageActionsContext);
  const raw = codeText(children);
  const rawReference = classifyInlineCode(raw);
  const {
    resolvedReference: reference,
    triggerResolve,
    runWithResolved,
  } = useResolvedInlineReference(rawReference, actions);
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  const openWithApps = useOpenWithApps(
    Boolean(point) &&
      Boolean(actions.localHost) &&
      (reference.kind === "externalPath" || actions.projectRoot !== undefined),
  );
  // Same hover contract as the sidebar hover cards: 350ms delay, dismissed by
  // leaving, scrolling, resizing, Escape, and any menu or click. `pending`
  // gates the dismissal listeners so idle chips carry none of them.
  const [hover, setHover] = useState<DOMRect | null>(null);
  const [pending, setPending] = useState(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tipId = useId();
  function cancelHover() {
    if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
    setPending(false);
    setHover(null);
  }
  function scheduleHover(target: HTMLButtonElement) {
    if (point) return;
    triggerResolve();
    if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(() => {
      hoverTimer.current = null;
      setPending(false);
      if (target.isConnected) setHover(target.getBoundingClientRect());
    }, 350);
    setPending(true);
  }
  useEffect(() => () => cancelHover(), []);
  useEffect(() => {
    if (point) cancelHover();
  }, [point]);
  // Scrolling while the timer is still pending must not pop the tooltip at a
  // stale anchor afterwards, so dismissal listeners stay mounted through the
  // pending phase, not only while the tooltip is visible.
  useEffect(() => {
    if (!hover && !pending) return;
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancelHover();
    };
    window.addEventListener("keydown", key);
    window.addEventListener("resize", cancelHover);
    window.addEventListener("scroll", cancelHover, true);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("resize", cancelHover);
      window.removeEventListener("scroll", cancelHover, true);
    };
  }, [hover, pending]);
  if (reference.kind === "text") return <code>{children}</code>;
  if (reference.kind === "url")
    return (
      <code className="inline-code-ref">
        <WebLink href={reference.url} className="inline-ref-link">
          <ExternalLink size={12} />
          {raw}
        </WebLink>
      </code>
    );
  // Outside the conversation (markdown previews, settings) the chips degrade
  // back to plain code instead of dead ends.
  const provided =
    actions.openFile !== undefined ||
    actions.openCanvasFile !== undefined ||
    actions.localHost !== undefined;
  if (
    reference.kind === "projectPath" &&
    !actions.openFile &&
    !actions.openCanvasFile
  )
    return <code>{children}</code>;
  if (reference.kind === "externalPath" && !provided)
    return <code>{children}</code>;
  const report = actions.reportError ?? (() => undefined);
  const directory = reference.path.endsWith("/");
  const isHtml = !directory && isHtmlFile(reference.path);
  const local = reference.kind === "externalPath";
  const externalRelative =
    local && !directory
      ? projectRelative(actions.projectRoot, reference.path)
      : null;
  const isCanvasManifest =
    !directory &&
    actions.openCanvasFile !== undefined &&
    ((reference.kind === "projectPath" && isDesignCanvasFile(reference.path)) ||
      (externalRelative !== null && isDesignCanvasFile(externalRelative)));
  const title =
    isHtml &&
    (actions.openHtmlPreview || actions.openCanvasFile || actions.localHost)
      ? "打开 HTML，右键选择打开方式"
      : isCanvasManifest
        ? "在设计画布中打开，右键查看更多操作"
        : local
          ? actions.localHost
            ? "打开文件，右键查看更多操作"
            : "点击复制路径，右键查看更多操作"
          : "在工作区中打开，右键查看更多操作";
  const open = (forceNewTab = false) =>
    runWithResolved((resolved) =>
      openInlineReference(resolved, actions, report, { forceNewTab }),
    );
  // Codex-style hover: reveal the full path (resolved against the project
  // root or active session `cd` directory when known) plus a muted hint.
  const tipPath =
    reference.kind === "projectPath" && actions.projectRoot
      ? absolutePath(actions.projectRoot, reference.path)
      : reference.path;
  const tipPrimary = reference.line
    ? `${tipPath} (${reference.line.includes("-") ? "lines" : "line"} ${reference.line})`
    : tipPath;
  const tipHint =
    isHtml &&
    (actions.openHtmlPreview || actions.openCanvasFile || actions.localHost)
      ? "左键内置预览 · 右键选择打开方式"
      : isCanvasManifest
        ? "左键在设计画布打开 · 右键更多操作"
        : reference.kind === "projectPath"
          ? "左键在工作区打开 · 右键更多操作"
          : actions.localHost
            ? "左键打开 · 右键更多操作"
            : "点击复制路径 · 右键更多操作";
  const items = point
    ? inlineRefMenuItems(
        reference,
        actions,
        report,
        runWithResolved,
        openWithApps,
      )
    : [];
  return (
    <code className="inline-code-ref">
      <button
        className="inline-ref-button"
        aria-label={title}
        aria-describedby={hover && !point ? tipId : undefined}
        onClick={(event) => {
          cancelHover();
          open(event.metaKey || event.ctrlKey);
        }}
        onAuxClick={(event) => {
          if (isHtml && event.button === 1) {
            event.preventDefault();
            cancelHover();
            open(true);
          }
        }}
        onMouseEnter={(event) => scheduleHover(event.currentTarget)}
        onMouseLeave={cancelHover}
        onFocus={(event) => scheduleHover(event.currentTarget)}
        onBlur={cancelHover}
        onContextMenu={(event) => {
          event.preventDefault();
          clearContextMenuSelection(event.currentTarget);
          cancelHover();
          triggerResolve();
          setPoint({ x: event.clientX, y: event.clientY });
        }}
      >
        {directory ? (
          <FolderOpen size={12} />
        ) : isHtml ? (
          <Globe2 size={12} />
        ) : isCanvasManifest ? (
          <LayoutGrid size={12} />
        ) : (
          <FileText size={12} />
        )}
        {raw}
      </button>
      {point && (
        <InlineRefMenu
          point={point}
          label={`文件操作：${baseName(reference.path)}`}
          items={items}
          close={() => setPoint(null)}
        />
      )}
      {hover && !point && (
        <InlineRefTooltip
          anchor={hover}
          id={tipId}
          primary={tipPrimary}
          secondary={tipHint}
        />
      )}
    </code>
  );
}
function containsLocalMarkdownImage(
  element: NonNullable<ExtraProps["node"]>,
): boolean {
  return (
    (element.tagName === "img" &&
      markdownImageTarget(
        typeof element.properties.src === "string"
          ? element.properties.src
          : undefined,
      ).kind === "local") ||
    element.children.some(
      (child) => child.type === "element" && containsLocalMarkdownImage(child),
    )
  );
}

/**
 * Markdown link targets: http(s) keep browser semantics; local path targets
 * open in the workspace file tab and carry the same context menu as reference
 * chips. Anything else renders as plain text instead of a dead blue link.
 */
function MarkdownLink({
  href,
  children,
  node,
}: {
  href?: string;
  children?: ReactNode;
} & ExtraProps) {
  const actions = useContext(MessageActionsContext);
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  const rawReference =
    href && !webLink(href)
      ? classifyLinkHref(href)
      : ({ kind: "text" } as const);
  const {
    resolvedReference: reference,
    triggerResolve,
    runWithResolved,
  } = useResolvedInlineReference(rawReference, actions);
  const openWithApps = useOpenWithApps(
    Boolean(point) &&
      Boolean(actions.localHost) &&
      (reference.kind === "externalPath" || actions.projectRoot !== undefined),
  );
  // A local image is itself an interactive preview. Keep it outside the
  // destination control (including images nested in emphasis/strong markup).
  if (node && containsLocalMarkdownImage(node))
    return (
      <span className="markdown-linked-image">
        {children}
        <MarkdownLink href={href}>{href}</MarkdownLink>
      </span>
    );
  if (href && webLink(href)) return <WebLink href={href}>{children}</WebLink>;
  const provided =
    actions.openFile !== undefined ||
    actions.openCanvasFile !== undefined ||
    actions.localHost !== undefined;
  const inert = <span className="markdown-link-inert">{children}</span>;
  if (reference.kind !== "projectPath" && reference.kind !== "externalPath")
    return inert;
  if (
    reference.kind === "projectPath" &&
    !actions.openFile &&
    !actions.openCanvasFile
  )
    return inert;
  if (reference.kind === "externalPath" && !provided) return inert;
  const report = actions.reportError ?? (() => undefined);
  const directory = reference.path.endsWith("/");
  const isHtml = !directory && isHtmlFile(reference.path);
  return (
    <>
      <button
        type="button"
        className="markdown-file-link"
        title={reference.path}
        onMouseEnter={triggerResolve}
        onFocus={triggerResolve}
        onClick={(event) => {
          runWithResolved((resolved) =>
            openInlineReference(resolved, actions, report, {
              forceNewTab: event.metaKey || event.ctrlKey,
            }),
          );
        }}
        onAuxClick={(event) => {
          if (isHtml && event.button === 1) {
            event.preventDefault();
            runWithResolved((resolved) =>
              openInlineReference(resolved, actions, report, {
                forceNewTab: true,
              }),
            );
          }
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          clearContextMenuSelection(event.currentTarget);
          triggerResolve();
          setPoint({ x: event.clientX, y: event.clientY });
        }}
      >
        {children}
      </button>
      {point && (
        <InlineRefMenu
          point={point}
          label={`文件操作：${baseName(reference.path)}`}
          items={inlineRefMenuItems(
            reference,
            actions,
            report,
            runWithResolved,
            openWithApps,
          )}
          close={() => setPoint(null)}
        />
      )}
    </>
  );
}

function UserMarkdownLink(
  props: {
    href?: string;
    children?: ReactNode;
  } & ExtraProps,
) {
  const { href, children, node } = props;
  if (href && webLink(href) && !(node && containsLocalMarkdownImage(node))) {
    return (
      <WebLink href={href} className="user-message-link">
        <Globe size={13.5} aria-hidden="true" />
        <span className="user-message-link-label">{children}</span>
      </WebLink>
    );
  }
  return <MarkdownLink {...props} />;
}

function UserCodeBlock({ children }: { children?: ReactNode }) {
  const code = Children.toArray(children).find(isValidElement);
  const props = code?.props as
    { className?: string; children?: ReactNode } | undefined;
  const raw = codeText(props?.children).replace(/\n$/, "");
  const language = props?.className?.replace("language-", "");
  return (
    <pre
      className="user-message-codeblock"
      data-language={language || undefined}
    >
      <code className={props?.className}>{raw}</code>
    </pre>
  );
}

export function UserInlineReferenceChip({
  reference,
}: {
  reference: ComposerReference;
  currentHostId?: string;
}) {
  const actions = useContext(MessageActionsContext);
  const sessionMentions = useSessionMentions();
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  const openWithApps = useOpenWithApps(
    Boolean(point) &&
      Boolean(actions.localHost) &&
      (reference.path.startsWith("/") ||
        reference.path.startsWith("~/") ||
        actions.projectRoot !== undefined),
  );
  const [hoverOpen, setHoverOpen] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const chipRef = useRef<HTMLElement | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
    },
    [],
  );

  if (reference.contextRef) {
    const ctxMeta = reference.contextRef;
    return (
      <button
        type="button"
        className="composer-inline-reference composer-inline-reference--context user-inline-reference"
        title={ctxMeta.uri}
        onClick={() => {
          window.dispatchEvent(
            new CustomEvent("continue:open-context-uri", {
              detail: {
                uri: ctxMeta.uri,
                hostId: ctxMeta.hostId,
                projectId: ctxMeta.projectId,
              },
            }),
          );
        }}
      >
        <span className="composer-inline-reference-at" aria-hidden="true">
          @
        </span>
        <span className="composer-inline-reference-name">{reference.name}</span>
      </button>
    );
  }
  if (reference.sessionRef) {
    const resolved = sessionMentions
      ? sessionMentions.resolveSessionMeta(reference.sessionRef)
      : reference.sessionRef;
    const canJump = Boolean(sessionMentions);
    const startHover = () => {
      if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
      hoverTimer.current = setTimeout(() => setHoverOpen(true), 350);
    };
    const endHover = () => {
      if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
      setHoverOpen(false);
    };
    const sessionContent = (
      <>
        <span className="composer-inline-reference-at" aria-hidden="true">
          @
        </span>
        <span className="composer-inline-reference-name">{reference.name}</span>
      </>
    );
    return (
      <>
        {canJump ? (
          <button
            ref={(el) => {
              chipRef.current = el;
            }}
            type="button"
            className="composer-inline-reference composer-inline-reference--session user-inline-reference"
            onMouseEnter={startHover}
            onMouseLeave={endHover}
            onFocus={startHover}
            onBlur={endHover}
            onClick={() => {
              endHover();
              void sessionMentions?.openSessionReference(resolved);
            }}
          >
            {sessionContent}
          </button>
        ) : (
          <span
            ref={(el) => {
              chipRef.current = el;
            }}
            className="composer-inline-reference composer-inline-reference--session user-inline-reference"
            onMouseEnter={startHover}
            onMouseLeave={endHover}
          >
            {sessionContent}
          </span>
        )}
        {hoverOpen && chipRef.current && (
          <SessionChipTooltip
            anchor={chipRef.current}
            title={reference.name}
            sessionRef={resolved}
            canOpen={canJump}
          />
        )}
      </>
    );
  }
  if (reference.quoteRef) {
    const startHover = () => {
      if (detailOpen) return;
      if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
      hoverTimer.current = setTimeout(() => setHoverOpen(true), 250);
    };
    const endHover = () => {
      if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
      setHoverOpen(false);
    };
    return (
      <>
        <button
          ref={(el) => {
            chipRef.current = el;
          }}
          type="button"
          className="composer-inline-reference composer-inline-reference--quote user-inline-reference"
          data-quote-reference-path={reference.path}
          aria-label={`引用：${reference.quoteRef.text}`}
          aria-haspopup="dialog"
          aria-expanded={detailOpen}
          onMouseEnter={startHover}
          onMouseLeave={endHover}
          onFocus={startHover}
          onBlur={endHover}
          onClick={() => {
            endHover();
            setDetailOpen(true);
          }}
        >
          <span className="composer-inline-reference-name">
            {reference.name}
          </span>
        </button>
        {hoverOpen && !detailOpen && chipRef.current && (
          <QuoteChipTooltip
            anchor={chipRef.current}
            text={reference.quoteRef.text}
          />
        )}
        {detailOpen && chipRef.current && (
          <QuoteDetailPopover
            anchor={chipRef.current}
            text={reference.quoteRef.text}
            close={() => setDetailOpen(false)}
          />
        )}
      </>
    );
  }
  const isExternal =
    reference.path.startsWith("/") || reference.path.startsWith("~/");
  const normalizedPath =
    reference.directory && !reference.path.endsWith("/")
      ? `${reference.path}/`
      : reference.path;
  const pathRef: PathReference = {
    kind: isExternal ? "externalPath" : "projectPath",
    path: normalizedPath,
  };
  const hasMenuActions =
    actions.openFile !== undefined || actions.localHost !== undefined;
  const canOpenOnClick = reference.directory
    ? isExternal && Boolean(actions.localHost)
    : pathRef.kind === "projectPath"
      ? Boolean(actions.openFile)
      : hasMenuActions;
  const report = actions.reportError ?? (() => undefined);
  const menuItems = hasMenuActions
    ? inlineRefMenuItems(pathRef, actions, report, undefined, openWithApps)
        .filter(
          (item) =>
            !reference.directory || item.key !== "open" || canOpenOnClick,
        )
        .filter((item, index) => index > 0 || !("separator" in item))
    : [];
  const openMenu =
    menuItems.length > 0
      ? (event: ReactMouseEvent<HTMLElement>) => {
          event.preventDefault();
          clearContextMenuSelection(event.currentTarget);
          setPoint({ x: event.clientX, y: event.clientY });
        }
      : undefined;
  const content = (
    <>
      {reference.directory ? (
        <Folder size={13.5} aria-hidden="true" />
      ) : (
        <FileText size={13.5} aria-hidden="true" />
      )}
      <span className="composer-inline-reference-name">{reference.name}</span>
    </>
  );

  return (
    <>
      {canOpenOnClick ? (
        <button
          type="button"
          className="composer-inline-reference user-inline-reference"
          title={reference.path}
          onClick={(event) =>
            openInlineReference(pathRef, actions, report, {
              forceNewTab: event.metaKey || event.ctrlKey,
            })
          }
          onAuxClick={(event) => {
            if (
              !reference.directory &&
              isHtmlFile(pathRef.path) &&
              event.button === 1
            ) {
              event.preventDefault();
              openInlineReference(pathRef, actions, report, {
                forceNewTab: true,
              });
            }
          }}
          onContextMenu={openMenu}
        >
          {content}
        </button>
      ) : (
        <span
          className="composer-inline-reference user-inline-reference"
          title={reference.path}
          onContextMenu={openMenu}
        >
          {content}
        </span>
      )}
      {point && menuItems.length > 0 && (
        <InlineRefMenu
          point={point}
          label={`文件操作：${reference.name}`}
          items={menuItems}
          close={() => setPoint(null)}
        />
      )}
    </>
  );
}

/**
 * The default transform blanks file:// targets before custom components run,
 * which would make the local-path branch unreachable. Pass them through for
 * the path classifier; everything else keeps the default sanitization, so
 * unknown or dangerous schemes still never become links.
 */
function preserveLocalTargets(url: string): string {
  return /^file:\/\//i.test(url.trim()) ? url : defaultUrlTransform(url);
}

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdastNode[];
  data?: {
    hName?: string;
    hProperties?: Record<string, string | string[]>;
  };
  position?: {
    start?: { offset?: number };
    end?: { offset?: number };
  };
}

const USER_REF_OPEN = "\uE000";
const USER_REF_CLOSE = "\uE001";
const USER_REF_SENTINEL_RE = /\uE000(\d+)\uE001/g;

function injectUserReferenceSentinels(
  text: string,
  references: readonly ComposerReference[],
): string {
  if (!references.length) return text;
  const safeText = text.replace(/[\uE000\uE001]/g, "\uFFFD");
  const sorted = references
    .map((entry, index) => ({
      index,
      offset: Math.max(
        0,
        Math.min(safeText.length, entry.inlineOffset ?? safeText.length),
      ),
    }))
    .sort((a, b) => a.offset - b.offset || a.index - b.index);
  let out = "";
  let cursor = 0;
  for (const item of sorted) {
    out += safeText.slice(cursor, item.offset);
    out += `${USER_REF_OPEN}${item.index}${USER_REF_CLOSE}`;
    cursor = item.offset;
  }
  out += safeText.slice(cursor);
  return out;
}

const BARE_URL_STOP_RE =
  /[\s<>"'`\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\u2014\u2018-\u201f\u2026]/;
const BARE_URL_SCAN_RE =
  /https?:\/\/[^\s<>"'`\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\u2014\u2018-\u201f\u2026]+/gi;
const USER_BARE_URL_TEST_RE = /https?:\/\/[^\s<>]+/i;
const USER_ANY_MD_LINK_RE = /\[([^\]\n]+)\]\(([^)\s]+)\)/;
const USER_UNDERSCORE_BOLD_RE = /__([^\n_]+)__/;
const USER_UNDERSCORE_ITALIC_RE =
  /(?:^|[^\w_])_([^\s_][^_\n]*?[^\s_]|[^\s_])_(?!_)/;

export function hasUserMessageMarkdown(text: string): boolean {
  if (!text) return false;
  if (hasRichComposerMarkdown(text)) return true;
  if (USER_BARE_URL_TEST_RE.test(text)) return true;
  if (USER_ANY_MD_LINK_RE.test(text)) return true;
  if (USER_UNDERSCORE_BOLD_RE.test(text)) return true;
  if (USER_UNDERSCORE_ITALIC_RE.test(text)) return true;
  return false;
}

function countChar(text: string, target: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === target) count++;
  }
  return count;
}

function trimBareWebUrl(candidate: string): string {
  const stopMatch = BARE_URL_STOP_RE.exec(candidate);
  let trimmed = stopMatch ? candidate.slice(0, stopMatch.index) : candidate;
  while (trimmed.length > 0) {
    const last = trimmed[trimmed.length - 1];
    if (last && ".,:;!?".includes(last)) {
      trimmed = trimmed.slice(0, -1);
      continue;
    }
    if (last === ")" && countChar(trimmed, ")") > countChar(trimmed, "(")) {
      trimmed = trimmed.slice(0, -1);
      continue;
    }
    if (last === "]" && countChar(trimmed, "]") > countChar(trimmed, "[")) {
      trimmed = trimmed.slice(0, -1);
      continue;
    }
    break;
  }
  return trimmed;
}

function splitSoftBreaks(value: string): MdastNode[] {
  if (!value.includes("\n")) return [{ type: "text", value }];
  const parts = value.split("\n");
  const nodes: MdastNode[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) nodes.push({ type: "break" });
    if (parts[i].length > 0) nodes.push({ type: "text", value: parts[i] });
  }
  return nodes;
}

function splitTextAndSentinels(value: string): MdastNode[] {
  if (!value.includes(USER_REF_OPEN)) return splitSoftBreaks(value);
  const matches = Array.from(value.matchAll(USER_REF_SENTINEL_RE));
  if (!matches.length) return splitSoftBreaks(value);
  const nodes: MdastNode[] = [];
  let cursor = 0;
  for (const match of matches) {
    const index = match.index ?? 0;
    if (index > cursor) {
      nodes.push(...splitSoftBreaks(value.slice(cursor, index)));
    }
    nodes.push({
      type: "userInlineRef",
      data: {
        hName: "span",
        hProperties: { "data-user-inline-ref": match[1] },
      },
    });
    cursor = index + match[0].length;
  }
  if (cursor < value.length) {
    nodes.push(...splitSoftBreaks(value.slice(cursor)));
  }
  return nodes;
}

function scanBareUrlsAndBreaks(value: string): MdastNode[] {
  const scanRe = new RegExp(BARE_URL_SCAN_RE.source, "gi");
  let match = scanRe.exec(value);
  if (!match) return splitSoftBreaks(value);
  const nodes: MdastNode[] = [];
  let cursor = 0;
  while (match) {
    const start = match.index;
    const cleanUrl = trimBareWebUrl(match[0]);
    if (cleanUrl && webLink(cleanUrl)) {
      if (start > cursor) {
        nodes.push(...splitSoftBreaks(value.slice(cursor, start)));
      }
      nodes.push({
        type: "link",
        url: cleanUrl,
        children: [{ type: "text", value: cleanUrl }],
      });
      cursor = start + cleanUrl.length;
      scanRe.lastIndex = cursor;
    }
    match = scanRe.exec(value);
  }
  if (cursor < value.length) {
    nodes.push(...splitSoftBreaks(value.slice(cursor)));
  }
  return nodes.length > 0 ? nodes : splitSoftBreaks(value);
}

function splitBareUrlsAndBreaks(value: string): MdastNode[] {
  // Split around inline-reference sentinels first so a sentinel adjacent to a bare URL
  // (`https://example.com\uE0000\uE001`) never gets absorbed into the URL!
  if (!value.includes(USER_REF_OPEN)) return scanBareUrlsAndBreaks(value);
  const matches = Array.from(value.matchAll(USER_REF_SENTINEL_RE));
  if (!matches.length) return scanBareUrlsAndBreaks(value);
  const out: MdastNode[] = [];
  let cursor = 0;
  for (const match of matches) {
    const index = match.index ?? 0;
    if (index > cursor) {
      out.push(...scanBareUrlsAndBreaks(value.slice(cursor, index)));
    }
    out.push({
      type: "userInlineRef",
      data: {
        hName: "span",
        hProperties: { "data-user-inline-ref": match[1] },
      },
    });
    cursor = index + match[0].length;
  }
  if (cursor < value.length) {
    out.push(...scanBareUrlsAndBreaks(value.slice(cursor)));
  }
  return out;
}

function normalizeUserLinksAndBreaks(
  node: MdastNode,
  sourceText: string,
  references: readonly ComposerReference[],
  insideLink = false,
) {
  if (!Array.isArray(node.children)) return;
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    if (
      (child.type === "code" || child.type === "inlineCode") &&
      typeof child.value === "string" &&
      child.value.includes(USER_REF_OPEN)
    ) {
      child.value = child.value.replace(
        USER_REF_SENTINEL_RE,
        (_, idx: string) => `@${references[Number(idx)]?.name ?? ""}`,
      );
      continue;
    }
    if (!insideLink && child.type === "link" && child.children?.length === 1) {
      const startOffset = child.position?.start?.offset;
      const firstChar =
        typeof startOffset === "number" ? sourceText[startOffset] : undefined;
      const labelNode = child.children[0];
      if (
        firstChar !== "[" &&
        firstChar !== "<" &&
        labelNode.type === "text" &&
        typeof labelNode.value === "string" &&
        /^https?:\/\//i.test(labelNode.value)
      ) {
        const sentinelIdx = labelNode.value.indexOf(USER_REF_OPEN);
        const rawDisplay = labelNode.value;
        const beforeSentinel =
          sentinelIdx >= 0 ? rawDisplay.slice(0, sentinelIdx) : rawDisplay;
        const cleanUrl = trimBareWebUrl(beforeSentinel);
        if (cleanUrl.length < rawDisplay.length) {
          const remainder = rawDisplay.slice(cleanUrl.length);
          const trailingNodes = splitBareUrlsAndBreaks(remainder);
          if (cleanUrl && webLink(cleanUrl)) {
            const cleanedLink: MdastNode = {
              type: "link",
              url: cleanUrl,
              children: [{ type: "text", value: cleanUrl }],
            };
            node.children.splice(i, 1, cleanedLink, ...trailingNodes);
            i += trailingNodes.length;
          } else {
            const fallbackNodes = splitTextAndSentinels(rawDisplay);
            node.children.splice(i, 1, ...fallbackNodes);
            i += fallbackNodes.length - 1;
          }
          continue;
        }
      }
    }
    if (
      !insideLink &&
      child.type === "text" &&
      typeof child.value === "string"
    ) {
      const replaced = splitBareUrlsAndBreaks(child.value);
      if (
        replaced.length !== 1 ||
        replaced[0].type !== "text" ||
        replaced[0].value !== child.value
      ) {
        node.children.splice(i, 1, ...replaced);
        i += replaced.length - 1;
      }
      continue;
    }
    if (
      insideLink &&
      child.type === "text" &&
      typeof child.value === "string"
    ) {
      const normalized = child.value.includes(USER_REF_OPEN)
        ? child.value.replace(
            USER_REF_SENTINEL_RE,
            (_, idx: string) => `@${references[Number(idx)]?.name ?? ""}`,
          )
        : child.value;
      if (normalized.includes("\n")) {
        const replaced = splitSoftBreaks(normalized);
        node.children.splice(i, 1, ...replaced);
        i += replaced.length - 1;
      } else if (normalized !== child.value) {
        child.value = normalized;
      }
      continue;
    }
    normalizeUserLinksAndBreaks(
      child,
      sourceText,
      references,
      insideLink || child.type === "link",
    );
  }
}

function createRemarkUserLinksAndBreaks(
  sourceText: string,
  references: readonly ComposerReference[],
) {
  return () => (tree: MdastNode) => {
    normalizeUserLinksAndBreaks(tree, sourceText, references);
  };
}

const BR_TAG_ONLY_RE = /^(?:<br\s*\/?>\s*)+$/i;
const BR_TAG_COUNT_RE = /<br\s*\/?>/gi;

function replaceInlineBreakTags(node: MdastNode) {
  if (!Array.isArray(node.children)) return;
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    if (
      child.type === "html" &&
      typeof child.value === "string" &&
      BR_TAG_ONLY_RE.test(child.value.trim())
    ) {
      const count = child.value.match(BR_TAG_COUNT_RE)?.length ?? 1;
      const breaks: MdastNode[] = Array.from({ length: count }, () => ({
        type: "break",
      }));
      node.children.splice(i, 1, ...breaks);
      i += breaks.length - 1;
      continue;
    }
    replaceInlineBreakTags(child);
  }
}

/**
 * Turn literal `<br>` / `<br/>` / `<br />` tags (commonly emitted by agents inside
 * single-line GFM table cells) into real Markdown `break` nodes without enabling
 * `rehype-raw` or allowing arbitrary HTML tags. `code` and `inlineCode` nodes have
 * no `children` array and remain untouched.
 */
function remarkBreakTags() {
  return (tree: MdastNode) => {
    replaceInlineBreakTags(tree);
  };
}

type HastNode = NonNullable<ExtraProps["node"]>;
type HastChild = HastNode["children"][number];

function lineVisualUnits(line: string): number {
  const normalized = line.replace(/\s+/g, " ").trim();
  let units = 0;
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0;
    units += code > 0xff ? 1.85 : 1;
  }
  return units;
}

function maxCellLineUnits(cell: HastNode | undefined): {
  maxUnits: number;
  hasWide: boolean;
} {
  if (!cell) return { maxUnits: 0, hasWide: false };
  const lines = [""];
  let hasWide = false;
  const walk = (item: HastChild) => {
    if (item.type === "text") {
      for (const ch of item.value) {
        if ((ch.codePointAt(0) ?? 0) > 0xff) {
          hasWide = true;
          break;
        }
      }
      const parts = item.value.split("\n");
      lines[lines.length - 1] += parts[0];
      for (let i = 1; i < parts.length; i++) lines.push(parts[i]);
      return;
    }
    if (item.type === "element") {
      if (item.tagName === "br") {
        lines.push("");
        return;
      }
      for (const child of item.children) walk(child);
    }
  };
  for (const child of cell.children) walk(child);
  let maxUnits = 0;
  for (const line of lines) {
    const u = lineVisualUnits(line);
    if (u > maxUnits) maxUnits = u;
  }
  return { maxUnits, hasWide };
}

function countTableColumns(tableNode: HastNode | undefined): number {
  if (!tableNode) return 0;
  for (const section of tableNode.children) {
    if (section.type !== "element") continue;
    for (const row of section.children) {
      if (row.type === "element" && row.tagName === "tr") {
        return row.children.filter(
          (cell) =>
            cell.type === "element" &&
            (cell.tagName === "th" || cell.tagName === "td"),
        ).length;
      }
    }
  }
  return 0;
}

const TableColCountContext = createContext<number>(3);

function computeCellSizing(
  node: HastNode | undefined,
  isHeader: boolean,
  colCount: number,
): { minWidth?: string; nowrap?: boolean } {
  const { maxUnits: units, hasWide } = maxCellLineUnits(node);
  const dense = colCount >= 5;
  if (isHeader) {
    if (units === 0) return {};
    // Keep short headers (`#`, `组别`, `门控`, `权重`, `Criterion ID`) on a single line
    // at their natural compact width instead of inflating narrow metadata columns.
    if (units <= (hasWide ? 9.5 : 16)) {
      return { nowrap: true };
    }
    if (!hasWide) return { minWidth: "8rem" };
    return { minWidth: dense ? "7.5rem" : "9.5rem" };
  }
  // Pure ASCII/numeric cells (`8`, `Blocker`, `classical`) already have natural word
  // min-content width and never collapse into 1-char vertical strips.
  if (!hasWide) return {};
  if (units <= 8) return { minWidth: "4.5rem" };
  if (units <= 22) return { minWidth: dense ? "6rem" : "8rem" };
  if (units <= 40) return { minWidth: dense ? "8rem" : "9.5rem" };
  if (units <= 90) return { minWidth: dense ? "11rem" : "12.5rem" };
  return { minWidth: dense ? "13.5rem" : "15rem" };
}

function MarkdownTable({
  children,
  node,
  ...props
}: ComponentPropsWithoutRef<"table"> & ExtraProps) {
  const colCount = countTableColumns(node);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [scrollState, setScrollState] = useState<{
    left: boolean;
    right: boolean;
  }>({ left: false, right: false });

  const syncScrollState = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setScrollState((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return undefined;
    syncScrollState();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(syncScrollState);
    observer.observe(el);
    const table = el.firstElementChild;
    if (table) observer.observe(table);
    return () => observer.disconnect();
  }, [syncScrollState, colCount]);

  return (
    <TableColCountContext.Provider value={colCount}>
      <div
        className="markdown-table-wrap"
        data-scroll-left={scrollState.left || undefined}
        data-scroll-right={scrollState.right || undefined}
      >
        <div
          ref={scrollerRef}
          className="markdown-table-scroller"
          onScroll={syncScrollState}
        >
          <table
            {...props}
            data-dense-cols={colCount >= 5 ? "true" : undefined}
          >
            {children}
          </table>
        </div>
      </div>
    </TableColCountContext.Provider>
  );
}

function MarkdownTableHeaderCell({
  children,
  node,
  style,
  ...props
}: ComponentPropsWithoutRef<"th"> & ExtraProps) {
  const colCount = useContext(TableColCountContext);
  const { minWidth, nowrap } = computeCellSizing(node, true, colCount);
  const mergedStyle: CSSProperties | undefined =
    minWidth || nowrap
      ? {
          ...style,
          ...(minWidth ? { minWidth } : {}),
          ...(nowrap ? { whiteSpace: "nowrap" } : {}),
        }
      : style;
  return (
    <th {...props} style={mergedStyle}>
      {children}
    </th>
  );
}

function isBrElement(child: ReactNode): boolean {
  return isValidElement(child) && child.type === "br";
}

function hasNonWhitespaceNode(segment: ReactNode[]): boolean {
  return segment.some(
    (item) => typeof item !== "string" || item.trim().length > 0,
  );
}

function MarkdownTableCell({
  children,
  node,
  style,
  ...props
}: ComponentPropsWithoutRef<"td"> & ExtraProps) {
  const colCount = useContext(TableColCountContext);
  const { minWidth } = computeCellSizing(node, false, colCount);
  const mergedStyle: CSSProperties | undefined = minWidth
    ? { ...style, minWidth }
    : style;
  const items = Children.toArray(children);
  if (!items.some(isBrElement)) {
    return (
      <td {...props} style={mergedStyle}>
        {children}
      </td>
    );
  }
  const segments: ReactNode[][] = [[]];
  for (const item of items) {
    if (isBrElement(item)) {
      segments.push([]);
    } else {
      segments[segments.length - 1].push(item);
    }
  }
  const nonEmpty = segments.filter(hasNonWhitespaceNode);
  return (
    <td {...props} style={mergedStyle}>
      {nonEmpty.map((segment, index) => (
        <div key={index} className="markdown-cell-block">
          {segment}
        </div>
      ))}
    </td>
  );
}

function isMarkdownCodeFenceClosed(
  source: string,
  node: MdastNode,
): boolean | undefined {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (
    !source ||
    typeof start !== "number" ||
    typeof end !== "number" ||
    end <= start
  ) {
    return undefined;
  }
  const slice = source
    .slice(start, end)
    .replace(/\r\n/g, "\n")
    .replace(/\n+$/, "");
  const firstNewline = slice.indexOf("\n");
  if (firstNewline === -1) return false;
  const openingLine = slice.slice(0, firstNewline);
  const openMatch = openingLine.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
  if (!openMatch) return undefined;
  const fence = openMatch[1];
  const lastNewline = slice.lastIndexOf("\n");
  const closingLine = slice.slice(lastNewline + 1);
  const closeMatch = closingLine.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/);
  return Boolean(
    closeMatch &&
    closeMatch[1][0] === fence[0] &&
    closeMatch[1].length >= fence.length,
  );
}

function remarkCodeFenceMeta() {
  return (tree: MdastNode, file?: { value?: unknown }) => {
    const source = typeof file?.value === "string" ? file.value : "";
    const visit = (
      node: MdastNode & { meta?: string | null; lang?: string | null },
    ) => {
      if (node.type === "code") {
        const trimmedMeta =
          typeof node.meta === "string" ? node.meta.trim() : "";
        const fenceClosed = isMarkdownCodeFenceClosed(source, node);
        if (trimmedMeta || fenceClosed !== undefined) {
          const className = node.lang ? [`language-${node.lang}`] : [];
          node.data = {
            ...node.data,
            hProperties: {
              ...node.data?.hProperties,
              ...(className.length ? { className } : {}),
              ...(trimmedMeta ? { "data-fence-meta": trimmedMeta } : {}),
              ...(fenceClosed !== undefined
                ? { "data-fence-closed": fenceClosed ? "true" : "false" }
                : {}),
            },
          };
        }
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) visit(child);
      }
    };
    visit(tree);
  };
}

const ASSISTANT_REMARK_PLUGINS: ComponentPropsWithoutRef<
  typeof ReactMarkdown
>["remarkPlugins"] = [
  REMARK_GFM_PLUGIN,
  remarkCjkFriendlyAttention,
  remarkBreakTags,
  remarkCodeFenceMeta,
];
const ASSISTANT_MARKDOWN_COMPONENTS = {
  pre: CodeBlock,
  a: MarkdownLink,
  code: InlineCodeRef,
  img: MarkdownImage,
  table: MarkdownTable,
  th: MarkdownTableHeaderCell,
  td: MarkdownTableCell,
};

export const MessageContent = memo(function MessageContent({
  text,
}: {
  text: string;
}) {
  return (
    <ImageGalleryBoundary>
      <ReactMarkdown
        remarkPlugins={ASSISTANT_REMARK_PLUGINS}
        urlTransform={preserveLocalTargets}
        components={ASSISTANT_MARKDOWN_COMPONENTS}
      >
        {text}
      </ReactMarkdown>
    </ImageGalleryBoundary>
  );
});

const EMPTY_INLINE_REFS: readonly ComposerReference[] = [];

interface UserInlineRefContextValue {
  inlineReferences: readonly ComposerReference[];
  renderInlineReference?: (
    reference: ComposerReference,
    index: number,
  ) => ReactNode;
}

const UserInlineRefContext = createContext<UserInlineRefContextValue>({
  inlineReferences: EMPTY_INLINE_REFS,
});

// Stable module-level component so React never unmounts/remounts inline chips
// inside user paragraphs across re-renders (which shrinks scrollHeight mid-commit
// and causes WebKit to clamp scrollTop backwards, triggering vertical flicker).
function UserMarkdownSpan({
  node: _node,
  children,
  ...props
}: ComponentPropsWithoutRef<"span"> & ExtraProps) {
  const { inlineReferences, renderInlineReference } =
    useContext(UserInlineRefContext);
  const refIdx = (props as Record<string, unknown>)["data-user-inline-ref"];
  if (typeof refIdx === "string" || typeof refIdx === "number") {
    const index = Number(refIdx);
    const reference = inlineReferences[index];
    if (reference) {
      return renderInlineReference ? (
        <>{renderInlineReference(reference, index)}</>
      ) : (
        <UserInlineReferenceChip reference={reference} />
      );
    }
  }
  return <span {...props}>{children}</span>;
}

const USER_MARKDOWN_COMPONENTS = {
  pre: UserCodeBlock,
  a: UserMarkdownLink,
  code: InlineCodeRef,
  img: MarkdownImage,
  table: MarkdownTable,
  th: MarkdownTableHeaderCell,
  td: MarkdownTableCell,
  span: UserMarkdownSpan,
};

export const UserMessageMarkdown = memo(function UserMessageMarkdown({
  text,
  inlineReferences = EMPTY_INLINE_REFS,
  renderInlineReference,
}: {
  text: string;
  inlineReferences?: readonly ComposerReference[];
  renderInlineReference?: (
    reference: ComposerReference,
    index: number,
  ) => ReactNode;
}) {
  const source = useMemo(
    () => injectUserReferenceSentinels(text, inlineReferences),
    [text, inlineReferences],
  );
  const remarkPlugins = useMemo(
    () => [
      REMARK_GFM_PLUGIN,
      remarkCjkFriendlyAttention,
      remarkBreakTags,
      createRemarkUserLinksAndBreaks(source, inlineReferences),
    ],
    [source, inlineReferences],
  );
  const inlineRefContext = useMemo(
    () => ({ inlineReferences, renderInlineReference }),
    [inlineReferences, renderInlineReference],
  );
  return (
    <UserInlineRefContext.Provider value={inlineRefContext}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        urlTransform={preserveLocalTargets}
        components={USER_MARKDOWN_COMPONENTS}
      >
        {source}
      </ReactMarkdown>
    </UserInlineRefContext.Provider>
  );
});
export function MessageActionsProvider({
  value,
  children,
}: {
  value: MessageActions;
  children: ReactNode;
}) {
  return (
    <MessageActionsContext.Provider value={value}>
      {children}
    </MessageActionsContext.Provider>
  );
}
