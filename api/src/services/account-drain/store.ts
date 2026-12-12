import { eq, inArray } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { logs, providerAccounts, versions } from '../../db/schema.js';
import { mutateOwnerState, ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { persistAuditLog } from '../audit-log.js';
import type { Engine } from '../../util/engine.js';
import { nowIso } from '../../util/timestamp.js';
import { reservePercentOf } from '../account-selection.js';

/**
 * An account drain: the operator asks the pool to load one account up to a
 * weekly target and then hand its sessions back. At most one per account,
 * stored in `versions` as `account_drain_<id>` like the exhaustion marker
 * (`account_quota_exhausted_<id>`); history is the audit log. The rules live
 * in services/account-policy.ts, the lifecycle in services/account-drain.ts.
 */
export const ACCOUNT_DRAIN_PREFIX = 'account_drain_';
export const accountDrainKey = (accountId: number) => `${ACCOUNT_DRAIN_PREFIX}${accountId}`;

/** An ended drain stays on record this long so the console can show the result. */
export const DRAIN_ENDED_KEEP_MS = 24 * 3_600_000;

export type DrainState = 'active' | 'returning' | 'ended';
export type DrainEndReason = 'target_reached' | 'provider_limit' | 'window_reset' | 'account_unusable' | 'stopped' | 'superseded';

export interface StoredDrain {
  account_id: number;
  engine: Engine;
  /** Stop preferring the account once its weekly window reaches this used percent. */
  target_percent: number;
  /**
   * Always true: every drain moves running scopes of other accounts onto its
   * account and back off it at the target, restart-only scopes included
   * (operator decision 2026-11-30). Drains stored before then may say false;
   * `parseDrain` reads every one as true, and the field stays for older readers.
   */
  pull: boolean;
  /**
   * When the drain began: kept across a restart in the same weekly window, so
   * an explicit move away since then stays protected from the pull.
   */
  started_at: string;
  started_by: string | null;
  /**
   * The operator's last start, restart or change. Drain moves of scopes bound
   * before it are the operator's instruction and skip the dwell. Older records
   * have none: `started_at`.
   */
  changed_at: string;
  /** The weekly reset on record at the start: a later one is a new window. */
  long_resets_at: string;
  /** The drain ends (`window_reset`) at the latest here. */
  until: string;
  state: DrainState;
  /** When the drain stopped preferring the account (returning) or ended. */
  ended_at: string | null;
  ended_reason: DrainEndReason | null;
  /**
   * A stop that hands the account's scopes back (`stopDrain`; before
   * 2026-11-30 only of a drain with `pull` or one that was returning): scopes bound before `ended_at` move
   * to the policy's pick, and moves onto the account wait until this time.
   */
  hand_back_until?: string | null;
  /**
   * Overdrive: while the drain is active the account's quota reserve does not
   * count, so the drain may run into it, up to 100 % (`effectiveReserve`). An
   * explicit operator choice per drain; absent: false. The reserve applies
   * again the moment the drain is returning, stopped, superseded or ended.
   */
  overdrive?: boolean;
}

/** Whether a drain suspends its account's quota reserve right now (an active overdrive drain). */
export function reserveSuspended(drain: Pick<StoredDrain, 'state' | 'overdrive'> | null | undefined): boolean {
  return !!drain && drain.state === 'active' && drain.overdrive === true;
}

/**
 * The quota reserve that counts for scoring and limits: the configured one,
 * or 0 while an overdrive drain runs on the account. The one place that
 * decides it; display and the reserve editor keep the configured value.
 */
export function effectiveReserve(configured: unknown, drain: Pick<StoredDrain, 'state' | 'overdrive'> | null | undefined): number {
  return reserveSuspended(drain) ? 0 : reservePercentOf(configured);
}

const REASONS: readonly DrainEndReason[] = ['target_reached', 'provider_limit', 'window_reset', 'account_unusable', 'stopped', 'superseded'];
const ENGINES: readonly Engine[] = ['codex', 'claude', 'grok', 'kimi'];
const iso = (value: unknown) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null);

/** The stored drain, or null for none or an unreadable value. */
export function parseDrain(raw: string | null | undefined, accountId: number): StoredDrain | null {
  if (!raw) return null;
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const target = value.target_percent;
  const started = iso(value.started_at), reset = iso(value.long_resets_at), until = iso(value.until);
  const engine = ENGINES.find((e) => e === value.engine);
  const state = value.state === 'active' || value.state === 'returning' || value.state === 'ended' ? value.state : null;
  if (typeof target !== 'number' || !Number.isFinite(target) || !started || !reset || !until || !engine || !state) return null;
  return {
    account_id: accountId,
    engine,
    target_percent: target,
    // The stored choice is no longer read: every drain pulls (2026-11-30).
    pull: true,
    started_at: started,
    started_by: typeof value.started_by === 'string' ? value.started_by : null,
    changed_at: iso(value.changed_at) ?? started,
    long_resets_at: reset,
    until,
    state,
    ended_at: iso(value.ended_at),
    ended_reason: REASONS.find((r) => r === value.ended_reason) ?? null,
    ...(iso(value.hand_back_until) ? { hand_back_until: iso(value.hand_back_until) } : {}),
    ...(value.overdrive === true ? { overdrive: true } : {}),
  };
}

/** Anything that answers a `versions` key and lists accounts: the owner snapshot. */
interface DrainSource {
  setting(key: string): string | null | undefined;
  accounts: { by(field: 'engine', value: string): Iterable<{ id: number; mergedIntoAccountId?: number | null }> };
}

/** Every stored drain of an engine's accounts, from owner state (any state, ended included). */
export function ownedDrains(state: DrainSource, engine: Engine): StoredDrain[] {
  const out: StoredDrain[] = [];
  for (const account of state.accounts.by('engine', engine)) {
    if (account.mergedIntoAccountId) continue;
    const drain = parseDrain(state.setting(accountDrainKey(account.id)), account.id);
    if (drain) out.push(drain);
  }
  return out.sort((a, b) => a.account_id - b.account_id);
}

export async function readStoredDrains(db: Pick<Database, 'select'>, engine: Engine): Promise<StoredDrain[]> {
  const owner = ownerRuntimeFor(db);
  if (owner) {
    owner.assertOwner();
    return ownedDrains(owner.state.snapshot(), engine);
  }
  const accounts = await db
    .select({ id: providerAccounts.id, merged: providerAccounts.mergedIntoAccountId })
    .from(providerAccounts)
    .where(eq(providerAccounts.engine, engine));
  const ids = accounts.filter((a) => !a.merged).map((a) => a.id);
  if (!ids.length) return [];
  const rows = await db.select().from(versions).where(inArray(versions.name, ids.map(accountDrainKey)));
  return rows
    .map((row) => parseDrain(row.version, Number(row.name.slice(ACCOUNT_DRAIN_PREFIX.length))))
    .filter((d): d is StoredDrain => !!d)
    .sort((a, b) => a.account_id - b.account_id);
}

export async function readStoredDrain(db: Pick<Database, 'select'>, accountId: number): Promise<StoredDrain | null> {
  const owner = ownerRuntimeFor(db);
  if (owner) {
    owner.assertOwner();
    return parseDrain(owner.state.snapshot().setting(accountDrainKey(accountId)), accountId);
  }
  const [row] = await db.select().from(versions).where(eq(versions.name, accountDrainKey(accountId)));
  return parseDrain(row?.version, accountId);
}

/** `effectiveReserve` of one account; reads its drain only when a reserve is configured. */
export async function readEffectiveReserve(db: Pick<Database, 'select'>, accountId: number, configured: unknown): Promise<number> {
  return reservePercentOf(configured) ? effectiveReserve(configured, await readStoredDrain(db, accountId)) : 0;
}

/** Whether any drain key is on record: the policy worker's wake condition. */
export function anyOwnedDrain(settings: { all(): Iterable<{ name: string }> }): boolean {
  for (const row of settings.all()) if (row.name.startsWith(ACCOUNT_DRAIN_PREFIX)) return true;
  return false;
}

const same = (raw: string | null | undefined, accountId: number, expected: StoredDrain | null) =>
  JSON.stringify(parseDrain(raw, accountId)) === JSON.stringify(expected);

/**
 * Writes (or with null removes) one drain and its audit row together. The
 * caller has decided the transition; `expected` is the drain it was decided
 * on, so a concurrent change makes this a no-op (false).
 */
export async function writeDrain(
  db: Database,
  accountId: number,
  expected: StoredDrain | null,
  next: StoredDrain | null,
  audit: Omit<typeof logs.$inferInsert, 'createdAt'> | null,
): Promise<boolean> {
  const key = accountDrainKey(accountId);
  const now = nowIso();
  const value = next ? JSON.stringify(next) : null;
  const owner = ownerRuntimeFor(db);
  if (owner) {
    owner.assertOwner();
    return (await mutateOwnerState(owner, {
      kind: 'provider.account.drain',
      payload: { accountId, state: next?.state ?? null },
      prepare({ snapshot, draft, write }) {
        if (!same(snapshot.setting(key), accountId, expected)) return () => false;
        if (value === null) draft.remove('versions', key);
        else draft.upsert('versions', { name: key, version: value, updatedAt: now });
        write(async (tx) => {
          if (value === null) await tx.delete(versions).where(eq(versions.name, key));
          else await tx.insert(versions).values({ name: key, version: value, updatedAt: now }).onDuplicateKeyUpdate({ set: { version: value, updatedAt: now } });
          if (audit) await persistAuditLog(tx, { ...audit, createdAt: now });
        });
        return () => true;
      },
    })) as boolean;
  }
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(versions).where(eq(versions.name, key)).for('update');
    if (!same(row?.version, accountId, expected)) return false;
    if (value === null) await tx.delete(versions).where(eq(versions.name, key));
    else if (row) await tx.update(versions).set({ version: value, updatedAt: now }).where(eq(versions.name, key));
    else await tx.insert(versions).values({ name: key, version: value, updatedAt: now });
    if (audit) await persistAuditLog(tx, { ...audit, createdAt: now });
    return true;
  });
}

/** One drain write of `mutateEngineDrains`: the account's next value (null removes it) and its audit row. */
export interface DrainWrite {
  accountId: number;
  next: StoredDrain | null;
  audit: Omit<typeof logs.$inferInsert, 'createdAt'> | null;
}

/**
 * Decides and writes changes to several drains of one engine as one step:
 * `decide` sees every stored drain of the engine as it is inside the command
 * (owner) or under a lock on the engine's accounts (no owner), so two
 * concurrent starts cannot both leave a drain active. `decide` may throw to
 * refuse; nothing is written then.
 */
export async function mutateEngineDrains<T>(
  db: Database,
  engine: Engine,
  decide: (drains: StoredDrain[]) => { writes: DrainWrite[]; result: T },
): Promise<T> {
  const now = nowIso();
  const owner = ownerRuntimeFor(db);
  if (owner) {
    owner.assertOwner();
    return (await mutateOwnerState(owner, {
      kind: 'provider.account.drain',
      payload: { engine },
      prepare({ snapshot, draft, write }) {
        const { writes, result } = decide(ownedDrains(snapshot, engine));
        for (const w of writes) {
          const key = accountDrainKey(w.accountId);
          if (w.next === null) draft.remove('versions', key);
          else draft.upsert('versions', { name: key, version: JSON.stringify(w.next), updatedAt: now });
        }
        if (writes.length)
          write(async (tx) => {
            for (const w of writes) {
              const key = accountDrainKey(w.accountId);
              const value = w.next ? JSON.stringify(w.next) : null;
              if (value === null) await tx.delete(versions).where(eq(versions.name, key));
              else await tx.insert(versions).values({ name: key, version: value, updatedAt: now }).onDuplicateKeyUpdate({ set: { version: value, updatedAt: now } });
              if (w.audit) await persistAuditLog(tx, { ...w.audit, createdAt: now });
            }
          });
        return () => result as never;
      },
    })) as T;
  }
  return db.transaction(async (tx) => {
    // The accounts always exist: locking them serializes first-time inserts of drain keys too.
    await tx.select({ id: providerAccounts.id }).from(providerAccounts).where(eq(providerAccounts.engine, engine)).for('update');
    const { writes, result } = decide(await readStoredDrains(tx as unknown as Database, engine));
    for (const w of writes) {
      const key = accountDrainKey(w.accountId);
      const value = w.next ? JSON.stringify(w.next) : null;
      if (value === null) await tx.delete(versions).where(eq(versions.name, key));
      else await tx.insert(versions).values({ name: key, version: value, updatedAt: now }).onDuplicateKeyUpdate({ set: { version: value, updatedAt: now } });
      if (w.audit) await persistAuditLog(tx, { ...w.audit, createdAt: now });
    }
    return result;
  });
}
