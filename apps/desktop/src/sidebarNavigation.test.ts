// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_NAVIGATION,
  moveNavigationEntry,
  normalizeNavigation,
  readNavigation,
  sidebarNavigationKey,
  writeNavigation,
  type NavigationId,
  type NavigationLayout,
} from "./sidebarNavigation";

beforeEach(() => {
  localStorage.clear();
});

describe("navigation preferences", () => {
  it("keeps the default primary order", () => {
    expect(readNavigation()).toEqual(DEFAULT_NAVIGATION);
  });

  it.each([
    "not json",
    "null",
    "[]",
    JSON.stringify({ primary: "skills", more: [] }),
  ])("falls back to defaults for malformed storage: %s", (stored) => {
    localStorage.setItem(sidebarNavigationKey, stored);
    expect(readNavigation()).toEqual(DEFAULT_NAVIGATION);
  });

  it("deduplicates IDs, discards unknown entries, and retains valid placements", () => {
    localStorage.setItem(
      sidebarNavigationKey,
      JSON.stringify({
        primary: ["skills", "unknown", "skills", "context"],
        more: ["schedules", "context", "also-unknown"],
      }),
    );
    expect(readNavigation()).toEqual({
      primary: ["skills", "context"],
      more: ["schedules"],
    });
  });

  it("adds newly introduced known entries without resetting saved order", () => {
    localStorage.setItem(
      sidebarNavigationKey,
      JSON.stringify({ primary: ["skills"], more: ["context"] }),
    );
    expect(readNavigation()).toEqual({
      primary: ["skills", "schedules"],
      more: ["context"],
    });
  });

  it("round-trips a customized layout", () => {
    const layout: NavigationLayout = {
      primary: ["schedules"],
      more: ["skills", "context"],
    };
    writeNavigation(layout);
    expect(readNavigation()).toEqual(layout);
  });
});

describe("moveNavigationEntry", () => {
  const layout: NavigationLayout = {
    primary: ["context", "skills", "schedules"],
    more: [],
  };

  it("moves an entry from primary to the end of more", () => {
    expect(moveNavigationEntry(layout, "skills", "more")).toEqual({
      primary: ["context", "schedules"],
      more: ["skills"],
    });
  });

  it("moves an entry from more back to a requested primary position", () => {
    const customized: NavigationLayout = {
      primary: ["context"],
      more: ["skills", "schedules"],
    };
    expect(
      moveNavigationEntry(customized, "schedules", "primary", "context", true),
    ).toEqual({ primary: ["context", "schedules"], more: ["skills"] });
  });

  it("inserts before another target and reorders within one list", () => {
    expect(
      moveNavigationEntry(layout, "schedules", "primary", "context", false),
    ).toEqual({
      primary: ["schedules", "context", "skills"],
      more: [],
    });
  });

  it("does not mutate the source layout or create a change for an invalid no-op", () => {
    const snapshot = structuredClone(layout);
    expect(moveNavigationEntry(layout, "unknown" as NavigationId, "more")).toBe(
      layout,
    );
    expect(moveNavigationEntry(layout, "context", "primary", "context")).toBe(
      layout,
    );
    expect(layout).toEqual(snapshot);
  });

  it("normalizes partial persisted objects independently", () => {
    expect(normalizeNavigation({ primary: ["skills"], more: null })).toEqual({
      primary: ["skills", "context", "schedules"],
      more: [],
    });
  });
});
