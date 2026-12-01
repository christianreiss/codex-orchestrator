import { eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { versions } from '../db/schema.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import type { Engine } from '../util/engine.js';
import { nowIso } from '../util/timestamp.js';
import { appendAuditLog } from './audit-log.js';
import { clearQuotaExhaustion } from './quota-exhaustion.js';
import { SettingsService } from './settings.js';
import { wsPublisher } from '../ws/publisher.js';

/**
 * Off-schedule resets: a provider that gives an account its quota back before
 * the window's stated reset (OpenAI's occasional free reset of every Codex
 * plan, a spent Claude banked reset). Within one account and window the used
 * share never falls before the reset on record, so a reading that falls far
 * below the previous one while that reset is still ahead is a reset, whether
 * the provider moved the reset time with it or kept the old schedule.
 *
 * On detection the account's exhaustion marker ends (it would otherwise hold
 * the account back until the old reset), the pool is re-evaluated by the
 * caller, an audit line is written and one record per account is kept in
 * `versions` (`account_quota_reset_early_<id>`) for the console, Needs you and
 * the push, shown for EARLY_RESET_SHOW_MS.
 */
export const EARLY_RESET_PREFIX = 'account_quota_reset_early_';
export const earlyResetKey = (accountId: number) => `${EARLY_RESET_PREFIX}${accountId}`;
/** How long a detected reset is shown (console, Needs you) and may still be pushed. */
export const EARLY_RESET_SHOW_MS = 24 * 3_600_000;
/** A reading this close to the stated reset is the scheduled reset, not an early one. */
export const EARLY_RESET_SLACK_MS = 5 * 60_000;
/** The previous reading has to show real use, and the drop has to be large. */
export const EARLY_RESET_MIN_BEFORE = 10;
export const EARLY_RESET_MIN_DROP = 10;

export type ResetWindow = 'short' | 'long';
export interface WindowReading {
  used: number | null;
  resetsAt: string | null;
}
export interface UsageReading {
  /** When the provider answered. */
  at: string;
  short: WindowReading;
  long: WindowReading;
}
export interface EarlyReset {
  window: ResetWindow;
  before: number;
  after: number;
  /** The reset the previous reading stated. */
  scheduled_reset_at: string;
  /** The reset the new reading states (null: none, or the same schedule kept). */
  new_reset_at: string | null;
}

const ms = (value: string | null | undefined) => (value ? Date.parse(value) : NaN);

/** Pure: the windows that reset early between two readings of the same account. */
export function detectEarlyResets(prev: UsageReading | null | undefined, next: UsageReading): EarlyReset[] {
  if (!prev) return [];
  const before = ms(prev.at);
  const after = ms(next.at);
  if (!Number.isFinite(before) || !Number.isFinite(after) || after <= before) return [];
  const out: EarlyReset[] = [];
  for (const window of ['short', 'long'] as const) {
    const p = prev[window];
    const n = next[window];
    const scheduled = ms(p.resetsAt);
    if (p.used === null || n.used === null || !Number.isFinite(scheduled)) continue;
    // The previous reading belongs to the window that ends at `scheduled`, and the new one came well before it.
    if (before >= scheduled || after >= scheduled - EARLY_RESET_SLACK_MS) continue;
    if (p.used < EARLY_RESET_MIN_BEFORE || p.used - n.used < EARLY_RESET_MIN_DROP || n.used > p.used / 2) continue;
    const moved = ms(n.resetsAt);
    out.push({
      window,
      before: p.used,
      after: n.used,
      scheduled_reset_at: new Date(scheduled).toISOString(),
      new_reset_at: Number.isFinite(moved) && Math.abs(moved - scheduled) > 60_000 ? new Date(moved).toISOString() : null,
    });
  }
  return out;
}

export interface EarlyResetRecord {
  engine: Engine;
  account_id: number;
  detected_at: string;
  /** The reading that showed it. */
  observed_at: string;
  resets: EarlyReset[];
}

export function parseEarlyReset(raw: string | null | undefined, now = Date.now()): EarlyResetRecord | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as EarlyResetRecord;
    const at = ms(value?.detected_at);
    if (!Number.isFinite(at) || now - at > EARLY_RESET_SHOW_MS || !Array.isArray(value.resets) || !value.resets.length) return null;
    return value;
  } catch {
    return null;
  }
}

export async function readEarlyReset(db: Pick<Database, 'select'>, accountId: number, now = Date.now()): Promise<EarlyResetRecord | null> {
  const owner = ownerRuntimeFor(db);
  if (owner) {
    owner.assertOwner();
    return parseEarlyReset(owner.state.snapshot().setting(earlyResetKey(accountId)), now);
  }
  const [row] = await db.select().from(versions).where(eq(versions.name, earlyResetKey(accountId)));
  return parseEarlyReset(row?.version, now);
}

/**
 * Compares a stored reading with the one before it and records an early reset.
 * Returns the record when one was detected; the caller re-evaluates the pool.
 */
export async function noteEarlyReset(
  db: Database,
  engine: Engine,
  accountId: number,
  prev: UsageReading | null | undefined,
  next: UsageReading,
  now = Date.now(),
): Promise<EarlyResetRecord | null> {
  const resets = detectEarlyResets(prev, next);
  if (!resets.length) return null;
  const record: EarlyResetRecord = { engine, account_id: accountId, detected_at: new Date(now).toISOString(), observed_at: next.at, resets };
  await new SettingsService(db).set(earlyResetKey(accountId), JSON.stringify(record), { publish: false });
  await appendAuditLog(db, {
    hostId: null,
    engine,
    action: 'provider_account.quota_reset_early',
    details: JSON.stringify(record),
    createdAt: nowIso(),
  });
  // The refusal marker would hold the account back until the old reset.
  await clearQuotaExhaustion(db, engine, accountId, 'early_reset', { windows: resets.map((r) => r.window) });
  wsPublisher.publish('accounts.updated', { account_id: accountId, reason: 'early_reset' });
  return record;
}

/** Window words for texts ("5-hour", "weekly"). */
export const earlyResetWindowWords = (window: ResetWindow) => (window === 'short' ? '5-hour' : 'weekly');

/** One sentence, e.g. "Codex account Work: the weekly limit reset early (62 % → 0 %), before its reset in 3 d." */
export function earlyResetText(label: string, record: EarlyResetRecord): string {
  const parts = record.resets.map((r) => `${earlyResetWindowWords(r.window)} limit ${r.before} % → ${r.after} %`);
  return `${label}: ${parts.join(', ')} – reset before its schedule (${record.resets.map((r) => r.scheduled_reset_at).join(', ')}).`;
}
