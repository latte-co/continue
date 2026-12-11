import { useMemo } from "react";
import { FileQuestion, FileWarning } from "lucide-react";
import { CodeView } from "./CodeView";
import { isHtmlFile, isMarkdownFile, isRichPreviewFile } from "./fileTypes";
import { MessageContent } from "./MessageContent";
import { Button, EmptyState } from "./ui";

export { isHtmlFile, isMarkdownFile, isRichPreviewFile };

export function isMissingFileError(error: string) {
  return /(no such file or directory|cannot find the (?:file|path) specified|\bos error 2\b|文件不存在|路径不存在)/i.test(
    error,
  );
}

export function FilePreviewError({
  error,
  onRetry,
}: {
  error: string;
  onRetry: () => void;
}) {
  const cleaned = error.replace(/^Error:\s*/i, "").trim();
  const missing = isMissingFileError(cleaned);
  return (
    <div className="workspace-file-empty">
      <EmptyState
        icon={missing ? <FileQuestion size={22} /> : <FileWarning size={22} />}
        title={missing ? "文件在本地不存在" : "无法预览此文件"}
        description={
          missing
            ? "未在当前目录找到该文件，可能尚未创建、已被移动或已删除。"
            : cleaned || "请检查文件权限或类型后重试。"
        }
        action={
          <Button variant="subtle" size="xs" onClick={onRetry}>
            重试
          </Button>
        }
      />
    </div>
  );
}

const HTML_PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:;";

/**
 * Isolates sandboxed `srcdoc` HTML previews from the desktop app's origin and
 * directory using the real HTML5 parser (`DOMParser`) rather than regex prolog
 * matching: `<base href="about:blank">` and the strict CSP `<meta>` are always
 * serialized as the first direct children of `<head>` regardless of document
 * prolog syntax (XML declarations, quoted `>` in attributes, custom elements
 * like `<head-banner>` / `<html-shell>`, missing `<head>`, or `<frameset>`).
 */
export function sandboxHtmlDocument(content: string): string {
  if (typeof DOMParser === "undefined") {
    return `<!DOCTYPE html><html><head><base href="about:blank"><meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}"></head><body></body></html>`;
  }
  const doc = new DOMParser().parseFromString(content, "text/html");
  for (const existingBase of Array.from(doc.querySelectorAll("base"))) {
    existingBase.remove();
  }
  let head = doc.head;
  if (!head) {
    head = doc.createElement("head");
    doc.documentElement.prepend(head);
  }
  const base = doc.createElement("base");
  base.setAttribute("href", "about:blank");
  const csp = doc.createElement("meta");
  csp.setAttribute("http-equiv", "Content-Security-Policy");
  csp.setAttribute("content", HTML_PREVIEW_CSP);
  head.prepend(base, csp);
  const doctype =
    doc.doctype && doc.compatMode !== "BackCompat" ? "<!DOCTYPE html>" : "";
  return `${doctype}${doc.documentElement.outerHTML}`;
}

export function HtmlPreviewFrame({
  content,
  title = "HTML 预览",
}: {
  content: string;
  title?: string;
}) {
  const srcDoc = useMemo(() => sandboxHtmlDocument(content), [content]);
  return (
    <div className="workspace-html-preview" role="region" aria-label={title}>
      <iframe
        className="workspace-html-frame"
        title={title}
        sandbox=""
        referrerPolicy="no-referrer"
        srcDoc={srcDoc}
      />
    </div>
  );
}

export function FileTextView({
  content,
  wrap = false,
  markdown = false,
  html = false,
}: {
  content: string;
  wrap?: boolean;
  markdown?: boolean;
  html?: boolean;
}) {
  if (markdown) {
    return (
      <div
        className="workspace-markdown-preview markdown"
        role="region"
        aria-label="Markdown 预览"
        tabIndex={0}
      >
        <MessageContent text={content} />
      </div>
    );
  }
  if (html) {
    return <HtmlPreviewFrame content={content} />;
  }
  return <CodeView content={content} wrap={wrap} />;
}
