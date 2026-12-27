/**
 * The Accounts page's verdict sentence and the one line each engine tab carries, so "which engine is
 * in trouble" is answered before a tab is chosen. The words are the Overview's (`quotaParts`) and the
 * pace verdict's (`VERDICTS`). Both are amber at most: red belongs to the row that failed.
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
  /** Sign-ins to repair or to renew, and sessions stuck for want of one. */
  attention: number;
  /** Banked resets the server advises spending, counted as on the Overview. */
  resets?: number;
  nearQuota: boolean;
  /** Every usable account is at its limit (`poolAtLimit`). */
  atLimit?: boolean;
  pooled: boolean;
  pace: PaceCode | null;
  /** Epoch ms of the pool's next reset, or null. */
  nextReset: number | null;
}

export type TabTone = "warning" | "muted";
export interface EngineTabState {
  word: string | null;
  tone: TabTone;
  /** "resets in 2 d 5 h", or null without an upcoming reset. */
  reset: string | null;
}

const PACE_WORD: Record<PaceCode, string> = { room: "Room to spare", on_course: "On course", tight: "Tight", hot: "Too hot", unknown: "Usage unavailable" };

/** "40 min", "8 h 40 min", "1 d 14 h": the words of a compact `Timestamp`, without its "in". */
export function untilCompact(at: number, now: number): string {
  const minutes = Math.max(1, Math.round((at - now) / 60_000));
  const hours = Math.floor(minutes / 60);
  if (minutes < 60) return `${minutes} min`;
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  return hours % 24 ? `${Math.floor(hours / 24)} d ${hours % 24} h` : `${hours / 24} d`;
}

const waits = (pool: PoolFacts): number => pool.attention + (pool.resets ?? 0);

/** One engine tab's second line: what needs you, else whether quota runs out, else the pace word. */
export function engineTabState(pool: PoolFacts, now: number): EngineTabState {
  const reset = pool.nextReset !== null && pool.nextReset > now ? `resets in ${untilCompact(pool.nextReset, now)}` : null;
  if (pool.accounts === 0) return { word: "No accounts", tone: "muted", reset: null };
  if (waits(pool) > 0) return { word: `${waits(pool)} ${waits(pool) === 1 ? "needs" : "need"} you`, tone: "warning", reset };
  // Colour by consequence (quotaWarns): near quota that lasts until the reset is muted words.
  const quota = quotaWords({ verdict: pool.pace, noRoom: pool.nearQuota, atLimit: pool.atLimit, pooled: pool.pooled });
  if (quota) return { word: quota.text, tone: quota.warns ? "warning" : "muted", reset };
  // Too hot runs dry within 24 h or before the next weekly reset: the operator acts (D-17).
  if (pool.pace === "hot") return { word: PACE_WORD.hot, tone: "warning", reset };
  return { word: pool.pace ? PACE_WORD[pool.pace] : null, tone: "muted", reset };
}

export type AccountsRead = { status: "pending" } | { status: "error" } | { status: "denied" } | {
  status: "ok";
  pools: PoolFacts[];
  /** Sessions stopped at a usage limit that wait for a resume. */
  stops?: number;
};

/** What waits on this page: one kind is named, several are counted as things. */
function waitingLead(counts: { signIns: number; resets: number; stops: number }): VerdictPart {
  const kinds: [number, [string, string]][] = [
    [counts.signIns, ["sign-in needs you", "sign-ins need you"]],
    [counts.resets, ["banked reset is worth using", "banked resets are worth using"]],
    [counts.stops, ["stopped session needs you", "stopped sessions need you"]],
  ];
  const present = kinds.filter(([count]) => count > 0);
  return attentionLead({ waiting: present.reduce((sum, [count]) => sum + count, 0), danger: false, failed: [], denied: [], pending: false, noun: present.length === 1 ? present[0]![1] : undefined });
}

export function accountsVerdict(read: AccountsRead): Verdict | null {
  if (read.status === "denied") return null;
  if (read.status === "pending") return { lead: attentionLead({ waiting: 0, danger: false, failed: [], denied: [], pending: true }), parts: [] };
  if (read.status === "error") return { lead: attentionLead({ waiting: 0, danger: false, failed: ["accounts"], denied: [], pending: false }), parts: [] };
  const { pools } = read;
  const total = pools.reduce((sum, pool) => sum + pool.accounts, 0);
  if (total === 0) return { lead: { text: "No accounts yet", tone: "muted" }, parts: [] };
  const lead = waitingLead({
    signIns: pools.reduce((sum, pool) => sum + pool.attention, 0),
    resets: pools.reduce((sum, pool) => sum + (pool.resets ?? 0), 0),
    stops: read.stops ?? 0,
  });
  const parts: VerdictPart[] = quotaParts(pools.map((pool) => ({ label: pool.label, verdict: pool.pace, noRoom: pool.nearQuota, atLimit: pool.atLimit, pooled: pool.pooled, href: `/accounts?engine=${pool.engine}` })));
  const usable = pools.reduce((sum, pool) => sum + pool.usable, 0);
  parts.push({ text: `${usable} of ${plural(total, "account", "accounts")} usable`, tone: "muted" });
  return { lead, parts };
}
