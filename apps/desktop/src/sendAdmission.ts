export type SendAdmissionState = "ambiguous" | "rejected";

export interface AdmissionHandoff<T> {
  version: 1;
  generation: number;
  sends: T[];
}

export type AdmissionTransfer<T> = T | AdmissionHandoff<T>;

export function admissionHandoff<T>(
  generation: number,
  sends: T[],
): AdmissionHandoff<T> {
  return { version: 1, generation, sends };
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
