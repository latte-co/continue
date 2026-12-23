import { readStorageItem, writeStorageItem } from "./storageMigration";

export const NAVIGATION_IDS = ["context", "skills", "schedules"] as const;
export type NavigationId = (typeof NAVIGATION_IDS)[number];
export type NavigationSection = "primary" | "more";
export type NavigationLayout = Record<NavigationSection, NavigationId[]>;

export const sidebarNavigationKey = "continue.sidebar-navigation.v1";
export const DEFAULT_NAVIGATION: NavigationLayout = {
  primary: [...NAVIGATION_IDS],
  more: [],
};

function isNavigationId(value: unknown): value is NavigationId {
  return (
    typeof value === "string" && NAVIGATION_IDS.includes(value as NavigationId)
  );
}

function readIds(value: unknown): NavigationId[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(isNavigationId))];
}

export function normalizeNavigation(value: unknown): NavigationLayout {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      primary: [...DEFAULT_NAVIGATION.primary],
      more: [],
    };
  }
  const candidate = value as { primary?: unknown; more?: unknown };
  const primary = readIds(candidate.primary);
  const more = readIds(candidate.more).filter((id) => !primary.includes(id));
  const placed = new Set([...primary, ...more]);
  for (const id of NAVIGATION_IDS) {
    if (!placed.has(id)) primary.push(id);
  }
  return { primary, more };
}

export function readNavigation(): NavigationLayout {
  try {
    return normalizeNavigation(
      JSON.parse(readStorageItem(sidebarNavigationKey) ?? "null"),
    );
  } catch {
    return {
      primary: [...DEFAULT_NAVIGATION.primary],
      more: [],
    };
  }
}

export function writeNavigation(layout: NavigationLayout): void {
  try {
    writeStorageItem(sidebarNavigationKey, JSON.stringify(layout));
  } catch {
    /* The in-memory layout remains usable when preferences cannot be saved. */
  }
}

/** Move one entry, optionally inserting it relative to a target in the destination. */
export function moveNavigationEntry(
  layout: NavigationLayout,
  source: NavigationId,
  destination: NavigationSection,
  target?: NavigationId,
  after = false,
): NavigationLayout {
  const sourceSection = (["primary", "more"] as const).find((section) =>
    layout[section].includes(source),
  );
  if (!sourceSection) return layout;
  if (target === source) return layout;
  if (target && !layout[destination].includes(target)) return layout;
  if (
    sourceSection === destination &&
    target &&
    layout[destination].indexOf(source) ===
      layout[destination].indexOf(target) + (after ? 1 : 0)
  ) {
    return layout;
  }

  const next: NavigationLayout = {
    primary: [...layout.primary],
    more: [...layout.more],
  };
  next[sourceSection] = next[sourceSection].filter((id) => id !== source);
  const siblings = next[destination];
  const targetIndex = target ? siblings.indexOf(target) : -1;
  if (target && targetIndex < 0) return layout;
  siblings.splice(
    targetIndex < 0 ? siblings.length : targetIndex + Number(after),
    0,
    source,
  );

  if (
    next.primary.length === layout.primary.length &&
    next.more.length === layout.more.length &&
    next.primary.every((id, i) => id === layout.primary[i]) &&
    next.more.every((id, i) => id === layout.more[i])
  ) {
    return layout;
  }
  return next;
}
