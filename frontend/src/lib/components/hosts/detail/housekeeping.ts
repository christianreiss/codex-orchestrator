import { formatBytes } from "#lib/utils/format.ts";
import { engineLabel, type Engine } from "#lib/constants/engines.ts";

export interface HousekeepingRule { enabled: boolean; retention_days: number; max_bytes: number; min_age_days: number }
export interface EffectiveHousekeeping extends HousekeepingRule { source: "fleet" | "host"; override: HousekeepingRule | null; fleet: HousekeepingRule }
export interface HousekeepingReport { observed_at: string; outcome?: string; reason?: string; skipped_since?: string; freed_bytes?: number; deleted?: number }
export interface HostHousekeeping {
  policies: Record<Engine, EffectiveHousekeeping>;
  last_runs?: Partial<Record<Engine, HousekeepingReport | null>>;
}

/** One line that answers "does this host follow the fleet?" without opening the block. */
export function housekeepingSummary(data: HostHousekeeping, shown: readonly Engine[]): string {
  const own = shown.filter((engine) => data.policies[engine]?.source === "host");
  if (own.length === 0) return "All engines inherit the fleet default";
  if (own.length === 1) return `${engineLabel(own[0]!)} overrides the fleet default`;
  return `${own.length} engines override the fleet default`;
}

export function describeRule(p: HousekeepingRule): string {
  if (!p.enabled) return "Off";
  const gib = p.max_bytes / 1024 ** 3;
  return `Keeps ${p.retention_days} days · ${gib >= 1 ? `${+gib.toFixed(2)} GiB` : formatBytes(p.max_bytes)} budget`;
}

/** The host's last report, in plain words; a skip names why and since when. */
export function describeRun(report: HousekeepingReport | null | undefined): { text: string; at: string } | null {
  if (!report) return null;
  const words = (code: string) => code.replaceAll("_", " ");
  if (report.skipped_since) return { text: `Last cleanup skipped${report.reason ? `: ${words(report.reason)}` : ""}`, at: report.observed_at };
  const freed = typeof report.freed_bytes === "number" ? `, freed ${formatBytes(report.freed_bytes)}` : "";
  return { text: `Last cleanup ${report.outcome ? words(report.outcome) : "reported"}${freed}`, at: report.observed_at };
}
