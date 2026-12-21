import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  ArrowUp,
  LayoutGrid,
  MessageSquareText,
  Pencil,
  Quote,
  Trash2,
  X,
} from "lucide-react";
import { isHiddenOrInert, Modal } from "./Modal";
import { MessageContent } from "./MessageContent";
import {
  annotationRange,
  selectedAnnotation,
  MAX_COMMENT,
  MAX_QUOTE,
  type Annotation,
  type ForwardedQuoteSource,
} from "./annotations";
import type { CanvasTaskPayload } from "./designSystemDoc";
import "./annotations.css";

type Change = (entry: Annotation) => string | null;
type Rect = Pick<DOMRect, "left" | "right" | "top" | "bottom">;

/** Shared modal focus contract with a compact, viewport-bounded anchored surface. */
function AnnotationPopover({
  anchor,
  label,
  maxWidth = 440,
  gap = 10,
  preferBelow = false,
  bounds,
  className = "",
  close,
  children,
}: {
  anchor: Rect;
  label: string;
  maxWidth?: number;
  gap?: number;
  preferBelow?: boolean;
  bounds?: Rect;
  className?: string;
  close: () => void;
  children: ReactNode;
}) {
  const content = useRef<HTMLDivElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({
    left: 8,
    top: 8,
    width: maxWidth,
  });
  useLayoutEffect(() => {
    const place = () => {
      const minLeft = Math.max(8, bounds?.left ? bounds.left + 8 : 8);
      const maxRight = Math.min(
        window.innerWidth - 8,
        bounds?.right && bounds.right > minLeft + 80
          ? bounds.right - 8
          : window.innerWidth - 8,
      );
      const minTop = Math.max(8, bounds?.top ? bounds.top + 8 : 8);
      const maxBottom = Math.min(
        window.innerHeight - 8,
        bounds?.bottom && bounds.bottom > minTop + 60
          ? bounds.bottom - 8
          : window.innerHeight - 8,
      );
      const availableWidth = Math.max(0, maxRight - minLeft);
      const width = Math.max(
        0,
        Math.min(maxWidth, availableWidth || window.innerWidth - 16),
      );
      const height = Math.min(
        content.current?.offsetHeight ?? 56,
        Math.max(48, maxBottom - minTop),
      );
      const canPlaceAbove = anchor.top - height - gap >= minTop;
      const canPlaceBelow = anchor.bottom + gap + height <= maxBottom;
      const rawTop = preferBelow
        ? canPlaceBelow || !canPlaceAbove
          ? anchor.bottom + gap
          : anchor.top - height - gap
        : canPlaceAbove || !canPlaceBelow
          ? anchor.top - height - gap
          : anchor.bottom + gap;
      setPosition({
        width,
        left: Math.max(
          minLeft,
          Math.min(anchor.left, Math.max(minLeft, maxRight - width)),
        ),
        top: Math.max(
          minTop,
          Math.min(rawTop, Math.max(minTop, maxBottom - height)),
        ),
      });
    };
    place();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(place);
    if (content.current) observer?.observe(content.current);
    window.addEventListener("resize", place);
    const stopBackgroundScroll = (event: WheelEvent) => {
      if (
        event.target instanceof Node &&
        !content.current?.contains(event.target)
      )
        event.preventDefault();
    };
    popover.current?.addEventListener("wheel", stopBackgroundScroll, {
      passive: false,
    });
    const backdrop = popover.current;
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      backdrop?.removeEventListener("wheel", stopBackgroundScroll);
    };
  }, [anchor, bounds, gap, maxWidth, preferBelow]);
  return createPortal(
    <div
      className="annotation-backdrop"
      ref={popover}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <Modal
        className={`annotation-popover${className ? ` ${className}` : ""}`}
        aria-label={label}
        style={position}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
      >
        <div ref={content}>{children}</div>
      </Modal>
    </div>,
    document.body,
  );
}

export function AnnotationEditor({
  entry,
  anchor,
  gap = 10,
  preferBelow = false,
  bounds,
  onSave,
  onRemove,
  close,
}: {
  entry: Annotation;
  anchor: Rect;
  gap?: number;
  preferBelow?: boolean;
  bounds?: Rect;
  onSave: Change;
  onRemove?: () => void;
  close: () => void;
}) {
  const [comment, setComment] = useState(entry.comment);
  const [error, setError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 28), 120)}px`;
  }, [comment]);
  function save() {
    const result = onSave({ ...entry, comment: comment.trim() });
    if (result) setError(result);
    else close();
  }
  return (
    <AnnotationPopover
      anchor={anchor}
      label={entry.comment ? "编辑注释" : "添加注释"}
      maxWidth={400}
      gap={gap}
      preferBelow={preferBelow}
      bounds={bounds}
      className="annotation-editor-popover"
      close={close}
    >
      <div className="annotation-editor-shell">
        {entry.quote.trim() && (
          <div className="annotation-editor-quote" title={entry.quote}>
            <span>{entry.quote.trim()}</span>
          </div>
        )}
        <div className="annotation-editor">
          <textarea
            ref={input}
            id={`annotation-${entry.id}`}
            aria-label="添加可选评论"
            autoFocus
            rows={1}
            maxLength={MAX_COMMENT}
            placeholder="添加可选评论…"
            value={comment}
            onChange={(e) => {
              setComment(e.target.value);
              setError("");
            }}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                (!e.shiftKey || e.metaKey || e.ctrlKey) &&
                !e.nativeEvent.isComposing &&
                !composing.current &&
                e.keyCode !== 229
              ) {
                e.preventDefault();
                save();
              }
            }}
          />
          {onRemove && (
            <button
              type="button"
              className="icon-button annotation-editor-delete"
              aria-label="删除注释"
              title="删除注释"
              onClick={() => {
                onRemove();
                close();
              }}
            >
              <Trash2 size={14} />
            </button>
          )}
          <button
            type="button"
            className="annotation-submit"
            aria-label="提交注释"
            title="提交注释（Enter）"
            onClick={save}
          >
            <ArrowUp size={16} strokeWidth={2} />
          </button>
        </div>
        {error && (
          <p role="alert" className="annotation-error">
            {error}
          </p>
        )}
      </div>
    </AnnotationPopover>
  );
}

function AnnotationInlineEditor({
  entry,
  number,
  disabled,
  onSave,
  onCancel,
}: {
  entry: Annotation;
  number: number;
  disabled: boolean;
  onSave: Change;
  onCancel: () => void;
}) {
  const [comment, setComment] = useState(entry.comment);
  const [error, setError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 24), 120)}px`;
  }, [comment]);
  function save() {
    const result = onSave({ ...entry, comment: comment.trim() });
    if (result) setError(result);
    else onCancel();
  }
  return (
    <div className="annotation-inline-editor-wrap">
      <div className="annotation-inline-editor">
        <textarea
          ref={input}
          aria-label={`编辑注释 ${number} 评论`}
          autoFocus
          rows={1}
          disabled={disabled}
          maxLength={MAX_COMMENT}
          placeholder="添加可选评论…"
          value={comment}
          onChange={(e) => {
            setComment(e.target.value);
            setError("");
          }}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.stopPropagation();
              onCancel();
              return;
            }
            if (
              e.key === "Enter" &&
              (!e.shiftKey || e.metaKey || e.ctrlKey) &&
              !e.nativeEvent.isComposing &&
              !composing.current &&
              e.keyCode !== 229
            ) {
              e.preventDefault();
              save();
            }
          }}
        />
        <button
          type="button"
          className="icon-button annotation-inline-cancel"
          aria-label="取消编辑"
          title="取消编辑（Esc）"
          disabled={disabled}
          onClick={onCancel}
        >
          <X size={14} />
        </button>
        <button
          type="button"
          className="annotation-submit annotation-inline-submit"
          aria-label="提交注释"
          title="提交注释（Enter）"
          disabled={disabled}
          onClick={save}
        >
          <ArrowUp size={14} strokeWidth={2} />
        </button>
      </div>
      {error && (
        <p role="alert" className="annotation-error">
          {error}
        </p>
      )}
    </div>
  );
}

function AnnotationDetailPopover({
  entry,
  number,
  anchor,
  bounds,
  onSave,
  onRemove,
  close,
}: {
  entry: Annotation;
  number: number;
  anchor: Rect;
  bounds?: Rect;
  onSave: Change;
  onRemove: () => void;
  close: () => void;
}) {
  const [isEditing, setIsEditing] = useState(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const comment = entry.comment.trim();
  const focusEditButton = () => {
    queueMicrotask(() => {
      if (
        editButton.current?.isConnected &&
        !isHiddenOrInert(editButton.current)
      )
        editButton.current.focus({ preventScroll: true });
    });
  };
  return (
    <AnnotationPopover
      anchor={anchor}
      label={`注释 ${number}`}
      maxWidth={440}
      gap={8}
      bounds={bounds}
      className="annotation-detail-popover"
      close={close}
    >
      <div className="annotation-detail">
        <div className="annotation-detail-header">
          <div className="annotation-eyebrow">
            <span className="annotation-index">{number}</span>
            <span className="annotation-eyebrow-dot" aria-hidden="true">
              ·
            </span>
            <span className="annotation-label">所选文本：</span>
          </div>
          {!isEditing && (
            <div className="annotation-entry-actions">
              <button
                ref={editButton}
                type="button"
                className="icon-button"
                aria-label="编辑注释"
                title="编辑注释"
                onClick={() => setIsEditing(true)}
              >
                <Pencil size={14} />
              </button>
              <button
                type="button"
                className="icon-button annotation-detail-delete"
                aria-label="删除注释"
                title="删除注释"
                onClick={() => {
                  onRemove();
                  close();
                }}
              >
                <Trash2 size={14} />
              </button>
            </div>
          )}
        </div>
        <div className="annotation-detail-body">
          <div className="annotation-copy">
            <blockquote>{entry.quote}</blockquote>
            <span>用户评论：</span>
            {isEditing ? (
              <AnnotationInlineEditor
                key={entry.id}
                entry={entry}
                number={number}
                disabled={false}
                onSave={onSave}
                onCancel={() => {
                  setIsEditing(false);
                  focusEditButton();
                }}
              />
            ) : comment ? (
              <p>{comment}</p>
            ) : (
              <button
                type="button"
                className="annotation-detail-empty"
                onClick={() => setIsEditing(true)}
              >
                暂无评论，点击添加…
              </button>
            )}
          </div>
        </div>
      </div>
    </AnnotationPopover>
  );
}

export function AnnotationSummary({
  entries,
  onSave,
  onRemove,
  onClear,
  onFocusComposer,
  disabled = false,
  active = true,
}: {
  entries: Annotation[];
  onSave?: Change;
  onRemove?: (id: string) => void;
  onClear?: () => void;
  onFocusComposer?: () => void;
  disabled?: boolean;
  active?: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const [anchor, setAnchor] = useState<Rect | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  useEffect(() => {
    if (!active || disabled || !entries.length) {
      setAnchor(null);
      setEditingId(null);
    }
  }, [active, disabled, entries.length]);
  useEffect(() => {
    if (editingId && !entries.some((entry) => entry.id === editingId)) {
      setEditingId(null);
    }
  }, [editingId, entries]);
  const close = () => {
    setAnchor(null);
    setEditingId(null);
    queueMicrotask(() => {
      if (trigger.current?.isConnected && !isHiddenOrInert(trigger.current))
        trigger.current.focus({ preventScroll: true });
    });
  };
  const focusRowEditButton = (id: string) => {
    queueMicrotask(() => {
      const button = Array.from(
        list.current?.querySelectorAll<HTMLButtonElement>(
          "button[data-edit-id]",
        ) ?? [],
      ).find((el) => el.dataset.editId === id);
      button?.focus({ preventScroll: true });
    });
  };
  const removeItem = (id: string) => {
    if (!onRemove) return;
    const willEmpty = entries.length <= 1;
    if (editingId === id) setEditingId(null);
    onRemove(id);
    if (willEmpty) {
      setAnchor(null);
      queueMicrotask(() => onFocusComposer?.());
      return;
    }
    queueMicrotask(() => {
      const dialog = list.current?.closest('[role="dialog"]') as
        HTMLElement | null | undefined;
      if (!dialog?.isConnected) return;
      if (!dialog.contains(document.activeElement)) {
        const nextControl =
          list.current?.querySelector<HTMLElement>(
            "button:not(:disabled), textarea:not(:disabled)",
          ) ?? dialog;
        nextControl.focus({ preventScroll: true });
      }
    });
  };
  if (!entries.length) return null;
  return (
    <div className="annotation-summary">
      <div className="annotation-chip">
        <button
          type="button"
          ref={trigger}
          className="annotation-chip-trigger"
          aria-expanded={!!anchor}
          aria-haspopup="dialog"
          disabled={disabled}
          onClick={() => {
            trigger.current?.focus({ preventScroll: true });
            setAnchor(trigger.current!.getBoundingClientRect());
          }}
        >
          <MessageSquareText size={13} />
          <span>{entries.length} 条注释</span>
        </button>
        {onClear && (
          <button
            type="button"
            disabled={disabled}
            className="annotation-clear"
            aria-label="移除全部注释"
            title="移除全部注释"
            onClick={() => {
              onClear();
              queueMicrotask(() => onFocusComposer?.());
            }}
          >
            <X size={13} />
          </button>
        )}
      </div>
      {anchor && active && (
        <AnnotationPopover
          anchor={anchor}
          label="消息注释"
          maxWidth={460}
          gap={8}
          className="annotation-list-popover"
          close={close}
        >
          <ol className="annotation-list" ref={list}>
            {entries.map((entry, index) => {
              const comment = entry.comment.trim();
              const isEditing = editingId === entry.id && !!onSave;
              return (
                <li key={entry.id}>
                  <div className="annotation-copy">
                    <div className="annotation-eyebrow">
                      <span className="annotation-index">{index + 1}</span>
                      <span
                        className="annotation-eyebrow-dot"
                        aria-hidden="true"
                      >
                        ·
                      </span>
                      <span className="annotation-label">所选文本：</span>
                    </div>
                    <blockquote>{entry.quote}</blockquote>
                    {isEditing ? (
                      <>
                        <span>用户评论：</span>
                        <AnnotationInlineEditor
                          key={entry.id}
                          entry={entry}
                          number={index + 1}
                          disabled={disabled}
                          onSave={onSave}
                          onCancel={() => {
                            setEditingId(null);
                            focusRowEditButton(entry.id);
                          }}
                        />
                      </>
                    ) : (
                      comment && (
                        <>
                          <span>用户评论：</span>
                          <p>{comment}</p>
                        </>
                      )
                    )}
                  </div>
                  {(onSave || onRemove) && !isEditing && (
                    <div className="annotation-entry-actions">
                      {onSave && (
                        <button
                          type="button"
                          data-edit-id={entry.id}
                          className="icon-button"
                          aria-label={`编辑注释 ${index + 1}`}
                          title="编辑注释"
                          disabled={disabled}
                          onClick={() => setEditingId(entry.id)}
                        >
                          <Pencil size={14} />
                        </button>
                      )}
                      {onRemove && (
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`删除注释 ${index + 1}`}
                          title="删除注释"
                          disabled={disabled}
                          onClick={() => removeItem(entry.id)}
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </AnnotationPopover>
      )}
    </div>
  );
}

export function CanvasTaskSummary({
  task,
  onRemoveAnnotation,
  onRemoveToken,
  onClear,
  onFocusComposer,
  disabled = false,
  active = true,
}: {
  task: CanvasTaskPayload;
  onRemoveAnnotation?: (id: string) => void;
  onRemoveToken?: (name: string) => void;
  onClear?: () => void;
  onFocusComposer?: () => void;
  disabled?: boolean;
  active?: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<Rect | null>(null);
  const totalCount = task.annotations.length + task.tokenOverrides.length;

  useEffect(() => {
    if (!active || disabled || totalCount === 0) {
      setAnchor(null);
    }
  }, [active, disabled, totalCount]);

  if (totalCount === 0) return null;

  const close = () => {
    setAnchor(null);
    queueMicrotask(() => {
      if (trigger.current?.isConnected && !isHiddenOrInert(trigger.current)) {
        trigger.current.focus({ preventScroll: true });
      }
    });
  };

  const parts: string[] = [];
  if (task.annotations.length > 0) {
    parts.push(`${task.annotations.length} 条画布标注`);
  }
  if (task.tokenOverrides.length > 0) {
    parts.push(`${task.tokenOverrides.length} 项调参`);
  }
  const summaryLabel = parts.join(" · ");

  return (
    <div className="annotation-summary">
      <div className="annotation-chip">
        <button
          type="button"
          ref={trigger}
          className="annotation-chip-trigger"
          aria-expanded={!!anchor}
          aria-haspopup="dialog"
          disabled={disabled}
          onClick={() => {
            trigger.current?.focus({ preventScroll: true });
            setAnchor(trigger.current!.getBoundingClientRect());
          }}
        >
          <LayoutGrid size={13} />
          <span>{summaryLabel}</span>
        </button>
        {onClear && (
          <button
            type="button"
            disabled={disabled}
            className="annotation-clear"
            aria-label="移除画布标注"
            title="移除画布标注"
            onClick={() => {
              onClear();
              queueMicrotask(() => onFocusComposer?.());
            }}
          >
            <X size={13} />
          </button>
        )}
      </div>
      {anchor && active && (
        <AnnotationPopover
          anchor={anchor}
          label="画布标注任务"
          maxWidth={480}
          gap={8}
          className="annotation-list-popover"
          close={close}
        >
          <div className="canvas-task-popover-meta">
            <strong>{task.canvasTitle}</strong>
            {task.sourcePath && <code>{task.sourcePath}</code>}
            {task.designDocPath && (
              <span className="canvas-task-popover-doc">
                规范：{task.designDocPath}
              </span>
            )}
          </div>
          <ol className="annotation-list">
            {task.annotations.map((ann, index) => (
              <li key={ann.id}>
                <div className="annotation-copy">
                  <div className="annotation-eyebrow">
                    <span className="annotation-index">{index + 1}</span>
                    <span className="annotation-eyebrow-dot" aria-hidden="true">
                      ·
                    </span>
                    <span className="annotation-label">
                      画板「{ann.artboardTitle}」
                      {ann.element?.selector
                        ? ` · ${ann.element.selector}`
                        : ` · (${Math.round(ann.x)}, ${Math.round(ann.y)})`}
                    </span>
                  </div>
                  {ann.element?.text && (
                    <blockquote>{ann.element.text}</blockquote>
                  )}
                  <p>{ann.comment}</p>
                </div>
                {onRemoveAnnotation && (
                  <div className="annotation-entry-actions">
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`删除画布标注 ${index + 1}`}
                      title="删除画布标注"
                      disabled={disabled}
                      onClick={() => onRemoveAnnotation(ann.id)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                )}
              </li>
            ))}
            {task.tokenOverrides.map((tok) => (
              <li key={`token:${tok.name}`}>
                <div className="annotation-copy">
                  <div className="annotation-eyebrow">
                    <span className="annotation-label">Token 调参</span>
                  </div>
                  <p>
                    <code>{tok.name}</code>: <code>{tok.original}</code> →{" "}
                    <code>{tok.value}</code>
                  </p>
                </div>
                {onRemoveToken && (
                  <div className="annotation-entry-actions">
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`移除 Token 调参 ${tok.name}`}
                      title="移除 Token 调参"
                      disabled={disabled}
                      onClick={() => onRemoveToken(tok.name)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ol>
        </AnnotationPopover>
      )}
    </div>
  );
}

export function ForwardedQuoteSummary({
  quotes,
  source,
  active = true,
}: {
  quotes: readonly string[];
  source: ForwardedQuoteSource;
  active?: boolean;
}) {
  const [anchor, setAnchor] = useState<Rect | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!active || !quotes.length) setAnchor(null);
  }, [active, quotes.length]);
  const close = () => {
    setAnchor(null);
    trigger.current?.focus({ preventScroll: true });
  };
  if (!quotes.length) return null;
  const originLabel = source === "side" ? "来自任务分支" : "来自主任务";
  const chipLabel =
    quotes.length > 1 ? `${originLabel} · ${quotes.length} 条` : originLabel;
  const dialogLabel =
    source === "side" ? "来自任务分支的引用" : "来自主任务的引用";
  return (
    <div className="annotation-summary">
      <div className="annotation-chip">
        <button
          type="button"
          ref={trigger}
          className="annotation-chip-trigger"
          aria-expanded={!!anchor}
          aria-haspopup="dialog"
          onClick={() => {
            trigger.current?.focus({ preventScroll: true });
            setAnchor(trigger.current!.getBoundingClientRect());
          }}
        >
          <Quote size={13} />
          <span>{chipLabel}</span>
        </button>
      </div>
      {anchor && active && (
        <AnnotationPopover
          anchor={anchor}
          label={dialogLabel}
          maxWidth={460}
          gap={8}
          className="annotation-list-popover"
          close={close}
        >
          <ol className="annotation-list">
            {quotes.map((quote, index) => (
              <li key={index}>
                <div className="annotation-copy">
                  <div className="annotation-eyebrow">
                    {quotes.length > 1 && (
                      <>
                        <span className="annotation-index">{index + 1}</span>
                        <span
                          className="annotation-eyebrow-dot"
                          aria-hidden="true"
                        >
                          ·
                        </span>
                      </>
                    )}
                    <span className="annotation-label">{originLabel}：</span>
                  </div>
                  <blockquote>{quote}</blockquote>
                </div>
              </li>
            ))}
          </ol>
        </AnnotationPopover>
      )}
    </div>
  );
}

function innermostClipScope(node: Node, root: HTMLElement): HTMLElement {
  let ancestor: HTMLElement | null =
    node instanceof HTMLElement ? node : node.parentElement;
  while (ancestor && ancestor !== root) {
    const style = window.getComputedStyle(ancestor);
    if (
      (style.overflowX !== "" && style.overflowX !== "visible") ||
      (style.overflowY !== "" && style.overflowY !== "visible")
    ) {
      return ancestor;
    }
    ancestor = ancestor.parentElement;
  }
  return root;
}

function rangeClipSegments(
  range: Range,
  root: HTMLElement,
): { range: Range; scope: HTMLElement }[] {
  if (
    range.startContainer === range.endContainer ||
    range.startContainer.nodeType !== Node.TEXT_NODE ||
    range.endContainer.nodeType !== Node.TEXT_NODE
  ) {
    return [
      {
        range,
        scope: innermostClipScope(range.commonAncestorContainer, root),
      },
    ];
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  walker.currentNode = range.startContainer;
  const groups: {
    scope: HTMLElement;
    startNode: Node;
    startOffset: number;
    endNode: Node;
    endOffset: number;
  }[] = [];
  for (
    let node: Node | null = walker.currentNode;
    node;
    node = walker.nextNode()
  ) {
    const startOffset = node === range.startContainer ? range.startOffset : 0;
    const endOffset =
      node === range.endContainer
        ? range.endOffset
        : (node.textContent?.length ?? 0);
    if (endOffset > startOffset) {
      const scope = innermostClipScope(node, root);
      const prev = groups.at(-1);
      if (prev && prev.scope === scope) {
        groups[groups.length - 1] = {
          ...prev,
          endNode: node,
          endOffset,
        };
      } else {
        groups.push({
          scope,
          startNode: node,
          startOffset,
          endNode: node,
          endOffset,
        });
      }
    }
    if (node === range.endContainer) break;
  }
  if (groups.length <= 1) {
    return [
      {
        range,
        scope:
          groups[0]?.scope ??
          innermostClipScope(range.commonAncestorContainer, root),
      },
    ];
  }
  return groups.map((group) => {
    const sub = document.createRange();
    sub.setStart(group.startNode, group.startOffset);
    sub.setEnd(group.endNode, group.endOffset);
    return { range: sub, scope: group.scope };
  });
}

type MarkRect = { left: number; top: number; width: number; height: number };

const MARKER_HEIGHT = 20;
const MARKER_WIDTH = 22;
const MARKER_GUTTER_GAP = 8;
const MARKER_MIN_GAP = 2;

function collectSegmentClientRects(range: Range, root: HTMLElement): DOMRect[] {
  if (
    range.startContainer !== range.endContainer &&
    range.startContainer.nodeType === Node.TEXT_NODE &&
    range.endContainer.nodeType === Node.TEXT_NODE
  ) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    walker.currentNode = range.startContainer;
    const rects: DOMRect[] = [];
    for (
      let node: Node | null = walker.currentNode;
      node;
      node = walker.nextNode()
    ) {
      const startOffset = node === range.startContainer ? range.startOffset : 0;
      const endOffset =
        node === range.endContainer
          ? range.endOffset
          : (node.textContent?.length ?? 0);
      const slice = node.textContent?.slice(startOffset, endOffset) ?? "";
      if (endOffset > startOffset && /\S/.test(slice)) {
        const sub = document.createRange();
        sub.setStart(node, startOffset);
        sub.setEnd(node, endOffset);
        if (typeof sub.getClientRects === "function") {
          for (const r of Array.from(sub.getClientRects())) {
            if (r.width > 0 && r.height > 0) rects.push(r);
          }
        }
      }
      if (node === range.endContainer) break;
    }
    if (rects.length > 0) return rects;
  }
  return typeof range.getClientRects === "function"
    ? Array.from(range.getClientRects()).filter(
        (r) => r.width > 0 && r.height > 0,
      )
    : [];
}

function mergeLineRects(rects: MarkRect[]): MarkRect[] {
  if (rects.length <= 1) return rects;
  // Filter out block-container wrapper rects (e.g. <li> / <ul>) that enclose smaller text line boxes.
  const filtered = rects.filter(
    (outer, i) =>
      !rects.some(
        (inner, j) =>
          i !== j &&
          outer.height > inner.height * 1.45 &&
          inner.top >= outer.top - 2 &&
          inner.top + inner.height <= outer.top + outer.height + 2 &&
          inner.left >= outer.left - 2 &&
          inner.left + inner.width <= outer.left + outer.width + 2,
      ),
  );
  const sorted = [...filtered].sort((a, b) =>
    Math.abs(a.top - b.top) > 4 ? a.top - b.top : a.left - b.left,
  );
  const merged: MarkRect[] = [];
  for (const rect of sorted) {
    const prev = merged.at(-1);
    if (
      prev &&
      Math.abs(prev.top - rect.top) <= 4 &&
      Math.abs(prev.height - rect.height) <= 6 &&
      rect.left <= prev.left + prev.width + 6
    ) {
      const top = Math.min(prev.top, rect.top);
      const bottom = Math.max(prev.top + prev.height, rect.top + rect.height);
      const right = Math.max(prev.left + prev.width, rect.left + rect.width);
      merged[merged.length - 1] = {
        left: prev.left,
        top,
        width: right - prev.left,
        height: bottom - top,
      };
    } else {
      merged.push(rect);
    }
  }
  return merged;
}

function clipRectsForScope(
  range: Range,
  scope: HTMLElement,
  root: HTMLElement,
  base: Rect,
  origin: DOMRect,
  limit: number,
) {
  let {
    left: clipLeft,
    right: clipRight,
    top: clipTop,
    bottom: clipBottom,
  } = base;
  let ancestor: HTMLElement | null = scope;
  while (ancestor && ancestor !== root) {
    const style = window.getComputedStyle(ancestor);
    const clipX = style.overflowX !== "" && style.overflowX !== "visible";
    const clipY = style.overflowY !== "" && style.overflowY !== "visible";
    if (clipX || clipY) {
      const box = ancestor.getBoundingClientRect();
      if (clipX && box.width > 0) {
        clipLeft = Math.max(clipLeft, box.left);
        clipRight = Math.min(clipRight, box.right);
      }
      if (clipY && box.height > 0) {
        clipTop = Math.max(clipTop, box.top);
        clipBottom = Math.min(clipBottom, box.bottom);
      }
    }
    ancestor = ancestor.parentElement;
  }
  const clipped = collectSegmentClientRects(range, root)
    .map((r) => {
      const leftEdge = Number.isFinite(clipLeft)
        ? Math.max(r.left, clipLeft)
        : r.left;
      const rightEdge = Number.isFinite(clipRight)
        ? Math.min(r.right, clipRight)
        : r.right;
      const topEdge = Number.isFinite(clipTop)
        ? Math.max(r.top, clipTop)
        : r.top;
      const bottomEdge = Number.isFinite(clipBottom)
        ? Math.min(r.bottom, clipBottom)
        : r.bottom;
      return {
        left: Math.max(0, leftEdge - origin.left),
        top: topEdge - origin.top,
        width: Number.isFinite(clipRight)
          ? Math.max(0, rightEdge - leftEdge)
          : r.width,
        height: Number.isFinite(clipBottom)
          ? Math.max(0, bottomEdge - topEdge)
          : r.height,
      };
    })
    .filter((r) => r.width > 0 && r.height > 0);
  return mergeLineRects(clipped).slice(0, limit);
}

type SelectionPlacement = {
  anchor: Rect;
  preferBelow: boolean;
  viewport: Rect;
};

const SELECTION_MENU_HEIGHT = 36;
const SELECTION_MENU_GAP = 8;

function findScrollViewport(root: HTMLElement | null): Rect {
  const fallback: Rect = {
    left: 0,
    right: window.innerWidth,
    top: 0,
    bottom: window.innerHeight,
  };
  let cur: HTMLElement | null = root;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const isKnownScroller = cur.matches(
      ".conversation-scroll, .side-chat-scroll, .side-chat-messages, .task-info-scroll",
    );
    const style = window.getComputedStyle(cur);
    const scrollableY =
      style.overflowY === "auto" ||
      style.overflowY === "scroll" ||
      isKnownScroller;
    if (scrollableY) {
      const box = cur.getBoundingClientRect();
      if (box.width > 0 && box.height > 80) {
        return {
          left: Math.max(0, box.left),
          right: Math.min(window.innerWidth, box.right),
          top: Math.max(0, box.top),
          bottom: Math.min(window.innerHeight, box.bottom),
        };
      }
    }
    cur = cur.parentElement;
  }
  return fallback;
}

function isBackwardSelection(
  startPoint?: { x: number; y: number } | null,
  releasePoint?: { x: number; y: number } | null,
): boolean {
  const sel = window.getSelection();
  if (sel && sel.anchorNode && sel.focusNode) {
    if (sel.anchorNode === sel.focusNode) {
      if (sel.focusOffset !== sel.anchorOffset) {
        return sel.focusOffset < sel.anchorOffset;
      }
    } else {
      const pos = sel.anchorNode.compareDocumentPosition(sel.focusNode);
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return true;
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return false;
    }
  }
  return Boolean(
    startPoint && releasePoint && releasePoint.y < startPoint.y - 6,
  );
}

function rangeAnchorRect(range: Range): Rect {
  const box = range.getBoundingClientRect();
  if (box.width || box.height) return box;
  const first =
    typeof range.getClientRects === "function"
      ? range.getClientRects()[0]
      : undefined;
  return first ?? box;
}

function computeSelectionPlacement(
  range: Range,
  root: HTMLElement | null,
  startPoint?: { x: number; y: number } | null,
  releasePoint?: { x: number; y: number } | null,
): SelectionPlacement {
  const viewport = findScrollViewport(root);
  const fullBox = rangeAnchorRect(range);
  const rawRects =
    typeof range.getClientRects === "function"
      ? Array.from(range.getClientRects()).filter(
          (r) => r.width > 0 || r.height > 0,
        )
      : [];
  const allRects = rawRects.length > 0 ? rawRects : [fullBox];
  const overallFirst = allRects[0];
  const overallLast = allRects[allRects.length - 1];
  const visibleRects = allRects.filter(
    (r) => r.bottom > viewport.top + 4 && r.top < viewport.bottom - 4,
  );
  const activeRects = visibleRects.length > 0 ? visibleRects : allRects;
  const firstRect = activeRects[0];
  const lastRect = activeRects[activeRects.length - 1];

  const backward = isBackwardSelection(startPoint, releasePoint);
  const multiLine =
    (allRects.length > 1 && overallLast.bottom - overallFirst.top > 34) ||
    fullBox.bottom - fullBox.top > 40;
  const hasRoomAboveFirst =
    overallFirst.top - SELECTION_MENU_HEIGHT - SELECTION_MENU_GAP >=
      viewport.top + 8 &&
    firstRect.top - SELECTION_MENU_HEIGHT - SELECTION_MENU_GAP >=
      viewport.top + 8;

  // Short single-line or upward (backward) selections float above the first visible line
  // when there is clearance below the scroll container's top edge; downward multi-line
  // or top-clipped selections anchor below the active end of the selection.
  const preferBelow = (!backward && multiLine) || !hasRoomAboveFirst;

  if (!preferBelow) {
    const left =
      releasePoint &&
      backward &&
      releasePoint.x >= firstRect.left - 24 &&
      releasePoint.x <= firstRect.right + 24
        ? Math.max(firstRect.left, releasePoint.x - 40)
        : firstRect.left;
    return {
      anchor: {
        left,
        right: firstRect.right,
        top: firstRect.top,
        bottom: firstRect.bottom,
      },
      preferBelow: false,
      viewport,
    };
  }

  const fitsBelowLast =
    lastRect.bottom + SELECTION_MENU_GAP + SELECTION_MENU_HEIGHT <=
    viewport.bottom - 8;

  if (fitsBelowLast) {
    const left =
      releasePoint &&
      releasePoint.x >= viewport.left &&
      releasePoint.x <= viewport.right
        ? Math.max(
            viewport.left + 8,
            Math.min(
              lastRect.right - 24,
              Math.max(lastRect.left, releasePoint.x - 64),
            ),
          )
        : lastRect.left;
    return {
      anchor: {
        left,
        right: lastRect.right,
        top: lastRect.top,
        bottom: lastRect.bottom,
      },
      preferBelow: true,
      viewport,
    };
  }

  // Ultra-tall selection (e.g. Select All) clipping both top and bottom of the scroll viewport:
  // anchor near the pointer release point (or bottom-inside of the scroll viewport), never at top: 8px.
  const clampedY = releasePoint
    ? Math.max(
        viewport.top + 16,
        Math.min(
          releasePoint.y,
          viewport.bottom - SELECTION_MENU_HEIGHT - SELECTION_MENU_GAP - 8,
        ),
      )
    : viewport.bottom - SELECTION_MENU_HEIGHT - SELECTION_MENU_GAP - 12;
  const clampedX = releasePoint
    ? Math.max(
        viewport.left + 8,
        Math.min(releasePoint.x - 64, viewport.right - 120),
      )
    : Math.max(viewport.left + 12, lastRect.left);

  return {
    anchor: {
      left: clampedX,
      right: Math.max(clampedX + 40, lastRect.right),
      top: clampedY,
      bottom: clampedY,
    },
    preferBelow: true,
    viewport,
  };
}

export const AnnotatedMessage = memo(function AnnotatedMessage({
  text,
  message,
  entries,
  enabled,
  onSave,
  onRemove,
  quoteInComposer,
  askInSideChat,
  addToMainChat,
}: {
  text: string;
  message: number;
  entries: Annotation[];
  enabled: boolean;
  onSave: Change;
  onRemove: (id: string) => void;
  quoteInComposer?: (quote: string) => void;
  askInSideChat?: (quote: string) => void;
  addToMainChat?: (quote: string) => void;
}) {
  const body = useRef<HTMLDivElement>(null);
  const releaseClick = useRef<Element | null>(null);
  const gesture = useRef<{ x: number; y: number; range: Range | null } | null>(
    null,
  );
  const draggingRef = useRef(false);
  const lastMouseUpEventRef = useRef<Event | null>(null);
  const cleanupSettleRef = useRef<(() => void) | null>(null);
  const cleanupWindowUpRef = useRef<(() => void) | null>(null);
  function stopSettling() {
    cleanupSettleRef.current?.();
    cleanupSettleRef.current = null;
  }
  function stopWindowMouseUp() {
    draggingRef.current = false;
    cleanupWindowUpRef.current?.();
    cleanupWindowUpRef.current = null;
  }
  function clearSelection() {
    const selected = window.getSelection();
    if (
      body.current?.contains(selected?.anchorNode ?? null) &&
      body.current?.contains(selected?.focusNode ?? null)
    )
      selected?.removeAllRanges();
  }
  const [selection, setSelection] = useState<{
    entry: Annotation;
    anchor: Rect;
    preferBelow?: boolean;
    viewport?: Rect;
  } | null>(null);
  const [editing, setEditing] = useState(false);
  const [activeAnnotation, setActiveAnnotation] = useState<{
    id: string;
    anchor: Rect;
    viewport?: Rect;
  } | null>(null);
  const [notice, setNotice] = useState("");
  const liveStateRef = useRef({ enabled, editing, message });
  liveStateRef.current = { enabled, editing, message };
  useEffect(
    () => () => {
      stopSettling();
      stopWindowMouseUp();
    },
    [],
  );
  useEffect(() => {
    if (editing) stopSettling();
  }, [editing]);
  const [marks, setMarks] = useState<
    {
      entry: Annotation;
      number: number;
      markerLeft: number;
      markerTop: number;
      pending: boolean;
      rects: { left: number; top: number; width: number; height: number }[];
    }[]
  >([]);
  const [railMinHeight, setRailMinHeight] = useState<number | undefined>(
    undefined,
  );
  const restoreBodyFocusIfNeeded = () => {
    queueMicrotask(() => {
      if (
        document.activeElement === document.body &&
        body.current?.isConnected &&
        !isHiddenOrInert(body.current)
      )
        body.current.focus({ preventScroll: true });
    });
  };
  const close = () => {
    stopSettling();
    stopWindowMouseUp();
    setSelection(null);
    setEditing(false);
    releaseClick.current = null;
    clearSelection();
    restoreBodyFocusIfNeeded();
  };
  const closeDetail = () => {
    setActiveAnnotation(null);
    restoreBodyFocusIfNeeded();
  };
  useEffect(() => {
    if (!enabled) {
      stopSettling();
      stopWindowMouseUp();
      releaseClick.current = null;
      gesture.current = null;
      setSelection(null);
      setEditing(false);
      setActiveAnnotation(null);
      setNotice("");
    }
  }, [enabled]);
  useEffect(() => {
    if (
      activeAnnotation &&
      !entries.some((entry) => entry.id === activeAnnotation.id)
    ) {
      setActiveAnnotation(null);
    }
  }, [activeAnnotation, entries]);
  const openDetail = (() => {
    if (!activeAnnotation || !enabled) return null;
    const index = entries.findIndex(
      (entry) => entry.id === activeAnnotation.id,
    );
    if (index < 0) return null;
    return {
      entry: entries[index],
      number: index + 1,
      anchor: activeAnnotation.anchor,
      viewport: activeAnnotation.viewport,
    };
  })();
  useEffect(() => {
    if (!selection || editing) return;
    const dismiss = () => {
      stopSettling();
      setSelection(null);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        dismiss();
        return;
      }
      if (
        quoteInComposer &&
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        !e.isComposing &&
        e.key.toLowerCase() === "l"
      ) {
        e.preventDefault();
        e.stopPropagation();
        const quote = selection.entry.quote;
        stopSettling();
        setSelection(null);
        setEditing(false);
        releaseClick.current = null;
        clearSelection();
        quoteInComposer(quote);
      }
    };
    const outside = (event: PointerEvent) => {
      if (
        !(event.target instanceof Element) ||
        !event.target.closest(".annotation-selection-menu")
      )
        dismiss();
    };
    const changed = () => {
      if (draggingRef.current) return;
      const selected = body.current
        ? selectedAnnotation(body.current, message)
        : null;
      if (!selected) {
        dismiss();
        return;
      }
      if (
        selected.source.start !== selection.entry.source.start ||
        selected.source.end !== selection.entry.source.end
      ) {
        const nextRange = body.current
          ? annotationRange(body.current, selected)
          : null;
        if (!nextRange) {
          dismiss();
          return;
        }
        const placement = computeSelectionPlacement(nextRange, body.current);
        setSelection({
          entry: selected,
          anchor: placement.anchor,
          preferBelow: placement.preferBelow,
          viewport: placement.viewport,
        });
      }
    };
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    window.addEventListener("contextmenu", dismiss, true);
    document.addEventListener("keydown", key);
    document.addEventListener("selectionchange", changed);
    document.addEventListener("pointerdown", outside);
    return () => {
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("contextmenu", dismiss, true);
      document.removeEventListener("keydown", key);
      document.removeEventListener("selectionchange", changed);
      document.removeEventListener("pointerdown", outside);
    };
  }, [selection, editing, message, quoteInComposer]);
  const pendingEntry =
    editing &&
    selection &&
    !entries.some((entry) => entry.id === selection.entry.id)
      ? selection.entry
      : null;
  useLayoutEffect(() => {
    const root = body.current;
    const container = root?.parentElement;
    if (!root || !container) return;
    if (
      !pendingEntry &&
      !entries.some((entry) => entry.source.message === message)
    ) {
      setMarks([]);
      setRailMinHeight(undefined);
      return;
    }
    const measure = () => {
      const origin = container.getBoundingClientRect();
      const bodyRect = root.getBoundingClientRect();
      const baseClip: Rect = {
        left:
          bodyRect.width > 0
            ? bodyRect.left
            : origin.width > 0
              ? origin.left
              : -Infinity,
        right:
          bodyRect.width > 0
            ? bodyRect.right
            : origin.width > 0
              ? origin.right
              : Infinity,
        top:
          bodyRect.height > 0
            ? bodyRect.top
            : origin.height > 0
              ? origin.top
              : -Infinity,
        bottom:
          bodyRect.height > 0
            ? bodyRect.bottom
            : origin.height > 0
              ? origin.bottom
              : Infinity,
      };
      const viewport = findScrollViewport(root);
      const containerWidth = container.clientWidth || origin.width;
      const extraRightGutter =
        origin.width > 0 && viewport.right > origin.right
          ? Math.max(
              0,
              Math.min(
                viewport.right - origin.right - MARKER_GUTTER_GAP,
                MARKER_WIDTH + MARKER_GUTTER_GAP,
              ),
            )
          : 0;
      const rightRailLeft =
        containerWidth > 0
          ? Math.max(
              0,
              Math.round(containerWidth + extraRightGutter - MARKER_WIDTH),
            )
          : null;
      const collectMark = (
        entry: Annotation,
        number: number,
        pending: boolean,
      ) => {
        const range = annotationRange(root, entry);
        if (!range || typeof range.getClientRects !== "function") return [];
        const rects: {
          left: number;
          top: number;
          width: number;
          height: number;
        }[] = [];
        for (const segment of rangeClipSegments(range, root)) {
          if (rects.length >= 500) break;
          rects.push(
            ...clipRectsForScope(
              segment.range,
              segment.scope,
              root,
              baseClip,
              origin,
              500 - rects.length,
            ),
          );
        }
        if (!rects.length) return [];
        const anchorRect = rects.at(-1)!;
        return [
          {
            entry,
            number,
            rects,
            anchorRect,
            pending,
          },
        ];
      };
      const rawMarks = [
        ...entries.flatMap((entry, index) =>
          entry.source.message === message
            ? collectMark(entry, index + 1, false)
            : [],
        ),
        ...(pendingEntry
          ? collectMark(pendingEntry, entries.length + 1, true)
          : []),
      ];
      // Align every marker in the message onto one vertical right-hand rail
      // (in the outer right gutter when space allows, otherwise flush-right).
      const fallbackLeft = rawMarks.reduce(
        (maxRight, item) =>
          Math.max(
            maxRight,
            ...item.rects.map((r) =>
              Math.round(r.left + r.width + MARKER_GUTTER_GAP),
            ),
          ),
        0,
      );
      const markerLeft = rightRailLeft ?? fallbackLeft;
      const desiredTops = rawMarks.map(({ anchorRect }) =>
        Math.round(anchorRect.top + (anchorRect.height - MARKER_HEIGHT) / 2),
      );
      const order = rawMarks
        .map((_, index) => index)
        .sort((a, b) => desiredTops[a] - desiredTops[b] || a - b);
      const minStep = MARKER_HEIGHT + MARKER_MIN_GAP;
      const placedTops = new Array<number>(rawMarks.length);
      for (let pos = 0; pos < order.length; pos++) {
        const index = order[pos];
        let top = desiredTops[index];
        if (pos > 0) {
          const prevTop = placedTops[order[pos - 1]];
          if (top < prevTop + minStep) {
            top = prevTop + minStep;
          }
        }
        placedTops[index] = top;
      }
      const naturalHeight =
        bodyRect.height || root.offsetHeight || origin.height;
      let requiredMinHeight: number | undefined;
      if (order.length > 0 && naturalHeight > 0) {
        const maxTop = Math.max(0, Math.round(naturalHeight - MARKER_HEIGHT));
        const lastIndex = order[order.length - 1];
        if (placedTops[lastIndex] > maxTop) {
          const minTop = Math.min(0, desiredTops[order[0]]);
          const availableSpan = maxTop - minTop;
          const packStep =
            availableSpan >= (order.length - 1) * minStep
              ? minStep
              : availableSpan >= (order.length - 1) * MARKER_HEIGHT
                ? MARKER_HEIGHT
                : null;
          if (packStep !== null) {
            placedTops[lastIndex] = maxTop;
            for (let pos = order.length - 2; pos >= 0; pos--) {
              const index = order[pos];
              const nextTop = placedTops[order[pos + 1]];
              if (placedTops[index] > nextTop - packStep) {
                placedTops[index] = nextTop - packStep;
              }
            }
          } else {
            // More markers than the prose height can fit: reclaim unused top
            // margin first, then reserve vertical height on the owning message
            // so trailing markers never spill onto the following message.
            const firstIndex = order[0];
            const overflow = placedTops[lastIndex] - maxTop;
            const shiftUp = Math.min(
              overflow,
              Math.max(0, placedTops[firstIndex]),
            );
            if (shiftUp > 0) {
              for (const index of order) {
                placedTops[index] -= shiftUp;
              }
            }
            const needed = Math.ceil(placedTops[lastIndex] + MARKER_HEIGHT);
            if (needed > Math.floor(naturalHeight)) {
              requiredMinHeight = needed;
            }
          }
        }
      }
      const positionedMarks = rawMarks.map(
        ({ entry, number, rects, pending }, index) => ({
          entry,
          number,
          rects,
          markerLeft,
          markerTop: placedTops[index],
          pending,
        }),
      );
      setRailMinHeight(requiredMinHeight);
      setMarks(positionedMarks);
    };
    measure();
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(schedule);
    observer?.observe(container);
    observer?.observe(root);
    root.addEventListener("scroll", schedule, true);
    return () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
      root.removeEventListener("scroll", schedule, true);
    };
  }, [entries, message, pendingEntry, text]);
  function startPostReleaseSettle() {
    stopSettling();
    if (!liveStateRef.current.enabled || liveStateRef.current.editing) return;
    const syncSettled = () => {
      const {
        enabled: isEnabled,
        editing: isEditing,
        message: msgId,
      } = liveStateRef.current;
      if (!isEnabled || isEditing || draggingRef.current || !body.current) {
        return;
      }
      const next = selectedAnnotation(body.current, msgId);
      if (!next) {
        const selected = window.getSelection();
        if (
          selected &&
          body.current.contains(selected.anchorNode) &&
          selected.toString().length > MAX_QUOTE
        ) {
          setNotice(`每条注释最多引用 ${MAX_QUOTE} 字，请缩小选区。`);
        }
        return;
      }
      const nextRange = annotationRange(body.current, next);
      if (!nextRange) return;
      setNotice("");
      const placement = computeSelectionPlacement(nextRange, body.current);
      setSelection((prev) =>
        prev &&
        prev.entry.source.start === next.source.start &&
        prev.entry.source.end === next.source.end
          ? prev
          : {
              entry: next,
              anchor: placement.anchor,
              preferBelow: placement.preferBelow,
              viewport: placement.viewport,
            },
      );
    };
    const cancel = () => stopSettling();
    const cancelOnPointerDown = (event: PointerEvent) => {
      if (
        !(event.target instanceof Element) ||
        !event.target.closest(".annotation-selection-menu")
      ) {
        stopSettling();
      }
    };
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") stopSettling();
    };
    const frame = requestAnimationFrame(syncSettled);
    const timer = setTimeout(() => {
      syncSettled();
      stopSettling();
    }, 180);
    document.addEventListener("selectionchange", syncSettled);
    document.addEventListener("pointerdown", cancelOnPointerDown);
    document.addEventListener("keydown", cancelOnEscape);
    window.addEventListener("scroll", cancel, true);
    window.addEventListener("blur", cancel);
    window.addEventListener("contextmenu", cancel, true);
    cleanupSettleRef.current = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      document.removeEventListener("selectionchange", syncSettled);
      document.removeEventListener("pointerdown", cancelOnPointerDown);
      document.removeEventListener("keydown", cancelOnEscape);
      window.removeEventListener("scroll", cancel, true);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("contextmenu", cancel, true);
    };
  }
  function select(event?: MouseEvent) {
    if (event) {
      if (lastMouseUpEventRef.current === event) return;
      lastMouseUpEventRef.current = event;
      // Secondary clicks and macOS Ctrl+click open context menus and may cause
      // WebKit to auto-select the word under the cursor; never open the
      // selection toolbar for them.
      if (event.button !== 0 || event.ctrlKey) {
        stopWindowMouseUp();
        stopSettling();
        gesture.current = null;
        releaseClick.current = null;
        return;
      }
    }
    stopWindowMouseUp();
    const started = gesture.current;
    gesture.current = null;
    releaseClick.current = null;
    if (!enabled || editing || !body.current) return;
    const entry = selectedAnnotation(body.current, message);
    if (!entry) {
      setSelection(null);
      const selected = window.getSelection();
      setNotice(
        selected &&
          body.current.contains(selected.anchorNode) &&
          selected.toString().length > MAX_QUOTE
          ? `每条注释最多引用 ${MAX_QUOTE} 字，请缩小选区。`
          : "",
      );
      if (event) startPostReleaseSettle();
      return;
    }
    setNotice("");
    const range = annotationRange(body.current, entry);
    if (range) {
      const current = window.getSelection()?.getRangeAt(0);
      const previous = started?.range;
      const changed =
        current &&
        (!previous ||
          current.startContainer !== previous.startContainer ||
          current.startOffset !== previous.startOffset ||
          current.endContainer !== previous.endContainer ||
          current.endOffset !== previous.endOffset);
      const moved =
        event &&
        started &&
        Math.hypot(event.clientX - started.x, event.clientY - started.y) > 3;
      const control =
        event?.target instanceof Element
          ? event.target.closest("a, button")
          : null;
      if (
        started &&
        (changed || moved) &&
        control &&
        body.current.contains(control) &&
        range.intersectsNode(control)
      )
        releaseClick.current = control;
      const placement = computeSelectionPlacement(
        range,
        body.current,
        started ? { x: started.x, y: started.y } : null,
        event ? { x: event.clientX, y: event.clientY } : null,
      );
      setSelection({
        entry,
        anchor: placement.anchor,
        preferBelow: placement.preferBelow,
        viewport: placement.viewport,
      });
      if (event) startPostReleaseSettle();
    }
  }
  return (
    <article
      className="assistant-message annotated-message"
      style={
        enabled && railMinHeight ? { minHeight: railMinHeight } : undefined
      }
      data-annotations={
        enabled &&
        (!!pendingEntry ||
          entries.some((entry) => entry.source.message === message))
      }
    >
      <div
        className="markdown annotation-body"
        tabIndex={-1}
        ref={body}
        onPointerDownCapture={() => {
          releaseClick.current = null;
        }}
        onMouseDownCapture={(event) => {
          releaseClick.current = null;
          stopSettling();
          stopWindowMouseUp();
          if (event.button !== 0 || event.ctrlKey) {
            gesture.current = null;
            return;
          }
          const selected = window.getSelection();
          gesture.current = {
            x: event.clientX,
            y: event.clientY,
            range: selected?.rangeCount
              ? selected.getRangeAt(0).cloneRange()
              : null,
          };
          draggingRef.current = true;
          const onWindowMouseUp = (upEvent: MouseEvent) => {
            select(upEvent);
          };
          window.addEventListener("mouseup", onWindowMouseUp);
          cleanupWindowUpRef.current = () => {
            window.removeEventListener("mouseup", onWindowMouseUp);
          };
        }}
        onContextMenuCapture={() => {
          releaseClick.current = null;
          gesture.current = null;
          stopSettling();
          stopWindowMouseUp();
          if (!editing) setSelection(null);
        }}
        onKeyDownCapture={() => {
          releaseClick.current = null;
          gesture.current = null;
          stopSettling();
          stopWindowMouseUp();
        }}
        onMouseUp={(event) => select(event.nativeEvent)}
        onClickCapture={(event) => {
          // Suppress only the release click of the gesture that selected this
          // control's caption. An old selection cannot disable other actions.
          const control = releaseClick.current;
          releaseClick.current = null;
          if (
            event.detail > 0 &&
            control &&
            event.target instanceof Node &&
            control.contains(event.target)
          ) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        onKeyUp={(e) => {
          if (e.shiftKey || e.key === "Shift") select();
        }}
      >
        <MessageContent text={text} />
      </div>
      {enabled && (
        <div className="annotation-marks">
          {marks.map(
            ({ entry, number, rects, markerLeft, markerTop, pending }) => (
              <div
                key={entry.id}
                className="annotation-mark-group"
                data-pending={pending ? "true" : undefined}
                data-active={
                  openDetail?.entry.id === entry.id ? "true" : undefined
                }
              >
                {pending ? (
                  <span
                    className="annotation-marker annotation-marker-pending"
                    aria-hidden="true"
                    style={{ left: markerLeft, top: markerTop }}
                  >
                    <span>{number}</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="annotation-marker"
                    aria-label={`查看注释 ${number}`}
                    aria-expanded={openDetail?.entry.id === entry.id}
                    aria-haspopup="dialog"
                    title={entry.comment || entry.quote}
                    style={{ left: markerLeft, top: markerTop }}
                    onClick={(e) => {
                      e.currentTarget.focus({ preventScroll: true });
                      setSelection(null);
                      setEditing(false);
                      setActiveAnnotation({
                        id: entry.id,
                        anchor: e.currentTarget.getBoundingClientRect(),
                        viewport: findScrollViewport(body.current),
                      });
                    }}
                  >
                    <span>{number}</span>
                  </button>
                )}
                {rects.map((rect, index) => (
                  <span
                    key={index}
                    className="annotation-highlight"
                    style={rect}
                  />
                ))}
              </div>
            ),
          )}
        </div>
      )}
      {notice && (
        <p className="annotation-error" role="status">
          {notice}
        </p>
      )}
      {openDetail && (
        <AnnotationDetailPopover
          entry={openDetail.entry}
          number={openDetail.number}
          anchor={openDetail.anchor}
          bounds={openDetail.viewport}
          onSave={onSave}
          onRemove={() => onRemove(openDetail.entry.id)}
          close={closeDetail}
        />
      )}
      {selection &&
        enabled &&
        (editing ? (
          <AnnotationEditor
            entry={selection.entry}
            anchor={selection.anchor}
            gap={pendingEntry && !selection.preferBelow ? 18 : 8}
            preferBelow={selection.preferBelow}
            bounds={selection.viewport}
            onSave={(entry) => {
              const error = onSave(entry);
              if (!error) clearSelection();
              return error;
            }}
            onRemove={
              entries.some((entry) => entry.id === selection.entry.id)
                ? () => onRemove(selection.entry.id)
                : undefined
            }
            close={close}
          />
        ) : (
          createPortal(
            <div
              className="annotation-selection-menu"
              role="menu"
              aria-label="所选文本操作"
              style={(() => {
                const bounds = selection.viewport ?? {
                  left: 0,
                  right: window.innerWidth,
                  top: 0,
                  bottom: window.innerHeight,
                };
                const minLeft = Math.max(8, bounds.left + 8);
                const maxRight = Math.min(
                  window.innerWidth - 8,
                  bounds.right > minLeft + 120
                    ? bounds.right - 8
                    : window.innerWidth - 8,
                );
                const minTop = Math.max(8, bounds.top + 8);
                const maxBottom = Math.min(
                  window.innerHeight - 8,
                  bounds.bottom > minTop + SELECTION_MENU_HEIGHT
                    ? bounds.bottom - 8
                    : window.innerHeight - 8,
                );
                const menuWidth =
                  112 +
                  (quoteInComposer ? 98 : 0) +
                  (askInSideChat || addToMainChat ? 156 : 0);
                const rawTop = selection.preferBelow
                  ? selection.anchor.bottom + SELECTION_MENU_GAP
                  : selection.anchor.top -
                    SELECTION_MENU_HEIGHT -
                    SELECTION_MENU_GAP +
                    2;
                return {
                  left: Math.max(
                    minLeft,
                    Math.min(
                      selection.anchor.left,
                      Math.max(minLeft, maxRight - menuWidth),
                    ),
                  ),
                  top: Math.max(
                    minTop,
                    Math.min(
                      rawTop,
                      Math.max(minTop, maxBottom - SELECTION_MENU_HEIGHT),
                    ),
                  ),
                  maxWidth: "calc(100vw - 16px)",
                };
              })()}
              onMouseDown={(e) => e.preventDefault()}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  close();
                  return;
                }
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
                  return;
                event.preventDefault();
                const buttons = Array.from(
                  event.currentTarget.querySelectorAll("button"),
                );
                const index = buttons.indexOf(
                  document.activeElement as HTMLButtonElement,
                );
                buttons[
                  (index +
                    (event.key === "ArrowRight" ? 1 : -1) +
                    buttons.length) %
                    buttons.length
                ]?.focus();
              }}
            >
              {quoteInComposer && (
                <button
                  role="menuitem"
                  aria-label="引用"
                  title="引用到输入框（⌘L）"
                  onClick={() => {
                    const quote = selection.entry.quote;
                    setSelection(null);
                    setEditing(false);
                    releaseClick.current = null;
                    clearSelection();
                    quoteInComposer(quote);
                  }}
                >
                  <Quote size={13.5} />
                  <span>引用</span>
                  <span
                    className="annotation-selection-menu-kbd"
                    aria-hidden="true"
                  >
                    ⌘L
                  </span>
                </button>
              )}
              <button role="menuitem" onClick={() => setEditing(true)}>
                <MessageSquareText size={14} />
                添加注释
              </button>
              {askInSideChat && (
                <button
                  role="menuitem"
                  onClick={() => {
                    const quote = selection.entry.quote;
                    setSelection(null);
                    setEditing(false);
                    releaseClick.current = null;
                    clearSelection();
                    askInSideChat(quote);
                  }}
                >
                  在任务分支中提问
                </button>
              )}
              {addToMainChat && (
                <button
                  role="menuitem"
                  onClick={() => {
                    const quote = selection.entry.quote;
                    setSelection(null);
                    setEditing(false);
                    releaseClick.current = null;
                    clearSelection();
                    addToMainChat(quote);
                  }}
                >
                  添加到主任务
                </button>
              )}
            </div>,
            document.body,
          )
        ))}
    </article>
  );
});
