import type { Database } from '../../db/client.js';
import type { Keyring } from '../../security/keyring.js';
import { ENGINE_CLAUDE, type Engine } from '../../util/engine.js';
import { wsPublisher } from '../../ws/publisher.js';
import { readClaudeAccountUsage, readClaudeUsageReadState, type ClaudeUsageReadOutcome } from '../claude-usage-read.js';
import { reconcileQuotaExhaustion } from '../quota-exhaustion.js';

/**
 * The quota half of "check an account before the fleet moves onto it"
 * (operator decision 2026-12-29); the login half is `accountProof`.
 *
 * A Claude account nobody works on reports nothing, so its reading can be days
 * old when the policy picks it. The server then reads it once, with the
 * canonical access token only (`claude-usage-read.ts`), and the policy decides
 * again on the fresh figure. Only a planned move asks: an account that stays
 * at rest is not read, so this is no periodic poll. The other engines are
 * polled by the server and need no check here.
 */
export const TARGET_READING_MAX_AGE_MS = 30 * 60_000;
/** How long a move waits for the answer; the read goes on past it and stores its result. */
export const TARGET_READING_WAIT_MS = 5_000;

export type TargetReading =
  /** Fresh enough, or an engine the server polls: nothing was asked. */
  | 'current'
  /** A new reading is stored: decide again. */
  | 'read'
  /** Anthropic refused the access token: the login is no longer proven. */
  | 'rejected'
  /** No answer (or one was asked for a short while ago): the known reading stands. */
  | 'unknown';

const inflight = new WeakMap<object, Map<number, Promise<TargetReading>>>();

const recent = (iso: string | null | undefined, now: number): boolean => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) && now - at < TARGET_READING_MAX_AGE_MS;
};

export function targetReadingNeeded(engine: Engine, fetchedAt: string | null | undefined, now: number): boolean {
  return engine === ENGINE_CLAUDE && !recent(fetchedAt, now);
}

async function read(db: Database, keyring: Keyring, accountId: number): Promise<TargetReading> {
  // Whatever the last read brought, one per TARGET_READING_MAX_AGE_MS is enough.
  if (recent((await readClaudeUsageReadState(db, accountId))?.attempted_at, Date.now())) return 'unknown';
  const result = await readClaudeAccountUsage({ db, keyring }, accountId, { force: true });
  if (result.bankedChanged) wsPublisher.publish('accounts.updated', { engine: ENGINE_CLAUDE, reason: 'banked_resets' });
  if (result.stored) {
    wsPublisher.publish('claude.usage.updated', { fetched_at: result.stored.fetchedAt });
    await reconcileQuotaExhaustion(db, ENGINE_CLAUDE, accountId, {
      short_resets_at: result.stored.fiveHourResetsAt,
      long_resets_at: result.stored.sevenDayResetsAt,
    });
    return 'read';
  }
  return result.outcome === ('rejected' satisfies ClaudeUsageReadOutcome) ? 'rejected' : 'unknown';
}

/** Reads an account with an old reading once; never throws, and never holds a move up longer than TARGET_READING_WAIT_MS. */
export async function checkTargetReading(
  deps: { db: Database; keyring: Keyring },
  engine: Engine,
  account: { id: number; fetched_at: string | null },
): Promise<TargetReading> {
  if (!targetReadingNeeded(engine, account.fetched_at, Date.now())) return 'current';
  const running = inflight.get(deps.db) ?? new Map<number, Promise<TargetReading>>();
  inflight.set(deps.db, running);
  let work = running.get(account.id);
  if (!work) {
    work = read(deps.db, deps.keyring, account.id)
      .catch((error: unknown): TargetReading => {
        console.warn('quota check before an account move failed', error instanceof Error ? error.message : String(error));
        return 'unknown';
      })
      .finally(() => running.delete(account.id));
    running.set(account.id, work);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<TargetReading>((resolve) => {
    timer = setTimeout(() => resolve('unknown'), TARGET_READING_WAIT_MS);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
