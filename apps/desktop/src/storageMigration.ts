const LEGACY_PREFIX = "latte-work.";
const CURRENT_PREFIX = "continue.";

export function legacyStorageKey(key: string): string | null {
  return key.startsWith(CURRENT_PREFIX)
    ? LEGACY_PREFIX + key.slice(CURRENT_PREFIX.length)
    : null;
}

/**
 * Read a `continue.*` localStorage entry, falling back to its pre-rename
 * `latte-work.*` key when upgrading (including if storage quota prevented
 * eager copy-migration at startup).
 */
export function readStorageItem(
  key: string,
  storage: Storage = localStorage,
): string | null {
  const value = storage.getItem(key);
  if (value !== null) return value;
  const legacy = legacyStorageKey(key);
  return legacy ? storage.getItem(legacy) : null;
}

export function removeLegacyStorageItem(
  key: string,
  storage: Storage = localStorage,
): void {
  const legacy = legacyStorageKey(key);
  if (!legacy) return;
  try {
    storage.removeItem(legacy);
  } catch {
    /* Nonessential cleanup when storage is unavailable. */
  }
}

/**
 * Copy all pre-rename `latte-work.*` entries to `continue.*` on startup without
 * overwriting newer values. Old keys are removed only after the new key persists.
 */
export function migrateLegacyStorage(storage: Storage = localStorage): void {
  try {
    const legacyKeys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(LEGACY_PREFIX)) legacyKeys.push(key);
    }
    for (const oldKey of legacyKeys) {
      const nextKey = CURRENT_PREFIX + oldKey.slice(LEGACY_PREFIX.length);
      if (storage.getItem(nextKey) !== null) {
        storage.removeItem(oldKey);
        continue;
      }
      const value = storage.getItem(oldKey);
      if (value === null) continue;
      try {
        storage.setItem(nextKey, value);
        storage.removeItem(oldKey);
      } catch {
        /* Keep the legacy key intact when storage quota is full. */
      }
    }
  } catch {
    /* Storage may be unavailable in restricted contexts. */
  }
}
