import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import {
  APPEARANCE_KEY,
  applyAppearance,
  readAppearance,
  resolveTheme,
  saveAppearance,
  type Appearance,
  type ThemeKind,
} from "./appearance";
import { legacyStorageKey } from "./storageMigration";
import { useAmbientMotion } from "./welcomeSnowStore";
const AppearanceContext = createContext<{
  settings: Appearance;
  kind: ThemeKind;
  error: string;
  update: (settings: Appearance) => void;
} | null>(null);
export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [initial] = useState(readAppearance);
  const [settings, setSettings] = useState(initial.settings);
  const [error, setError] = useState(initial.error);
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
  const ambientMotion = useAmbientMotion();
  useLayoutEffect(() => {
    document.documentElement.dataset.ambientMotion = ambientMotion.enabled
      ? "on"
      : "off";
  }, [ambientMotion.enabled]);
  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const change = () => setSystemDark(query.matches);
    change();
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  useLayoutEffect(
    () => applyAppearance(settings, systemDark),
    [settings, systemDark],
  );
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (
        event.key === null ||
        event.key === APPEARANCE_KEY ||
        event.key === legacyStorageKey(APPEARANCE_KEY)
      ) {
        const latest = readAppearance();
        setSettings(latest.settings);
        setError(latest.error);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  useEffect(() => {
    const timers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
    const onScroll = (event: Event) => {
      const raw = event.target;
      const el =
        raw instanceof HTMLElement
          ? raw
          : raw === document
            ? document.documentElement
            : null;
      if (!el) return;
      el.dataset.scrollActive = "true";
      const prev = timers.get(el);
      if (prev !== undefined) clearTimeout(prev);
      timers.set(
        el,
        setTimeout(() => {
          delete el.dataset.scrollActive;
          timers.delete(el);
        }, 750),
      );
    };
    window.addEventListener("scroll", onScroll, {
      capture: true,
      passive: true,
    });
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      for (const [el, timer] of timers) {
        clearTimeout(timer);
        delete el.dataset.scrollActive;
      }
      timers.clear();
    };
  }, []);
  function update(next: Appearance) {
    setSettings(next);
    setError(saveAppearance(next));
  }
  return (
    <AppearanceContext.Provider
      value={{
        settings,
        kind: resolveTheme(settings.mode, systemDark),
        error,
        update,
      }}
    >
      {children}
    </AppearanceContext.Provider>
  );
}
export function useAppearance() {
  const context = useContext(AppearanceContext);
  if (!context) throw new Error("AppearanceProvider is required");
  return context;
}
