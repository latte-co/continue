// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppearanceProvider } from "./AppearanceProvider";
import { AppearanceSettings } from "./AppearanceSettings";
import {
  isReadingWidth,
  READING_WIDTH_KEY,
  readReadingWidth,
  readingWidthLabel,
  resetReadingWidthFallback,
  saveReadingWidth,
  useReadingWidth,
} from "./readingWidthStore";

function Probe() {
  const width = useReadingWidth();
  return <div data-testid="probe">{width}</div>;
}

beforeEach(() => {
  localStorage.clear();
  resetReadingWidthFallback();
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  resetReadingWidthFallback();
});

it("validates, persists, and reacts to storage updates for reading width", () => {
  expect(readReadingWidth()).toBe("default");
  expect(isReadingWidth("wide")).toBe(true);
  expect(isReadingWidth("narrow")).toBe(false);
  expect(readingWidthLabel("default")).toBe("默认");
  expect(readingWidthLabel("wide")).toBe("较宽");
  expect(readingWidthLabel("full")).toBe("全宽");

  localStorage.setItem(READING_WIDTH_KEY, "invalid");
  expect(readReadingWidth()).toBe("default");

  render(<Probe />);
  expect(screen.getByTestId("probe").textContent).toBe("default");

  act(() => {
    expect(saveReadingWidth("wide")).toBe("");
  });
  expect(localStorage.getItem(READING_WIDTH_KEY)).toBe("wide");
  expect(screen.getByTestId("probe").textContent).toBe("wide");

  act(() => {
    localStorage.setItem(READING_WIDTH_KEY, "full");
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: READING_WIDTH_KEY,
        newValue: "full",
      }),
    );
  });
  expect(screen.getByTestId("probe").textContent).toBe("full");
});

it("falls back in memory and reports a warning when localStorage writes fail", () => {
  const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("quota exceeded");
  });
  render(<Probe />);
  let warning = "";
  act(() => {
    warning = saveReadingWidth("full");
  });
  expect(warning).toContain("无法保存到本机");
  expect(screen.getByTestId("probe").textContent).toBe("full");
  expect(readReadingWidth()).toBe("full");
  spy.mockRestore();
});

it("exposes reading width in AppearanceSettings and updates persisted preference", () => {
  render(
    <AppearanceProvider>
      <AppearanceSettings />
    </AppearanceProvider>,
  );
  const trigger = screen.getByRole("combobox", { name: "阅读宽度" });
  expect(trigger.textContent).toContain("默认");
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("option", { name: /较宽/ }));
  expect(readReadingWidth()).toBe("wide");
  expect(localStorage.getItem(READING_WIDTH_KEY)).toBe("wide");
});
