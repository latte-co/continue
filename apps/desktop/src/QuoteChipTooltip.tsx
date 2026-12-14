import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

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

/** Anchored hover card showing the full quoted text for inline quote chips. */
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
        <QuoteMarkIcon />
        <span>引用原文</span>
      </div>
      <div className="quote-chip-hover-body">{text}</div>
    </div>,
    document.body,
  );
}
