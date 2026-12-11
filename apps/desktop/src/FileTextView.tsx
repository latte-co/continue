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

const HTML_PREVIEW_GUARD =
  '<base href="about:blank"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:; media-src data:;">';

const HTML_PROLOG_RE =
  /^(﻿?(?:\s|<!--[\s\S]*?-->)*)(<!doctype\b[^>]*>)?((?:\s|<!--[\s\S]*?-->)*)(<html\b[^>]*>)?((?:\s|<!--[\s\S]*?-->)*)(<head\b[^>]*>)?/i;

/**
 * Isolates sandboxed `srcdoc` HTML previews from the desktop app's origin and
 * directory: prepending `<base href="about:blank">` neutralizes relative URLs
 * (and supersedes any later `<base>` in the document), while the strict CSP
 * blocks app-origin and network fetches while allowing inline styles and
 * embedded `data:` assets.
 */
export function sandboxHtmlDocument(content: string): string {
  const match = HTML_PROLOG_RE.exec(content);
  if (!match) {
    return `${HTML_PREVIEW_GUARD}${content}`;
  }
  const [prefix, lead, doctype = "", gap1, htmlTag = "", gap2, headTag = ""] =
    match;
  const rest = content.slice(prefix.length);
  if (headTag) {
    return `${lead}${doctype}${gap1}${htmlTag}${gap2}${headTag}${HTML_PREVIEW_GUARD}${rest}`;
  }
  if (htmlTag || doctype) {
    return `${lead}${doctype}${gap1}${htmlTag}${gap2}<head>${HTML_PREVIEW_GUARD}</head>${rest}`;
  }
  return `${lead}${HTML_PREVIEW_GUARD}${rest}`;
}

export function HtmlPreviewFrame({
  content,
  title = "HTML 预览",
}: {
  content: string;
  title?: string;
}) {
  return (
    <div className="workspace-html-preview" role="region" aria-label={title}>
      <iframe
        className="workspace-html-frame"
        title={title}
        sandbox=""
        referrerPolicy="no-referrer"
        srcDoc={sandboxHtmlDocument(content)}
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
