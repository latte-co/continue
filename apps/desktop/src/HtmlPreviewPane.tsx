import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Code2,
  ExternalLink,
  Eye,
  FileText,
  LayoutGrid,
  RefreshCw,
  WrapText,
} from "lucide-react";
import { message, request } from "./api";
import { useAppClose } from "./appLifecycle";
import { FilePreviewError, FileTextView } from "./FileTextView";
import type { Project } from "./protocol";
import { useStatusIssues } from "./statusNotices";
import { readStorageItem } from "./storageMigration";
import {
  Badge,
  EmptyState,
  IconButton,
  PaneEmpty,
  StateBlock,
  Subbar,
} from "./ui";
import type { WorkspaceTab } from "./workspaceState";

type HtmlPreviewTab = Extract<WorkspaceTab, { kind: "htmlPreview" }>;

const WRAP_STORAGE_KEY = "continue.file-wrap.v1";

function savedWrap() {
  try {
    return readStorageItem(WRAP_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

function joinProjectPath(projectPath: string, relativePath: string): string {
  const base = projectPath.replace(/\/+$/, "");
  const clean = relativePath.replace(/^\/+/, "");
  return base ? `${base}/${clean}` : `/${clean}`;
}

export function HtmlPreviewPane({
  hostId,
  project,
  tab,
  active: visible,
  onOpenInCanvas,
}: {
  hostId: string;
  project?: Project;
  tab: HtmlPreviewTab;
  active: boolean;
  onOpenInCanvas?: () => void;
}) {
  const [closing, setClosing] = useState(false);
  const active = visible && !closing;
  useAppClose(
    `HTML 预览 · ${tab.title}`,
    () => setClosing(true),
    () => setClosing(false),
  );
  const [content, setContent] = useState("");
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [revision, refresh] = useState(0);
  const [showSource, setShowSource] = useState(false);
  const [wrap, setWrap] = useState(savedWrap);

  const systemPath =
    hostId === "local"
      ? tab.source === "local"
        ? tab.path
        : project
          ? joinProjectPath(project.path, tab.path)
          : undefined
      : undefined;

  useStatusIssues([
    {
      id: `html-preview-open:${tab.id}`,
      title: "打开 HTML 失败",
      error: active ? actionError : "",
      action: { label: "知道了", run: () => setActionError("") },
    },
  ]);

  useEffect(() => {
    try {
      localStorage.setItem(WRAP_STORAGE_KEY, String(wrap));
    } catch {
      // Wrapping remains available when local storage is unavailable.
    }
  }, [wrap]);

  useEffect(() => {
    if (!active) return;
    if (tab.source === "project" && !project) {
      setLoading(false);
      setError("");
      setTruncated(false);
      return;
    }
    if (tab.source === "local" && hostId !== "local") {
      setLoading(false);
      setError("远程主机暂不支持预览项目外部 HTML 文件");
      setTruncated(false);
      return;
    }
    let disposed = false;
    setLoading(true);
    setError("");
    const load =
      tab.source === "local"
        ? invoke<string>("read_local_text", { path: tab.path }).then(
            (text) => ({
              text,
              truncated: false,
            }),
          )
        : request(hostId, {
            method: "read_file",
            project_id: project!.id,
            path: tab.path,
          }).then((response) => {
            if (response.kind !== "content") {
              throw new Error("无法读取项目文件，请检查 Server 版本");
            }
            return { text: response.text, truncated: response.truncated };
          });
    void load
      .then((result) => {
        if (disposed) return;
        setContent(result.text);
        setTruncated(result.truncated);
      })
      .catch((cause) => {
        if (!disposed) setError(message(cause));
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [active, hostId, project, tab.path, tab.source, revision]);

  const displayTitle =
    tab.source === "project" && project
      ? joinProjectPath(project.path, tab.path)
      : tab.path;

  return (
    <div className="workspace-files">
      <Subbar className="workspace-file-header">
        <div className="workspace-file-path" title={displayTitle}>
          <span className="workspace-file-location">{tab.path}</span>
        </div>
        {!loading && !error && truncated && (
          <Badge tone="warning" className="workspace-file-truncated">
            内容已截断
          </Badge>
        )}
        <div className="workspace-file-actions">
          <IconButton
            size="sm"
            label="刷新"
            disabled={loading}
            onClick={() => refresh((value) => value + 1)}
          >
            <RefreshCw size={15} />
          </IconButton>
          <IconButton
            size="sm"
            label={showSource ? "预览 HTML" : "查看源码"}
            active={!showSource}
            aria-pressed={!showSource}
            disabled={!active}
            onClick={() => setShowSource((value) => !value)}
          >
            {showSource ? <Eye size={15} /> : <Code2 size={15} />}
          </IconButton>
          <IconButton
            size="sm"
            label="自动换行"
            active={wrap}
            aria-pressed={wrap}
            disabled={!showSource}
            onClick={() => setWrap((value) => !value)}
          >
            <WrapText size={15} />
          </IconButton>
          {onOpenInCanvas && tab.source === "project" && project && (
            <IconButton
              size="sm"
              label="在设计画布中打开"
              disabled={!active}
              onClick={onOpenInCanvas}
            >
              <LayoutGrid size={15} />
            </IconButton>
          )}
          {systemPath && (
            <IconButton
              size="sm"
              label="在系统浏览器中打开"
              disabled={!active}
              onClick={() => {
                setActionError("");
                void invoke("open_path", { path: systemPath }).catch((cause) =>
                  setActionError(message(cause)),
                );
              }}
            >
              <ExternalLink size={15} />
            </IconButton>
          )}
        </div>
      </Subbar>
      <div className="workspace-files-body">
        <div className="workspace-file-content">
          {tab.source === "project" && !project ? (
            <PaneEmpty>
              <EmptyState
                icon={<FileText size={20} />}
                title="选择项目后查看此 HTML 文件。"
              />
            </PaneEmpty>
          ) : loading ? (
            <StateBlock kind="loading">正在读取…</StateBlock>
          ) : error ? (
            <FilePreviewError
              error={error}
              onRetry={() => refresh((value) => value + 1)}
            />
          ) : (
            <FileTextView
              key={`${tab.id}:${tab.path}`}
              content={content}
              wrap={wrap}
              html={!showSource}
            />
          )}
        </div>
      </div>
    </div>
  );
}
