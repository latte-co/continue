import { useRef, useState } from "react";
import {
  READING_WIDTH_OPTIONS,
  saveReadingWidth,
  useReadingWidth,
  type ReadingWidth,
} from "./readingWidthStore";
import { MenuTitle, NoticeBanner } from "./ui";

export function ReadingWidthPicker({
  onSelect,
}: {
  onSelect?: (width: ReadingWidth) => void;
} = {}) {
  const value = useReadingWidth();
  const [error, setError] = useState("");
  const buttonsRef = useRef<Array<HTMLButtonElement | null>>([]);

  function selectWidth(next: ReadingWidth) {
    setError(saveReadingWidth(next));
    onSelect?.(next);
  }

  return (
    <div className="reading-width-section">
      <MenuTitle className="reading-width-title">阅读宽度</MenuTitle>
      <div
        className="reading-width-options"
        role="group"
        aria-label="选择阅读宽度"
      >
        {READING_WIDTH_OPTIONS.map((option, index) => {
          const active = value === option.value;
          return (
            <button
              key={option.value}
              ref={(el) => {
                buttonsRef.current[index] = el;
              }}
              type="button"
              role="menuitemradio"
              aria-checked={active}
              data-reading-width-option={option.value}
              className={`reading-width-option${active ? " is-active" : ""}`}
              title={`${option.label}（${option.description}）`}
              onClick={() => selectWidth(option.value)}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                  event.preventDefault();
                  event.stopPropagation();
                  const delta = event.key === "ArrowRight" ? 1 : -1;
                  const nextIndex =
                    (index + delta + READING_WIDTH_OPTIONS.length) %
                    READING_WIDTH_OPTIONS.length;
                  buttonsRef.current[nextIndex]?.focus();
                }
              }}
            >
              <span
                className={`reading-width-glyph reading-width-glyph--${option.value}`}
                aria-hidden="true"
              >
                <i />
                <i />
                <i />
                <i />
              </span>
              <span className="reading-width-label">{option.label}</span>
            </button>
          );
        })}
      </div>
      {error && <NoticeBanner tone="warning">{error}</NoticeBanner>}
    </div>
  );
}
