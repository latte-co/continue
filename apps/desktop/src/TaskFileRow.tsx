import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ExternalLink, FileText, Folder, Globe2 } from "lucide-react";
import { request, message } from "./api";
import { isHtmlFile } from "./fileTypes";
import { InlineRefMenu, type InlineRefMenuItem } from "./InlineRefMenu";
import type { Project } from "./protocol";
import type { InfoFile } from "./taskInfoModel";
import { openArtifact, openHtmlPreview } from "./workspaceState";
import { useStatusIssues } from "./statusNotices";

export function TaskFileRow({
  file,
  workspaceId,
  hostId,
  project,
  sessionId,
  active,
  connected,
}: {
  file: InfoFile;
  workspaceId: string;
  hostId: string;
  project?: Project;
  sessionId?: string;
  active: boolean;
  connected: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  const scope = JSON.stringify([
    workspaceId,
    hostId,
    project?.id,
    project?.path,
    sessionId,
    active,
    connected,
    file.path,
  ]);
  const current = useRef({ scope, version: 0, mounted: true });
  if (current.current.scope !== scope)
    current.current = {
      ...current.current,
      scope,
      version: current.current.version + 1,
    };
  const version = current.current.version;
  const valid = () =>
    current.current.mounted && current.current.version === version;
  useEffect(() => {
    current.current.mounted = true;
    return () => {
      current.current.mounted = false;
    };
  }, []);
  useEffect(() => {
    setBusy(false);
    setError("");
  }, [scope]);
  async function open() {
    if (busy || !project || !active || !connected) return;
    setBusy(true);
    try {
      const path = file.path.startsWith("/")
        ? file.path
        : `${project.path.replace(/\/$/, "")}/${file.path}`;
      const response = await request(hostId, {
        method: "resolve_reference",
        project_id: project.id,
        path,
      });
      if (!valid()) return;
      if (response.kind !== "file_reference")
        throw new Error("此 Server 不支持文件打开，请更新 Server");
      openArtifact(workspaceId, response.entry, { hostId, project, sessionId });
      setError("");
    } catch (cause) {
      if (valid()) setError(message(cause));
    } finally {
      if (valid()) setBusy(false);
    }
  }
  useStatusIssues([
    {
      id: `task-file:${hostId}:${project?.id}:${project?.path ?? ""}:${file.path}`,
      title: `${file.name} 未能打开`,
      error: active ? error : "",
      pending: busy,
      action: { label: "重试", run: () => void open() },
    },
  ]);
  const Icon = file.directory ? Folder : FileText;
  const isHtml = !file.directory && isHtmlFile(file.path);
  const htmlMenuItems: InlineRefMenuItem[] = [];
  if (isHtml && project && connected) {
    const projectRoot = project.path.replace(/\/+$/, "");
    const relativePath = file.path.startsWith("/")
      ? projectRoot && file.path.startsWith(`${projectRoot}/`)
        ? file.path.slice(projectRoot.length + 1)
        : null
      : file.path;
    const htmlSource: { path: string; source: "project" | "local" } | null =
      relativePath
        ? { path: relativePath, source: "project" }
        : hostId === "local" && file.path.startsWith("/")
          ? { path: file.path, source: "local" }
          : null;
    if (htmlSource) {
      htmlMenuItems.push({
        key: "open-html-internal",
        icon: <Globe2 size={16} />,
        label: "在内置新标签页中打开",
        run: () => {
          try {
            openHtmlPreview(
              workspaceId,
              {
                ...htmlSource,
                hostId,
                project: htmlSource.source === "project" ? project : undefined,
              },
              true,
            );
          } catch (cause) {
            setError(message(cause));
          }
        },
      });
    }
    if (hostId === "local") {
      const absolute = file.path.startsWith("/")
        ? file.path
        : `${projectRoot}/${file.path.replace(/^\/+/, "")}`;
      htmlMenuItems.push({
        key: "open-html-system",
        icon: <ExternalLink size={16} />,
        label: "在系统浏览器中打开",
        run: () => {
          void invoke("open_path", { path: absolute }).catch((cause) =>
            setError(message(cause)),
          );
        },
      });
    }
    if (htmlMenuItems.length > 0) {
      htmlMenuItems.push(
        { key: "sep-html", separator: true },
        {
          key: "open",
          icon: <FileText size={16} />,
          label: "查看源码",
          run: () => void open(),
        },
      );
    }
  }
  return (
    <>
      <button
        className="task-info-file"
        title={`${file.directory ? "打开文件夹" : "打开文件"}\n${file.path}`}
        disabled={!connected || !project || busy}
        onClick={() => void open()}
        onContextMenu={
          htmlMenuItems.length > 0
            ? (event) => {
                event.preventDefault();
                setPoint({ x: event.clientX, y: event.clientY });
              }
            : undefined
        }
      >
        <Icon size={16} />
        <span>
          <span className="task-info-resource-title" title={file.name}>
            {file.name}
          </span>
          <small>{file.path}</small>
        </span>
      </button>
      {point && htmlMenuItems.length > 0 && (
        <InlineRefMenu
          point={point}
          label={`文件操作：${file.name}`}
          items={htmlMenuItems}
          close={() => setPoint(null)}
        />
      )}
    </>
  );
}
