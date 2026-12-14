/**
 * The Accounts page's verdict sentence and the state each engine tab carries (Direction B):
 * the tab row is the engine strip, so "which engine is in trouble" is answered before a tab is
 * chosen. The words are the Overview's (`quotaParts`) and the pace verdict's (`VERDICTS`).
 *
 * Pure; `node --test` loads it with the console's extension-less import hook.
 */
import { attentionLead, plural, type Verdict, type VerdictPart } from "../../verdict/verdict";
import { quotaParts, quotaWords } from "../../verdict/quota";

export type PaceCode = "hot" | "tight" | "on_course" | "room" | "unknown";

/** What a tab and the sentence need of one engine's pool (`EnginePool` fits). */
export interface PoolFacts {
  engine: string;
  label: string;
  accounts: number;
  usable: number;
  attention: number;
  nearQuota: boolean;
  /** Every usable account is at its limit (`poolAtLimit`). */
  atLimit?: boolean;
  pooled: boolean;
  pace: PaceCode | null;
  /** Epoch ms of the pool's next reset, or null. */
  nextReset: number | null;
}

export type TabTone = "danger" | "warning" | "muted";
export interface EngineTabState {
  word: string | null;
  tone: TabTone;
  /** "resets in 2d 5h", or null without an upcoming reset. */
  reset: string | null;
}

const PACE_WORD: Record<PaceCode, string> = { room: "Room to spare", on_course: "On course", tight: "Tight", hot: "Too hot", unknown: "Usage unavailable" };

/** "40m", "8h 40m", "1d 14h", "4d": the tab's short form of `untilPrecise`. */
export function untilCompact(at: number, now: number): string {
  const minutes = Math.max(1, Math.round((at - now) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  if (hours < 48) return hours % 24 ? `1d ${hours % 24}h` : "1d";
  return `${Math.round(minutes / 1440)}d`;
}

/** One engine tab's second line: what needs you, else whether quota runs out, else the pace word. */
export function engineTabState(pool: PoolFacts, now: number): EngineTabState {
  const reset = pool.nextReset !== null && pool.nextReset > now ? `resets in ${untilCompact(pool.nextReset, now)}` : null;
  if (pool.accounts === 0) return { word: "No accounts", tone: "muted", reset: null };
  if (pool.attention > 0) return { word: `${pool.attention} ${pool.attention === 1 ? "needs" : "need"} you`, tone: "danger", reset };
  // Colour by consequence (quotaWarns): near quota that lasts until the reset is muted words.
  const quota = quotaWords({ verdict: pool.pace, noRoom: pool.nearQuota, atLimit: pool.atLimit, pooled: pool.pooled });
  if (quota) return { word: quota.text, tone: quota.warns ? "warning" : "muted", reset };
  // Too hot runs dry within 24 h or before the next weekly reset: the operator acts (D-17).
  if (pool.pace === "hot") return { word: PACE_WORD.hot, tone: "warning", reset };
  return { word: pool.pace ? PACE_WORD[pool.pace] : null, tone: "muted", reset };
}

export type AccountsRead = { status: "pending" } | { status: "error" } | { status: "denied" } | { status: "ok"; pools: PoolFacts[] };

export function accountsVerdict(read: AccountsRead): Verdict | null {
  if (read.status === "denied") return null;
  if (read.status === "pending") return { lead: attentionLead({ waiting: 0, danger: false, failed: [], denied: [], pending: true }), parts: [] };
  if (read.status === "error") return { lead: attentionLead({ waiting: 0, danger: false, failed: ["accounts"], denied: [], pending: false }), parts: [] };
  const { pools } = read;
  const total = pools.reduce((sum, pool) => sum + pool.accounts, 0);
  if (total === 0) return { lead: { text: "No accounts yet", tone: "muted" }, parts: [] };
  const waiting = pools.reduce((sum, pool) => sum + pool.attention, 0);
  const lead = attentionLead({ waiting, danger: waiting > 0, failed: [], denied: [], pending: false, noun: ["sign-in needs you", "sign-ins need you"] });
  const parts: VerdictPart[] = quotaParts(pools.map((pool) => ({ label: pool.label, verdict: pool.pace, noRoom: pool.nearQuota, atLimit: pool.atLimit, pooled: pool.pooled, href: `/accounts?engine=${pool.engine}` })));
  const usable = pools.reduce((sum, pool) => sum + pool.usable, 0);
  parts.push({ text: `${usable} of ${plural(total, "account", "accounts")} usable`, tone: "muted" });
  return { lead, parts };
}
