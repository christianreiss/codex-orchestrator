import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import type { Keyring } from '../security/keyring.js';
import { startOwnerWorker, type OwnerWorkObligation } from './owner-worker.js';
import { dependencyRevision } from './schedule-obligations.js';
import { AccountSwitchService } from '../services/account-switch.js';
import { liveSwitchEnginesFrom } from '../services/account-policy.js';
import { requireOwnerRuntime } from '../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import { drainOwnedProviders, isLiveLease, ownedAccountProof, ownedAccountUsable, ownedRefreshState, reapAbandonedProviders } from '../control-plane/streams/provider-leases.js';
import { anyOwnedDrain } from '../services/account-drain/store.js';
import { accountProverFor, type AccountProver } from '../services/account-live-proof.js';
import { ACCESS_PROOF_MARGIN_MS, PROOF_MAX_AGE_MS } from '../services/account-proof.js';
import { loginRecoveryUntil, NATIVE_REFRESH_WINDOW_MS } from '../services/account-refresh-record.js';
import { serverRenewalEngines } from '../services/account-renewal.js';
import { ENGINES, type Engine } from '../util/engine.js';
import { sha256Hex } from '../security/hash.js';

const EVALUATE_EVERY_MS = 60_000;
/** Never sooner than this, however close a pause deadline is. */
const PAUSE_LOOK_AGAIN_MIN_MS = 1_000;
/** A login repair past its end that could not be settled (engine off, runner busy) is tried again this often at most. */
const LOGIN_RECOVERY_LOOK_AGAIN_MS = 15_000;

/** Pre-verification: a proof is renewed once it is this old, well before it lapses at PROOF_MAX_AGE_MS. */
export const PREVERIFY_AFTER_MS = PROOF_MAX_AGE_MS - 10 * 60_000;
/** At most one live check per account in this interval, whatever its outcome. */
export const PREVERIFY_GAP_MS = 10 * 60_000;
/** At most this many live checks per pass. */
export const PREVERIFY_PER_PASS = 3;

/** The tables whose changes the policy reacts to (owner-worker rescan triggers). */
const TABLES = [
  'versions',
  'providerAccounts',
  'providerAccountSessions',
  'claudeUsageSnapshots',
  'chatgptUsageSnapshots',
  'kimiUsageSnapshots',
  'authPayloads',
  'grokAuthRefreshState',
  'kimiAuthRefreshState',
] as const;
/** Tables whose every change re-runs the policy; credential tables count only through `proofRevision`. */
const REVISION_TABLES = TABLES.filter((t) => t !== 'authPayloads' && t !== 'grokAuthRefreshState' && t !== 'kimiAuthRefreshState');

/**
 * What of the credential heads decides the policy: per account its head,
 * verdict, access expiry, Grok/Kimi refresh state and whether it is proven.
 * A verdict that turns `failed`, a `login_required` and a proof that appears
 * or lapses re-run the policy at once; a gateway request that only moves the
 * check time of an already proven head does not.
 */
export function proofRevision(snapshot: OwnerStateSnapshot, now: number): string {
  const rows = snapshot.accounts
    .all()
    .filter((a) => a.state !== 'removed' && !a.mergedIntoAccountId)
    .sort((a, b) => a.id - b.id)
    .map((a) => {
      const payload = a.payloadId ? snapshot.table('authPayloads').get(a.payloadId) : undefined;
      return [a.id, a.state, a.payloadId, payload?.verificationState ?? null, payload?.accessExpiresAt ?? null, ownedRefreshState(snapshot, a), ownedAccountProof(snapshot, a, now).proven];
    });
  return sha256Hex(JSON.stringify(rows));
}

/** Engines with a pool (two or more usable accounts), where moves and launch choices depend on proofs. */
const poolEngines = serverRenewalEngines;

/** The policy worker's obligation (exported for tests). */
export function accountPolicyObligations(snapshot: OwnerStateSnapshot, now: number) {
  // Claude always; another engine once its live switching is on.
  const engines = liveSwitchEnginesFrom((key) => snapshot.setting(key));
  const live = snapshot
    .table('providerAccountSessions')
    .all()
    .some((r) => engines.has(r.engine as never) && r.hostId > 0 && isLiveLease(r, now));
  // A pool keeps the worker running for pre-verification: launches and moves
  // then find a fresh proof even while nothing runs.
  // A login being repaired must be settled at its deadline, pool or not.
  if (!live && !anyOwnedDrain(snapshot.settings) && !poolEngines(snapshot).length && !loginRecoveries(snapshot).length) return [];
  return [{ key: 'account-policy', revision: `${dependencyRevision(snapshot, REVISION_TABLES)}:${proofRevision(snapshot, now)}`, dueAt: 0 }];
}

/**
 * The drain worker's obligation (exported for tests): removing accounts that
 * no lease holds any more are retired (`drainOwnedProviders`). Due at once
 * when an account has no lease left, at the last expiry when only timed
 * leases remain; a connection lease first ends by release or the reaper.
 * Expired timed leases of other accounts are left to the readers, which skip
 * them, and to retention.
 */
export function providerDrainObligations(snapshot: OwnerStateSnapshot, _now: number): OwnerWorkObligation[] {
  const ids: number[] = [];
  let dueAt = Infinity;
  for (const account of snapshot.accounts.all()) {
    if (account.state !== 'removing') continue;
    let last = 0;
    for (const lease of snapshot.table('providerAccountSessions').by('accountId', account.id)) {
      const expires = lease.ownershipMode === 'connection' ? NaN : Date.parse(lease.expiresAt);
      last = Math.max(last, expires);
    }
    // NaN: a connection lease, or a timed one whose expiry cannot be read (never expired).
    if (Number.isNaN(last)) continue;
    ids.push(account.id);
    dueAt = Math.min(dueAt, last);
  }
  return ids.length ? [{ key: 'provider-drain', dueAt, revision: ids.sort((a, b) => a - b).join(',') }] : [];
}

/**
 * Retires removing accounts once their leases are gone, wherever they went:
 * a release or an account update drains at once, this covers a timed lease
 * that ran out, the reaper and owner recovery. Listings never write.
 */
function startProviderDrainWorker(app: FastifyInstance, db: Database): void {
  startOwnerWorker(app, db, {
    name: 'provider-drain',
    tables: ['providerAccounts', 'providerAccountSessions'],
    select: providerDrainObligations,
    async run() {
      await drainOwnedProviders(requireOwnerRuntime(db));
    },
    error: (error) => app.log.warn({ err: error }, 'provider account drain failed'),
  });
}

/** Enabled accounts whose refused login a host may still repair, with the end of that wait. */
export function loginRecoveries(snapshot: OwnerStateSnapshot): { engine: Engine; id: number; until: number }[] {
  return snapshot.accounts.all().flatMap((account) => {
    if (account.mergedIntoAccountId || !ownedAccountUsable(snapshot, account)) return [];
    const until = loginRecoveryUntil(snapshot, account);
    return until === null ? [] : [{ engine: account.engine as Engine, id: account.id, until }];
  });
}

/** Settles every repair whose wait is over: the spend fails the login for good (`recovering` → `rejected`). */
export async function settleLoginRecoveries(snapshot: OwnerStateSnapshot, prover: AccountProver, now: number = Date.now()): Promise<number[]> {
  const due = loginRecoveries(snapshot).filter((r) => r.until <= now);
  await Promise.allSettled(due.map((r) => prover(r.engine, r.id, { reason: 'login_recovery', trigger: 'policy_worker', allowSpend: true, actor: null })));
  return due.map((r) => r.id);
}

/**
 * Pre-verification (decision 4): live-proves usable accounts of every pool
 * whose proof is about to lapse or has lapsed, so a move or launch finds a
 * fresh one. Rate-limited per account (`PREVERIFY_GAP_MS`, failures and
 * inconclusive checks included), at most `PREVERIFY_PER_PASS` per pass, oldest
 * check first. An expired Claude/Codex access token goes through the
 * refresh-spend path (`allowSpend`), which may be absent: then it stays
 * unverifiable, and unproven.
 */
export async function preverifyAccounts(
  snapshot: OwnerStateSnapshot,
  prover: AccountProver,
  attempts: Map<number, number>,
  now: number = Date.now(),
): Promise<number[]> {
  const due: { engine: Engine; id: number; checked: number }[] = [];
  for (const engine of poolEngines(snapshot)) {
    for (const account of snapshot.accounts.by('engine', engine)) {
      if (account.mergedIntoAccountId || !ownedAccountUsable(snapshot, account)) continue;
      // Being repaired: only a host's upload or the deadline ends that (`settleLoginRecoveries`).
      if (loginRecoveryUntil(snapshot, account) !== null) continue;
      if (now - (attempts.get(account.id) ?? -Infinity) < PREVERIFY_GAP_MS) continue;
      const payload = account.payloadId ? snapshot.table('authPayloads').get(account.payloadId) : undefined;
      const checked = payload?.verificationCheckedAt ? Date.parse(payload.verificationCheckedAt) : NaN;
      const expires = payload?.accessExpiresAt ? Date.parse(payload.accessExpiresAt) : NaN;
      const stale = !Number.isFinite(checked) || now - checked >= PREVERIFY_AFTER_MS;
      // Grok/Kimi tokens are renewed by the server on demand; only their check ages.
      const serverRefreshed = engine === 'grok' || engine === 'kimi';
      // From the proof margin until the native refresh window has passed no check can prove a
      // Claude/Codex login: a free probe is too close to expiry, and a refresh spend would find
      // `holder_present`. Picking it then only burned its gap and pushed the renewal past `due_at`
      // (account-renewal.ts), so it waits and is picked right at `due_at`.
      if (!serverRefreshed && Number.isFinite(expires) && now >= expires - ACCESS_PROOF_MARGIN_MS && now < expires + NATIVE_REFRESH_WINDOW_MS) continue;
      const expiring = !serverRefreshed && Number.isFinite(expires) && expires <= now + ACCESS_PROOF_MARGIN_MS + PROOF_MAX_AGE_MS - PREVERIFY_AFTER_MS;
      if (!stale && !expiring) continue;
      due.push({ engine, id: account.id, checked: Number.isFinite(checked) ? checked : -Infinity });
    }
  }
  const picked = due.sort((a, b) => a.checked - b.checked || a.id - b.id).slice(0, PREVERIFY_PER_PASS);
  for (const pick of picked) attempts.set(pick.id, now);
  if (attempts.size > 5000) for (const [id, at] of attempts) if (now - at >= PREVERIFY_GAP_MS) attempts.delete(id);
  await Promise.allSettled(picked.map((pick) => prover(pick.engine, pick.id, { reason: 'preverify', trigger: 'policy_worker', allowSpend: true, actor: null })));
  return picked.map((pick) => pick.id);
}

/**
 * Applies the automatic account distribution policy to running scopes. Usage
 * reports trigger an immediate pass; this worker covers dwell expiry, policy
 * changes and accounts that stop being usable. Every pass first removes the
 * leases of wrappers that are gone, so the policy only moves scopes that live.
 * An account drain (any engine) keeps it running too: its end is latched from
 * the readings even when no session runs. A credential verdict that changes
 * (a head failed, a Grok/Kimi `login_required`, a proof that appears or
 * lapses) runs a pass at once; after it the worker reads the quota of the
 * account new launches turn to and pre-verifies pool accounts.
 */
export function startAccountPolicyWorker(app: FastifyInstance, env: Env, db: Database, keyring: Keyring): void {
  const prover = accountProverFor({ db, keyring, env });
  const switches = new AccountSwitchService(db, keyring, { prover });
  const attempts = new Map<number, number>();
  startProviderDrainWorker(app, db);
  startOwnerWorker(app, db, {
    name: 'account-policy',
    tables: TABLES,
    select: accountPolicyObligations,
    async run() {
      const owner = requireOwnerRuntime(db);
      const engines = liveSwitchEnginesFrom((key) => owner.state.snapshot().setting(key));
      // A wrapper that was killed never released its lease. Until it is gone it
      // pins its scope to the account and counts as a live session here.
      try {
        const reaped = await reapAbandonedProviders(owner, engines);
        if (reaped.length) app.log.info({ leases: reaped.length }, 'abandoned provider leases removed');
      } catch (err) {
        app.log.warn({ err }, 'abandoned provider leases not removed');
      }
      try {
        await settleLoginRecoveries(owner.state.snapshot(), prover);
      } catch (err) {
        app.log.warn({ err }, 'login repair not settled');
      }
      // Engines without live switching return after latching their drains.
      for (const engine of ENGINES) await switches.evaluate(engine);
      try {
        await switches.refreshReadings('claude');
      } catch (err) {
        app.log.warn({ err }, 'account quota check failed');
      }
      // Evaluate first, then prove: a probe's own write wakes the next pass.
      try {
        const proved = await preverifyAccounts(owner.state.snapshot(), prover, attempts);
        if (proved.length) app.log.debug({ accounts: proved }, 'provider accounts pre-verified');
      } catch (err) {
        app.log.warn({ err }, 'provider account pre-verification failed');
      }
      // A pause round ends at its deadline and a waiting switch becomes due
      // for one at a known time: look again then, not a minute later.
      let retryAt = Date.now() + EVALUATE_EVERY_MS;
      for (const engine of engines) {
        const next = switches.pauseNextAt(engine);
        if (next > 0) retryAt = Math.min(retryAt, Math.max(next, Date.now() + PAUSE_LOOK_AGAIN_MIN_MS));
      }
      for (const { until } of loginRecoveries(owner.state.snapshot())) retryAt = Math.min(retryAt, Math.max(until, Date.now() + LOGIN_RECOVERY_LOOK_AGAIN_MS));
      return { retryAt };
    },
    error: (error) => app.log.warn({ err: error }, 'account policy evaluation failed'),
  });
}
