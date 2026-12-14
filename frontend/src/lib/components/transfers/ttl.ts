/** A deadline length in the largest whole unit that does not lose it: 259200 → "3 d", 5400 → "90 min". */
export function ttlWords(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "unknown";
  if (seconds % 86400 === 0 && seconds >= 86400) return `${seconds / 86400} d`;
  if (seconds % 3600 === 0 && seconds >= 3600) return `${seconds / 3600} h`;
  if (seconds % 60 === 0 && seconds >= 60) return `${seconds / 60} min`;
  return `${Math.round(seconds)} s`;
}

/** The deadline the fleet actually granted, from when the file was created. */
export function grantedTtlSeconds(row: { created_at: string; expires_at: string }): number | null {
  const seconds = (Date.parse(row.expires_at) - Date.parse(row.created_at)) / 1000;
  return Number.isFinite(seconds) ? Math.round(seconds) : null;
}

/** Why an upload row cannot be downloaded or deleted yet; the status word must match the state. */
export function downloadBlock(status: string): string | undefined {
  if (status === "live") return undefined;
  return status === "uploading" ? "Still uploading; download when it is complete" : `This file is ${status}; its bytes are gone`;
}
export function deleteBlock(status: string): string | undefined {
  if (status === "live") return undefined;
  return status === "uploading" ? "Deleting waits until the upload completes or expires" : `This file is already ${status}`;
}
