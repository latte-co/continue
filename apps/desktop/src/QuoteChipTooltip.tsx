import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, Trash2, X } from "lucide-react";
import { copyText } from "./clipboard";
import { Modal } from "./Modal";

const QUOTE_MARK_PATH =
  "M6.8 3.2c-2.3.8-3.8 2.8-3.8 5.2 0 1.8 1.2 3.1 2.7 3.1 1.4 0 2.4-1 2.4-2.3 0-1.3-.9-2.2-2.1-2.2-.3 0-.6.1-.8.2.2-1.2 1-2.2 2.2-2.7l-.6-1.3zm6.6 0c-2.3.8-3.8 2.8-3.8 5.2 0 1.8 1.2 3.1 2.7 3.1 1.4 0 2.4-1 2.4-2.3 0-1.3-.9-2.2-2.1-2.2-.3 0-.6.1-.8.2.2-1.2 1-2.2 2.2-2.7l-.6-1.3z";

export function QuoteMarkIcon() {
  return (
    <svg
      className="composer-inline-quote-icon"
      viewBox="0 0 16 16"
      width="13"
      height="13"
      aria-hidden="true"
      fill="currentColor"
    >
      <path d={QUOTE_MARK_PATH} />
    </svg>
  );
}

export function createQuoteMarkSvg(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "composer-inline-quote-icon");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "currentColor");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", QUOTE_MARK_PATH);
  svg.append(path);
  return svg;
}

/** Anchored hover card showing a quick preview for inline quote chips. */
export function QuoteChipTooltip({
  anchor,
  text,
}: {
  anchor: HTMLElement;
  text: string;
}) {
  const id = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });

  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!card || !anchor.isConnected) return;
    const box = anchor.getBoundingClientRect();
    const rect = card.getBoundingClientRect();
    const above = box.top - rect.height - 6;
    const top =
      above >= 8
        ? above
        : Math.min(window.innerHeight - rect.height - 8, box.bottom + 6);
    const left = Math.max(
      8,
      Math.min(box.left, window.innerWidth - rect.width - 8),
    );
    setPos({ left, top });
  }, [anchor, text]);

  useEffect(() => {
    anchor.setAttribute("aria-describedby", id);
    return () => {
      if (anchor.getAttribute("aria-describedby") === id) {
        anchor.removeAttribute("aria-describedby");
      }
    };
  }, [anchor, id]);

  return createPortal(
    <div
      ref={cardRef}
      id={id}
      role="tooltip"
      className="sidebar-hover-card quote-chip-hover-card"
      style={pos}
    >
      <div className="quote-chip-hover-eyebrow">
        <span className="quote-chip-hover-label">
          <QuoteMarkIcon />
          <span>引用原文</span>
        </span>
        <span className="quote-chip-hover-hint">点击查看全文</span>
      </div>
      <div className="quote-chip-hover-body">{text}</div>
    </div>,
    document.body,
  );
}

/** Interactive scrollable dialog showing the full untruncated quoted text. */
export function QuoteDetailPopover({
  anchor,
  text,
  onRemove,
  close,
}: {
  anchor: HTMLElement;
  text: string;
  onRemove?: () => void;
  close: () => void;
}) {
  const contentRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const [position, setPosition] = useState({
    left: 8,
    top: 8,
    width: 440,
  });

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  useLayoutEffect(() => {
    const place = () => {
      if (!anchor.isConnected) return;
      const box = anchor.getBoundingClientRect();
      const maxWidth = 460;
      const width = Math.max(220, Math.min(maxWidth, window.innerWidth - 16));
      const height = Math.min(
        contentRef.current?.offsetHeight ?? 140,
        Math.max(120, window.innerHeight - 24),
      );
      const gap = 8;
      const canPlaceAbove = box.top - height - gap >= 8;
      const canPlaceBelow = box.bottom + gap + height <= window.innerHeight - 8;
      const rawTop =
        canPlaceAbove || !canPlaceBelow
          ? box.top - height - gap
          : box.bottom + gap;
      setPosition({
        width,
        left: Math.max(8, Math.min(box.left, window.innerWidth - width - 8)),
        top: Math.max(8, Math.min(rawTop, window.innerHeight - height - 8)),
      });
    };
    place();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(place);
    if (contentRef.current) observer?.observe(contentRef.current);
    window.addEventListener("resize", place);
    const stopOutsideWheel = (event: WheelEvent) => {
      if (
        event.target instanceof Node &&
        !contentRef.current?.contains(event.target)
      ) {
        event.preventDefault();
      }
    };
    const backdrop = backdropRef.current;
    backdrop?.addEventListener("wheel", stopOutsideWheel, { passive: false });
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      backdrop?.removeEventListener("wheel", stopOutsideWheel);
    };
  }, [anchor, text]);

  return createPortal(
    <div
      className="annotation-backdrop"
      ref={backdropRef}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <Modal
        className="annotation-popover quote-detail-popover"
        aria-label="引用原文"
        style={position}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
      >
        <div ref={contentRef} className="quote-detail-shell">
          <div className="quote-detail-header">
            <span className="quote-detail-title">
              <QuoteMarkIcon />
              <span>引用原文</span>
            </span>
            <div className="quote-detail-actions">
              <button
                type="button"
                className="icon-button"
                aria-label="复制引用原文"
                title={copied ? "已复制" : "复制引用原文"}
                onClick={() => {
                  void copyText(text).then(
                    () => setCopied(true),
                    () => undefined,
                  );
                }}
              >
                {copied ? <Check size={14} /> : <Copy size={14} />}
              </button>
              {onRemove && (
                <button
                  type="button"
                  className="icon-button annotation-detail-delete"
                  aria-label="移除引用"
                  title="移除引用"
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
                className="icon-button"
                aria-label="关闭引用详情"
                title="关闭（Esc）"
                onClick={close}
              >
                <X size={14} />
              </button>
            </div>
          </div>
          <div className="quote-detail-body" tabIndex={0}>
            {text}
          </div>
        </div>
      </Modal>
    </div>,
    document.body,
  );
}
