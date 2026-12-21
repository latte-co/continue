import { useAppClose } from "./appLifecycle";
import { SourcePreview } from "./SourcePreview";
import {
  FilePreviewError,
  FileTextView,
  isHtmlFile,
  isMarkdownFile,
  isRichPreviewFile,
} from "./FileTextView";
import { useEffect, useId, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Code2,
  ExternalLink,
  Eye,
  Folders,
  Globe2,
  LayoutGrid,
  ListTree,
  RefreshCw,
  WrapText,
} from "lucide-react";
import type { FileEntry, Project } from "./protocol";
import { request, message } from "./api";
import { ChangesView } from "./ChangesView";
import { WorkspaceFileTree } from "./WorkspaceFileTree";
import { useFileTreeWidth } from "./useFileTreeWidth";
import { useStatusIssues } from "./statusNotices";
import { isCanvasOpenableFile } from "./prototypeSandbox";
import {
  Badge,
  EmptyState,
  IconButton,
  SplitHandle,
  StateBlock,
  Subbar,
  useWorkspaceRail,
  WorkspaceSideRail,
} from "./ui";
import { readStorageItem } from "./storageMigration";

const WRAP_STORAGE_KEY = "continue.file-wrap.v1";

function savedWrap() {
  try {
    return readStorageItem(WRAP_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

export function WorkspaceFiles({
  hostId,
  project,
  tab,
  active: visible,
  path,
  file,
  navigate,
  reference,
  sessionId,
  markdownPreviewRequest,
  clearMarkdownPreviewRequest,
  openHtmlPreview,
  openInDesignCanvas,
}: {
  hostId: string;
  project: Project;
  tab: "files" | "diff";
  active: boolean;
  path: string;
  file: string;
  navigate: (value: { path?: string; file?: string }) => void;
  reference?: FileEntry;
  sessionId?: string;
  markdownPreviewRequest?: number;
  clearMarkdownPreviewRequest?: () => void;
  openHtmlPreview?: (target: {
    path: string;
    source: "project" | "local";
  }) => void;
  openInDesignCanvas?: (path: string) => void;
}) {
  const [closing, setClosing] = useState(false);
  const active = visible && !closing;
  useAppClose(
    `${tab === "diff" ? "改动" : "文件"} · ${project.name}`,
    () => {
      setClosing(true);
    },
    () => setClosing(false),
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const treeId = useId();
  const [content, setContent] = useState("");
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [truncated, setTruncated] = useState(false);
  const [revision, refresh] = useState(0);
  const [loading, setLoading] = useState(false);
  const treeRail = useWorkspaceRail(rootRef, {
    defaultWideOpen: true,
    defaultNarrowOpen: !file,
    active: active && tab === "files",
  });
  const treeOpen = treeRail.open;
  const [wrap, setWrap] = useState(savedWrap);
  const fileScope = JSON.stringify([
    hostId,
    project.id,
    project.path,
    reference?.path,
    file,
  ]);
  const [htmlState, setHtmlState] = useState(() => ({
    scope: fileScope,
    enabled: false,
  }));
  const htmlPreview =
    isHtmlFile(file) && htmlState.scope === fileScope && htmlState.enabled;
  useEffect(() => {
    setHtmlState((current) =>
      current.scope === fileScope
        ? current
        : { scope: fileScope, enabled: false },
    );
  }, [fileScope]);
  useStatusIssues([
    {
      id: `workspace-files-open:${hostId}:${project.id}`,
      title: "打开 HTML 失败",
      error: active ? actionError : "",
      action: { label: "知道了", run: () => setActionError("") },
    },
  ]);
  const resolveHtmlTarget = (
    targetPath: string,
  ): { path: string; source: "project" | "local" } | null => {
    if (!targetPath || !isHtmlFile(targetPath)) return null;
    if (!reference && !targetPath.startsWith("/")) {
      return { path: targetPath, source: "project" };
    }
    const root = project.path.replace(/\/+$/, "");
    if (root && targetPath.startsWith(`${root}/`)) {
      return { path: targetPath.slice(root.length + 1), source: "project" };
    }
    if (hostId === "local" && targetPath.startsWith("/")) {
      return { path: targetPath, source: "local" };
    }
    return null;
  };
  const openInSystemBrowser = (targetPath: string) => {
    if (hostId !== "local") return;
    const absolute = targetPath.startsWith("/")
      ? targetPath
      : `${project.path.replace(/\/+$/, "")}/${targetPath.replace(/^\/+/, "")}`;
    setActionError("");
    void invoke("open_path", { path: absolute }).catch((cause) =>
      setActionError(message(cause)),
    );
  };
  const [markdownState, setMarkdownState] = useState(() => ({
    scope: fileScope,
    request: markdownPreviewRequest,
    enabled: Boolean(markdownPreviewRequest) && isMarkdownFile(file),
  }));
  const nextMarkdownEnabled =
    Boolean(markdownPreviewRequest) &&
    markdownPreviewRequest !== markdownState.request
      ? isMarkdownFile(file)
      : fileScope !== markdownState.scope ||
          (markdownState.request !== undefined &&
            markdownPreviewRequest === undefined)
        ? false
        : markdownState.enabled;
  const markdown = isMarkdownFile(file) && nextMarkdownEnabled;
  useEffect(() => {
    setMarkdownState((current) => {
      const enabled =
        Boolean(markdownPreviewRequest) &&
        markdownPreviewRequest !== current.request
          ? isMarkdownFile(file)
          : fileScope !== current.scope ||
              (current.request !== undefined &&
                markdownPreviewRequest === undefined)
            ? false
            : current.enabled;
      return current.scope === fileScope &&
        current.request === markdownPreviewRequest &&
        current.enabled === enabled
        ? current
        : { scope: fileScope, request: markdownPreviewRequest, enabled };
    });
  }, [file, fileScope, markdownPreviewRequest]);
  const richPreview =
    Boolean(reference) || (Boolean(file) && isRichPreviewFile(file));
  const treeWidth = useFileTreeWidth(active && tab === "files" && treeOpen);

  useEffect(() => {
    try {
      localStorage.setItem(WRAP_STORAGE_KEY, String(wrap));
    } catch {
      // Wrapping remains available when local storage is unavailable.
    }
  }, [wrap]);

  useEffect(() => {
    if (!active || tab !== "files") return;
    if (richPreview) {
      setLoading(false);
      setError("");
      setTruncated(false);
      return;
    }
    if (!file) {
      setLoading(false);
      setError("");
      return;
    }
    let disposed = false;
    setLoading(true);
    setError("");
    void request(hostId, {
      method: "read_file",
      project_id: project.id,
      path: file,
    })
      .then((r) => {
        if (disposed) return;
        if (r.kind === "content") {
          setContent(r.text);
          setTruncated(r.truncated);
        } else throw new Error("无法读取项目文件，请检查 Server 版本");
      })
      .catch((e) => {
        if (!disposed) setError(message(e));
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [
    hostId,
    project.id,
    project.path,
    file,
    tab,
    revision,
    active,
    richPreview,
  ]);

  if (tab === "diff")
    return <ChangesView hostId={hostId} project={project} active={active} />;

  return (
    <div
      className="workspace-files"
      ref={rootRef}
      data-layout={treeRail.isNarrow ? "narrow" : "wide"}
    >
      <Subbar className="workspace-file-header">
        <div
          className="workspace-file-path"
          title={
            reference
              ? file || reference.path
              : `${project.path}/${file || path}`
          }
        >
          {(!reference || reference.directory) && (
            <>
              <button
                type="button"
                className="workspace-file-project"
                aria-label={reference ? "返回所选目录" : "返回项目目录"}
                title={reference?.path ?? project.path}
                disabled={
                  reference ? !reference.directory || !file : !file && !path
                }
                onClick={() => {
                  navigate({ file: "", path: reference?.path ?? "" });
                  treeRail.setOpen(true);
                }}
              >
                {reference?.name ?? project.name}
              </button>
              <span className="workspace-file-path-separator">/</span>
            </>
          )}
          <span className="workspace-file-location">
            {reference
              ? file.slice(reference.path.length).replace(/^\//, "") ||
                (file ? reference.name : "文件")
              : file || path || "文件"}
          </span>
        </div>
        {file && !richPreview && !loading && !error && truncated && (
          <Badge tone="warning" className="workspace-file-truncated">
            内容已截断
          </Badge>
        )}
        <div className="workspace-file-actions">
          <IconButton
            size="sm"
            label="刷新"
            disabled={loading}
            onClick={() => refresh((v) => v + 1)}
          >
            <RefreshCw size={15} />
          </IconButton>
          {!reference &&
            openInDesignCanvas &&
            file &&
            isCanvasOpenableFile(file) && (
              <IconButton
                size="sm"
                label="使用画布打开"
                title="在设计画布中打开交互预览"
                disabled={!active}
                onClick={() => openInDesignCanvas(file)}
              >
                <LayoutGrid size={15} />
              </IconButton>
            )}
          {isMarkdownFile(file) && (
            <IconButton
              size="sm"
              label={markdown ? "查看源码" : "预览 Markdown"}
              active={markdown}
              aria-pressed={markdown}
              disabled={!active}
              onClick={() => {
                const next = !markdown;
                if (!next) clearMarkdownPreviewRequest?.();
                setMarkdownState({
                  scope: fileScope,
                  request: markdownPreviewRequest,
                  enabled: next,
                });
              }}
            >
              {markdown ? <Code2 size={15} /> : <Eye size={15} />}
            </IconButton>
          )}
          {isHtmlFile(file) && (
            <>
              <IconButton
                size="sm"
                label={htmlPreview ? "查看源码" : "预览 HTML"}
                active={htmlPreview}
                aria-pressed={htmlPreview}
                disabled={!active}
                onClick={() =>
                  setHtmlState({ scope: fileScope, enabled: !htmlPreview })
                }
              >
                {htmlPreview ? <Code2 size={15} /> : <Eye size={15} />}
              </IconButton>
              {openHtmlPreview && resolveHtmlTarget(file) && (
                <IconButton
                  size="sm"
                  label="在内置新标签页中打开"
                  disabled={!active}
                  onClick={() => {
                    const target = resolveHtmlTarget(file);
                    if (target) openHtmlPreview(target);
                  }}
                >
                  <Globe2 size={15} />
                </IconButton>
              )}
              {hostId === "local" && (
                <IconButton
                  size="sm"
                  label="在系统浏览器中打开"
                  disabled={!active}
                  onClick={() => openInSystemBrowser(file)}
                >
                  <ExternalLink size={15} />
                </IconButton>
              )}
            </>
          )}
          <IconButton
            size="sm"
            label="自动换行"
            active={wrap}
            aria-pressed={wrap}
            disabled={markdown || htmlPreview || isRichPreviewFile(file)}
            onClick={() => setWrap((value) => !value)}
          >
            <WrapText size={15} />
          </IconButton>
          <IconButton
            size="sm"
            label={treeOpen ? "隐藏文件树" : "显示文件树"}
            title={treeOpen ? "隐藏文件树" : "显示文件树"}
            active={treeOpen}
            aria-pressed={treeOpen}
            aria-expanded={treeOpen}
            aria-controls={treeId}
            onClick={treeRail.toggle}
          >
            <ListTree size={15} aria-hidden="true" />
          </IconButton>
        </div>
      </Subbar>
      <div className="workspace-files-body" ref={treeWidth.container}>
        <div className="workspace-file-content">
          {!file ? (
            <div className="workspace-file-empty">
              <EmptyState
                icon={<Folders size={22} />}
                title="打开文件"
                description="从右侧目录选择文件"
              />
            </div>
          ) : richPreview ? (
            <SourcePreview
              key={`${file}:${revision}`}
              hostId={hostId}
              projectId={project.id}
              projectPath={project.path}
              sessionId={reference ? sessionId : undefined}
              source={{
                path: file,
                name: file.split("/").at(-1) || file,
                directory: false,
              }}
              active={active}
              open={() => {}}
              embedded
              wrap={wrap}
              markdown={markdown}
              html={htmlPreview}
            />
          ) : loading ? (
            <StateBlock kind="loading">正在读取…</StateBlock>
          ) : error ? (
            <FilePreviewError
              error={error}
              onRetry={() => refresh((value) => value + 1)}
            />
          ) : (
            <FileTextView
              key={`${project.path}:${file}`}
              content={content}
              wrap={wrap}
              markdown={markdown}
              html={htmlPreview}
            />
          )}
        </div>
        <SplitHandle
          label="调整文件目录宽度"
          className="resize-handle workspace-file-resize"
          aria-valuemin={Math.round(treeWidth.minimum)}
          aria-valuemax={Math.round(treeWidth.maximum)}
          aria-valuenow={treeWidth.width}
          tabIndex={0}
          hidden={!treeOpen || treeRail.isNarrow}
          onPointerDown={treeWidth.onPointerDown}
          onKeyDown={treeWidth.onKeyDown}
        />
        <WorkspaceSideRail
          as="nav"
          id={treeId}
          label="项目文件树"
          className="workspace-file-tree"
          open={treeOpen}
          narrow={treeRail.isNarrow}
          onClose={() => treeRail.setOpen(false)}
          style={{ flexBasis: treeWidth.width }}
        >
          <WorkspaceFileTree
            key={`${hostId}:${project.id}:${project.path}:${reference?.path ?? ""}`}
            hostId={hostId}
            projectId={project.id}
            projectPath={project.path}
            reference={reference}
            sessionId={sessionId}
            file={file}
            directoryPath={path}
            active={active && treeOpen}
            revision={revision}
            openFile={(nextFile) => {
              treeRail.closeNarrow();
              if (nextFile === file && isHtmlFile(nextFile)) {
                setHtmlState({ scope: fileScope, enabled: false });
              }
              navigate({
                file: nextFile,
                path: nextFile.split("/").slice(0, -1).join("/"),
              });
            }}
            canOpenHtmlPreview={
              openHtmlPreview
                ? (nextFile) => Boolean(resolveHtmlTarget(nextFile))
                : undefined
            }
            openHtmlPreview={
              openHtmlPreview
                ? (nextFile) => {
                    const target = resolveHtmlTarget(nextFile);
                    if (target) openHtmlPreview(target);
                  }
                : undefined
            }
            openExternalHtml={
              hostId === "local" ? openInSystemBrowser : undefined
            }
          />
        </WorkspaceSideRail>
      </div>
    </div>
  );
}
