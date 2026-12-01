import { ImageGalleryBoundary } from "./ImageGallery";
import {
  CopyButton,
  UserMessageMarkdown,
  hasUserMessageMarkdown,
} from "./MessageContent";
import { MessageTimestamp } from "./MessageTimestamp";
import { useMemo } from "react";
import { FileText, Folder } from "lucide-react";
import { AttachmentImage } from "./AttachmentImage";
import { referenceKind } from "./referenceMessage";
import { userMessageContent } from "./annotations";
import { AnnotationSummary } from "./AnnotationUI";

export function UserMessage({
  text,
  at,
  hostId = "local",
  projectId,
  projectPath,
  sessionId,
  connected = false,
  active = true,
}: {
  text: string;
  at: number;
  hostId?: string;
  projectId?: string;
  projectPath?: string;
  sessionId?: string;
  connected?: boolean;
  active?: boolean;
}) {
  const content = useMemo(() => userMessageContent(text), [text]);
  const renderRich = useMemo(
    () => hasUserMessageMarkdown(content.text),
    [content.text],
  );
  return (
    <ImageGalleryBoundary>
      <div className="user-message-group">
        <AnnotationSummary entries={content.annotations} active={active} />
        {content.references.length > 0 && (
          <div className="user-message-attachments" aria-label="消息附件">
            {content.references.map((reference, index) =>
              !reference.directory && referenceKind(reference) === "image" ? (
                <AttachmentImage
                  key={`${reference.path}:${index}`}
                  reference={reference}
                  variant="thumbnail"
                  hostId={hostId}
                  projectId={projectId}
                  projectPath={projectPath}
                  sessionId={sessionId}
                  connected={connected}
                  active={active}
                />
              ) : (
                <span
                  key={`${reference.path}:${index}`}
                  className="user-file-reference"
                  title={reference.path}
                >
                  {reference.directory ? (
                    <Folder size={16} />
                  ) : (
                    <FileText size={16} />
                  )}
                  <span>{reference.name}</span>
                </span>
              ),
            )}
          </div>
        )}
        {content.text &&
          (renderRich ? (
            <div className="user-message markdown user-message-markdown">
              <UserMessageMarkdown text={content.text} />
            </div>
          ) : (
            <div className="user-message">{content.text}</div>
          ))}
        <div className="user-message-meta">
          <MessageTimestamp at={at} label="发送时间" />
          <CopyButton text={text} label="复制消息" iconOnly />
        </div>
      </div>
    </ImageGalleryBoundary>
  );
}
