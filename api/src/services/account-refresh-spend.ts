/**
 * The one server path that spends a Claude or Codex refresh token: it lets an
 * idle account be proven live before work moves onto it (contract decision 6,
 * docs/interface-api.md → Account switch safety → Refresh spend).
 *
 * Both providers rotate the refresh token per use and punish reuse (Anthropic
 * revokes the whole family, OpenAI locks reuse out after a short grace), and
 * every host's native CLI holds the same grant. So a spend happens only when
 * nobody could be refreshing the same token, and at most once per token:
 *
 * - spend safety: no live lease on the account (any host), no agent session
 *   bound to it that is there (connected, or heard from within the same window)
 *   on an online host, and no host that fetched the current head
 *   within one lease TTL + detach grace (skipped when the account is needed
 *   now, `demand`). Otherwise `holder_present`.
 * - no gap: a login nobody holds is renewed RENEW_AHEAD_MS before its access
 *   token expires, never first after it (operator rule 2026-12-29).
 * - one spender: the per-account lock serializes spenders (MySQL GET_LOCK, or
 *   the owner queue), a durable intent row fences the base head before the send,
 *   and the refreshed login lands as a pending candidate whose promotion is a
 *   CAS on the base head — a host upload that lands meanwhile wins.
 * - hosts first: before a send, the online hosts that last held a login of this
 *   account are asked for theirs (`askHostsForLogin`); a newer one replaces the
 *   head and nothing is sent.
 * - a refused token (`invalid_grant`) does not fail the login yet. The intent
 *   goes `recovering` for LOGIN_RECOVERY_MS: the token is never sent again,
 *   hosts are asked once more, and any newer login they bring heals the
 *   account. Only when none came does the head become `failed`.
 * - an intent left `refreshing` (owner lost mid-spend) becomes `uncertain` and
 *   its token is never sent again; only a new head (host upload, new login)
 *   lifts the fence.
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { authPayloads, versions } from '../db/schema.js';
import type { Keyring } from '../security/keyring.js';
import { ServiceUnavailableError } from '../http/errors.js';
import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import { ownerPresence } from '../control-plane/presence.js';
import { patchCanonicalPayload } from '../control-plane/streams/canonical-state.js';
import { DETACHED_LEASE_GRACE_MS, isLiveLease, PROVIDER_LEASE_TTL_MS } from '../control-plane/streams/provider-leases.js';
import { wsPublisher } from '../ws/publisher.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, type Engine } from '../util/engine.js';
import { nowIso } from '../util/timestamp.js';
import { appendAuditLog } from './audit-log.js';
import { accountProven } from './account-proof.js';
import { inspectCredential, refreshCredentialExpired } from './auth-generation.js';
import { createCanonicalAuthStoreService } from './canonical-auth-store.js';
import { isFleetEngineEnabled } from './engine-switch.js';
import { hostPresenceViews } from './host-presence.js';
import { makeAccountLock } from './provider-account-lock.js';
import { resolveProviderAccount } from './provider-account-reference.js';
import type { RunnerClient, RunnerRefreshResult } from './runner-client.js';
import { createRunnerValidationService } from './runner-validation.js';
import type { MessagingHost } from './agent-messaging/types.js';
import {
  LOGIN_RECOVERY_MS,
  refreshSpendAttemptFrom,
  refreshSpendAttemptKey,
  refreshSpendIntentFrom,
  refreshSpendIntentKey,
  RENEW_AHEAD_MS,
  RENEWAL_UNAVAILABLE_FAILURES,
  type RefreshSpendAttempt,
  type RefreshSpendIntent,
  type RefreshSpendState,
  type SpendRefreshCode,
} from './account-refresh-record.js';

export { PROVIDER_LEASE_TTL_MS };
// The pure records live in a leaf module (account-renewal.ts reads them without this file's imports).
export {
  LOGIN_RECOVERY_MS,
  refreshSpendAttemptFrom,
  refreshSpendAttemptKey,
  refreshSpendIntentFrom,
  refreshSpendIntentKey,
  RENEW_AHEAD_MS,
  RENEWAL_UNAVAILABLE_FAILURES,
};
export type { RefreshSpendAttempt, RefreshSpendIntent, RefreshSpendState, SpendRefreshCode };
/** A host that fetched the head this recently may still be running on it. */
export const HOLDER_SEEN_WINDOW_MS = PROVIDER_LEASE_TTL_MS + DETACHED_LEASE_GRACE_MS;
/**
 * A captured candidate whose access token lapses within this margin is not probed:
 * the provider's 401 would judge the clock, not the login.
 */
export const CANDIDATE_PROBE_MARGIN_MS = 2 * 60_000;
/** How long asked hosts may upload a newer login before the server sends its own token. */
export const HOST_ANSWER_WAIT_MS = 5_000;
/** How long a second spender waits for the account lock before giving up. */
const LOCK_WAIT_MS = 60_000;
const SPEND_LOCK_PENDING = 'oauth_spend_refresh_pending';
const withRefreshSpendLock = makeAccountLock({ engine: 'oauth_spend', label: 'OAuth' });

export type SpendRefreshResult = { ok: true } | { ok: false; code: SpendRefreshCode; reason: string };
/** Who asked, for the audit trail. Optional: the proof service's hook is `(engine, accountId)`. */
export interface SpendRefreshContext {
  actor?: string | null;
  trigger?: string | null;
  /** The account is needed now (a drain, a switch): a host's recent fetch alone does not hold the login. */
  demand?: boolean;
}
export type SpendRefresh = (engine: Engine, accountId: number, context?: SpendRefreshContext) => Promise<SpendRefreshResult>;

export interface AccountRefreshSpendDeps {
  db: Database;
  keyring: Keyring;
  runner: RunnerClient;
  /** Test seam: how long an asked host may answer before the token is sent (default HOST_ANSWER_WAIT_MS). */
  hostAnswerWaitMs?: number;
}

export type RefreshSpendHolderKind = 'lease' | 'agent_session' | 'host_fetch' | 'expiry_unknown';
export interface RefreshSpendHolder {
  kind: RefreshSpendHolderKind;
  detail: string;
}


const RUNNER_NOT_CONFIGURED = 'auth runner is not configured';
/** How old a repeated attempt record may grow before the same answer is written again. */
const ATTEMPT_REFRESH_MS = 10 * 60_000;

const fail = (code: SpendRefreshCode, reason: string): SpendRefreshResult => ({ ok: false, code, reason });
const FENCED =
  'an earlier refresh of this login has an unknown outcome; its token is never sent again until a host upload or a new login replaces the head';

/**
 * Who might be refreshing the account's current head right now. Empty means a
 * server-side spend cannot race a native refresh of the same token.
 */
export async function findRefreshSpendHolders(
  db: Database,
  engine: Engine,
  accountId: number,
  headPayloadId: number,
  accessExpiresAt: string | null,
  now = Date.now(),
  demand = false,
): Promise<RefreshSpendHolder[]> {
  const holders: RefreshSpendHolder[] = [];
  const expires = accessExpiresAt ? Date.parse(accessExpiresAt) : NaN;
  if (!Number.isFinite(expires)) holders.push({ kind: 'expiry_unknown', detail: 'access token expiry is unknown' });
  const owner = ownerRuntimeFor(db);
  owner.assertOwner();
  const snapshot = owner.state.snapshot();
  const seenSince = now - HOLDER_SEEN_WINDOW_MS;

  const leases = snapshot.table('providerAccountSessions').all().filter((row) => row.accountId === accountId);
  for (const lease of leases) {
    if (isLiveLease(lease, now))
      holders.push({ kind: 'lease', detail: `live ${lease.engine} lease on host ${lease.hostId}` });
  }

  // A session whose process died with its host (a restarted container) never says so and stays
  // un-ended: without a connection and long unheard it holds nothing, or the login would never renew.
  const connected = new Set(ownerPresence(owner).all().map((attachment) => attachment.scope.session_id));
  const sessions = snapshot.table('agentSessions').all().filter((row) => {
    if (row.providerAccountId !== accountId || row.endedAt) return false;
    if (connected.has(row.id)) return true;
    const heard = Date.parse(row.heartbeatAt ?? row.createdAt);
    return !Number.isFinite(heard) || heard > seenSince;
  });
  const hostIds = [...new Set(sessions.map((row) => row.hostId))];
  if (hostIds.length) {
    const hostRows = (
      hostIds.map((id) => snapshot.table('hosts').get(id)).filter((row) => row !== undefined)
    ) as unknown as MessagingHost[];
    const presence = await hostPresenceViews(db, hostRows);
    for (const session of sessions) {
      if (presence.get(session.hostId)?.presence === 'online')
        holders.push({ kind: 'agent_session', detail: `agent session ${session.id} on online host ${session.hostId}` });
    }
  }

  // A launch fetches the login a moment before its lease exists; an account that is needed now does not wait for that.
  const fetched = demand ? [] : snapshot.table('hostAuthStates').all().filter((row) => row.engine === engine && row.payloadId === headPayloadId);
  for (const row of fetched) {
    const seen = Date.parse(row.seenAt);
    if (!Number.isFinite(seen) || seen > seenSince)
      holders.push({ kind: 'host_fetch', detail: `host ${row.hostId} fetched this login at ${row.seenAt}` });
  }
  return holders;
}

/** Record a spend's outcome for the head it was made on (`RefreshSpendAttempt`); written only when it changes. */
export async function recordRefreshSpendAttempt(db: Database, accountId: number, payloadId: number | null, result: SpendRefreshResult, at = nowIso()): Promise<void> {
  if (result.ok || payloadId === null || result.code === 'holder_present' || result.code === 'recovering') return;
  if (result.code === 'runner_unavailable' && result.reason === RUNNER_NOT_CONFIGURED) return;
  const owner = ownerRuntimeFor(db);
  const previous = refreshSpendAttemptFrom(owner.state.snapshot(), accountId);
  const same = previous?.payload_id === payloadId && previous.code === result.code;
  // A repeat is written again once the record is 10 min old (one pre-verification gap), so an
  // answer first recorded before `due_at` (where `unverifiable` may only mean "not yet") is
  // refreshed by the attempts after it; a runner outage is counted up to the threshold.
  const fresh = same && Date.parse(at) - Date.parse(previous.at) < ATTEMPT_REFRESH_MS;
  if (same && fresh && (result.code !== 'runner_unavailable' || previous.attempts >= RENEWAL_UNAVAILABLE_FAILURES)) return;
  const record: RefreshSpendAttempt = { payload_id: payloadId, code: result.code, reason: result.reason.slice(0, 300), at, attempts: same ? previous.attempts + 1 : 1 };
  const row = { name: refreshSpendAttemptKey(accountId), version: JSON.stringify(record), updatedAt: at };
  await mutateOwnerState(owner, {
    kind: 'account.refresh_spend.attempt',
    payload: { account_id: accountId, code: record.code, attempts: record.attempts },
    prepare(ctx) {
      ctx.draft.upsert('versions', row);
      ctx.write((tx) => tx.insert(versions).values(row).onDuplicateKeyUpdate({ set: { version: row.version, updatedAt: row.updatedAt } }));
      return null;
    },
  });
  wsPublisher.publish('accounts.updated', { account_id: accountId });
}

/**
 * Asks the online hosts that last held a login of this account to upload theirs, over the
 * communicator's control connection (`provider.login.wanted` → `auth_changed`, routes/communicator.ts).
 * Returns how many were asked; with `waitMs` it waits that long for a new head. A host that has
 * nothing newer sends nothing.
 */
export async function askHostsForLogin(db: Database, engine: Engine, accountId: number, waitMs = 0): Promise<number> {
  const owner = ownerRuntimeFor(db);
  const snapshot = owner.state.snapshot();
  const base = snapshot.accounts.get(accountId)?.payloadId ?? null;
  const ids = new Set(
    snapshot.table('hostAuthStates').all()
      .filter((row) => row.engine === engine && row.payloadId !== null && snapshot.table('authPayloads').get(row.payloadId)?.accountId === accountId)
      .map((row) => row.hostId),
  );
  const rows = [...ids].map((id) => snapshot.table('hosts').get(id)).filter((row) => row !== undefined) as unknown as MessagingHost[];
  const presence = await hostPresenceViews(db, rows);
  const online = rows.map((row) => row.id).filter((id) => presence.get(id)?.presence === 'online');
  if (!online.length) return 0;
  wsPublisher.publish('provider.login.wanted', { engine, account_id: accountId, host_ids: online });
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && (owner.state.snapshot().accounts.get(accountId)?.payloadId ?? null) === base)
    await new Promise((resolve) => setTimeout(resolve, Math.min(200, Math.max(1, deadline - Date.now()))));
  return online.length;
}

export async function readRefreshSpendIntent(db: Database, accountId: number): Promise<RefreshSpendIntent | null> {
  return refreshSpendIntentFrom(ownerRuntimeFor(db).state.snapshot(), accountId);
}

export async function writeRefreshSpendIntent(db: Database, accountId: number, intent: RefreshSpendIntent): Promise<void> {
  const row = { name: refreshSpendIntentKey(accountId), version: JSON.stringify(intent), updatedAt: intent.updated_at };
  const owner = ownerRuntimeFor(db);
  await mutateOwnerState(owner, {
    kind: 'account.refresh_spend.intent',
    payload: { account_id: accountId, state: intent.state },
    prepare(ctx) {
      ctx.draft.upsert('versions', row);
      ctx.write((tx) => tx.insert(versions).values(row).onDuplicateKeyUpdate({ set: { version: row.version, updatedAt: row.updatedAt } }));
      return null;
    },
  });
  return;
}

/**
 * The proof service's injectable hook. The returned function is exactly
 * `spendRefresh(engine, accountId)`; concurrent calls for one account on this
 * instance share one attempt, and every other caller waits on the account lock
 * and then finds the head already proven (or fenced).
 */
export function createAccountRefreshSpender(deps: AccountRefreshSpendDeps): SpendRefresh {
  const inflight = new Map<string, Promise<SpendRefreshResult>>();
  return (engine, accountId, context = {}) => {
    const key = `${engine}:${accountId}`;
    const running = inflight.get(key);
    if (running) return running;
    // The head this attempt is made on, for the attempt record (read before the spend can move it).
    let base: number | null = null;
    try {
      base = ownerRuntimeFor(deps.db).state.snapshot().accounts.get(accountId)?.payloadId ?? null;
    } catch {
      base = null;
    }
    const attempt = spendRefreshOnce(deps, engine, accountId, context).then(async (result) => {
      await recordRefreshSpendAttempt(deps.db, accountId, base, result).catch(() => undefined);
      return result;
    }).finally(() => {
      if (inflight.get(key) === attempt) inflight.delete(key);
    });
    inflight.set(key, attempt);
    return attempt;
  };
}

async function spendRefreshOnce(
  deps: AccountRefreshSpendDeps,
  engine: Engine,
  accountId: number,
  context: SpendRefreshContext,
): Promise<SpendRefreshResult> {
  if (engine !== ENGINE_CLAUDE && engine !== ENGINE_CODEX)
    return fail('unverifiable', `${engine} logins are refreshed by the central owner, not by a runner spend`);
  const refresh = engine === ENGINE_CLAUDE ? deps.runner.refreshClaude : deps.runner.refreshCodex;
  if (!deps.runner.isConfigured() || !refresh) return fail('runner_unavailable', RUNNER_NOT_CONFIGURED);
  if (!(await isFleetEngineEnabled(deps.db, engine))) return fail('unverifiable', `${engine} is switched off fleet-wide`);
  try {
    return await withRefreshSpendLock(
      deps.db,
      accountId,
      (owner) => spendLocked(deps, owner.db, engine, accountId, context),
      Date.now() + LOCK_WAIT_MS,
    );
  } catch (err) {
    if (err instanceof ServiceUnavailableError && err.code === SPEND_LOCK_PENDING)
      return fail('runner_unavailable', 'another refresh spend of this account is still running');
    return fail('runner_unavailable', `refresh spend failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
  }
}

async function spendLocked(
  deps: AccountRefreshSpendDeps,
  lockDb: Database,
  engine: Engine,
  accountId: number,
  context: SpendRefreshContext,
): Promise<SpendRefreshResult> {
  const { db, keyring, runner } = deps;
  const validation = createRunnerValidationService({ db, keyring });
  const store = createCanonicalAuthStoreService({ db, keyring, runnerValidation: validation, runner });
  const actor = context.actor ?? null;
  const trigger = context.trigger ?? null;

  const account = await resolveProviderAccount(db, accountId, engine);
  if (!account || account.id !== accountId || account.engine !== engine) return fail('unverifiable', 'account not found');
  const head = await validation.resolveCanonicalPayload(engine, accountId);
  const full = validation.validateCanonicalPayload(head);
  if (!head || !full || head.accountId !== accountId) return fail('unverifiable', 'account has no readable canonical login');

  const audit = (action: string, details: Record<string, unknown>) =>
    appendAuditLog(db, {
      hostId: null,
      engine,
      action,
      details: JSON.stringify({ engine, account_id: accountId, actor, trigger, ...details }),
      createdAt: nowIso(),
    });
  const liveCheckFailed = async (code: SpendRefreshCode, reason: string, extra: Record<string, unknown> = {}) => {
    await audit('provider_account.live_check_failed', { code, reason, ...extra });
    wsPublisher.publish('accounts.updated', { account_id: accountId });
  };

  const intent = await readRefreshSpendIntent(lockDb, accountId);
  const write = (next: RefreshSpendIntent) => writeRefreshSpendIntent(lockDb, accountId, { ...next, updated_at: nowIso() });

  async function probeAndPromote(fence: RefreshSpendIntent, candidateId: number, mayRespend = false): Promise<SpendRefreshResult> {
    const candidate = (await db.select().from(authPayloads).where(eq(authPayloads.id, candidateId)))[0];
    const parsed = candidate ? validation.validateCanonicalPayload(candidate) : null;
    if (!candidate || !parsed || candidate.accountId !== accountId || candidate.verificationState !== 'pending') {
      const current = await validation.resolveCanonicalPayload(engine, accountId);
      if (current?.id === candidateId) {
        await write({ ...fence, state: 'done' });
        return { ok: true };
      }
      await write({ ...fence, state: 'uncertain', error_code: 'candidate_missing' });
      await audit('provider_account.refresh_spend', { phase: 'uncertain', attempt_id: fence.attempt_id, error_code: 'candidate_missing' });
      return fail('unverifiable', FENCED);
    }
    const lapses = candidate.accessExpiresAt ? Date.parse(candidate.accessExpiresAt) : NaN;
    if (mayRespend && Number.isFinite(lapses) && lapses <= Date.now() + CANDIDATE_PROBE_MARGIN_MS) {
      // The refreshed access token lapsed while it waited for a conclusive probe (a full
      // account, an unreachable runner). Probing it now draws "access token has expired",
      // which says nothing about the login. Its refresh token is the account's live one
      // and never left the server (a pending candidate is served to no host), so it is
      // spent once under the same fence instead (incident 2026-12-04, account Bay).
      const resend: RefreshSpendIntent = { ...fence, state: 'refreshing' };
      await write(resend);
      await audit('provider_account.refresh_spend', { phase: 'started', attempt_id: fence.attempt_id, base_payload_id: fence.base_payload_id, payload_id: candidateId, reason: 'captured_login_expired' });
      return sendAndCapture(resend, parsed.auth, candidateId);
    }
    const verdict = engine === ENGINE_CLAUDE ? await runner.verifyClaude({ authJson: parsed.auth }) : await runner.verify({ authJson: parsed.auth });
    if (verdict.ok) {
      const promoted = await store.promoteRefreshSpendCandidate(candidateId, head!);
      const current = await validation.resolveCanonicalPayload(engine, accountId);
      if (promoted || current?.id === candidateId) {
        await write({ ...fence, state: 'done', error_code: null });
        await audit('provider_account.refresh_spend', { phase: 'promoted', attempt_id: fence.attempt_id, base_payload_id: fence.base_payload_id, payload_id: candidateId });
        wsPublisher.publish('accounts.updated', { account_id: accountId });
        return { ok: true };
      }
      const reason = 'the login changed while the refreshed one was probed; the newer head wins';
      await write({ ...fence, state: 'superseded', error_code: 'head_moved' });
      await liveCheckFailed('rotated_elsewhere', reason, { attempt_id: fence.attempt_id, payload_id: candidateId });
      return fail('rotated_elsewhere', reason);
    }
    if (verdict.definitive && verdict.reachable) {
      const reason = `refreshed login was rejected by the provider${verdict.reason ? `: ${verdict.reason}` : ''}`.slice(0, 500);
      await patchCanonicalPayload(db, candidateId, { verificationState: 'failed', verificationCheckedAt: nowIso(), verificationReason: reason });
      await store.failRefreshSpendHead({ engine, accountId, digest: fence.base_digest, reason });
      await write({ ...fence, state: 'rejected', error_code: 'probe_rejected' });
      await liveCheckFailed('login_rejected', reason, { attempt_id: fence.attempt_id, payload_id: candidateId });
      return fail('login_rejected', reason);
    }
    // Keep `captured`: the next attempt re-probes this candidate and never re-sends.
    return fail(
      'runner_unavailable',
      `login refreshed and kept; its free probe was inconclusive${verdict.reason ? `: ${verdict.reason}` : ''}`.slice(0, 300),
    );
  }

  // The fence names the base head it was written for. A different head (host
  // upload, new login) is a different token and lifts it.
  if (intent && intent.base_payload_id === head.id) {
    switch (intent.state) {
      case 'refreshing':
        await write({ ...intent, state: 'uncertain', error_code: 'owner_lost_after_send' });
        await audit('provider_account.refresh_spend', { phase: 'uncertain', attempt_id: intent.attempt_id, error_code: 'owner_lost_after_send' });
        return fail('unverifiable', FENCED);
      case 'uncertain':
        return fail('unverifiable', FENCED);
      case 'captured':
        return intent.candidate_payload_id ? probeAndPromote(intent, intent.candidate_payload_id, true) : fail('unverifiable', FENCED);
      case 'recovering': {
        const reason = intent.reason ?? 'provider rejected the refresh token';
        if (Date.parse(intent.recover_until ?? '') > Date.now()) return fail('recovering', `${reason}; waiting for a host that renewed this login`.slice(0, 500));
        // No host brought a living login. The head fails first: a crash in between settles again.
        await store.failRefreshSpendHead({ engine, accountId, digest: intent.base_digest, reason });
        await write({ ...intent, state: 'rejected' });
        await liveCheckFailed('login_rejected', reason, { attempt_id: intent.attempt_id, error_code: intent.error_code });
        return fail('login_rejected', reason);
      }
      case 'rejected':
        return fail('login_rejected', 'the provider rejected this login\'s refresh token');
      case 'rotated':
        return fail('rotated_elsewhere', 'this login\'s refresh token was already used elsewhere');
      case 'done':
      case 'superseded':
        return fail('unverifiable', 'this login\'s refresh token was already spent once');
      case 'idle':
        break;
    }
  }

  if (account.state !== 'enabled') return fail('unverifiable', `account is ${account.state}`);
  if (head.verificationState !== 'verified') return fail('unverifiable', `login is ${head.verificationState}`);
  const identity = inspectCredential(full.auth, engine);
  if (!identity || (identity.kind !== 'claude_oauth' && identity.kind !== 'codex_oauth'))
    return fail('unverifiable', 'login is not a refreshable OAuth subscription login');
  const expires = identity.accessExpiresAt ? Date.parse(identity.accessExpiresAt) : NaN;
  const due = !Number.isFinite(expires) || expires <= Date.now() + RENEW_AHEAD_MS;
  // A second spender lands here after the first promoted: nothing to spend.
  if (
    !due &&
    accountProven({
      state: account.state,
      verificationState: head.verificationState,
      verificationCheckedAt: head.verificationCheckedAt,
      accessExpiresAt: identity.accessExpiresAt,
    })
  )
    return { ok: true };
  if (!identity.refresh) return fail('unverifiable', 'login carries no refresh token');
  if (refreshCredentialExpired(identity)) return fail('unverifiable', 'login refresh token has expired');
  if (!due)
    return fail('unverifiable', 'access token is still valid: a free probe proves it, no refresh is needed');

  const holdersNow = () => findRefreshSpendHolders(db, engine, accountId, head!.id, identity!.accessExpiresAt, Date.now(), context.demand);
  let holders = await holdersNow();
  if (!holders.length && (await askHostsForLogin(db, engine, accountId, deps.hostAnswerWaitMs ?? HOST_ANSWER_WAIT_MS))) {
    if ((await validation.resolveCanonicalPayload(engine, accountId))?.id !== head.id)
      return fail('rotated_elsewhere', 'a host uploaded a newer login when asked; nothing was sent');
    // Somebody may have started work on the account while the hosts were asked.
    holders = await holdersNow();
  }
  if (holders.length) return fail('holder_present', holders.map((holder) => holder.detail).join('; ').slice(0, 500));

  const started = nowIso();
  const fence: RefreshSpendIntent = {
    engine,
    state: 'refreshing',
    attempt_id: randomUUID(),
    base_payload_id: head.id,
    base_digest: head.sha256,
    base_generation: head.generation ?? 0,
    candidate_payload_id: null,
    error_code: null,
    started_at: started,
    updated_at: started,
  };
  await write(fence);
  await audit('provider_account.refresh_spend', { phase: 'started', attempt_id: fence.attempt_id, base_payload_id: head.id });

  return sendAndCapture(fence, full.auth, null);

  /**
   * Send `auth`'s refresh token once under `fence` (already written `refreshing`) and
   * probe the login that comes back. `kept` is a captured candidate whose refresh token
   * is the one sent: a refusal fails it with the base, a provably unsent request keeps
   * it captured, and once a newer candidate exists it is retired.
   */
  async function sendAndCapture(fence: RefreshSpendIntent, auth: Record<string, unknown>, kept: number | null): Promise<SpendRefreshResult> {
    const baseDigest = fence.base_digest;
    let result: RunnerRefreshResult;
    try {
      result = await (engine === ENGINE_CLAUDE ? runner.refreshClaude! : runner.refreshCodex!)({ authJson: auth });
    } catch {
      result = { outcome: 'unavailable', consumed: null, reason: 'runner client failed; outcome unknown' };
    }

    switch (result.outcome) {
      case 'refreshed': {
        if (!result.updated_auth) {
          await write({ ...fence, state: 'uncertain', error_code: 'refreshed_without_replacement' });
          await audit('provider_account.refresh_spend', { phase: 'uncertain', attempt_id: fence.attempt_id, error_code: 'refreshed_without_replacement' });
          return fail('runner_unavailable', 'runner refreshed the login but returned no replacement');
        }
        let candidateId: number;
        try {
          const stored = await store.storeCandidate({
            engine,
            accountId,
            auth: result.updated_auth,
            sourceHostId: null,
            requireLastRefresh: false,
            logAction: 'auth.refresh_spend',
            runnerPending: true,
            runnerFailureReason: 'refresh spend: awaiting a free probe of the refreshed login',
            expectedCanonicalDigest: baseDigest,
            sourceKind: 'runner',
          });
          candidateId = stored.pending_payload_id;
        } catch (err) {
          await write({ ...fence, state: 'uncertain', error_code: 'candidate_store_failed' });
          await audit('provider_account.refresh_spend', { phase: 'uncertain', attempt_id: fence.attempt_id, error_code: 'candidate_store_failed' });
          return fail('runner_unavailable', `refreshed login could not be stored: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
        }
        const candidate = (await db.select().from(authPayloads).where(eq(authPayloads.id, candidateId)))[0];
        if (!candidate || candidate.id === fence.base_payload_id || candidate.verificationState !== 'pending' || candidate.accountId !== accountId) {
          // Store CAS lost: a host upload became the head while the runner refreshed.
          const reason = 'a host uploaded a newer login while the server refreshed; the host upload wins';
          await write({ ...fence, state: 'superseded', error_code: 'head_moved' });
          await liveCheckFailed('rotated_elsewhere', reason, { attempt_id: fence.attempt_id });
          return fail('rotated_elsewhere', reason);
        }
        const captured: RefreshSpendIntent = { ...fence, state: 'captured', candidate_payload_id: candidateId, error_code: null };
        await write(captured);
        // Its refresh token is spent: the older candidate can never become the head.
        if (kept !== null) await patchCanonicalPayload(db, kept, { supersededAt: nowIso() });
        return probeAndPromote(captured, candidateId);
      }
      case 'invalid_grant': {
        const reason = `provider rejected the refresh token: ${result.reason}`.slice(0, 500);
        const until = new Date(Date.now() + LOGIN_RECOVERY_MS).toISOString();
        await write({ ...fence, state: 'recovering', error_code: result.error_code ?? 'invalid_grant', reason, recover_until: until });
        if (kept !== null) await patchCanonicalPayload(db, kept, { verificationState: 'failed', verificationCheckedAt: nowIso(), verificationReason: reason });
        const asked = await askHostsForLogin(db, engine, accountId);
        await audit('provider_account.refresh_spend', { phase: 'recovering', attempt_id: fence.attempt_id, base_payload_id: fence.base_payload_id, error_code: result.error_code ?? null, reason, until, hosts_asked: asked });
        wsPublisher.publish('accounts.updated', { account_id: accountId });
        return fail('recovering', `${reason}; waiting for a host that renewed this login`.slice(0, 500));
      }
      case 'rotated_elsewhere': {
        const reason = `refresh token was already used elsewhere: ${result.reason}`.slice(0, 500);
        await write({ ...fence, state: 'rotated', error_code: result.error_code ?? 'refresh_token_reused' });
        await liveCheckFailed('rotated_elsewhere', reason, { attempt_id: fence.attempt_id, error_code: result.error_code ?? null });
        return fail('rotated_elsewhere', reason);
      }
      case 'unavailable':
      default: {
        if (result.consumed === false) {
          // Provably not consumed: a fresh spend may send again, a kept candidate stays captured.
          await write({ ...fence, state: kept === null ? 'idle' : 'captured', error_code: result.error_code ?? 'not_consumed' });
          await audit('provider_account.refresh_spend', { phase: 'not_sent', attempt_id: fence.attempt_id, reason: result.reason });
          return fail('runner_unavailable', result.reason);
        }
        await write({ ...fence, state: 'uncertain', error_code: result.consumed ? 'spent_without_replacement' : 'outcome_unknown' });
        await audit('provider_account.refresh_spend', { phase: 'uncertain', attempt_id: fence.attempt_id, reason: result.reason });
        return fail('runner_unavailable', `${result.reason}; ${FENCED}`.slice(0, 500));
      }
    }
  }
}
