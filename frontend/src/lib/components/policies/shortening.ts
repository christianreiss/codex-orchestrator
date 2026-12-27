/**
 * D-5: a retention change asks first only when it takes something away, and
 * the question carries the count of what goes. These rules say when a draft
 * takes something away and which counts belong to it.
 */

/** 0 turns inactivity pruning off; turning it on (0 -> N) is a shortening too. */
export function inactivityShortens(saved: number, next: number): boolean {
  return next > 0 && (saved === 0 || next < saved);
}

export type HousekeepingRule = { enabled: boolean; retention_days: number; max_bytes: number; min_age_days: number };

/** Housekeeping deletes more when it is turned on or any of its limits shrinks. */
export function housekeepingNarrows(saved: HousekeepingRule, next: HousekeepingRule): boolean {
  if (!next.enabled) return false;
  return !saved.enabled || next.retention_days < saved.retention_days || next.max_bytes < saved.max_bytes || next.min_age_days < saved.min_age_days;
}

export type RetentionPolicy = { audit_days: number; history_hours: number; quota_days: number; plan_days?: number | null; armed: boolean };
export type RetentionFamily = "auditlogs" | "adminaudit" | "quota" | "receipts" | "portal" | "conversations";

/** Which field governs which family (`api/src/services/server-retention/cold.ts`, `ram.ts`). */
const FIELD_FAMILIES: Record<"audit_days" | "quota_days" | "history_hours", RetentionFamily[]> = {
  audit_days: ["auditlogs", "adminaudit"],
  quota_days: ["quota"],
  history_hours: ["portal", "conversations"],
};
/** Families the server deletes only while Automatic deletion is on. */
const ARMED_ONLY: ReadonlySet<RetentionFamily> = new Set(["auditlogs", "adminaudit", "quota", "receipts"]);

/** Families whose period the draft shortens and that a cleanup pass deletes under the saved on/off state. */
export function shortenedFamilies(saved: RetentionPolicy, next: RetentionPolicy): RetentionFamily[] {
  const out: RetentionFamily[] = [];
  for (const field of ["audit_days", "quota_days", "history_hours"] as const) {
    if (next[field] >= saved[field]) continue;
    for (const family of FIELD_FAMILIES[field]) if (saved.armed || !ARMED_ONLY.has(family)) out.push(family);
  }
  return out;
}

/** Families that turning Automatic deletion on starts deleting. */
export const ARMING_FAMILIES: RetentionFamily[] = ["auditlogs", "adminaudit", "quota", "receipts"];

export function eligibleCount(families: readonly RetentionFamily[], preview: Partial<Record<string, { eligible: number }>> | undefined): number {
  return families.reduce((sum, family) => sum + (preview?.[family]?.eligible ?? 0), 0);
}
