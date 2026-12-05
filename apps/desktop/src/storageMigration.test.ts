// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { defaultAppearance, readAppearance } from "./appearance";
import { clearBrowserHistory, readBrowserHistory } from "./browserHistory";
import { readLinkTarget } from "./browserLinks";
import { readCatalog } from "./projectCatalog";
import { readPinnedCache } from "./sessionNavigation";
import { migrateLegacyStorage, readStorageItem } from "./storageMigration";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it("migrates static and dynamic latte-work.* keys without overwriting newer continue.* keys", () => {
  localStorage.setItem("latte-work.link-target.v1", "system");
  localStorage.setItem(
    "latte-work.browser-history.v1",
    JSON.stringify([
      {
        id: "v1",
        url: "https://example.com/",
        title: "Example",
        at: 1700000000000,
      },
    ]),
  );
  localStorage.setItem(
    'latte-work.agent-selection.v1:["local","claude"]',
    JSON.stringify({ model: "claude-opus-4-6", effort: "high" }),
  );
  localStorage.setItem(
    "latte-work.sidebar.v1",
    JSON.stringify({ open: false }),
  );
  localStorage.setItem("continue.sidebar.v1", JSON.stringify({ open: true }));

  migrateLegacyStorage();

  expect(localStorage.getItem("continue.link-target.v1")).toBe("system");
  expect(localStorage.getItem("latte-work.link-target.v1")).toBeNull();
  expect(readBrowserHistory()).toHaveLength(1);
  expect(readBrowserHistory()[0]?.url).toBe("https://example.com/");
  expect(
    localStorage.getItem('continue.agent-selection.v1:["local","claude"]'),
  ).toContain("claude-opus-4-6");
  // Existing continue.* value takes precedence and cleans up stale legacy key.
  expect(localStorage.getItem("continue.sidebar.v1")).toBe(
    JSON.stringify({ open: true }),
  );
  expect(localStorage.getItem("latte-work.sidebar.v1")).toBeNull();
});

it("preserves legacy preferences and history even when storage quota blocks migration writes", () => {
  const visits = [
    {
      id: "v-legacy",
      url: "https://docs.example.test/guide",
      title: "Guide",
      at: 1700000000001,
    },
  ];
  localStorage.setItem("latte-work.browser-history.v1", JSON.stringify(visits));
  localStorage.setItem("latte-work.link-target.v1", "system");
  localStorage.setItem(
    "latte-work.projects.v1",
    JSON.stringify({ local: [{ id: "p1", name: "Demo", path: "/demo" }] }),
  );
  localStorage.setItem("latte-work.pinned-sessions.v1", JSON.stringify({}));
  localStorage.setItem(
    "latte-work.appearance.v1",
    JSON.stringify({
      ...defaultAppearance(),
      mode: "dark",
    }),
  );

  const originalSetItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("QuotaExceededError");
  });

  migrateLegacyStorage();
  expect(localStorage.getItem("latte-work.browser-history.v1")).not.toBeNull();
  expect(readStorageItem("continue.link-target.v1")).toBe("system");
  expect(readLinkTarget()).toBe("system");
  expect(readBrowserHistory()).toEqual(visits);
  expect(readCatalog()).toEqual({
    local: [{ id: "p1", name: "Demo", path: "/demo" }],
  });
  expect(readPinnedCache()).toEqual({});
  const loadedAppearance = readAppearance();
  expect(loadedAppearance.error).toBe("");
  expect(loadedAppearance.settings.mode).toBe("dark");

  // Once storage has space again, clearing history also removes the legacy key.
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(originalSetItem);
  clearBrowserHistory();
  expect(readBrowserHistory()).toEqual([]);
  expect(localStorage.getItem("latte-work.browser-history.v1")).toBeNull();
});
