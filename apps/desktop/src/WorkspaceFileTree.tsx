import { useEffect, useState } from "react";
import {
  AppWindow,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FileText,
  Folder,
  Globe2,
} from "lucide-react";
import { message, request } from "./api";
import { copyText } from "./clipboard";
import { isHtmlFile } from "./fileTypes";
import { InlineRefMenu, type InlineRefMenuItem } from "./InlineRefMenu";
import {
  buildOpenWithSubmenuItems,
  openPathWithApp,
  revealLocalPath,
  supportsRevealInFinder,
  useOpenWithApps,
} from "./openWith";
import type { FileEntry } from "./protocol";
import { useStatusIssues } from "./statusNotices";

interface TreeProps {
  hostId: string;
  projectId: string;
  projectPath?: string;
  reference?: FileEntry;
  sessionId?: string;
  file: string;
  directoryPath?: string;
  active: boolean;
  revision: number;
  openFile: (path: string) => void;
  canOpenHtmlPreview?: (path: string) => boolean;
  openHtmlPreview?: (path: string) => void;
  openExternalHtml?: (path: string) => void;
}

export function WorkspaceFileTree(props: TreeProps) {
  if (props.reference && !props.reference.directory)
    return (
      <ul className="file-tree-list">
        <Entry {...props} entry={props.reference} />
      </ul>
    );
  return <Directory {...props} path={props.reference?.path ?? ""} expanded />;
}

function Directory({
  path,
  expanded,
  ...props
}: TreeProps & { path: string; expanded: boolean }) {
  const { hostId, projectId, active, revision, reference, sessionId } = props;
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!active || !expanded) return;
    let disposed = false;
    setLoading(true);
    setError("");
    void request(
      hostId,
      reference
        ? {
            method: "preview_source",
            project_id: projectId,
            session_id: sessionId ?? null,
            path,
            offset: 0,
          }
        : { method: "files", project_id: projectId, path },
    )
      .then((response) => {
        if (response.kind !== "files" && response.kind !== "source_directory")
          throw new Error("无法读取项目文件，请检查 Server 版本");
        if (!disposed) setEntries(response.entries);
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
  }, [
    hostId,
    projectId,
    path,
    active,
    expanded,
    revision,
    retry,
    reference,
    sessionId,
  ]);
  useStatusIssues([
    {
      id: `file-tree:${hostId}:${projectId}:${path}`,
      title: `${path || "项目目录"} 未能读取`,
      error: active && expanded ? error : "",
      pending: active && expanded && loading,
      action: { label: "重试", run: () => setRetry((value) => value + 1) },
    },
  ]);
  if (!expanded) return null;
  return (
    <ul className="file-tree-list">
      {loading && (
        <li className="file-tree-notice" role="status">
          正在读取…
        </li>
      )}
      {entries.map((entry) => (
        <Entry key={entry.path} {...props} entry={entry} />
      ))}
      {!loading && !error && entries.length === 0 && (
        <li className="file-tree-notice">目录为空</li>
      )}
    </ul>
  );
}

function Entry({ entry, ...props }: TreeProps & { entry: FileEntry }) {
  const containsFile =
    props.file.startsWith(`${entry.path}/`) ||
    props.directoryPath === entry.path ||
    !!props.directoryPath?.startsWith(`${entry.path}/`);
  const [expanded, setExpanded] = useState(containsFile);
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  const [menuError, setMenuError] = useState("");
  useEffect(() => {
    if (containsFile) setExpanded(true);
  }, [props.file, props.directoryPath, containsFile]);
  useStatusIssues([
    {
      id: `file-tree-menu:${props.hostId}:${props.projectId}:${entry.path}`,
      title: `${entry.name} 操作未完成`,
      error: menuError,
      action: { label: "知道了", run: () => setMenuError("") },
    },
  ]);
  const localAbsolutePath =
    props.hostId === "local"
      ? entry.path.startsWith("/")
        ? entry.path
        : props.projectPath
          ? `${props.projectPath.replace(/\/+$/, "")}/${entry.path.replace(/^\/+/, "")}`
          : null
      : null;
  const openWithApps = useOpenWithApps(
    Boolean(point) && localAbsolutePath !== null,
  );
  const isHtml = !entry.directory && isHtmlFile(entry.path);
  const menuItems: InlineRefMenuItem[] = [];
  if (isHtml) {
    if (
      props.openHtmlPreview &&
      (!props.canOpenHtmlPreview || props.canOpenHtmlPreview(entry.path))
    ) {
      menuItems.push({
        key: "open-html-internal",
        icon: <Globe2 size={16} />,
        label: "在内置新标签页中打开",
        run: () => props.openHtmlPreview?.(entry.path),
      });
    }
    if (props.openExternalHtml) {
      menuItems.push({
        key: "open-html-system",
        icon: <ExternalLink size={16} />,
        label: "在系统浏览器中打开",
        run: () => props.openExternalHtml?.(entry.path),
      });
    }
    if (menuItems.length > 0) {
      menuItems.push(
        { key: "sep-html", separator: true },
        {
          key: "open",
          icon: <FileText size={16} />,
          label: "查看源码",
          run: () => props.openFile(entry.path),
        },
      );
    }
  } else if (!entry.directory && localAbsolutePath !== null) {
    menuItems.push({
      key: "open",
      icon: <FileText size={16} />,
      label: "打开文件",
      run: () => props.openFile(entry.path),
    });
  }
  if (localAbsolutePath !== null) {
    menuItems.push(
      {
        key: "open-with",
        icon: <AppWindow size={16} />,
        label: "打开方式",
        children: buildOpenWithSubmenuItems(
          openWithApps,
          entry.directory,
          (appId) => openPathWithApp(localAbsolutePath, appId, setMenuError),
        ),
      },
      { key: "sep-local", separator: true },
      {
        key: "copy-path",
        icon: <Copy size={16} />,
        label: "复制路径",
        run: () => {
          void copyText(entry.path).catch((cause) =>
            setMenuError(message(cause)),
          );
        },
      },
      ...(supportsRevealInFinder()
        ? [
            {
              key: "reveal",
              icon: <Folder size={16} />,
              label: "在 Finder 中显示",
              run: () => revealLocalPath(localAbsolutePath, setMenuError),
            },
          ]
        : []),
    );
  }
  return (
    <li>
      <button
        className="file-tree-entry"
        title={entry.path}
        aria-expanded={entry.directory ? expanded : undefined}
        aria-current={
          !entry.directory && entry.path === props.file ? "page" : undefined
        }
        onClick={() =>
          entry.directory
            ? setExpanded((value) => !value)
            : props.openFile(entry.path)
        }
        onContextMenu={
          menuItems.length > 0
            ? (event) => {
                event.preventDefault();
                setPoint({ x: event.clientX, y: event.clientY });
              }
            : undefined
        }
      >
        {entry.directory ? (
          <>
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <Folder size={15} />
          </>
        ) : (
          <FileText size={15} />
        )}
        <span>{entry.name}</span>
      </button>
      {point && menuItems.length > 0 && (
        <InlineRefMenu
          point={point}
          label={`文件操作：${entry.name}`}
          items={menuItems}
          close={() => setPoint(null)}
        />
      )}
      {entry.directory && (
        <Directory {...props} path={entry.path} expanded={expanded} />
      )}
    </li>
  );
}
