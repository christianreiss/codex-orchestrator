/** The session clean-up rule of one engine, as `/admin/session-housekeeping` serves and stores it. */
import type { Engine } from "../../constants/engines";

export type HousekeepingPolicy = { enabled: boolean; retention_days: number; max_bytes: number; min_age_days: number };
export type HousekeepingEffective = HousekeepingPolicy & { source: "fleet" | "host"; override: HousekeepingPolicy | null; fleet: HousekeepingPolicy };
export type HousekeepingStalled = { host_id: number; fqdn: string; engine: Engine; reason: string | null; skipped_since: string };
export type HousekeepingPolicies = Record<Engine, HousekeepingEffective> & { stalled?: HousekeepingStalled[] };

export const HOUSEKEEPING_KEY = ["settings", "session-housekeeping"];
const GIB = 1024 ** 3;

const days = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;
const gib = (bytes: number) => `${Number((bytes / GIB).toFixed(2))} GiB`;

/** The rule in the words of its row: "After 30 days or 5 GiB". */
export function housekeepingValue(policy: HousekeepingPolicy): string {
  return policy.enabled ? `After ${days(policy.retention_days)} or ${gib(policy.max_bytes)}` : "Never";
}
