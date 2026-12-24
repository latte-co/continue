export type SendAdmissionState = "ambiguous" | "rejected";

export interface AdmissionHandoff<T> {
  version: 1;
  generation: number;
  sends: T[];
  /** Interned prompt text referenced by `text_ref` in individual entries. */
  texts?: string[];
}

export type AdmissionTransfer<T> = T | AdmissionHandoff<T>;

export function admissionHandoff<T>(
  generation: number,
  sends: T[],
  texts?: string[],
): AdmissionHandoff<T> {
  return {
    version: 1,
    generation,
    sends,
    ...(texts && texts.length > 0 ? { texts } : {}),
  };
}

export function admissionEntries<T>(
  transfer: AdmissionTransfer<T> | undefined,
): T[] {
  if (!transfer) return [];
  if (
    typeof transfer === "object" &&
    transfer !== null &&
    "version" in transfer &&
    "generation" in transfer &&
    "sends" in transfer &&
    Array.isArray(transfer.sends)
  ) {
    return transfer.sends;
  }
  return [transfer as T];
}

export function shouldTransferAdmission(
  transfer: AdmissionTransfer<unknown>,
): boolean {
  if (admissionEntries(transfer).length > 0) return true;
  return (
    typeof transfer === "object" &&
    transfer !== null &&
    "generation" in transfer &&
    typeof transfer.generation === "number" &&
    transfer.generation > 0
  );
}

export function admissionTexts(
  transfer: AdmissionTransfer<unknown> | undefined,
): Array<string | undefined> {
  if (
    !transfer ||
    typeof transfer !== "object" ||
    !("texts" in transfer) ||
    !Array.isArray(transfer.texts)
  )
    return [];
  return transfer.texts.map((text) =>
    typeof text === "string" ? text : undefined,
  );
}

export function admissionText(
  texts: Array<string | undefined>,
  ref: unknown,
): string | undefined {
  if (
    typeof ref !== "number" ||
    !Number.isInteger(ref) ||
    ref < 0 ||
    ref >= texts.length
  )
    return undefined;
  return texts[ref];
}

export type InternedAdmissionEntry<T> = Omit<
  Extract<T, { text: string }>,
  "text"
> & { text_ref: number };

export function internAdmissionTexts<T extends object>(
  entries: T[],
): {
  entries: Array<T | InternedAdmissionEntry<T>>;
  texts: string[];
} {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    if ("text" in entry && typeof entry.text === "string")
      counts.set(entry.text, (counts.get(entry.text) ?? 0) + 1);
  }
  const indexes = new Map<string, number>();
  const texts: string[] = [];
  const deduped = entries.map((entry) => {
    const text =
      "text" in entry && typeof entry.text === "string"
        ? entry.text
        : undefined;
    if (text === undefined || (counts.get(text) ?? 0) < 2) return entry;
    let ref = indexes.get(text);
    if (ref === undefined) {
      ref = texts.length;
      indexes.set(text, ref);
      texts.push(text);
    }
    const { text: _text, ...withoutText } = entry as T & { text: string };
    return { ...withoutText, text_ref: ref } as InternedAdmissionEntry<T>;
  });
  return { entries: deduped, texts };
}

export function canFinalizeAdmissionHandoff(
  transfer: AdmissionTransfer<unknown> | undefined,
  currentGeneration: number,
  draftIsCurrent: boolean,
): boolean {
  if (!draftIsCurrent) return false;
  if (
    transfer &&
    typeof transfer === "object" &&
    "generation" in transfer &&
    typeof transfer.generation === "number"
  ) {
    return transfer.generation === currentGeneration;
  }
  // Legacy single-request payloads predate attempt generations. Their draft
  // version remains the only ownership fence available.
  return true;
}
