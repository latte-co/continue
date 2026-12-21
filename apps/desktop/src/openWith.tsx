import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AppWindow, Code2, Terminal } from "lucide-react";
import { message } from "./api";
import type { InlineRefMenuItem } from "./InlineRefMenu";

export type OpenWithKind = "default" | "editor" | "terminal";

export interface OpenWithApp {
  id: string;
  label: string;
  kind: OpenWithKind;
}

export const DEFAULT_OPEN_WITH_APPS: readonly OpenWithApp[] = [
  { id: "default", label: "默认应用", kind: "default" },
];

const CACHE_TTL_MS = 30_000;
let cachedApps: readonly OpenWithApp[] | null = null;
let cachedAt = 0;
let inflight: Promise<readonly OpenWithApp[]> | null = null;

function isValidOpenWithApps(value: unknown): value is OpenWithApp[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as OpenWithApp).id === "string" &&
        typeof (entry as OpenWithApp).label === "string" &&
        ((entry as OpenWithApp).kind === "default" ||
          (entry as OpenWithApp).kind === "editor" ||
          (entry as OpenWithApp).kind === "terminal"),
    )
  );
}

function loadOpenWithApps(): Promise<readonly OpenWithApp[]> {
  if (cachedApps && Date.now() - cachedAt < CACHE_TTL_MS) {
    return Promise.resolve(cachedApps);
  }
  if (!inflight) {
    inflight = invoke<OpenWithApp[]>("list_open_with_apps")
      .then((result) => {
        if (isValidOpenWithApps(result)) {
          cachedApps = result;
          cachedAt = Date.now();
          return result;
        }
        return DEFAULT_OPEN_WITH_APPS;
      })
      .catch(() => DEFAULT_OPEN_WITH_APPS)
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/**
 * Lazily discovers installed local applications when a file context menu is
 * open, returning the default handler immediately so the menu never flickers
 * or triggers IPC during idle message rendering.
 */
export function useOpenWithApps(active: boolean): readonly OpenWithApp[] {
  const [apps, setApps] = useState<readonly OpenWithApp[]>(
    () => cachedApps ?? DEFAULT_OPEN_WITH_APPS,
  );
  useEffect(() => {
    if (!active) return;
    if (cachedApps && Date.now() - cachedAt < CACHE_TTL_MS) {
      setApps(cachedApps);
      return;
    }
    let cancelled = false;
    void loadOpenWithApps().then((next) => {
      if (!cancelled) setApps(next);
    });
    return () => {
      cancelled = true;
    };
  }, [active]);
  return apps;
}

export function resetOpenWithCacheForTest() {
  cachedApps = null;
  cachedAt = 0;
  inflight = null;
}

function appIcon(kind: OpenWithKind) {
  switch (kind) {
    case "editor":
      return <Code2 size={16} />;
    case "terminal":
      return <Terminal size={16} />;
    default:
      return <AppWindow size={16} />;
  }
}

export function buildOpenWithSubmenuItems(
  apps: readonly OpenWithApp[],
  isDirectory: boolean,
  openApp: (appId: string) => void,
): InlineRefMenuItem[] {
  const groups: OpenWithKind[] = ["default", "editor", "terminal"];
  const items: InlineRefMenuItem[] = [];
  for (const group of groups) {
    const entries = apps.filter((app) => app.kind === group);
    if (entries.length === 0) continue;
    if (items.length > 0) {
      items.push({ key: `sep-open-with-${group}`, separator: true });
    }
    for (const app of entries) {
      items.push({
        key: `open-with:${app.id}`,
        icon: appIcon(app.kind),
        label: app.label,
        title:
          app.kind === "terminal" && !isDirectory
            ? "在所在目录中打开"
            : undefined,
        run: () => openApp(app.id),
      });
    }
  }
  return items;
}

export function openPathWithApp(
  path: string,
  appId: string,
  report: (text: string) => void,
) {
  void invoke("open_path_with", { path, appId }).catch((e) =>
    report(message(e)),
  );
}

export function supportsRevealInFinder(): boolean {
  if (typeof navigator === "undefined") return true;
  const ua = navigator.userAgent ?? "";
  if (/jsdom/i.test(ua)) return true;
  const platform =
    (
      navigator as Navigator & {
        userAgentData?: { platform?: string };
      }
    ).userAgentData?.platform ||
    navigator.platform ||
    ua;
  if (!platform) return true;
  return /mac|darwin/i.test(platform);
}

export function revealLocalPath(path: string, report: (text: string) => void) {
  void invoke("reveal_path", { path }).catch((e) => report(message(e)));
}
