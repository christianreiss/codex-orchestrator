import { formatBytes } from "#lib/utils/format.ts";
import { engineLabel, type Engine } from "#lib/constants/engines.ts";

export interface HousekeepingRule { enabled: boolean; retention_days: number; max_bytes: number; min_age_days: number }
export interface EffectiveHousekeeping extends HousekeepingRule { source: "fleet" | "host"; override: HousekeepingRule | null; fleet: HousekeepingRule }
export interface HousekeepingReport { observed_at: string; outcome?: string; reason?: string; skipped_since?: string; freed_bytes?: number; deleted?: number }
export interface HostHousekeeping {
  policies: Record<Engine, EffectiveHousekeeping>;
  last_runs?: Partial<Record<Engine, HousekeepingReport | null>>;
}

const GIB = 1024 ** 3;
/** A rule while it is edited: the size in GiB as typed, and the stored rule it started from. */
export interface CleanupDraft { enabled: boolean; days: number; gib: number; minimum: number; base: HousekeepingRule }
export const draftOf = (rule: HousekeepingRule): CleanupDraft => ({ enabled: rule.enabled, days: rule.retention_days, gib: rule.max_bytes / GIB, minimum: rule.min_age_days, base: rule });
export const ruleOf = (draft: CleanupDraft): HousekeepingRule => ({ enabled: draft.enabled, retention_days: draft.days, max_bytes: Math.round(draft.gib * GIB), min_age_days: draft.minimum });
export const sameRule = (a: HousekeepingRule, b: HousekeepingRule): boolean =>
  a.enabled === b.enabled && a.retention_days === b.retention_days && a.max_bytes === b.max_bytes && a.min_age_days === b.min_age_days;
export const draftChanged = (draft: CleanupDraft | undefined): boolean => draft !== undefined && !sameRule(ruleOf(draft), draft.base);

/** One line that answers "does this host follow the fleet?" without opening the block. */
export function housekeepingSummary(data: HostHousekeeping, shown: readonly Engine[]): string {
  const own = shown.filter((engine) => data.policies[engine]?.source === "host");
  if (own.length === 0) return "Fleet default";
  if (own.length === 1) return `${engineLabel(own[0]!)} has its own rule`;
  return `${own.length} engines have their own rule`;
}

/** The host's last report, in plain words; a skip names why and since when. */
export function describeRun(report: HousekeepingReport | null | undefined): { text: string; at: string } | null {
  if (!report) return null;
  const words = (code: string) => code.replaceAll("_", " ");
  if (report.skipped_since) return { text: `Last cleanup skipped${report.reason ? `: ${words(report.reason)}` : ""}`, at: report.observed_at };
  const freed = typeof report.freed_bytes === "number" ? `, freed ${formatBytes(report.freed_bytes)}` : "";
  return { text: `Last cleanup ${report.outcome ? words(report.outcome) : "reported"}${freed}`, at: report.observed_at };
}
