import { isDeepStrictEqual } from 'node:util';
import { isLiveLease } from '../control-plane/streams/provider-lease-rules.js';
import { persistAuditLog } from './audit-log.js';
import { canonicalTransaction, canonicalContext, canonicalState, patchCanonicalPayload } from '../control-plane/streams/canonical-state.js';
import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import { stageUpdate } from '../control-plane/state/rows.js';
import { wsPublisher } from '../ws/publisher.js';
import { and, eq } from 'drizzle-orm';
import {
  authCanonicalHeads,
  providerAccounts,
  authEntries,
  authPayloads,
  hostAuthDigests,
  hostAuthStates,
  hosts as hostsTable,
} from '../db/schema.js';
import type { Database } from '../db/client.js';
import type { Keyring } from '../security/keyring.js';
import { encrypt } from '../security/secret-box.js';
import { ConflictError } from '../http/errors.js';
import { nowIso } from '../util/timestamp.js';
import type { Engine } from '../util/engine.js';
import type { RunnerClient, RunnerVerifyResult } from './runner-client.js';
import type {
  CanonicalPayloadRow,
  NormalizedAuthEntry,
  RunnerValidationService,
} from './runner-validation.js';
import { ENGINE_CLAUDE, ENGINE_GROK, ENGINE_KIMI, ENGINE_HOST_FIELDS } from '../util/engine.js';
import { normalizeGrokAuth, projectGrokAuth } from './grok-auth.js';
import { normalizeKimiAuth, projectKimiAuth, projectKimiRunnerAuth } from './kimi-auth.js';
import { withGrokAccountLock } from './grok-auth-lock.js';
import { withKimiAccountLock } from './kimi-auth-lock.js';
import { ProviderAccountsService } from './provider-accounts.js';
import { createRunnerValidationService } from './runner-validation.js';
import { retentionDeadline } from './auth-generation-retention.js';
import { assertFleetEngineEnabledForAdmin } from './engine-switch.js';
import { createHostRejections, type HostLoginRejectionInput, type HostLoginRejectionOutcome } from './canonical-auth-store/host-rejection.js';
import { createRefreshLedger } from './canonical-auth-store/refresh-ledger.js';
import { createRefreshSpend } from './canonical-auth-store/refresh-spend.js';
import { arbitrate, checkGrokLogin, checkKimiLogin, classifyCandidate, finalHeadCheck, readHistory, type ExistingDecision } from './canonical-auth-store/candidate.js';
import { commitCandidate } from './canonical-auth-store/commit.js';
import { initialPlan, interpretVerdict, restampAfterHead } from './canonical-auth-store/verdict.js';
import { createLaunchVerification } from './canonical-auth-store/launch-verification.js';

export { assertReasonableLastRefresh } from './canonical-auth-store/stamps.js';
export { unverifiableWithoutRefreshSpend } from './canonical-auth-store/credential-rules.js';
export type { HostLoginRejectionInput, HostLoginRejectionOutcome } from './canonical-auth-store/host-rejection.js';

// All route groups and the verification worker construct their own service
// instance. Keep the store coordinator process-wide so those independent
// instances still serialize a shared per-engine refresh-token lineage.
const engineStoreTails = new Map<string, Promise<void>>();

// Subset of Database used by the helpers below, satisfied by both a plain
// Database handle and a transaction handle (MySqlTransaction extends
// MySqlDatabase but lacks the `$client` property, so it isn't directly
// assignable to Database).
type DbLike = Pick<Database, 'insert' | 'update' | 'select' | 'delete'>;

export interface CanonicalAuthStoreDeps {
  db: Database;
  keyring: Keyring;
  runnerValidation: RunnerValidationService;
  runner: RunnerClient;
}

export interface StoreAuthCandidateInput {
  accountId?: number;
  /** Host binding before launch is a hint; active reservations and admin targets are strict. */
  accountHint?: boolean;
  /** Explicit operator enrollment; opaque token changes alone never create another account. */
  enrollAccount?: boolean;
  /**
   * A recognised provider identity that matches no account may enroll a new
   * account implicitly (secure hosts, admin and seed surfaces). Defaults to true.
   */
  autoEnroll?: boolean;
  auth: Record<string, unknown>;
  engine: Engine;
  sourceHostId: number | null;
  requireLastRefresh: boolean;
  logAction: string;
  logDetails?: Record<string, unknown>;
  /** Internal: the runner already produced this payload during re-verification. */
  runnerVerified?: boolean;
  /** Internal: the runner rotated to this payload but its final probe was retryable. */
  runnerPending?: boolean;
  /** Internal: the runner rotated to this payload before definitively rejecting it. */
  runnerFailed?: boolean;
  /** Internal failure detail persisted beside a runner-rejected replacement. */
  runnerFailureReason?: string;
  /** Internal CAS guard for runner-refreshed replacements. */
  expectedCanonicalDigest?: string;
  /** `web_login`: a console sign-in (provider-login.ts), always a new lineage. */
  sourceKind?: 'host' | 'admin' | 'seed' | 'runner' | 'legacy' | 'grok_refresh' | 'kimi_refresh' | 'web_login';
  baseCanonicalGeneration?: number | null;
}

export interface StoreAuthCandidateResult {
  account_id?: number;
  /** Set by the pooled store: this upload created the account. */
  account_created?: boolean;
  account_label?: string;
  status: 'updated' | 'valid' | 'outdated';
  /** Present only when the selected payload has a stored verified verdict. */
  auth?: Record<string, unknown>;
  canonical_last_refresh: string;
  canonical_digest: string;
  verification_state: 'pending' | 'verified' | 'failed' | 'unknown';
  pending_payload_id: number;
  runner_applied: boolean;
  runner_skipped_reason?: string;
  engine: Engine;
  canonical_generation?: number;
  candidate_result?: 'accepted' | 'current' | 'historical_replay' | 'older_internal';
  candidate_rejected_definitive?: boolean;
}

export interface EnsureServedVerificationInput {
  accountId?: number;
  engine: Engine;
  hostId: number | null;
  row: {
    id: number;
    accountId?: number | null;
    verificationState: string;
    verificationCheckedAt: string | null;
    verificationReason?: string | null;
  };
  auth: Record<string, unknown>;
  digest: string;
  lastRefresh: string;
  ttlSeconds: number;
  /** Internal worker override when the exact stored bytes require normalization. */
  forceLive?: boolean;
  /** Reissue a live-verified generation whose body is safe but ledger metadata is not. */
  reissueCanonical?: boolean;
}

/**
 * What the runner actually did, when it was actually called.
 *
 * Absent means no live probe ran on this call — a TTL-cached verdict, a
 * credential that cannot be probed without spending its refresh token, or a
 * head that changed underneath. Callers that report reachability or latency to
 * an operator must say "not probed" in that case rather than inventing a
 * plausible-looking `reachable: false`.
 */
export interface VerificationProbeInfo {
  reachable: boolean;
  definitive: boolean;
  latencyMs?: number;
}

export interface EnsureServedVerificationResult {
  /**
   * verified — token chain proved live (cached within TTL, or freshly probed).
   * failed   — runner reached the provider and the credentials do not work.
   * unknown  — runner not configured or unreachable; caller keeps legacy
   *            offline/cached behaviour and must NOT treat this as proof.
   */
  state: 'verified' | 'failed' | 'unknown';
  auth: Record<string, unknown>;
  digest: string;
  lastRefresh: string;
  refreshed: boolean;
  reason?: string;
  probe?: VerificationProbeInfo;
}

export interface CanonicalAuthStoreService {
  storeCandidate(input: StoreAuthCandidateInput): Promise<StoreAuthCandidateResult>;
  servedVerificationSnapshot(input: EnsureServedVerificationInput): EnsureServedVerificationResult;
  ensureServedVerification(input: EnsureServedVerificationInput): Promise<EnsureServedVerificationResult>;
  /** Internal owner-only ledger operations; no provider calls before the candidate is durable. */
  recordGrokRefreshCandidate(auth: Record<string, unknown>, base: CanonicalPayloadRow): Promise<CanonicalPayloadRow>;
  recordKimiRefreshCandidate(auth: Record<string, unknown>, base: CanonicalPayloadRow): Promise<CanonicalPayloadRow>;
  promoteGrokRefreshCandidate(payloadId: number, base: CanonicalPayloadRow): Promise<boolean>;
  promoteKimiRefreshCandidate(payloadId: number, base: CanonicalPayloadRow): Promise<boolean>;
  /**
   * A host reports that Claude Code could not refresh the exact canonical it
   * installed. Fails that account head only while it is still the verified
   * head with that digest and an access token the refresh was due for.
   */
  recordHostLoginRejection(input: HostLoginRejectionInput): Promise<HostLoginRejectionOutcome>;
  /**
   * Refresh spend (account-refresh-spend.ts): promote a runner-refreshed
   * Claude/Codex candidate stored pending, only while `base` is still the
   * account head. False when a host upload (or anything else) moved it.
   */
  promoteRefreshSpendCandidate(payloadId: number, base: CanonicalPayloadRow): Promise<boolean>;
  /**
   * Refresh spend: the provider definitively rejected the head's refresh
   * token. Fails the head only while it is still the verified head with that
   * digest; false when it moved on or was not verified.
   */
  failRefreshSpendHead(input: { engine: Engine; accountId: number; digest: string; reason: string }): Promise<boolean>;
}

export function createCanonicalAuthStoreService(deps: CanonicalAuthStoreDeps, ownerAccountId?: number, ownerSourceHostId?: number): CanonicalAuthStoreService {
  const { db, keyring, runnerValidation, runner } = deps;

  async function persistLegacyEntries(
    txDb: DbLike, payloadId: number, entries: NormalizedAuthEntry[],
    canonical: Record<string, unknown>, engine: Engine, now: string,
  ): Promise<void> {
    // Older layouts may carry information that normalizing the stored body cannot reproduce.
    // Keep only those entries. The encrypted canonical and its audit are committed in full.
    const decoded = runnerValidation.normalizeAuthEntries(canonical, engine);
    const byTarget = new Map(decoded.map(entry => [entry.target, entry]));
    const legacy = entries.filter(entry => !isDeepStrictEqual(entry, byTarget.get(entry.target)));
    if (legacy.length) await txDb.insert(authEntries).values(legacy.map(e => ({
      payloadId, target: e.target, token: encrypt(e.token, keyring), tokenType: e.tokenType ?? undefined,
      organization: e.organization ?? undefined, project: e.project ?? undefined,
      apiBase: e.apiBase ?? undefined, meta: e.meta ?? undefined, createdAt: now,
    })));
  }

  async function storeCandidate(input: StoreAuthCandidateInput): Promise<StoreAuthCandidateResult> {
    // The one chokepoint every credential write passes (host, admin, seed,
    // bootstrap). A switched-off engine accepts no new canonical auth.
    await assertFleetEngineEnabledForAdmin(db, input.engine);
    if (input.engine === ENGINE_GROK && ownerAccountId === undefined) {
      const auth = normalizeGrokAuth(input.auth, true);
      const account = await new ProviderAccountsService(db, keyring).resolveCandidate(auth, ENGINE_GROK, input.accountId, input.sourceHostId, input.accountHint, input.enrollAccount);
      return withGrokAccountLock(db, account.id, async owner => {
        const validation = createRunnerValidationService({ db: owner.db, keyring });
        const store = createCanonicalAuthStoreService({ ...deps, db: owner.db, runnerValidation: validation }, account.id, input.sourceHostId ?? undefined);
        return store.storeCandidate({ ...input, accountId: account.id, auth });
      }, Date.now() + 30_000);
    }
    if (input.engine === ENGINE_KIMI && ownerAccountId === undefined) {
      const auth = normalizeKimiAuth(input.auth, true);
      const account = await new ProviderAccountsService(db, keyring).resolveCandidate(auth, ENGINE_KIMI, input.accountId, input.sourceHostId, input.accountHint, input.enrollAccount);
      return withKimiAccountLock(db, account.id, async owner => {
        const validation = createRunnerValidationService({ db: owner.db, keyring });
        const store = createCanonicalAuthStoreService({ ...deps, db: owner.db, runnerValidation: validation }, account.id, input.sourceHostId ?? undefined);
        return store.storeCandidate({ ...input, accountId: account.id, auth });
      }, Date.now() + 30_000);
    }
    return withEngineStoreLock(`${input.engine}:${input.accountId ?? 'legacy'}`, () => storeCandidateLocked(input));
  }

  async function storeCandidateLocked(input: StoreAuthCandidateInput): Promise<StoreAuthCandidateResult> {
    if (input.engine === ENGINE_GROK) input = await checkGrokLogin(input, db, runnerValidation, ownerAccountId);
    if (input.engine === ENGINE_KIMI) input = await checkKimiLogin(input, db, runnerValidation, ownerAccountId);
    const { engine, accountId } = input;
    const candidate = classifyCandidate(input, runnerValidation);
    const history = await readHistory(input, candidate, db, keyring, runnerValidation);
    const { currentRow, current } = history;
    const decision = arbitrate(input, candidate, history, runner.isConfigured());
    if (decision.kind === 'existing') return answerExisting(input, decision);

    let plan = initialPlan(input, candidate);
    if (runner.isConfigured() && !input.runnerVerified && !input.runnerPending && !input.runnerFailed) {
      const { canonical } = candidate;
      const verdict =
        engine === ENGINE_CLAUDE
          ? await runner.verifyClaude({ authJson: canonical })
          : engine === ENGINE_GROK ? await (runner.verifyGrok?.({ authJson: projectGrokAuth(canonical) }) ?? Promise.resolve<RunnerVerifyResult>({ ok: false, status: 'unconfigured', reachable: false }))
          : engine === ENGINE_KIMI ? await (runner.verifyKimi?.({ authJson: projectKimiRunnerAuth(canonical) }) ?? Promise.resolve<RunnerVerifyResult>({ ok: false, status: 'unconfigured', reachable: false }))
          : await runner.verify({ authJson: canonical });
      plan = interpretVerdict(verdict, plan, { engine, candidate, runnerValidation, currentRow, currentIdentity: history.currentIdentity, candidateIdentity: history.candidateIdentity });
    }
    plan = restampAfterHead(plan, { engine, lastRefresh: candidate.lastRefresh, current, mustAdvanceSelectedStamp: decision.mustAdvanceSelectedStamp, runnerRefreshOfCurrent: decision.runnerRefreshOfCurrent, runnerValidation });

    const lastRefreshToStore = String(plan.canonical.last_refresh ?? candidate.lastRefresh);
    // Re-read after the potentially slow runner call. This is the CAS check
    // that prevents an in-flight stale probe from overwriting a newer store.
    const latestRow = await runnerValidation.resolveCanonicalPayload(engine, accountId);
    const latest = runnerValidation.validateCanonicalPayload(latestRow);
    const moved = finalHeadCheck(currentRow, latestRow, latest, plan.digest, lastRefreshToStore);
    if (moved) return answerExisting(input, moved);

    return commitCandidate(
      { db, keyring, lockAccount, readHeads, writeHead, persistLegacyEntries, recordHostCanonical, writeStoreLog },
      { input, plan, currentRow, latestRow, lastRefreshToStore },
    );
  }

  function answerExisting(input: StoreAuthCandidateInput, decision: ExistingDecision): Promise<StoreAuthCandidateResult> {
    return returnExisting(input, decision.row.id, decision.row.verificationState, decision.canonical, decision.status, decision.options);
  }

  async function returnExisting(
    input: StoreAuthCandidateInput,
    payloadId: number,
    rawState: string,
    canonical: { auth: Record<string, unknown>; digest: string; last_refresh: string },
    status: 'valid' | 'outdated',
    options: {
      generation?: number;
      candidateResult?: StoreAuthCandidateResult['candidate_result'];
      definitive?: boolean;
    } = {},
  ): Promise<StoreAuthCandidateResult> {
    const now = nowIso();
    const verificationState = normalizeVerificationState(rawState);
    const rows = await db.select().from(authPayloads).where(eq(authPayloads.id, payloadId));
    const storedRow = rows[0];
    const safeAuth =
      verificationState === 'verified' && storedRow
        ? runnerValidation.canonicalAuthFromPayload(storedRow as CanonicalPayloadRow)
        : null;
    const distributable = safeAuth !== null;
    const responseVerificationState =
      verificationState === 'verified' && !distributable ? 'unknown' : verificationState;
    const responseStatus = distributable ? status : 'outdated';
    const responseCandidateResult = distributable ? options.candidateResult : undefined;
    const generation = options.generation ?? storedRow?.generation ?? undefined;
    await canonicalTransaction(db, 'auth.canonical.write', async (tx) => {
      if(canonicalContext()){await lockAccount(input.engine,input.accountId,input.sourceHostId);if(distributable&&(await readHeads(input.engine,input.accountId))[0]?.payloadId!==payloadId)throw new ConflictError('Canonical changed before response','canonical_generation_conflict');}

      if (distributable && input.sourceHostId !== null) {
        await recordHostCanonical(
          tx,
          input.sourceHostId,
          payloadId,
          canonical.digest,
          canonical.last_refresh,
          input.engine,
          now,
        );
      }
      await writeStoreLog(
        tx,
        input,
        responseStatus,
        canonical.digest,
        now,
        false,
        undefined,
        responseCandidateResult,
      );
    });
    return {
      status: responseStatus,
      ...(distributable ? { auth: safeAuth } : {}),
      canonical_last_refresh: canonical.last_refresh,
      canonical_digest: canonical.digest,
      verification_state: responseVerificationState,
      pending_payload_id: payloadId,
      runner_applied: false,
      engine: input.engine,
      account_id: input.accountId,
      ...(generation !== undefined ? { canonical_generation: generation } : {}),
      ...(responseCandidateResult ? { candidate_result: responseCandidateResult } : {}),
      ...(options.definitive && distributable ? { candidate_rejected_definitive: true } : {}),
    };
  }

  async function withEngineStoreLock<T>(engine: string, fn: () => Promise<T>): Promise<T> {
    const previous = engineStoreTails.get(engine) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => gate);
    engineStoreTails.set(engine, tail);
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (engineStoreTails.get(engine) === tail) engineStoreTails.delete(engine);
    }
  }

  async function recordHostCanonical(
    tx: DbLike,
    hostId: number,
    payloadId: number,
    digest: string,
    lastRefresh: string,
    engine: Engine,
    now: string,
  ): Promise<void> {
    const c = canonicalContext();
    if (c) {
      const previous = c.draft.table('hostAuthDigests').by('hostId', hostId)
        .find(row => row.engine === engine && row.digest === digest);
      if (!previous) {
        const value = { hostId, engine, digest, lastSeen: now, createdAt: now };
        const [result] = await tx.insert(hostAuthDigests).values(value);
        c.draft.upsert('hostAuthDigests', { ...value, id: Number(result.insertId) });
      } else if (previous.lastSeen < now) {
        await tx.update(hostAuthDigests).set({ lastSeen: now }).where(eq(hostAuthDigests.id, previous.id));
        c.draft.upsert('hostAuthDigests', { ...previous, lastSeen: now });
      }
      await touchHostAuthState(tx, hostId, payloadId, digest, engine);
      await touchHostAuthFields(tx, hostId, lastRefresh, digest, engine);
      return;
    }
    await tx
      .insert(hostAuthDigests)
      .values({ hostId, digest, lastSeen: now, createdAt: now, engine })
      .onDuplicateKeyUpdate({ set: { lastSeen: now } });
    await touchHostAuthState(tx, hostId, payloadId, digest, engine);
    await touchHostAuthFields(tx, hostId, lastRefresh, digest, engine);
  }

  async function writeStoreLog(
    tx: DbLike,
    input: StoreAuthCandidateInput,
    status: StoreAuthCandidateResult['status'],
    digest: string,
    now: string,
    runnerApplied: boolean,
    runnerSkippedReason?: string,
    candidateResult?: StoreAuthCandidateResult['candidate_result'],
  ): Promise<void> {
    await persistAuditLog(tx, {
      hostId: input.sourceHostId,
      action: input.logAction,
      details: JSON.stringify({
        status,
        engine: input.engine,
        ...(input.accountId !== undefined ? { account_id: input.accountId } : {}),
        digest,
        runner_applied: runnerApplied,
        source_kind: input.sourceKind ?? (input.sourceHostId === null ? 'legacy' : 'host'),
        ...(input.baseCanonicalGeneration !== undefined && input.baseCanonicalGeneration !== null
          ? { base_canonical_generation: input.baseCanonicalGeneration }
          : {}),
        ...(candidateResult ? { candidate_result: candidateResult } : {}),
        ...(runnerSkippedReason ? { runner_skipped_reason: runnerSkippedReason } : {}),
        ...(input.logDetails ?? {}),
      }),
      createdAt: now,
    });
  }

  async function ensureServedVerification(
    input: EnsureServedVerificationInput,
  ): Promise<EnsureServedVerificationResult> {
    if (input.engine === ENGINE_GROK && ownerAccountId === undefined) {
      const payload = (await db.select().from(authPayloads).where(eq(authPayloads.id, input.row.id)))[0];
      if (!payload?.accountId) return { state: 'unknown', auth: projectGrokAuth(input.auth), digest: input.digest, lastRefresh: input.lastRefresh, refreshed: false };
      return withGrokAccountLock(db, payload.accountId, async owner => {
        const validation = createRunnerValidationService({ db: owner.db, keyring });
        return createCanonicalAuthStoreService({ ...deps, db: owner.db, runnerValidation: validation }, payload.accountId!).ensureServedVerification(input);
      }, Date.now() + 30_000);
    }
    if (input.engine === ENGINE_KIMI && ownerAccountId === undefined) {
      const payload = (await db.select().from(authPayloads).where(eq(authPayloads.id, input.row.id)))[0];
      if (!payload?.accountId) return { state: 'unknown', auth: projectKimiAuth(input.auth), digest: input.digest, lastRefresh: input.lastRefresh, refreshed: false };
      return withKimiAccountLock(db, payload.accountId, async owner => {
        const validation = createRunnerValidationService({ db: owner.db, keyring });
        return createCanonicalAuthStoreService({ ...deps, db: owner.db, runnerValidation: validation }, payload.accountId!).ensureServedVerification(input);
      }, Date.now() + 30_000);
    }
    return launch.ensureServedVerification(input);
  }

  async function promotePendingQuarantine(
    payloadId: number,
    engine: Engine,
    expectedHead: Awaited<ReturnType<RunnerValidationService['resolveCanonicalPayload']>>,
    now: string,
    accountId?: number,
  ): Promise<boolean> {
    let promoted = false;
    let promotedGeneration = 0;
    await canonicalTransaction(db, 'auth.canonical.write', async (tx) => {
      await lockAccount(engine, accountId);
      const pending = canonicalState(db).table('authPayloads').get(payloadId);
      if (!pending || pending.engine !== engine || pending.verificationState !== 'pending') return;

      const heads = await readHeads(engine, accountId);
      const head = heads[0];
      if (
        head &&
        (!expectedHead ||
          head.payloadId !== expectedHead.id ||
          head.generation !== (expectedHead.generation ?? head.generation))
      ) {
        return;
      }

      if (expectedHead && expectedHead.id !== payloadId) {
        await patchCanonicalPayload(tx, expectedHead.id, { supersededAt: now, purgeAfter: retentionDeadline(now) });
      }
      await patchCanonicalPayload(tx, payloadId, {
          verificationState: 'verified',
          verificationCheckedAt: now,
          verificationReason: null,
          supersededAt: null,
          purgeAfter: null,
        });

      const generation = pending.generation ?? Math.max(expectedHead?.generation ?? 0, 0) + 1;
      await writeHead(tx, engine, accountId, payloadId, generation, now);
      promoted = true;
      promotedGeneration = generation;
    });
    if (promoted) wsPublisher.publish('auth.canonical', { engine, account_id: accountId ?? null, generation: promotedGeneration });
    return promoted;
  }

  async function lockAccount(engine: Engine, accountId?: number, sourceHostId: number | null | undefined = ownerSourceHostId) {
    if (accountId === undefined) return;
    const owned=canonicalState(db);
    const account=owned.table('providerAccounts').get(accountId);
    if(!account||account.engine!==engine||account.state==='removed'||account.mergedIntoAccountId)throw new ConflictError('Account is retired','account_removed');
    if(account.state==='removing'&&!owned.table('providerAccountSessions').all().some(lease=>lease.accountId===accountId&&lease.hostId===sourceHostId&&isLiveLease(lease)))throw new ConflictError('Account is retired','account_removed');
    return;
  }

  async function readHeads(engine: Engine, accountId?: number) {
    const owned=canonicalState(db);
    const row=accountId===undefined?owned.table('authCanonicalHeads').get(engine):owned.table('providerAccounts').get(accountId);return row&&row.engine===engine&&row.payloadId!=null?[{payloadId:row.payloadId,generation:row.generation??0}]:[];
  }

  async function writeHead(
    tx: DbLike,
    engine: Engine,
    accountId: number | undefined,
    payloadId: number,
    generation: number,
    now: string,
  ) {
    const c=canonicalContext();
    if(c){
      if(accountId!==undefined){const account=c.draft.table('providerAccounts').get(accountId);if(!account)throw new ConflictError('Account removed','account_removed');const patch={payloadId,generation,updatedAt:now};await tx.update(providerAccounts).set(patch).where(eq(providerAccounts.id,accountId));c.draft.upsert('providerAccounts',{...account,...patch});}
      const head=c.draft.table('authCanonicalHeads').get(engine);
      if(accountId!==undefined&&head&&c.draft.table('authPayloads').get(head.payloadId)?.accountId!==accountId)return;
      const value={engine,payloadId,generation,updatedAt:now};
      await tx.insert(authCanonicalHeads).values(value).onDuplicateKeyUpdate({set:{payloadId,generation,updatedAt:now}});c.draft.upsert('authCanonicalHeads',value);return;
    }
    if (accountId !== undefined) {
      await tx
        .update(providerAccounts)
        .set({ payloadId, generation, updatedAt: now })
        .where(and(eq(providerAccounts.id, accountId), eq(providerAccounts.engine, engine)));
      const heads = await tx.select().from(authCanonicalHeads).where(eq(authCanonicalHeads.engine, engine));
      if (heads[0]) {
        const rows = await tx.select().from(authPayloads).where(eq(authPayloads.id, heads[0].payloadId));
        if (rows[0]?.accountId !== accountId) return;
      }
    }
    const existing = await tx.select().from(authCanonicalHeads).where(eq(authCanonicalHeads.engine, engine));
    if (existing.length) {
      await tx.update(authCanonicalHeads).set({ payloadId, generation, updatedAt: now }).where(eq(authCanonicalHeads.engine, engine));
    } else {
      await tx.insert(authCanonicalHeads).values({ engine, payloadId, generation, updatedAt: now });
    }
  }

  const ledger = createRefreshLedger({ db, keyring, runnerValidation, ownerAccountId, lockAccount, readHeads, persistLegacyEntries, promotePendingQuarantine });
  const { recordHostLoginRejection } = createHostRejections({ db, keyring, runnerValidation, withEngineStoreLock });
  const spend = createRefreshSpend({ db, runnerValidation, withEngineStoreLock, promotePendingQuarantine });
  const launch = createLaunchVerification({ db, runner, runnerValidation, withEngineStoreLock, storeCandidateLocked, promotePendingQuarantine });
  return {
    storeCandidate,
    servedVerificationSnapshot: launch.servedVerificationSnapshot,
    ensureServedVerification,
    recordGrokRefreshCandidate: ledger.recordGrokRefreshCandidate,
    promoteGrokRefreshCandidate: ledger.promoteGrokRefreshCandidate,
    recordKimiRefreshCandidate: ledger.recordKimiRefreshCandidate,
    promoteKimiRefreshCandidate: ledger.promoteKimiRefreshCandidate,
    recordHostLoginRejection,
    promoteRefreshSpendCandidate: spend.promoteRefreshSpendCandidate,
    failRefreshSpendHead: spend.failRefreshSpendHead,
  };
}

export async function touchHostAuthFields(
  db: DbLike,
  hostId: number,
  lastRefresh: string,
  digest: string,
  engine: Engine,
): Promise<void> {
  const now = nowIso();
  const patch={ [ENGINE_HOST_FIELDS[engine].lastRefresh]:lastRefresh,[ENGINE_HOST_FIELDS[engine].authDigest]:digest,updatedAt:now };
  const c=canonicalContext(), owner=ownerRuntimeFor(db);
  owner.assertOwner();
  const previous = c?.draft.table('hosts').get(hostId) ?? owner.state.snapshot().hosts.get(hostId);
  const fields = ENGINE_HOST_FIELDS[engine];
  if (previous?.[fields.lastRefresh] === lastRefresh && previous[fields.authDigest] === digest) return;
  if(c){const host=c.draft.table('hosts').get(hostId);if(!host)throw new ConflictError('Host removed');await db.update(hostsTable).set(patch).where(eq(hostsTable.id,hostId));c.draft.upsert('hosts',{...host,...patch});return;}
  await mutateOwnerState(owner,{kind:'auth.host.canonical-fields',payload:{hostId,engine,digest,lastRefresh},prepare(c){const current=c.draft.table('hosts').get(hostId);if(current?.[fields.lastRefresh]===lastRefresh&&current[fields.authDigest]===digest)return null;stageUpdate(c,'hosts',hostId,patch);return null;}});return;
}

export async function touchHostAuthState(
  db: DbLike,
  hostId: number,
  payloadId: number,
  digest: string,
  engine: Engine,
): Promise<void> {
  const now = nowIso();
  const value={hostId,payloadId,seenDigest:digest,seenAt:now,engine};
  const c=canonicalContext(),owner=ownerRuntimeFor(db);
  owner.assertOwner();
  const previous = c?.draft.table('hostAuthStates').get([hostId, engine]) ?? owner.state.snapshot().table('hostAuthStates').get([hostId, engine]);
  if (previous?.payloadId === payloadId && previous.seenDigest === digest) return;
  if(c){await db.insert(hostAuthStates).values(value).onDuplicateKeyUpdate({set:{payloadId,seenDigest:digest,seenAt:now}});c.draft.upsert('hostAuthStates',value);return;}
  await mutateOwnerState(owner,{kind:'auth.host.canonical-state',payload:{hostId,payloadId,digest,engine},prepare(c){const current=c.draft.table('hostAuthStates').get([hostId,engine]);if(current?.payloadId===payloadId&&current.seenDigest===digest)return null;c.draft.upsert('hostAuthStates',value);c.write(tx=>tx.insert(hostAuthStates).values(value).onDuplicateKeyUpdate({set:{payloadId,seenDigest:digest,seenAt:now}}));return null;}});return;
}

function normalizeVerificationState(value: string): 'pending' | 'verified' | 'failed' {
  return value === 'verified' || value === 'failed' ? value : 'pending';
}

