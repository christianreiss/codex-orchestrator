import {
  canonicalContext,
  canonicalTransaction,
  insertCanonicalPayload,
  patchCanonicalPayload,
  type CanonicalDb,
} from '../../control-plane/streams/canonical-state.js';
import { eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { grokAuthRefreshState, kimiAuthRefreshState } from '../../db/schema.js';
import { ConflictError, ValidationError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { encrypt } from '../../security/secret-box.js';
import { ENGINE_GROK, ENGINE_KIMI, type Engine } from '../../util/engine.js';
import { nowIso } from '../../util/timestamp.js';
import { wsPublisher } from '../../ws/publisher.js';
import { retentionDeadline } from '../auth-generation-retention.js';
import { credentialMetadata, inspectCredential } from '../auth-generation.js';
import { highestGeneration } from '../credential-history.js';
import { projectGrokAuth } from '../grok-auth.js';
import { projectKimiAuth } from '../kimi-auth.js';
import type { CanonicalPayloadRow, NormalizedAuthEntry } from '../runner-validation.js';
import type { StorePlan } from './verdict.js';
import type { StoreAuthCandidateInput, StoreAuthCandidateResult } from '../canonical-auth-store.js';

/** What the commit step borrows from the facade: the account lock, head reads and writes, and the per-row writers. */
export interface CommitCore {
  readonly db: Database;
  readonly keyring: Keyring;
  lockAccount(engine: Engine, accountId?: number, sourceHostId?: number | null): Promise<void>;
  readHeads(engine: Engine, accountId?: number): Promise<Array<{ payloadId: number; generation: number }>>;
  writeHead(tx: CanonicalDb, engine: Engine, accountId: number | undefined, payloadId: number, generation: number, now: string): Promise<void>;
  persistLegacyEntries(txDb: CanonicalDb, payloadId: number, entries: NormalizedAuthEntry[], canonical: Record<string, unknown>, engine: Engine, now: string): Promise<void>;
  recordHostCanonical(tx: CanonicalDb, hostId: number, payloadId: number, digest: string, lastRefresh: string, engine: Engine, now: string): Promise<void>;
  writeStoreLog(
    tx: CanonicalDb,
    input: StoreAuthCandidateInput,
    status: StoreAuthCandidateResult['status'],
    digest: string,
    now: string,
    runnerApplied: boolean,
    runnerSkippedReason?: string,
    candidateResult?: StoreAuthCandidateResult['candidate_result'],
  ): Promise<void>;
}

/**
 * Stores the planned generation as one canonical write: the new row, the head
 * it becomes (verified only), a failed predecessor, the host's record of it
 * and the audit entry. Then publishes and answers.
 */
export async function commitCandidate(
  core: CommitCore,
  step: {
    input: StoreAuthCandidateInput;
    plan: StorePlan;
    currentRow: CanonicalPayloadRow | null;
    latestRow: CanonicalPayloadRow | null;
    lastRefreshToStore: string;
  },
): Promise<StoreAuthCandidateResult> {
  const { db, keyring, lockAccount, readHeads, writeHead, persistLegacyEntries, recordHostCanonical, writeStoreLog } = core;
  const { input, plan, currentRow, latestRow, lastRefreshToStore } = step;
  const { engine, accountId } = input;
  const {
    verificationState,
    canonical: canonicalToStore,
    encoded: encodedToStore,
    digest: digestToStore,
    entries: entriesToStore,
    runnerApplied,
    runnerSkippedReason,
    postPersistError,
    invalidateSelectedReason,
  } = plan;
  const now = nowIso();
  const finalLastRefresh = String(canonicalToStore.last_refresh ?? lastRefreshToStore);
  const finalIdentity = inspectCredential(canonicalToStore, engine);
  if (!finalIdentity) {
    throw new ValidationError('canonical payload contains no inspectable credential', { param: 'auth' });
  }
  const finalMetadata = credentialMetadata(finalIdentity, keyring.active());
  const parentRow = latestRow ?? currentRow;
  let nextGeneration = (await highestGeneration(db, engine, parentRow?.generation ?? 0)) + 1;
  const promotesCanonical = verificationState === 'verified';
  const sourceKind = input.sourceKind ?? (input.sourceHostId === null ? 'legacy' : 'host');
  let payloadId = 0;
  await canonicalTransaction(db, 'auth.canonical.write', async (tx) => {
    await lockAccount(engine, accountId, input.sourceHostId);
    if(canonicalContext()){
      const head=(await readHeads(engine,accountId))[0];
      if((head?.payloadId??null)!==(parentRow?.id??null))throw new ConflictError('Canonical changed during verification','canonical_generation_conflict');
      nextGeneration=(await highestGeneration(db,engine,parentRow?.generation??0))+1;
    }
    payloadId = await insertCanonicalPayload(tx, {
      lastRefresh: finalLastRefresh,
      sha256: digestToStore,
      sourceHostId: input.sourceHostId,
      createdAt: now,
      body: encrypt(encodedToStore, keyring),
      verificationState,
      verificationCheckedAt: verificationState === 'pending' ? null : now,
      verificationReason: runnerSkippedReason ?? null,
      engine,
      accountId,
      generation: nextGeneration,
      sourceKind,
      parentPayloadId: parentRow?.id ?? null,
      ...finalMetadata,
      supersededAt: promotesCanonical ? null : now,
      purgeAfter: promotesCanonical ? null : retentionDeadline(now),
    }, keyring);


    if (invalidateSelectedReason && currentRow?.verificationState === 'verified') {
      // The native CLI already replaced the candidate before returning a
      // non-OK verdict. Its predecessor may have been consumed; atomically
      // fail the selected head while retaining the replacement in quarantine
      // so no retrieve can fleet stale pre-refresh bytes.
      const heads = await readHeads(engine, accountId);
      if (heads[0]?.payloadId === currentRow.id) {
        await patchCanonicalPayload(tx, currentRow.id, {
            verificationState: 'failed',
            verificationCheckedAt: now,
            verificationReason: invalidateSelectedReason,
          });
      }
    }

    if (promotesCanonical && parentRow) {
      await patchCanonicalPayload(tx, parentRow.id, { supersededAt: now, purgeAfter: retentionDeadline(now) });
    }
    if (promotesCanonical) {
      await writeHead(tx,engine, accountId, payloadId, nextGeneration, now);
    }
    // Every store that makes a Grok/Kimi row the head settles the account's
    // refresh ledger to idle (attempt, base, pending candidate, captured
    // answer, backoff and error cleared) in this same write: an uploaded
    // login as well as a runner writeback from launch verification
    // (re-verify, normalize, reissue). The owner's own renewals are promoted
    // by promotePendingQuarantine and settle their ledger themselves.
    if (promotesCanonical && (engine === ENGINE_GROK || engine === ENGINE_KIMI)) {
      await settleRefreshState(tx, engine, accountId!, now);
    }

    await persistLegacyEntries(tx, payloadId, entriesToStore, canonicalToStore, engine, now);
    if (promotesCanonical && input.sourceHostId !== null) {
      await recordHostCanonical(
        tx,
        input.sourceHostId,
        payloadId,
        digestToStore,
        finalLastRefresh,
        engine,
        now,
      );
    }
    await writeStoreLog(
      tx,
      input,
      promotesCanonical ? 'updated' : 'outdated',
      digestToStore,
      now,
      runnerApplied,
      runnerSkippedReason,
      promotesCanonical ? 'accepted' : undefined,
    );
  });

  if (promotesCanonical) {
    wsPublisher.publish('auth.canonical', { engine, account_id: accountId ?? null, generation: nextGeneration });
  } else if (invalidateSelectedReason) {
    wsPublisher.publish('auth.invalidated', { engine, account_id: accountId ?? null });
  }
  const result: StoreAuthCandidateResult = {
    status: promotesCanonical ? 'updated' : 'outdated',
    ...(promotesCanonical ? { auth: engine === ENGINE_GROK ? projectGrokAuth(canonicalToStore) : engine === ENGINE_KIMI ? projectKimiAuth(canonicalToStore) : canonicalToStore } : {}),
    canonical_last_refresh: finalLastRefresh,
    canonical_digest: digestToStore,
    verification_state: verificationState,
    pending_payload_id: payloadId,
    runner_applied: runnerApplied,
    canonical_generation: nextGeneration,
    ...(promotesCanonical ? { candidate_result: 'accepted' as const } : {}),
    ...(runnerSkippedReason ? { runner_skipped_reason: runnerSkippedReason } : {}),
    engine,
    account_id: accountId,
  };
  if (postPersistError) throw postPersistError;
  return result;
}

/**
 * Sets the account's refresh ledger to idle inside the open canonical write,
 * creating the row when the account has none yet. The account itself was
 * checked by the write's account lock.
 */
async function settleRefreshState(tx: CanonicalDb, engine: typeof ENGINE_GROK | typeof ENGINE_KIMI, accountId: number, now: string): Promise<void> {
  const c = canonicalContext();
  if (!c) throw new Error('Refresh state is settled only inside a canonical write');
  const name = engine === ENGINE_GROK ? 'grokAuthRefreshState' : 'kimiAuthRefreshState';
  const table = engine === ENGINE_GROK ? grokAuthRefreshState : kimiAuthRefreshState;
  const patch = { state: 'idle', attemptId: null, basePayloadId: null, baseGeneration: null, pendingPayloadId: null, responseEnc: null, nextAttemptAt: null, errorCode: null, updatedAt: now };
  const prior = c.draft.table(name).get(accountId);
  if (prior) {
    await tx.update(table).set(patch).where(eq(table.accountId, accountId));
    c.draft.upsert(name, { ...prior, ...patch });
    return;
  }
  const row = { accountId, startedAt: null, ...patch };
  await tx.insert(table).values(row);
  c.draft.upsert(name, row);
}
